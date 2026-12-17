const express = require('express')
const router = express.Router()
const mongoose = require('mongoose')
const MallPointAccount = require('../models/MallPointAccount')
const MallcoinSwap = require('../models/MallcoinSwap')
const User = require('../models/user')
const { createLimiter } = require('../middleware/rateLimiter')
const { requireVerifiedWalletOwner } = require('../middleware/requireKyc')
const { getChainUserPoints, getConversionWindow, mergePoints, buildConversionStatus } = require('../services/mallpointsService')
const { getUserBadgeInfo } = require('../services/badgeService')
const { creditMlcns, preflightMlcnsPayout, payoutMaxMlcns } = require('../services/faucetService')
const {
  getMlptsPerMlcnsScale,
} = require('../services/mallcoinService')
const { getMallpointPriceKes, getMallpointPeg, DEFAULT_MALLPOINT_PRICE_KES } = require('../services/economyConstants')
const { getDynamicConversionRate } = require('../services/conversionRateOracle')
const { blindIndex } = require('../utils/fieldEncryption')
const { recordLiquidityActivity } = require('../services/liquidityActivityService')
const { appendAuditEvent } = require('../services/auditChainService')
const { emitMlptsConversionCompleted } = require('../services/activityEvents')
const { verifyConvertSignature, verifySwapSignature } = require('../mallwallet/security/verifyAdr036')
const {
  quoteSwapToPoints,
  settleSwapToPoints,
  swapStatus,
  swapHistory,
  QUOTE_TTL_MS,
} = require('../services/swapService')
const { config } = require('../config')
const logger = require('../utils/logger')

// How long a signed convert request stays valid. Short enough that a
// leaked/logged signature is useless shortly after, long enough to survive
// normal request latency.
const CONVERT_SIGNATURE_MAX_AGE_MS = 10 * 60 * 1000
const ADR036_CONSUMED_TTL_SECONDS = 60 * 60

const pointPrice = () => getMallpointPriceKes()

// Bucket split: `balance` is total off-chain points and `purchasedBalance` is
// the bought slice (M-Pesa or MLCNS swap). Earned is the remainder, and only
// earned points can convert to Mallcoin.
function pointBuckets(acc) {
  const total = Math.max(0, Number(acc?.balance) || 0)
  const purchased = Math.min(total, Math.max(0, Number(acc?.purchasedBalance) || 0))
  return { total, purchased, earned: Math.max(0, total - purchased) }
}

// GET /api/mallpoints/price — the Mallpoints rate on its own.
//
// Why this exists: until now the only public way to ask "what is a Mallpoint
// worth" was `GET /api/economy/state`, which answers with the whole tokenomics
// payload — emission schedule, phase table, wallet balances and the market
// spread — for one number. The landing page, the purchase screen, the Mines
// leaderboard and the dashboard all did exactly that, and because
// `/api/economy/state` is one of the heaviest routes in the backend (two chain
// queries plus the oracle) every one of them was spending the anonymous
// per-IP request budget on the largest response we serve. This route answers
// the same question from the same single source of truth, for a fraction of
// the work: one environment read and one cached oracle value.
//
// The KES peg never depends on the chain, so it is always present. The
// MLPTS->MLCNS ratio does (it is derived from the live MLCNS market price), so
// `conversion` is null when the oracle cannot answer rather than carrying a
// stale or invented figure -- see services/conversionRateOracle.js for what
// the numbers mean, and note that `proposedRate` is the value that settles on
// chain (clamped to the on-chain bounds), not a display approximation.
//
// Registered before `/:address` so a GET of this path is not read as a wallet
// address.
router.get('/price', async (req, res) => {
  try {
    const peg = getMallpointPeg()

    let conversion = null
    try {
      const oracle = await getDynamicConversionRate()
      conversion = {
        // MLCNS minted per MLPTS, exactly as the convert flow computes it.
        valueRatio: oracle.proposedRate / oracle.rateScale,
        human: `1 MP ≈ ${(oracle.proposedRate / oracle.rateScale).toFixed(2)} MLCNS`,
        // The ceiling POST /convert enforces, published where the conversion UI
        // already reads the rate. Without it a holder above the cap sees a
        // refusal with a number they cannot act on; with it the screen can offer
        // "convert up to N now, the rest next window" as a real choice.
        payoutMaxMlcns: payoutMaxMlcns(),
        maxPointsPerConversion: oracle.proposedRate > 0
          ? Math.floor(payoutMaxMlcns() / (oracle.proposedRate / oracle.rateScale))
          : 0,
        proposedRate: oracle.proposedRate,
        rateScale: oracle.rateScale,
        minRate: oracle.minRate,
        maxRate: oracle.maxRate,
        clamped: oracle.clamped,
        mlcnsMidPriceKes: oracle.mlcnsMidPriceKes,
        mlptsPriceKes: oracle.mlptsPriceKes,
        source: oracle.source,
      }
    } catch (e) {
      logger.warn('mallpoints', 'conversion oracle unavailable; publishing the peg only', { error: e?.message })
    }

    return res.json({
      success: true,
      currency: 'KES',
      // 1 MLPTS = `pointPriceKes` KES. `pegSource` says whether a deployment
      // set that value or is running on the built-in default.
      pointPriceKes: peg.kes,
      pegSource: peg.source,
      defaultPointPriceKes: DEFAULT_MALLPOINT_PRICE_KES,
      conversion,
      asOf: new Date().toISOString(),
    })
  } catch (e) {
    logger.error('mallpoints', { route: req.originalUrl, error: e.message || String(e) });
    return res.status(500).json({ success: false, error: 'internal error' })
  }
})

// GET /api/mallpoints/:address — chain + database Mallpoints
router.get('/:address', async (req, res) => {
  try {
    const a = req.params.address
    const acc = await MallPointAccount.findOne({ address: a })
    const buckets = pointBuckets(acc)
    const dbBalance = acc ? acc.balance : 0
    const chain = await getChainUserPoints(a)
    const merged = mergePoints({ chain, dbBalance })
    const badge = await getUserBadgeInfo(a)
    const conversionWindow = await getConversionWindow()
    const conversionStatus = buildConversionStatus({
      hasBadge: badge.exists,
      lastConversionAt: acc?.lastConversionAt,
      allowAnyDay: process.env.MALLPOINTS_CONVERT_ANY_DAY === 'true',
    })

    return res.json({
      address: a,
      balance: merged.balance,
      chainPoints: merged.chainPoints,
      dbPoints: merged.dbPoints,
      sources: merged.sources,
      lastConversionAt: acc?.lastConversionAt,
      pointPrice: pointPrice(),
      chain: chain.exists ? chain : null,
      conversionWindow,
      badge,
      conversionStatus,
      earnedPoints: Math.floor(buckets.earned),
      purchasedPoints: Math.floor(buckets.purchased),
      convertiblePoints: Math.floor(buckets.earned),
    })
  } catch (e) {
    logger.error('mallpoints', { route: req.originalUrl, error: e.message || String(e) });
    res.status(500).json({ error: 'internal error' })
  }
})

// POST /api/mallpoints/sync - refresh marketplace profile and badge status
router.post('/sync', async (req, res) => {
  try {
    const { address } = req.body || {}
    if (!address) return res.status(400).json({ error: 'missing address' })

    const acc = await MallPointAccount.findOne({ address })
    const buckets = pointBuckets(acc)
    const dbBalance = acc ? acc.balance : 0
    const chain = await getChainUserPoints(address)
    const merged = mergePoints({ chain, dbBalance })
    const badge = await getUserBadgeInfo(address)
    const conversionWindow = await getConversionWindow()
    const conversionStatus = buildConversionStatus({
      hasBadge: badge.exists,
      lastConversionAt: acc?.lastConversionAt,
      allowAnyDay: process.env.MALLPOINTS_CONVERT_ANY_DAY === 'true',
    })

    return res.json({
      address,
      balance: merged.balance,
      chainPoints: merged.chainPoints,
      dbPoints: merged.dbPoints,
      sources: merged.sources,
      lastConversionAt: acc?.lastConversionAt,
      pointPrice: pointPrice(),
      chain: chain.exists ? chain : null,
      conversionWindow,
      badge,
      conversionStatus,
      earnedPoints: Math.floor(buckets.earned),
      purchasedPoints: Math.floor(buckets.purchased),
      convertiblePoints: Math.floor(buckets.earned),
    })
  } catch (e) {
    logger.error('mallpoints', { route: req.originalUrl, error: e.message || String(e) });
    res.status(500).json({ error: 'internal error' })
  }
})

// POST /api/mallpoints/award - DISABLED
// Mallpoints must now be purchased via M-Pesa. See /api/mallpoints/purchase
router.post('/award', (req, res) => {
  return res.status(410).json({
    error: 'Mallpoints award endpoint has been disabled. Mallpoints must be purchased via M-Pesa.',
    purchaseEndpoint: '/api/mallpoints/purchase'
  })
})

// POST /api/mallpoints/convert - convert mallpoints to mallcoins using the same
// eligibility rules exposed by the status/sync endpoints.
//
// This moves real value (a MLPTS balance -> a real operator-signed MLCNS
// credit + on-chain liquidity-add) on behalf of `address`, with no other
// verification step in front of it (unlike /buy, which requires a real
// M-Pesa payment, or Send, whose fund movement is itself a client-signed
// on-chain tx). Without proof of address ownership, anyone who knows an
// address with a badge + balance could force a conversion for it. Requires
// an ADR-036 signature over a fixed message binding the request to this
// address and a short-lived timestamp (replay window: CONVERT_SIGNATURE_MAX_AGE_MS).
// body: { address, timestamp, pubKey, signature }
router.post('/convert', async (req, res) => {
  try {
    const { address, timestamp, pubKey, signature } = req.body || {}
    if (!address) return res.status(400).json({ error: 'missing address' })

    if (!timestamp || !pubKey || !signature) {
      return res.status(401).json({ error: 'a wallet signature is required to convert Mallpoints for this address' })
    }
    const signedAtMs = Date.parse(timestamp)
    if (!Number.isFinite(signedAtMs) || Math.abs(Date.now() - signedAtMs) > CONVERT_SIGNATURE_MAX_AGE_MS) {
      return res.status(401).json({ error: 'signature expired — please try again' })
    }
    const sigKey = `adr036_consumed:convert:${Buffer.from(String(signature || '').slice(0, 128)).toString('base64')}`
    if (process.env.TEST_MODE !== 'true') {
      let rds;
      try {
        const getRedis = require('../mallwallet/queue/redis')
        rds = getRedis()
        const already = await rds.set(sigKey, '1', 'EX', ADR036_CONSUMED_TTL_SECONDS, 'NX')
        if (already === null) {
          return res.status(401).json({ error: 'signature already used — please sign a fresh message' })
        }
      } catch (_) {
        /* Redis unavailable — allow through; the signed-timestamp window + on-chain sequence replay protect the user */
      } finally {
        if (rds) rds.quit().catch(() => {});
      }
    }
    const ownsAddress = verifyConvertSignature({
      address,
      timestamp,
      pubKeyBase64: pubKey,
      signatureBase64: signature,
      addressPrefix: config.chain.prefix,
    })
    if (!ownsAddress) {
      return res.status(401).json({ error: 'invalid signature — unable to verify you control this wallet' })
    }
    // A conversion pays real MLCNS out of the liquidity pool against a balance
    // this server holds, signed for by the key holder. Signature proves the
    // wallet; it does not prove a person. Both are required now.
    try {
      await requireVerifiedWalletOwner(address)
    } catch (error) {
      if (error.code !== 'kyc_verification_required') throw error
      return res.status(error.status).json({ error: error.code, message: error.message, details: error.details })
    }

    const acc = await MallPointAccount.findOne({ address })
    if (!acc || !acc.balance || acc.balance <= 0) return res.status(400).json({ error: 'no mallpoints to convert' })

    const today = new Date()
    const allowAnyDay = process.env.MALLPOINTS_CONVERT_ANY_DAY === 'true'
    const badge = await getUserBadgeInfo(address)
    const conversionStatus = buildConversionStatus({
      hasBadge: badge.exists,
      lastConversionAt: acc.lastConversionAt,
      now: today,
      allowAnyDay,
    })

    if (!conversionStatus.canConvert) {
      return res.status(400).json({
        error: conversionStatus.reason || 'conversion window closed',
        conversionStatus,
      })
    }

    // Dynamic fiat-pegged conversion rate via the backend oracle.
    // The oracle fetches the live MLCNS/KES market price from the chain and
    // combines it with the configured MLPTS/KES price to compute:
    //   proposed_rate = (mlptsPriceKes / mlcnsMidPriceKes) * 1_000_000
    // This rate is clamped to the on-chain [min_conversion_rate, max_conversion_rate]
    // bounds so the Msg always passes on-chain validation. The same formula
    // is used on-chain (safeMulDiv in msg_server_convert_to_mallcoin.go) so
    // backend preview == on-chain settlement.
    const oracle = await getDynamicConversionRate()
    const ratioScale = getMlptsPerMlcnsScale()
    const mlcoinsPerPoint = oracle.proposedRate / ratioScale
    const buckets = pointBuckets(acc)
    const availablePoints = Math.floor(buckets.earned)
    if (availablePoints <= 0) {
      if (buckets.purchased > 0) {
        return res.status(400).json({
          error: 'Purchased Mallpoints cannot be converted to Mallcoin. Use them to fund campaigns on Mines or Creator Space.',
          code: 'purchased_points_not_convertible',
          pointsDeducted: false,
          earnedPoints: 0,
          purchasedPoints: Math.floor(buckets.purchased),
        })
      }
      return res.status(400).json({ error: 'insufficient points' })
    }

    // How many points to convert. This used to be the whole balance, always, and
    // a single payout is capped (FAUCET_MAX_MLCNS, 10,000 MLCNS at the default
    // rate ≈ 3,000 points), so any holder above that cap was refused forever and
    // any holder below it had no choice in the matter. Two consequences shaped
    // what happens now:
    //   - conversion is once per window (badge holders the 15th, everyone else
    //     the scheduled day), so quietly converting only the first 3,000 points
    //     would spend a month's window on a fraction of their balance without
    //     asking. An omitted amount that cannot be paid in full therefore asks
    //     the caller to choose, and says what the choice is.
    //   - an explicit amount is honoured, because splitting a large balance over
    //     consecutive windows is the holder's call to make.
    // The ADR-036 signature covers address + timestamp (not the amount), which is
    // correct here: only the key holder can move their own points.
    const maxPointsPerConversion = mlcoinsPerPoint > 0
      ? Math.floor(payoutMaxMlcns() / mlcoinsPerPoint)
      : 0
    const rawRequested = req.body ? req.body.points : undefined
    const askedForAmount = rawRequested !== undefined && rawRequested !== null && rawRequested !== ''

    if (!askedForAmount && availablePoints > maxPointsPerConversion) {
      return res.status(400).json({
        error: `You have ${availablePoints} convertible (earned) Mallpoints, and one conversion pays out at most ${maxPointsPerConversion} of them. Choose how many to convert now — the rest can be converted in a later window.`,
        code: 'amount_required',
        pointsDeducted: false,
        balancePoints: availablePoints,
        maxPointsPerConversion,
        payoutMaxMlcns: payoutMaxMlcns(),
        conversionStatus,
      })
    }

    let pointsToConvert
    if (askedForAmount) {
      // A number, or a numeric string straight out of a form field. Anything else
      // (true, [5], {}) must not be coerced by Number() into a valid amount.
      const numeric = typeof rawRequested === 'number'
        || (typeof rawRequested === 'string' && rawRequested.trim() !== '')
      const wanted = Number(rawRequested)
      if (!numeric || !Number.isInteger(wanted) || wanted <= 0) {
        return res.status(400).json({
          error: 'points must be a whole number of Mallpoints greater than 0',
          code: 'invalid_points',
          pointsDeducted: false,
        })
      }
      if (wanted > availablePoints) {
        return res.status(400).json({
          error: `You have ${availablePoints} convertible (earned) Mallpoints, so ${wanted} cannot be converted. Purchased Mallpoints can only fund campaigns.`,
          code: 'insufficient_points',
          pointsDeducted: false,
          balancePoints: availablePoints,
        })
      }
      if (wanted > maxPointsPerConversion) {
        return res.status(400).json({
          error: `${wanted} Mallpoints pays out more than the ${payoutMaxMlcns()} Mallcoin limit for a single conversion. Convert up to ${maxPointsPerConversion} now and the rest in a later window.`,
          code: 'over_payout_limit',
          pointsDeducted: false,
          balancePoints: availablePoints,
          maxPointsPerConversion,
          payoutMaxMlcns: payoutMaxMlcns(),
        })
      }
      pointsToConvert = wanted
    } else {
      pointsToConvert = availablePoints
    }

    // Dynamic rate math: mlcnsAmount = (pointsAmount * proposedRate) / RATE_SCALE
    const mlcoinsRaw = (pointsToConvert * oracle.proposedRate) / ratioScale
    const mlcoins6 = Math.round(mlcoinsRaw * ratioScale) / ratioScale
    const mlcoins = mlcoins6
    const kesValue = pointsToConvert * oracle.mlptsPriceKes

    // Ask the payout path whether it can pay BEFORE touching a balance.
    // creditMlcns is the only thing that turns points into Mallcoin here, and it
    // refuses outright when payouts are switched off (see faucetService's
    // payoutKeyCustody: production pays out only from a Vault-held key, and a
    // sealed Vault fails closed), when the payout wallet has no on-chain account,
    // or when the amount is over its per-request cap. Finding that out after the
    // debit meant a rollback and a 502 whose detail described our infrastructure
    // rather than the caller's options. The amount checks above mean the cap case
    // can no longer reach here.
    const payoutBlocked = await preflightMlcnsPayout(address, mlcoins)
    if (payoutBlocked) {
      return res.status(payoutBlocked.status).json({
        error: payoutBlocked.error,
        code: payoutBlocked.code,
        pointsDeducted: false,
        conversionStatus: { ...conversionStatus, canConvert: false, reason: payoutBlocked.error },
        ...(payoutBlocked.maxMlcns
          ? {
              payoutMaxMlcns: payoutBlocked.maxMlcns,
              // What the holder CAN convert in one go at today's rate, so the
              // cap is actionable instead of a dead end.
              maxPointsPerConversion: Math.floor(payoutBlocked.maxMlcns / mlcoinsPerPoint),
            }
          : {}),
      })
    }

    const previousLastConversionAt = acc.lastConversionAt

    // Atomic debit from both MallPointAccount (canonical on-chain balance)
    // and User.mlpts_balance (used by mines/creatorSpace/referrals).
    // Both updates must succeed atomically to prevent balance divergence.
    const session = await mongoose.startSession()
    let updated
    let convertedUserId = null
    try {
      await session.withTransaction(async () => {
        // Debit MallPointAccount — earned bucket only. The $expr guard keeps
        // purchased points untouchable even if a concurrent credit lands
        // between the read above and this write.
        updated = await MallPointAccount.findOneAndUpdate(
          {
            address,
            $expr: {
              $gte: [
                { $subtract: [{ $ifNull: ['$balance', 0] }, { $ifNull: ['$purchasedBalance', 0] }] },
                pointsToConvert,
              ],
            },
          },
          { $inc: { balance: -pointsToConvert }, $set: { lastConversionAt: new Date() } },
          { new: true, session }
        )
        if (!updated) {
          throw new Error('insufficient balance (concurrent conversion?)')
        }

        // Debit User.mlpts_balance — same earned-only guard on the profile copy.
        const user = await User.findOne({ walletAddress_blind: blindIndex(address) }).session(session)
        if (user) {
          convertedUserId = user._id.toString()
          await User.updateOne(
            {
              _id: user._id,
              $expr: {
                $gte: [
                  { $subtract: [{ $ifNull: ['$mlpts_balance', 0] }, { $ifNull: ['$mlpts_purchased_balance', 0] }] },
                  pointsToConvert,
                ],
              },
            },
            { $inc: { mlpts_balance: -pointsToConvert } },
            { session }
          )
        }
      })
    } catch (txErr) {
      await session.endSession()
      if (txErr.message.includes('insufficient balance')) {
        return res.status(400).json({ error: 'insufficient balance (concurrent conversion?)' })
      }
      throw txErr
    }
    await session.endSession()

    try {
      const credit = await creditMlcns(address, mlcoins)

      // A conversion mints MLCNS against points that carry no new fiat, so it
      // correctly does not move the pool at all: this row is written without
      // affectsReserves, so services/poolReserveService.js — which counts
      // MLCNS buys, Mallpoints BUYS (`mallpoints_purchase`) and settled
      // payouts — never sees it, and the reserve floor is untouched. The
      // previous operator-signed MsgAddLiquidity could never succeed (unfunded
      // operator account; MLCNS is an internal x/mlcoin ledger token the
      // bank-coin dex can't hold) and only ever fed the convert-liquidity DLQ.
      await recordLiquidityActivity({
        flow: 'mallpoints_convert',
        stage: 'liquidity_settled',
        status: 'success',
        poolId: 2,
        userId: convertedUserId,
        walletAddress: address,
        amountMlcns: mlcoins,
        fiatAmount: kesValue,
        creditTxHash: credit?.transfer?.txHash,
        // Both sides of the trade, journalled. The row used to store only the
        // KES taken and the Mallcoin issued, so "how many Mallpoints left the
        // system in March" could only be back-derived by dividing the KES by
        // today's peg — wrong for every month the price moved. `mlptsRedeemed`
        // is the number the holder actually gave up, at the rate that trade ran
        // at, and it is what /api/mines/monthly and /api/mines/lifetime count.
        metadata: {
          mlptsRedeemed: pointsToConvert,
          rateKesPerMlpts: mlcoinsPerPoint ? kesValue / pointsToConvert / mlcoinsPerPoint : null,
        },
        note: 'Conversion settled; no pool-reserve change since no new fiat entered (ledger-based pool).',
      }).catch(() => {})
      const liquidityResult = { ledgerTracked: true }

      // Email the holder about the completed conversion (fire-and-forget).
      if (convertedUserId) {
        emitMlptsConversionCompleted(convertedUserId, {
          input_amount: pointsToConvert,
          output_amount: mlcoins,
          rate: `${(mlcoins / pointsToConvert).toFixed(2)} MLCNS per MLPTS`,
          conversion_reference: credit?.transfer?.txHash || 'pending',
        }).catch(() => {})
      }

      // Tamper-evident ledger: a conversion moves real value (points ->
      // minted MLCNS), so its settlement is chain-audited with the wallet
      // as actor (no req.user here — the ADR-036 signature proves ownership
      // of `address`, which is exactly the identity worth recording).
      appendAuditEvent(
        { id: String(address), role: 'wallet-holder' },
        'mallpoints_conversion_settled',
        `wallet:${address}`,
        {
          userId: convertedUserId ? String(convertedUserId) : null,
          convertedPoints: pointsToConvert,
          mallcoins: mlcoins,
          remainingPoints: availablePoints - pointsToConvert,
          creditTxHash: credit?.transfer?.txHash || null,
        }
      )

      return res.json({
        ok: true,
        convertedPoints: pointsToConvert,
        mallcoins: mlcoins,
        // A partial conversion leaves points behind on purpose, so the caller is
        // told what is left and when the next window opens rather than having to
        // re-read the balance to find out.
        remainingPoints: availablePoints - pointsToConvert,
        nextAllowedConversionAt: conversionStatus.nextAllowedConversionAt || null,
        ratio: {
          source: oracle.source,
          proposed_rate: oracle.proposedRate,
          min_rate: oracle.minRate,
          max_rate: oracle.maxRate,
          rate_scale: oracle.rateScale,
          clamped: oracle.clamped,
          mlpts_price_kes: oracle.mlptsPriceKes,
          mlcns_mid_price_kes: oracle.mlcnsMidPriceKes,
          kes_value_of_points: kesValue,
        },
        liquidity: liquidityResult,
        credit,
      })
    } catch (creditErr) {
      // Atomic rollback — restore the debited points. Uses $inc to avoid
      // racing with any other concurrent operation on this account.
      await MallPointAccount.findOneAndUpdate(
        { address },
        { $inc: { balance: pointsToConvert }, $set: { lastConversionAt: previousLastConversionAt } }
      )
      // The transaction debited User.mlpts_balance alongside MallPointAccount
      // (GATE 61 keeps the two in step); restoring only the account left mines,
      // creator-space and referral balances permanently lower than the points
      // the wallet can actually convert — silent value loss on a failed payout.
      if (convertedUserId) {
        try {
          await User.updateOne({ _id: convertedUserId }, { $inc: { mlpts_balance: pointsToConvert } })
        } catch (restoreErr) {
          logger.error('mallpoints', 'points restored on account but not on user profile', {
            userId: convertedUserId,
            address,
            points: pointsToConvert,
            error: restoreErr.message,
          })
        }
      }
      logger.warn('mallpoints', 'MLCNS credit failed; points restored', { error: creditErr.message })
      return res.status(502).json({
        error: 'The conversion could not be paid out, so nothing was converted.',
        detail: creditErr.message,
        pointsDeducted: false,
      })
    }

  } catch (e) {
    logger.error('mallpoints', { route: req.originalUrl, error: e.message || String(e) });
    res.status(500).json({ error: 'internal error' })
  }
})

// ─── MLCNS → MLPTS swap ────────────────────────────────────────────────
//
// The other side of /convert: a holder gives Mallcoin back and takes Mallpoints.
// It lives in the backend for the same reason the forward leg does — Mallpoints
// are a Mongo balance in this deployment (`MallPointAccount`, which every wallet
// screen reads), while the on-chain `x/mallpoints` store has never been written
// (`user_points` total 0, and nothing broadcasts MsgAwardPoints or
// MsgConvertToMallcoin). An on-chain reverse message would have credited a
// balance no screen reads and that could not be redeemed back. Here the Mallcoin
// moves for real — the holder signs the transfer themselves, exactly as Send
// does — and the points move where points live.
//
// Deliberately NOT gated by the conversion window. That window limits how much
// Mallpoint can be redeemed for cash-bearing Mallcoin; this direction creates no
// claim on the till, in the same way buying Mallpoints with M-Pesa is open any
// day. What limits it instead is the entry spread, which is what stops the pair
// of legs from being a free loop around a rate that moves between them.
//
// The guarantee this route makes is the settle step: the transfer is read back
// off the chain and matched against the quote (sender, pool, amount) before a
// single point is credited, and one transfer can credit one quote only.
const swapLimiter = createLimiter({ windowMs: 60 * 1000, max: 30 })

/**
 * Reuse guard for a swap signature. `false` means the exact same signature has
 * already been accepted here.
 *
 * Only the quote consumes a nonce. Settle must be callable twice on purpose — a
 * quote left at 'credit_failed' is retried with the same transaction hash — and
 * its double-execution guard is the unique txHash index, which like the signed
 * timestamp window survives Redis being unavailable.
 */
async function claimSwapNonce(signature) {
  if (process.env.TEST_MODE === 'true') return true
  const sigKey = `adr036_consumed:swap_quote:${Buffer.from(String(signature || '').slice(0, 128)).toString('base64')}`
  let rds
  try {
    const getRedis = require('../mallwallet/queue/redis')
    rds = getRedis()
    return (await rds.set(sigKey, '1', 'EX', ADR036_CONSUMED_TTL_SECONDS, 'NX')) !== null
  } catch (_) {
    // Redis down: allow through, same trade-off as /convert.
    return true
  } finally {
    if (rds) rds.quit().catch(() => {})
  }
}

/**
 * Checks the ADR-036 signature a swap call carries. `mlcns` is the value the
 * caller signed, verbatim — the quote prices `Number(mlcns)` but verifies the
 * text as sent, so a form field reading "10.50" is checked against "10.50".
 * Returns a response body on failure, or null when the caller owns the wallet.
 */
function swapSignatureFailure(req, mlcns) {
  const { address, timestamp, pubKey, signature } = req.body || {}
  if (!address) return { status: 400, body: { error: 'missing address' } }
  if (!timestamp || !pubKey || !signature) {
    return { status: 401, body: { error: 'a wallet signature is required to swap Mallcoin for this address' } }
  }
  const signedAtMs = Date.parse(timestamp)
  if (!Number.isFinite(signedAtMs) || Math.abs(Date.now() - signedAtMs) > CONVERT_SIGNATURE_MAX_AGE_MS) {
    return { status: 401, body: { error: 'signature expired — please try again' } }
  }
  if (!verifySwapSignature({
    address,
    timestamp,
    mlcns,
    pubKeyBase64: pubKey,
    signatureBase64: signature,
    addressPrefix: config.chain.prefix,
  })) {
    return { status: 401, body: { error: 'invalid signature — unable to verify you control this wallet' } }
  }
  return null
}

// GET /api/mallpoints/swap/status — price, limits and pool availability without
// writing anything, so a screen can show the swap state on load and on poll.
router.get('/swap/status', async (req, res) => {
  try {
    const status = await swapStatus({ address: req.query.address })
    return res.json({ ok: true, quote_ttl_ms: QUOTE_TTL_MS, ...status })
  } catch (e) {
    logger.error('mallpoints', { route: req.originalUrl, error: e.message || String(e) })
    return res.status(500).json({ error: 'internal error' })
  }
})

// POST /api/mallpoints/swap/quote — body { address, timestamp, pubKey, signature, mlcns }
router.post('/swap/quote', swapLimiter, async (req, res) => {
  try {
    const { address, mlcns } = req.body || {}
    const failure = swapSignatureFailure(req, mlcns)
    if (failure) return res.status(failure.status).json(failure.body)
    // Asked before the nonce is spent, so an account that cannot settle is not
    // left holding a quote it will be refused at the broadcast step.
    try {
      await requireVerifiedWalletOwner(address)
    } catch (error) {
      if (error.code !== 'kyc_verification_required') throw error
      return res.status(error.status).json({ error: error.code, message: error.message, details: error.details })
    }
    if (!(await claimSwapNonce(req.body?.signature))) {
      return res.status(401).json({ error: 'signature already used — please sign a fresh message' })
    }

    const quote = await quoteSwapToPoints({ address, mlcns })
    return res.json({ ok: true, ...quote })
  } catch (e) {
    if (e && Number.isInteger(e.status)) {
      return res.status(e.status).json({ error: e.message, ...(e.code ? { code: e.code } : {}) })
    }
    logger.error('mallpoints', { route: req.originalUrl, error: e.message || String(e) })
    return res.status(500).json({ error: 'internal error' })
  }
})

// POST /api/mallpoints/swap/settle — body { swapId, txHash, address, timestamp,
// pubKey, signature }, where the signature covers the quote's
// `mlcns_for_signature`. Safe to call again with the same hash if the credit
// failed the first time; never credits twice for one transfer.
router.post('/swap/settle', swapLimiter, async (req, res) => {
  try {
    const { swapId, txHash, address } = req.body || {}
    const row = await MallcoinSwap.findById(swapId).catch(() => null)
    if (!row) return res.status(404).json({ error: 'That swap quote does not exist', code: 'swap_not_found' })

    const failure = swapSignatureFailure(req, row.mlcns)
    if (failure) return res.status(failure.status).json(failure.body)

    // Same rule as /convert: the MLCNS leg is spent, so the holder of the
    // receiving wallet has to be a verified account.
    try {
      await requireVerifiedWalletOwner(row.address)
    } catch (error) {
      if (error.code !== 'kyc_verification_required') throw error
      return res.status(error.status).json({ error: error.code, message: error.message, details: error.details })
    }

    const result = await settleSwapToPoints({ swapId, txHash, address: row.address })
    return res.json(result)
  } catch (e) {
    if (e && Number.isInteger(e.status)) {
      return res.status(e.status).json({
        error: e.message,
        code: e.code,
        ...(e.recoverable ? { recoverable: true } : {}),
      })
    }
    logger.error('mallpoints', { route: req.originalUrl, error: e.message || String(e) })
    return res.status(500).json({ error: 'internal error' })
  }
})

// GET /api/mallpoints/swap/records/:address — the holder's own swap history.
router.get('/swap/records/:address', async (req, res) => {
  try {
    const { address } = req.params
    if (!address || !/^mall1[a-z0-9]+$/.test(address)) {
      return res.status(400).json({ error: 'invalid address' })
    }
    return res.json({ ok: true, ...(await swapHistory({ address, limit: req.query.limit })) })
  } catch (e) {
    logger.error('mallpoints', { route: req.originalUrl, error: e.message || String(e) })
    return res.status(500).json({ error: 'internal error' })
  }
})

module.exports = router
