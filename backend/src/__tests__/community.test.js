/**
 * The open stream: everyone reads, anyone writes, only the author (or an operator)
 * takes it back.
 *
 * These assertions exist because the surface used to be a private inbox, and the
 * difference between the two is not the copy on the page — it is which rows come
 * back from a read. So the load-bearing tests here are that account A and account
 * B are handed the identical list (routes/messaging.js filters by participant;
 * this must not), that a removal is a flag rather than a deletion, and that an
 * operator's removal lands in the tamper-evident audit chain.
 *
 * The last group guards the boundary the rename deliberately left alone: nothing
 * from Conversation/Message is copied, linked or projected into CommunityPost, so
 * an open stream cannot become a way to read someone's private threads. The tests
 * assert the private models are never even consulted while serving /api/community.
 *
 * Module-scope fixtures are mock*-prefixed because jest.mock factories may only
 * close over variables named that way.
 */
const request = require('supertest');
const express = require('express');

const mockPosts = [];
const mockAudit = [];
const mockHidden = new Set();
const mockSeq = { n: 1 };
const mockPageSizes = [];
const mockSettings = new Map();
const mockBlocks = [];
let mockAuthors = [];

jest.mock('../models/CommunityPost', () => ({
  create: jest.fn(async (input) => {
    if (String(input.text || '').length > 800) {
      const err = new Error('Path `text` is longer than the maximum allowed length of `800`.');
      err.name = 'ValidationError';
      throw err;
    }
    const doc = {
      _id: String(mockSeq.n++).padStart(24, '0'),
      authorId: input.authorId,
      text: input.text ?? '',
      parentId: input.parentId ?? null,
      rootId: input.rootId ?? null,
      repostOf: input.repostOf ?? null,
      media: input.media ?? [],
      hashtags: input.hashtags ?? [],
      poll: input.poll ?? null,
      status: input.status ?? 'published',
      review: input.review ?? null,
      rewardPoints: input.rewardPoints ?? 0,
      likes: [],
      bookmarks: [],
      reposts: [],
      replyCount: 0,
      quoteCount: 0,
      removed: false,
      removedBy: null,
      removedReason: null,
      removedAt: null,
      // Monotonic so "newest first" is deterministic inside the same millisecond.
      createdAt: new Date(Date.now() + mockPosts.length),
    };
    doc.save = async () => {
      const stored = mockPosts.find((p) => p._id === doc._id);
      Object.assign(stored, doc);
      return stored;
    };
    mockPosts.push(doc);
    return doc;
  }),
  findById: jest.fn(async (id) => {
    const doc = mockPosts.find((p) => p._id === id);
    if (!doc) return null;
    const clone = { ...doc, markModified: () => {} };
    // The clone carries the edits back to the stored row, whatever they are —
    // removal flags, like lists, bookmarks and poll votes all go through this
    // one save.
    clone.save = async () => {
      Object.assign(doc, {
        likes: clone.likes,
        bookmarks: clone.bookmarks,
        reposts: clone.reposts,
        poll: clone.poll,
        replyCount: clone.replyCount,
        quoteCount: clone.quoteCount,
        text: clone.text,
        media: clone.media,
        hashtags: clone.hashtags,
        status: clone.status,
        review: clone.review,
        rewardPoints: clone.rewardPoints,
        removed: clone.removed,
        removedBy: clone.removedBy,
        removedReason: clone.removedReason,
        removedAt: clone.removedAt,
      });
      return doc;
    };
    return clone;
  }),
  findOne: jest.fn(async (filter = {}) => {
    const doc = mockPosts.find((p) => (
      String(p.authorId) === String(filter.authorId)
      && String(p.repostOf) === String(filter.repostOf)
      && (filter.text === undefined || p.text === filter.text)
    ));
    return doc ? { ...doc } : null;
  }),
  find: jest.fn((filter = {}) => {
    const chain = {
      sort: () => chain,
      limit: (max) => {
        chain._limit = max;
        mockPageSizes.push(max);
        return chain;
      },
      lean: () => chain,
      then: (resolve, reject) => {
        try {
          let rows = mockPosts.filter((p) => {
            if (filter.removed !== undefined && p.removed !== filter.removed) return false;
            if (filter.status !== undefined) {
              const status = p.status || 'published';
              if (typeof filter.status === 'string' && status !== filter.status) return false;
              if (filter.status.$nin && filter.status.$nin.includes(status)) return false;
            }
            if (filter.authorId !== undefined) {
              if (typeof filter.authorId === 'object' && filter.authorId.$in) {
                if (!filter.authorId.$in.map(String).includes(String(p.authorId))) return false;
              } else if (typeof filter.authorId === 'object' && filter.authorId.$nin) {
                if (filter.authorId.$nin.map(String).includes(String(p.authorId))) return false;
              } else if (String(p.authorId) !== String(filter.authorId)) {
                return false;
              }
            }
            if (filter['review.endsAt'] && filter['review.endsAt'].$lte) {
              const endsAt = p.review?.endsAt ? new Date(p.review.endsAt) : null;
              if (!endsAt || endsAt > filter['review.endsAt'].$lte) return false;
            }
            if (filter.createdAt && filter.createdAt.$lt && !(p.createdAt < filter.createdAt.$lt)) return false;
            if (filter.parentId !== undefined) {
              if (filter.parentId === null) {
                if (p.parentId) return false;
              } else if (String(p.parentId) !== String(filter.parentId)) {
                return false;
              }
            }
            if (filter._id && filter._id.$in) {
              if (!filter._id.$in.map(String).includes(String(p._id))) return false;
            }
            return true;
          });
          rows = [...rows].sort((a, b) => b.createdAt - a.createdAt);
          if (chain._limit) rows = rows.slice(0, chain._limit);
          resolve(rows.map((p) => ({ ...p })));
        } catch (error) {
          reject(error);
        }
      },
    };
    return chain;
  }),
  updateOne: jest.fn(async (filter, update) => {
    const doc = mockPosts.find((p) => String(p._id) === String(filter._id));
    if (doc && update.$inc) {
      for (const [key, value] of Object.entries(update.$inc)) {
        doc[key] = Number(doc[key] || 0) + value;
      }
    }
    return { acknowledged: true, modifiedCount: doc ? 1 : 0 };
  }),
  deleteOne: jest.fn(async (filter) => {
    const index = mockPosts.findIndex((p) => String(p._id) === String(filter._id));
    if (index >= 0) mockPosts.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  }),
  updateMany: jest.fn(async (filter, update) => {
    const rows = mockPosts.filter((p) => String(p.authorId) === String(filter.authorId));
    rows.forEach((p) => Object.assign(p, update.$set));
    return { modifiedCount: rows.length };
  }),
  countDocuments: jest.fn(async (filter = {}) => mockPosts.filter((p) => (
    (filter.removed === undefined || p.removed === filter.removed)
    && (filter.parentId === undefined || String(p.parentId) === String(filter.parentId))
    && (filter.authorId === undefined || String(p.authorId) === String(filter.authorId))
  )).length),
  aggregate: jest.fn(async () => []),
}));

// Tips have their own suite; the feed only asks this model for the viewer's own
// totals, so an empty answer is the honest default here.
jest.mock('../models/CommunityTip', () => ({
  aggregate: jest.fn(async () => []),
}));

jest.mock('../models/CommunityFollow', () => ({
  find: jest.fn(() => ({
    select: () => ({ lean: () => Promise.resolve([]) }),
  })),
  findOne: jest.fn(async () => null),
  create: jest.fn(async (input) => ({ ...input })),
  deleteOne: jest.fn(async () => ({ deletedCount: 1 })),
  deleteMany: jest.fn(async () => ({ deletedCount: 2 })),
  countDocuments: jest.fn(async () => 0),
  exists: jest.fn(async () => false),
  aggregate: jest.fn(async () => []),
}));

jest.mock('../models/CommunityBlock', () => ({
  find: jest.fn((filter = {}) => {
    const chain = {
      _limit: null,
      select: () => chain,
      sort: () => chain,
      limit: (max) => { chain._limit = max; return chain; },
      lean: () => {
        let rows = mockBlocks.slice();
        if (filter.$or) {
          rows = rows.filter((row) => filter.$or.some((cond) => (
            Object.entries(cond).every(([key, value]) => String(row[key]) === String(value))
          )));
        } else if (filter.blockerId !== undefined) {
          rows = rows.filter((row) => String(row.blockerId) === String(filter.blockerId));
        }
        return Promise.resolve(rows.map((row) => ({ ...row })));
      },
    };
    return chain;
  }),
  findOne: jest.fn(async (filter) => (
    mockBlocks.find((row) => String(row.blockerId) === String(filter.blockerId)
      && String(row.blockedId) === String(filter.blockedId)) || null
  )),
  exists: jest.fn(async (filter) => {
    if (filter.$or) {
      return mockBlocks.some((row) => filter.$or.some((cond) => (
        Object.entries(cond).every(([key, value]) => String(row[key]) === String(value))
      ))) || null;
    }
    return mockBlocks.some((row) => Object.entries(filter).every(([key, value]) => (
      String(row[key]) === String(value)
    ))) || null;
  }),
  create: jest.fn(async (input) => {
    const row = {
      _id: String(mockSeq.n++).padStart(24, '0'),
      blockerId: String(input.blockerId),
      blockedId: String(input.blockedId),
      createdAt: new Date(),
    };
    mockBlocks.push(row);
    return row;
  }),
  deleteOne: jest.fn(async (filter) => {
    const index = mockBlocks.findIndex((row) => String(row._id) === String(filter._id));
    if (index >= 0) mockBlocks.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  }),
}));

jest.mock('../models/UserSettings', () => ({
  findOne: jest.fn((filter = {}) => {
    const chain = {
      select: () => chain,
      lean: () => Promise.resolve(mockSettings.get(String(filter.userId)) || null),
    };
    return chain;
  }),
  findOneAndUpdate: jest.fn(async (filter, update) => {
    const key = String(filter.userId);
    const current = mockSettings.get(key) || {
      userId: key,
      privacy: { showBalance: false, balanceHiddenFrom: [] },
    };
    for (const [path, value] of Object.entries(update.$set || {})) {
      const [root, field] = path.split('.');
      current[root] = { ...(current[root] || {}), [field]: value };
    }
    mockSettings.set(key, current);
    return current;
  }),
}));

jest.mock('../models/CommunityEvent', () => ({
  create: jest.fn(async (input) => ({ ...input })),
  find: jest.fn(() => ({
    sort: () => ({ limit: () => ({ lean: () => Promise.resolve([]) }) }),
  })),
  countDocuments: jest.fn(async () => 0),
  updateMany: jest.fn(async () => ({ modifiedCount: 0 })),
}));

jest.mock('../models/user', () => ({
  find: jest.fn((filter = {}) => {
    const chain = {
      _limit: null,
      select: () => chain,
      sort: () => chain,
      limit: (max) => { chain._limit = max; return chain; },
      lean: () => chain,
      then: (resolve) => {
        let rows = mockAuthors.filter((author) => {
          if (!filter || !filter._id) return true;
          if (filter._id.$in) return filter._id.$in.map(String).includes(String(author._id));
          if (filter._id.$nin) return !filter._id.$nin.map(String).includes(String(author._id));
          return String(author._id) === String(filter._id);
        });
        if (chain._limit) rows = rows.slice(0, chain._limit);
        resolve(rows.map((author) => ({ ...author })));
      },
    };
    return chain;
  }),
  findById: jest.fn((id) => {
    const user = mockAuthors.find((author) => String(author._id) === String(id)) || null;
    const clone = user ? { ...user } : null;
    if (clone) clone.save = async () => Object.assign(user, clone);
    return {
      select: () => ({
        lean: () => Promise.resolve(user ? { ...user } : null),
        then: (resolve) => resolve(clone),
      }),
      lean: () => Promise.resolve(user ? { ...user } : null),
      then: (resolve) => resolve(clone),
    };
  }),
  // The real model decrypts encrypted PII at read time; these fixtures are plain.
  decryptUserPii: jest.fn((user) => user),
  exists: jest.fn(async () => true),
}));

jest.mock('../models/Conversation', () => ({
  find: jest.fn(async () => []),
  countDocuments: jest.fn(async () => 0),
}));

jest.mock('../models/Message', () => ({
  find: jest.fn(async () => []),
  countDocuments: jest.fn(async () => 0),
}));

// The privacy gate has its own suite; here it stands in for "this account asked
// not to be named", so shapePosts can be tested for obeying it.
jest.mock('../utils/profileVisibility', () => ({
  privacyByAccount: jest.fn(async () => mockHidden),
  isDiscoverable: jest.fn((hidden, id) => !hidden.has(String(id))),
}));

jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn(async (actor, action, target, details) => {
    mockAudit.push({ actor, action, target, details });
  }),
}));

// The review service's notification and the reward pipeline have their own
// suites; here they must simply not reach a database.
jest.mock('../services/notify', () => ({ notify: jest.fn(async () => {}) }));

jest.mock('../services/communityRewards', () => ({
  RATES: { like: 0.02, reply: 0.1, repost: 0.1, quote: 0.15 },
  PER_POST_CAP: 2,
  DAILY_CAP: 10,
  award: jest.fn(async () => null),
}));

jest.mock('../services/mallcoinService', () => ({
  getWalletBalance: jest.fn(async (address) => ({
    address,
    balance: '5000000',
    balanceDisplay: 5,
    exists: true,
  })),
}));

jest.mock('../middleware/auth', () => {
  const auth = (req, res, next) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { _id: id, id, role: req.headers['x-test-role'] || 'user' };
    next();
  };
  return auth;
});

const CommunityPost = require('../models/CommunityPost');
const CommunityFollow = require('../models/CommunityFollow');
const User = require('../models/user');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const routes = require('../routes/community');
const feed = require('../services/communityFeed');
const presence = require('../services/communityPresence');
const { notify } = require('../services/notify');
const { createUserLimiter } = jest.requireActual('../middleware/rateLimiter');

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/community', routes);
  return instance;
}

/** Capture what the room receives, so REST and live pushes can be compared. */
function captureSocket() {
  const sent = [];
  global.io = {
    to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }),
  };
  return sent;
}

function post(text, who, { role } = {}) {
  const req = request(app()).post('/api/community/posts').set('x-test-user', who);
  if (role) req.set('x-test-role', role);
  return req.send({ text });
}

// A moderator's post skips the review queue, which is how the tests that are
// about publication rather than about the queue itself stay focused.
function postLive(text, who) {
  return post(text, who, { role: 'admin' });
}

beforeEach(() => {
  mockPosts.length = 0;
  mockAudit.length = 0;
  mockSeq.n = 1;
  mockPageSizes.length = 0;
  mockHidden.clear();
  mockSettings.clear();
  mockBlocks.length = 0;
  presence.reset();
  mockAuthors = [
    { _id: 'userA', username: 'ada', name: 'Ada Lovelace', avatarUrl: '/uploads/avatars/ada.png' },
    { _id: 'userB', username: 'grace', name: 'Grace Hopper', avatarUrl: null },
  ];
  delete global.io;
  jest.clearAllMocks();
});

describe('GET /api/community/posts — one list for every member', () => {
  test('two different accounts are handed the same rows', async () => {
    await CommunityPost.create({ authorId: 'userA', text: 'said by A' });
    await CommunityPost.create({ authorId: 'userB', text: 'said by B' });

    const asA = await request(app()).get('/api/community/posts').set('x-test-user', 'userA');
    const asB = await request(app()).get('/api/community/posts').set('x-test-user', 'userB');

    expect(asA.status).toBe(200);
    expect(asB.status).toBe(200);
    // The whole point of the change: a read is not filtered by who is asking.
    expect(asA.body.posts.map((p) => p.text)).toEqual(['said by B', 'said by A']);
    expect(asB.body.posts).toEqual(asA.body.posts);
  });

  test('the stream is for members, so an anonymous read is refused', async () => {
    const res = await request(app()).get('/api/community/posts');
    expect(res.status).toBe(401);
  });

  test('a removed post disappears for everyone, not just the reader who removed it', async () => {
    const kept = await CommunityPost.create({ authorId: 'userA', text: 'staying' });
    const gone = await CommunityPost.create({ authorId: 'userB', text: 'taken down' });
    gone.removed = true;

    const res = await request(app()).get('/api/community/posts').set('x-test-user', 'userC');
    expect(res.body.posts.map((p) => p.id)).toEqual([kept._id]);
  });

  test('limit is clamped to the server bounds rather than whatever the client asks', async () => {
    for (let i = 0; i < 3; i += 1) await CommunityPost.create({ authorId: 'userA', text: `post ${i}` });

    const huge = await request(app()).get('/api/community/posts?limit=100000').set('x-test-user', 'userA');
    expect(huge.status).toBe(200);
    expect(CommunityPost.find).toHaveBeenLastCalledWith({
      removed: false,
      status: { $nin: ['pending', 'rejected'] },
      parentId: null,
    });

    const negative = await request(app()).get('/api/community/posts?limit=-5').set('x-test-user', 'userA');
    expect(negative.status).toBe(200);
    const zero = await request(app()).get('/api/community/posts?limit=0').set('x-test-user', 'userA');
    expect(zero.status).toBe(200);
    const omitted = await request(app()).get('/api/community/posts').set('x-test-user', 'userA');
    expect(omitted.body.posts).toHaveLength(3);

    // The clamp is arithmetic inside listPosts, so read it off the page size the
    // query actually asked the driver for: 100000 comes down to MAX_PAGE, -5 goes
    // up to one row, and a zero or absent limit means "the default page" rather
    // than "nothing" — a malformed query must not empty the stream.
    expect(mockPageSizes).toEqual([feed.MAX_PAGE, 1, feed.BACKLOG, feed.BACKLOG]);
  });

  test('before pages backwards from the oldest row in hand', async () => {
    const rows = [];
    for (let i = 0; i < 5; i += 1) rows.push(await CommunityPost.create({ authorId: 'userA', text: `post ${i}` }));

    const first = await request(app()).get('/api/community/posts?limit=2').set('x-test-user', 'userA');
    expect(first.body.posts.map((p) => p.text)).toEqual(['post 4', 'post 3']);

    const second = await request(app())
      .get(`/api/community/posts?limit=2&before=${encodeURIComponent(first.body.posts[1].ts)}`)
      .set('x-test-user', 'userA');
    expect(second.body.posts.map((p) => p.text)).toEqual(['post 2', 'post 1']);
    expect(second.body.posts[0].id).toBe(rows[2]._id);
  });

  test('an unparseable before is ignored instead of silently emptying the stream', async () => {
    await CommunityPost.create({ authorId: 'userA', text: 'still here' });
    const res = await request(app()).get('/api/community/posts?before=not-a-date').set('x-test-user', 'userA');
    expect(res.status).toBe(200);
    expect(res.body.posts.map((p) => p.text)).toEqual(['still here']);
  });
});

describe('author identity in the read model', () => {
  test('a member who opted out of being named shows as Member with no picture', async () => {
    mockHidden.add('userA');
    await CommunityPost.create({ authorId: 'userA', text: 'an anonymous thought' });

    const res = await request(app()).get('/api/community/posts').set('x-test-user', 'userB');
    expect(res.body.posts[0]).toMatchObject({ author: 'Member', avatarUrl: null, authorId: 'userA' });
  });

  test('a discoverable member is named, with their picture', async () => {
    await CommunityPost.create({ authorId: 'userA', text: 'hi' });
    const res = await request(app()).get('/api/community/posts').set('x-test-user', 'userA');
    expect(res.body.posts[0]).toMatchObject({ author: 'ada', authorId: 'userA', avatarUrl: '/uploads/avatars/ada.png' });
  });

  test('the shaped row carries no ownership and no recipient', async () => {
    await CommunityPost.create({ authorId: 'userA', text: 'hi' });
    const res = await request(app()).get('/api/community/posts').set('x-test-user', 'userB');
    const row = res.body.posts[0];
    // The DM vocabulary this surface left behind stays out: no `mine`, no
    // `from`, no recipient, no read receipt. `liked`/`bookmarked`/`reposted`
    // are the reader's own marks on numbers everyone shares — the per-viewer
    // fields there are — plus the thread and poll structure the timeline needs.
    expect(row).not.toHaveProperty('mine');
    expect(row).not.toHaveProperty('from');
    expect(row).not.toHaveProperty('recipient');
    expect(row).not.toHaveProperty('readBy');
    expect(Object.keys(row).sort()).toEqual([
      'author', 'authorId', 'avatarUrl', 'bookmarked', 'deleted', 'hashtags', 'id',
      'kind', 'liked', 'likes', 'media', 'parentId', 'poll', 'quotes', 'replies',
      'repostOf', 'reposted', 'reposts', 'review', 'rewardPoints', 'rootId',
      'status', 'text', 'tips', 'ts', 'username',
    ]);
  });
});

describe('a deleted account in the open stream', () => {
  test('the post survives as it was written and reads Deleted account', async () => {
    // The anonymized User row: same _id, no name left on it.
    mockAuthors = [{ _id: 'userA', username: undefined, name: undefined, avatarUrl: null, erasedAt: new Date() }];
    await CommunityPost.create({ authorId: 'userA', text: 'what they said' });

    const res = await request(app()).get('/api/community/posts').set('x-test-user', 'userB');
    expect(res.body.posts[0]).toMatchObject({
      text: 'what they said',
      author: 'Deleted account',
      avatarUrl: null,
      deleted: true,
      authorId: 'userA',
    });
  });

  test('an author row that is gone entirely shows the same way', async () => {
    mockAuthors = [];
    await CommunityPost.create({ authorId: 'userA', text: 'still theirs' });

    const res = await request(app()).get('/api/community/posts').set('x-test-user', 'userB');
    expect(res.body.posts[0]).toMatchObject({ text: 'still theirs', author: 'Deleted account', deleted: true });
  });

  test('erasure beats the privacy switch: a hidden account is still Deleted account, not Member', async () => {
    mockAuthors = [{ _id: 'userA', username: 'gone', name: 'Gone', avatarUrl: '/uploads/gone.png', erasedAt: new Date() }];
    mockHidden.add('userA');
    await CommunityPost.create({ authorId: 'userA', text: 'anon' });

    const res = await request(app()).get('/api/community/posts').set('x-test-user', 'userB');
    expect(res.body.posts[0].author).toBe('Deleted account');
  });
});

describe('likes — one heart per account', () => {
  test('a like is recorded, counted, and the room hears the new count', async () => {
    const created = await CommunityPost.create({ authorId: 'userA', text: 'hi' });
    const sent = captureSocket();

    const res = await request(app()).post(`/api/community/posts/${created._id}/like`).set('x-test-user', 'userB');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ liked: true, likes: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ room: feed.ROOM, event: 'community:like', payload: { id: created._id, likes: 1 } });

    // The read model carries the shared count and the reader's own mark.
    const asLiker = await request(app()).get('/api/community/posts').set('x-test-user', 'userB');
    expect(asLiker.body.posts[0]).toMatchObject({ likes: 1, liked: true });
    const asStranger = await request(app()).get('/api/community/posts').set('x-test-user', 'userC');
    expect(asStranger.body.posts[0]).toMatchObject({ likes: 1, liked: false });
  });

  test('liking twice takes the heart back rather than doubling it', async () => {
    const created = await CommunityPost.create({ authorId: 'userA', text: 'hi' });
    await request(app()).post(`/api/community/posts/${created._id}/like`).set('x-test-user', 'userB');

    const res = await request(app()).post(`/api/community/posts/${created._id}/like`).set('x-test-user', 'userB');
    expect(res.body).toMatchObject({ liked: false, likes: 0 });
  });

  test('a removed post cannot be liked — it has left the stream', async () => {
    const created = await CommunityPost.create({ authorId: 'userA', text: 'gone' });
    created.removed = true;

    const res = await request(app()).post(`/api/community/posts/${created._id}/like`).set('x-test-user', 'userB');
    expect(res.status).toBe(404);
  });

  test('a malformed post id is a client error', async () => {
    const res = await request(app()).post('/api/community/posts/not-an-id/like').set('x-test-user', 'userB');
    expect(res.status).toBe(400);
  });
});

describe('POST /api/community/posts — say something to everyone', () => {
  // Each case posts as its own account: the route builds its limiter once at
  // require time, so that counter store outlives every case in this file, and a
  // shared author would trip the 6-per-minute cap in an unrelated later test.
  test('the response body and the broadcast are the identical object', async () => {
    const sent = captureSocket();
    const res = await postLive('first', 'firstPoster');

    expect(res.status).toBe(201);
    // JSON is the comparison the wire actually makes: the route hands socket.io
    // the same object it answered with, and both transports encode `ts` the same
    // way. If they diverged, the row that arrives live would render differently
    // from the one the poster just saw.
    expect(sent).toHaveLength(1);
    expect(sent[0].room).toBe(feed.ROOM);
    expect(sent[0].event).toBe('community:post');
    expect(JSON.parse(JSON.stringify(sent[0].payload))).toEqual(res.body.post);
  });

  test('a broken socket layer still delivers a stored post', async () => {
    global.io = {
      to: () => {
        throw new Error('socket server shutting down');
      },
    };
    const res = await post('stored anyway', 'socketDownPoster');

    expect(res.status).toBe(201);
    expect(mockPosts[0].text).toBe('stored anyway');
  });

  test('with nothing to say is rejected rather than posted', async () => {
    for (const body of [{}, { text: '' }, { text: '   ' }, { text: '\n\n' }]) {
      const res = await request(app()).post('/api/community/posts').set('x-test-user', 'silentPoster').send(body);
      // The rejected shape is part of the expectation so the failing case names
      // itself instead of leaving a bare "expected 400" to decode.
      expect({ status: res.status, error: res.body.error, sent: body }).toEqual({
        status: 400,
        error: 'Message text required',
        sent: body,
      });
    }
    expect(mockPosts).toHaveLength(0);
  });

  test('invisible characters go, line breaks and emoji stay', async () => {
    // Every invisible is written as an escape on purpose: a literal one in this
    // file would be invisible to the next reader, which is the exact problem the
    // route's cleanText exists to solve.
    const raw = [
      'two\r\na \u0007bell here',
      'a \u202Ebidi and a \u200Bzero-width',
      'a family \u200D\u{1F468}\u200D\u{1F3FB}\u200D\u{1F469} and a trailing BOM \uFEFF',
      '',
      '',
      '',
      'four breaks   ',
    ].join('\n');

    const res = await post(raw, 'invisiblePoster');

    expect(res.status).toBe(201);
    expect(res.body.post.text).toBe([
      'two\na bell here',
      'a bidi and a zero-width',
      'a family \u200D\u{1F468}\u200D\u{1F3FB}\u200D\u{1F469} and a trailing BOM',
      '',
      'four breaks',
    ].join('\n'));
  });

  test('an oversized post is refused with the limit named, and nothing is stored', async () => {
    const res = await post('x'.repeat(feed.MAX_TEXT + 1), 'longPoster');

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ limit: feed.MAX_TEXT });
    expect(res.body.error).toContain(String(feed.MAX_TEXT));
    expect(mockPosts).toHaveLength(0);
  });

  test('a post exactly at the limit is accepted', async () => {
    const res = await post('x'.repeat(feed.MAX_TEXT), 'exactPoster');

    expect(res.status).toBe(201);
    expect(res.body.post.text).toHaveLength(feed.MAX_TEXT);
  });
});

describe('the per-account posting limit', () => {
  // Built against the real createUserLimiter on a route that has no limiter of
  // its own, because the route's instance keeps one counter store for the whole
  // Jest process. A fresh app per case is what makes each case start from zero.
  function limiterApp({ asCacheDoc = false, role = 'user' } = {}) {
    const instance = express();
    instance.use(express.json());
    instance.post('/try', (req, _res, next) => {
      const id = req.headers['x-test-user'];
      // A mongoose document has an `id` virtual; the same user served from
      // middleware/authCache.js is parsed JSON and does not. Both must key the
      // same bucket, or the per-account limit quietly becomes a per-IP one.
      req.user = asCacheDoc ? { _id: id, role } : { _id: id, id, role };
      next();
    }, createUserLimiter({
      windowMs: 60_000,
      max: 6,
      message: { error: 'rate_limit_exceeded', message: 'You are posting too quickly. Wait a minute before the next one.' },
    }), (req, res) => res.json({ ok: true }));
    return instance;
  }

  async function burst(instance, who, times = 8) {
    const seen = [];
    for (let i = 0; i < times; i += 1) {
      seen.push((await request(instance).post('/try').set('x-test-user', who).send({})).status);
    }
    return seen;
  }

  test('six posts a minute, then the seventh is refused', async () => {
    expect(await burst(limiterApp(), 'burstMember')).toEqual([200, 200, 200, 200, 200, 200, 429, 429]);
  });

  test('one account cannot exhaust the budget of another', async () => {
    const instance = limiterApp();
    await burst(instance, 'burstMember');
    const fresh = await request(instance).post('/try').set('x-test-user', 'quietMember').send({});
    expect(fresh.status).toBe(200);
  });

  test('the same holds when the session is served from the auth cache', async () => {
    // Without keying on _id this is the per-IP case: supertest makes every
    // request from one address, so the burst would throttle the second account.
    const instance = limiterApp({ asCacheDoc: true });
    expect((await burst(instance, 'cachedBurst')).slice(-2)).toEqual([429, 429]);
    const fresh = await request(instance).post('/try').set('x-test-user', 'cachedQuiet').send({});
    expect(fresh.status).toBe(200);
  });

  test('an operator posting announcements is not throttled', async () => {
    const seen = await burst(limiterApp({ role: 'admin' }), 'burstAdmin');
    expect(seen).toEqual([200, 200, 200, 200, 200, 200, 200, 200]);
  });
});

describe('DELETE /api/community/posts/:id — withdrawal and moderation', () => {
  test('the author withdraws their own post without owing a reason', async () => {
    const sent = captureSocket();
    const created = await postLive('take it back', 'withdrawingAuthor');
    const id = created.body.post.id;

    const res = await request(app())
      .delete(`/api/community/posts/${id}`)
      .set('x-test-user', 'withdrawingAuthor')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, removed: true, byModerator: false });
    expect(mockPosts[0].removed).toBe(true);
    expect(mockPosts[0].removedReason).toBeNull();
    expect(mockAudit).toHaveLength(0);
    expect(sent.map((m) => m.event)).toEqual(['community:post', 'community:remove']);
    expect(sent[1]).toMatchObject({ room: feed.ROOM, payload: { id } });
  });

  test('another member cannot take down a post they did not write', async () => {
    const row = await CommunityPost.create({ authorId: 'userA', text: 'not yours' });
    const res = await request(app()).delete(`/api/community/posts/${row._id}`).set('x-test-user', 'userB').send({});

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Not your post');
    expect(row.removed).toBe(false);
  });

  test('an admin removes it for everyone and the act is audited with the reason', async () => {
    const row = await CommunityPost.create({ authorId: 'userA', text: 'against the rules' });
    const res = await request(app())
      .delete(`/api/community/posts/${row._id}`)
      .set('x-test-user', 'adminUser')
      .set('x-test-role', 'admin')
      .send({ reason: 'harassment reported twice' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, removed: true, byModerator: true });
    expect(mockAudit).toHaveLength(1);
    expect(mockAudit[0]).toMatchObject({
      action: 'admin_community_post_remove',
      target: `community_post:${row._id}`,
      actor: { id: 'adminUser', role: 'admin' },
      details: { authorId: 'userA', reason: 'harassment reported twice' },
    });
  });

  test('the reason is capped at what the audit record can hold', async () => {
    const row = await CommunityPost.create({ authorId: 'userA', text: 'spam' });
    const res = await request(app())
      .delete(`/api/community/posts/${row._id}`)
      .set('x-test-user', 'adminUser')
      .set('x-test-role', 'admin')
      .send({ reason: 'y'.repeat(400) });

    expect(res.body).toMatchObject({ success: true, byModerator: true });
    expect(mockAudit).toHaveLength(1);
    expect(mockAudit[0].details.reason).toHaveLength(300);
  });

  test('removing twice answers honestly instead of pretending something changed', async () => {
    const row = await CommunityPost.create({ authorId: 'userA', text: 'already gone' });
    row.removed = true;

    const res = await request(app()).delete(`/api/community/posts/${row._id}`).set('x-test-user', 'userA').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, alreadyRemoved: true });
    expect(mockAudit).toHaveLength(0);
  });

  test('a malformed id is a client error, and a valid one that is missing is a 404', async () => {
    const bad = await request(app()).delete('/api/community/posts/not-an-id').set('x-test-user', 'userA');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Invalid post id');

    const missing = await request(app()).delete('/api/community/posts/000000000000000000000099').set('x-test-user', 'userA');
    expect(missing.status).toBe(404);
  });

  test('anonymous callers can neither read, post nor remove', async () => {
    const row = await CommunityPost.create({ authorId: 'userA', text: 'members only' });
    expect((await request(app()).get('/api/community/posts')).status).toBe(401);
    expect((await request(app()).post('/api/community/posts').send({ text: 'hi' })).status).toBe(401);
    expect((await request(app()).delete(`/api/community/posts/${row._id}`).send({})).status).toBe(401);
  });
});

describe('the private inbox stays private', () => {
  test('serving the stream never reads the conversation or message collections', async () => {
    await CommunityPost.create({ authorId: 'userA', text: 'public' });

    await request(app()).get('/api/community/posts').set('x-test-user', 'privateBoundary');
    const created = await post('also public', 'privateBoundary');
    await request(app())
      .delete(`/api/community/posts/${created.body.post.id}`)
      .set('x-test-user', 'privateBoundary')
      .send({});

    expect(created.status).toBe(201);
    expect(Conversation.find).not.toHaveBeenCalled();
    expect(Conversation.countDocuments).not.toHaveBeenCalled();
    expect(Message.find).not.toHaveBeenCalled();
    expect(Message.countDocuments).not.toHaveBeenCalled();
  });
});

describe('GET /api/community/suggested — people, not placeholders', () => {
  const User = require('../models/user');
  const CommunityFollow = require('../models/CommunityFollow');

  function namedChain(rows) {
    const chain = {
      sort: () => chain,
      limit: () => chain,
      select: () => chain,
      lean: () => Promise.resolve(rows),
    };
    return chain;
  }

  test('skips an identity-less row and names the real account beside it', async () => {
    CommunityFollow.aggregate.mockResolvedValueOnce([
      { _id: 'walletShell', followers: 3 },
      { _id: 'userA', followers: 1 },
    ]);
    User.find.mockReturnValueOnce(namedChain([
      { _id: 'walletShell', username: null, name: null },
      { _id: 'userA', username: 'ada', name: 'Ada Lovelace' },
    ]));

    const res = await request(app()).get('/api/community/suggested').set('x-test-user', 'viewer');

    expect(res.status).toBe(200);
    expect(res.body.users).toHaveLength(1);
    expect(res.body.users[0]).toMatchObject({ id: 'userA', name: 'ada', followers: 1 });
    expect(res.body.users.some((user) => user.name === 'Member')).toBe(false);
  });

  test('falls back to the newest named accounts when the graph is empty', async () => {
    CommunityFollow.aggregate.mockResolvedValueOnce([]);
    User.find.mockReturnValueOnce(namedChain([
      { _id: 'userB', username: 'grace', name: 'Grace Hopper' },
      { _id: 'userC', username: null, name: '  Regan Omondi  ' },
      { _id: 'walletShell', username: null, name: null },
    ]));

    const res = await request(app()).get('/api/community/suggested').set('x-test-user', 'viewer');

    expect(res.status).toBe(200);
    expect(res.body.users.map((user) => user.name)).toEqual(['grace', 'Regan Omondi']);
  });
});

// Real Mongo-shaped ids: blocks and presence only engage for usable ids, and
// these cases are about the gates actually running rather than being skipped.
const AUTHOR = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const VIEWER = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const THIRD = 'cccccccccccccccccccccccc';

function pendingPost(authorId, text = 'under review', endsInMs = 10 * 60 * 1000) {
  return CommunityPost.create({
    authorId,
    text,
    status: 'pending',
    review: { endsAt: new Date(Date.now() + endsInMs), agree: [], disagree: [] },
  });
}

function vote(postId, who, choice) {
  return request(app())
    .post(`/api/community/posts/${postId}/community-vote`)
    .set('x-test-user', who)
    .send({ vote: choice });
}

describe('the pre-publication review window', () => {
  test('a new top-level post waits for the room instead of entering the stream', async () => {
    const res = await post('a thought for the room', AUTHOR);

    expect(res.status).toBe(201);
    expect(res.body.post).toMatchObject({ status: 'pending', kind: 'post' });
    expect(res.body.review).toMatchObject({ needed: 2 });
    expect(res.body.post.review).toMatchObject({ agree: 0, disagree: 0, myVote: null });

    const stream = await request(app()).get('/api/community/posts').set('x-test-user', VIEWER);
    expect(stream.body.posts).toEqual([]);
  });

  test('the author sees their own pending posts; the room sees the queue', async () => {
    const mine = await pendingPost(AUTHOR, 'mine');
    await pendingPost(THIRD, 'theirs');

    const own = await request(app()).get('/api/community/pending').set('x-test-user', AUTHOR);
    expect(own.body.posts.map((row) => row.id)).toEqual([mine._id]);

    const queue = await request(app()).get('/api/community/review').set('x-test-user', AUTHOR);
    expect(queue.body.posts.map((row) => row.text)).toEqual(['theirs']);
  });

  test('only an account with a live socket may vote', async () => {
    const row = await pendingPost(AUTHOR);

    const offline = await vote(row._id, VIEWER, 'agree');
    expect(offline.status).toBe(403);
    expect(offline.body.code).toBe('online_only');

    presence.add(VIEWER, 'socket-1');
    const online = await vote(row._id, VIEWER, 'agree');
    expect(online.status).toBe(200);
    expect(online.body).toMatchObject({ agree: 1, disagree: 0, status: 'pending' });
  });

  test('the author cannot vote on their own window', async () => {
    presence.add(AUTHOR, 'socket-author');
    const row = await pendingPost(AUTHOR);

    const res = await vote(row._id, AUTHOR, 'agree');
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('You cannot vote on your own post');
  });

  test('a majority of agrees publishes at once and tells the author', async () => {
    presence.add(VIEWER, 'socket-1');
    presence.add(THIRD, 'socket-2');
    const row = await pendingPost(AUTHOR);

    const first = await vote(row._id, VIEWER, 'agree');
    expect(first.body.status).toBe('pending');

    const second = await vote(row._id, THIRD, 'agree');
    expect(second.body).toMatchObject({ status: 'published', agree: 2, needed: 2 });

    const stream = await request(app()).get('/api/community/posts').set('x-test-user', THIRD);
    expect(stream.body.posts.map((row2) => row2.id)).toEqual([row._id]);
    expect(notify).toHaveBeenCalledWith(AUTHOR, expect.objectContaining({
      kind: 'system',
      title: 'Your post is live',
    }));
  });

  test('a majority of disagrees rejects it and the author is told the room voted it down', async () => {
    presence.add(VIEWER, 'socket-1');
    presence.add(THIRD, 'socket-2');
    const row = await pendingPost(AUTHOR);

    await vote(row._id, VIEWER, 'disagree');
    const second = await vote(row._id, THIRD, 'disagree');

    expect(second.body).toMatchObject({ status: 'rejected', disagree: 2 });
    const stream = await request(app()).get('/api/community/posts').set('x-test-user', THIRD);
    expect(stream.body.posts).toEqual([]);
    expect(notify).toHaveBeenCalledWith(AUTHOR, expect.objectContaining({
      title: 'The community voted against your post',
    }));
  });

  test('a window that closes undecided is rejected rather than published silently', async () => {
    presence.add(VIEWER, 'socket-1');
    const row = await pendingPost(AUTHOR, 'ran out', -1000);

    const res = await vote(row._id, VIEWER, 'agree');
    expect(res.status).toBe(409);
    expect(mockPosts.find((p) => p._id === row._id).status).toBe('rejected');
  });

  test('replies and quotes skip the queue; moderators do too', async () => {
    const root = await CommunityPost.create({ authorId: AUTHOR, text: 'root' });
    const reply = await request(app())
      .post('/api/community/posts')
      .set('x-test-user', VIEWER)
      .send({ text: 'a reply', parentId: root._id });
    expect(reply.status).toBe(201);
    expect(reply.body.post.status).toBe('published');
    expect(reply.body.review).toBeNull();

    const announcement = await postLive('announcement', THIRD);
    expect(announcement.body.post.status).toBe('published');
    expect(announcement.body.review).toBeNull();
  });
});

describe('blocking', () => {
  test('a block hides the pair from each other in the stream and severs the connection', async () => {
    mockAuthors = [
      { _id: AUTHOR, username: 'ada', name: 'Ada', avatarUrl: null },
      { _id: VIEWER, username: 'grace', name: 'Grace', avatarUrl: null },
      { _id: THIRD, username: 'linus', name: 'Linus', avatarUrl: null },
    ];
    await CommunityPost.create({ authorId: AUTHOR, text: 'from ada' });

    const on = await request(app()).post(`/api/community/users/${AUTHOR}/block`).set('x-test-user', VIEWER);
    expect(on.body).toEqual({ success: true, blocked: true });
    expect(CommunityFollow.deleteMany).toHaveBeenCalled();

    const hidden = await request(app()).get('/api/community/posts').set('x-test-user', VIEWER);
    expect(hidden.body.posts).toEqual([]);
    const unaffected = await request(app()).get('/api/community/posts').set('x-test-user', THIRD);
    expect(unaffected.body.posts.map((row) => row.text)).toEqual(['from ada']);

    const profile = await request(app()).get(`/api/community/users/${AUTHOR}`).set('x-test-user', VIEWER);
    expect(profile.body.user).toMatchObject({ isBlocked: true, balance: null });

    const off = await request(app()).post(`/api/community/users/${AUTHOR}/block`).set('x-test-user', VIEWER);
    expect(off.body).toEqual({ success: true, blocked: false });
    const restored = await request(app()).get('/api/community/posts').set('x-test-user', VIEWER);
    expect(restored.body.posts.map((row) => row.text)).toEqual(['from ada']);
  });

  test('a blocked account cannot vote on the blocker\'s pending post, even while online', async () => {
    mockBlocks.push({ _id: 'block-1', blockerId: AUTHOR, blockedId: VIEWER, createdAt: new Date() });
    presence.add(VIEWER, 'socket-1');
    const row = await pendingPost(AUTHOR);

    const res = await vote(row._id, VIEWER, 'agree');
    expect(res.status).toBe(404);
  });

  test('the block list names who the viewer blocked, and self/invalid targets are refused', async () => {
    mockAuthors = [{ _id: AUTHOR, username: 'ada', name: 'Ada', avatarUrl: null }];
    await request(app()).post(`/api/community/users/${AUTHOR}/block`).set('x-test-user', VIEWER);

    const list = await request(app()).get('/api/community/blocks').set('x-test-user', VIEWER);
    expect(list.body.users).toEqual([
      expect.objectContaining({ id: AUTHOR, name: 'ada' }),
    ]);

    expect((await request(app()).post(`/api/community/users/${VIEWER}/block`).set('x-test-user', VIEWER)).status).toBe(400);
    expect((await request(app()).post('/api/community/users/not-an-id/block').set('x-test-user', VIEWER)).status).toBe(400);
  });
});

describe('balance sharing', () => {
  beforeEach(() => {
    mockAuthors = [{
      _id: AUTHOR,
      username: 'ada',
      name: 'Ada',
      avatarUrl: null,
      mlpts_balance: 12.5,
      walletAddress: 'mall1testwalletaddressxxxxxxxxxxxxxxxxxxxxxxx',
    }];
  });

  const profileAs = (viewer) => request(app()).get(`/api/community/users/${AUTHOR}`).set('x-test-user', viewer);

  test('a connection sees the balance when the account opted in', async () => {
    mockSettings.set(AUTHOR, { userId: AUTHOR, privacy: { showBalance: true, balanceHiddenFrom: [] } });
    CommunityFollow.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const res = await profileAs(VIEWER);
    expect(res.body.user).toMatchObject({
      sharesBalance: true,
      connection: true,
      balance: { mlpts: 12.5, mlcns: 5 },
    });
  });

  test('opting in is not enough without a connection, and a per-person opt-out wins', async () => {
    mockSettings.set(AUTHOR, { userId: AUTHOR, privacy: { showBalance: true, balanceHiddenFrom: [] } });

    const stranger = await profileAs(VIEWER);
    expect(stranger.body.user.balance).toBeNull();

    CommunityFollow.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    mockSettings.set(AUTHOR, { userId: AUTHOR, privacy: { showBalance: true, balanceHiddenFrom: [VIEWER] } });
    const excluded = await profileAs(VIEWER);
    expect(excluded.body.user.balance).toBeNull();
  });

  test('the switch off keeps the balance private even from a connection', async () => {
    mockSettings.set(AUTHOR, { userId: AUTHOR, privacy: { showBalance: false, balanceHiddenFrom: [] } });
    CommunityFollow.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    const res = await profileAs(VIEWER);
    expect(res.body.user).toMatchObject({ sharesBalance: false, balance: null });
  });

  test('the owner always sees their own balance', async () => {
    mockSettings.set(AUTHOR, { userId: AUTHOR, privacy: { showBalance: false, balanceHiddenFrom: [] } });

    const res = await profileAs(AUTHOR);
    expect(res.body.user).toMatchObject({ isSelf: true, balance: { mlpts: 12.5, mlcns: 5 } });
  });

  test('the sharing switch and its per-person list are written from one endpoint', async () => {
    mockAuthors = [...mockAuthors, { _id: VIEWER, username: 'grace', name: 'Grace', avatarUrl: null }];
    const put = await request(app())
      .put('/api/community/me/balance-sharing')
      .set('x-test-user', AUTHOR)
      .send({ enabled: true, hiddenFrom: [VIEWER, 'not-an-id'] });
    expect(put.body).toMatchObject({ enabled: true, hiddenFrom: [VIEWER] });

    const get = await request(app()).get('/api/community/me/balance-sharing').set('x-test-user', AUTHOR);
    expect(get.body.enabled).toBe(true);
  });
});

describe('profile details and registration import', () => {
  beforeEach(() => {
    mockAuthors = [{
      _id: AUTHOR,
      username: 'ada',
      name: 'Ada Lovelace',
      avatarUrl: '/uploads/avatars/ada.png',
      bio: null,
      createdAt: new Date('2026-01-02T00:00:00Z'),
    }];
  });

  test('name, username and bio are edited together and validated', async () => {
    User.exists.mockResolvedValueOnce(false);
    const res = await request(app())
      .patch('/api/community/me')
      .set('x-test-user', AUTHOR)
      .send({ bio: 'Countess of computing', name: 'Ada L.', username: 'Ada_New' });

    expect(res.body).toEqual({
      success: true,
      bio: 'Countess of computing',
      name: 'Ada L.',
      username: 'ada_new',
    });

    const bad = await request(app())
      .patch('/api/community/me')
      .set('x-test-user', AUTHOR)
      .send({ username: 'no spaces allowed' });
    expect(bad.status).toBe(400);
  });

  test('the account endpoint offers exactly the fields a profile may import', async () => {
    const res = await request(app()).get('/api/community/me/account').set('x-test-user', AUTHOR);

    expect(res.body.account).toMatchObject({
      name: 'Ada Lovelace',
      username: 'ada',
      avatarUrl: '/uploads/avatars/ada.png',
      bio: null,
    });
    // Encrypted PII is not a social profile field.
    expect(Object.keys(res.body.account).sort()).toEqual(['avatarUrl', 'bio', 'joinedAt', 'name', 'username']);
  });
});
