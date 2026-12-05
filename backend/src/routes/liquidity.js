const express = require('express')
const router = express.Router()
const ctrl = require('../controllers/liquidityController')
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity')
const { requireAdmin } = require('../middleware/adminAuth')
const { requireCategory } = require('../middleware/categoryAccess')
const logger = require('../utils/logger')

// GET /api/liquidity/pools
router.get('/pools', ctrl.getAllPools)

// GET /api/liquidity/pools/:poolId
router.get('/pools/:poolId', ctrl.getPool)

// POST /api/liquidity/add
// Signs and broadcasts a real on-chain MsgAddLiquidity funded by the
// server's own OPERATOR_MNEMONIC — the caller never proves ownership of any
// funds here (userAddress is just an internal attribution key, not a
// depositor whose funds get moved), so requiring merely *any* logged-in
// user (the previous `auth` gate) still let any account mint itself a real
// operator-funded liquidity position for free. This is genuinely an
// internal treasury/bookkeeping action — the buy flow's automatic seeding
// (routes/buy.js's applyLiquidityAfterCredit) calls addLiquidityToPool()
// directly in-process and never goes through this HTTP route at all — so
// it belongs behind requireAdmin like every other treasury-affecting admin
// endpoint (e.g. GET /activity below), not behind plain `auth`.
//
// Never expose either of these two routes to end users: removeLiquidity
// also does not pay the underlying tokens out to `userAddress`'s own
// wallet — it only debits the operator's own on-chain LP position and this
// internal per-address bookkeeping counter. There is no real user-owned LP
// position anywhere in this system to add to or redeem.
router.post('/add', requireAdmin, ctrl.addLiquidity)

// POST /api/liquidity/remove — see the requireAdmin/no-payout note above.
router.post('/remove', requireAdmin, ctrl.removeLiquidity)

// GET /api/liquidity/position
router.get('/position', ctrl.getUserPosition)

// GET /api/liquidity/activity — financial ledger detail (quote/wallet/amount
// per stage). Category-scoped: the liquidity pool activity ledger is the MLPTS
// category's financial view, so gate it with requireAdmin + requireCategory
// ('mlpts') — the same pairing adminPanel.js uses (router-level requireAdmin,
// per-route category check; superadmins pass automatically).
router.get('/activity', requireAdmin, requireCategory('mlpts'), async (req, res) => {
  try {
    const {
      flow,
      quoteId,
      saleId,
      withdrawalId,
      paymentId,
      walletAddress,
      startDate,
      endDate,
      page = 0,
      limit = 100,
    } = req.query

    const query = {}
    if (flow) query.flow = flow
    if (quoteId) query.quoteId = quoteId
    if (saleId) query.saleId = saleId
    if (withdrawalId) query.withdrawalId = withdrawalId
    if (paymentId) query.paymentId = paymentId
    if (walletAddress) query.walletAddress = walletAddress
    if (startDate || endDate) {
      query.createdAt = {}
      if (startDate) query.createdAt.$gte = new Date(startDate)
      if (endDate) query.createdAt.$lte = new Date(endDate)
    }

    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500)
    const skip = Math.max(Number(page) || 0, 0) * safeLimit
    const [items, total] = await Promise.all([
      LiquidityPoolActivity.find(query).sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean(),
      LiquidityPoolActivity.countDocuments(query),
    ])

    return res.json({ ok: true, items, total, page: Number(page) || 0, limit: safeLimit })
  } catch (err) {
    logger.error('liquidity', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' })
  }
})

// GET /api/liquidity/mallpoints/metrics — the monthly MLPTS + MLCNS ledger the
// Mallpoints window renders. Every MLPTS movement the platform has is covered:
// purchases (fiat in → MLPTS credited; these journal rows are the only durable
// record — the purchase itself lives in Redis with a 10-minute TTL, and the
// MLPTS units ride in metadata.mallpointsAmount), conversions out (MLPTS value
// in KES → MLCNS issued; conversion rows store the KES value, not MLPTS units),
// and the WalletTransaction journal (currency defaults to 'MLPTS', so reward,
// referral, edu, stake and admin credits/debits all land here). The reverse
// swap leg is its own bucket: a swap takes Mallcoin in and creates Mallpoints,
// so folding it into `conversions` would add the two directions of a pair and
// report the difference as volume. The MLCNS side
// answers "every month, what was bought, what was paid out, what remains" from
// the same money documents the treasury window reads (credited buys, settled
// payouts by their settle-time updatedAt). All buckets UTC.
router.get('/mallpoints/metrics', requireAdmin, requireCategory('mlpts'), async (req, res) => {
  try {
    const MallcoinPurchase = require('../models/MallcoinPurchase')
    const WithdrawalRequest = require('../models/WithdrawalRequest')
    const WalletTransaction = require('../models/WalletTransaction')
    const MallPointAccount = require('../models/MallPointAccount')

    const round = (n) => {
      const v = Number(n)
      return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0
    }
    const MONTHS = 12
    const now = new Date()
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MONTHS - 1), 1))
    const monthKeys = []
    for (let i = MONTHS - 1; i >= 0; i -= 1) {
      const m = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
      monthKeys.push(`${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`)
    }
    const monthFormat = '%Y-%m'

    const [
      purchaseRows,
      convertRows,
      swapRows,
      walletRows,
      mlcnsBuyRows,
      payoutRows,
      allTimePurchases,
      allTimeConversions,
      allTimeSwaps,
      allTimeWallet,
      allTimeMlcnsBuy,
      allTimePayouts,
      held,
    ] = await Promise.all([
      LiquidityPoolActivity.aggregate([
        { $match: { createdAt: { $gte: since }, flow: 'mallpoints_purchase', status: 'success' } },
        { $group: { _id: { $dateToString: { format: monthFormat, date: '$createdAt' } }, kes: { $sum: '$fiatAmount' }, mlpts: { $sum: '$metadata.mallpointsAmount' }, count: { $sum: 1 } } },
      ]),
      LiquidityPoolActivity.aggregate([
        { $match: { createdAt: { $gte: since }, flow: 'mallpoints_convert', status: 'success' } },
        { $group: { _id: { $dateToString: { format: monthFormat, date: '$createdAt' } }, kes: { $sum: '$fiatAmount' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
      ]),
      LiquidityPoolActivity.aggregate([
        // The reverse leg: Mallcoin in, Mallpoints out. Kept in its own bucket
        // rather than folded into `conversions`, because a conversion is MLPTS
        // redeemed for cash-bearing Mallcoin and a swap is the holder buying
        // points back — summing them would report both directions as one.
        { $match: { createdAt: { $gte: since }, flow: 'mlcns_swap_to_points', status: 'success' } },
        { $group: { _id: { $dateToString: { format: monthFormat, date: '$createdAt' } }, mlcns: { $sum: '$amountMlcns' }, mlpts: { $sum: '$metadata.mlptsCredited' }, count: { $sum: 1 } } },
      ]),
      WalletTransaction.aggregate([
        { $match: { created_at: { $gte: since }, currency: { $in: ['MLPTS', null] } } },
        { $group: { _id: { month: { $dateToString: { format: monthFormat, date: '$created_at' } }, type: '$type' }, amount: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      MallcoinPurchase.aggregate([
        { $match: { createdAt: { $gte: since }, status: 'credited' } },
        { $group: { _id: { $dateToString: { format: monthFormat, date: '$createdAt' } }, kes: { $sum: '$fiatAmount' }, mlcns: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      WithdrawalRequest.aggregate([
        { $match: { updatedAt: { $gte: since }, status: 'completed' } },
        { $group: { _id: { $dateToString: { format: monthFormat, date: '$updatedAt' } }, kes: { $sum: '$amountKes' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
      ]),
      LiquidityPoolActivity.aggregate([
        { $match: { flow: 'mallpoints_purchase', status: 'success' } },
        { $group: { _id: null, kes: { $sum: '$fiatAmount' }, mlpts: { $sum: '$metadata.mallpointsAmount' }, count: { $sum: 1 } } },
      ]),
      LiquidityPoolActivity.aggregate([
        { $match: { flow: 'mallpoints_convert', status: 'success' } },
        { $group: { _id: null, kes: { $sum: '$fiatAmount' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
      ]),
      LiquidityPoolActivity.aggregate([
        { $match: { flow: 'mlcns_swap_to_points', status: 'success' } },
        { $group: { _id: null, mlcns: { $sum: '$amountMlcns' }, mlpts: { $sum: '$metadata.mlptsCredited' }, count: { $sum: 1 } } },
      ]),
      WalletTransaction.aggregate([
        { $match: { currency: { $in: ['MLPTS', null] } } },
        { $group: { _id: '$type', amount: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      MallcoinPurchase.aggregate([
        { $match: { status: 'credited' } },
        { $group: { _id: null, kes: { $sum: '$fiatAmount' }, mlcns: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      WithdrawalRequest.aggregate([
        { $match: { status: 'completed' } },
        { $group: { _id: null, kes: { $sum: '$amountKes' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
      ]),
      MallPointAccount.aggregate([
        { $group: { _id: null, accounts: { $sum: 1 }, balance: { $sum: '$balance' } } },
      ]),
    ])

    const purchaseByMonth = new Map(purchaseRows.map((r) => [r._id, r]))
    const convertByMonth = new Map(convertRows.map((r) => [r._id, r]))
    const swapByMonth = new Map(swapRows.map((r) => [r._id, r]))
    const walletByMonth = new Map(walletRows.map((r) => [`${r._id.month}|${r._id.type}`, r]))
    const buyByMonth = new Map(mlcnsBuyRows.map((r) => [r._id, r]))
    const payoutByMonth = new Map(payoutRows.map((r) => [r._id, r]))

    // "What amount is remaining" is cumulative: bought minus paid out, carried
    // forward month by month so the table shows the running MLCNS position.
    let runningMlcns = 0
    const monthly = monthKeys.map((month) => {
      const p = purchaseByMonth.get(month)
      const c = convertByMonth.get(month)
      const s = swapByMonth.get(month)
      const wCredit = walletByMonth.get(`${month}|credit`)
      const wDebit = walletByMonth.get(`${month}|debit`)
      const b = buyByMonth.get(month)
      const o = payoutByMonth.get(month)
      const boughtIn = round(b?.mlcns || 0)
      const paidOut = round(o?.mlcns || 0)
      runningMlcns = round(runningMlcns + boughtIn - paidOut)
      return {
        month,
        purchaseKes: round(p?.kes || 0),
        mlptsPurchased: round(p?.mlpts || 0),
        purchaseCount: p?.count || 0,
        conversionKes: round(c?.kes || 0),
        conversionMlcnsIssued: round(c?.mlcns || 0),
        conversionCount: c?.count || 0,
        // Deliberately outside `runningMlcns`: a swap's Mallcoin is custodied at
        // the pool address, not paid out of the system, so it neither reduces
        // what was bought nor counts as a cash-out.
        swapMlcnsIn: round(s?.mlcns || 0),
        swapMlptsCreated: round(s?.mlpts || 0),
        swapCount: s?.count || 0,
        rewardedMlpts: round(wCredit?.amount || 0),
        rewardCount: wCredit?.count || 0,
        spentMlpts: round(wDebit?.amount || 0),
        spendCount: wDebit?.count || 0,
        mlcnsBoughtIn: boughtIn,
        mlcnsBuyKes: round(b?.kes || 0),
        buyCount: b?.count || 0,
        mlcnsPaidOut: paidOut,
        payoutKes: round(o?.kes || 0),
        payoutCount: o?.count || 0,
        mlcnsRemaining: runningMlcns,
      }
    })

    const walletCredit = allTimeWallet.find((r) => r._id === 'credit')
    const walletDebit = allTimeWallet.find((r) => r._id === 'debit')

    return res.json({
      ok: true,
      monthly,
      allTime: {
        purchases: { kes: round(allTimePurchases[0]?.kes), mlpts: round(allTimePurchases[0]?.mlpts), count: allTimePurchases[0]?.count || 0 },
        conversions: { kesValue: round(allTimeConversions[0]?.kes), mlcnsIssued: round(allTimeConversions[0]?.mlcns), count: allTimeConversions[0]?.count || 0 },
        swaps: { mlcnsIn: round(allTimeSwaps[0]?.mlcns), mlptsCreated: round(allTimeSwaps[0]?.mlpts), count: allTimeSwaps[0]?.count || 0 },
        rewardsIssuedMlpts: round(walletCredit?.amount),
        rewardTxCount: walletCredit?.count || 0,
        spentMlpts: round(walletDebit?.amount),
        spendTxCount: walletDebit?.count || 0,
        heldNow: { accounts: held[0]?.accounts || 0, balance: round(held[0]?.balance) },
        mlcns: {
          boughtIn: round(allTimeMlcnsBuy[0]?.mlcns),
          buyKes: round(allTimeMlcnsBuy[0]?.kes),
          buyCount: allTimeMlcnsBuy[0]?.count || 0,
          paidOut: round(allTimePayouts[0]?.mlcns),
          payoutKes: round(allTimePayouts[0]?.kes),
          payoutCount: allTimePayouts[0]?.count || 0,
          remaining: round((allTimeMlcnsBuy[0]?.mlcns || 0) - (allTimePayouts[0]?.mlcns || 0)),
        },
      },
    })
  } catch (err) {
    logger.error('liquidity', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' })
  }
})

// GET /api/liquidity/mallpoints/swaps/uncredited — the swap action list. A quote
// whose transfer reached the pool but whose Mallpoints never landed is real Mallcoin
// sitting against a real person, so it has to be visible somewhere: the holder's own
// retry covers the recoverable cases, and this is what an operator sees when one of
// them did not self-heal. `owedPoints` is what the platform still has to create,
// `heldMlcns` what the pool is custoding for it.
router.get('/mallpoints/swaps/uncredited', requireAdmin, requireCategory('mlpts'), async (req, res) => {
  try {
    const { listUncreditedSwaps } = require('../services/swapService')
    return res.json({ ok: true, ...(await listUncreditedSwaps({ limit: req.query.limit })) })
  } catch (err) {
    logger.error('liquidity', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' })
  }
})

module.exports = router
