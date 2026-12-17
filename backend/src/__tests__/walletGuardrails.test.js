const express = require('express');
const request = require('supertest');

jest.mock('../models/WalletGuard', () => ({
  findOne: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../models/HeldTransfer', () => ({
  find: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../services/mallcoinService', () => ({
  getWalletBalance: jest.fn(),
  getMarketPrice: jest.fn(),
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../middleware/auth', () => (req, _res, next) => {
  req.user = { _id: '507f1f77bcf86cd799439011', role: 'user' };
  next();
});
jest.mock('../middleware/rateLimiter', () => ({
  limiters: { standard: (_req, _res, next) => next() },
}));

const WalletGuard = require('../models/WalletGuard');
const HeldTransfer = require('../models/HeldTransfer');
const mallcoinService = require('../services/mallcoinService');
const guard = require('../services/walletGuardrailsService');
const routes = require('../routes/walletGuardrails');

const ADDR = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const OTHER_ADDR = 'mall1dqd2t5avk0hfu5mmaq2dgmgydvlv8qhxffymaw';
const USER_ID = '507f1f77bcf86cd799439011';

function makeDoc(overrides = {}) {
  const doc = {
    ownerKey: `${USER_ID}:${ADDR}`,
    userId: USER_ID,
    walletAddress: ADDR,
    split: { essentials: 50, savings: 15, safeToSpend: 35 },
    buckets: { essentials: 0, savings: 0, safeToSpend: 0 },
    initialized: false,
    obligations: [],
    recentSends: [],
    panicFreeze: { active: false, startedAt: null, until: null, durationHours: null, reason: null },
    updatedAt: new Date('2026-12-15T12:00:00Z'),
    markModified: jest.fn(),
    ...overrides,
  };
  doc.save = jest.fn().mockResolvedValue(doc);
  return doc;
}

function chainQuery(result) {
  return {
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(result),
  };
}

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/wallet-guardrails', routes);
  return a;
}

beforeEach(() => {
  jest.clearAllMocks();
  mallcoinService.getWalletBalance.mockResolvedValue({ available: 2000, balance: 2000 });
  mallcoinService.getMarketPrice.mockResolvedValue({ midPriceKes: 0.62 });
  HeldTransfer.find.mockReturnValue(chainQuery([]));
  HeldTransfer.findOneAndUpdate.mockResolvedValue(null);
  HeldTransfer.updateOne.mockResolvedValue({ modifiedCount: 1 });
  WalletGuard.create.mockImplementation(async (data) => makeDoc(data));
});

describe('walletGuardrails pure helpers', () => {
  test('splitAmount preserves the total across the three buckets', () => {
    expect(guard.splitAmount(100, { essentials: 50, savings: 15, safeToSpend: 35 }))
      .toEqual({ essentials: 50, savings: 15, safeToSpend: 35 });
    const odd = guard.splitAmount(100, { essentials: 33, savings: 33, safeToSpend: 34 });
    expect(guard.bucketSum(odd)).toBeCloseTo(100, 6);
    const thirds = guard.splitAmount(1, { essentials: 33.33, savings: 33.33, safeToSpend: 33.34 });
    expect(guard.bucketSum(thirds)).toBeCloseTo(1, 6);
  });

  test('normalizeSplit rejects negative values and sums that are not 100', () => {
    expect(guard.normalizeSplit({ essentials: 60, savings: 20, safeToSpend: 20 }).split)
      .toEqual({ essentials: 60, savings: 20, safeToSpend: 20 });
    expect(guard.normalizeSplit({ essentials: 60, savings: 20, safeToSpend: 10 }).error).toMatch(/100/);
    expect(guard.normalizeSplit({ essentials: -1, savings: 51, safeToSpend: 50 }).error).toMatch(/essentials/);
  });

  test('sanitizeObligations trims, rounds and rejects bad rows', () => {
    const ok = guard.sanitizeObligations([{ label: ' Rent ', amountKes: '15000.456', dueDay: 3 }]);
    expect(ok.obligations).toEqual([{ label: 'Rent', amountKes: 15000.46, dueDay: 3 }]);
    expect(guard.sanitizeObligations([{ label: '', amountKes: 10 }]).error).toMatch(/label/);
    expect(guard.sanitizeObligations([{ label: 'Rent', amountKes: 0 }]).error).toMatch(/positive/);
    expect(guard.sanitizeObligations([{ label: 'Rent', amountKes: 10, dueDay: 40 }]).error).toMatch(/due day/);
  });

  test('reconcileInMemory partitions first run, auto-splits inflow and drains safe-to-spend first', () => {
    const doc = makeDoc();
    expect(guard.reconcileInMemory(doc, 1000)).toBe(true);
    expect(doc.buckets).toEqual({ essentials: 500, savings: 150, safeToSpend: 350 });

    // Inflow of 200 splits by the same rule.
    expect(guard.reconcileInMemory(doc, 1200)).toBe(true);
    expect(doc.buckets).toEqual({ essentials: 600, savings: 180, safeToSpend: 420 });

    // Outflow of 500 drains safe-to-spend (420), then essentials (80).
    expect(guard.reconcileInMemory(doc, 700)).toBe(true);
    expect(doc.buckets).toEqual({ essentials: 520, savings: 180, safeToSpend: 0 });
    expect(guard.bucketSum(doc.buckets)).toBe(700);
  });

  test('computeHealth produces a bounded score with component breakdown and runway', () => {
    const result = guard.computeHealth({
      buckets: { essentials: 1000, savings: 300, safeToSpend: 700 },
      liquid: 2000,
      obligations: [{ label: 'Rent', amountKes: 15000, dueDay: 3 }],
      split: { essentials: 50, savings: 15, safeToSpend: 35 },
      recentSends: [],
      heldCount: 0,
      frozen: false,
      priceKes: 0.62,
    });
    expect(result.health.score).toBeGreaterThanOrEqual(0);
    expect(result.health.score).toBeLessThanOrEqual(100);
    expect(result.health.components.obligationCoverage.max).toBe(40);
    expect(result.health.components.savingsConsistency.max).toBe(30);
    expect(result.health.components.burnRateDiscipline.max).toBe(30);
    // 1000 essentials MALL * 0.62 = 620 KES against 15000 KES obligations.
    expect(result.metrics.monthlyObligationsKes).toBe(15000);
    expect(result.metrics.liquidKes).toBe(1240);
    expect(result.metrics.runwayDays).toBeCloseTo(2.5, 1); // 1240 / 500 daily
  });
});

describe('wallet guardrails routes', () => {
  test('GET / returns reconciled buckets, health and runway', async () => {
    const doc = makeDoc();
    WalletGuard.findOne.mockResolvedValue(doc);

    const res = await request(app()).get(`/api/wallet-guardrails?address=${ADDR}`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.buckets).toEqual({ essentials: 1000, savings: 300, safeToSpend: 700 });
    expect(res.body.data.liquidBalanceMlcns).toBe(2000);
    expect(res.body.data.enforcement).toBe('app_api');
    expect(res.body.data.coolingOffHours).toBe(24);
    expect(res.body.data.health.score).toBeGreaterThanOrEqual(0);
    expect(res.body.data.metrics.priceKes).toBe(0.62);
    expect(doc.save).toHaveBeenCalled();
  });

  test('GET / rejects a malformed address', async () => {
    const res = await request(app()).get('/api/wallet-guardrails?address=not-an-address');
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
  });

  test('PUT /split rejects a split that does not total 100 and accepts a valid rebalance', async () => {
    const doc = makeDoc();
    WalletGuard.findOne.mockResolvedValue(doc);

    const bad = await request(app())
      .put('/api/wallet-guardrails/split')
      .send({ address: ADDR, split: { essentials: 60, savings: 20, safeToSpend: 10 } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/100/);

    const good = await request(app())
      .put('/api/wallet-guardrails/split')
      .send({ address: ADDR, split: { essentials: 60, savings: 20, safeToSpend: 20 } });
    expect(good.status).toBe(200);
    expect(good.body.data.split).toEqual({ essentials: 60, savings: 20, safeToSpend: 20 });
    expect(good.body.data.buckets).toEqual({ essentials: 1200, savings: 400, safeToSpend: 400 });
  });

  test('POST /impact flags spends outside safe-to-spend and large shares for 24h cooling-off', async () => {
    const doc = makeDoc();
    WalletGuard.findOne.mockResolvedValue(doc);

    const small = await request(app())
      .post('/api/wallet-guardrails/impact')
      .send({ address: ADDR, amount: 100 });
    expect(small.status).toBe(200);
    expect(small.body.data.allowed).toBe(true);
    expect(small.body.data.frozen).toBe(false);
    expect(small.body.data.requiresCoolingOff).toBe(false);
    expect(small.body.data.percentOfSafeToSpend).toBeCloseTo(14.3, 1);

    const large = await request(app())
      .post('/api/wallet-guardrails/impact')
      .send({ address: ADDR, amount: 1000 });
    expect(large.status).toBe(200);
    expect(large.body.data.requiresCoolingOff).toBe(true);
    expect(large.body.data.coolingOffHours).toBe(24);
    expect(large.body.data.reasons).toEqual(expect.arrayContaining(['exceeds_safe_to_spend', 'large_share_of_balance']));
    expect(large.body.data.warnings.join(' ')).toMatch(/Safe-to-Spend/);
  });

  test('POST /impact reports rapid sending bursts as a cooling-off trigger', async () => {
    const now = Date.now();
    const doc = makeDoc({
      initialized: true,
      buckets: { essentials: 1000, savings: 300, safeToSpend: 700 },
      recentSends: [
        { amount: 5, at: new Date(now - 60 * 1000) },
        { amount: 5, at: new Date(now - 120 * 1000) },
        { amount: 5, at: new Date(now - 180 * 1000) },
      ],
    });
    WalletGuard.findOne.mockResolvedValue(doc);

    const res = await request(app())
      .post('/api/wallet-guardrails/impact')
      .send({ address: ADDR, amount: 10 });
    expect(res.status).toBe(200);
    expect(res.body.data.requiresCoolingOff).toBe(true);
    expect(res.body.data.reasons).toContain('rapid_transactions');
  });

  test('POST /impact blocks sends while the panic freeze is active', async () => {
    const until = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const doc = makeDoc({
      initialized: true,
      buckets: { essentials: 1000, savings: 300, safeToSpend: 700 },
      panicFreeze: { active: true, startedAt: new Date(), until, durationHours: 24, reason: 'urge' },
    });
    WalletGuard.findOne.mockResolvedValue(doc);

    const res = await request(app())
      .post('/api/wallet-guardrails/impact')
      .send({ address: ADDR, amount: 10 });
    expect(res.status).toBe(200);
    expect(res.body.data.allowed).toBe(false);
    expect(res.body.data.frozen).toBe(true);
    expect(res.body.data.frozenUntil).toBe(until.toISOString());
  });

  test('POST /freeze accepts 24h/7d/30d only and never shortens an active freeze', async () => {
    const doc = makeDoc();
    WalletGuard.findOne.mockResolvedValue(doc);

    const bad = await request(app())
      .post('/api/wallet-guardrails/freeze')
      .send({ address: ADDR, hours: 48 });
    expect(bad.status).toBe(400);

    const ok = await request(app())
      .post('/api/wallet-guardrails/freeze')
      .send({ address: ADDR, hours: 24, reason: 'impulse' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.panicFreeze.active).toBe(true);
    expect(ok.body.data.panicFreeze.reason).toBe('impulse');
    const until = new Date(ok.body.data.panicFreeze.until).getTime();
    expect(until).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);

    const longUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const ahead = makeDoc({
      panicFreeze: { active: true, startedAt: new Date(), until: longUntil, durationHours: 720, reason: 'long' },
    });
    WalletGuard.findOne.mockResolvedValue(ahead);
    const shorter = await request(app())
      .post('/api/wallet-guardrails/freeze')
      .send({ address: ADDR, hours: 24 });
    expect(shorter.status).toBe(200);
    expect(new Date(shorter.body.data.panicFreeze.until).getTime()).toBe(longUntil.getTime());
  });

  test('PUT /obligations sanitizes rows and feeds the runway calculation', async () => {
    const doc = makeDoc();
    WalletGuard.findOne.mockResolvedValue(doc);

    const bad = await request(app())
      .put('/api/wallet-guardrails/obligations')
      .send({ address: ADDR, obligations: [{ label: 'Rent', amountKes: -5 }] });
    expect(bad.status).toBe(400);

    const res = await request(app())
      .put('/api/wallet-guardrails/obligations')
      .send({
        address: ADDR,
        obligations: [
          { label: 'Rent', amountKes: 15000, dueDay: 3 },
          { label: ' Wifi ', amountKes: 3000, dueDay: 5 },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.data.obligations).toEqual([
      { label: 'Rent', amountKes: 15000, dueDay: 3 },
      { label: 'Wifi', amountKes: 3000, dueDay: 5 },
    ]);
    expect(res.body.data.metrics.monthlyObligationsKes).toBe(18000);
    expect(res.body.data.metrics.runwayDays).toBeCloseTo(2.1, 1);
  });

  test('POST /split/preview returns the split for any amount', async () => {
    const doc = makeDoc();
    WalletGuard.findOne.mockResolvedValue(doc);

    const res = await request(app())
      .post('/api/wallet-guardrails/split/preview')
      .send({ address: ADDR, amount: 500 });
    expect(res.status).toBe(200);
    expect(res.body.data.buckets).toEqual({ essentials: 250, savings: 75, safeToSpend: 175 });
  });

  test('GET /held and POST /held/:id/cancel operate on the caller\'s held transfer', async () => {
    const row = {
      _id: 'h1',
      walletAddress: ADDR,
      to: OTHER_ADDR,
      recipients: [{ to: OTHER_ADDR, amount: 50 }],
      isBatch: false,
      amount: 50,
      status: 'held',
      reasons: ['exceeds_safe_to_spend'],
      heldAt: new Date(),
      releaseAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    };
    HeldTransfer.find.mockReturnValue(chainQuery([row]));

    const list = await request(app()).get(`/api/wallet-guardrails/held?address=${ADDR}`);
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].id).toBe('h1');

    HeldTransfer.findOneAndUpdate.mockResolvedValue({ _id: 'h1', status: 'cancelled' });
    const cancel = await request(app())
      .post('/api/wallet-guardrails/held/h1/cancel')
      .send({ address: ADDR });
    expect(cancel.status).toBe(200);
    expect(cancel.body.data).toEqual({ cancelled: true, id: 'h1', status: 'cancelled' });
    const [filter, update] = HeldTransfer.findOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ _id: 'h1', status: 'held', userId: USER_ID, walletAddress: ADDR });
    expect(update.$set.status).toBe('cancelled');

    HeldTransfer.findOneAndUpdate.mockResolvedValue(null);
    const missing = await request(app())
      .post('/api/wallet-guardrails/held/nope/cancel')
      .send({ address: ADDR });
    expect(missing.status).toBe(404);
  });
});

describe('wallet guardrails release job logic', () => {
  test('releases a due held transfer, records the send and finalizes the tx hash', async () => {
    const row = {
      _id: 'h1',
      userId: USER_ID,
      walletAddress: ADDR,
      amount: 50,
      txBytes: 'c2lnbmVk',
    };
    HeldTransfer.find.mockReturnValue(chainQuery([row]));
    HeldTransfer.findOneAndUpdate.mockResolvedValue({ ...row, status: 'processing' });
    const doc = makeDoc({ initialized: true, buckets: { essentials: 1000, savings: 300, safeToSpend: 700 } });
    WalletGuard.findOne.mockResolvedValue(doc);
    const broadcastFn = jest.fn().mockResolvedValue({ tx_response: { txhash: 'RELEASEDHASH', code: 0 } });

    const result = await guard.releaseDueHeldTransfers({ broadcastFn });
    expect(result).toEqual({ examined: 1, released: 1, failed: 0 });
    expect(broadcastFn).toHaveBeenCalledWith('c2lnbmVk');
    expect(HeldTransfer.updateOne).toHaveBeenCalledWith(
      { _id: 'h1' },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'released', txHash: 'RELEASEDHASH' }) })
    );
    expect(doc.save).toHaveBeenCalled();
  });

  test('marks a rejected release as failed without debiting buckets', async () => {
    const row = { _id: 'h2', userId: USER_ID, walletAddress: ADDR, amount: 50, txBytes: 'eA==' };
    HeldTransfer.find.mockReturnValue(chainQuery([row]));
    HeldTransfer.findOneAndUpdate.mockResolvedValue({ ...row, status: 'processing' });
    const broadcastFn = jest.fn().mockResolvedValue({ tx_response: { code: 5, raw_log: 'account sequence mismatch' } });

    const result = await guard.releaseDueHeldTransfers({ broadcastFn });
    expect(result).toEqual({ examined: 1, released: 0, failed: 1 });
    expect(HeldTransfer.updateOne).toHaveBeenCalledWith(
      { _id: 'h2' },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'failed', failureReason: 'account sequence mismatch' }) })
    );
  });
});
