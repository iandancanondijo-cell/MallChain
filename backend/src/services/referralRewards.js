/**
 * Referral payouts — the one place a referrer is credited.
 *
 * Product rule (owner, 2026-12-02): a referrer is paid only AFTER the account
 * they referred has passed KYC (kycLevel >= 2), not merely when that account
 * connects a wallet. An account that never verifies is never worth a payout,
 * which is what stops throwaway/unverified signups from minting commissions.
 *
 * Exactly-once is enforced on the REFERRED account: `referralRewarded` is set
 * with a single conditional update, so a second KYC approval, a re-link, or two
 * admins clicking at once all lose the race and stop before crediting twice.
 */
const User = require('../models/user');
const logger = require('../utils/logger');

const REFERRAL_SIGNUP_BONUS = 10;

/**
 * Pay the referrer of `refereeId` if (and only if) that account is KYC-verified
 * and has not already paid out. Returns the credited referrer id, or null when
 * there was nothing to pay.
 *
 * Best-effort like the old link-time credit: a failed write must never fail the
 * KYC approval that triggered it, so errors are logged and swallowed after the
 * claim is released for a later retry.
 */
async function creditReferrerForVerifiedKyc(refereeId) {
  let referee;
  try {
    // The claim: only a referred, verified, not-yet-paid account matches. Any
    // concurrent caller gets null and pays nobody.
    referee = await User.findOneAndUpdate(
      {
        _id: refereeId,
        referredBy: { $ne: null },
        referralRewarded: { $ne: true },
        kycLevel: { $gte: 2 },
      },
      { $set: { referralRewarded: true } },
      { returnDocument: 'after' }
    );
  } catch (error) {
    logger.error('referrals', 'failed to claim referral reward after KYC', error, { refereeId: String(refereeId) });
    return null;
  }

  if (!referee) return null;

  try {
    await User.findByIdAndUpdate(referee.referredBy, {
      $inc: { referralCount: 1, referralEarnings: REFERRAL_SIGNUP_BONUS },
    });
  } catch (error) {
    // Could not pay: release the claim so a later approval/review can retry,
    // instead of leaving the referrer uncompensated behind a spent flag.
    await User.updateOne({ _id: refereeId, referralRewarded: true }, { $set: { referralRewarded: false } }).catch(() => {});
    logger.error('referrals', 'referral credit failed after KYC approval', error, {
      refereeId: String(refereeId),
      referrerId: String(referee.referredBy),
    });
    return null;
  }

  // The referrer's reward became claimable here, and until now it happened
  // entirely in the dark. Emitted from inside the once-only claim so the email
  // can only ever be produced by the same conditional write that paid.
  const { emitReferralRewardCredited } = require('./activityEvents');
  emitReferralRewardCredited(String(referee.referredBy), {
    amount: REFERRAL_SIGNUP_BONUS,
    asset: 'MLPTS',
    referral_reference: String(referee._id),
    eventId: `referral.credit:${referee._id}`,
    referenceId: String(referee._id),
  }).catch(() => {});

  return referee.referredBy;
}

module.exports = { REFERRAL_SIGNUP_BONUS, creditReferrerForVerifiedKyc };
