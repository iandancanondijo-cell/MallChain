/**
 * The pre-publication vote, at the service layer.
 *
 * The route suite proves the HTTP surface; this one pins the decision rules the
 * route, the sweep and the client all depend on: the threshold scales with the
 * room, expiry is not an automatic publish, and both outcomes are announced to
 * the author through one code path.
 */
const mockDue = [];

jest.mock('../models/CommunityPost', () => ({
  find: jest.fn(() => {
    const chain = {
      sort: () => chain,
      limit: () => Promise.resolve(mockDue),
    };
    return chain;
  }),
}));

jest.mock('../services/notify', () => ({ notify: jest.fn(async () => {}) }));

jest.mock('../services/communityFeed', () => ({
  shapePosts: jest.fn(async (posts) => posts.map((post) => ({ id: String(post._id) }))),
  publish: jest.fn(),
}));

const presence = require('../services/communityPresence');
const review = require('../services/communityReview');
const feed = require('../services/communityFeed');
const { notify } = require('../services/notify');

const AUTHOR = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const VOTER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const VOTER2 = 'cccccccccccccccccccccccc';

function pendingDoc({
  agree = [],
  disagree = [],
  endsInMs = 60_000,
} = {}) {
  return {
    _id: 'dddddddddddddddddddddddd',
    authorId: AUTHOR,
    status: 'pending',
    review: {
      agree: agree.map((id) => String(id)),
      disagree: disagree.map((id) => String(id)),
      endsAt: new Date(Date.now() + endsInMs),
      resolvedAt: null,
    },
    async save() { return this; },
  };
}

beforeEach(() => {
  mockDue.length = 0;
  presence.reset();
  jest.clearAllMocks();
});

describe('the threshold follows the room', () => {
  test('a majority of the present accounts, with a floor of two', () => {
    expect(review.neededVotes(0)).toBe(2);
    expect(review.neededVotes(1)).toBe(2);
    expect(review.neededVotes(4)).toBe(2);
    expect(review.neededVotes(5)).toBe(3);
    expect(review.neededVotes(9)).toBe(5);
  });

  test('the author is not counted as an available voter', () => {
    expect(review.neededVotes(4, { authorOnline: true })).toBe(2);
    expect(review.neededVotes(6, { authorOnline: true })).toBe(3);
    // The floor still holds when the room minus the author is tiny.
    expect(review.neededVotes(2, { authorOnline: true })).toBe(2);
  });

  test('neededForAuthor reads the live presence registry', () => {
    [VOTER, VOTER2, 'eeeeeeeeeeeeeeeeeeeeeeee'].forEach((id, i) => presence.add(id, `s${i}`));
    presence.add(AUTHOR, 'author-socket'); // online author shifts the pool by one
    expect(review.neededVotes(4, { authorOnline: true })).toBe(2);
    expect(review.neededForAuthor(AUTHOR)).toBe(2);
  });
});

describe('the decision', () => {
  test('enough agrees publishes, enough disagrees rejects', () => {
    expect(review.decide(pendingDoc({ agree: [VOTER, VOTER2] }), 2)).toBe('published');
    expect(review.decide(pendingDoc({ disagree: [VOTER, VOTER2] }), 2)).toBe('rejected');
  });

  test('an open window without a majority is undecided', () => {
    expect(review.decide(pendingDoc({ agree: [VOTER] }), 2)).toBeNull();
  });

  test('expiry publishes only on a positive majority with at least two agrees', () => {
    const expired = { endsInMs: -1000 };
    // Tied or one-sided: the room did not endorse it.
    expect(review.decide(pendingDoc({ agree: [VOTER], ...expired }), 2)).toBe('rejected');
    expect(review.decide(pendingDoc({ agree: [VOTER], disagree: [VOTER2], ...expired }), 2)).toBe('rejected');
    expect(review.decide(pendingDoc({ ...expired }), 2)).toBe('rejected');
    // Two in favour, one against: published.
    expect(review.decide(pendingDoc({ agree: [VOTER, VOTER2], disagree: ['eeeeeeeeeeeeeeeeeeeeeeee'], ...expired }), 2))
      .toBe('published');
  });
});

describe('resolving and announcing', () => {
  test('a published post reaches the feed and the author is told it is live', async () => {
    const post = pendingDoc({ agree: [VOTER, VOTER2] });

    const result = await review.resolve(post, 2);

    expect(result).toMatchObject({ outcome: 'published', agree: 2, disagree: 0 });
    expect(post.status).toBe('published');
    expect(post.review.resolvedAt).toBeInstanceOf(Date);
    expect(feed.publish).toHaveBeenCalledWith('community:review', expect.objectContaining({
      status: 'published', agree: 2, needed: 2,
    }));
    expect(feed.publish).toHaveBeenCalledWith('community:post', expect.objectContaining({ id: post._id }));
    expect(notify).toHaveBeenCalledWith(AUTHOR, expect.objectContaining({ title: 'Your post is live' }));
  });

  test('a rejection is announced as the community voting it down', async () => {
    const post = pendingDoc({ disagree: [VOTER, VOTER2] });

    const result = await review.resolve(post, 2);

    expect(result).toMatchObject({ outcome: 'rejected', agree: 0, disagree: 2 });
    expect(post.status).toBe('rejected');
    expect(feed.publish).not.toHaveBeenCalledWith('community:post', expect.anything());
    expect(notify).toHaveBeenCalledWith(AUTHOR, expect.objectContaining({
      title: 'The community voted against your post',
    }));
  });

  test('an undecided open window changes nothing', async () => {
    const post = pendingDoc({ agree: [VOTER] });
    expect(await review.resolve(post, 2)).toBeNull();
    expect(post.status).toBe('pending');
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('the expiry sweep', () => {
  test('closes only the due windows and counts both outcomes', async () => {
    mockDue.push(
      pendingDoc({ agree: [VOTER, VOTER2], endsInMs: -5000 }),
      pendingDoc({ disagree: [VOTER, VOTER2], endsInMs: -4000 }),
    );

    const result = await review.sweep();

    expect(result).toEqual({ scanned: 2, published: 1, rejected: 1 });
    expect(mockDue.map((post) => post.status)).toEqual(['published', 'rejected']);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  test('an empty queue is a no-op', async () => {
    expect(await review.sweep()).toEqual({ scanned: 0, published: 0, rejected: 0 });
    expect(notify).not.toHaveBeenCalled();
  });
});
