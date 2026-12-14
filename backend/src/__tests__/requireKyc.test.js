// POST /api/auth/link-wallet and POST /api/wallet/pin/set-pin both hang their
// "verified identity first" rule off middleware/requireKyc.js, so this file is
// the contract for that rule: who gets through, who gets refused, and what the
// two restore exceptions actually allow. The transaction gate — every route that
// broadcasts or moves value — shares the verdict and the fail-closed behaviour
// but not the restore exceptions or the wording, which is what the second block
// pins down.
const request = require('supertest');
const express = require('express');

jest.mock('../models/kyc', () => {
  const find = jest.fn();
  return { findOne: find, __find: find };
});

// models/user.js puts email/phone/walletAddress through AES-256-GCM at rest, and
// `.lean()` — which is exactly what this middleware uses — bypasses every schema
// transform, so what comes back is ciphertext. The mock reproduces that shape on
// purpose: an earlier version of the gate compared that ciphertext with the
// plaintext address the client had just signed for, and the "re-link your own
// wallet" exception therefore never fired.
jest.mock('../models/user', () => {
  const findById = jest.fn();
  const findOne = jest.fn();
  return {
    findById,
    findOne,
    decryptUserPii: (doc) => {
      const stored = doc && doc.walletAddress;
      return { ...doc, walletAddress: typeof stored === 'string' && stored.startsWith('enc:') ? stored.slice(4) : stored };
    },
  };
});

// requireVerifiedWalletOwner looks the owner up by blind index, so the
// derivation is stubbed to a readable form — the assertion below is about which
// account is consulted, not about the HMAC.
jest.mock('../utils/fieldEncryption', () => ({ blindIndex: (value) => `blind:${value}` }));

jest.mock('../utils/logger', () => ({ info: jest.fn(), error: jest.fn(), warn: jest.fn() }));

const KYC = require('../models/kyc');
const User = require('../models/user');
const { requireVerifiedKyc, requireVerifiedWalletOwner, verdictForAccount, verdictFromRecordStatus } = require('../middleware/requireKyc');

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const OTHER = 'mall1sxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1';

/** The `KYC.findOne(...).select(...).sort(...).lean()` chain, synchronously. */
function kycRecord(record) {
  return { select: () => ({ sort: () => ({ lean: async () => record }) }) };
}

function appWith(middlewareOptions, userId = 'user1') {
  const app = express();
  app.use(express.json());
  app.post('/guarded', (req, res, next) => {
    req.user = { _id: userId };
    next();
  }, requireVerifiedKyc(middlewareOptions), (req, res) => res.json({ reached: true }));
  return app;
}

describe('requireVerifiedKyc', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: nothing submitted, no wallet on the account.
    KYC.findOne.mockImplementation(() => kycRecord(null));
    User.findById.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: async () => null }) });
  });

  test('an unverified account is refused with the machine-readable token and a route to KYC', async () => {
    const res = await request(appWith({})).post('/guarded').send({ address: ADDRESS });

    expect(res.status).toBe(403);
    // `verdict` is the four-value field clients branch on (handoff §6); it is
    // published here as well as on GET /api/kyc/status so a blocked wallet
    // action and the dashboard banner cannot give one account two answers.
    expect(res.body).toMatchObject({
      ok: false,
      error: 'kyc_verification_required',
      kycStatus: 'unverified',
      verdict: 'not_submitted',
      next: '/kyc',
    });
  });

  test('an approved KYC record is allowed through', async () => {
    KYC.findOne.mockImplementation(() => kycRecord({ _id: 'k1', status: 'approved' }));

    const res = await request(appWith({})).post('/guarded').send({ address: ADDRESS });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ reached: true });
  });

  test('kycLevel >= 2 is approved without reading a KYC record', async () => {
    // That is what the admin approval path writes, and the gate must agree with
    // it or every approved account pays for a query it already passed.
    const app = express();
    app.use(express.json());
    app.post('/guarded', (req, _res, next) => { req.user = { _id: 'user1', kycLevel: 2 }; next(); }, requireVerifiedKyc({}), (_req, res) => res.json({ reached: true }));

    const res = await request(app).post('/guarded').send({ address: ADDRESS });

    expect(res.status).toBe(200);
    expect(KYC.findOne).not.toHaveBeenCalled();
  });

  test.each([
    ['pending', 'submitted, awaiting a reviewer', 'pending'],
    ['review', 'queued for review', 'pending'],
    ['rejected', 'a reviewer said no', 'rejected'],
  ])('a %s verdict reports kycStatus:%s and verdict:%s', async (status, _meaning, verdict) => {
    KYC.findOne.mockImplementation(() => kycRecord({ _id: 'k1', status }));

    const res = await request(appWith({})).post('/guarded').send({ address: ADDRESS });

    expect(res.status).toBe(403);
    expect(res.body.kycStatus).toBe(status === 'review' ? 'pending' : status);
    // 'review' is a reviewer's queue state, not a different answer to the
    // account: both words for "a person has to look" publish 'pending'.
    expect(res.body.verdict).toBe(verdict);
  });

  test('kycLevel >= 2 publishes verified whatever the document says', async () => {
    // The admin approve path can set kycLevel without touching the KYC row, so
    // an account can be verified while its newest record still reads 'pending'.
    // The gate and GET /api/kyc/status both answer from verdictForAccount,
    // which is why the wallet door and the banner cannot disagree here.
    const app = express();
    app.use(express.json());
    app.post('/guarded', (req, _res, next) => { req.user = { _id: 'user1', kycLevel: 2 }; next(); }, requireVerifiedKyc({}), (_req, res) => res.json({ reached: true }));

    const res = await request(app).post('/guarded').send({ address: ADDRESS });

    expect(res.status).toBe(200);
  });

  test('the link-wallet exception allows only the address this account already holds', async () => {
    // Ciphertext at rest, as .lean() delivers it.
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: async () => ({ walletAddress: `enc:${ADDRESS}` }) }),
    });

    const app = appWith({ allowSameAddress: true });
    const own = await request(app).post('/guarded').send({ address: ADDRESS });
    const other = await request(app).post('/guarded').send({ address: OTHER });

    // Comparing the stored ciphertext with the plaintext body — the bug this
    // case exists to keep fixed — refused both, which locked the owner of a
    // disconnected wallet out of their own address.
    expect(own.status).toBe(200);
    expect(other.status).toBe(403);
  });

  test('the set-pin exception allows any pin when the account already has a wallet', async () => {
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: async () => ({ walletAddress: `enc:${ADDRESS}` }) }),
    });

    const res = await request(appWith({ allowExistingWallet: true })).post('/guarded').send({ pinHash: '$2a$10$whatever' });

    expect(res.status).toBe(200);
  });

  test('an account with no linked address still gets no restore exceptions', async () => {
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: async () => ({ walletAddress: null }) }),
    });

    const res = await request(appWith({ allowSameAddress: true })).post('/guarded').send({ address: ADDRESS });

    expect(res.status).toBe(403);
  });

  test('a failed verdict read fails closed with 503, not a link', async () => {
    KYC.findOne.mockImplementation(() => { throw new Error('mongo unreachable'); });

    const res = await request(appWith({})).post('/guarded').send({ address: ADDRESS });

    expect(res.status).toBe(503);
    expect(res.body.error).toBe('kyc_check_unavailable');
  });
});

/**
 * The derivation itself, with no HTTP in the way: this one table is what
 * GET /api/kyc/status (the dashboard banner), GET /api/auth/compliance-status
 * and this middleware all publish, which is the point of handoff §6 — the
 * client used to assemble the same answer from `status` + `kycLevel` +
 * `reviewedAt` in three places and get three different sentences.
 */
describe('verdictForAccount', () => {
  const rec = (status) => ({ status });

  test.each([
    ['approved', 'verified'],
    ['rejected', 'rejected'],
    ['pending', 'pending'],
    ['review', 'pending'],
    // Wizard progress is not a submission: nobody is looking at it yet.
    ['draft', 'not_submitted'],
    [undefined, 'not_submitted'],
    [null, 'not_submitted'],
  ])('a %s document with no account flag is %s', (status, verdict) => {
    expect(verdictForAccount({ kycLevel: 1 }, status ? rec(status) : null)).toBe(verdict);
  });

  test('kycLevel >= 2 settles the answer before the document is read', () => {
    // Including against a document that still says 'pending' — that is the
    // state an account is in the moment an admin approves it.
    expect(verdictForAccount({ kycLevel: 2 }, rec('pending'))).toBe('verified');
    expect(verdictForAccount({ kycLevel: 2 }, null)).toBe('verified');
    // ... and a missing/undefined flag is not a verification: kycLevel 1 is
    // models/user.js's default, which every fresh account has.
    expect(verdictForAccount({ kycLevel: 1 }, null)).toBe('not_submitted');
    expect(verdictForAccount({}, null)).toBe('not_submitted');
    expect(verdictForAccount(null, rec('pending'))).toBe('pending');
  });

  test('verdictFromRecordStatus is the document-only form of the same table', () => {
    expect(verdictFromRecordStatus('approved')).toBe('verified');
    expect(verdictFromRecordStatus('review')).toBe('pending');
    expect(verdictFromRecordStatus('draft')).toBe('not_submitted');
    expect(verdictFromRecordStatus(undefined)).toBe('not_submitted');
    // An account-level flag cannot be folded in here, by definition: this form
    // has no User row to ask.
    expect(verdictFromRecordStatus('pending')).toBe('pending');
  });
});

/**
 * The transaction form of the same rule. The verdict and the failure mode are
 * shared with the wallet gate — one account cannot be "verified" to the banner
 * and unverified to a send — but the wording is about moving funds, and neither
 * restore exception applies: a signature over money has no "this is already
 * yours" reading, which is precisely what the old KSh 99 monthly allowance used
 * to let an unverified account do.
 */
describe('requireVerifiedKyc({ transactions: true })', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    KYC.findOne.mockImplementation(() => kycRecord(null));
    User.findById.mockReturnValue({ select: jest.fn().mockReturnValue({ lean: async () => null }) });
  });

  test.each([
    [undefined, 'unverified'],
    ['pending', 'pending'],
    ['rejected', 'rejected'],
  ])('a %s document refuses the broadcast with kycStatus:%s', async (status, kycStatus) => {
    KYC.findOne.mockImplementation(() => kycRecord(status ? { status } : null));

    const res = await request(appWith({ transactions: true })).post('/guarded').send({ amount: 500 });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'kyc_verification_required', kycStatus, next: '/kyc' });
    expect(res.body.message).toMatch(/transact/i);
    expect(res.body.message).not.toMatch(/connecting a wallet/i);
  });

  test('an approved record lets the transaction through', async () => {
    KYC.findOne.mockImplementation(() => kycRecord({ status: 'approved' }));

    const res = await request(appWith({ transactions: true })).post('/guarded').send({ amount: 500 });

    expect(res.body).toEqual({ reached: true });
  });

  test('no amount is small enough to slip past the gate', async () => {
    // The allowance this rule replaced let an unverified wallet spend KSh 99 per
    // month; the point of removing it is that the threshold is now identity, so
    // a trivial amount must be refused exactly as a large one is.
    const res = await request(appWith({ transactions: true })).post('/guarded').send({ amount: 1 });

    expect(res.status).toBe(403);
  });

  test('the wallet restore exceptions do not carry over to transactions', async () => {
    User.findById.mockReturnValue({
      select: jest.fn().mockReturnValue({ lean: async () => ({ walletAddress: `enc:${ADDRESS}` }) }),
    });

    const res = await request(appWith({ transactions: true, allowSameAddress: true, allowExistingWallet: true }))
      .post('/guarded').send({ address: ADDRESS });

    expect(res.status).toBe(403);
  });

  test('an unreadable verdict fails closed rather than broadcasting', async () => {
    KYC.findOne.mockImplementation(() => { throw new Error('mongo unreachable'); });

    const res = await request(appWith({ transactions: true })).post('/guarded').send({ amount: 10 });

    expect(res.status).toBe(503);
    expect(res.body.error).toBe('kyc_check_unavailable');
  });
});

/**
 * The counterparty check the route middleware cannot make: a cash-out drains an
 * address, and the account that has to be reviewed is whoever the chain says
 * holds it. POST /api/withdraw/mpesa is staff-filed and POST /api/buy/sell is a
 * signature relay with no session, so neither can be gated on req.user.
 */
describe('requireVerifiedWalletOwner', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    KYC.findOne.mockImplementation(() => kycRecord(null));
  });

  function ownerQuery(owner) {
    return { select: jest.fn().mockReturnValue({ lean: async () => owner }) };
  }

  test('refuses when the wallet\'s own owner has no reviewed identity', async () => {
    User.findOne.mockReturnValue(ownerQuery({ _id: 'owner', kycLevel: 1 }));

    await expect(requireVerifiedWalletOwner(ADDRESS)).rejects.toMatchObject({
      code: 'kyc_verification_required',
      status: 403,
      expose: true,
      details: { kycStatus: 'unverified', verdict: 'not_submitted', requiresVerification: true },
    });
    expect(User.findOne).toHaveBeenCalledWith({ walletAddress_blind: `blind:${ADDRESS}` });
  });

  test('lets a verified owner through and hands back the row it read', async () => {
    User.findOne.mockReturnValue(ownerQuery({ _id: 'owner', kycLevel: 2 }));

    await expect(requireVerifiedWalletOwner(ADDRESS)).resolves.toEqual({ _id: 'owner', kycLevel: 2 });
    // kycLevel >= 2 settles the verdict without touching the KYC collection.
    expect(KYC.findOne).not.toHaveBeenCalled();
  });

  test('an address nobody has linked is not verified', async () => {
    User.findOne.mockReturnValue(ownerQuery(null));

    await expect(requireVerifiedWalletOwner(OTHER)).rejects.toMatchObject({ code: 'kyc_verification_required' });
  });
});
