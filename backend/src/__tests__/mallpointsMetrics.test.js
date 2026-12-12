// GET /api/liquidity/mallpoints/metrics is a positional destructure of a
// 13-entry Promise.all, so a mis-ordered aggregate would not throw — it would
// quietly publish one bucket's figures under another's label. Every bucket
// below returns a distinct number so any swap of two queries fails loudly, and
// the MLCNS-safety invariant gets its own case: settled swaps must not move
// `mlcnsRemaining`, because a swap's Mallcoin is custodied, not paid out.
//
// Access control (requireAdmin + requireCategory('mlpts')) is stubbed to a
// pass-through here; it is covered by the adminAuth/category suites. This file
// is only about the ledger arithmetic.
const request = require('supertest');
const express = require('express');

const MONTH = (() => {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
})();

/** flow + whether the pipeline is monthly (has a createdAt bound) → rows. */
function ledgerMock() {
  return jest.fn(async (pipeline) => {
    const match = pipeline[0].$match;
    const monthly = Boolean(match.createdAt);
    const id = monthly ? MONTH : null;
    switch (match.flow) {
      case 'mallpoints_purchase':
        return [{ _id: id, kes: 1010, mlpts: 111, count: 11 }];
      case 'mallpoints_convert':
        return [{ _id: id, kes: 2020, mlcns: 222, count: 22 }];
      case 'mlcns_swap_to_points':
        return [{ _id: id, mlcns: 333, mlpts: 444, count: 33 }];
      default:
        throw new Error(`unexpected ledger flow: ${match.flow}`);
    }
  });
}

describe('GET /api/liquidity/mallpoints/metrics', () => {
  let app;
  let ledgerAggregate;

  beforeEach(() => {
    jest.resetModules();

    ledgerAggregate = ledgerMock();
    jest.doMock('../models/LiquidityPoolActivity', () => ({ aggregate: ledgerAggregate }));
    jest.doMock('../models/WalletTransaction', () => ({
      aggregate: jest.fn(async (pipeline) => {
        const monthly = Boolean(pipeline[0].$match.created_at);
        return [
          { _id: monthly ? { month: MONTH, type: 'credit' } : 'credit', amount: 555, count: 55 },
          { _id: monthly ? { month: MONTH, type: 'debit' } : 'debit', amount: 556, count: 56 },
        ];
      }),
    }));
    jest.doMock('../models/MallcoinPurchase', () => ({
      aggregate: jest.fn(async () => [{ _id: MONTH, kes: 6060, mlcns: 666, count: 66 }]),
    }));
    jest.doMock('../models/WithdrawalRequest', () => ({
      aggregate: jest.fn(async () => [{ _id: MONTH, kes: 7070, mlcns: 777, count: 77 }]),
    }));
    jest.doMock('../models/MallPointAccount', () => ({
      aggregate: jest.fn(async () => [{ _id: null, accounts: 88, balance: 888 }]),
    }));
    // Only the handlers routes/liquidity.js registers; this suite never calls
    // them, but express rejects a non-function argument at mount time.
    jest.doMock('../controllers/liquidityController', () => ({
      getAllPools: (req, res) => res.json({ ok: true }),
      getPool: (req, res) => res.json({ ok: true }),
      addLiquidity: (req, res) => res.json({ ok: true }),
      removeLiquidity: (req, res) => res.json({ ok: true }),
      getUserPosition: (req, res) => res.json({ ok: true }),
    }));
    jest.doMock('../middleware/adminAuth', () => ({
      requireAdmin: (req, res, next) => next(),
    }));
    jest.doMock('../middleware/categoryAccess', () => ({
      requireCategory: () => (req, res, next) => next(),
    }));

    app = express();
    app.use('/api/liquidity', require('../routes/liquidity'));
  });

  async function metrics() {
    const res = await request(app).get('/api/liquidity/mallpoints/metrics');
    expect(res.status).toBe(200);
    return res.body;
  }

  test('reads the swap flow as its own ledger bucket', async () => {
    await metrics();
    const flows = ledgerAggregate.mock.calls.map(([p]) => p[0].$match.flow);
    expect(flows).toEqual(
      expect.arrayContaining(['mallpoints_purchase', 'mallpoints_convert', 'mlcns_swap_to_points'])
    );
    // Monthly and all-time for each of the three flows.
    expect(flows.filter((f) => f === 'mlcns_swap_to_points')).toHaveLength(2);
  });

  test('each monthly bucket carries its own figures', async () => {
    const body = await metrics();
    const row = body.monthly.find((r) => r.month === MONTH);
    expect(row).toMatchObject({
      purchaseKes: 1010,
      mlptsPurchased: 111,
      purchaseCount: 11,
      conversionKes: 2020,
      conversionMlcnsIssued: 222,
      conversionCount: 22,
      swapMlcnsIn: 333,
      swapMlptsCreated: 444,
      swapCount: 33,
      rewardedMlpts: 555,
      spentMlpts: 556,
      mlcnsBoughtIn: 666,
      mlcnsPaidOut: 777,
    });
  });

  test('settled swaps do not reduce the running MLCNS remainder', async () => {
    const body = await metrics();
    const row = body.monthly.find((r) => r.month === MONTH);
    // bought − paid out, with the swap's custodied Mallcoin deliberately absent.
    expect(row.mlcnsRemaining).toBe(666 - 777);
    expect(body.allTime.mlcns.remaining).toBe(666 - 777);
  });

  test('reports the reverse leg all-time', async () => {
    const body = await metrics();
    expect(body.allTime.swaps).toEqual({ mlcnsIn: 333, mlptsCreated: 444, count: 33 });
    // The forward leg stays forward-only: a swap is never counted as MLCNS
    // issued against redeemed Mallpoints.
    expect(body.allTime.conversions).toEqual({ kesValue: 2020, mlcnsIssued: 222, count: 22 });
    expect(body.allTime.heldNow).toEqual({ accounts: 88, balance: 888 });
  });
});

// The swap action list is the operator's view of the same money the metrics count:
// Mallcoin the pool holds against points it has not created. Without this route
// `listUncreditedSwaps` has no caller, so a swap that did not self-heal is invisible.
describe('GET /api/liquidity/mallpoints/swaps/uncredited', () => {
  let app;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../models/LiquidityPoolActivity', () => ({ aggregate: jest.fn() }));
    jest.doMock('../controllers/liquidityController', () => ({
      getAllPools: (req, res) => res.json({ ok: true }),
      getPool: (req, res) => res.json({ ok: true }),
      addLiquidity: (req, res) => res.json({ ok: true }),
      removeLiquidity: (req, res) => res.json({ ok: true }),
      getUserPosition: (req, res) => res.json({ ok: true }),
    }));
    jest.doMock('../middleware/adminAuth', () => ({ requireAdmin: (req, res, next) => next() }));
    jest.doMock('../middleware/categoryAccess', () => ({ requireCategory: () => (req, res, next) => next() }));
    jest.doMock('../services/swapService', () => ({
      listUncreditedSwaps: jest.fn(async ({ limit } = {}) => ({
        count: 1, owedPoints: 25, heldMlcns: 100, limit,
        items: [{ _id: 'q-dead', status: 'credit_failed', mlcns: 100, points: 25 }],
      })),
    }));
    app = express();
    app.use('/api/liquidity', require('../routes/liquidity'));
  });

  test('hands the operator what is owed and what is held', async () => {
    const res = await request(app).get('/api/liquidity/mallpoints/swaps/uncredited?limit=5');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, count: 1, owedPoints: 25, heldMlcns: 100, limit: '5' });
    expect(res.body.items[0]).toMatchObject({ _id: 'q-dead', status: 'credit_failed' });
  });
});
