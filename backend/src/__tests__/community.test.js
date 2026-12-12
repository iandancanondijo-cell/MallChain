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
let mockAuthors = [];

jest.mock('../models/CommunityPost', () => ({
  create: jest.fn(async (input) => {
    if (input.text.length > 800) {
      const err = new Error('Path `text` is longer than the maximum allowed length of `800`.');
      err.name = 'ValidationError';
      throw err;
    }
    const doc = {
      _id: String(mockSeq.n++).padStart(24, '0'),
      authorId: input.authorId,
      text: input.text,
      likes: [],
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
    const clone = { ...doc };
    // The clone carries the edits back to the stored row, whatever they are —
    // removal flags and like lists both go through this one save.
    clone.save = async () => {
      Object.assign(doc, {
        likes: clone.likes,
        removed: clone.removed,
        removedBy: clone.removedBy,
        removedReason: clone.removedReason,
        removedAt: clone.removedAt,
      });
      return doc;
    };
    return clone;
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
            if (filter.authorId !== undefined && String(p.authorId) !== String(filter.authorId)) return false;
            if (filter.createdAt && filter.createdAt.$lt && !(p.createdAt < filter.createdAt.$lt)) return false;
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
  updateMany: jest.fn(async (filter, update) => {
    const rows = mockPosts.filter((p) => String(p.authorId) === String(filter.authorId));
    rows.forEach((p) => Object.assign(p, update.$set));
    return { modifiedCount: rows.length };
  }),
}));

jest.mock('../models/user', () => ({
  find: jest.fn(() => ({
    select: () => ({ lean: () => Promise.resolve(mockAuthors) }),
  })),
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
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const routes = require('../routes/community');
const feed = require('../services/communityFeed');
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

function post(text, who) {
  return request(app()).post('/api/community/posts').set('x-test-user', who).send({ text });
}

beforeEach(() => {
  mockPosts.length = 0;
  mockAudit.length = 0;
  mockSeq.n = 1;
  mockPageSizes.length = 0;
  mockHidden.clear();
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
    expect(CommunityPost.find).toHaveBeenLastCalledWith({ removed: false });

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
    // `from`, no recipient, no read receipt. `liked`/`likes` are the reader's
    // own mark on a number everyone shares — the one per-viewer field there is.
    expect(row).not.toHaveProperty('mine');
    expect(row).not.toHaveProperty('from');
    expect(row).not.toHaveProperty('recipient');
    expect(row).not.toHaveProperty('readBy');
    expect(Object.keys(row).sort()).toEqual([
      'author', 'authorId', 'avatarUrl', 'deleted', 'id', 'liked', 'likes', 'text', 'ts',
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
    const res = await post('first', 'firstPoster');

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
    const created = await post('take it back', 'withdrawingAuthor');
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
