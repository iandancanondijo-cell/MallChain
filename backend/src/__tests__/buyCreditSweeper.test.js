jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../models/MallcoinPurchase', () => ({
  find: jest.fn(),
}));
jest.mock('../routes/buy', () => ({
  handleReservedCredit: jest.fn(),
}));
jest.mock('../services/faucetService', () => ({
  creditMlcns: jest.fn(),
}));

const MallcoinPurchase = require('../models/MallcoinPurchase');
const { handleReservedCredit } = require('../routes/buy');
const { runBuyCreditSweep } = require('../jobs/buyCreditSweeper');

function queryReturning(rows) {
  return {
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(rows),
  };
}

describe('buyCreditSweeper', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('credits every confirmed purchase it finds through handleReservedCredit', async () => {
    MallcoinPurchase.find.mockReturnValue(queryReturning([{ quoteId: 'q1' }, { quoteId: 'q2' }]));
    handleReservedCredit.mockResolvedValue({ ok: true, success: true });

    const res = await runBuyCreditSweep();

    expect(res).toMatchObject({ found: 2, credited: 2, failed: 0 });
    expect(handleReservedCredit).toHaveBeenCalledTimes(2);
    expect(handleReservedCredit.mock.calls[0][0]).toMatchObject({ quoteId: 'q1' });
    expect(MallcoinPurchase.find).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'confirmed' })
    );
  });

  test('keeps going after one purchase fails and reports the error', async () => {
    MallcoinPurchase.find.mockReturnValue(queryReturning([{ quoteId: 'q1' }, { quoteId: 'q2' }]));
    handleReservedCredit
      .mockRejectedValueOnce(new Error('faucet wallet holds no MLCNS'))
      .mockResolvedValueOnce({ ok: true });

    const res = await runBuyCreditSweep();

    expect(res).toMatchObject({ found: 2, credited: 1, failed: 1 });
    expect(res.errors[0]).toMatchObject({ quoteId: 'q1' });
  });

  test('treats a 409 claim race as already handled, not a failure', async () => {
    MallcoinPurchase.find.mockReturnValue(queryReturning([{ quoteId: 'q1' }]));
    const conflict = new Error('Purchase is already being processed');
    conflict.status = 409;
    handleReservedCredit.mockRejectedValue(conflict);

    const res = await runBuyCreditSweep();

    expect(res).toMatchObject({ found: 1, credited: 0, failed: 0 });
  });
});
