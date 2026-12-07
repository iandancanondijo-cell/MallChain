// The hourly refund sweep job (jobs/withdrawalRefundSweeper.js).
//
// Two things matter here beyond running the service: a refund the platform could
// NOT sign must reach a human (an unsold-back MLCNS reads as "the user was told",
// not "the user is still owed"), and it must reach them once rather than every
// hour. The job is also the thing that must not start when the feature is off.

const mockAdmins = { rows: [], throwOnRead: null, filter: null };

jest.mock('../services/withdrawalRefundService', () => ({
  sweepFailedWithdrawalRefunds: jest.fn(),
  autoRefundEnabled: jest.fn(() => true),
}));
jest.mock('../models/user', () => ({
  find: jest.fn((filter) => {
    mockAdmins.filter = filter;
    return {
      lean: async () => {
        if (mockAdmins.throwOnRead) throw new Error(mockAdmins.throwOnRead);
        return mockAdmins.rows;
      },
    };
  }),
}));
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../utils/fieldEncryption', () => ({
  decryptField: jest.fn((value) => (value ? `decrypted:${value}` : value)),
}));
jest.mock('../services/brevoService', () => ({ sendEmail: jest.fn().mockResolvedValue({ success: true }) }));
jest.mock('node-cron', () => ({ schedule: jest.fn(() => ({ stop: jest.fn() })) }));

const brevoService = require('../services/brevoService');
const cron = require('node-cron');
const refundService = require('../services/withdrawalRefundService');
const sweeper = require('../jobs/withdrawalRefundSweeper');
const logger = require('../utils/logger');

const BLOCKED = [
  { withdrawalId: 'w-1', amountMlcns: 500, attempts: 5, lastError: 'vault is sealed' },
  { withdrawalId: 'w-2', amountMlcns: 120, attempts: 5, lastError: 'treasury holds 3 MLCNS, refund needs 120' },
];

beforeEach(() => {
  jest.clearAllMocks();
  refundService.autoRefundEnabled.mockReturnValue(true);
  brevoService.sendEmail.mockResolvedValue({ success: true });
  sweeper._internals.resetEscalationCooldown();
  mockAdmins.throwOnRead = null;
  mockAdmins.rows = [
    { email: 'treasury@ciphertext', role: 'admin', adminCategory: 'treasury' },
    { email: 'root@ciphertext', role: 'superadmin' },
  ];
});

describe('runWithdrawalRefundSweep', () => {
  test('escalates the refunds it could not sign, with each row named and totalled', async () => {
    refundService.sweepFailedWithdrawalRefunds.mockResolvedValue({
      refunded: 0,
      mlcnsReturned: 0,
      recordsCompleted: 0,
      results: [],
      blocked: BLOCKED,
    });

    const result = await sweeper.runWithdrawalRefundSweep();

    expect(result.blocked).toHaveLength(2);
    expect(brevoService.sendEmail).toHaveBeenCalledTimes(2);
    const [to, subject, html] = brevoService.sendEmail.mock.calls[0];
    expect(to).toBe('decrypted:treasury@ciphertext');
    expect(subject).toMatch(/2 cash-out refund\(s\) the platform could not pay/);
    expect(html).toContain('w-1');
    expect(html).toContain('vault is sealed');
    expect(html).toContain('Total still owed: <b>620 MLCNS</b>');
    // The recipient query is the whole difference between mailing two treasury
    // admins and mailing every account on the platform.
    expect(mockAdmins.filter).toEqual({
      role: { $in: ['admin', 'superadmin'] },
      banned: false,
      erasedAt: null,
      $or: [{ adminCategory: 'treasury' }, { role: 'superadmin' }],
    });
  });

  test('says nothing when there is nothing blocked', async () => {
    refundService.sweepFailedWithdrawalRefunds.mockResolvedValue({
      refunded: 1,
      mlcnsReturned: 500,
      recordsCompleted: 0,
      results: [],
      blocked: [],
    });

    await sweeper.runWithdrawalRefundSweep();

    expect(brevoService.sendEmail).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith('withdrawalRefundSweeper', 'refund sweep completed', {
      refunded: 1, mlcnsReturned: 500, recordsCompleted: 0,
    });
  });

  test('does not re-email the same blocked refunds every hour', async () => {
    refundService.sweepFailedWithdrawalRefunds.mockResolvedValue({ blocked: BLOCKED, results: [] });

    await sweeper.runWithdrawalRefundSweep();
    const second = await sweeper.runWithdrawalRefundSweep();

    expect(brevoService.sendEmail).toHaveBeenCalledTimes(2); // one sweep's worth, two recipients
    expect(second.blocked).toHaveLength(2);
  });

  test('an unreachable admin mailbox never breaks the sweep', async () => {
    refundService.sweepFailedWithdrawalRefunds.mockResolvedValue({ blocked: BLOCKED, results: [] });
    mockAdmins.throwOnRead = 'mongo down';

    const result = await sweeper.runWithdrawalRefundSweep();

    expect(result.blocked).toHaveLength(2);
    expect(logger.warn).toHaveBeenCalledWith('withdrawalRefundSweeper', 'admin escalation failed (non-blocking)', {
      error: 'mongo down',
    });
  });

  test('undecryptable admin emails are dropped rather than mailed as ciphertext', async () => {
    refundService.sweepFailedWithdrawalRefunds.mockResolvedValue({ blocked: BLOCKED, results: [] });
    mockAdmins.rows = [{ email: null, role: 'superadmin' }];
    brevoService.sendEmail.mockResolvedValue({ success: true });

    await sweeper.runWithdrawalRefundSweep();

    expect(brevoService.sendEmail).not.toHaveBeenCalled();
  });

  test('passes the skip reason through instead of logging a silent success', async () => {
    refundService.sweepFailedWithdrawalRefunds.mockResolvedValue({ skipped: true, reason: 'a refund sweep is already running in this process' });

    const result = await sweeper.runWithdrawalRefundSweep();

    expect(result.skipped).toBe(true);
    expect(logger.info).toHaveBeenCalledWith('withdrawalRefundSweeper', 'sweep skipped', {
      reason: 'a refund sweep is already running in this process',
    });
    expect(brevoService.sendEmail).not.toHaveBeenCalled();
  });
});

describe('start', () => {
  test('schedules the hourly sweep at a minute that misses the other crons', () => {
    cron.schedule.mockClear();
    sweeper.start();
    expect(cron.schedule).toHaveBeenCalledWith('23 * * * *', expect.any(Function));
  });

  test('refuses to schedule anything while the feature is off', () => {
    cron.schedule.mockClear();
    refundService.autoRefundEnabled.mockReturnValue(false);
    sweeper.start();
    expect(cron.schedule).not.toHaveBeenCalled();
  });

  test('respects DISABLE_CRON', () => {
    cron.schedule.mockClear();
    process.env.DISABLE_CRON = '1';
    try {
      sweeper.start();
      expect(cron.schedule).not.toHaveBeenCalled();
    } finally {
      delete process.env.DISABLE_CRON;
    }
  });
});
