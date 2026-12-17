/**
 * The social graph around the timeline: replies and threads, reposts and quotes,
 * bookmarks, follows and the Following tab, profiles, suggestions, trends,
 * search, the activity tab, polls and media hardening.
 *
 * routes/community.js is the only surface under test. The stores below are a
 * small in-memory spine rather than a database double: every assertion is about
 * what the route decides, so the mocks implement exactly the query shapes the
 * feed service issues and nothing else. A query the service starts issuing
 * without a test noticing would surface here as an empty or wrong list.
 */
const request = require('supertest');
const express = require('express');

const A = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const B = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const C = 'cccccccccccccccccccccccc';
const D = 'dddddddddddddddddddddddd';

const mockPosts = [];
const mockEdges = [];
const mockEvents = [];
const mockUsers = [];
const mockHidden = new Set();
const mockSeq = { n: 1 };

function mockNextId() {
  return String(mockSeq.n++).padStart(24, '0');
}

function mockNow(i) {
  return new Date(Date.now() + i * 1000);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

jest.mock('../models/CommunityPost', () => {
  function matches(post, filter) {
    if (filter.removed !== undefined && post.removed !== filter.removed) return false;
    if (filter.parentId !== undefined) {
      if (filter.parentId === null) {
        if (post.parentId) return false;
      } else if (filter.parentId.$ne !== undefined) {
        if (!post.parentId) return false;
      } else if (String(post.parentId) !== String(filter.parentId)) {
        return false;
      }
    }
    if (filter.rootId !== undefined && String(post.rootId) !== String(filter.rootId)) return false;
    if (filter.authorId !== undefined) {
      if (typeof filter.authorId === 'object' && filter.authorId.$in) {
        if (!filter.authorId.$in.map(String).includes(String(post.authorId))) return false;
      } else if (String(post.authorId) !== String(filter.authorId)) {
        return false;
      }
    }
    if (filter.status !== undefined) {
      const status = post.status || 'published';
      if (typeof filter.status === 'string' && status !== filter.status) return false;
      if (filter.status.$nin && filter.status.$nin.includes(status)) return false;
    }
    if (filter['review.endsAt'] && filter['review.endsAt'].$lte) {
      const endsAt = post.review?.endsAt ? new Date(post.review.endsAt) : null;
      if (!endsAt || endsAt > filter['review.endsAt'].$lte) return false;
    }
    if (filter.hashtags !== undefined && !(post.hashtags || []).includes(filter.hashtags)) return false;
    if (filter.text instanceof RegExp && !filter.text.test(post.text || '')) return false;
    if (filter.likes !== undefined && !(post.likes || []).map(String).includes(String(filter.likes))) return false;
    if (filter.bookmarks !== undefined && !(post.bookmarks || []).map(String).includes(String(filter.bookmarks))) return false;
    if (filter['media.0'] && filter['media.0'].$exists && !(post.media || []).length) return false;
    if (filter._id && filter._id.$in && !filter._id.$in.map(String).includes(String(post._id))) return false;
    if (filter.createdAt && filter.createdAt.$lt && !(post.createdAt < filter.createdAt.$lt)) return false;
    return true;
  }

  function cloneWithSave(doc) {
    const clone = { ...doc, markModified: () => {} };
    clone.save = async () => {
      Object.assign(doc, {
        text: clone.text,
        likes: clone.likes,
        bookmarks: clone.bookmarks,
        reposts: clone.reposts,
        poll: clone.poll,
        replyCount: clone.replyCount,
        quoteCount: clone.quoteCount,
        status: clone.status,
        review: clone.review,
        rewardPoints: clone.rewardPoints,
        removed: clone.removed,
      });
      return doc;
    };
    return clone;
  }

  return {
    create: jest.fn(async (input) => {
      const doc = {
        _id: mockNextId(),
        authorId: String(input.authorId),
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
        createdAt: mockNow(mockPosts.length),
      };
      doc.save = async () => doc;
      mockPosts.push(doc);
      return doc;
    }),
    findById: jest.fn((id) => {
      const doc = mockPosts.find((post) => String(post._id) === String(id));
      const clone = doc ? cloneWithSave(doc) : null;
      // Awaitable directly (routes load a document to save) and chainable with
      // .lean() (the thread reader asks for plain rows).
      const chain = {
        lean: () => Promise.resolve(clone),
        then: (resolve) => resolve(clone),
      };
      return chain;
    }),
    findOne: jest.fn(async (filter) => {
      const doc = mockPosts.find((post) => (
        String(post.authorId) === String(filter.authorId)
        && String(post.repostOf) === String(filter.repostOf)
        && (filter.text === undefined || post.text === filter.text)
      ));
      return doc ? { ...doc } : null;
    }),
    find: jest.fn((filter = {}) => {
      const chain = {
        _sort: null,
        _limit: null,
        sort: (spec) => { chain._sort = spec; return chain; },
        limit: (max) => { chain._limit = max; return chain; },
        lean: () => chain,
        then: (resolve, reject) => {
          try {
            let rows = mockPosts.filter((post) => matches(post, filter));
            if (chain._sort && chain._sort.createdAt) {
              const dir = chain._sort.createdAt;
              rows = [...rows].sort((a, b) => (dir < 0 ? b.createdAt - a.createdAt : a.createdAt - b.createdAt));
            } else {
              rows = [...rows].sort((a, b) => b.createdAt - a.createdAt);
            }
            if (chain._limit) rows = rows.slice(0, chain._limit);
            resolve(rows.map((post) => ({ ...post })));
          } catch (error) {
            reject(error);
          }
        },
      };
      return chain;
    }),
    updateOne: jest.fn(async (filter, update) => {
      const doc = mockPosts.find((post) => String(post._id) === String(filter._id));
      if (!doc) return { acknowledged: true, modifiedCount: 0 };
      if (update.$inc) {
        for (const [key, value] of Object.entries(update.$inc)) {
          doc[key] = Number(doc[key] || 0) + value;
        }
      }
      if (update.$pull && update.$pull.reposts) {
        doc.reposts = (doc.reposts || []).filter((id) => String(id) !== String(update.$pull.reposts));
      }
      return { acknowledged: true, modifiedCount: 1 };
    }),
    deleteOne: jest.fn(async (filter) => {
      const index = mockPosts.findIndex((post) => String(post._id) === String(filter._id));
      if (index >= 0) mockPosts.splice(index, 1);
      return { deletedCount: index >= 0 ? 1 : 0 };
    }),
    countDocuments: jest.fn(async (filter = {}) => mockPosts.filter((post) => matches(post, filter)).length),
    aggregate: jest.fn(async (pipeline) => {
      const match = pipeline.find((stage) => stage.$match)?.$match || {};
      const limit = pipeline.find((stage) => stage.$limit)?.$limit || 10;
      const counts = new Map();
      for (const post of mockPosts) {
        if (post.removed) continue;
        if (match.createdAt && match.createdAt.$gte && post.createdAt < match.createdAt.$gte) continue;
        for (const tag of post.hashtags || []) counts.set(tag, (counts.get(tag) || 0) + 1);
      }
      return [...counts.entries()]
        .map(([tag, posts]) => ({ _id: tag, posts }))
        .sort((a, b) => b.posts - a.posts)
        .slice(0, limit);
    }),
  };
});

jest.mock('../models/CommunityFollow', () => {
  function edgeList(followerId) {
    return mockEdges
      .filter((edge) => String(edge.followerId) === String(followerId))
      .map((edge) => ({ ...edge }));
  }
  return {
    find: jest.fn((filter) => ({
      select: () => ({ lean: () => Promise.resolve(edgeList(filter.followerId)) }),
    })),
    findOne: jest.fn(async (filter) => (
      mockEdges.find((edge) => String(edge.followerId) === String(filter.followerId)
        && String(edge.followingId) === String(filter.followingId)) || null
    )),
    create: jest.fn(async (input) => {
      const edge = { _id: mockNextId(), followerId: String(input.followerId), followingId: String(input.followingId) };
      mockEdges.push(edge);
      return edge;
    }),
    deleteOne: jest.fn(async (filter) => {
      const index = mockEdges.findIndex((edge) => String(edge._id) === String(filter._id));
      if (index >= 0) mockEdges.splice(index, 1);
      return { deletedCount: index >= 0 ? 1 : 0 };
    }),
    countDocuments: jest.fn(async (filter) => mockEdges.filter((edge) => (
      Object.entries(filter).every(([key, value]) => String(edge[key]) === String(value))
    )).length),
    exists: jest.fn(async (filter) => (
      mockEdges.some((edge) => String(edge.followerId) === String(filter.followerId)
        && String(edge.followingId) === String(filter.followingId)) ? { _id: 'edge' } : null
    )),
    aggregate: jest.fn(async () => {
      const counts = new Map();
      for (const edge of mockEdges) {
        counts.set(edge.followingId, (counts.get(edge.followingId) || 0) + 1);
      }
      return [...counts.entries()]
        .map(([id, followers]) => ({ _id: id, followers }))
        .sort((a, b) => b.followers - a.followers);
    }),
  };
});

jest.mock('../models/CommunityEvent', () => ({
  create: jest.fn(async (input) => {
    const event = {
      _id: mockNextId(),
      type: input.type,
      actorId: String(input.actorId),
      recipientId: String(input.recipientId),
      postId: input.postId ? String(input.postId) : null,
      excerpt: input.excerpt || null,
      readAt: null,
      createdAt: mockNow(mockEvents.length),
    };
    mockEvents.push(event);
    return event;
  }),
  find: jest.fn((filter) => ({
    sort: () => ({
      limit: () => ({
        lean: () => Promise.resolve(mockEvents.filter((event) => String(event.recipientId) === String(filter.recipientId))),
      }),
    }),
  })),
  countDocuments: jest.fn(async (filter) => mockEvents.filter((event) => (
    String(event.recipientId) === String(filter.recipientId) && !event.readAt
  )).length),
  updateMany: jest.fn(async (filter) => {
    mockEvents
      .filter((event) => String(event.recipientId) === String(filter.recipientId) && !event.readAt)
      .forEach((event) => { event.readAt = new Date(); });
    return { modifiedCount: mockEvents.length };
  }),
}));

jest.mock('../models/CommunityTip', () => ({
  aggregate: jest.fn(async () => []),
}));

jest.mock('../models/user', () => {
  function matches(user, filter) {
    if (filter._id) {
      if (filter._id.$in && !filter._id.$in.map(String).includes(String(user._id))) return false;
      if (filter._id.$ne && String(user._id) === String(filter._id.$ne)) return false;
      if (typeof filter._id === 'string' && String(user._id) !== filter._id) return false;
    }
    if (filter.erasedAt === null && user.erasedAt) return false;
    if (filter.$or && !filter.$or.some((cond) => {
      const field = Object.keys(cond)[0];
      return cond[field] instanceof RegExp ? cond[field].test(user[field] || '') : false;
    })) return false;
    for (const [key, value] of Object.entries(filter)) {
      if (value instanceof RegExp && !value.test(user[key] || '')) return false;
    }
    return true;
  }
  return {
    find: jest.fn((filter) => {
      const chain = {
        _limit: null,
        select: () => chain,
        sort: () => chain,
        limit: (max) => { chain._limit = max; return chain; },
        lean: () => chain,
        then: (resolve) => {
          let rows = mockUsers.filter((user) => matches(user, filter || {}));
          if (chain._limit) rows = rows.slice(0, chain._limit);
          resolve(rows.map((user) => ({ ...user })));
        },
      };
      return chain;
    }),
    findById: jest.fn((id) => {
      const user = mockUsers.find((candidate) => String(candidate._id) === String(id));
      const clone = user ? { ...user } : null;
      if (clone) {
        clone.save = async () => {
          Object.assign(user, { bio: clone.bio });
          return user;
        };
      }
      const chain = {
        select: () => chain,
        lean: () => Promise.resolve(user ? { ...user } : null),
        then: (resolve) => resolve(clone),
      };
      return chain;
    }),
    decryptUserPii: jest.fn((user) => user),
    exists: jest.fn(async (filter) => (
      mockUsers.some((user) => String(user._id) === String(filter._id)) ? { _id: filter._id } : null
    )),
  };
});

jest.mock('../utils/profileVisibility', () => ({
  privacyByAccount: jest.fn(async () => mockHidden),
  isDiscoverable: jest.fn((hidden, id) => !hidden.has(String(id))),
}));

jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn(async () => {}),
}));

// Blocks, balance sharing and engagement rewards are exercised by
// community.test.js; here their stores answer "nothing blocked, nothing
// shared, nothing paid" so the social-graph assertions stay about the graph.
jest.mock('../services/communityBlocks', () => ({
  blockedIdsFor: jest.fn(async () => []),
  isBlockedPair: jest.fn(async () => false),
}));

jest.mock('../models/CommunityBlock', () => ({
  find: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve([]) }) })),
  findOne: jest.fn(async () => null),
  exists: jest.fn(async () => null),
  create: jest.fn(async (input) => ({ ...input })),
  deleteOne: jest.fn(async () => ({ deletedCount: 1 })),
}));

jest.mock('../models/UserSettings', () => ({
  findOne: jest.fn(() => ({
    select: () => ({ lean: () => Promise.resolve(null) }),
  })),
  findOneAndUpdate: jest.fn(async () => ({ privacy: { showBalance: false, balanceHiddenFrom: [] } })),
}));

jest.mock('../services/communityRewards', () => ({
  RATES: { like: 0.02, reply: 0.1, repost: 0.1, quote: 0.15 },
  PER_POST_CAP: 2,
  DAILY_CAP: 10,
  award: jest.fn(async () => null),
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

const routes = require('../routes/community');

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/community', routes);
  return instance;
}

function as(who, role) {
  // supertest only exposes .set() once an HTTP verb has been chosen, so the
  // header is applied per request rather than to a bare app handle.
  const instance = app();
  const verb = (method) => (path) => {
    const req = request(instance)[method](path).set('x-test-user', who);
    return role ? req.set('x-test-role', role) : req;
  };
  return { get: verb('get'), post: verb('post'), delete: verb('delete'), patch: verb('patch') };
}

/** Create a stored post directly, bypassing the route's per-account limiter. */
function seed(authorId, overrides = {}) {
  const doc = {
    _id: mockNextId(),
    authorId,
    text: overrides.text ?? 'seeded',
    parentId: overrides.parentId ?? null,
    rootId: overrides.rootId ?? null,
    repostOf: overrides.repostOf ?? null,
    media: overrides.media ?? [],
    hashtags: overrides.hashtags ?? [],
    poll: overrides.poll ?? null,
    status: overrides.status ?? 'published',
    review: overrides.review ?? null,
    rewardPoints: overrides.rewardPoints ?? 0,
    likes: [],
    bookmarks: [],
    reposts: [],
    replyCount: 0,
    quoteCount: 0,
    removed: false,
    createdAt: mockNow(mockPosts.length),
  };
  doc.save = async () => doc;
  mockPosts.push(doc);
  return doc;
}

function captureSocket() {
  const sent = [];
  global.io = {
    to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }),
  };
  return sent;
}

beforeEach(() => {
  mockPosts.length = 0;
  mockEdges.length = 0;
  mockEvents.length = 0;
  mockUsers.length = 0;
  mockSeq.n = 1;
  mockHidden.clear();
  delete global.io;
  mockUsers.push(
    { _id: A, username: 'ada', name: 'Ada Lovelace', avatarUrl: '/uploads/avatars/ada.png', bio: 'first programmer', createdAt: new Date() },
    { _id: B, username: 'grace', name: 'Grace Hopper', avatarUrl: null, bio: null, createdAt: new Date() },
    { _id: C, username: 'linus', name: 'Linus', avatarUrl: null, bio: null, createdAt: new Date() },
    { _id: D, username: 'dennis', name: 'Dennis', avatarUrl: null, bio: null, createdAt: new Date() },
  );
  jest.clearAllMocks();
});

describe('replies and threads', () => {
  test('a reply carries its parent and root, counts up, and lands in the thread', async () => {
    const root = seed(A, { text: 'root' });
    const res = await as(B).post('/api/community/posts').send({ text: 'first reply', parentId: root._id });

    expect(res.status).toBe(201);
    expect(res.body.post).toMatchObject({ kind: 'reply', parentId: root._id, rootId: root._id });
    expect(root.replyCount).toBe(1);

    const thread = await as(B).get(`/api/community/posts/${root._id}`);
    expect(thread.status).toBe(200);
    expect(thread.body.post.id).toBe(root._id);
    expect(thread.body.replies.map((row) => row.text)).toEqual(['first reply']);

    // The Home stream is top-level only: the reply is not a timeline row.
    const home = await as(C).get('/api/community/posts');
    expect(home.body.posts.map((row) => row.id)).toEqual([root._id]);
  });

  test('a reply to a reply keeps the root and counts on both ancestors', async () => {
    const root = seed(A, { text: 'root' });
    const reply = seed(B, { text: 'reply', parentId: root._id, rootId: root._id });

    const res = await as(C).post('/api/community/posts').send({ text: 'nested', parentId: reply._id });
    expect(res.status).toBe(201);
    expect(res.body.post).toMatchObject({ parentId: reply._id, rootId: root._id });
    expect(reply.replyCount).toBe(1);
    expect(root.replyCount).toBe(1);

    const thread = await as(C).get(`/api/community/posts/${root._id}`);
    expect(thread.body.replies.map((row) => row.text)).toEqual(['reply', 'nested']);
  });

  test('removing a reply rolls its parent count back', async () => {
    const root = seed(A);
    const reply = seed(B, { text: 'gone soon', parentId: root._id, rootId: root._id });
    root.replyCount = 1;

    const res = await as(B).delete(`/api/community/posts/${reply._id}`).send({});
    expect(res.status).toBe(200);
    expect(root.replyCount).toBe(0);
  });

  test('a malformed thread id is a client error and a missing one is a 404', async () => {
    expect((await as(A).get('/api/community/posts/not-an-id')).status).toBe(400);
    expect((await as(A).get('/api/community/posts/000000000000000000000099')).status).toBe(404);
  });
});

describe('reposts and quotes', () => {
  test('a repost is a pointer row in the feed and a button state on the original', async () => {
    const original = seed(A, { text: 'worth sharing' });
    const sent = captureSocket();

    const first = await as(B).post(`/api/community/posts/${original._id}/repost`);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ reposted: true, reposts: 1 });
    expect(first.body.post).toMatchObject({
      kind: 'repost',
      text: '',
      repostOf: { id: original._id, text: 'worth sharing' },
    });
    expect(original.reposts).toHaveLength(1);
    expect(sent.map((m) => m.event)).toContain('community:post');

    const feedAsC = await as(C).get('/api/community/posts');
    expect(feedAsC.body.posts.map((row) => row.kind).sort()).toEqual(['post', 'repost']);

    const second = await as(B).post(`/api/community/posts/${original._id}/repost`);
    expect(second.body).toMatchObject({ reposted: false, reposts: 0 });
    expect(original.reposts).toHaveLength(0);
  });

  test('you cannot repost your own post', async () => {
    const original = seed(A);
    const res = await as(A).post(`/api/community/posts/${original._id}/repost`);
    expect(res.status).toBe(400);
  });

  test('a quote is a row with your words and a count on the original', async () => {
    const original = seed(A, { text: 'hot take' });
    const res = await as(B).post('/api/community/posts').send({ text: 'my take', repostOf: original._id });

    expect(res.status).toBe(201);
    expect(res.body.post).toMatchObject({ kind: 'quote', text: 'my take' });
    expect(res.body.post.repostOf).toMatchObject({ id: original._id, text: 'hot take' });
    expect(original.quoteCount).toBe(1);
  });
});

describe('bookmarks', () => {
  test('bookmarking is private, toggled, and drives the bookmarks shelf only', async () => {
    const post = seed(A, { text: 'keep for later' });
    const sent = captureSocket();

    const on = await as(B).post(`/api/community/posts/${post._id}/bookmark`);
    expect(on.body).toMatchObject({ bookmarked: true, bookmarks: 1 });
    expect(sent).toHaveLength(0);

    const mine = await as(B).get('/api/community/bookmarks');
    expect(mine.body.posts.map((row) => row.id)).toEqual([post._id]);
    expect(mine.body.posts[0].bookmarked).toBe(true);

    const theirs = await as(C).get('/api/community/bookmarks');
    expect(theirs.body.posts).toEqual([]);

    const off = await as(B).post(`/api/community/posts/${post._id}/bookmark`);
    expect(off.body).toMatchObject({ bookmarked: false, bookmarks: 0 });
  });
});

describe('follows and the Following tab', () => {
  test('following toggles the edge, the count and the profile flag', async () => {
    const on = await as(B).post(`/api/community/users/${A}/follow`);
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ success: true, following: true, followers: 1 });

    const profile = await as(B).get(`/api/community/users/${A}`);
    expect(profile.body.user).toMatchObject({ isFollowing: true, followers: 1, isSelf: false });
    expect(profile.body.user.name).toBe('ada');

    const off = await as(B).post(`/api/community/users/${A}/follow`);
    expect(off.body).toMatchObject({ following: false, followers: 0 });
  });

  test('you cannot follow yourself, and an unknown account is a 404', async () => {
    expect((await as(A).post(`/api/community/users/${A}/follow`)).status).toBe(400);
    expect((await as(A).post('/api/community/users/000000000000000000000099/follow')).status).toBe(404);
  });

  test('the Following tab is your own posts plus the accounts you follow', async () => {
    seed(A, { text: 'from ada' });
    seed(B, { text: 'from grace' });
    seed(C, { text: 'from linus' });
    await as(B).post(`/api/community/users/${A}/follow`);

    const tab = await as(B).get('/api/community/posts?tab=following');
    expect(tab.body.posts.map((row) => row.text).sort()).toEqual(['from ada', 'from grace']);
  });

  test('a hidden account reads as Member on its profile', async () => {
    mockHidden.add(A);
    const profile = await as(B).get(`/api/community/users/${A}`);
    expect(profile.body.user).toMatchObject({ name: 'Member', username: null, avatarUrl: null });
  });

  test('profile tabs separate posts, replies and media, and likes stay self-only', async () => {
    const root = seed(A, { text: 'top level' });
    seed(A, { text: 'a reply', parentId: root._id, rootId: root._id });
    seed(A, { text: 'with picture', media: ['/uploads/community/pic.png'] });

    const posts = await as(B).get(`/api/community/users/${A}/posts`);
    expect(posts.body.posts.map((row) => row.text).sort()).toEqual(['top level', 'with picture']);

    const replies = await as(B).get(`/api/community/users/${A}/posts?tab=replies`);
    expect(replies.body.posts.map((row) => row.text)).toEqual(['a reply']);

    const media = await as(B).get(`/api/community/users/${A}/posts?tab=media`);
    expect(media.body.posts.map((row) => row.text)).toEqual(['with picture']);

    expect((await as(B).get(`/api/community/users/${A}/posts?tab=likes`)).status).toBe(403);
    expect((await as(A).get(`/api/community/users/${A}/posts?tab=likes`)).status).toBe(200);
  });

  test('suggestions rank by followers and exclude you and who you follow', async () => {
    await as(B).post(`/api/community/users/${A}/follow`);
    await as(C).post(`/api/community/users/${A}/follow`);
    await as(A).post(`/api/community/users/${D}/follow`);
    await as(C).post(`/api/community/users/${D}/follow`);

    const res = await as(B).get('/api/community/suggested');
    expect(res.body.users.map((user) => user.id)).toEqual([D]);
    expect(res.body.users[0].username).toBe('dennis');
  });
});

describe('trends and search', () => {
  test('trends count hashtags across the recent timeline, most used first', async () => {
    seed(A, { text: 'hello #Mallchain #crypto', hashtags: ['mallchain', 'crypto'] });
    seed(B, { text: 'again #mallchain', hashtags: ['mallchain'] });

    const res = await as(A).get('/api/community/trends');
    expect(res.body.trends[0]).toEqual({ tag: 'mallchain', posts: 2 });
    expect(res.body.trends.map((row) => row.tag)).toContain('crypto');
  });

  test('search matches post text and account handles', async () => {
    seed(A, { text: 'I love mallchain' });
    seed(B, { text: 'nothing to see' });

    const res = await as(C).get('/api/community/search?q=mallchain');
    expect(res.status).toBe(200);
    expect(res.body.posts.map((row) => row.text)).toEqual(['I love mallchain']);

    const handle = await as(C).get('/api/community/search?q=ada');
    expect(handle.body.users.map((user) => user.username)).toEqual(['ada']);

    const blank = await as(C).get('/api/community/search?q=');
    expect(blank.body).toEqual({ query: '', posts: [], users: [] });
  });
});

describe('activity tab', () => {
  test('likes, replies and follows land in the recipient activity feed, unread first', async () => {
    const post = seed(A, { text: 'like me' });
    await as(B).post(`/api/community/posts/${post._id}/like`);
    await as(B).post('/api/community/posts').send({ text: 'replying', parentId: post._id });
    await as(B).post(`/api/community/users/${A}/follow`);
    await flush();

    const res = await as(A).get('/api/community/notifications');
    expect(res.status).toBe(200);
    expect(res.body.unread).toBe(3);
    expect(res.body.events.map((event) => event.type).sort()).toEqual(['follow', 'like', 'reply']);
    expect(res.body.events[0].actor.username).toBe('grace');

    await as(A).post('/api/community/notifications/read');
    const after = await as(A).get('/api/community/notifications');
    expect(after.body.unread).toBe(0);
    expect(after.body.events.every((event) => event.read)).toBe(true);
  });
});

describe('polls', () => {
  test('a poll records one vote and moves it when the voter changes their mind', async () => {
    const sent = captureSocket();
    // A moderator's post skips the pre-publication review, so the poll is live
    // for the vote below; the review window has its own suite.
    const created = await as(A, 'admin').post('/api/community/posts').send({
      text: 'pick one',
      poll: { options: ['tea', 'coffee'], endsAtHours: 24 },
    });
    expect(created.status).toBe(201);
    expect(created.body.post.poll).toMatchObject({ total: 0, myVote: null });
    expect(created.body.post.poll.options).toHaveLength(2);

    const id = created.body.post.id;
    const first = await as(B).post(`/api/community/posts/${id}/vote`).send({ option: 1 });
    expect(first.body.poll).toMatchObject({ total: 1, myVote: 1 });

    const moved = await as(B).post(`/api/community/posts/${id}/vote`).send({ option: 0 });
    expect(moved.body.poll).toMatchObject({ total: 1, myVote: 0 });
    expect(moved.body.poll.options[0].votes).toBe(1);
    expect(moved.body.poll.options[1].votes).toBe(0);
    expect(sent.map((m) => m.event)).toContain('community:poll');
  });

  test('a poll needs two options, and a closed poll refuses votes', async () => {
    const bad = await as(A).post('/api/community/posts').send({ text: 'x', poll: { options: ['only one'] } });
    expect(bad.status).toBe(400);

    const created = await as(A, 'admin').post('/api/community/posts').send({
      text: 'closing',
      poll: { options: ['a', 'b'], endsAtHours: 1 },
    });
    mockPosts.find((post) => post._id === created.body.post.id).poll.endsAt = new Date(Date.now() - 1000);

    const vote = await as(B).post(`/api/community/posts/${created.body.post.id}/vote`).send({ option: 0 });
    expect(vote.status).toBe(400);
    expect(vote.body.error).toBe('This poll has closed');
  });
});

describe('media hardening', () => {
  test('only community upload paths survive, and the cap is four', async () => {
    const res = await as(A).post('/api/community/posts').send({
      text: 'pictures',
      media: [
        '/uploads/community/good.png',
        'https://mallchain.network/uploads/community/also-good.png',
        'https://evil.example/tracker.png',
        '/uploads/products/not-community.png',
        '/uploads/community/five.png',
        '/uploads/community/six.png',
        '/uploads/community/seven.png',
      ],
    });

    expect(res.status).toBe(201);
    expect(res.body.post.media).toEqual([
      '/uploads/community/good.png',
      'https://mallchain.network/uploads/community/also-good.png',
      '/uploads/community/five.png',
      '/uploads/community/six.png',
    ]);
  });

  test('a media-only post is allowed; a post with nothing at all is not', async () => {
    const mediaOnly = await as(A).post('/api/community/posts').send({ media: ['/uploads/community/pic.png'] });
    expect(mediaOnly.status).toBe(201);
    expect(mediaOnly.body.post.text).toBe('');

    const empty = await as(B).post('/api/community/posts').send({ text: '   ' });
    expect(empty.status).toBe(400);
  });
});

describe('profile bio', () => {
  test('the bio is cleaned, capped at 160 and written to the account', async () => {
    const res = await as(B).patch('/api/community/me').send({ bio: `  hello\u200B ${'x'.repeat(200)}  ` });
    expect(res.status).toBe(200);
    expect(res.body.bio).toHaveLength(160);
    expect(res.body.bio.startsWith('hello')).toBe(true);
    expect(mockUsers.find((user) => user._id === B).bio).toHaveLength(160);
  });
});
