// The referral payout rule (owner, 2026-12-02): a referrer is paid only after
// the account they referred passes KYC (kycLevel >= 2), and exactly once. The
// gate lives in the atomic claim query, so these tests pin that query shape and
// the exactly-once behaviour rather than any particular caller.
jest.mock('../models/user', () => ({
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

const User = require('../models/user');
const { creditReferrerForVerifiedKyc, REFERRAL_SIGNUP_BONUS } = require('../services/referralRewards');

describe('creditReferrerForVerifiedKyc', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('pays the referrer once for a referred, KYC-verified, not-yet-rewarded account', async () => {
    User.findOneAndUpdate.mockResolvedValue({ _id: 'referee-1', referredBy: 'referrer-1' });
    User.findByIdAndUpdate.mockResolvedValue({});

    const credited = await creditReferrerForVerifiedKyc('referee-1');

    // The gate is the query: a referred account, KYC level >= 2, not yet paid.
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: 'referee-1',
        referredBy: { $ne: null },
        referralRewarded: { $ne: true },
        kycLevel: { $gte: 2 },
      },
      { $set: { referralRewarded: true } },
      { returnDocument: 'after' }
    );
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith('referrer-1', {
      $inc: { referralCount: 1, referralEarnings: REFERRAL_SIGNUP_BONUS },
    });
    expect(credited).toBe('referrer-1');
  });

  test('pays nobody when the account is unreferred, unverified, or already rewarded', async () => {
    // The database returns null for all three cases because the claim query
    // excludes them; the service must then stop before crediting anyone.
    User.findOneAndUpdate.mockResolvedValue(null);

    const credited = await creditReferrerForVerifiedKyc('referee-1');

    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(credited).toBeNull();
  });

  test('never pays twice: a second KYC approval loses the claim and credits nobody', async () => {
    User.findOneAndUpdate
      .mockResolvedValueOnce({ _id: 'referee-1', referredBy: 'referrer-1' }) // first approval claims
      .mockResolvedValueOnce(null); // re-approval finds referralRewarded already true
    User.findByIdAndUpdate.mockResolvedValue({});

    await creditReferrerForVerifiedKyc('referee-1');
    const second = await creditReferrerForVerifiedKyc('referee-1');

    expect(User.findByIdAndUpdate).toHaveBeenCalledTimes(1);
    expect(second).toBeNull();
  });

  test('releases the claim if the credit write fails, so a retry can still pay', async () => {
    User.findOneAndUpdate.mockResolvedValue({ _id: 'referee-1', referredBy: 'referrer-1' });
    User.findByIdAndUpdate.mockRejectedValueOnce(new Error('mongo down'));
    User.updateOne.mockResolvedValue({});

    const credited = await creditReferrerForVerifiedKyc('referee-1');

    expect(User.updateOne).toHaveBeenCalledWith(
      { _id: 'referee-1', referralRewarded: true },
      { $set: { referralRewarded: false } }
    );
    expect(credited).toBeNull();
  });
});
