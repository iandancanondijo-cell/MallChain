// Refunding a failed cash-out (services/withdrawalRefundService.js).
//
// The whole risk of this feature is paying twice: once in KES, once in returned
// MLCNS — or minting MLCNS for a wallet that never lost any. So the suite pins
// the two gates (the sell must have broadcast, the payout must be dead), the
// atomic claim that survives concurrent writers, the two-phase write that
// survives a crash between broadcast and bookkeeping, and the attempt ceiling
// that hands a hopeless refund to a human instead of hammering the chain.
//
// WithdrawalRequest is replaced with a small in-memory store that implements the
// query semantics the service relies on, so `findOneAndUpdate` genuinely fails
// when refundState is no longer null — the idempotency tests exercise the real
// race rather than a stub that always says yes.

const mockRows = [];
const mockOps = [];
const mockRead = { stale: null };

jest.mock('../models/WithdrawalRequest', () => {
  function matches(row, query = {}) {
    return Object.entries(query).every(([key, want]) => {
      const have = row[key];
      if (want && typeof want === 'object' && !Array.isArray(want)) {
        if ('$in' in want) return want.$in.includes(have);
        if ('$nin' in want) return !want.$nin.includes(have);
        if ('$gt' in want) return have > want.$gt;
      }
      return have === want;
    });
  }

  function applyUpdate(row, update = {}) {
    if (update.$set) Object.assign(row, update.$set);
    if (update.$inc) {
      for (const [key, delta] of Object.entries(update.$inc)) row[key] = (Number(row[key]) || 0) + delta;
    }
  }

  // A row handed back as a document: field writes land on the stored row and
  // save() is the model's post-save hook entry point, so the tests can assert on
  // what markCredited actually wrote.
  function live(row) {
    return new Proxy(row, {
      get: (target, prop) => {
        if (prop === 'save') {
          return async () => {
            mockOps.push({ op: 'save', status: target.status, refundState: target.refundState });
            return target;
          };
        }
        return target[prop];
      },
      set: (target, prop, value) => { target[prop] = value; return true; },
    });
  }

  function single(row) {
    return {
      lean: async () => (row ? { ...row } : null),
      then: (resolve, reject) => Promise.resolve(row ? live(row) : null).then(resolve, reject),
    };
  }

  function many(rows) {
    let list = rows;
    const handle = {
      sort: (spec) => {
        const key = Object.keys(spec)[0];
        const dir = Number(spec[key]) || 1;
        list = [...list].sort((a, b) => (a[key] > b[key] ? dir : -dir));
        return handle;
      },
      limit: (n) => { list = list.slice(0, n); return handle; },
      select: () => handle,
      lean: async () => list.map((r) => ({ ...r })),
      then: (resolve, reject) => Promise.resolve(list.map(live)).then(resolve, reject),
    };
    return handle;
  }

  return {
    find: (filter) => many(mockRows.filter((r) => matches(r, filter))),
    findOne: (filter) => single(mockRows.find((r) => matches(r, filter)) || null),
    findById: (id) => {
      const found = mockRows.find((r) => r._id === id);
      if (!found) return single(null);
      // Lets a test hold the re-read back from the store, i.e. read a row the way
      // a racing writer saw it a moment ago.
      return mockRead.stale ? single(Object.assign({}, found, mockRead.stale)) : single(found);
    },
    findOneAndUpdate: (filter, update) => {
      const found = mockRows.find((r) => matches(r, filter));
      mockOps.push({ op: 'findOneAndUpdate', claimed: Boolean(found), filter });
      if (!found) return single(null);
      applyUpdate(found, update);
      return single(found);
    },
    updateOne: (filter, update) => {
      const targets = mockRows.filter((r) => matches(r, filter));
      targets.forEach((row) => {
        applyUpdate(row, update);
        mockOps.push({
          op: 'updateOne',
          set: update.$set,
          statusAtWrite: row.status,
          refundAttemptsAfter: row.refundAttempts,
        });
      });
      return { lean: async () => ({ modifiedCount: targets.length }) };
    },
  };
});

jest.mock('../models/MallcoinSale', () => ({ findOne: jest.fn() }));
jest.mock('../models/B2CPayout', () => ({ findOne: jest.fn() }));
jest.mock('../models/TreasuryLedger', () => ({ create: jest.fn().mockResolvedValue([]) }));
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../config', () => ({ config: { chain: { prefix: 'mall' } } }));
jest.mock('../utils/signingKeys', () => ({ resolveSigningMnemonic: jest.fn() }));
jest.mock('../services/mallcoinTxBuilder', () => ({ transferFromMnemonic: jest.fn() }));
jest.mock('../services/mallcoinService', () => ({ getWalletBalance: jest.fn() }));
jest.mock('../services/auditChainService', () => ({ appendAuditEvent: jest.fn().mockResolvedValue({}) }));
jest.mock('../services/withdrawalLiquidityQueueService', () => ({ notifyWithdrawalStateChange: jest.fn().mockResolvedValue(undefined) }));
jest.mock('@cosmjs/proto-signing', () => ({
  DirectSecp256k1HdWallet: {
    fromMnemonic: jest.fn(async () => ({ getAccounts: async () => [{ address: 'mall1treasuryholder' }] })),
  },
}));

const B2CPayout = require('../models/B2CPayout');
const MallcoinSale = require('../models/MallcoinSale');
const TreasuryLedger = require('../models/TreasuryLedger');
const { resolveSigningMnemonic } = require('../utils/signingKeys');
const { transferFromMnemonic } = require('../services/mallcoinTxBuilder');
const { getWalletBalance } = require('../services/mallcoinService');
const { appendAuditEvent } = require('../services/auditChainService');
const queueService = require('../services/withdrawalLiquidityQueueService');
const refund = require('../services/withdrawalRefundService');
const { ESCALATED_GRACE_MS, MAX_ATTEMPTS } = refund._internals;

const HOUR = 60 * 60 * 1000;
const HOLDER = 'mall1theholderwallet';

function row(overrides = {}) {
  return {
    _id: overrides.withdrawalId || 'w-1',
    withdrawalId: overrides.withdrawalId || 'w-1',
    walletAddress: HOLDER,
    amountMlcns: 500,
    currency: 'KES',
    amountKes: 4000,
    status: 'failed',
    sellTxHash: 'SEELLIVEHASH',
    saleId: 'sale-1',
    payoutRef: null,
    refundState: null,
    refundAttempts: 0,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    ...overrides,
  };
}

function addRow(overrides = {}) {
  const created = row(overrides);
  mockRows.push(created);
  return created;
}

function stubTreasury({ mnemonic = 'abandon '.repeat(11) + 'lucky', source = 'vault', reason = null } = {}) {
  resolveSigningMnemonic.mockResolvedValue({ mnemonic, source, reason });
}

function stubTransfer(transfer = { txHash: 'REFUNDTX1', height: 4210, from: 'mall1treasuryholder', to: HOLDER, amountMlcns: 500 }) {
  transferFromMnemonic.mockResolvedValue(transfer);
}

function stubLivePayout(payout) {
  B2CPayout.findOne.mockImplementation(() => ({ lean: async () => payout }));
}

function opsOf(op) {
  return mockOps.filter((o) => o.op === op);
}

beforeEach(() => {
  mockRows.length = 0;
  mockOps.length = 0;
  mockRead.stale = null;
  jest.clearAllMocks();
  TreasuryLedger.create.mockResolvedValue([]);
  appendAuditEvent.mockResolvedValue({});
  queueService.notifyWithdrawalStateChange.mockResolvedValue(undefined);
  getWalletBalance.mockResolvedValue({ availableDisplay: 100000, balanceDisplay: 100000 });
  MallcoinSale.findOne.mockImplementation(() => ({ lean: async () => ({ saleId: 'sale-1', burnAmount: 50 }) }));
  stubTreasury();
  stubLivePayout(null);
});

describe('refundOwedMlcns — the mint gate', () => {
  test('nothing is owed when the sell never broadcast', () => {
    const result = refund.refundOwedMlcns(row({ sellTxHash: null }));
    expect(result.owed).toBe(0);
    expect(result.reason).toMatch(/never broadcast/);
  });

  test('the full cash-out amount is owed once the sell is on chain', () => {
    expect(refund.refundOwedMlcns(row())).toEqual({ owed: 500, reason: null });
  });

  test('a row with no MLCNS on it is not a refund', () => {
    expect(refund.refundOwedMlcns(row({ amountMlcns: 0 })).owed).toBe(0);
  });
});

describe('refundBasis — the pay-twice gate', () => {
  test('status failed is a terminal failure', async () => {
    expect(await refund.refundBasis(row({ status: 'failed' }))).toEqual({ kind: 'terminal_failure' });
  });

  test('a plain hold is not refundable — the payout may still be made', async () => {
    expect(await refund.refundBasis(row({ status: 'pending_review', slaResolution: null }))).toBeNull();
    expect(await refund.refundBasis(row({ status: 'queued_liquidity' }))).toBeNull();
    expect(await refund.refundBasis(row({ status: 'completed' }))).toBeNull();
  });

  test('an escalated hold waits out the grace period before the platform stops waiting on a human', async () => {
    const fresh = row({ status: 'pending_review', slaResolution: 'escalated', slaBreachedAt: new Date(Date.now() - HOUR) });
    expect(await refund.refundBasis(fresh)).toBeNull();

    const stale = row({
      status: 'pending_review',
      slaResolution: 'escalated',
      slaBreachedAt: new Date(Date.now() - ESCALATED_GRACE_MS - HOUR),
    });
    expect(await refund.refundBasis(stale)).toEqual({ kind: 'escalated_unpaid' });
  });

  test('an escalated hold with a payout the provider accepted is never refunded', async () => {
    stubLivePayout({ saleId: 'sale-1', payoutStatus: 'initiated' });
    const stale = row({
      status: 'pending_review',
      slaResolution: 'escalated',
      slaBreachedAt: new Date(Date.now() - ESCALATED_GRACE_MS - HOUR),
    });
    expect(await refund.refundBasis(stale)).toBeNull();
  });

  test('the grace clock falls back to the deadline when no breach was recorded', async () => {
    const stale = row({
      status: 'pending_review',
      slaResolution: 'escalated',
      slaBreachedAt: null,
      slaDeadlineAt: new Date(Date.now() - ESCALATED_GRACE_MS - HOUR),
    });
    expect(await refund.refundBasis(stale)).toEqual({ kind: 'escalated_unpaid' });
  });
});

describe('autoRefundEnabled', () => {
  const original = process.env.WITHDRAWAL_AUTO_REFUND_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.WITHDRAWAL_AUTO_REFUND_ENABLED;
    else process.env.WITHDRAWAL_AUTO_REFUND_ENABLED = original;
  });

  test.each([[undefined, true], ['1', true], ['false', false], ['0', false], ['FALSE', false]])(
    'WITHDRAWAL_AUTO_REFUND_ENABLED=%s → %s',
    (value, expected) => {
      if (value === undefined) delete process.env.WITHDRAWAL_AUTO_REFUND_ENABLED;
      else process.env.WITHDRAWAL_AUTO_REFUND_ENABLED = value;
      expect(refund.autoRefundEnabled()).toBe(expected);
    }
  );
});

describe('refundFailedWithdrawal — the happy path', () => {
  test('returns the sold MLCNS to the holder and closes the row as refunded', async () => {
    const created = addRow();
    stubTransfer();

    const outcome = await refund.refundFailedWithdrawal(created, { trigger: 'payout_callback' });

    expect(outcome).toEqual({ action: 'refunded', txHash: 'REFUNDTX1', amountMlcns: 500, withdrawalId: 'w-1' });
    expect(transferFromMnemonic).toHaveBeenCalledWith(expect.objectContaining({
      mnemonic: expect.any(String),
      toAddress: HOLDER,
      amountMlcns: 500,
      memo: expect.stringContaining('w-1'),
    }));
    expect(resolveSigningMnemonic).toHaveBeenCalledWith('treasury');
    expect(created.status).toBe('refunded');
    expect(created.refundState).toBe('credited');
    expect(created.refundTxHash).toBe('REFUNDTX1');
    expect(created.refundAmountMlcns).toBe(500);
    expect(created.refundedAt).toBeInstanceOf(Date);
    expect(created.notes).toMatch(/500 MLCNS returned/);
  });

  test('does not sign when WITHDRAWAL_AUTO_REFUND_ENABLED=false', async () => {
    process.env.WITHDRAWAL_AUTO_REFUND_ENABLED = 'false';
    try {
      const created = addRow();
      const outcome = await refund.refundFailedWithdrawal(created);
      expect(outcome.action).toBe('disabled');
      expect(transferFromMnemonic).not.toHaveBeenCalled();
      expect(created.refundState).toBeNull();
    } finally {
      delete process.env.WITHDRAWAL_AUTO_REFUND_ENABLED;
    }
  });

  test('records the burn share in the treasury ledger instead of absorbing it', async () => {
    const created = addRow();
    stubTransfer();

    await refund.refundFailedWithdrawal(created);

    expect(TreasuryLedger.create).toHaveBeenCalledTimes(1);
    const entries = TreasuryLedger.create.mock.calls[0][0];
    expect(entries.map((e) => e.direction)).toEqual(['outflow', 'inflow']);
    expect(entries.every((e) => e.txHash === 'REFUNDTX1')).toBe(true);
    expect(entries.find((e) => e.activity === 'reconciliation').description).toMatch(/burned at settlement/);
    expect(appendAuditEvent).toHaveBeenCalledWith(
      { id: 'system', role: 'system' },
      'withdrawal_refunded_onchain',
      'withdrawal:w-1',
      expect.objectContaining({ amountMlcns: 500, basis: 'terminal_failure', trigger: 'payout_callback' })
    );
    expect(queueService.notifyWithdrawalStateChange).toHaveBeenCalledWith(
      expect.objectContaining({ withdrawalId: 'w-1' }),
      expect.objectContaining({ title: expect.stringContaining('refunded') })
    );
  });

  test('an escalated hold is refundable once the grace period passes and no payout is live', async () => {
    const created = addRow({
      withdrawalId: 'w-escalated',
      status: 'pending_review',
      slaResolution: 'escalated',
      slaBreachedAt: new Date(Date.now() - ESCALATED_GRACE_MS - HOUR),
    });
    stubTransfer();

    const outcome = await refund.refundFailedWithdrawal(created, { trigger: 'scheduled_sweep' });

    expect(outcome.action).toBe('refunded');
    expect(created.notes).toMatch(/held past its payment ceiling with no payout started/);
  });
});

describe('refundFailedWithdrawal — the refusals', () => {
  test('a row whose sell never broadcast is reported, not minted', async () => {
    const created = addRow({ sellTxHash: null });

    const outcome = await refund.refundFailedWithdrawal(created);

    expect(outcome.action).toBe('not_owed');
    expect(transferFromMnemonic).not.toHaveBeenCalled();
    expect(created.status).toBe('failed');
    expect(created.refundState).toBeNull();
  });

  test('a hold whose payout the provider accepted is left alone', async () => {
    const created = addRow({
      status: 'pending_review',
      slaResolution: 'escalated',
      slaBreachedAt: new Date(Date.now() - ESCALATED_GRACE_MS - HOUR),
    });
    stubLivePayout({ saleId: 'sale-1', payoutStatus: 'succeeded' });

    const outcome = await refund.refundFailedWithdrawal(created);

    expect(outcome).toEqual({ action: 'skipped', reason: 'the fiat payout is not terminally failed yet' });
    expect(transferFromMnemonic).not.toHaveBeenCalled();
    expect(created.refundState).toBeNull();
  });

  test('a second writer cannot claim the same refund', async () => {
    const created = addRow();
    stubTransfer();

    const first = await refund.refundFailedWithdrawal(created);
    const second = await refund.refundFailedWithdrawal(created);

    expect(first.action).toBe('refunded');
    expect(second.action).toBe('skipped');
    expect(second.reason).toMatch(/refund already credited/);
    expect(transferFromMnemonic).toHaveBeenCalledTimes(1);
  });

  test('the claim is atomic: a row taken between the re-read and the write is skipped', async () => {
    // The race the service exists to lose safely: the re-read shows an unclaimed
    // row, but by the time the conditional write runs another process — a retried
    // Safaricom callback, the status mirror, the sweep — has claimed it.
    addRow({ refundState: 'pending' });
    mockRead.stale = { refundState: null };
    stubTransfer();

    const outcome = await refund.refundFailedWithdrawal({ _id: 'w-1', withdrawalId: 'w-1' });

    expect(outcome).toEqual({ action: 'skipped', reason: 'another writer claimed this refund' });
    expect(opsOf('findOneAndUpdate')).toEqual([{
      op: 'findOneAndUpdate',
      claimed: false,
      filter: { _id: 'w-1', status: 'failed', refundState: null },
    }]);
    expect(transferFromMnemonic).not.toHaveBeenCalled();
  });

  test('a row already refunded by an earlier pass is not signed again', async () => {
    const created = addRow({ refundState: 'credited', status: 'refunded' });

    const outcome = await refund.refundFailedWithdrawal(created);

    expect(outcome).toEqual({ action: 'skipped', reason: 'refund already credited' });
    expect(transferFromMnemonic).not.toHaveBeenCalled();
  });
});

describe('refundFailedWithdrawal — failure handling', () => {
  test('a sealed vault keeps the claim pending and schedules a retry', async () => {
    const created = addRow();
    resolveSigningMnemonic.mockResolvedValue({ mnemonic: null, source: 'none', reason: 'vault is sealed' });

    const outcome = await refund.refundFailedWithdrawal(created);

    expect(outcome.action).toBe('retry_scheduled');
    expect(outcome.reason).toMatch(/vault is sealed/);
    expect(created.refundState).toBe('pending');
    expect(created.refundAttempts).toBe(1);
    expect(created.refundLastError).toMatch(/no treasury key/);
    expect(created.status).toBe('failed');
    expect(transferFromMnemonic).not.toHaveBeenCalled();
  });

  test('an empty treasury does not broadcast a refund that cannot succeed', async () => {
    const created = addRow({ amountMlcns: 500 });
    getWalletBalance.mockResolvedValue({ availableDisplay: 12 });

    const outcome = await refund.refundFailedWithdrawal(created);

    expect(outcome.action).toBe('retry_scheduled');
    expect(outcome.reason).toMatch(/treasury holds 12 MLCNS, refund needs 500/);
    expect(transferFromMnemonic).not.toHaveBeenCalled();
    expect(created.refundAttempts).toBe(1);
  });

  test('a chain read that fails does not refuse the holder their money', async () => {
    const created = addRow();
    getWalletBalance.mockRejectedValue(new Error('node unreachable'));
    stubTransfer();

    const outcome = await refund.refundFailedWithdrawal(created);

    expect(outcome.action).toBe('refunded');
    expect(transferFromMnemonic).toHaveBeenCalledTimes(1);
  });

  test('a rejected broadcast costs nothing but the attempt: still pending, still owed', async () => {
    const created = addRow();
    transferFromMnemonic.mockRejectedValue(new Error('insufficient fees'));

    const outcome = await refund.refundFailedWithdrawal(created);

    expect(outcome.action).toBe('retry_scheduled');
    expect(outcome.reason).toMatch(/insufficient fees/);
    expect(created.refundState).toBe('pending');
    expect(created.refundAttempts).toBe(1);
    expect(created.status).toBe('failed');
    expect(created.refundTxHash).toBeUndefined();
  });

  test('signing stops after the attempt ceiling and hands the row to a human', async () => {
    const created = addRow({ refundAttempts: MAX_ATTEMPTS });
    stubTransfer();

    const outcome = await refund.refundFailedWithdrawal(created);

    expect(outcome.action).toBe('abandoned');
    expect(created.refundState).toBe('abandoned');
    expect(created.refundAttempts).toBe(MAX_ATTEMPTS + 1);
    expect(transferFromMnemonic).not.toHaveBeenCalled();
    expect(created.status).toBe('failed');
  });

  test('the broadcast is written down before the row is closed, so a crash cannot double-pay', async () => {
    const created = addRow();
    stubTransfer();

    await refund.refundFailedWithdrawal(created);

    const broadcast = opsOf('updateOne').find((o) => o.set?.refundState === 'broadcast');
    const close = opsOf('save')[0];
    expect(broadcast).toBeDefined();
    expect(broadcast.set.refundTxHash).toBe('REFUNDTX1');
    expect(broadcast.statusAtWrite).toBe('failed');
    expect(mockOps.indexOf(broadcast)).toBeLessThan(mockOps.indexOf(close));
    expect(close.status).toBe('refunded');
  });
});

describe('completeBroadcastRefunds — the crash recovery pass', () => {
  test('finishes a refund whose tx is already on chain without signing anything', async () => {
    const created = addRow({
      refundState: 'broadcast',
      refundTxHash: 'ORPHANTX9',
      refundAmountMlcns: 500,
      refundInitiatedAt: new Date('2026-12-05T00:00:00Z'),
    });

    const completed = await refund.completeBroadcastRefunds({ limit: 10 });

    expect(completed).toEqual(['w-1']);
    expect(transferFromMnemonic).not.toHaveBeenCalled();
    expect(created.status).toBe('refunded');
    expect(created.refundState).toBe('credited');
    expect(created.refundTxHash).toBe('ORPHANTX9');
    expect(created.notes).toMatch(/broadcast before the record was closed/);
    expect(appendAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      'withdrawal_refund_record_completed',
      'withdrawal:w-1',
      expect.objectContaining({ refundTxHash: 'ORPHANTX9' })
    );
    expect(queueService.notifyWithdrawalStateChange).toHaveBeenCalledTimes(1);
  });

  test('a broadcast row with no amount recorded falls back to the cash-out amount', async () => {
    const created = addRow({ refundState: 'broadcast', refundTxHash: 'ORPHANTX9', refundAmountMlcns: null });

    await refund.completeBroadcastRefunds({ limit: 10 });

    expect(created.refundAmountMlcns).toBe(500);
  });

  test('leaves pending rows for the signing path', async () => {
    addRow({ withdrawalId: 'w-pending', refundState: 'pending' });

    expect(await refund.completeBroadcastRefunds({ limit: 10 })).toEqual([]);
  });
});

describe('getRefundBacklog', () => {
  test('lists only sold, unpaid, never-refunded rows and names the blocked ones', async () => {
    addRow({ withdrawalId: 'w-failed' });
    addRow({ withdrawalId: 'w-nosell', sellTxHash: null });
    addRow({ withdrawalId: 'w-held', status: 'pending_review' });
    addRow({ withdrawalId: 'w-done', refundState: 'credited' });
    addRow({ withdrawalId: 'w-blocked', refundState: 'abandoned', refundAttempts: 5, refundLastError: 'vault sealed' });

    const backlog = await refund.getRefundBacklog({ limit: 20 });

    expect(backlog.items.map((i) => i.withdrawalId)).toEqual(['w-failed']);
    expect(backlog.owed).toBe(1);
    expect(backlog.mlcnsOwed).toBe(500);
    expect(backlog.items[0].basis).toBe('terminal_failure');
    expect(backlog.blocked).toEqual([{
      withdrawalId: 'w-blocked',
      amountMlcns: 500,
      attempts: 5,
      lastError: 'vault sealed',
    }]);
  });
});

describe('sweepFailedWithdrawalRefunds', () => {
  test('completes stranded rows, refunds what is owed, and returns the blocked rows themselves', async () => {
    addRow({ withdrawalId: 'w-orphan', refundState: 'broadcast', refundTxHash: 'ORPHANTX9', refundAmountMlcns: 500 });
    addRow({ withdrawalId: 'w-failed' });
    addRow({ withdrawalId: 'w-blocked', refundState: 'abandoned', refundAttempts: 5, refundLastError: 'no treasury key' });
    stubTransfer({ txHash: 'SWEEPTX1', height: 1, from: 'mall1treasuryholder', to: HOLDER, amountMlcns: 500 });

    const result = await refund.sweepFailedWithdrawalRefunds({ limit: 20 });

    expect(result.recordsCompleted).toBe(1);
    expect(result.refunded).toBe(1);
    expect(result.mlcnsReturned).toBe(500);
    expect(Array.isArray(result.blocked)).toBe(true);
    expect(result.blocked.map((b) => b.withdrawalId)).toEqual(['w-blocked']);
  });

  test('stops signing at the first failure instead of re-running a doomed broadcast', async () => {
    addRow({ withdrawalId: 'w-old', createdAt: new Date('2026-12-01T00:00:00Z') });
    addRow({ withdrawalId: 'w-new', createdAt: new Date('2026-12-02T00:00:00Z') });
    transferFromMnemonic.mockRejectedValue(new Error('chain down'));

    const result = await refund.sweepFailedWithdrawalRefunds({ limit: 20 });

    expect(transferFromMnemonic).toHaveBeenCalledTimes(1);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toEqual(expect.objectContaining({ withdrawalId: 'w-old', action: 'retry_scheduled' }));
    expect(result.refunded).toBe(0);
  });

  test('two sweeps in one process do not run at the same time', async () => {
    addRow();
    stubTransfer();
    refund._resetRefundSweepGuard();

    const first = refund.sweepFailedWithdrawalRefunds({ limit: 20 });
    const second = await refund.sweepFailedWithdrawalRefunds({ limit: 20 });

    expect(second).toEqual({ skipped: true, reason: 'a refund sweep is already running in this process' });
    await first;
    refund._resetRefundSweepGuard();
  });

  test('reports a skip rather than doing nothing silently when disabled', async () => {
    process.env.WITHDRAWAL_AUTO_REFUND_ENABLED = 'false';
    try {
      expect(await refund.sweepFailedWithdrawalRefunds()).toEqual({
        skipped: true,
        reason: 'WITHDRAWAL_AUTO_REFUND_ENABLED=false',
      });
    } finally {
      delete process.env.WITHDRAWAL_AUTO_REFUND_ENABLED;
    }
  });
});

