/* eslint-env node */
/* global require, module, process */
/**
 * Read the on-chain activity POSITION ledger that x/mlcoin keeps
 * (backend's view of x/mlcoin/keeper/activity_position.go + supply_balance.go).
 *
 * WHY THIS EXISTS
 * ---------------
 * The chain records, per activity category (buy / sell / transfer / mint /
 * convert / burn / fee / stake / unstake / reward / other), how much has moved
 * over the lifetime of the chain and over each rolling emission month and day.
 * Until now every economics figure the product showed was reassembled from
 * Mongo documents plus `EmissionState`, which is how the two sides silently
 * drifted apart: a purchase, a cash-out or a reward mint could update one
 * component and not the others, and nothing could see it.
 *
 * This service is the chain half of that comparison. It reads the module store
 * directly over the Tendermint RPC (`/abci_query`, path `/store/mlcoin/key`)
 * because the position records are stored with a JSON value codec and have no
 * grpc-gateway route — there is no protobuf message for them, which is exactly
 * why they were added as plain JSON in the first place (see the storage note
 * at the top of activity_position.go). The value comes back base64-encoded and
 * decodes to the Go struct's JSON tags, so a reader can verify the raw state
 * with curl and get the identical answer.
 *
 * HONESTY RULES
 * -------------
 * Nothing here fabricates a number when the chain cannot be read. Every return
 * carries `available` plus a `reason`, and callers that publish figures must
 * pass that through: a zero position and an unreachable chain are different
 * facts, and showing one as the other is how a monitoring screen hides an
 * outage. `lastError` is kept after a failure precisely so the health endpoint
 * can say "the last read failed, at this time, with this error".
 */
const { config } = require('../config');
const chainClient = require('../utils/chainClient');
const logger = require('../utils/logger');

const RPC = String(config.chain.rpc || 'http://127.0.0.1:26657').replace(/\/$/, '');
const REST = String(config.chain.rest || 'http://127.0.0.1:1317').replace(/\/$/, '');

// The mlcoin module store, addressed the way every Cosmos SDK module store is:
// path `/store/<module>/key` with the raw store key as `data`.
const STORE_KEY_PATH = '/store/mlcoin/key';

// Key prefixes, copied from x/mlcoin/types/keys.go. They are the literal bytes
// written to the store, so a rename there must be matched here — and a stale
// prefix here fails loudly (no such key) rather than quietly returning zeroes.
const PREFIX = {
  positions: 'activityPosition/value/',
  supplyBaseline: 'supplyBaseline/value/',
  conversionWindow: 'conversionWindow/value/',
  intervals: 'p_mlcoin_intervals',
  emissionAnchor: 'p_mlcoin_emission_anchor',
  emissionState: 'emissionState/value/',
  feesAccumulated: 'feesAccumulated/value/',
};

// The categories normalizePositionCategory() can produce
// (x/mlcoin/keeper/activity_position.go). Listed here so a reader can tell
// "this activity has never settled" (absent from the store) apart from
// "the store returned something we do not recognise" (an unknown key, which is
// reported rather than dropped).
const CATEGORIES = [
  'buy', 'sell', 'transfer', 'mint', 'convert', 'burn',
  'fee', 'stake', 'unstake', 'reward', 'other',
];

// MLCNS amounts live in base units (1 MLCNS = 1e6), the same denomination
// WalletBalance is kept in. KES amounts live in CENTS (62 == KES 0.62) — the
// convention MsgSellMallcoin/MsgBuyMallcoin use throughout x/mlcoin.
const MLCNS_BASE_UNITS = 1_000_000;
const KES_CENTS_PER_KES = 100;

// Largest lifetime figure this could ever hold: 670,000,000 MLCNS of total
// supply is 6.7e14 base units, and Number is exact to 9.007e15 (2^53). Every
// conversion below therefore stays in plain Numbers rather than BigInt, with a
// guard so a corrupt record can only ever be reported, never silently rounded
// into a plausible-looking total.
const SAFE_INTEGER_CAP = Number.MAX_SAFE_INTEGER;

function toNumber(raw, field) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`unreadable ${field}: ${raw}`);
  }
  if (n > SAFE_INTEGER_CAP) {
    throw new Error(`${field} exceeds the exact-integer range (${n}); refusing to total it`);
  }
  return n;
}

function hexKey(key) {
  return `0x${Buffer.from(String(key), 'utf8').toString('hex')}`;
}

function decodeBase64Json(value, label) {
  if (!value) return null;
  const text = Buffer.from(String(value), 'base64').toString('utf8');
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${label} is not the JSON this reader expects: ${err.message} — got ${text.slice(0, 120)}`);
  }
}

/**
 * One `/abci_query`. Returns a discriminated result instead of throwing, so a
 * missing key (the normal case for an activity that has never settled, and for
 * every one of them before the position binary is deployed) is a fact the
 * caller can branch on rather than an exception to catch.
 */
async function abciQuery(key, { withPrefix = false, height = 0 } = {}) {
  const params = {
    path: STORE_KEY_PATH,
    data: hexKey(key),
    height: height || 0,
    prove: false,
  };
  if (withPrefix) params.with_prefix = true;

  let data;
  try {
    ({ data } = await chainClient.get(`${RPC}/abci_query`, { params, timeout: 8000 }));
  } catch (err) {
    return { ok: false, reason: `rpc_unreachable: ${err.message || err}` };
  }

  const response = data?.result?.response || data?.response;
  if (!response) return { ok: false, reason: 'malformed_abci_response' };
  if (Number(response.code || 0) !== 0) {
    return {
      ok: false,
      reason: `${response.codespace || 'store'}_${Number(response.code)}: ${response.log || 'query failed'}`,
    };
  }

  const queriedHeight = Number(response.height || 0) || null;

  if (withPrefix) {
    // A prefix query answers with `values` (and, on some builds, the single
    // key/value pair for the prefix itself). Absent or empty means the prefix
    // has never been written — no activity of that kind has settled.
    const entries = Array.isArray(response.values) ? response.values : [];
    return {
      ok: true,
      height: queriedHeight,
      entries: entries
        .filter((entry) => entry && entry.key)
        .map((entry) => ({
          key: Buffer.from(String(entry.key), 'base64').toString('utf8'),
          valueB64: entry.value,
        })),
    };
  }

  if (!response.value) return { ok: true, height: queriedHeight, found: false };
  return { ok: true, height: queriedHeight, found: true, valueB64: response.value };
}

function countersFrom(raw = {}) {
  const mlcn = toNumber(raw.mlcn, 'mlcn');
  return {
    count: toNumber(raw.count, 'count'),
    // Raw base-unit / cents figures, because a report has to be able to add
    // them without accumulating display-unit rounding.
    mlcnBase: mlcn,
    mintedBase: toNumber(raw.minted, 'minted'),
    burnedBase: toNumber(raw.burned, 'burned'),
    kesInCents: toNumber(raw.kes_in, 'kes_in'),
    kesOutCents: toNumber(raw.kes_out, 'kes_out'),
    feesBase: toNumber(raw.fees, 'fees'),
    feesPaidBase: toNumber(raw.fees_paid, 'fees_paid'),
    bankMintedBase: toNumber(raw.bank_minted, 'bank_minted'),
    // Display figures for screens. Same number divided, never recomputed.
    mlcn: mlcn / MLCNS_BASE_UNITS,
    minted: toNumber(raw.minted, 'minted') / MLCNS_BASE_UNITS,
    burned: toNumber(raw.burned, 'burned') / MLCNS_BASE_UNITS,
    fees: toNumber(raw.fees, 'fees') / MLCNS_BASE_UNITS,
    kesInKes: toNumber(raw.kes_in, 'kes_in') / KES_CENTS_PER_KES,
    kesOutKes: toNumber(raw.kes_out, 'kes_out') / KES_CENTS_PER_KES,
  };
}

function emptyCounters() {
  return countersFrom({});
}

function positionFrom(raw = {}, keyName) {
  const monthIndex = toNumber(raw.month_index, 'month_index');
  const dayIndex = toNumber(raw.day_index, 'day_index');
  return {
    category: raw.category || keyName,
    lifetime: countersFrom(raw.lifetime),
    month: countersFrom(raw.month),
    day: countersFrom(raw.day),
    monthIndex,
    dayIndex,
    windowResets: {
      month: toNumber(raw.window_roll?.month_resets, 'month_resets'),
      day: toNumber(raw.window_roll?.day_resets, 'day_resets'),
    },
    first: { height: toNumber(raw.first?.height, 'first.height'), time: toNumber(raw.first?.time, 'first.time') },
    last: { height: toNumber(raw.last?.height, 'last.height'), time: toNumber(raw.last?.time, 'last.time') },
  };
}

/**
 * Every recorded position, keyed by category, plus the sums across all of them.
 *
 * A category with no row is reported as an all-zero position with
 * `recorded: false` rather than omitted: the economics screens have to show
 * "sell: nothing settled yet", and an absent key and a zero key must stay
 * distinguishable in the payload for that claim to be checkable.
 */
async function readPositions() {
  const query = await abciQuery(PREFIX.positions, { withPrefix: true });
  if (!query.ok) {
    return {
      available: false,
      reason: query.reason,
      positions: Object.fromEntries(CATEGORIES.map((c) => [c, { ...positionFrom({}, c), recorded: false }])),
      totals: { lifetime: emptyCounters(), month: emptyCounters(), day: emptyCounters() },
      unknown: [],
    };
  }

  const byCategory = {};
  const unknown = [];
  for (const entry of query.entries) {
    const keyName = String(entry.key || '').slice(PREFIX.positions.length);
    if (!keyName) continue;
    let raw;
    try {
      raw = decodeBase64Json(entry.valueB64, `activityPosition/${keyName}`);
    } catch (err) {
      unknown.push({ key: keyName, error: err.message });
      continue;
    }
    const position = positionFrom(raw || {}, keyName);
    if (CATEGORIES.includes(keyName)) {
      byCategory[keyName] = { ...position, recorded: true };
    } else {
      // Not a typo tolerance: a category the chain knows and this reader does
      // is a version skew, and silently dropping its volume would understate
      // the totals the balance check is built from.
      unknown.push({ key: keyName, position });
    }
  }

  const positions = {};
  const totals = { lifetime: emptyCounters(), month: emptyCounters(), day: emptyCounters() };
  for (const category of CATEGORIES) {
    const position = byCategory[category] || { ...positionFrom({}, category), recorded: false };
    positions[category] = position;
    for (const window of ['lifetime', 'month', 'day']) {
      addCounters(totals[window], position[window]);
    }
  }

  return {
    available: true,
    reason: null,
    height: query.height,
    positions,
    totals,
    unknown,
    // True when the prefix is empty: on a chain that predates the position
    // ledger this is the expected state, and callers say so instead of
    // reporting a balanced chain.
    populated: query.entries.length > 0,
  };
}

function addCounters(target, source) {
  for (const field of Object.keys(source)) {
    target[field] += Number(source[field]) || 0;
  }
  return target;
}

async function readSupplyBaseline() {
  const query = await abciQuery(PREFIX.supplyBaseline);
  if (!query.ok) return { available: false, reason: query.reason, captured: false };
  if (!query.found) return { available: true, captured: false, reason: 'no_baseline_recorded' };
  const raw = decodeBase64Json(query.valueB64, 'supplyBaseline');
  return {
    available: true,
    height: query.height,
    captured: raw.captured === true,
    ledgerPopulatedAt: raw.ledger_populated_at === true,
    height_captured: toNumber(raw.height, 'baseline.height'),
    timeCaptured: toNumber(raw.time, 'baseline.time'),
    circulatingBase: toNumber(raw.circulating, 'baseline.circulating'),
    totalSupplyBase: toNumber(raw.total_supply, 'baseline.total_supply'),
    circulating: toNumber(raw.circulating, 'baseline.circulating') / MLCNS_BASE_UNITS,
    totalSupply: toNumber(raw.total_supply, 'baseline.total_supply') / MLCNS_BASE_UNITS,
  };
}

async function readConversionWindow() {
  const query = await abciQuery(PREFIX.conversionWindow);
  if (!query.ok) return { available: false, reason: query.reason, published: false };
  if (!query.found) return { available: true, published: false, reason: 'not_yet_ticked' };
  const raw = decodeBase64Json(query.valueB64, 'conversionWindow') || {};
  return {
    available: true,
    published: true,
    height: query.height,
    badgeWindowOpen: raw.badge_window_open === true,
    allUsersWindowOpen: raw.all_users_window_open === true,
    badgeDayOfMonth: toNumber(raw.badge_day_of_month, 'badge_day_of_month'),
    allUsersDayOfMonth: toNumber(raw.all_users_day_of_month, 'all_users_day_of_month'),
    allUsersMonth: toNumber(raw.all_users_month, 'all_users_month'),
    reason: raw.reason || null,
    updatedAtHeight: toNumber(raw.updated_at_height, 'updated_at_height'),
  };
}

async function readIntervals() {
  const query = await abciQuery(PREFIX.intervals);
  if (!query.ok) return { available: false, reason: query.reason };
  if (!query.found) return { available: true, intervals: null, reason: 'unset' };
  const raw = decodeBase64Json(query.valueB64, 'intervals') || {};
  return {
    available: true,
    height: query.height,
    intervals: {
      daily: toNumber(raw.daily, 'daily'),
      weekly: toNumber(raw.weekly, 'weekly'),
      monthly: toNumber(raw.monthly, 'monthly'),
      badgeDayOfMonth: toNumber(raw.badge_conversion_day, 'badge_conversion_day'),
      nonBadgeMonth: toNumber(raw.non_badge_conversion_mon, 'non_badge_conversion_mon'),
      nonBadgeDay: toNumber(raw.non_badge_conversion_day, 'non_badge_conversion_day'),
    },
  };
}

/**
 * EmissionState over REST (it IS a proto message and does have a grpc-gateway
 * route, unlike the JSON records above). Read here rather than from
 * routes/economy.js so the parity check and the economics screens cannot
 * disagree about which supply figure they used.
 */
async function readEmissionState() {
  try {
    const { data } = await chainClient.get(`${REST}/tmp/marketplace/mlcoin/v1/emission_state`, { timeout: 5000 });
    const raw = data?.emission_state ?? data ?? null;
    // An EmissionState always carries a supply figure: even a chain that has
    // never emitted one reports its starting supply, and that figure is what
    // the balance identity is measured against. A body with none of them is an
    // empty response, and reading it as "zero supply" would be the exact
    // dishonesty this reader exists to prevent.
    const hasSupplyFigure = raw
      && (raw.total_supply !== undefined || raw.circulating !== undefined
        || raw.emitted_total !== undefined || raw.burned_total !== undefined);
    if (!hasSupplyFigure) return { available: false, reason: 'empty_emission_state_response' };
    return {
      available: true,
      totalSupplyBase: toNumber(raw.total_supply, 'total_supply'),
      circulatingBase: toNumber(raw.circulating, 'circulating'),
      emittedTotalBase: toNumber(raw.emitted_total, 'emitted_total'),
      burnedTotalBase: toNumber(raw.burned_total, 'burned_total'),
      monthlyCapBase: toNumber(raw.monthly_cap, 'monthly_cap'),
      dailyLimitBase: toNumber(raw.daily_limit, 'daily_limit'),
      currentMonth: toNumber(raw.current_month, 'current_month'),
      currentDay: toNumber(raw.current_day, 'current_day'),
      burnRateBps: toNumber(raw.burn_rate_bps, 'burn_rate_bps'),
      totalSupply: toNumber(raw.total_supply, 'total_supply') / MLCNS_BASE_UNITS,
      circulating: toNumber(raw.circulating, 'circulating') / MLCNS_BASE_UNITS,
      emittedTotal: toNumber(raw.emitted_total, 'emitted_total') / MLCNS_BASE_UNITS,
      burnedTotal: toNumber(raw.burned_total, 'burned_total') / MLCNS_BASE_UNITS,
      monthlyCap: toNumber(raw.monthly_cap, 'monthly_cap') / MLCNS_BASE_UNITS,
      dailyLimit: toNumber(raw.daily_limit, 'daily_limit') / MLCNS_BASE_UNITS,
      raw,
    };
  } catch (err) {
    return { available: false, reason: `emission_state_unreadable: ${err.message || err}` };
  }
}

async function readFeesAccumulated() {
  const query = await abciQuery(PREFIX.feesAccumulated);
  if (!query.ok) return { available: false, reason: query.reason };
  if (!query.found) return { available: true, transactionFeesBase: 0, sellFeeReserveBase: 0, reason: 'unset' };
  const raw = decodeBase64Json(query.valueB64, 'feesAccumulated') || {};
  return {
    available: true,
    transactionFeesBase: toNumber(raw.transaction_fees, 'transaction_fees'),
    sellFeeReserveBase: toNumber(raw.sell_fee_reserve, 'sell_fee_reserve'),
    transactionFees: toNumber(raw.transaction_fees, 'transaction_fees') / MLCNS_BASE_UNITS,
    sellFeeReserve: toNumber(raw.sell_fee_reserve, 'sell_fee_reserve') / MLCNS_BASE_UNITS,
  };
}

/**
 * The whole chain view in one call, with one in-process mirror.
 *
 * The mirror exists because the position ledger is a *view* a screen reads on
 * every poll: without it a dashboard refresh costs seven RPC queries. It is
 * dropped by every settled flow (services/flowSyncService.js) and by the
 * parity job, and re-read on the next call, so an inflow is visible on the
 * chain side within one read rather than one TTL — while a burst of flows still
 * costs one read.
 */
const MIRROR_TTL_MS = Number(process.env.CHAIN_POSITION_TTL_MS || 20000);

let mirror = null;
let inflight = null;
let lastError = null;
let lastSuccessAt = null;
let readCount = 0;
let failureCount = 0;

async function readChainState() {
  const [positionRead, baseline, conversionWindow, intervals, emission, fees] = await Promise.all([
    readPositions(),
    readSupplyBaseline(),
    readConversionWindow(),
    readIntervals(),
    readEmissionState(),
    readFeesAccumulated(),
  ]);

  const state = {
    fetchedAt: new Date().toISOString(),
    height: positionRead.height || null,
    positions: positionRead,
    supplyBaseline: baseline,
    conversionWindow,
    intervals,
    emission,
    fees,
    // One flag for "the chain half of the parity check can be trusted", so no
    // consumer has to know which four reads it depends on.
    available: positionRead.available && emission.available,
    unavailableReason: positionRead.available
      ? (emission.available ? null : emission.reason)
      : positionRead.reason,
  };

  if (!state.available) {
    const reason = state.unavailableReason || 'chain_state_unreadable';
    failureCount += 1;
    lastError = { at: new Date().toISOString(), reason };
    logger.warn('chainPosition', 'on-chain position ledger unreadable', { reason });
    throw Object.assign(new Error(reason), { state });
  }

  readCount += 1;
  lastSuccessAt = state.fetchedAt;
  return state;
}

async function getChainState({ force = false } = {}) {
  const now = Date.now();
  if (!force && mirror && now - Date.parse(mirror.fetchedAt) < MIRROR_TTL_MS) return mirror;

  if (!inflight) {
    inflight = readChainState()
      .then((state) => {
        mirror = state;
        lastError = null;
        return state;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

/** Drop the mirror so the next reader re-reads the chain. Never throws. */
function invalidateChainState() {
  mirror = null;
}

function getChainStateStatus() {
  return {
    mirrored: Boolean(mirror),
    mirroredAt: mirror ? mirror.fetchedAt : null,
    height: mirror ? mirror.height : null,
    ledgerPopulated: mirror ? Boolean(mirror.positions.populated) : null,
    ttlMs: MIRROR_TTL_MS,
    reads: readCount,
    failures: failureCount,
    lastSuccessAt,
    lastError,
  };
}

/**
 * Test/dev hook: forget the mirror and every counter so a suite that points at
 * a throwaway chain cannot inherit another case's state.
 */
function _resetChainStateMirror() {
  mirror = null;
  inflight = null;
  lastError = null;
  lastSuccessAt = null;
  readCount = 0;
  failureCount = 0;
}

module.exports = {
  STORE_KEY_PATH,
  PREFIX,
  CATEGORIES,
  MLCNS_BASE_UNITS,
  KES_CENTS_PER_KES,
  abciQuery,
  readPositions,
  readSupplyBaseline,
  readConversionWindow,
  readIntervals,
  readEmissionState,
  readFeesAccumulated,
  getChainState,
  invalidateChainState,
  getChainStateStatus,
  _resetChainStateMirror,
  // Exported for tests: the same decoding the live read path uses, so a fixture
  // can be asserted against a hand-written store value.
  _decodeBase64Json: decodeBase64Json,
  _positionFrom: positionFrom,
};
