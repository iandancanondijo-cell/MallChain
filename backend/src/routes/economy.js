const express = require('express')
const router = express.Router()
const logger = require('../utils/logger')
const axios = require('axios')
const { getMarketPrice } = require('../services/mallcoinService')
const { normalizeMarketPrice } = require('../services/marketPriceContract')
const { getDynamicConversionRate } = require('../services/conversionRateOracle')
const { getMallpointPriceKes } = require('../services/economyConstants')
const { getPoolReserveState, getAllTimeReceipts } = require('../services/poolReserveService')
const { getChainUserPoints, mergePoints } = require('../services/mallpointsService')
const MallPointAccount = require('../models/MallPointAccount')

const CHAIN_REST = process.env.CHAIN_REST || 'http://localhost:1317'
const TOTAL_SUPPLY = 670000000

// The mlcoin module keeps every coin amount in BASE units (1 MLCNS = 1e6), the
// same denomination wallet balances are read in — which is why every balance
// below is divided by 1e6. EmittedTotal/BurnedTotal accumulate in those same
// base units (x/mlcoin/keeper/mint.go adds the mint amount directly), so they
// need the same conversion before they can be compared with, or shown next to,
// the display-unit figures this file publishes (TOTAL_SUPPLY, TOTAL_AVAILABLE,
// the phased monthly caps). Without it the economics screens overstated
// emitted/burned by a million times, the emission bar could exceed 100%, and
// "months remaining" read 0 because a base-unit emitted figure always dwarfed
// the display-unit schedule it was subtracted from.
const MICRO_UNITS_PER_MLCNS = 1_000_000
function toDisplayUnits(value) {
  if (value === undefined || value === null || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n / MICRO_UNITS_PER_MLCNS : null
}

// Actual treasury wallet addresses (bech32 mall1 format) + locked status
const WALLET_ADDRESSES = {
  founder: 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg',
  afa: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6',
  orthopharm: 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f',
  team: 'mall1fgfc4hdtsdy59jqgswu3d4jpvnx6cn8zxewqa5'
}

const WALLET_STATUS = {
  founder: 'locked',
  afa: 'unlocked',
  orthopharm: 'unlocked',
  team: 'unlocked'
}

const PHASE_MONTHS = 36
const INITIAL_MONTHLY = 3000000
const TOTAL_AVAILABLE = 415500000
const LAUNCH_YEAR = 2026
const LAUNCH_MONTH = 1

// `getEmissionPhase` / `getMonthlyEmission` used to live here as a five-row
// lookup table. Both are replaced by `phaseFromMonth` / `monthlyFromSchedule`
// below, which mirror the chain's formula instead of approximating it — see the
// note above them.

function getCurrentMonthNumber(now = new Date()) {
  const year = now.getUTCFullYear()
  const month = now.getUTCMonth() + 1
  const monthsSinceLaunch = (year - LAUNCH_YEAR) * 12 + (month - LAUNCH_MONTH)
  return Math.max(1, monthsSinceLaunch + 1)
}

// ---------------------------------------------------------------- emissions --
//
// `x/mlcoin` owns the emission schedule; everything below is a *reader* of it,
// never a second authority. That distinction is the reason this section exists:
// the schedule used to be re-implemented here from a launch-date month number,
// which meant the economics screens and the chain could disagree forever and
// nothing would notice. Three concrete divergences, all of them silent:
//
//   • The chain counts months from `EmissionMonthAnchor` (the calendar month of
//     its first emission tick, end_blocker.go:453) while this file counted from
//     LAUNCH_YEAR/LAUNCH_MONTH. Same formula, different input, different phase.
//   • The chain halves without stopping (`3_000_000 >> (month-1)/36`,
//     types/genesis.go:20); the local table stopped at 187,500 forever, so from
//     month 181 the published cap was exactly double the enforced one.
//   • The chain divides the monthly cap by the real `DaysInMonth`
//     (end_blocker.go:470); this file divided by 30, so the published daily
//     limit was 3.4% short in a 31-day month and 7% long in February.
//
// And the figure the supply bar was built from was the worst of them:
// `EmittedTotal` is a MONTHLY counter — `updateEmissionSchedule` resets it to 0
// on every month roll (end_blocker.go:495) — and it was being subtracted from a
// lifetime budget of 415,500,000. Whatever the bar said, it was not "how much
// has been emitted".
//
// So: read the chain's own numbers, use the local schedule only as a fallback
// when the chain is not readable, and say which one produced what is on screen.
// When even the fallback cannot answer (a lifetime total cannot be derived from
// a monthly counter), publish `null` with a reason rather than a plausible
// number — the screens render that as "not readable", and an unreadable figure
// is recoverable while a wrong one is trusted.

/**
 * The chain's halving schedule, stated the way the chain states it.
 * Mirrors `types.GetMonthlyEmission` exactly: 3,000,000 MLCNS a month, halved
 * every 36 months, with no floor and no last phase.
 */
function monthlyFromSchedule(monthNumber) {
  const month = Math.max(1, Number(monthNumber) || 1)
  return Math.floor(INITIAL_MONTHLY / Math.pow(2, Math.floor((month - 1) / PHASE_MONTHS)))
}

function phaseFromMonth(monthNumber) {
  return Math.floor((Math.max(1, Number(monthNumber) || 1) - 1) / PHASE_MONTHS) + 1
}

/** Days in the month `date` falls in, UTC — the same input DaysInMonth takes on-chain. */
function daysInMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
}

// EmissionState keeps its caps in base units (1e6 per MLCNS) since the
// denomination fix, because MintToWallet compares a mint amount against
// DailyLimit directly and a display-unit cap made every mint above 0.1 MLCNS
// fail. Older nodes stored DISPLAY units. Magnitude alone works only while a
// base-unit cap is larger than the phase-1 display ceiling; after enough
// halvings it becomes ambiguous. When the chain supplied its current month,
// compare the SCHEDULE PHASE each interpretation implies. This also keeps a
// stale pre-fix cap readable: 3,000,000 at month 40 is the old phase-1 display
// cap, not a base-unit cap of 3 MLCNS from phase 21.
const DISPLAY_SCALE_CEILING = INITIAL_MONTHLY

function phaseForMonthlyCap(cap) {
  if (!Number.isFinite(cap) || cap <= 0) return null
  return Math.floor(Math.log2(INITIAL_MONTHLY / cap)) + 1
}

function toMlcnFromCap(raw, expectedMonthly = null) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  if (Number.isFinite(expectedMonthly) && expectedMonthly > 0) {
    const currentPhase = phaseForMonthlyCap(expectedMonthly)
    const displayPhaseDistance = Math.abs(phaseForMonthlyCap(n) - currentPhase)
    const basePhaseDistance = Math.abs(phaseForMonthlyCap(n / MICRO_UNITS_PER_MLCNS) - currentPhase)
    if (displayPhaseDistance !== basePhaseDistance) {
      return basePhaseDistance < displayPhaseDistance ? n / MICRO_UNITS_PER_MLCNS : n
    }
    // A non-schedule value can sit equally far from both phases. In that tie,
    // prefer the interpretation numerically closer to the expected cap.
    const displayDistance = Math.abs(n - expectedMonthly) / expectedMonthly
    const baseDistance = Math.abs((n / MICRO_UNITS_PER_MLCNS) - expectedMonthly) / expectedMonthly
    return baseDistance < displayDistance ? n / MICRO_UNITS_PER_MLCNS : n
  }
  return n > DISPLAY_SCALE_CEILING ? n / MICRO_UNITS_PER_MLCNS : n
}

function numField(state, snake, camel) {
  const raw = state?.[snake] ?? state?.[camel]
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

// A successful HTTP status is not enough: gateways can answer with {}, or with
// an error envelope that has no EmissionState fields. Only a readable numeric
// field makes this a chain reading; otherwise the schedule fallback must say so.
function hasEmissionStateFigure(state) {
  if (!state || typeof state !== 'object') return false
  const fields = [
    ['total_supply', 'totalSupply'],
    ['circulating', 'circulating'],
    ['monthly_cap', 'monthlyCap'],
    ['daily_limit', 'dailyLimit'],
    ['current_month', 'currentMonth'],
    ['current_day', 'currentDay'],
    ['emitted_total', 'emittedTotal'],
    ['burned_total', 'burnedTotal'],
    ['burn_rate_bps', 'burnRateBps'],
  ]
  return fields.some(([snake, camel]) => numField(state, snake, camel) !== null)
}

/**
 * One read of the chain's `emission_state`, everything the economics screens
 * publish from it. `onChainEmission` is the raw REST body (snake_case from the
 * proto, or camelCase depending on the gateway's marshaler, and uint64 arrives
 * as a string).
 *
 * `basis` says where the figures came from: 'chain' when the node answered, so
 * these are the caps the chain is enforcing, and 'schedule' when it did not and
 * this process derived them from the calendar — with `unavailableReason`
 * stating why. Nothing here moves money or writes state.
 */
function emissionFacts(onChainEmission, now = new Date(), readError = null) {
  const chainReadable = hasEmissionStateFigure(onChainEmission)
  const scheduleMonth = chainReadable ? numField(onChainEmission, 'current_month', 'currentMonth') : null
  const month = scheduleMonth ?? getCurrentMonthNumber(now)
  const days = daysInMonth(now)
  const fallbackReason = onChainEmission && typeof onChainEmission === 'object' && Object.keys(onChainEmission).length > 0
    ? 'the node returned no readable emission_state fields'
    : 'the node did not answer /tmp/marketplace/mlcoin/v1/emission_state'

  // The caps: trust the chain's stored value, and reconcile it against the
  // schedule the chain's own month number implies. A disagreement is worth
  // reporting rather than silently preferring either one: it means the tick has
  // not run in this calendar month, the anchor differs from what was expected,
  // or the node is older than the denomination fix.
  const expectedMonthly = monthlyFromSchedule(month)
  const expectedDaily = Math.floor(expectedMonthly / days)
  const chainMonthly = chainReadable ? toMlcnFromCap(numField(onChainEmission, 'monthly_cap', 'monthlyCap'), expectedMonthly) : null
  const chainDaily = chainReadable ? toMlcnFromCap(numField(onChainEmission, 'daily_limit', 'dailyLimit'), expectedDaily) : null
  const capsDisagree = chainMonthly !== null && Math.abs(chainMonthly - expectedMonthly) > 1

  const totalSupplyRaw = chainReadable ? numField(onChainEmission, 'total_supply', 'totalSupply') : null
  const circulatingRaw = chainReadable ? numField(onChainEmission, 'circulating', 'circulating') : null
  // Same scale problem as the caps, different magnitude: supply is stored in
  // base units by every version of the binary, so it is always divided.
  const totalSupplyMlcn = totalSupplyRaw !== null ? totalSupplyRaw / MICRO_UNITS_PER_MLCNS : TOTAL_SUPPLY
  const circulatingMlcn = circulatingRaw !== null ? circulatingRaw / MICRO_UNITS_PER_MLCNS : null

  const monthlyCapMlcn = chainMonthly ?? expectedMonthly
  // Issuable headroom is the only honest reading of "what is left in the
  // schedule": the chain's own ceiling minus what it has already put into
  // circulation. Sells and burns lower `circulating` again, so this is
  // "supply that could still be minted", not "supply not yet emitted" — the
  // distinction `EmittedTotal`'s monthly reset made impossible to see.
  const issuableHeadroom = circulatingMlcn === null ? null : Math.max(0, totalSupplyMlcn - circulatingMlcn)

  return {
    basis: chainReadable ? 'chain' : 'schedule',
    unavailableReason: chainReadable ? null : (readError || fallbackReason),
    month: Math.max(1, Math.round(month)),
    monthSource: scheduleMonth !== null ? 'chain anchor' : 'calendar since launch',
    phase: phaseFromMonth(month),
    daysInMonth: days,
    monthlyCapMlcn,
    dailyLimitMlcn: chainDaily ?? expectedDaily,
    scheduleExpectedMonthlyMlcn: expectedMonthly,
    capsDisagree,
    totalSupplyMlcn,
    circulatingMlcn,
    issuableHeadroomMlcn: issuableHeadroom,
    // Lifetime figures the chain keeps: BurnedTotal only ever increases.
    emittedThisMonthMlcn: chainReadable
      ? toDisplayUnits(numField(onChainEmission, 'emitted_total', 'emittedTotal'))
      : null,
    burnedLifetimeMlcn: chainReadable
      ? toDisplayUnits(numField(onChainEmission, 'burned_total', 'burnedTotal'))
      : null,
    burnRateBps: chainReadable
      ? (numField(onChainEmission, 'burn_rate_bps', 'burnRateBps') ?? 100)
      : 100,
  }
}

/** The phase table, generated from the same function that governs the chain. */
function scheduleTable(rows = 6) {
  const out = []
  let cumulative = 0
  for (let phase = 1; phase <= rows; phase += 1) {
    const firstMonth = (phase - 1) * PHASE_MONTHS + 1
    const lastMonth = phase * PHASE_MONTHS
    const monthly = monthlyFromSchedule(firstMonth)
    cumulative += monthly * PHASE_MONTHS
    out.push({
      phase,
      months: phase === rows ? `${firstMonth}+` : `${firstMonth}-${lastMonth}`,
      monthly: monthly.toLocaleString('en-US'),
      cumulative: cumulative.toLocaleString('en-US'),
    })
  }
  return out
}

// The wallets reported here are a fixed, named set, so each address is queried
// directly instead of scanning the wallet_balance list.
//
// The list scan looked correct while the chain held six wallets and was wrong
// in two ways as soon as it grew: grpc-gateway answers with one page (100 rows
// by default) and every holder gets a WalletBalance record, so past ~100 holders
// these named addresses could fall off page 1; and a wallet that never appeared
// in the scan was simply absent from the response rather than reported as
// unreadable, so callers could not tell "the chain says zero" from "we stopped
// looking" — which is how a tokenomics panel quietly shows fewer wallets than the
// list above names. /economy/track below already paginates for the same reason.
//
// 404 ("key not found") is the chain's own answer for a wallet holding nothing,
// so it maps to 0 and not null. null is reserved for a request that never got
// an answer at all — timeout, unreachable node, circuit open.
async function fetchWalletBalances() {
  const base = CHAIN_REST.replace(/\/$/, '')
  const results = await Promise.all(
    Object.entries(WALLET_ADDRESSES).map(async ([key, address]) => {
      const wallet = { address, balance: null, locked: WALLET_STATUS[key] || 'unlocked' }
      try {
        const response = await axios.get(`${base}/tmp/marketplace/mlcoin/v1/wallet_balance/${address}`, { timeout: 2000 })
        const wb = response.data?.wallet_balance || {}
        const rawBalance = typeof wb.balance === 'string' ? Number(wb.balance) : Number(wb.balance || 0)
        wallet.balance = rawBalance / 1000000
        logger.info('economy', `Read ${key}: ${address} = ${wallet.balance} MLCNS (${wallet.locked})`)
      } catch (e) {
        if (e.response && e.response.status === 404) {
          wallet.balance = 0
          logger.info('economy', `${key} (${address}) has no WalletBalance record on chain — holding 0`)
        } else {
          logger.warn('economy', `Balance unreadable for ${key} (${address}): ${e.message}`)
        }
      }
      return [key, wallet]
    })
  )
  return Object.fromEntries(results)
}

router.get('/wallets', async (req, res) => {
  try {
    const balances = await fetchWalletBalances()
    return res.json({ success: true, wallets: balances })
  } catch (e) {
    logger.error('economy', { route: req.originalUrl, error: e.message || String(e) });
    return res.status(500).json({ success: false, error: 'internal error' })
  }
})

router.get('/state', async (req, res) => {
  try {
    const now = new Date()

    let onChainEmission = null
    let chainReadError = null
    try {
      const url = `${CHAIN_REST.replace(/\/$/, '')}/tmp/marketplace/mlcoin/v1/emission_state`
      const response = await axios.get(url, { timeout: 3000 })
      onChainEmission = response.data?.emission_state || response.data || null
    } catch (e) { chainReadError = e.message || String(e) }

    const market = await getMarketPrice()
    const marketPrice = { ...market, ...normalizeMarketPrice(market) }
    const mlcnsPriceKes = marketPrice.buyPriceKes
    const pointPriceKes = getMallpointPriceKes()

    // Live MLPTS→MLCNS conversion from the fiat-pegged oracle (tracks the on-chain
    // price each block, clamped to on-chain bounds). Replaces the old hardcoded
    // "1 MP = 3.2 MLCNS" that silently drifted out of sync with the real rate.
    let conversion = null
    try {
      const oracleRate = await getDynamicConversionRate()
      conversion = {
        valueRatio: oracleRate.proposedRate / oracleRate.rateScale,
        mlcnsMidPriceKes: oracleRate.mlcnsMidPriceKes,
        source: oracleRate.source,
        clamped: oracleRate.clamped,
      }
    } catch (e) { /* oracle unavailable — response signals live:false */ }

    const facts = emissionFacts(onChainEmission, now, chainReadError)
    // burn_rate_bps is a basis-point ratio, not a coin amount — it stays raw.
    const emittedTotal = facts.emittedThisMonthMlcn
    const burnedTotal = facts.burnedLifetimeMlcn
    const burnRateBps = facts.burnRateBps

    // Both countdowns are now derived from what the chain says it has left to
    // issue, not from a lifetime budget minus a monthly counter. `null` means
    // this process could not know, and the screens say so.
    const remainingInSchedule = facts.issuableHeadroomMlcn
    const monthsRemaining = remainingInSchedule === null || facts.monthlyCapMlcn <= 0
      ? null
      : Math.ceil(remainingInSchedule / facts.monthlyCapMlcn)

    let userBalances = null
    const authHeader = req.headers.authorization
    if (authHeader?.startsWith('Bearer ')) {
      try {
        const token = authHeader.slice(7)
        const jwt = require('jsonwebtoken')
        const decoded = jwt.decode(token)
        const address = decoded?.address

        if (address) {
          const mpRes = await axios.get(`${CHAIN_REST.replace(/\/$/, '')}/tmp/marketplace/mallpoints/v1/user_points/${address}`, { timeout: 2000 }).catch(() => ({}))
          const mallpoints = Number(mpRes.data?.user_points?.points || mpRes.data?.userPoints?.Points || 0)

          const mlRes = await axios.get(`${CHAIN_REST.replace(/\/$/, '')}/tmp/marketplace/mlcoin/v1/wallet_balance/${address}`, { timeout: 2000 }).catch(() => ({}))
          const wb = mlRes.data?.wallet_balance || mlRes.data?.WalletBalance || {}
          const mlcnsBalance = wb.balance ? Number(wb.balance) / 1000000 : 0

          userBalances = {
            address,
            mlcns: mlcnsBalance,
            mallpoints: mallpoints,
            mlcnsPriceKes,
            totalKesValue: mlcnsBalance * mlcnsPriceKes + mallpoints * pointPriceKes,
            valueRatio: conversion ? conversion.valueRatio : (pointPriceKes / mlcnsPriceKes)
          }
        }
      } catch (e) { /* chain query unavailable — fallback used */ }
    }

    const walletBalances = await fetchWalletBalances().catch(() => null)

    return res.json({
      success: true,
      mlcnsPriceKes,
      market: marketPrice,
      pointPriceKes,
      emission: {
        currentMonth: facts.month,
        phase: facts.phase,
        monthlyCap: facts.monthlyCapMlcn,
        dailyLimit: Math.floor(facts.dailyLimitMlcn),
        totalAvailable: TOTAL_AVAILABLE,
        totalSupply: facts.totalSupplyMlcn,
        circulating: facts.circulatingMlcn,
        emittedTotal,
        // What `emittedTotal` actually counts: the chain resets EmittedTotal on
        // every month roll, so this is this month's issuance and never a
        // lifetime figure. The label travels with the number because the bar
        // that used to consume it had no other way to find out.
        emittedTotalScope: 'this month',
        burnedTotal,
        burnRatePercent: (burnRateBps / 100).toFixed(1),
        remainingInSchedule,
        monthsRemaining,
        // Provenance, published rather than implied: 'chain' means the node
        // answered and these are its own enforced numbers; 'schedule' means the
        // chain was unreadable and the calendar-derived fallback is on screen.
        basis: facts.basis,
        unavailableReason: facts.unavailableReason,
        monthSource: facts.monthSource,
        daysInMonth: facts.daysInMonth,
        // The chain's stored cap disagrees with what its own month number
        // implies — a tick that has not run, or a node older than the
        // denomination fix. Worth a line on the panel, not a silent preference.
        capsDisagree: facts.capsDisagree,
      },
      schedule: {
        phaseMonths: PHASE_MONTHS,
        // Generated from the same halving the chain applies, so the table can
        // no longer stop at a phase the schedule has moved past.
        phases: scheduleTable(),
        beyondTable: 'the cap keeps halving every ' + PHASE_MONTHS + ' months; the rows shown stop at phase 6',
      },
      conversion: {
        badgeHolders: '15th of each month',
        nonBadge: 'December 27th only',
        rate: conversion ? `1 MP ≈ ${conversion.valueRatio.toFixed(2)} MLCNS` : '1 MP = 3.2 MLCNS',
        valueRatio: conversion ? conversion.valueRatio : 3.2,
        live: !!conversion,
        source: conversion ? conversion.source : 'fallback',
        clamped: conversion ? conversion.clamped : false,
      },
      wallets: walletBalances,
      user: userBalances,
      timestamp: now.toISOString()
    })
  } catch (e) {
    logger.error('economy', { route: req.originalUrl, error: e.message || String(e) });
    return res.status(500).json({ success: false, error: 'internal error' })
  }
})

router.get('/chain-state', async (req, res) => {
  try {
    const url = `${CHAIN_REST.replace(/\/$/, '')}/tmp/marketplace/mlcoin/v1/emission_state`
    const response = await axios.get(url, { timeout: 3000 })
    return res.json({ success: true, emission_state: response.data?.emission_state || response.data })
  } catch (e) {
    // The fallback used to publish `circulating: 415500000`, which no reader
    // could tell apart from a chain reading — and it was not one in either
    // direction: that figure is the schedule's budget, not what is in
    // circulation, and when the node did not answer this process cannot know
    // what is in circulation at all. So the fallback now states what it can
    // derive (the schedule for the calendar month it is running in) and nulls
    // what it cannot, with `basis` saying which of the two the caller is looking
    // at. Same base-unit denomination as the real emission_state so a consumer
    // that reads one field does not have to special-case the other.
    const facts = emissionFacts(null, new Date(), e.message || String(e))
    return res.json({
      success: true,
      emission_state: null,
      error: 'Could not fetch on-chain state',
      detail: e.message || String(e),
      basis: 'derived schedule — not a chain reading',
      fallback: {
        total_supply: facts.totalSupplyMlcn * MICRO_UNITS_PER_MLCNS,
        circulating: null,
        monthly_cap: facts.monthlyCapMlcn * MICRO_UNITS_PER_MLCNS,
        daily_limit: Math.floor(facts.dailyLimitMlcn) * MICRO_UNITS_PER_MLCNS,
        current_month: facts.month,
        burned_total: null,
        burn_rate_bps: facts.burnRateBps,
      },
    })
  }
})

router.get('/user/:address', async (req, res) => {
  try {
    const { address } = req.params
    if (!address) return res.status(400).json({ error: 'Address required' })

    // The cap this wallet's mints are being measured against, from the same
    // halving the chain enforces — not the five-row table this file used to
    // keep, which overstated it by 2x from month 181 onward.
    const monthlyEmission = monthlyFromSchedule(getCurrentMonthNumber())
    const market = await getMarketPrice()
    const marketPrice = { ...market, ...normalizeMarketPrice(market) }
    const mlcnsPriceKes = marketPrice.buyPriceKes

    // Mallpoints must be merged the same way the wallet page merges them:
    // chain points plus the off-chain MallPointAccount balance. Reading only
    // the chain (and swallowing its errors) reported 0 for any wallet whose
    // points live in Mongo or while chain REST is slow — the exact bug this
    // endpoint had.
    const [acc, chain] = await Promise.all([
      MallPointAccount.findOne({ address }).lean().catch(() => null),
      getChainUserPoints(address),
    ])
    const mergedPoints = mergePoints({ chain, dbBalance: acc ? acc.balance : 0 })
    const mallpoints = mergedPoints.balance

    const mlRes = await axios.get(`${CHAIN_REST.replace(/\/$/, '')}/tmp/marketplace/mlcoin/v1/wallet_balance/${address}`, { timeout: 3000 }).catch(() => ({}))
    const wb = mlRes.data?.wallet_balance || mlRes.data?.WalletBalance || {}
    const mlcnsBalance = wb.balance ? Number(wb.balance) / 1000000 : 0

    const mallpointPriceKes = getMallpointPriceKes()
    return res.json({
      success: true,
      address,
      mlcns: mlcnsBalance,
      mallpoints,
      mallpointsSources: mergedPoints.sources,
      mlcnsPriceKes,
      market: marketPrice,
      monthlyEmissionCap: monthlyEmission,
      estimatedKesValue: mlcnsBalance * mlcnsPriceKes + mallpoints * mallpointPriceKes,
      valueRatio: 3.2
    })
  } catch (e) {
    logger.error('economy', { route: req.originalUrl, error: e.message || String(e) });
    return res.status(500).json({ success: false, error: 'internal error' })
  }
})

// ── Track Economics ──────────────────────────────────────────────────────────
// Aggregates on-chain supply breakdown, wallet count, and liquidity pool value
// for the "Track Economics" panel on the Economy page.
router.get('/track', async (req, res) => {
  try {
    const base = CHAIN_REST.replace(/\/$/, '')

    // 1. Fetch ALL wallet balances from chain (paginated) to compute held supply + wallet count
    let allWallets = []
    let paginationNext = ''
    let page = 1
    const maxPages = 50 // safety cap
    try {
      while (page <= maxPages) {
        const url = `${base}/tmp/marketplace/mlcoin/v1/wallet_balance`
        const params = { 'pagination.limit': 100 }
        if (paginationNext) params['pagination.key'] = paginationNext
        const resp = await axios.get(url, { params, timeout: 5000 })
        const list = resp.data?.wallet_balance || []
        allWallets = allWallets.concat(list)
        const nextKey = resp.data?.pagination?.next_key
        if (!nextKey || list.length === 0) break
        paginationNext = nextKey
        page++
      }
      logger.info('economy', `track: fetched ${allWallets.length} wallets across ${page} page(s)`)
    } catch (e) {
      logger.warn('economy', `track: wallet pagination error: ${e.message}`)
    }

    const totalWallets = allWallets.length
    const heldByWallets = allWallets.reduce((sum, w) => {
      const raw = typeof w.balance === 'string' ? Number(w.balance) : (w.balance || 0)
      return sum + raw
    }, 0) / 1000000 // convert from micro to display units

    // 2. Emission state for burned total
    //    Chain-side counters are base units (see toDisplayUnits above); the
    //    frontend renders these straight into the supply bar, so they have to
    //    be display units here too or the bar silently caps at 100% of a
    //    million-fold overshoot.
    //
    //    The bar itself moved off `emittedTotal` and onto `circulating` —
    //    EmittedTotal is reset every month, so as a share of lifetime supply it
    //    was never measuring what the label claimed. `emittedTotal` is still
    //    published, now with `emittedTotalScope` so a reader can tell what it
    //    counts, and `emissionBasis` so a reader can tell whether any of it came
    //    from the node or from this process's own calendar.
    let facts
    try {
      const resp = await axios.get(`${base}/tmp/marketplace/mlcoin/v1/emission_state`, { timeout: 3000 })
      facts = emissionFacts(resp.data?.emission_state || resp.data || null, new Date(), null)
    } catch (e) {
      facts = emissionFacts(null, new Date(), e.message || String(e))
    }
    // A failed chain read is not zero issuance or zero burns. Keep the unknown
    // values null so the screen can say "unavailable" instead of drawing a
    // plausible-looking empty progress bar.
    const emittedTotal = facts.emittedThisMonthMlcn
    const burnedTotal = facts.burnedLifetimeMlcn

    // 3. Market price for liquidity valuation
    const market = await getMarketPrice()
    const marketPrice = { ...market, ...normalizeMarketPrice(market) }
    const mlcnsPriceKes = marketPrice.buyPriceKes

    // 4. The liquidity pool and the all-time money view, read from the same
    //    net-margin ledger every gate uses (services/poolReserveService.js)
    //    rather than a self-HTTP hop to /api/liquidity/pools — that hop cost
    //    a request against this server's own rate limiter and could only ever
    //    show the gross figure. When no pool wallet is configured the ledger
    //    IS the pool, so there is nothing else to reconcile it against; if the
    //    ledger itself is unreadable the panel says so instead of showing 0.
    let liquidityPool = null
    let liquidityPoolKes = 0
    let receipts = null
    let poolUnavailable = false
    try {
      const [state, allTime] = await Promise.all([
        getPoolReserveState(),
        getAllTimeReceipts(),
      ])
      receipts = allTime
      liquidityPoolKes = state.availableKes
      liquidityPool = {
        name: 'MLCN/KES',
        tvlKes: state.availableKes,
        reserve0: state.inflowMlcns,
        // NET: what the pool actually holds after every payout it has funded.
        reserve1: state.availableKes,
        // GROSS: every KES that has ever entered it, which is what the
        // direct-buy threshold and the pool cap are measured against.
        reserve1Gross: state.inflowKes,
        mallcoinInflowKes: state.mallcoinInflowKes,
        mallpointsInflowKes: state.mallpointsInflowKes,
        paidOutKes: state.outflowKes,
        committedPayoutsKes: state.committedKes,
        reserveFloorPct: state.reserveFloorPct,
        reserveFloorKes: state.reserveFloorKes,
        drawableKes: state.drawableKes,
        percent: state.percent,
        // The pool and the till are not the same question. Badge fees are
        // money Mallchain has received but they are not pool liquidity, so
        // they appear only in `receipts`, never above.
        badgeExcludedFromPool: true,
        computedAt: state.computedAt,
      }
    } catch (e) {
      poolUnavailable = true
      logger.warn('economy', `track: pool ledger unreadable — reporting the pool as unavailable rather than as zero: ${e.message}`)
      // Last resort: a configured pool wallet's bank balances, which are a
      // real reserve figure even when the ledger cannot be read.
      try {
        const poolAddr = process.env.POOL_ACCOUNT_ADDRESS
        if (poolAddr) {
          const bankResp = await axios.get(`${base}/cosmos/bank/v1beta1/balances/${poolAddr}`, { timeout: 3000 })
          const balances = bankResp.data?.balances || []
          const mlcoin = Number(balances.find(b => b.denom === 'mlcoin')?.amount || 0) / 1e6
          const umal = Number(balances.find(b => b.denom === 'umal')?.amount || 0) / 1e6
          liquidityPoolKes = mlcoin * mlcnsPriceKes + umal
          liquidityPool = {
            reserve0: mlcoin,
            reserve1: umal,
            tvlKes: liquidityPoolKes,
            name: 'MLCNS/KES',
            source: 'pool-wallet-bank-balances',
          }
        }
      } catch (e2) { /* no pool data available at all */ }
    }

    // 5. Compute supply breakdown. `totalSupply` is the chain's own ceiling when
    //    the node answered — the published constant is only what is left to fall
    //    back on when it did not.
    const totalSupply = facts.totalSupplyMlcn
    const unclaimedOnChain = Math.max(0, totalSupply - heldByWallets)
    const heldPercent = totalSupply > 0 ? (heldByWallets / totalSupply) * 100 : 0
    const unclaimedPercent = totalSupply > 0 ? (unclaimedOnChain / totalSupply) * 100 : 0

    return res.json({
      success: true,
      totalSupply,
      heldByWallets,
      unclaimedOnChain,
      burnedTotal,
      emittedTotal,
      // What `emittedTotal` counts. EmissionState.EmittedTotal is reset to 0 on
      // every month roll (x/mlcoin/keeper/end_blocker.go), so it is this
      // month's issuance, never a lifetime figure — which is why the supply bar
      // reads `circulating` instead.
      emittedTotalScope: 'this month',
      circulating: facts.circulatingMlcn,
      emissionBasis: facts.basis,
      emissionUnavailableReason: facts.unavailableReason,
      totalWallets,
      heldPercent: heldPercent.toFixed(2),
      unclaimedPercent: unclaimedPercent.toFixed(2),
      liquidityPool,
      liquidityPoolKes,
      // Every KES Mallchain has ever received, summed together — Mallcoin
      // buys + Mallpoints buys + badge fees. This is the economics view; the
      // pool above is the subset that can actually back a cash-out.
      receipts,
      poolUnavailable,
      mlcnsPriceKes,
      timestamp: new Date().toISOString()
    })
  } catch (e) {
    logger.error('economy', { route: req.originalUrl, error: e.message || String(e) });
    return res.status(500).json({ success: false, error: 'internal error' })
  }
})

module.exports = router
// The emission readers are exported for tests because their whole job is
// deciding which of two disagreeing sources to believe — behaviour that is
// almost invisible through the routes, since both answers render as a number.
module.exports._internals = {
  emissionFacts,
  monthlyFromSchedule,
  phaseFromMonth,
  daysInMonth,
  toMlcnFromCap,
  scheduleTable,
  getCurrentMonthNumber,
}
