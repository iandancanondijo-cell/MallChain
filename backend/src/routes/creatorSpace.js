const express = require('express')
const router = express.Router()
const mongoose = require('mongoose')
const MallPointAccount = require('../models/MallPointAccount')
const User = require('../models/user')
const Campaign = require('../models/Campaign')
const WalletTransaction = require('../models/WalletTransaction')
const auth = require('../middleware/auth')
const { requireVerifiedKyc } = require('../middleware/requireKyc')
const logger = require('../utils/logger')
const { syncMallPointAccount } = require('../services/mallpointsService')

// Route-level auth wrapper: the shared JWT middleware only attaches req.user,
// while every route below reads req.userId (string form). Mirrors mines.js's
// minesAuth — without this, User.findById(req.userId) resolved undefined and
// every protected creator-space route returned 404 "user not found".
function creatorAuth(req, res, next) {
  auth(req, res, () => {
    req.userId = req.user?._id?.toString()
    next()
  })
}

// Creator Space - Content Creation Activities
// Separate from Mines (which is for mining/social tasks)
// Creators spend Mallpoints to create content campaigns

// Creating a campaign escrows budget_mlpts out of the creator's balance, which
// is a move of value and therefore needs a verified identity in front of it.
const requireVerifiedTx = requireVerifiedKyc({ transactions: true })

// POST /api/creator-space/campaigns/create - create a content campaign
router.post('/campaigns/create', creatorAuth, requireVerifiedTx, async (req, res) => {
  const session = await mongoose.startSession()

  try {
    const { platform, content_type, title, description, content_link, budget_mlpts } = req.body || {}

    if (!platform || !content_type || !title || !budget_mlpts) {
      return res.status(400).json({ error: 'platform, content_type, title, and budget_mlpts are required' })
    }

    const budget = Number(budget_mlpts)
    if (!Number.isFinite(budget) || budget <= 0) {
      return res.status(400).json({ error: 'budget_mlpts must be a positive number' })
    }

    // Get user's Mallpoints balance
    const user = await User.findById(req.userId)
    if (!user) {
      return res.status(404).json({ error: 'user not found' })
    }

    // Campaigns spend purchased Mallpoints only; earned points are converted to
    // Mallcoin and cannot fund creation.
    const purchased = Math.min(
      Number(user.mlpts_balance) || 0,
      Number(user.mlpts_purchased_balance) || 0,
    )

    if (purchased < budget) {
      return res.status(400).json({
        error: 'insufficient purchased Mallpoints — campaigns can be funded only with purchased Mallpoints (earned Mallpoints convert to Mallcoin instead)',
        required: budget,
        available: purchased,
        earned: Math.max(0, (Number(user.mlpts_balance) || 0) - purchased),
      })
    }

    // Deduct Mallpoints and create campaign atomically
    await session.withTransaction(async () => {
      // Deduct Mallpoints — purchased bucket only.
      const updatedUser = await User.findOneAndUpdate(
        { _id: req.userId, mlpts_purchased_balance: { $gte: budget } },
        { $inc: { mlpts_balance: -budget, mlpts_purchased_balance: -budget } },
        { session, new: true }
      )

      if (!updatedUser) {
        throw new Error('insufficient purchased Mallpoints')
      }

      // Create campaign
      const campaign = await Campaign.create([{
        creator_id: req.userId,
        platform,
        content_type,
        title,
        description: description || '',
        content_link: content_link || '',
        budget_mlpts: budget,
        budget_remaining: budget,
        status: 'active',
        created_at: new Date(),
      }], { session })

      // Log transaction
      await WalletTransaction.create([{
        user_id: req.userId,
        type: 'debit',
        amount: budget,
        currency: 'MLPTS',
        description: `Campaign creation - ${platform} ${content_type}`,
        campaign_id: campaign[0]._id,
      }], { session })

      // GATE 61: Synchronize campaign debit to MallPointAccount for conversion consistency
      // MallPointAccount stores the plaintext bech32 address; updatedUser
      // (from findOneAndUpdate) carries the at-rest ciphertext in
      // walletAddress, so it must be decrypted before use as the lookup key.
      await syncMallPointAccount(User.decryptUserPii(updatedUser).walletAddress, -budget, session, {
        userId: req.userId,
        flow: 'creator_space_campaign_create',
        bucket: 'purchased',
      })

      return res.json({
        ok: true,
        campaign: campaign[0],
        newBalance: updatedUser.mlpts_balance,
      })
    })
  } catch (e) {
    logger.error('creatorSpace', { route: req.originalUrl, error: e.message || String(e) });
    if (e.message === 'insufficient purchased Mallpoints') {
      return res.status(400).json({ error: 'insufficient purchased Mallpoints' })
    }
    res.status(500).json({ error: 'internal error' })
  } finally {
    await session.endSession()
  }
})

// GET /api/creator-space/campaigns - get user's campaigns
router.get('/campaigns', creatorAuth, async (req, res) => {
  try {
    const campaigns = await Campaign.find({ creator_id: req.userId })
      .sort({ created_at: -1 })
      .lean()

    return res.json({ ok: true, campaigns })
  } catch (e) {
    logger.error('creatorSpace', { route: req.originalUrl, error: e.message || String(e) });
    res.status(500).json({ error: 'internal error' })
  }
})

// GET /api/creator-space/balance - get user's Mallpoints balance
router.get('/balance', creatorAuth, async (req, res) => {
  try {
    const user = await User.findById(req.userId).select('mlpts_balance mlpts_purchased_balance walletAddress')
    if (!user) {
      return res.status(404).json({ error: 'user not found' })
    }

    // walletAddress is encrypted at rest (ENCRYPTED_FIELDS) and the User
    // model has no toJSON/getter transform, so `user.walletAddress` on the
    // hydrated doc is raw ciphertext ("v1:..."). Purchase Mallpoints POSTs
    // this value straight to /reserve, which blindIndexes the submitted
    // address to match the account — ciphertext never matches, so every
    // purchase failed with "wallet address is not linked to your account".
    // Decrypt before returning so callers get the real mall1... address.
    const plain = User.decryptUserPii(user)

    return res.json({
      ok: true,
      mlpts_balance: plain.mlpts_balance || 0,
      mlpts_purchased_balance: plain.mlpts_purchased_balance || 0,
      walletAddress: plain.walletAddress || null,
    })
  } catch (e) {
    logger.error('creatorSpace', { route: req.originalUrl, error: e.message || String(e) });
    res.status(500).json({ error: 'internal error' })
  }
})

// GET /api/creator-space/platforms - get supported platforms and content types
router.get('/platforms', (req, res) => {
  return res.json({
    ok: true,
    platforms: {
      tiktok: {
        label: 'TikTok',
        content_types: ['video', 'duet', 'stitch'],
        description: 'Create TikTok content campaigns',
      },
      instagram: {
        label: 'Instagram',
        content_types: ['post', 'reel', 'story'],
        description: 'Create Instagram content campaigns',
      },
      facebook: {
        label: 'Facebook',
        content_types: ['post', 'video', 'story'],
        description: 'Create Facebook content campaigns',
      },
      youtube: {
        label: 'YouTube',
        content_types: ['video', 'short'],
        description: 'Create YouTube content campaigns',
      },
      twitter: {
        label: 'Twitter/X',
        content_types: ['tweet', 'thread', 'video'],
        description: 'Create Twitter/X content campaigns',
      },
    },
  })
})

module.exports = router
