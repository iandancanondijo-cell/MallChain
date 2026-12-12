/**
 * Username sign-in (POST /api/auth/register-username + login-username).
 *
 * models/user.js declares `password: { type: String, select: false }`, so a
 * lookup that does not ask for `+password` comes back with no hash on it.
 * loginUsername() used to do exactly that, and its `if (!u.password)` guard —
 * which exists for accounts created through Google, that have no password —
 * answered "use OAuth login" to every username sign-in, including ones with
 * the correct password. Signup worked, sign-in never did.
 *
 * The User double below reproduces that projection instead of handing back a
 * stubbed document, so the suite fails again if `.select('+password')` is
 * dropped; bcrypt is the real one, so the assertions prove the stored hash
 * actually reached bcrypt.compare rather than that a comparison was skipped.
 */
process.env.JWT_SECRET = 'test-secret-key-at least-32-characters-long!!!';
process.env.SESSION_TTL_MIN = '120';

const request = require('supertest');
const express = require('express');
const bcrypt = require('bcryptjs');

// checkAccountLock / checkLoginCooldown / recordFailedLogin all fail CLOSED, so
// without an in-process Redis double every login test here hangs until the suite
// times out. Same Map-backed client sessionCooldown.test.js uses, which also
// keeps lockout keys out of a developer's live local Redis.
const mockRedisStore = new Map();
const mockRedisClient = {
  get: jest.fn(async (k) => (mockRedisStore.has(k) ? mockRedisStore.get(k) : null)),
  set: jest.fn(async (k, v) => { mockRedisStore.set(k, String(v)); return 'OK'; }),
  incr: jest.fn(async (k) => {
    const n = (Number(mockRedisStore.get(k)) || 0) + 1;
    mockRedisStore.set(k, String(n));
    return n;
  }),
  expire: jest.fn(async () => 1),
  ttl: jest.fn(async () => -2),
  del: jest.fn(async (k) => (mockRedisStore.delete(k) ? 1 : 0)),
  quit: jest.fn(async () => {}),
};
jest.mock('../mallwallet/queue/redis', () => () => mockRedisClient);

// Login completion records activity through Mongo (and, on a miss, the chain).
jest.mock('../services/activityEvents', () => ({
  emitNewLogin: jest.fn().mockResolvedValue(undefined),
  emitAccountCreated: jest.fn().mockResolvedValue(undefined),
}));

// Sign-in with 2FA enabled is authController.loginUsername's other branch; the
// accounts under test here have no second factor.
jest.mock('../models/UserSettings', () => ({
  findOne: jest.fn(() => ({ select: jest.fn().mockResolvedValue(null) })),
}));

jest.mock('../models/user', () => ({ findOne: jest.fn(), create: jest.fn() }));

const User = require('../models/user');
const authController = require('../controllers/authController');

const PASSWORD = 'Correct horse battery';

/** The `select: false` half of the model, modelled. */
function toQuery(row) {
  const resolve = (includeHash) => {
    if (!row) return null;
    const doc = { ...row, save: jest.fn().mockResolvedValue(undefined) };
    return includeHash ? doc : { ...doc, password: undefined };
  };
  const query = Promise.resolve(resolve(false));
  query.select = jest.fn((projection) => Promise.resolve(resolve(/\+password/.test(String(projection)))));
  return query;
}

let app;
let rows;
let queries;

beforeAll(() => {
  app = express();
  app.use(express.json());
  // routes/auth.js wraps these in asyncHandler; without it express swallows the
  // rejection and answers a bare 500, which makes a mock gap look like a bug.
  const route = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res)).catch((e) => res.status(500).json({ error: e.message, stack: e.stack }));
  app.post('/api/auth/register-username', route(authController.registerUsername));
  app.post('/api/auth/login-username', route(authController.loginUsername));
});

beforeEach(async () => {
  jest.clearAllMocks();
  mockRedisStore.clear();
  rows = new Map();
  queries = [];

  User.findOne.mockImplementation((filter = {}) => {
    // registerUsername also probes { email_blind } for the synthetic address it
    // derives from the username; only the username lookup is modelled here.
    const row = filter.username ? rows.get(filter.username) : null;
    const query = toQuery(row);
    queries.push(query);
    return query;
  });

  User.create.mockImplementation(async (doc) => {
    const row = {
      _id: `u-${rows.size + 1}`,
      username: doc.username,
      email: doc.email,
      password: doc.password,
      role: 'user',
      banned: false,
      kycLevel: 1,
    };
    // signup calls recordReferralAttribution(), which writes attribution onto the
    // new document with .save() before returning it.
    row.save = jest.fn(async () => { rows.set(doc.username, row); });
    rows.set(doc.username, row);
    return row;
  });
});

function login(username, password) {
  return request(app).post('/api/auth/login-username').send({ username, password });
}

async function signup(username, password = PASSWORD) {
  const res = await request(app)
    .post('/api/auth/register-username')
    .send({ username, password });
  if (res.status !== 200) throw new Error(`signup ${username} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}

describe('POST /api/auth/login-username', () => {
  test('an account created by register-username can sign in with that username', async () => {
    await signup('probe_roundtrip');

    const res = await login('probe_roundtrip', PASSWORD);

    expect(res.status).toBe(200);
    expect(res.body.error).toBeUndefined();
    expect(res.body.user.username).toBe('probe_roundtrip');
    // The token travels only as the httpOnly cookie (never in the body).
    expect(res.body.token).toBeUndefined();
    expect((res.headers['set-cookie'] || []).some((c) => c.includes('auth_token='))).toBe(true);
  });

  test('reads the hash through +password rather than relying on the default projection', async () => {
    await signup('probe_projection');
    queries.length = 0;

    await login('probe_projection', PASSWORD);

    const lookup = queries[0];
    expect(User.findOne).toHaveBeenCalledWith({ username: 'probe_projection' });
    expect(lookup.select).toHaveBeenCalledWith('+password');
  });

  test('a wrong password is rejected on the credentials, not as a passwordless account', async () => {
    await signup('probe_wrongpw');

    const res = await login('probe_wrongpw', 'not the password');

    // 'use OAuth login' would mean the hash never arrived for comparison.
    expect(res.body.error).not.toBe('use OAuth login');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid credentials');
    expect(mockRedisStore.get('failed_login:probe_wrongpw')).toBe('1');
  });

  test('an account with no password set is the only one told to use OAuth', async () => {
    rows.set('google_only', {
      _id: 'u-google',
      username: 'google_only',
      email: 'google-only@x.com',
      password: undefined,
      role: 'user',
      banned: false,
      kycLevel: 1,
    });

    const res = await login('google_only', 'whatever');

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('use OAuth login');
  });

  test('a username that was never registered does not create a lockout entry for somebody else', async () => {
    const res = await login('probe_absent', PASSWORD);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid credentials');
    expect(mockRedisStore.get('failed_login:probe_absent')).toBe('1');
  });

  test('mixed-case input signs into the lowercase account', async () => {
    await signup('probe_case');

    const res = await login('Probe_Case', PASSWORD);

    expect(res.status).toBe(200);
    expect(User.findOne).toHaveBeenCalledWith({ username: 'probe_case' });
  });
});
