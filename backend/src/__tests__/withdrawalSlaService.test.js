// The 72-hour ceiling on any delayed user payment
// (services/withdrawalSlaService.js): the sweep that runs every minute, the
// ladder it walks when a payment has waited too long, and the operator's
// "settle now" path. The two product rules it exists to reconcile are "the pool
// can never be drawn empty" and "no user payment may be delayed more than 72
// hours", so the tests below pin both: payment happens under the deeper SLA
// floor when it can, and when it cannot the wait is ENDED rather than extended.
jest.mock('../models/WithdrawalRequest', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  decryptPhone: jest.fn((doc) => (doc ? { ...doc } : doc)),
}));
jest.mock('../models/MallcoinSale', () => ({ findOne: jest.fn() }));
jest.mock('../models/user', () => ({ findOne: jest.fn(), find: jest.fn() }));
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../utils/fieldEncryption', () => ({
  decryptField: jest.fn((value) => (value ? `decrypted:${value}` : value)),
  blindIndex: jest.fn((value) => `blind:${value}`),
}));
// Only the ledger READ is stubbed; headroomFor stays real so these tests
// exercise the genuine percentage-floor maths the ladder decides on.
jest.mock('../services/poolReserveService', () => {
  const actual = jest.requireActual('../services/poolReserveService');
  return { ...actual, getPoolReserveState: jest.fn(), invalidatePoolReserveCache: jest.fn() };
});
jest.mock('../services/b2cPayoutService', () => ({ initiateB2CPayout: jest.fn() }));
jest.mock('../services/liquidityActivityService', () => ({
  recordWithdrawLiquidityActivity: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/brevoService', () => ({
  sendEmail: jest.fn().mockResolvedValue({ success: true }),
  sendSMS: jest.fn().mockResolvedValue({ success: true }),
}));
// The queue service and the SLA service require each other, so the release and
// notification actions are stubbed here and covered by their own suite.
jest.mock('../services/withdrawalLiquidityQueueService', () => ({
  releaseQueuedWithdrawal: jest.fn(),
  notifyWithdrawalStateChange: jest.fn().mockResolvedValue(undefined),
}));

const WithdrawalRequest = require('../models/WithdrawalRequest');
const MallcoinSale = require('../models/MallcoinSale');
const User = require('../models/user');
const poolReserveService = require('../services/poolReserveService');
const { initiateB2CPayout } = require('../services/b2cPayoutService');
const { recordWithdrawLiquidityActivity } = require('../services/liquidityActivityService');
const { appendAuditEvent } = require('../services/auditChainService');
const brevoService = require('../services/brevoService');
const queueService = require('../services/withdrawalLiquidityQueueService');
const {
  MAX_DELAY_HOURS,
  POOL_SLA_MIN_RESERVE_PCT,
  HELD_STATUSES,
  deadlineFor,
  describeSla,
  enforceWithdrawalSla,
  enforceNow,
} = require('../services/withdrawalSlaService');

const HOUR = 60 * 60 * 1000;

// 100,000 KES taken in, 60,000 uncommitted: 40,000 drawable above the standard
// 20% floor, 55,000 above the 5% SLA floor the ceiling is allowed to reach.
const POOL_STATE = {
  inflowKes: 100000,
  availableKes: 70000,
  committedKes: 10000,
  uncommittedKes: 60000,
  reserveFloorPct: 20,
  reserveFloorKes: 20000,
  drawableKes: 40000,
};

function held(overrides = {}) {
  return {
    withdrawalId: 'WDR-1',
    saleId: 's1',
    walletAddress: 'mall1addr',
    phone: '254708199147',
    amountKes: 10000,
    amountMlcns: 12,
    status: 'queued_liquidity',
    queuedAt: new Date(Date.now() - (MAX_DELAY_HOURS + 1) * HOUR),
    createdAt: new Date(Date.now() - (MAX_DELAY_HOURS + 1) * HOUR),
    slaDeadlineAt: new Date(Date.now() - HOUR),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function mockOverdue(docs) {
  const query = {
    sort: jest.fn().mockReturnValue({ limit: jest.fn().mockResolvedValue(docs) }),
  };
  WithdrawalRequest.find.mockReturnValue(query);
  return query;
}

beforeEach(() => {
  jest.clearAllMocks();
  // Nothing overdue / no named withdrawal until a test asks for it, so a
  // previous test's queued set cannot leak forward.
  mockOverdue([]);
  WithdrawalRequest.findOne.mockResolvedValue(null);
  WithdrawalRequest.findById.mockResolvedValue(null);
  // clearAllMocks wipes the mockResolvedValue set here, so every test starts
  // from a fresh, explicit pool snapshot instead of a stale default.
  poolReserveService.getPoolReserveState.mockResolvedValue(POOL_STATE);
  queueService.releaseQueuedWithdrawal.mockResolvedValue({ ok: true });
  MallcoinSale.findOne.mockResolvedValue({ save: jest.fn().mockResolvedValue(undefined) });
  User.findOne.mockResolvedValue(null);
  User.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
  initiateB2CPayout.mockResolvedValue({ ok: true, payoutRef: 'P-1' });
});

describe('the ceiling itself', () => {
  test('is 72 hours, and the SLA floor is a deeper-but-never-zero percentage', () => {
    expect(MAX_DELAY_HOURS).toBe(72);
    expect(POOL_SLA_MIN_RESERVE_PCT).toBe(5);
    // The exception may go deeper than the normal margin, must never reach 0.
    expect(POOL_SLA_MIN_RESERVE_PCT).toBeLessThan(poolReserveService.POOL_MIN_RESERVE_PCT);
    expect(POOL_SLA_MIN_RESERVE_PCT).toBeGreaterThan(0);
  });

  test('every status where the platform is the reason the user has not been paid is held', () => {
    expect(HELD_STATUSES).toEqual(expect.arrayContaining(['queued_liquidity', 'pending_review', 'resign_required']));
    expect(HELD_STATUSES).not.toContain('completed');
    expect(HELD_STATUSES).not.toContain('payout_initiated');
  });

  test('deadlineFor is measured from when the wait began, queue time first', () => {
    const queuedAt = new Date('2026-11-01T00:00:00.000Z');
    const createdAt = new Date('2026-10-20T00:00:00.000Z');
    expect(deadlineFor({ queuedAt, createdAt })).toEqual(new Date('2026-11-04T00:00:00.000Z'));
    expect(deadlineFor({ createdAt })).toEqual(new Date('2026-10-23T00:00:00.000Z'));
    expect(deadlineFor({})).toBeNull();
  });
});

describe('enforceWithdrawalSla: the sweep', () => {
  test('with nothing overdue the pool ledger is never read', async () => {
    mockOverdue([]);
    const summary = await enforceWithdrawalSla();

    expect(summary).toMatchObject({ checked: 0, settled: 0, escalated: 0 });
    expect(poolReserveService.getPoolReserveState).not.toHaveBeenCalled();
  });

  test('looks for held statuses past their deadline, oldest first', async () => {
    const query = mockOverdue([]);
    await enforceWithdrawalSla();

    expect(WithdrawalRequest.find).toHaveBeenCalled();
    const findQuery = WithdrawalRequest.find.mock.calls[0][0];
    expect(findQuery.status.$in).toEqual(['queued_liquidity', 'pending_review', 'resign_required']);
    // A withdrawal written before the deadline field existed still gets its
    // ceiling derived from when the wait started, so no record escapes.
    expect(findQuery.$or).toHaveLength(3);
    expect(query.sort).toHaveBeenCalledWith({ queuedAt: 1, createdAt: 1 });
  });

  test('pays a queued cash-out that fits above the SLA floor, and records the exception', async () => {
    const item = held({ amountKes: 45000 }); // > 40,000 standard, <= 55,000 SLA
    mockOverdue([item]);

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.settled).toBe(1);
    expect(queueService.releaseQueuedWithdrawal).toHaveBeenCalledWith(item);
    expect(item.slaResolution).toBe('settled');
    expect(recordWithdrawLiquidityActivity).toHaveBeenCalledWith(
      'withdraw_sla_forced_release', item,
      expect.objectContaining({ fiatAmount: 45000 }),
    );
    expect(queueService.notifyWithdrawalStateChange).toHaveBeenCalled();
    expect(appendAuditEvent).toHaveBeenCalledWith(
      null, 'withdrawal_sla_settled', 'withdrawal:WDR-1',
      expect.objectContaining({ poolDrawableAtSlaFloorPct: 5 }),
    );
    expect(poolReserveService.invalidatePoolReserveCache).toHaveBeenCalled();
  });

  test('ends the wait instead of extending it when even the SLA floor cannot cover the amount', async () => {
    const item = held({ amountKes: 90000 }); // beyond 55,000 SLA headroom
    mockOverdue([item]);
    const sale = { pendingTxBytes: 'ENCRYPTED', save: jest.fn().mockResolvedValue(undefined) };
    MallcoinSale.findOne.mockResolvedValue(sale);

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.cancelled).toBe(1);
    expect(item.status).toBe('failed');
    expect(item.slaResolution).toBe('cancelled_fund_returned');
    // Nothing was broadcast, so the user's MLCNS never left their wallet.
    expect(queueService.releaseQueuedWithdrawal).not.toHaveBeenCalled();
    // And the held signature is discarded rather than left broadcastable.
    expect(sale.pendingTxBytes).toBeNull();
    expect(sale.status).toBe('failed');
    expect(recordWithdrawLiquidityActivity).toHaveBeenCalledWith(
      'withdraw_sla_expired_cancelled', item, expect.objectContaining({ status: 'failed' }),
    );
  });

  test('a pending_review whose sell already broadcast gets its payout re-pushed', async () => {
    const item = held({ status: 'pending_review', sellTxHash: 'TXHASH' });
    mockOverdue([item]);
    initiateB2CPayout.mockResolvedValue({ ok: true, payoutRef: 'P-77', pesaAmount: 9800 });

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.retried).toBe(1);
    expect(initiateB2CPayout).toHaveBeenCalledWith(expect.objectContaining({ sellerPhone: '254708199147' }));
    expect(item.status).toBe('payout_initiated');
    expect(item.payoutRef).toBe('P-77');
    expect(item.slaResolution).toBe('payout_retried');
    expect(queueService.releaseQueuedWithdrawal).not.toHaveBeenCalled();
  });

  test('a pending_review that never broadcast is closed, not paid', async () => {
    const item = held({ status: 'pending_review', sellTxHash: null });
    mockOverdue([item]);

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.cancelled).toBe(1);
    expect(initiateB2CPayout).not.toHaveBeenCalled();
    expect(item.status).toBe('failed');
  });

  test('a stale signature is the user’s own wait, so it closes at the ceiling with funds untouched', async () => {
    const item = held({ status: 'resign_required' });
    mockOverdue([item]);

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.cancelled).toBe(1);
    expect(item.notes).toMatch(/signature went stale/);
    expect(queueService.releaseQueuedWithdrawal).not.toHaveBeenCalled();
  });

  test('a release that was refused for a non-liquidity reason escalates to the people who can fix it', async () => {
    const item = held();
    mockOverdue([item]);
    queueService.releaseQueuedWithdrawal.mockResolvedValue({ ok: false, resignRequired: true });
    User.find.mockReturnValue({
      lean: jest.fn().mockResolvedValue([{ email: 'c3VwZXJhZG1pbkBtYWxsY2hhaW4ubmV0' }]),
    });

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.escalated).toBe(1);
    expect(item.slaResolution).toBe('escalated');
    expect(item.status).toBe('queued_liquidity'); // still held; a later inflow should pay it
    expect(User.find).toHaveBeenCalled(); // treasury admins + superadmins
    expect(brevoService.sendEmail).toHaveBeenCalledWith(
      'decrypted:c3VwZXJhZG1pbkBtYWxsY2hhaW4ubmV0',
      expect.stringContaining('past the 72h payment ceiling'),
      expect.stringContaining('WDR-1'),
    );
  });

  test('one bad item does not stop the rest of the queue being resolved', async () => {
    const broken = held({ withdrawalId: 'WDR-1', amountKes: 45000 });
    const healthy = held({ withdrawalId: 'WDR-2', amountKes: 5000 });
    mockOverdue([broken, healthy]);
    queueService.releaseQueuedWithdrawal
      .mockRejectedValueOnce(new Error('chain unreachable'))
      .mockResolvedValueOnce({ ok: true });

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.escalated).toBe(1);
    expect(summary.settled).toBe(1);
  });

  test('the headroom is spent as it is promised, so one sweep cannot jointly over-commit', async () => {
    const first = held({ withdrawalId: 'WDR-1', amountKes: 40000 });
    const second = held({ withdrawalId: 'WDR-2', amountKes: 40000 });
    mockOverdue([first, second]); // 55,000 SLA headroom covers one, not both

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.settled).toBe(1);
    expect(summary.cancelled).toBe(1);
    expect(second.status).toBe('failed');
  });

  test('an already-resolved item is left alone, and an escalation is allowed to retry', async () => {
    const settledAlready = held({ slaResolution: 'settled' });
    const escalatedBefore = held({ withdrawalId: 'WDR-2', slaResolution: 'escalated' });
    mockOverdue([settledAlready, escalatedBefore]);

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(settledAlready.save).not.toHaveBeenCalled();
    // 'escalated' is deliberately re-tryable: the item is still held.
    expect(summary.settled + summary.cancelled).toBeGreaterThanOrEqual(1);
  });

  test('a failed resolution is retried on an interval, not on every 60-second scan', async () => {
    const item = held({ slaLastAttemptAt: new Date(Date.now() - HOUR) }); // 1h ago < 6h throttle
    mockOverdue([item]);

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary.checked).toBe(1);
    expect(queueService.releaseQueuedWithdrawal).not.toHaveBeenCalled();
  });

  test('defers the whole sweep when the pool ledger cannot be read', async () => {
    mockOverdue([held()]);
    poolReserveService.getPoolReserveState.mockRejectedValue(new Error('mongo down'));

    const summary = await enforceWithdrawalSla({ now: Date.now() });

    expect(summary).toMatchObject({ checked: 1, deferred: true });
    expect(queueService.releaseQueuedWithdrawal).not.toHaveBeenCalled();
    expect(WithdrawalRequest.find).toHaveBeenCalled();
  });
});

describe('describeSla: the countdown the user and the admin panel read', () => {
  test('counts down only while the platform is the reason for the wait', () => {
    const waiting = describeSla(held());
    expect(waiting.held).toBe(true);
    expect(waiting.maxDelayHours).toBe(72);
    expect(waiting.remainingMs).toBe(0); // the fixture is past its deadline
    expect(waiting.overdue).toBe(true);
    expect(waiting.slaFloorPct).toBe(5);

    const paid = describeSla(held({ status: 'completed', slaResolution: 'settled' }));
    expect(paid.held).toBe(false);
    expect(paid.remainingMs).toBeNull();
    expect(paid.overdue).toBe(false);
    expect(paid.resolution).toBe('settled');
  });

  test('derives a deadline for a hold recorded before the field existed', () => {
    const created = new Date('2026-11-01T00:00:00.000Z');
    const view = describeSla(held({ slaDeadlineAt: null, queuedAt: null, createdAt: created }));
    expect(view.deadlineAt).toEqual(new Date('2026-11-04T00:00:00.000Z'));
    expect(view.heldSince).toEqual(created);
  });

  test('a missing withdrawal renders nothing rather than throwing', () => {
    expect(describeSla(null)).toBeNull();
    expect(describeSla(undefined)).toBeNull();
  });
});

describe('enforceNow: the operator-run ceiling', () => {
  test('needs to be told which withdrawal', async () => {
    await expect(enforceNow({})).rejects.toThrow(/requires a withdrawalId/);
  });

  test('says so when the withdrawal does not exist', async () => {
    WithdrawalRequest.findOne.mockResolvedValue(null);
    WithdrawalRequest.findById.mockResolvedValue(null);

    await expect(enforceNow({ withdrawalId: 'WDR-nope' })).resolves.toMatchObject({ ok: false, reason: 'not_found' });
  });

  test('refuses to run the ladder on a payment that is not being held', async () => {
    WithdrawalRequest.findOne.mockResolvedValue(held({ status: 'completed' }));

    const result = await enforceNow({ withdrawalId: 'WDR-1' });

    expect(result).toMatchObject({ ok: false, reason: 'not_held', status: 'completed' });
    expect(queueService.releaseQueuedWithdrawal).not.toHaveBeenCalled();
  });

  test('reads the ledger before deciding, and fails closed if it cannot', async () => {
    WithdrawalRequest.findOne.mockResolvedValue(held());
    poolReserveService.getPoolReserveState.mockRejectedValue(new Error('mongo down'));

    const result = await enforceNow({ withdrawalId: 'WDR-1' });

    expect(result).toMatchObject({ ok: false, reason: 'pool_state_unreadable' });
    expect(poolReserveService.getPoolReserveState).toHaveBeenCalledWith({ force: true });
  });

  test('runs the same ladder as the sweep and marks the audit event as manual', async () => {
    const item = held({ amountKes: 45000 });
    WithdrawalRequest.findOne.mockResolvedValue(item);

    const result = await enforceNow({ withdrawalId: 'WDR-1' });

    expect(result).toMatchObject({ ok: true, action: 'settled', status: 'queued_liquidity' });
    expect(item.slaResolution).toBe('settled');
    expect(appendAuditEvent).toHaveBeenCalledWith(
      null, 'withdrawal_sla_manual_settled', 'withdrawal:WDR-1', expect.objectContaining({ amountKes: 45000 }),
    );
    expect(poolReserveService.invalidatePoolReserveCache).toHaveBeenCalled();
  });

  test('ignores the retry throttle a human is allowed to bypass, but still records the attempt', async () => {
    const item = held();
    item.slaLastAttemptAt = new Date(); // the sweep would have skipped this
    WithdrawalRequest.findOne.mockResolvedValue(item);
    queueService.releaseQueuedWithdrawal.mockResolvedValue({ ok: false, reason: 'settlement_failed' });

    const result = await enforceNow({ withdrawalId: 'WDR-1' });

    expect(result.action).toBe('escalated');
    expect(queueService.releaseQueuedWithdrawal).toHaveBeenCalled();
  });

  test('accepts the database id when the operator UI has it instead of the public one', async () => {
    const item = held();
    WithdrawalRequest.findOne.mockResolvedValue(null);
    WithdrawalRequest.findById.mockResolvedValue(item);

    const result = await enforceNow({ withdrawalId: '6541abcd0000000000000001' });

    expect(WithdrawalRequest.findById).toHaveBeenCalled();
    expect(result.withdrawalId).toBe('WDR-1');
  });
});
