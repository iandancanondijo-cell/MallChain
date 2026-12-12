// Regression coverage for POST /api/auth/link-wallet and GET /api/auth/me's
// badge enrichment — the only place a login (JWT identity) gets associated
// with an on-chain address, which the badge snapshot job depends on to know
// who to issue a badge to.
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../utils/fieldEncryption', () => ({
  blindIndex: jest.fn((value) => `blind:${value}`),
  decryptField: jest.fn((value) => value),
}));
jest.mock('../services/badgeService', () => ({
  getUserBadgeInfo: jest.fn(),
}));
// linkWallet now runs behind the shared `auth` middleware (routes/auth.js),
// which needs the token-revocation check mocked the same way
// tokenRevocation.test.js does it — real Redis isn't available here.
jest.mock('../middleware/tokenDenylist', () => ({
  isRevoked: jest.fn().mockResolvedValue(false),
}));
jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn().mockResolvedValue(undefined),
  // linkWallet drops this user's cached copy after the write so a route that
  // reads req.user sees the new address; without the stub the handler throws
  // and every successful link answers 500.
  invalidateCachedUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/activityTracker', () => ({
  markActiveToday: jest.fn(),
}));
jest.mock('../config', () => ({
  config: {
    chain: {
      prefix: 'mall',
    },
  },
}));
// linkWallet's replay-protection check hits Redis for every request
// (TEST_MODE isn't set in this suite), so the mocked client needs both the
// NX `set` the handler awaits and the `quit` its finally block calls —
// without `quit` the handler throws a TypeError and both tests that reach
// this block 500 instead of returning their 401/200.
jest.mock('../mallwallet/queue/redis', () => {
  const mockRedis = {
    // 'OK' = the NX key was fresh (not a replay). Tests needing the replay
    // path override with mockResolvedValueOnce(null).
    set: jest.fn().mockResolvedValue('OK'),
    quit: jest.fn().mockResolvedValue(undefined),
  };
  return jest.fn(() => mockRedis);
});
// verifyAdr036.js pulls in @cosmjs/amino -> @cosmjs/crypto, whose argon2
// support is an ESM-only transitive dependency Jest's default CJS
// resolution can't parse (same reason mallpointsConvert.test.js mocks it).
// linkWallet requires it lazily inside the handler specifically so this
// mock only has to cover this one test file.
jest.mock('../mallwallet/security/verifyAdr036', () => ({
  verifyLinkWalletSignature: jest.fn(),
}));

process.env.JWT_SECRET = 'test-secret-key-at-least-32-characters-long!!!';

const User = require('../models/user');
const { getUserBadgeInfo } = require('../services/badgeService');
const { verifyLinkWalletSignature } = require('../mallwallet/security/verifyAdr036');
const getMockRedis = require('../mallwallet/queue/redis');
const auth = require('../middleware/auth');
const authController = require('../controllers/authController');

const VALID_ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';

function authHeader(userId = 'user-1') {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

// The `auth` middleware and linkWallet itself both resolve the caller via
// User.findById(userId).select('-password'). linkWallet then mutates
// walletAddress and calls doc.save() (find→set→save, deliberately not
// findByIdAndUpdate, so the model's pre-save hook fires and computes
// walletAddress_blind / encrypts the address at rest) — so the resolved
// doc must carry a save() mock. Returns the doc so tests can assert on it.
function mockAuthenticatedUser(userId = 'user-1') {
  const doc = {
    _id: userId,
    email: 'a@b.com',
    kycLevel: 2,
    save: jest.fn().mockResolvedValue(undefined),
  };
  User.findById.mockReturnValue({ select: jest.fn().mockResolvedValue(doc) });
  return doc;
}

describe('POST /api/auth/link-wallet', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.post('/api/auth/link-wallet', auth, authController.linkWallet);
    app.get('/api/auth/me', authController.me);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    User.findOne.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }) });
    mockAuthenticatedUser();
  });

  test('rejects a request with no token', async () => {
    const res = await request(app).post('/api/auth/link-wallet').send({ address: VALID_ADDRESS });
    expect(res.status).toBe(401);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('rejects a malformed address', async () => {
    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader())
      .send({ address: 'not-a-real-address' });
    expect(res.status).toBe(400);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('rejects a well-formed but wrong-prefix bech32 address', async () => {
    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader())
      .send({ address: 'cosmos1p9f39uylkjv956xeltkdtsel5y6xu36xguz623' });
    expect(res.status).toBe(400);
  });

  test('rejects a request missing any signature field', async () => {
    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader())
      .send({ address: VALID_ADDRESS });
    expect(res.status).toBe(401);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('rejects an expired signature timestamp', async () => {
    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader())
      .send({
        address: VALID_ADDRESS,
        timestamp: new Date(Date.now() - 11 * 60 * 1000).toISOString(),
        pubKey: 'fake-pubkey-b64',
        signature: 'fake-signature-b64',
      });
    expect(res.status).toBe(401);
    expect(verifyLinkWalletSignature).not.toHaveBeenCalled();
  });

  test('rejects when verifyLinkWalletSignature reports the signature invalid', async () => {
    verifyLinkWalletSignature.mockReturnValue(false);

    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader())
      .send({
        address: VALID_ADDRESS,
        timestamp: new Date().toISOString(),
        pubKey: 'fake-pubkey-b64',
        signature: 'fake-signature-b64',
      });

    expect(res.status).toBe(401);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('rejects a replayed signature when the redis NX key already exists', async () => {
    verifyLinkWalletSignature.mockReturnValue(true);
    // NX SET returns null when the key is already present — signature reuse.
    getMockRedis().set.mockResolvedValueOnce(null);

    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader())
      .send({
        address: VALID_ADDRESS,
        timestamp: new Date().toISOString(),
        pubKey: 'fake-pubkey-b64',
        signature: 'fake-signature-b64',
      });

    expect(res.status).toBe(401);
    // Rejected before signature verification even runs...
    expect(verifyLinkWalletSignature).not.toHaveBeenCalled();
    // ...and nothing is written.
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('links a valid address to the authenticated user once ownership is verified', async () => {
    verifyLinkWalletSignature.mockReturnValue(true);
    const userDoc = mockAuthenticatedUser('user-1');

    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader('user-1'))
      .send({
        address: VALID_ADDRESS,
        timestamp: new Date().toISOString(),
        pubKey: 'fake-pubkey-b64',
        signature: 'fake-signature-b64',
      });

    expect(res.status).toBe(200);
    expect(res.body.walletAddress).toBe(VALID_ADDRESS);
    expect(verifyLinkWalletSignature).toHaveBeenCalledWith(
      expect.objectContaining({ address: VALID_ADDRESS, pubKeyBase64: 'fake-pubkey-b64', signatureBase64: 'fake-signature-b64' })
    );
    // Persisted via find→set→save (pre-save hook path), NOT findByIdAndUpdate.
    expect(userDoc.walletAddress).toBe(VALID_ADDRESS);
    expect(userDoc.save).toHaveBeenCalledTimes(1);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    // req.user is cached for 120s, so the link has to bust that entry or the
    // next request still sees an account with no wallet.
    expect(require('../middleware/authCache').invalidateCachedUser).toHaveBeenCalledWith('user-1');
  });

  // The referral rule (owner, 2026-11-09): a code is earned by connecting a
  // wallet, not by signing up — because the commission it earns is only
  // spendable once there is an address to spend it from.
  test('the first successful link assigns the account its referral code', async () => {
    verifyLinkWalletSignature.mockReturnValue(true);
    const userDoc = mockAuthenticatedUser('user-1');

    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader('user-1'))
      .send({
        address: VALID_ADDRESS,
        timestamp: new Date().toISOString(),
        pubKey: 'fake-pubkey-b64',
        signature: 'fake-signature-b64',
      });

    expect(res.status).toBe(200);
    expect(res.body.referralCode).toMatch(/^MALL-/);
    expect(res.body.referralActivated).toBe(true);
    expect(userDoc.referralCode).toBe(res.body.referralCode);
    // Same single write as the address — the code must not need a second save.
    expect(userDoc.save).toHaveBeenCalledTimes(1);
  });

  // Referral rule (owner, 2026-12-02): the code is still issued at wallet
  // linkage, but the referrer is paid only after this account passes KYC
  // (services/referralRewards.js). A wallet link on its own must not pay.
  test('connecting a wallet issues the code but does not pay the referrer', async () => {
    verifyLinkWalletSignature.mockReturnValue(true);
    const userDoc = mockAuthenticatedUser('user-1');
    userDoc.referredBy = 'referrer-9';

    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader('user-1'))
      .send({
        address: VALID_ADDRESS,
        timestamp: new Date().toISOString(),
        pubKey: 'fake-pubkey-b64',
        signature: 'fake-signature-b64',
      });

    expect(res.status).toBe(200);
    expect(res.body.referralActivated).toBe(true);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('re-linking a wallet does not mint a second code', async () => {
    verifyLinkWalletSignature.mockReturnValue(true);
    const userDoc = mockAuthenticatedUser('user-1');
    userDoc.referredBy = 'referrer-9';
    userDoc.referralCode = 'MALL-EXISTING';

    const res = await request(app)
      .post('/api/auth/link-wallet')
      .set(authHeader('user-1'))
      .send({
        address: VALID_ADDRESS,
        timestamp: new Date().toISOString(),
        pubKey: 'fake-pubkey-b64',
        signature: 'fake-signature-b64',
      });

    expect(res.body.referralCode).toBe('MALL-EXISTING');
    expect(res.body.referralActivated).toBe(false);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});

describe('GET /api/auth/me — badge enrichment', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.get('/api/auth/me', authController.me);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('hasBadge is false and badgeService is never queried when no wallet is linked', async () => {
    User.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: 'user-1', email: 'a@b.com' }) });

    const res = await request(app).get('/api/auth/me').set(authHeader('user-1'));

    expect(res.status).toBe(200);
    expect(res.body.user.hasBadge).toBe(false);
    expect(getUserBadgeInfo).not.toHaveBeenCalled();
  });

  test('hasBadge reflects the on-chain badge status for the linked address', async () => {
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: 'user-1', email: 'a@b.com', walletAddress: VALID_ADDRESS }),
    });
    getUserBadgeInfo.mockResolvedValue({ exists: true });

    const res = await request(app).get('/api/auth/me').set(authHeader('user-1'));

    expect(res.status).toBe(200);
    expect(res.body.user.hasBadge).toBe(true);
    expect(getUserBadgeInfo).toHaveBeenCalledWith(VALID_ADDRESS);
  });

  test('a badgeService failure degrades to hasBadge:false rather than 500ing', async () => {
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: 'user-1', email: 'a@b.com', walletAddress: VALID_ADDRESS }),
    });
    getUserBadgeInfo.mockRejectedValue(new Error('chain unreachable'));

    const res = await request(app).get('/api/auth/me').set(authHeader('user-1'));

    expect(res.status).toBe(200);
    expect(res.body.user.hasBadge).toBe(false);
  });
});

// The clock behind the 29-day cash-out rule is written here. A wallet's age
// is only defensible if the stamp is created on the server at link time and
// cannot be reset by clicking "connect wallet" again tomorrow — which is why
// these three cases are about *when* the field moves.
describe('POST /api/auth/link-wallet — wallet-age clock', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.post('/api/auth/link-wallet', auth, authController.linkWallet);
  });

  beforeEach(() => jest.clearAllMocks());

  // A second real bech32 `mall1…` address (the sender/recipient pair used
  // across sendController.test.js) — the handler validates the checksum, so a
  // typed placeholder would 400 before the clock code ever ran.
  const OTHER_ADDRESS = 'mall1dqd2t5avk0hfu5mmaq2dgmgydvlv8qhxffymaw';
  const OLD_STAMP = new Date('2026-01-05T00:00:00.000Z');

  function link(address, doc) {
    User.findById.mockReturnValue({ select: jest.fn().mockResolvedValue(doc) });
    verifyLinkWalletSignature.mockReturnValue(true);
    return request(app).post('/api/auth/link-wallet')
      .set(authHeader('user-1'))
      .send({ address, timestamp: new Date().toISOString(), pubKey: 'fake-pubkey-b64', signature: 'fake-signature-b64' });
  }

  test('the first link starts the clock', async () => {
    const doc = { _id: 'user-1', email: 'a@b.com', save: jest.fn().mockResolvedValue(undefined) };
    const res = await link(VALID_ADDRESS, doc);
    expect(res.status).toBe(200);
    expect(doc.walletLinkedAt).toBeInstanceOf(Date);
  });

  test('re-connecting the same wallet does not restart the clock', async () => {
    // The cipher wall can disconnect and reconnect the same address as often
    // as the user likes; that must not turn a served 28-day wait into a new
    // one (nor erase the evidence of how long the wallet has really been here).
    const doc = {
      _id: 'user-1', email: 'a@b.com', walletAddress: VALID_ADDRESS, walletLinkedAt: OLD_STAMP,
      save: jest.fn().mockResolvedValue(undefined),
    };
    const res = await link(VALID_ADDRESS, doc);
    expect(res.status).toBe(200);
    expect(doc.walletLinkedAt).toBe(OLD_STAMP);
  });

  test('switching to a different wallet starts a fresh clock', async () => {
    // Deliberately the opposite of the case above: a new address genuinely is
    // a new wallet, and the rule exists for funds moved into a fresh address
    // and cashed out the same week.
    const doc = {
      _id: 'user-1', email: 'a@b.com', walletAddress: VALID_ADDRESS, walletLinkedAt: OLD_STAMP,
      save: jest.fn().mockResolvedValue(undefined),
    };
    const res = await link(OTHER_ADDRESS, doc);
    expect(res.status).toBe(200);
    expect(doc.walletAddress).toBe(OTHER_ADDRESS);
    expect(doc.walletLinkedAt).toBeInstanceOf(Date);
    expect(doc.walletLinkedAt.getTime()).not.toBe(OLD_STAMP.getTime());
  });
});
