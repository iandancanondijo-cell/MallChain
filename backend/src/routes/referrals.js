/**
 * Referrals/Affiliate system routes
 * Handles referral codes, tracking, and rewards
 */
const express = require('express');
const router = express.Router();
const logger = require('../utils/logger')
const mongoose = require('mongoose');
const auth = require('../middleware/auth');
const User = require('../models/user');
const WalletTransaction = require('../models/WalletTransaction');
const { syncMallPointAccount, requireWalletAddress } = require('../services/mallpointsService');
const { emitReferralClaimed } = require('../services/activityEvents');
const { REFERRAL_SIGNUP_BONUS } = require('../services/referralRewards');

/**
 * GET /api/referrals - Get user's referral stats
 */
router.get('/', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const referralData = {
      // No fallback, and that is the whole point of this line. The expression
      // used here — `MALL-${username}` computed on the fly — produced a string
      // that looked exactly like a real code but was never in the database, so
      // anyone who used it to sign up credited nobody and was told nothing. A
      // code now exists only once a wallet has been connected
      // (authController.activateReferralCode), and `code: null` says so.
      code: user.referralCode || null,
      walletConnected: !!user.walletAddress,
      earned: user.referralEarnings || 0,
      count: user.referralCount || 0,
      claimed: user.referralClaimed || 0,
    };

    res.json(referralData);
  } catch (error) {
    logger.error('referrals', 'error fetching referral data', error);
    res.status(500).json({ error: 'Failed to fetch referral data' });
  }
});

/**
 * GET /api/referrals/code - Get user's referral code
 */
router.get('/code', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Same no-invented-code rule as GET / above: a code only exists once a
    // wallet is connected. `code: null` is the honest answer, and the frontend
    // renders the "connect a wallet to earn your code" state from it plus
    // walletConnected.
    res.json({ code: user.referralCode || null, walletConnected: !!user.walletAddress });
  } catch (error) {
    logger.error('referrals', 'error fetching referral code', error);
    res.status(500).json({ error: 'Failed to fetch referral code' });
  }
});

/**
 * POST /api/referrals/claim - Claim referral rewards
 */
router.post('/claim', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const unclaimed = (user.referralEarnings || 0) - (user.referralClaimed || 0);

    if (unclaimed <= 0) {
      return res.status(400).json({ error: 'No unclaimed rewards' });
    }

    // GATE 61.1: Wallet-first enforcement — reject referral reward if no wallet linked
    if (!user.walletAddress) {
      return res.status(403).json({ error: 'Link a Mallchain wallet before claiming referral rewards' });
    }

    // Atomically mark claimed AND credit the spendable balance
    const session = await mongoose.startSession();
    let walletTx;
    try {
      await session.withTransaction(async () => {
        await User.findByIdAndUpdate(
          user._id,
          { $set: { referralClaimed: user.referralEarnings }, $inc: { mlpts_balance: unclaimed } },
          { session }
        );
        [walletTx] = await WalletTransaction.create(
          [{ user_id: user._id, type: 'credit', amount: unclaimed, currency: 'MLPTS', description: 'Referral commission claimed' }],
          { session }
        );
        // GATE 61: Synchronize referral reward to MallPointAccount for conversion
        // user.walletAddress is ciphertext at rest (ENCRYPTED_FIELDS, no toJSON
        // transform); MallPointAccount keys on the plaintext bech32 address, so
        // decrypt before syncing or the credit never lands on-chain.
        await syncMallPointAccount(User.decryptUserPii(user).walletAddress, unclaimed, session, {
          userId: user._id,
          flow: 'referral_claim',
        });
      });
    } finally {
      session.endSession();
    }

    // The claim moved real Mallpoints and nobody told the user. The email is
    // keyed to the WalletTransaction row so a retried request cannot send a
    // second one, and emitted after the transaction commits so a rolled-back
    // claim never announces itself. Hoisted to a module require and left
    // unawaited: the money has already moved by this point, so a notification
    // layer that cannot load must not turn a successful claim into a 500.
    emitReferralClaimed(String(user._id), {
      amount: unclaimed,
      asset: 'MLPTS',
      available_balance: (user.mlpts_balance || 0) + unclaimed,
      reference_id: String(walletTx?._id || user._id),
      eventId: `referral.claim:${walletTx?._id || user._id}`,
      referenceId: String(walletTx?._id || ''),
    }).catch(() => {});

    res.json({
      success: true,
      claimed: unclaimed,
      message: `Claimed ${unclaimed} MLPTS`
    });
  } catch (error) {
    logger.error('referrals', 'error claiming referral rewards', error);
    res.status(500).json({ error: 'Failed to claim rewards' });
  }
});

/**
 * GET /api/referrals/history - Get referral history
 */
router.get('/history', auth, async (req, res) => {
  try {
    // Accounts that named this user as their referrer. The reward is only
    // credited once the referred account passes KYC (referralRewards.js), so
    // the status distinguishes "signed up, still unverified" from "paid".
    const referred = await User.find(
      { referredBy: req.user._id },
      { username: 1, createdAt: 1, kycLevel: 1, referralRewarded: 1 }
    )
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    const history = referred.map((entry) => {
      const rewarded = !!entry.referralRewarded;
      return {
        id: String(entry._id),
        username: entry.username || null,
        joinedAt: entry.createdAt || null,
        kycVerified: (entry.kycLevel || 0) >= 2,
        status: rewarded ? 'rewarded' : 'pending_kyc',
        reward: rewarded ? REFERRAL_SIGNUP_BONUS : 0,
        currency: 'MLPTS',
      };
    });

    res.json(history);
  } catch (error) {
    logger.error('referrals', 'error fetching referral history', error);
    res.status(500).json({ error: 'Failed to fetch referral history' });
  }
});

module.exports = router;
