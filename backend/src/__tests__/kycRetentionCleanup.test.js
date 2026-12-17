jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../utils/logger', () => ({ info: jest.fn(), error: jest.fn() }));

const mockKyc = {
  countDocuments: jest.fn(),
  deleteMany: jest.fn(),
};
jest.mock('mongoose', () => ({ model: jest.fn(() => mockKyc) }));

const cron = require('node-cron');
const { runRetentionSweep, start, _internals } = require('../jobs/kycRetentionCleanup');

const EXPECTED_QUERY = (now) => ({
  retentionExpiresAt: { $lt: now },
  erasedAt: { $exists: true, $ne: null },
});

describe('kycRetentionCleanup job', () => {
  const now = new Date('2026-12-15T00:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('deletes only KYC records whose retention lapsed and that were already erased', async () => {
    mockKyc.countDocuments.mockResolvedValue(3);
    mockKyc.deleteMany.mockResolvedValue({ deletedCount: 3 });

    const result = await runRetentionSweep(now);

    expect(mockKyc.countDocuments).toHaveBeenCalledWith(EXPECTED_QUERY(now));
    expect(mockKyc.deleteMany).toHaveBeenCalledWith(EXPECTED_QUERY(now));
    expect(result).toEqual({ matched: 3, deleted: 3, dryRun: false });
  });

  test('skips the delete when nothing matches', async () => {
    mockKyc.countDocuments.mockResolvedValue(0);

    const result = await runRetentionSweep(now);

    expect(mockKyc.deleteMany).not.toHaveBeenCalled();
    expect(result).toEqual({ matched: 0, deleted: 0, dryRun: false });
  });

  test('DRY_RUN counts without deleting', async () => {
    process.env.KYC_RETENTION_DRY_RUN = '1';
    let dryJob;
    jest.isolateModules(() => {
      dryJob = require('../jobs/kycRetentionCleanup');
    });
    delete process.env.KYC_RETENTION_DRY_RUN;

    mockKyc.countDocuments.mockResolvedValue(2);
    const result = await dryJob.runRetentionSweep(now);

    expect(mockKyc.deleteMany).not.toHaveBeenCalled();
    expect(result).toEqual({ matched: 2, deleted: 0, dryRun: true });
  });

  test('schedules the nightly sweep and exposes the schedule', () => {
    expect(_internals.SCHEDULE).toBe('30 2 * * *');

    start();

    expect(cron.schedule).toHaveBeenCalledWith('30 2 * * *', expect.any(Function));
  });
});
