const axios = require('axios');
// Plain Node crypto, not @cosmjs/crypto — that package's argon2 support
// drags in an ESM-only transitive dependency Jest's CJS resolver can't
// parse (same issue documented in other test files this session). A
// SHA-256 truncation doesn't need a Cosmos-specific library.
const crypto = require('crypto');
const { bech32 } = require('bech32');
const { config } = require('../config');

const CHAIN_REST = config.chain.rest.replace(/\/$/, '');
const DEFAULT_PAGE_LIMIT = 100;

/**
 * How many pages one collection read will follow before it gives up.
 *
 * The Cosmos REST gateway caps a response at `pagination.limit` rows and hands
 * back a `next_key` for the rest. Reading only the first page is what made
 * every bonded validator past rank 100 simply not exist as far as this board
 * was concerned — and it did it silently, so a 100-row read rendered as a
 * complete ranking. Paging through to the end is the fix; this cap is the
 * guard that keeps a chain returning the same `next_key` forever from
 * hanging the request loop instead. 20 pages x 100 rows is 2,000 validators,
 * far past this chain's size, so hitting it is itself reported as a partial
 * read rather than quietly treated as the whole set.
 */
const MAX_PAGES = 20;

/**
 * Follow `pagination.next_key` to the end of a Cosmos REST collection.
 *
 * Returns { items, partial, reason }. `partial` is the important half: a
 * collection that could not be read to the end is not the empty set and not
 * the whole set, and callers must be able to say which they got. Page 0
 * failing throws — with nothing at all the caller has no ranking to report —
 * while a later page failing returns what was read plus the reason it stops
 * there.
 */
async function fetchAllPages(path, queryParams, extract, { timeout = 7000, label = path } = {}) {
  const items = [];
  let continueKey = null;

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const search = new URLSearchParams(queryParams);
    search.set('pagination.limit', String(DEFAULT_PAGE_LIMIT));
    if (continueKey) search.set('pagination.continue', continueKey);

    let response;
    try {
      response = await axios.get(`${CHAIN_REST}/${path}?${search.toString()}`, { timeout });
    } catch (err) {
      if (page === 0) throw new Error(`Unable to load ${label}: ${err.message}`);
      return {
        items,
        partial: true,
        reason: `${label} stopped after ${page} page${page === 1 ? '' : 's'}: ${err.message}`,
      };
    }

    const pageItems = extract(response.data) || [];
    items.push(...pageItems);
    // The gateway sends the next page's cursor base64-encoded and expects it
    // back verbatim in `pagination.continue` — an empty/absent next_key is the
    // only "that was the last page" signal the REST surface gives.
    continueKey = response.data?.pagination?.next_key || null;
    if (!continueKey) return { items, partial: false, reason: null };
  }

  return {
    items,
    partial: true,
    reason: `${label} hit the ${MAX_PAGES}-page read cap and may be incomplete`,
  };
}

/**
 * A validator's operator_address (mallvaloper1...) and its
 * /cosmos/slashing signing_infos entry (keyed by consensus address,
 * mallvalcons1...) are two different addresses derived from two different
 * keys — looking one up by the other silently misses every time. Derives
 * the real mallvalcons address from the validator's ed25519 consensus_pubkey
 * using Tendermint's address spec — SHA256(pubkey)[:20], NOT the
 * RIPEMD160(SHA256(...)) "hash160" scheme secp256k1 account addresses use.
 * Verified against this chain's live signing_infos output (byte-for-byte
 * match) before trusting the formula.
 */
function consensusAddressFromPubkey(pubkeyBase64) {
  try {
    const pubkeyBytes = Buffer.from(pubkeyBase64, 'base64');
    const hash = crypto.createHash('sha256').update(pubkeyBytes).digest().slice(0, 20);
    return bech32.encode(`${config.chain.prefix}valcons`, bech32.toWords(hash));
  } catch (err) {
    return null;
  }
}

const STATUS_LABELS = {
  BOND_STATUS_BONDED: 'bonded',
  BOND_STATUS_UNBONDED: 'unbonded',
  BOND_STATUS_UNBONDING: 'unbonding',
};

function safeNumber(value) {
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  return 0;
}

function normalizeCommission(commission) {
  const rate = safeNumber(commission?.commission_rates?.rate || commission?.rate || '0');
  return Math.round(rate * 10000) / 100;
}

/**
 * uptime is null (not 0, and not a flattering 100) when the chain gave us no
 * signing record for this validator. Two different reasons can produce that —
 * the /cosmos/slashing query failing outright, or this particular validator
 * having no entry in it — and neither means "missed nothing", which is exactly
 * what a defaulted missed_blocks_counter of 0 reads as on a scoreboard.
 */
function scoreFromPerformance(uptime, stakeShare, commission) {
  const stakeScore = Math.min(100, stakeShare * 100);
  const commissionScore = Math.max(0, 100 - commission);
  if (uptime === null) {
    // Same weighting, over the two terms that are actually known (0.55 of the
    // score is re-spread across stake and commission rather than dropped).
    return Math.round((stakeScore * (0.25 / 0.45)) + (commissionScore * (0.20 / 0.45)));
  }
  return Math.round((uptime * 0.55) + (stakeScore * 0.25) + (commissionScore * 0.20));
}

function buildValidatorRecord(validator, signingInfo, totalBonded) {
  const operatorAddress = validator.operator_address || validator.operatorAddress;
  const tokens = safeNumber(validator.tokens || validator.tokens || '0');
  const commission = normalizeCommission(validator.commission || validator);
  const stakeShare = totalBonded > 0 ? tokens / totalBonded : 0;
  const uptimeKnown = Boolean(signingInfo);
  const missedBlocks = uptimeKnown ? safeNumber(signingInfo.missed_blocks_counter) : null;
  const uptime = uptimeKnown
    ? Math.max(0, Math.min(100, 100 - Math.min(100, missedBlocks / 10)))
    : null;
  const reputationScore = scoreFromPerformance(uptime, stakeShare, commission);

  return {
    operatorAddress,
    name: validator.description?.moniker || validator.description?.moniker || operatorAddress,
    identity: validator.description?.identity || '',
    website: validator.description?.website || '',
    details: validator.description?.details || '',
    commission: commission.toFixed(2),
    totalStaked: Math.round((tokens / 1e6) * 100) / 100,
    votingPower: tokens,
    status: STATUS_LABELS[validator.status] || validator.status || 'unknown',
    uptime,
    missedBlocks,
    jailed: validator.jailed || false,
    tokens,
    reputationScore,
    // Says which terms went into reputationScore, so a reader told they are
    // "ranked by uptime, stake share & commission" can see when uptime was
    // missing from that ranking instead of assuming it was perfect.
    reputationBasis: uptimeKnown ? 'uptime + stake share + commission' : 'stake share + commission (no signing record)',
    signingInfo: signingInfo || null,
  };
}

/**
 * The bonded pool, which is what turns a validator's tokens into a SHARE of
 * the chain and therefore into the stake term of the score.
 *
 * This used to answer `0` when the pool read failed, and `stakeShare = 0` is
 * not "unknown" — it is a real, low value that silently took 25% of every
 * reputation score down with it. The number is still 0 when unreadable
 * (nothing else can be computed from it), but it now travels with `failed`,
 * so the caller can say the score was built on an unreadable pool instead of
 * presenting it as an ordinary ranking.
 */
async function fetchTotalBonded() {
  try {
    const response = await axios.get(`${CHAIN_REST}/cosmos/staking/v1beta1/pool`, { timeout: 5000 });
    const bonded = response.data?.pool?.bonded_tokens || response.data?.pool?.bondedTokens || '0';
    return { totalBonded: safeNumber(bonded), failed: false };
  } catch (err) {
    return { totalBonded: 0, failed: true, reason: err.message };
  }
}

/**
 * Every signing record the chain will share, keyed by consensus address.
 *
 * Paged, because the slashing module's signing_infos covers all validators
 * (including unbonded ones), so a single 100-row page routinely stops before
 * the bonded validator this board is asking about — and the row then rendered
 * as "uptime not reported" for a validator with a perfectly readable record.
 *
 * Returns { infos, partial, reason } rather than swallowing the failure the
 * way this did before: with the whole collection unreadable, uptime drops out
 * of all of the scores at once, and a ranking quietly computed without its
 * heaviest-weighted term is exactly the thing the reader cannot see.
 */
async function fetchSigningInfos() {
  let result;
  try {
    result = await fetchAllPages(
      'cosmos/slashing/v1beta1/signing_infos',
      {},
      (data) => data?.info || data?.signing_infos || [],
      { timeout: 5000, label: 'signing records' },
    );
  } catch (err) {
    return {
      infos: {},
      partial: true,
      reason: `signing records could not be read: ${err.message}`,
    };
  }

  const infos = {};
  result.items.forEach((info) => {
    const address = info.address || info.validator_address || info.addresses;
    if (address) {
      infos[address] = info;
    }
  });
  return { infos, partial: result.partial, reason: result.reason };
}

/**
 * Standard Cosmos SDK APR approximation (inflation / bonded ratio) — the
 * same formula block explorers (Mintscan, Keplr) use. Real, not hardcoded:
 * driven by the chain's actual current inflation and bonded-token ratio.
 */
async function fetchEstimatedApr() {
  try {
    const [inflationRes, supplyRes, poolRes] = await Promise.all([
      axios.get(`${CHAIN_REST}/cosmos/mint/v1beta1/inflation`, { timeout: 5000 }),
      axios.get(`${CHAIN_REST}/cosmos/bank/v1beta1/supply/by_denom?denom=${config.chain.baseDenom}`, { timeout: 5000 }),
      axios.get(`${CHAIN_REST}/cosmos/staking/v1beta1/pool`, { timeout: 5000 }),
    ]);
    const inflation = safeNumber(inflationRes.data?.inflation);
    const totalSupply = safeNumber(supplyRes.data?.amount?.amount);
    const bonded = safeNumber(poolRes.data?.pool?.bonded_tokens);
    if (!inflation || !totalSupply || !bonded) return null;
    const bondedRatio = bonded / totalSupply;
    if (bondedRatio <= 0) return null;
    return Math.round((inflation / bondedRatio) * 10000) / 100; // percent, 2dp
  } catch (err) {
    return null; // Caller falls back to omitting the field rather than a fake number.
  }
}

/**
 * The bonded validator set, in full.
 *
 * Paged for the same reason the signing records are: a single 100-row page is
 * not the bonded set, it is the first 100 of it, and every validator past that
 * boundary used to vanish from the ranking without a trace.
 */
async function fetchValidators() {
  return fetchAllPages(
    'cosmos/staking/v1beta1/validators',
    { status: 'BOND_STATUS_BONDED' },
    (data) => data?.validators || data?.validator || [],
    { timeout: 7000, label: 'validators' },
  );
}

/**
 * The leaderboard, plus the completeness of the reads it was built from.
 *
 * The score itself is untouched — uptime 55%, stake share 25%, commission 20%
 * (see scoreFromPerformance). What changed is that this can no longer present
 * a partial picture as a finished one: `partial` with a `reason` per failed or
 * capped read says whether the bonded set, the signing records or the bonded
 * pool were fully available when these numbers were computed.
 */
async function getValidatorLeaderboard() {
  const [validatorResult, signing, pool] = await Promise.all([
    fetchValidators(),
    fetchSigningInfos(),
    fetchTotalBonded(),
  ]);

  const records = validatorResult.items.map((validator) => {
    // signing_infos is keyed by consensus address (mallvalcons1...), not
    // operator_address (mallvaloper1...) — see consensusAddressFromPubkey's
    // doc comment. Looking it up by operator_address always missed, so
    // missedBlocks silently defaulted to 0 (i.e. every validator showed a
    // fake 100% uptime) regardless of its real signing record.
    const consAddress = consensusAddressFromPubkey(validator.consensus_pubkey?.key);
    return buildValidatorRecord(validator, consAddress ? signing.infos[consAddress] : null, pool.totalBonded);
  });

  const partialReasons = [];
  if (validatorResult.partial) partialReasons.push(validatorResult.reason);
  if (signing.partial && signing.reason) partialReasons.push(signing.reason);
  if (pool.failed) partialReasons.push(`bonded pool unreadable, so stake share was 0 for every row: ${pool.reason}`);

  return {
    validators: records.sort((a, b) => b.reputationScore - a.reputationScore || b.totalStaked - a.totalStaked),
    partial: partialReasons.length > 0,
    partialReasons,
    // How many rows the read covered, so a client can tell "4 validators" from
    // "4 validators out of a set the chain would not finish describing".
    totalBonded: pool.totalBonded,
  };
}

/**
 * Direct single-validator lookup, regardless of bond status. The leaderboard
 * (getValidatorLeaderboard) only queries BOND_STATUS_BONDED — correct for a
 * "top validators" ranking, but it means a freshly self-bonded validator
 * that hasn't (or will never, given a small self-delegation) enter the
 * active bonded set would incorrectly read as "not found" everywhere that
 * only calls the leaderboard, e.g. the My Application page's on-chain check.
 */
async function fetchValidatorAnyStatus(operatorAddress) {
  try {
    const response = await axios.get(`${CHAIN_REST}/cosmos/staking/v1beta1/validators/${operatorAddress}`, { timeout: 5000 });
    return response.data?.validator || null;
  } catch (err) {
    return null;
  }
}

async function getValidatorDetail(operatorAddress) {
  const direct = await fetchValidatorAnyStatus(operatorAddress);
  if (direct) {
    const [signing, pool] = await Promise.all([fetchSigningInfos(), fetchTotalBonded()]);
    // Same keying rule getValidatorLeaderboard documents: signing_infos is
    // addressed by consensus address, so this used to look up
    // signingInfos[operatorAddress] — a mallvaloper1... key that can never be
    // present — and hand buildValidatorRecord `undefined` for every validator
    // detail read. With the uptime term now null rather than a defaulted 100,
    // a missed lookup is at least visible instead of silently flattering.
    const consAddress = consensusAddressFromPubkey(direct.consensus_pubkey?.key);
    // The two side reads are paged and failure-aware now, but a single
    // validator's record has nowhere to put a "partial" flag that any screen
    // reads, so the detail path keeps its old shape: uptime is null when the
    // signing record is not in what was read, which is already the honest
    // answer this page renders as "not reported".
    return buildValidatorRecord(direct, consAddress ? signing.infos[consAddress] : null, pool.totalBonded);
  }

  const leaderboard = await getValidatorLeaderboard();
  return leaderboard.validators.find((validator) => validator.operatorAddress === operatorAddress) || null;
}

module.exports = {
  getValidatorLeaderboard,
  getValidatorDetail,
  fetchValidators,
  fetchSigningInfos,
  fetchTotalBonded,
  fetchEstimatedApr,
  consensusAddressFromPubkey,
};
