// Regression coverage for the admin reconciliation-resolve and
// withdrawal-retry/resolve endpoints added to close M2/M3 of the UI/UX
// audit (Admin's Reconciliation and Withdrawals tabs previously had no way
// to act on a pending_manual/failed item short of a direct DB edit).
const request = require('supertest');
const express = require('express');

jest.mock('../models/user', () => ({ findOne: jest.fn(), findById: jest.fn(), decryptUserPii: (u) => u }));
jest.mock('../models/AuditLog', () => ({ create: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../models/ValidatorApplication', () => ({}));
jest.mock('../models/kyc', () => ({}));
jest.mock('../models/TaskSubmission', () => ({}));
jest.mock('../models/LiquidityReconciliation', () => ({ findById: jest.fn() }));
// decryptPhone: the retry route reads the (encrypted-at-rest) seller phone
// via this static; tests store plaintext, so the mock just passes it through.
jest.mock('../models/WithdrawalRequest', () => ({ findById: jest.fn(), find: jest.fn(), decryptPhone: (w) => ({ ...w, phone: w.phone }) }));
jest.mock('../middleware/adminAuth', () => ({
  // adminCategory: 'treasury' — reconciliation + withdrawal admin routes sit
  // behind requireCategory('treasury').
  requireAdmin: (req, res, next) => { req.user = { _id: 'admin1', email: 'admin@x.com', role: 'admin', adminCategory: 'treasury' }; next(); },
  requireSuperAdmin: (req, res, next) => next(),
}));
jest.mock('../middleware/authCache', () => ({ invalidateCachedUser: jest.fn() }));
jest.mock('../models/BurnPolicy', () => ({ BurnPolicy: {}, DynamicBurnThreshold: {} }));
jest.mock('../models/TreasuryLedger', () => ({}));
jest.mock('../models/MaintenanceMode', () => ({}));
jest.mock('../middleware/maintenanceMode', () => ({ invalidateCache: jest.fn() }));
jest.mock('../models/Campaign', () => ({}));
jest.mock('../models/WalletTransaction', () => ({}));
jest.mock('../models/BadgePurchase', () => ({}));
jest.mock('../models/BadgeIssuance', () => ({}));
jest.mock('../services/badgeService', () => ({ getUserBadgeInfo: jest.fn() }));
jest.mock('../services/badgeTxBuilder', () => ({ issueBadgeFromMnemonic: jest.fn() }));
jest.mock('../services/notify', () => ({ notify: jest.fn(), notifyUser: jest.fn() }));
jest.mock('../services/b2cPayoutService', () => ({ initiateB2CPayout: jest.fn() }));
// POST /withdrawals/:id/retry applies the same 29-day wallet-age rule as the
// original cash-out (it fires the same real B2C payout). The rule is covered
// by walletAgeService.test.js; here it is stubbed as satisfied so these tests
// keep asserting payout-state transitions rather than the age gate.
jest.mock('../services/walletAgeService', () => ({
  MIN_WALLET_AGE_DAYS: 29,
  checkWalletWithdrawalAge: jest.fn().mockResolvedValue({
    ok: true, code: null, minimumDays: 29, ageDays: 40,
    reference: 'walletLinkedAt', referenceAt: null, unlockAt: null, walletLinked: true,
  }),
  describeWalletAgeBlock: jest.fn(() => null),
}));
// Withdrawal transition emits are fire-and-forget through activityEvents; the
// test asserts the emits + template-required fields here instead of reaching
// the real notification engine. userSafeReason is mirrored with a trivial
// passthrough of the real helper's contract (returns a non-empty string).
jest.mock('../services/activityEvents', () => ({
  userIdForAddress: jest.fn().mockResolvedValue('holder-user-1'),
  userSafeReason: (value, fallback) => String(value || fallback || 'safe reason'),
  emitWithdrawalRequested: jest.fn().mockResolvedValue({ success: true }),
  emitWithdrawalProcessing: jest.fn().mockResolvedValue({ success: true }),
  emitWithdrawalCompleted: jest.fn().mockResolvedValue({ success: true }),
  emitWithdrawalFailed: jest.fn().mockResolvedValue({ success: true }),
  emitComplianceAlert: jest.fn().mockResolvedValue({ success: true }),
  emitKycApproved: jest.fn().mockResolvedValue({ success: true }),
  emitKycRejected: jest.fn().mockResolvedValue({ success: true }),
}));
// The real limiter is a shared singleton keyed by IP — across this file's
// ~13 requests to the same limiters.strict-gated routes it would otherwise
// trip a real 429 partway through, unrelated to anything under test here.
jest.mock('../middleware/rateLimiter', () => ({
  limiters: { strict: (req, res, next) => next() },
}));
// The treasury pool surfaces read the net-margin ledger. Only the ledger READ
// is stubbed here (its maths is covered by poolReserveService.test.js); the
// rest of the module stays real so these tests exercise the actual response
// shape the admin window renders.
jest.mock('../services/poolReserveService', () => {
  const actual = jest.requireActual('../services/poolReserveService');
  return {
    ...actual,
    getPoolReserveState: jest.fn(),
    getAllTimeReceipts: jest.fn(),
    invalidatePoolReserveCache: jest.fn(),
  };
});
// Same for the payment ceiling: describeSla stays real (it is a pure view of
// the withdrawal document), while enforceNow — which releases funds — is
// stubbed and covered by withdrawalSlaService.test.js.
jest.mock('../services/withdrawalSlaService', () => {
  const actual = jest.requireActual('../services/withdrawalSlaService');
  return { ...actual, enforceNow: jest.fn() };
});
// The tamper-evident chain append is fire-and-forget on every privileged
// mutation; stubbed so these tests don't buffer writes against a real Mongo.
// Everything else the integrity routes expose stays real.
jest.mock('../services/auditChainService', () => {
  const actual = jest.requireActual('../services/auditChainService');
  return { ...actual, appendAuditEvent: jest.fn().mockResolvedValue({ ok: true }) };
});

const LiquidityReconciliation = require('../models/LiquidityReconciliation');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const AuditLog = require('../models/AuditLog');
const { initiateB2CPayout } = require('../services/b2cPayoutService');
const poolReserveService = require('../services/poolReserveService');
const withdrawalSlaService = require('../services/withdrawalSlaService');
const auditChainService = require('../services/auditChainService');
const activityEvents = require('../services/activityEvents');
const adminPanel = require('../routes/adminPanel');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminPanel);
  return app;
}

function fakeDoc(initial) {
  return { ...initial, save: jest.fn().mockResolvedValue(undefined) };
}

// The transition emits run fire-and-forget behind userIdForAddress().then(...)
// — let the microtask/setImmediate chain settle before asserting.
async function flushAsync() {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('POST /api/admin/reconciliation/:id/resolve', () => {
  let app;
  beforeEach(() => { jest.clearAllMocks(); app = buildApp(); });

  test('400s when no note is given', async () => {
    const res = await request(app).post('/api/admin/reconciliation/r1/resolve').send({});
    expect(res.status).toBe(400);
    expect(LiquidityReconciliation.findById).not.toHaveBeenCalled();
  });

  test('404s when the item does not exist', async () => {
    LiquidityReconciliation.findById.mockResolvedValue(null);
    const res = await request(app).post('/api/admin/reconciliation/r1/resolve').send({ note: 'handled manually' });
    expect(res.status).toBe(404);
  });

  test('409s when the item is already resolved', async () => {
    LiquidityReconciliation.findById.mockResolvedValue(fakeDoc({ _id: 'r1', status: 'resolved' }));
    const res = await request(app).post('/api/admin/reconciliation/r1/resolve').send({ note: 'handled manually' });
    expect(res.status).toBe(409);
  });

  test('marks a pending_manual item resolved and records the note', async () => {
    const doc = fakeDoc({ _id: 'r1', status: 'pending_manual', mlcnsAmount: 10 });
    LiquidityReconciliation.findById.mockResolvedValue(doc);

    const res = await request(app).post('/api/admin/reconciliation/r1/resolve').send({ note: 'Manually re-added liquidity via admin wallet.' });

    expect(res.status).toBe(200);
    expect(doc.status).toBe('resolved');
    expect(doc.resolutionNote).toBe('Manually re-added liquidity via admin wallet.');
    expect(doc.resolvedBy).toBe('admin1');
    expect(doc.resolvedAt).toBeInstanceOf(Date);
    expect(doc.save).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/admin/withdrawals/:id/retry', () => {
  let app;
  beforeEach(() => { jest.clearAllMocks(); app = buildApp(); });

  test('404s when the withdrawal does not exist', async () => {
    WithdrawalRequest.findById.mockResolvedValue(null);
    const res = await request(app).post('/api/admin/withdrawals/w1/retry');
    expect(res.status).toBe(404);
  });

  test('409s when the withdrawal is not currently failed', async () => {
    WithdrawalRequest.findById.mockResolvedValue(fakeDoc({ _id: 'w1', status: 'completed' }));
    const res = await request(app).post('/api/admin/withdrawals/w1/retry');
    expect(res.status).toBe(409);
    expect(initiateB2CPayout).not.toHaveBeenCalled();
  });

  test('retries a held-for-review withdrawal whose sell already broadcast', async () => {
    // sellExecutionService leaves a payout it could not start as
    // `pending_review` rather than `failed`, so that the SLA sweep can find it.
    // The treasury must be able to act on the same record before the ceiling.
    const doc = fakeDoc({
      _id: 'w1', status: 'pending_review', sellTxHash: 'SELLTX1',
      phone: '254712345678', amountMlcns: 100, withdrawalId: 'wd1', saleId: 'sale-1', walletAddress: 'mall1holder',
    });
    WithdrawalRequest.findById.mockResolvedValue(doc);
    initiateB2CPayout.mockResolvedValue({ ok: true, payoutRef: 'REF124' });

    const res = await request(app).post('/api/admin/withdrawals/w1/retry');

    expect(res.status).toBe(200);
    expect(initiateB2CPayout).toHaveBeenCalledWith({ sellerPhone: '254712345678', mlcnsAmount: 100, saleId: 'sale-1' });
    expect(doc.status).toBe('payout_initiated');
  });

  test('refuses to re-push a held payout that was never broadcast', async () => {
    // No sellTxHash means no MLCNS moved: paying it would be a free payout, and
    // the ceiling ladder (settle-now) is the route that closes it instead.
    const doc = fakeDoc({ _id: 'w1', status: 'pending_review', phone: '254712345678', withdrawalId: 'wd1' });
    WithdrawalRequest.findById.mockResolvedValue(doc);

    const res = await request(app).post('/api/admin/withdrawals/w1/retry');

    expect(res.status).toBe(409);
    expect(initiateB2CPayout).not.toHaveBeenCalled();
  });

  test('403s without paying out when the wallet has not met the cash-out age rule', async () => {
    // A retry moves the same real money as the original request, so it is
    // bound by the 29-day rule too. Without this check, "retry" would be a
    // working route around the rule for a wallet that was never old enough.
    const { checkWalletWithdrawalAge } = require('../services/walletAgeService');
    checkWalletWithdrawalAge.mockResolvedValueOnce({
      ok: false, code: 'wallet_age_not_met', minimumDays: 29, ageDays: 4,
      reference: 'walletLinkedAt', referenceAt: '2026-11-07T00:00:00.000Z',
      unlockAt: '2026-12-06T00:00:00.000Z', walletLinked: true,
    });
    const doc = fakeDoc({ _id: 'w1', status: 'failed', phone: '254712345678', amountMlcns: 100, withdrawalId: 'wd1', walletAddress: 'mall1holder' });
    WithdrawalRequest.findById.mockResolvedValue(doc);

    const res = await request(app).post('/api/admin/withdrawals/w1/retry');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('wallet_age_not_met');
    expect(initiateB2CPayout).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
  });

  test('re-initiates the payout and marks it initiated on success', async () => {
    const doc = fakeDoc({ _id: 'w1', status: 'failed', phone: '254712345678', amountMlcns: 100, withdrawalId: 'wd1', walletAddress: 'mall1holder' });
    WithdrawalRequest.findById.mockResolvedValue(doc);
    initiateB2CPayout.mockResolvedValue({ ok: true, payoutRef: 'REF123' });

    const res = await request(app).post('/api/admin/withdrawals/w1/retry');

    expect(res.status).toBe(200);
    expect(initiateB2CPayout).toHaveBeenCalledWith({ sellerPhone: '254712345678', mlcnsAmount: 100, saleId: 'withdrawal-wd1' });
    expect(doc.status).toBe('payout_initiated');
    expect(doc.payoutRef).toBe('REF123');

    await flushAsync();
    // wallet.withdrawal_processing template requires amount/asset/reference_id.
    expect(activityEvents.emitWithdrawalProcessing).toHaveBeenCalledWith('holder-user-1', {
      amount: 100,
      asset: 'MLCNS',
      reference_id: 'REF123',
    });
  });

  test('502s and leaves the withdrawal failed when the retry itself fails', async () => {
    const doc = fakeDoc({ _id: 'w1', status: 'failed', phone: '254712345678', amountMlcns: 100, withdrawalId: 'wd1', walletAddress: 'mall1holder' });
    WithdrawalRequest.findById.mockResolvedValue(doc);
    initiateB2CPayout.mockResolvedValue({ ok: false, error: 'Safaricom unreachable' });

    const res = await request(app).post('/api/admin/withdrawals/w1/retry');

    expect(res.status).toBe(502);
    expect(doc.status).toBe('failed');

    await flushAsync();
    // wallet.withdrawal_failed template requires amount/asset/user_safe_reason/
    // reference_id — the sanitized admin note, never nothing (the old bug:
    // dispatchEvent rejected the event with "Missing required fields").
    expect(activityEvents.emitWithdrawalFailed).toHaveBeenCalledWith('holder-user-1', {
      amount: 100,
      asset: 'MLCNS',
      user_safe_reason: 'Safaricom unreachable',
      reference_id: 'wd1',
    });
  });

  test('503s and keeps the withdrawal retryable when the market price cannot be verified', async () => {
    const doc = fakeDoc({
      _id: 'w1', status: 'failed', phone: '254712345678', amountMlcns: 100,
      withdrawalId: 'wd1', walletAddress: 'mall1holder',
    });
    WithdrawalRequest.findById.mockResolvedValue(doc);
    initiateB2CPayout.mockResolvedValue({
      ok: false,
      error: 'Unable to verify the current market price right now. Please try again shortly.',
      code: 'market_price_unverified',
      retryable: true,
    });

    const res = await request(app).post('/api/admin/withdrawals/w1/retry');

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('market_price_unverified');
    expect(res.body.withdrawal.status).toBe('failed');
    expect(doc.status).toBe('failed');
    expect(doc.notes).toMatch(/Unable to verify/);
    expect(doc.save).toHaveBeenCalledTimes(1);
    expect(AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      action: 'withdrawal_retry',
      outcome: 'failure',
      details: expect.objectContaining({ outcome: 'deferred' }),
    }));
    expect(auditChainService.appendAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'admin' }), 'admin_withdrawal_retry', 'withdrawal:wd1',
      expect.objectContaining({ outcome: 'deferred' }),
    );

    await flushAsync();
    // A temporary chain-read outage is not a terminal payout failure. Treasury
    // must be able to retry the same record without a contradictory user alert.
    expect(activityEvents.emitWithdrawalFailed).not.toHaveBeenCalled();
    expect(activityEvents.emitWithdrawalProcessing).not.toHaveBeenCalled();
  });

  test('202s and moves to pending_review when the retry requires manual approval', async () => {
    const doc = fakeDoc({ _id: 'w1', status: 'failed', phone: '254712345678', amountMlcns: 100, withdrawalId: 'wd1', walletAddress: 'mall1holder' });
    WithdrawalRequest.findById.mockResolvedValue(doc);
    initiateB2CPayout.mockResolvedValue({ ok: false, error: 'Daily cap exceeded', requiresApproval: true });

    const res = await request(app).post('/api/admin/withdrawals/w1/retry');

    expect(res.status).toBe(202);
    expect(doc.status).toBe('pending_review');

    await flushAsync();
    // A cap-rejection is "queued for a human", not a failure — the user must
    // NOT get a withdrawal-failed notice here (matches sellExecutionService).
    expect(activityEvents.emitWithdrawalFailed).not.toHaveBeenCalled();
    expect(activityEvents.emitWithdrawalProcessing).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/withdrawals/:id/resolve', () => {
  let app;
  beforeEach(() => { jest.clearAllMocks(); app = buildApp(); });

  test('400s for an invalid outcome', async () => {
    const res = await request(app).post('/api/admin/withdrawals/w1/resolve').send({ outcome: 'bogus', note: 'x' });
    expect(res.status).toBe(400);
    expect(WithdrawalRequest.findById).not.toHaveBeenCalled();
  });

  test('400s when no note is given', async () => {
    const res = await request(app).post('/api/admin/withdrawals/w1/resolve').send({ outcome: 'refunded' });
    expect(res.status).toBe(400);
  });

  test('409s when the withdrawal is not currently failed', async () => {
    WithdrawalRequest.findById.mockResolvedValue(fakeDoc({ _id: 'w1', status: 'completed' }));
    const res = await request(app).post('/api/admin/withdrawals/w1/resolve').send({ outcome: 'refunded', note: 'sent manually' });
    expect(res.status).toBe(409);
  });

  test('409s for a cash-out that never broadcast, and points at settle-now', async () => {
    // queued_liquidity means the MLCNS is still in the wallet: resolving it by
    // hand would mark money paid that was never owed.
    WithdrawalRequest.findById.mockResolvedValue(fakeDoc({ _id: 'w1', status: 'queued_liquidity' }));
    const res = await request(app).post('/api/admin/withdrawals/w1/resolve').send({ outcome: 'completed', note: 'paid by hand' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/settle-now/);
  });

  test('records a manual payment for a withdrawal held on a failed payout', async () => {
    // The workaround the treasury needs while the B2C credentials are unusable:
    // the sell broadcast, the payout could not start, and an admin pays the
    // seller outside Daraja. This record used to be unresolvable, because only
    // `failed` was accepted and sellExecutionService now holds instead of closing.
    const doc = fakeDoc({
      _id: 'w1', status: 'pending_review', withdrawalId: 'wd1', amountMlcns: 100,
      amountKes: 58, walletAddress: 'mall1holder',
    });
    WithdrawalRequest.findById.mockResolvedValue(doc);
    activityEvents.emitWithdrawalCompleted.mockClear();

    const res = await request(app).post('/api/admin/withdrawals/w1/resolve')
      .send({ outcome: 'completed', note: 'Paid to 254712345678 via M-Pesa manual transfer, ref MFT1' });

    expect(res.status).toBe(200);
    expect(doc.status).toBe('completed');
    expect(doc.notes).toMatch(/MFT1/);

    await flushAsync();
    expect(activityEvents.emitWithdrawalCompleted).toHaveBeenCalledWith('holder-user-1', expect.objectContaining({
      amount: 100, asset: 'MLCNS', tx_status: 'completed', reference_id: 'wd1',
    }));
  });

  test('records a manual refund outcome and raises the settlement alert', async () => {
    const doc = fakeDoc({ _id: 'w1', status: 'failed', withdrawalId: 'wd1', amountMlcns: 42, walletAddress: 'mall1holder' });
    WithdrawalRequest.findById.mockResolvedValue(doc);

    const res = await request(app).post('/api/admin/withdrawals/w1/resolve').send({ outcome: 'refunded', note: 'Refunded via manual M-Pesa send, ref XYZ.' });

    expect(res.status).toBe(200);
    expect(doc.status).toBe('refunded');
    expect(doc.notes).toBe('Refunded via manual M-Pesa send, ref XYZ.');
    // Settling a payout by hand moves money the pool ledger cannot see from
    // here, so the cached position is dropped on both outcomes — otherwise the
    // next cash-out could be authorised against KES that is already gone.
    expect(poolReserveService.invalidatePoolReserveCache).toHaveBeenCalled();

    await flushAsync();
    // 'refunded' = funds went back through another channel, not a completed
    // payout — security.compliance_alert is the matching template (requires
    // alert_type + required_action); there is no withdrawal_refunded template.
    expect(activityEvents.emitComplianceAlert).toHaveBeenCalledWith('holder-user-1', {
      alert_type: 'Withdrawal settlement update',
      required_action: 'Refunded via manual M-Pesa send, ref XYZ.',
      referenceId: 'wd1',
    });
    expect(activityEvents.emitWithdrawalCompleted).not.toHaveBeenCalled();
  });

  test('records a completed outcome and tells the user the withdrawal completed', async () => {
    const doc = fakeDoc({ _id: 'w1', status: 'failed', withdrawalId: 'wd1', amountMlcns: 42, walletAddress: 'mall1holder' });
    WithdrawalRequest.findById.mockResolvedValue(doc);

    const res = await request(app).post('/api/admin/withdrawals/w1/resolve').send({ outcome: 'completed', note: 'Sent manually via M-Pesa, ref ABC.' });

    expect(res.status).toBe(200);
    expect(doc.status).toBe('completed');

    await flushAsync();
    // wallet.withdrawal_completed requires amount/asset/tx_status/reference_id.
    expect(activityEvents.emitWithdrawalCompleted).toHaveBeenCalledWith('holder-user-1', {
      amount: 42,
      asset: 'MLCNS',
      tx_status: 'completed',
      reference_id: 'wd1',
    });
    expect(activityEvents.emitComplianceAlert).not.toHaveBeenCalled();
  });
});

// The treasury window's pool surface: it must show exactly what the gates see
// (net-margin reserves, the percentage reserve floor, the committed/drawable
// split), the all-time receipts figure that includes badge money, and the
// withdrawals currently waiting on the 72-hour payment ceiling.
describe('GET /api/admin/treasury/pool', () => {
  let app;
  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    // Built with the real derivation so the response is asserted against a
    // state the service could actually produce, not a hand-written shape.
    poolReserveService.getPoolReserveState.mockResolvedValue(poolReserveService._derivePoolState({
      mlcnsInflowKes: 80000,
      mlcnsInflowMlcns: 1000,
      mlcnsInflowCount: 12,
      mallpointsInflowKes: 20000,
      mallpointsInflowCount: 30,
      settledOutflowKes: 40000,
      settledOutflowMlcns: 500,
      settledOutflowCount: 7,
      committedOutflowKes: 10000,
      committedOutflowCount: 2,
    }));
    poolReserveService.getAllTimeReceipts.mockResolvedValue({
      totalKes: 115000,
      mallcoinPurchaseKes: 80000,
      mallpointsPurchaseKes: 20000,
      badgePurchaseKes: 15000,
      badgeExcludedFromPool: true,
      paidOutKes: 40000,
    });
    mockHeldWithdrawals([
      {
        withdrawalId: 'wd1', status: 'queued_liquidity', amountKes: 12000, amountMlcns: 15,
        queuedAt: new Date(Date.now() - 80 * 3600 * 1000),
      },
    ]);
  });

  function mockHeldWithdrawals(docs) {
    WithdrawalRequest.find.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(docs) }),
      }),
    });
  }

  test('reports the pool as a net-margin ledger with every figure as a percentage of inflow', async () => {
    const res = await request(app).get('/api/admin/treasury/pool');

    expect(res.status).toBe(200);
    expect(res.body.pool).toMatchObject({
      reserveSource: 'net-margin-ledger',
      inflowKes: 100000,
      availableKes: 60000,
      reserveFloorPct: 20,
      reserveFloorKes: 20000,
      drawableKes: 30000,
      badgeReceiptsExcludedFromPool: true,
    });
    expect(res.body.pool.percent.ofInflowDrawable).toBe(30);
    // Read straight from the ledger, never from a cache tick, so an admin
    // acting on this page is acting on the current position.
    expect(poolReserveService.getPoolReserveState).toHaveBeenCalledWith({ force: true });
  });

  test('shows the all-time receipts alongside the pool, badges included', async () => {
    const res = await request(app).get('/api/admin/treasury/pool');

    expect(res.body.receipts).toMatchObject({ totalKes: 115000, badgePurchaseKes: 15000 });
    expect(res.body.receipts.badgeExcludedFromPool).toBe(true);
  });

  test('lists what is waiting on the payment ceiling, with the countdown each item has left', async () => {
    const res = await request(app).get('/api/admin/treasury/pool');

    expect(res.body.paymentCeiling).toMatchObject({ maxDelayHours: 72, slaFloorPct: 5, heldCount: 1, heldKes: 12000 });
    const held = res.body.paymentCeiling.held[0];
    expect(held.withdrawalId).toBe('wd1');
    expect(held.sla.held).toBe(true);
    expect(held.sla.overdue).toBe(true); // 80 hours queued > the 72-hour ceiling
    expect(held.sla.slaFloorPct).toBe(5);
  });

  test('fails closed with 503 rather than showing an unreadable pool as empty', async () => {
    poolReserveService.getPoolReserveState.mockRejectedValue(new Error('mongo down'));

    const res = await request(app).get('/api/admin/treasury/pool');

    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/not readable/i);
    // Not a zeroed-out pool: the window has to be able to tell the two apart.
    expect(res.body.pool).toBeUndefined();
  });
});

// The operator's way to run the 72-hour ladder now instead of waiting for the
// sweep — it must call the same code path the automation uses, so settling
// early cannot leave a state the sweep would not itself have produced.
describe('POST /api/admin/withdrawals/:id/settle-now', () => {
  let app;
  beforeEach(() => { jest.clearAllMocks(); app = buildApp(); });

  test('runs the ceiling ladder for the named withdrawal and records it twice', async () => {
    withdrawalSlaService.enforceNow.mockResolvedValue({
      ok: true, withdrawalId: 'wd1', status: 'queued_liquidity', action: 'settled',
    });

    const res = await request(app).post('/api/admin/withdrawals/w1/settle-now').send({});

    expect(res.status).toBe(200);
    expect(withdrawalSlaService.enforceNow).toHaveBeenCalledWith({ withdrawalId: 'w1' });
    expect(res.body).toMatchObject({ ok: true, action: 'settled', withdrawalId: 'wd1' });
    // Admin audit trail + tamper-evident chain, the same pair every other
    // privileged mutation on this router writes.
    expect(AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({ action: 'withdrawal_settled_now' }));
    expect(auditChainService.appendAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'admin' }), 'admin_withdrawal_settle_now', 'withdrawal:wd1',
      expect.objectContaining({ action: 'settled' }),
    );
  });

  test('404s for an unknown withdrawal', async () => {
    withdrawalSlaService.enforceNow.mockResolvedValue({ ok: false, reason: 'not_found' });

    const res = await request(app).post('/api/admin/withdrawals/nope/settle-now').send({});

    expect(res.status).toBe(404);
  });

  test('409s when the withdrawal is not being held, and says what it is instead', async () => {
    withdrawalSlaService.enforceNow.mockResolvedValue({ ok: false, reason: 'not_held', status: 'completed' });

    const res = await request(app).post('/api/admin/withdrawals/w1/settle-now').send({});

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/completed/);
  });

  test('503s when the pool ledger cannot be read, and does not audit a decision that never happened', async () => {
    withdrawalSlaService.enforceNow.mockResolvedValue({
      ok: false, reason: 'pool_state_unreadable', error: 'mongo down',
    });

    const res = await request(app).post('/api/admin/withdrawals/w1/settle-now').send({});

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('pool_state_unreadable');
    expect(AuditLog.create).not.toHaveBeenCalled();
  });
});

// The treasury window can only fix a cash-out it can see. A payout Safaricom
// refused is recorded 'failed' after the sell already broadcast, so a list that
// filters to pending_review alone hides exactly the rows that need a human.
describe('GET /api/admin/withdrawals', () => {
  let app;
  let capturedQuery;
  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    capturedQuery = null;
    WithdrawalRequest.find.mockImplementation((q) => {
      capturedQuery = q;
      return {
        sort: jest.fn().mockReturnValue({
          skip: jest.fn().mockReturnValue({
            limit: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
          }),
        }),
      };
    });
    WithdrawalRequest.countDocuments = jest.fn().mockResolvedValue(0);
  });

  test('runs a comma-separated status filter as $in', async () => {
    await request(app).get('/api/admin/withdrawals?status=queued_liquidity,pending_review,resign_required,failed');

    expect(capturedQuery.status).toEqual({
      $in: ['queued_liquidity', 'pending_review', 'resign_required', 'failed'],
    });
  });

  test('keeps a single status as an equality filter', async () => {
    await request(app).get('/api/admin/withdrawals?status=failed');
    expect(capturedQuery.status).toBe('failed');
  });

  test('attaches the payment-ceiling view so the countdown renders per row', async () => {
    WithdrawalRequest.find.mockReturnValue({
      sort: jest.fn().mockReturnValue({
        skip: jest.fn().mockReturnValue({
          limit: jest.fn().mockReturnValue({
            lean: jest.fn().mockResolvedValue([
              {
                _id: 'w1', withdrawalId: 'wd1', status: 'pending_review', walletAddress: 'mall1',
                amountKes: 5000, amountMlcns: 50, sellTxHash: 'SELL1',
                slaDeadlineAt: new Date(Date.now() + 3600 * 1000),
              },
            ]),
          }),
        }),
      }),
    });

    const res = await request(app).get('/api/admin/withdrawals?status=pending_review');

    expect(res.status).toBe(200);
    expect(res.body.withdrawals[0].sla).toMatchObject({ held: true });
    expect(res.body.paymentCeilingHours).toBeGreaterThan(0);
  });
});
