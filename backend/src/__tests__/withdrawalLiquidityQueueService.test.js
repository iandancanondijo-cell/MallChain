// The service reads the withdrawal's phone through the model's static
// decryptPhone() (models/WithdrawalRequest.js:83), which returns the document
// as a plain object with `phone` run through decryptField(). The fixture
// phones here are already plaintext, so the mock mirrors the shape without
// touching crypto — but it has to exist, or the release path throws before it
// can settle anything.
jest.mock('../models/WithdrawalRequest', () => ({
  find: jest.fn(),
  decryptPhone: jest.fn((request) => (request ? { ...request } : request)),
}));
jest.mock('../models/MallcoinSale', () => ({
  findOne: jest.fn(),
  decryptPendingTxBytes: jest.fn(),
}));
jest.mock('../models/user', () => ({
  findOne: jest.fn().mockResolvedValue(null),
}));
jest.mock('../controllers/liquidityController', () => ({
  fetchPoolsFromBlockchain: jest.fn(),
}));
jest.mock('../services/sellGateService', () => ({
  SELL_POOL_ID: 2,
  checkSellLiquidity: jest.fn(),
}));
// The queue is now sized against the pool's net-margin ledger
// (services/poolReserveService.js), not the raw on-chain reserve figure. The
// ledger maths itself is covered by poolReserveService.test.js; here only the
// aggregate reads are replaced so a scan can be pointed at a known drawable
// amount. headroomFor stays real, so these tests assert against the genuine
// percentage-floor calculation rather than a stubbed number.
jest.mock('../services/poolReserveService', () => {
  const actual = jest.requireActual('../services/poolReserveService');
  return {
    ...actual,
    getPoolReserveState: jest.fn(),
    invalidatePoolReserveCache: jest.fn(),
  };
});
jest.mock('../services/sellExecutionService', () => ({
  executeSellSettlement: jest.fn(),
}));
jest.mock('../services/liquidityActivityService', () => ({
  recordWithdrawLiquidityActivity: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/notify', () => ({
  notifyUser: jest.fn().mockResolvedValue(undefined),
}));
// The wallet-age gate (services/walletAgeService.js) is consulted before a
// held withdrawal is released. These tests are about queue behaviour — FIFO,
// reserve pressure, stale signatures — so the gate is stubbed "old enough"
// here and its own behaviour is covered by walletAgeService.test.js.
jest.mock('../services/walletAgeService', () => ({
  MIN_WALLET_AGE_DAYS: 29,
  checkWalletWithdrawalAge: jest.fn().mockResolvedValue({
    ok: true,
    code: null,
    minimumDays: 29,
    ageDays: 40,
    reference: 'walletLinkedAt',
    referenceAt: '2026-10-01T00:00:00.000Z',
    unlockAt: '2026-10-30T00:00:00.000Z',
    walletLinked: true,
  }),
}));

const WithdrawalRequest = require('../models/WithdrawalRequest');
const MallcoinSale = require('../models/MallcoinSale');
const poolReserveService = require('../services/poolReserveService');
const { executeSellSettlement } = require('../services/sellExecutionService');
const { checkWalletWithdrawalAge } = require('../services/walletAgeService');
const {
  holdForLiquidity,
  releaseQueuedWithdrawal,
  processQueuedWithdrawals,
} = require('../services/withdrawalLiquidityQueueService');

/**
 * A pool state that leaves exactly `drawable` KES above its reserve floor.
 *
 * The queue scan reads `uncommittedKes` and `inflowKes` and derives the
 * headroom itself (`headroomFor` is the real implementation), so the fixture is
 * built from the other direction: a floor of 20% of `inflow`, and enough
 * uncommitted money above it to make `drawable` available.
 */
function poolWithDrawable(drawable) {
  const inflowKes = 10000;
  const reserveFloorKes = (inflowKes * 20) / 100; // POOL_MIN_RESERVE_PCT default
  return {
    inflowKes,
    availableKes: inflowKes,
    committedKes: 0,
    uncommittedKes: reserveFloorKes + drawable,
    reserveFloorPct: 20,
    reserveFloorKes,
    drawableKes: drawable,
  };
}

function makeWithdrawal(overrides = {}) {
  return {
    withdrawalId: 'w1',
    saleId: 's1',
    walletAddress: 'mall1address',
    phone: '254712345678',
    amountMlcns: 100,
    amountKes: 1000,
    status: 'pending_review',
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('withdrawalLiquidityQueueService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('holdForLiquidity', () => {
    test('holds the sale/withdrawal without ever calling executeSellSettlement', async () => {
      const sale = { save: jest.fn().mockResolvedValue(undefined) };
      const withdrawal = makeWithdrawal();

      await holdForLiquidity({ sale, withdrawal, txBytes: 'BASE64TX', estimatedKes: 1000, reserveKes: 500 });

      expect(sale.status).toBe('queued_liquidity');
      expect(sale.pendingTxBytes).toBe('BASE64TX');
      expect(sale.save).toHaveBeenCalled();
      expect(withdrawal.status).toBe('queued_liquidity');
      expect(withdrawal.queuedAt).toBeInstanceOf(Date);
      expect(withdrawal.save).toHaveBeenCalled();
      expect(executeSellSettlement).not.toHaveBeenCalled();
    });
  });

  describe('releaseQueuedWithdrawal', () => {
    test('decrypts the held tx bytes and settles without consuming the signature itself', async () => {
      const withdrawal = makeWithdrawal();
      const sale = { pendingTxBytes: 'ENCRYPTED', pendingTxBytesSetAt: new Date() };
      MallcoinSale.findOne.mockResolvedValue(sale);
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('DECRYPTED_TX_BYTES');
      executeSellSettlement.mockResolvedValue({ status: 200, body: { success: true } });

      const result = await releaseQueuedWithdrawal(withdrawal);

      expect(result.ok).toBe(true);
      // Signature consumption belongs to executeSellSettlement and happens only
      // after its price and wallet-age preflight gates pass.
      expect(sale.pendingTxBytes).toBe('ENCRYPTED');
      expect(executeSellSettlement).toHaveBeenCalledWith(
        expect.objectContaining({ txBytes: 'DECRYPTED_TX_BYTES', sellerAddress: withdrawal.walletAddress })
      );
    });

    test('a retryable price-verification failure keeps the held signature intact', async () => {
      const withdrawal = makeWithdrawal({ status: 'queued_liquidity' });
      const sale = { pendingTxBytes: 'ENCRYPTED', pendingTxBytesSetAt: new Date() };
      MallcoinSale.findOne.mockResolvedValue(sale);
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('DECRYPTED_TX_BYTES');
      executeSellSettlement.mockResolvedValue({
        status: 503,
        body: { code: 'market_price_unverified', retryable: true },
      });

      const result = await releaseQueuedWithdrawal(withdrawal);

      expect(result).toMatchObject({
        ok: false,
        code: 'market_price_unverified',
        retryable: true,
      });
      expect(sale.pendingTxBytes).toBe('ENCRYPTED');
      expect(withdrawal.status).toBe('queued_liquidity');
    });

    test('classifies a sequence-mismatch settlement result as resignRequired, not a hard failure', async () => {
      const withdrawal = makeWithdrawal();
      MallcoinSale.findOne.mockResolvedValue({ pendingTxBytes: 'ENCRYPTED' });
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('STALE_TX_BYTES');
      executeSellSettlement.mockResolvedValue({ status: 409, body: { error: 'stale' } });

      const result = await releaseQueuedWithdrawal(withdrawal);
      expect(result.ok).toBe(false);
      expect(result.resignRequired).toBe(true);
    });

    test('a wallet that has not met the cash-out age rule stays queued with its signature intact', async () => {
      // The age gate is checked BEFORE pendingTxBytes is cleared: consuming
      // the held signature and then refusing to pay would strand the
      // withdrawal in a state nothing can release.
      const withdrawal = makeWithdrawal();
      const sale = { pendingTxBytes: 'ENCRYPTED', pendingTxBytesSetAt: new Date() };
      MallcoinSale.findOne.mockResolvedValue(sale);
      checkWalletWithdrawalAge.mockResolvedValueOnce({
        ok: false, code: 'wallet_age_not_met', minimumDays: 29, ageDays: 12,
        reference: 'walletLinkedAt', referenceAt: '2026-10-30T00:00:00.000Z',
        unlockAt: '2026-11-28T00:00:00.000Z', walletLinked: true,
      });

      const result = await releaseQueuedWithdrawal(withdrawal);

      expect(result).toMatchObject({ ok: false, reason: 'wallet_age_not_met' });
      expect(sale.pendingTxBytes).toBe('ENCRYPTED');
      expect(withdrawal.status).toBe('pending_review');
      expect(executeSellSettlement).not.toHaveBeenCalled();
      checkWalletWithdrawalAge.mockResolvedValue({
        ok: true, code: null, minimumDays: 29, ageDays: 40, reference: 'walletLinkedAt',
        referenceAt: '2026-10-01T00:00:00.000Z', unlockAt: '2026-10-30T00:00:00.000Z', walletLinked: true,
      });
    });

    test('returns a plain failure when there is no held transaction to release', async () => {
      MallcoinSale.findOne.mockResolvedValue(null);
      const result = await releaseQueuedWithdrawal(makeWithdrawal());
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('missing_pending_tx');
      expect(executeSellSettlement).not.toHaveBeenCalled();
    });
  });

  describe('processQueuedWithdrawals', () => {
    function mockQueue(docs) {
      WithdrawalRequest.find.mockReturnValue({ sort: jest.fn().mockResolvedValue(docs) });
    }

    test('releases withdrawals oldest-first while they fit the pool headroom above its reserve floor', async () => {
      // drawable 1,500 -> w1 (1,000) fits, headroom becomes 500 -> w2 (400) fits
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(1500));
      const w1 = makeWithdrawal({ withdrawalId: 'w1', amountKes: 1000 });
      const w2 = makeWithdrawal({ withdrawalId: 'w2', amountKes: 400 });
      mockQueue([w1, w2]);
      // A fresh object per call because settlement owns signature consumption;
      // this mock deliberately leaves each held transaction untouched.
      MallcoinSale.findOne.mockImplementation(() => Promise.resolve({ pendingTxBytes: 'ENCRYPTED' }));
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('TX');
      executeSellSettlement.mockResolvedValue({ status: 200, body: { success: true } });

      const result = await processQueuedWithdrawals();

      expect(result.released).toEqual(['w1', 'w2']);
      expect(executeSellSettlement).toHaveBeenCalledTimes(2);
      expect(result.reserveFloorPct).toBe(20);
    });

    test('the headroom a scan can promise is the drawable percentage above the floor, never the whole reserve', async () => {
      // The pool physically holds 7,000 KES, but 2,000 of it is the 20% floor,
      // so only 5,000 is drawable. w1 sits inside what is actually available
      // and w2 only fits if the floor were ignored — which it must not be.
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(1500));
      mockQueue([
        makeWithdrawal({ withdrawalId: 'w1', amountKes: 1000 }),
        makeWithdrawal({ withdrawalId: 'w2', amountKes: 1000 }), // would need 2,000 total
      ]);
      MallcoinSale.findOne.mockImplementation(() => Promise.resolve({ pendingTxBytes: 'ENCRYPTED' }));
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('TX');
      executeSellSettlement.mockResolvedValue({ status: 200, body: { success: true } });

      const result = await processQueuedWithdrawals();

      expect(result.released).toEqual(['w1']);
      expect(executeSellSettlement).toHaveBeenCalledTimes(1);
    });

    test('each release is deducted from the running headroom so one scan cannot jointly over-promise', async () => {
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(1200));
      mockQueue([
        makeWithdrawal({ withdrawalId: 'w1', amountKes: 500 }),
        makeWithdrawal({ withdrawalId: 'w2', amountKes: 500 }),
        makeWithdrawal({ withdrawalId: 'w3', amountKes: 500 }), // 1,500 cumulative > 1,200
      ]);
      MallcoinSale.findOne.mockImplementation(() => Promise.resolve({ pendingTxBytes: 'ENCRYPTED' }));
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('TX');
      executeSellSettlement.mockResolvedValue({ status: 200, body: { success: true } });

      const result = await processQueuedWithdrawals();

      expect(result.released).toEqual(['w1', 'w2']);
    });

    test('a released withdrawal invalidates the pool cache so the next gate sees the new position', async () => {
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(1000));
      mockQueue([makeWithdrawal({ withdrawalId: 'w1', amountKes: 1000 })]);
      MallcoinSale.findOne.mockResolvedValue({ pendingTxBytes: 'ENCRYPTED' });
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('TX');
      executeSellSettlement.mockResolvedValue({ status: 200, body: { success: true } });

      await processQueuedWithdrawals();

      expect(poolReserveService.invalidatePoolReserveCache).toHaveBeenCalledTimes(1);
    });

    test('reads the ledger rather than the cache: a scan must see the inflow that just unblocked it', async () => {
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(1000));
      mockQueue([]);

      await processQueuedWithdrawals();

      expect(poolReserveService.getPoolReserveState).toHaveBeenCalledWith({ force: true });
    });

    test('nothing released leaves the cache alone', async () => {
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(100));
      mockQueue([makeWithdrawal({ withdrawalId: 'w1', amountKes: 1000 })]);

      const result = await processQueuedWithdrawals();

      expect(result.released).toEqual([]);
      expect(poolReserveService.invalidatePoolReserveCache).not.toHaveBeenCalled();
    });

    test('an explicit floorPct override reaches the headroom maths (the 72-hour SLA break-glass)', async () => {
      // Same pool, deeper floor: 5% instead of 20% makes 1,500 more drawable,
      // which is the only reason w1 can be released here.
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(0));
      mockQueue([makeWithdrawal({ withdrawalId: 'w1', amountKes: 1000 })]);
      MallcoinSale.findOne.mockResolvedValue({ pendingTxBytes: 'ENCRYPTED' });
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('TX');
      executeSellSettlement.mockResolvedValue({ status: 200, body: { success: true } });

      const blocked = await processQueuedWithdrawals();
      expect(blocked.released).toEqual([]);

      const released = await processQueuedWithdrawals({ floorPct: 5 });
      expect(released.released).toEqual(['w1']);
      expect(released.reserveFloorPct).toBe(5);
    });

    test('stops at the first withdrawal that does not fit (strict FIFO, not bin-packing)', async () => {
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(500));
      const w1 = makeWithdrawal({ withdrawalId: 'w1', amountKes: 1000 }); // does not fit
      const w2 = makeWithdrawal({ withdrawalId: 'w2', amountKes: 100 }); // would fit, but is behind w1
      mockQueue([w1, w2]);

      const result = await processQueuedWithdrawals();

      expect(result.released).toEqual([]);
      expect(executeSellSettlement).not.toHaveBeenCalled();
    });

    test('a failed release does not stop the scan from considering the rest of the queue', async () => {
      poolReserveService.getPoolReserveState.mockResolvedValue(poolWithDrawable(2000));
      const w1 = makeWithdrawal({ withdrawalId: 'w1', amountKes: 500 });
      const w2 = makeWithdrawal({ withdrawalId: 'w2', amountKes: 500 });
      mockQueue([w1, w2]);
      MallcoinSale.findOne
        .mockResolvedValueOnce(null) // w1 has no held tx -> fails
        .mockResolvedValueOnce({ pendingTxBytes: 'ENCRYPTED' }); // w2 releases fine
      MallcoinSale.decryptPendingTxBytes.mockReturnValue('TX');
      executeSellSettlement.mockResolvedValue({ status: 200, body: { success: true } });

      const result = await processQueuedWithdrawals();

      expect(result.released).toEqual(['w2']);
    });

    test('skips the scan cleanly (does not throw) when the pool ledger cannot be read', async () => {
      poolReserveService.getPoolReserveState.mockRejectedValue(new Error('ledger read failed'));
      const result = await processQueuedWithdrawals();
      expect(result.skipped).toBe(true);
      expect(result.released).toEqual([]);
      // Fail closed: with no trustworthy headroom figure nothing is released,
      // and the queue is left untouched for the next scan.
      expect(executeSellSettlement).not.toHaveBeenCalled();
      expect(WithdrawalRequest.find).not.toHaveBeenCalled();
    });
  });
});
