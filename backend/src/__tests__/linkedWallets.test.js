const request = require('supertest');
const express = require('express');
const { bech32 } = require('bech32');

process.env.TEST_MODE = 'true';

jest.mock('../models/user', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  decryptUserPii: jest.fn((u) => u),
}));
jest.mock('../models/LinkedWallet', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  create: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../utils/fieldEncryption', () => ({
  blindIndex: jest.fn((v) => `blind:${v}`),
  decryptField: jest.fn((v) => String(v).replace(/^enc:/, '')),
  encryptField: jest.fn((v) => `enc:${v}`),
}));
jest.mock('../middleware/auth', () =>
  jest.fn((req, res, next) => {
    req.user = { _id: 'user-1' };
    next();
  })
);
jest.mock('../services/walletLinkAuthorizationService', () => ({
  consumeWalletLinkAuthorization: jest.fn().mockResolvedValue(undefined),
  requestWalletLinkAuthorization: jest.fn(),
  verifyWalletLinkAuthorization: jest.fn(),
}));
jest.mock('../middleware/tokenDenylist', () => ({ isRevoked: jest.fn().mockResolvedValue(false), revokeToken: jest.fn() }));
jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn(),
  invalidateCachedUser: jest.fn(),
}));
jest.mock('../services/badgeService', () => ({ getUserBadgeInfo: jest.fn() }));
jest.mock('../utils/activityTracker', () => ({ markActiveToday: jest.fn() }));
jest.mock('../config', () => ({ config: { chain: { prefix: 'mall' }, secrets: {} } }));
jest.mock('../mallwallet/queue/redis', () => jest.fn(() => ({ set: jest.fn().mockResolvedValue('OK'), quit: jest.fn().mockResolvedValue(undefined) })));
jest.mock('../mallwallet/security/verifyAdr036', () => ({ verifyLinkWalletSignature: jest.fn() }));

const User = require('../models/user');
const LinkedWallet = require('../models/LinkedWallet');
const { verifyLinkWalletSignature } = require('../mallwallet/security/verifyAdr036');
const linkedWalletsController = require('../controllers/linkedWalletsController');

const addr = (byte) => bech32.encode('mall', bech32.toWords(Buffer.alloc(20, byte)));
const PRIMARY = addr(1);
const SECOND = addr(2);
const THIRD = addr(3);

function selectLean(value) {
  return { select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(value) }) };
}

function proofFor(address) {
  return {
    address,
    timestamp: new Date().toISOString(),
    pubKey: 'pubkey-b64',
    signature: `sig-${address}`,
  };
}

describe('linked wallets routes', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = { _id: 'user-1' }; next(); });
    app.get('/api/wallet/linked-wallets', linkedWalletsController.list);
    app.post('/api/wallet/linked-wallets', linkedWalletsController.add);
    app.delete('/api/wallet/linked-wallets/:address', linkedWalletsController.remove);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    verifyLinkWalletSignature.mockReturnValue(true);
    User.findById.mockReturnValue(selectLean({ _id: 'user-1', walletAddress: `enc:${PRIMARY}`, walletLinkedAt: '2026-12-01T00:00:00.000Z' }));
    User.findOne.mockReturnValue(selectLean(null));
    LinkedWallet.find.mockReturnValue({ sort: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }) });
    LinkedWallet.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    LinkedWallet.countDocuments.mockResolvedValue(0);
    LinkedWallet.create.mockImplementation(async ({ userId, address, label }) => ({
      userId,
      address: `enc:${address}`,
      label: label || '',
      linkedAt: new Date('2026-12-14T00:00:00.000Z'),
    }));
  });

  test('GET lists the primary wallet plus additional linked wallets', async () => {
    LinkedWallet.find.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([
          { userId: 'user-1', address: `enc:${SECOND}`, label: 'Savings', linkedAt: '2026-12-14T00:00:00.000Z' },
        ]),
      }),
    });

    const res = await request(app).get('/api/wallet/linked-wallets');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      primary: { address: PRIMARY, linkedAt: '2026-12-01T00:00:00.000Z' },
      wallets: [{ address: SECOND, label: 'Savings', linkedAt: '2026-12-14T00:00:00.000Z' }],
      limit: 5,
    });
  });

  test('POST links a signature-verified additional wallet', async () => {
    const res = await request(app).post('/api/wallet/linked-wallets').send({ ...proofFor(SECOND), label: ' Savings ' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ ok: true, wallet: { address: SECOND, label: 'Savings' } });
    expect(LinkedWallet.create).toHaveBeenCalledWith({ userId: 'user-1', address: SECOND, label: 'Savings' });
  });

  test('POST rejects when the address is already the primary wallet', async () => {
    const res = await request(app).post('/api/wallet/linked-wallets').send(proofFor(PRIMARY));

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('address_already_primary');
    expect(LinkedWallet.create).not.toHaveBeenCalled();
  });

  test('POST returns alreadyLinked for an address already linked to this account', async () => {
    LinkedWallet.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({ userId: 'user-1', address: `enc:${SECOND}`, label: 'Old', linkedAt: '2026-12-13T00:00:00.000Z' }),
    });

    const res = await request(app).post('/api/wallet/linked-wallets').send(proofFor(SECOND));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, alreadyLinked: true, wallet: { address: SECOND, label: 'Old' } });
    expect(LinkedWallet.create).not.toHaveBeenCalled();
  });

  test('POST rejects with 409 when the account already holds the maximum additional wallets', async () => {
    LinkedWallet.countDocuments.mockResolvedValue(5);

    const res = await request(app).post('/api/wallet/linked-wallets').send(proofFor(THIRD));

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('wallet_limit_reached');
    expect(LinkedWallet.create).not.toHaveBeenCalled();
  });

  test('POST rejects a wallet owned by another account without owner approval', async () => {
    User.findOne.mockReturnValue(selectLean({ _id: 'other-user' }));
    require('../services/walletLinkAuthorizationService').consumeWalletLinkAuthorization.mockRejectedValueOnce(
      Object.assign(new Error('Owner approval is missing or does not match this wallet connection.'), {
        status: 403,
        code: 'wallet_link_authorization_invalid',
        details: {},
      })
    );

    const res = await request(app).post('/api/wallet/linked-wallets').send(proofFor(THIRD));

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('wallet_link_authorization_invalid');
    expect(LinkedWallet.create).not.toHaveBeenCalled();
  });

  test('POST rejects an invalid signature', async () => {
    verifyLinkWalletSignature.mockReturnValue(false);

    const res = await request(app).post('/api/wallet/linked-wallets').send(proofFor(THIRD));

    expect(res.status).toBe(401);
    expect(LinkedWallet.create).not.toHaveBeenCalled();
  });

  test('DELETE removes an additional wallet but refuses the primary wallet', async () => {
    LinkedWallet.findOneAndDelete.mockResolvedValue({ userId: 'user-1', address: `enc:${SECOND}` });

    const removed = await request(app).delete(`/api/wallet/linked-wallets/${SECOND}`);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true, address: SECOND });
    expect(LinkedWallet.findOneAndDelete).toHaveBeenCalledWith({ userId: 'user-1', address_blind: `blind:${SECOND}` });

    const primary = await request(app).delete(`/api/wallet/linked-wallets/${PRIMARY}`);
    expect(primary.status).toBe(400);
    expect(primary.body.error).toBe('cannot_remove_primary_wallet');
  });

  test('DELETE answers 404 for an address that is not linked', async () => {
    LinkedWallet.findOneAndDelete.mockResolvedValue(null);

    const res = await request(app).delete(`/api/wallet/linked-wallets/${THIRD}`);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('wallet_not_linked');
  });
});
