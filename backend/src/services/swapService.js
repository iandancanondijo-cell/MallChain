/**
 * MLCNS -> MLPTS swap.
 *
 * Why this lives in the backend rather than on-chain: production already
 * settles the MLPTS -> MLCNS direction the same way — the points move in Mongo
 * (`MallPointAccount`, which is what every wallet screen reads) and the Mallcoin
 * moves as an on-chain `MsgTransferMallcoin` from the payout wallet. The on-chain
 * `x/mallpoints` store exists but is empty (`user_points` total 0) and nothing
 * ever broadcasts `MsgAwardPoints`/`MsgConvertToMallcoin`, so a swap that
 * credited on-chain points would land in a balance no screen reads and could
 * never be redeemed back. This keeps one ledger per unit.
 *
 * The holder signs the transfer themselves (as with Send), so no operator key
 * ever moves their Mallcoin. What the platform guarantees in exchange is the
 * settle step below: the transfer is read back off the chain, matched against
 * the quote, and only then credited — exactly once per transfer.
 */
const mongoose = require('mongoose');
const MallcoinSwap = require('../models/MallcoinSwap');
const MallPointAccount = require('../models/MallPointAccount');
const User = require('../models/user');
const { blindIndex } = require('../utils/fieldEncryption');
const { getDynamicConversionRate } = require('./conversionRateOracle');
const { isValidAddress, getWalletBalance } = require('./mallcoinService');
const { getFaucetStatus } = require('./faucetService');
const { recordLiquidityActivity } = require('./liquidityActivityService');
const { appendAuditEvent } = require('./auditChainService');
const { emitMlptsSwapInCompleted } = require('./activityEvents');
const logger = require('../utils/logger');

// MLCNS is 6-decimal in the x/mlcoin ledger; every figure crossing this module's
// API boundary is in display units, and only the on-chain assertions use base.
const MICRO = 1_000_000;

// The oracle's fixed-point denominator (x/mlcoin params `rate_scale`). Read from
// the oracle when it answers, so a chain-side change is picked up; this is only
// what a status line shows before the oracle has been consulted.
const DEFAULT_RATE_SCALE = 1_000_000;

// Mirror of the keeper's transfer fee (x/mlcoin/keeper/msg_server_transfer_mallcoin.go):
// fee = amount * 97 / 10_000_000, minimum 1 base unit. A quote that ignored it
// would under-credit nothing but would leave the holder short of balance on a
// transfer they were told would succeed.
const FEE_NUMERATOR = 97n;
const FEE_DENOMINATOR = 10_000_000n;

const QUOTE_TTL_MS = 10 * 60 * 1000;
const SETTLE_POLL_TIMEOUT_MS = 30 * 1000;

// How long after its TTL a quote can still be settled by a transfer that has
// already landed on-chain. The TTL exists so a stale rate cannot be chosen later;
// this exists so a holder who sent the quoted amount and then came back late is
// not simply robbed of it. Bounded on purpose: quoting cheaply and waiting for the
// rate to move is only profitable inside this window.
const EXPIRED_SETTLE_GRACE_MS = 24 * 60 * 60 * 1000;

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

const transferFeeBase = (amountBase) => {
  const fee = (BigInt(amountBase) * FEE_NUMERATOR) / FEE_DENOMINATOR;
  return fee === 0n && BigInt(amountBase) > 0n ? 1 : Number(fee);
};

const toBase = (mlcns) => Math.round(mlcns * MICRO);

/** Spread taken on entry, in basis points. 1000 = a holder round-tripping today's
 *  two legs gets back ~9.1% fewer points than they put in, which is what stops the
 *  pair from being a free loop around a rate that moves between legs. */
function swapSpreadBps() {
  const raw = num(process.env.MALLPOINTS_SWAP_SPREAD_BPS, 1000);
  if (!Number.isFinite(raw) || raw < 0) return 1000;
  return Math.min(Math.round(raw), 5000);
}

function swapMinMlcns() {
  return Math.max(num(process.env.MALLPOINTS_SWAP_MIN_MLCNS, 1), 1 / MICRO);
}

function swapMaxMlcns() {
  return Math.max(num(process.env.MALLPOINTS_SWAP_MAX_MLCNS, 10_000), swapMinMlcns());
}

let _poolCache = null;
let _poolCachedAt = 0;
const POOL_CACHE_MS = 5 * 60 * 1000;

/**
 * Which wallet custodies Mallcoin swapped into points.
 *
 * Defaults to the payout wallet on purpose: the MLCNS that leaves that wallet as
 * conversion payouts is the same MLCNS that comes back in as swaps, so the two
 * legs of the market net against one custody account instead of needing a second
 * funded pool. `MALLCOIN_SWAP_POOL_ADDRESS` overrides it when the operator wants
 * the legs separated.
 */
async function swapPoolAddress() {
  const configured = (process.env.MALLCOIN_SWAP_POOL_ADDRESS || '').trim();
  if (configured) {
    if (!isValidAddress(configured)) {
      const err = new Error('MALLCOIN_SWAP_POOL_ADDRESS is not a valid wallet address for this chain');
      err.status = 503;
      err.code = 'swap_pool_invalid';
      throw err;
    }
    return configured;
  }

  if (_poolCache && Date.now() - _poolCachedAt < POOL_CACHE_MS) return _poolCache;

  const status = await getFaucetStatus().catch(() => null);
  const address = status?.faucetAddress || status?.address || null;
  if (!address || !isValidAddress(address)) {
    const err = new Error(
      'No swap pool is configured on this deployment: set MALLCOIN_SWAP_POOL_ADDRESS, '
      + 'or make the payout wallet available (Vault unsealed or FAUCET_MNEMONIC).'
    );
    err.status = 503;
    err.code = 'swap_unconfigured';
    throw err;
  }

  _poolCache = address;
  _poolCachedAt = Date.now();
  return address;
}

// Test hook: the pool cache lives at module scope, so without it a suite that
// resolved a pool in one case keeps being served that address after a later
// case makes the payout wallet unreadable — the fail-closed paths become
// untestable rather than unreachable.
function _resetSwapPoolCache() {
  _poolCache = null;
  _poolCachedAt = 0;
}

/**
 * Price a MLCNS -> MLPTS swap. Read-only: writes a quote row the holder can be
 * held to, but moves nothing.
 */
async function quoteSwapToPoints({ address, mlcns }) {
  if (!address || !isValidAddress(address)) {
    const err = new Error('A valid wallet address is required');
    err.status = 400;
    err.code = 'invalid_address';
    throw err;
  }

  // A number, or a numeric string straight out of a form field. Anything else
  // (true, [5], {}) must not be coerced by Number() into a valid amount — the
  // same rule POST /convert applies to `points`.
  const numeric = typeof mlcns === 'number'
    || (typeof mlcns === 'string' && mlcns.trim() !== '');
  const wanted = Number(mlcns);
  if (!numeric || !Number.isFinite(wanted) || wanted <= 0) {
    const err = new Error('mlcns must be a number greater than 0');
    err.status = 400;
    err.code = 'invalid_mlcns';
    throw err;
  }
  // Whole base units only: the ledger is uint64 micro, so a quote for
  // 1.0000001 MLCNS could never be transferred exactly and would settle short.
  // Compared through a 6-decimal round-trip rather than a tolerance: the error
  // on a legitimate amount like 1.000001 is ~1e-10 base units, but a genuine
  // fraction of a base unit (0.1 here) is far smaller than the 0.5 a
  // half-a-unit tolerance would have to allow, so a tolerance let bad amounts
  // through into the point floor and reported the wrong reason.
  if (wanted < 1e21 && Number(wanted.toFixed(6)) !== wanted) {
    const err = new Error('mlcns may use at most 6 decimal places');
    err.status = 400;
    err.code = 'invalid_precision';
    throw err;
  }

  const minMlcns = swapMinMlcns();
  const maxMlcns = swapMaxMlcns();
  if (wanted < minMlcns || wanted > maxMlcns) {
    const err = new Error(`A swap must be between ${minMlcns} and ${maxMlcns} MLCNS`);
    err.status = 400;
    err.code = 'amount_out_of_range';
    throw err;
  }

  const poolAddress = await swapPoolAddress();

  // Same oracle, same fixed-point rate, same clamping as the forward direction,
  // so the two legs can never be shown to a holder as two unrelated prices.
  const oracle = await getDynamicConversionRate();
  const rateScale = num(oracle.rateScale, DEFAULT_RATE_SCALE);
  const mlcnsPerPoint = oracle.proposedRate / rateScale;
  if (!Number.isFinite(mlcnsPerPoint) || mlcnsPerPoint <= 0) {
    const err = new Error('The conversion rate is unavailable, so a swap cannot be priced');
    err.status = 503;
    err.code = 'rate_unavailable';
    throw err;
  }

  const spreadBps = swapSpreadBps();
  const grossPoints = (wanted * rateScale) / oracle.proposedRate;
  const points = Math.floor((grossPoints * 10_000) / (10_000 + spreadBps));
  if (points < 1) {
    const err = new Error(
      `${wanted} MLCNS is worth fewer than 1 Mallpoint at today's rate — swap at least `
      + `${Math.ceil(((minMlcns * rateScale) / oracle.proposedRate) * ((10_000 + spreadBps) / 10_000))} MLCNS`
    );
    err.status = 400;
    err.code = 'amount_too_small';
    throw err;
  }

  const amountBase = toBase(wanted);
  const feeBase = transferFeeBase(amountBase);
  const expiresAt = new Date(Date.now() + QUOTE_TTL_MS);

  // What the holder can actually afford. The chain is the authority here — it
  // rejects the transfer if the wallet is short — so a failed read must not
  // block a quote, it just means the answer is unknown and is reported as null.
  // `total_debit_base` is the figure to compare against, because the keeper
  // debits amount + fee from the sender.
  let wallet = null;
  try {
    const balance = await getWalletBalance(address);
    const availableBase = Math.round(Number(balance.availableDisplay ?? balance.balanceDisplay ?? 0) * MICRO);
    wallet = {
      available_mlcns: balance.availableDisplay ?? balance.balanceDisplay ?? 0,
      exists: balance.exists !== false,
      total_debit_mlcns: (amountBase + feeBase) / MICRO,
      sufficient: availableBase >= amountBase + feeBase,
    };
  } catch (e) {
    logger.warn('swap', 'wallet balance unreadable, quoting without an affordability check', {
      address, error: e.message,
    });
  }

  const row = await MallcoinSwap.create({
    address,
    mlcns: wanted,
    points,
    proposedRate: oracle.proposedRate,
    rateScale,
    spreadBps,
    poolAddress,
    status: 'quoted',
    expiresAt,
  });

  return {
    swapId: String(row._id),
    mlcns: wanted,
    points,
    poolAddress,
    expiresAt: expiresAt.toISOString(),
    rate: {
      source: oracle.source,
      proposed_rate: oracle.proposedRate,
      rate_scale: rateScale,
      mlpts_price_kes: oracle.mlptsPriceKes,
      mlcns_price_kes: oracle.mlcnsMidPriceKes ?? oracle.mlcnsPriceKes ?? null,
      min_rate: oracle.minRate,
      max_rate: oracle.maxRate,
      clamped: oracle.clamped,
    },
    spread_bps: spreadBps,
    // What the holder actually receives per MLCNS after the spread — the number
    // to show in the UI, because it is the number that will settle.
    mlcns_per_point_quoted: Number((wanted / points).toFixed(6)),
    gross_points_at_chain_rate: Number(grossPoints.toFixed(6)),
    points_lost_to_spread: Number((grossPoints - points).toFixed(6)),
    transfer: {
      // The keeper debits amount + fee from the sender and credits exactly
      // `amount` to the receiver, so the debit is what a balance check must use.
      amount_base: amountBase,
      amount_mlcns: wanted,
      fee_base: feeBase,
      fee_mlcns: feeBase / MICRO,
      total_debit_mlcns: (amountBase + feeBase) / MICRO,
      denom: 'MLCNS',
    },
    limits: { min_mlcns: minMlcns, max_mlcns: maxMlcns },
    wallet,
    // The settle call re-proves wallet ownership over
    // `swapMessage(address, timestamp, mlcns)`. The amount inside that text is
    // THIS number, not what the form field happened to say, so a quote taken as
    // "10.50" cannot settle under a signature that reads "10.5".
    mlcns_for_signature: wanted,
  };
}

/**
 * Everything a swap screen needs before anyone commits to an amount: the same
 * rate the quote would use, the fee and affordability arithmetic, and whether a
 * pool is even available. Writes nothing, so a polling screen cannot fill the
 * quote collection with rows.
 */
async function swapStatus({ address } = {}) {
  const rateScale = DEFAULT_RATE_SCALE;
  const base = {
    available: false,
    spread_bps: swapSpreadBps(),
    rate_scale: rateScale,
    limits: { min_mlcns: swapMinMlcns(), max_mlcns: swapMaxMlcns() },
    quote_ttl_ms: QUOTE_TTL_MS,
  };

  let poolAddress = null;
  try {
    poolAddress = await swapPoolAddress();
  } catch (e) {
    return { ...base, reason: e.message, code: e.code };
  }

  let oracle = null;
  try {
    oracle = await getDynamicConversionRate();
  } catch (e) {
    return { ...base, pool_address: poolAddress, reason: e.message, code: 'rate_unavailable' };
  }

  const scale = num(oracle.rateScale, rateScale);
  const mlcnsPerPoint = oracle.proposedRate / scale;
  if (!Number.isFinite(mlcnsPerPoint) || mlcnsPerPoint <= 0) {
    return { ...base, pool_address: poolAddress, reason: 'The conversion rate is unavailable', code: 'rate_unavailable' };
  }

  const effectiveMlcnsPerPoint = mlcnsPerPoint * (1 + swapSpreadBps() / 10_000);
  // The exact smallest entry that still pays a whole point, lifted to the next
  // base unit so the quote engine's floor() cannot round it back to zero.
  const minPointsForOne = Math.ceil(effectiveMlcnsPerPoint * scale) / scale;

  let wallet = null;
  if (address) {
    try {
      const balance = await getWalletBalance(address);
      wallet = {
        address,
        available_mlcns: balance.availableDisplay ?? balance.balanceDisplay ?? 0,
        exists: balance.exists !== false,
        // A wallet with no coins can still send nothing: the keeper requires an
        // on-chain account, so an unseen address is reported rather than guessed at.
        can_swap: (balance.availableDisplay ?? 0) >= swapMinMlcns(),
      };
    } catch (e) {
      wallet = { address, available_mlcns: null, exists: null, can_swap: null, reason: e.message };
    }
  }

  return {
    ...base,
    available: true,
    pool_address: poolAddress,
    rate: {
      source: oracle.source,
      proposed_rate: oracle.proposedRate,
      rate_scale: scale,
      mlpts_price_kes: oracle.mlptsPriceKes,
      mlcns_price_kes: oracle.mlcnsMidPriceKes ?? oracle.mlcnsPriceKes ?? null,
      min_rate: oracle.minRate,
      max_rate: oracle.maxRate,
      clamped: oracle.clamped,
    },
    // Two numbers, deliberately: the chain rate both legs price from, and what
    // this direction actually pays after the entry spread. Showing only the
    // first would promise points that never settle.
    mlcns_per_point_chain_rate: Number(mlcnsPerPoint.toFixed(6)),
    mlcns_per_point_effective: Number(effectiveMlcnsPerPoint.toFixed(6)),
    points_per_mlcns_effective: Number((1 / effectiveMlcnsPerPoint).toFixed(6)),
    // Not a round number: 1 MLCNS buys under one point at today's rate, and the
    // smallest swap the quote engine will accept is one point.
    min_mlcns_for_one_point: minPointsForOne,
    // Fractional on purpose — the transfer fee is a tenth of a basis point, so an
    // integer bps figure would round it to zero and hide it from the screen.
    fee_bps: (Number(FEE_NUMERATOR) * 10_000) / Number(FEE_DENOMINATOR),
    wallet,
  };
}

/** A holder's own swap history, newest first. */
async function swapHistory({ address, limit = 20 } = {}) {
  const rows = await MallcoinSwap.find({ address })
    .sort({ createdAt: -1 })
    .limit(Math.min(Number(limit) || 20, 100));
  return {
    count: rows.length,
    items: rows.map((r) => r.toJSON()),
    totals: {
      mlcns: rows.reduce((s, r) => s + (Number(r.mlcns) || 0), 0),
      points: rows.reduce((s, r) => s + (Number(r.points) || 0), 0),
    },
  };
}

/**
 * Read the transfer back off the chain and prove it is the one this quote asked
 * for. Every assertion is against the executed transaction, never against what
 * the caller reported.
 */
async function verifySwapTransfer({ row, txHash }) {
  const clean = String(txHash || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    const err = new Error('txHash must be a 64-character transaction hash');
    err.status = 400;
    err.code = 'invalid_tx_hash';
    throw err;
  }

  // Required here rather than at module scope: mallcoinTxBuilder pulls in
  // @cosmjs/proto-signing, whose ESM transitive dependencies Jest cannot parse,
  // so a top-level require would make every test that loads these routes (the
  // convert suite among them) fail to even start. The same lazy pattern is used
  // in controllers/rewardsController.js.
  const { pollTxConfirmation } = require('./mallcoinTxBuilder');
  let result;
  try {
    result = await pollTxConfirmation(clean, { timeoutMs: SETTLE_POLL_TIMEOUT_MS });
  } catch (e) {
    // The node has never seen this hash. That is a timing answer, not a verdict,
    // and it must not look like a server fault to the caller: without a code the
    // route answers 500 and the holder cannot tell whether their Mallcoin moved.
    const err = new Error(
      'The chain has not recorded that transfer yet. If you have not sent it, nothing has left your '
      + 'wallet and this quote is still open; if you have, wait for the block and settle again.'
    );
    err.status = 409;
    err.code = 'transfer_not_found';
    throw err;
  }

  if (Number(result.code ?? 0) !== 0) {
    const err = new Error(`The transfer failed on-chain (code ${result.code}): ${result.log || 'no detail returned'}`);
    err.status = 400;
    err.code = 'transfer_failed';
    throw err;
  }

  const events = result.events || result.events_attribute_set || [];
  const transfer = events
    .map((e) => (e.attributes || e.attributes?.length ? e : null))
    .find((e) => e && e.type === 'mlcoin_transfer');
  if (!transfer) {
    const err = new Error('That transaction moved no Mallcoin, so it cannot settle a swap');
    err.status = 400;
    err.code = 'not_a_mlcns_transfer';
    throw err;
  }

  const attrs = {};
  for (const a of transfer.attributes || []) {
    attrs[a.key] = Buffer.isBuffer(a.value) ? a.value.toString('utf8') : String(a.value ?? '');
  }

  if (attrs.from !== row.address) {
    const err = new Error(`That transfer was sent by ${attrs.from || 'an unknown wallet'}, not by this quote's wallet`);
    err.status = 400;
    err.code = 'sender_mismatch';
    throw err;
  }
  if (attrs.to !== row.poolAddress) {
    const err = new Error(`That transfer paid ${attrs.to || 'an unknown wallet'}, not the swap pool`);
    err.status = 400;
    err.code = 'recipient_mismatch';
    throw err;
  }

  const amountBase = Number(attrs.amount);
  const expectedBase = toBase(row.mlcns);
  if (!Number.isFinite(amountBase) || amountBase <= 0) {
    const err = new Error('The transfer reported no Mallcoin amount');
    err.status = 400;
    err.code = 'unreadable_amount';
    throw err;
  }
  if (amountBase !== expectedBase) {
    const err = new Error(
      `The quote was for ${expectedBase / MICRO} MLCNS but the transfer moved ${amountBase / MICRO} MLCNS. `
      + 'Request a new quote for the amount you sent.'
    );
    err.status = 400;
    err.code = 'amount_mismatch';
    err.amountBase = amountBase;
    throw err;
  }

  return {
    txHash: clean.toUpperCase(),
    height: Number(result.height || 0) || null,
    amountBase,
    feeBase: Number(attrs.fee) || transferFeeBase(amountBase),
  };
}

/** Credit both point ledgers in one transaction, mirroring the debit side. */
async function creditPoints({ address, points }) {
  const session = await mongoose.startSession();
  let creditedUserId = null;
  let account = null;
  try {
    await session.withTransaction(async () => {
      account = await MallPointAccount.findOneAndUpdate(
        { address },
        { $inc: { balance: points, purchasedBalance: points }, $set: { lastSwapInAt: new Date() } },
        { new: true, upsert: true, setDefaultsOnInsert: true, session }
      );
      const user = await User.findOne({ walletAddress_blind: blindIndex(address) }).session(session);
      if (user) {
        creditedUserId = user._id.toString();
        await User.updateOne(
          { _id: user._id },
          { $inc: { mlpts_balance: points, mlpts_purchased_balance: points } },
          { session }
        );
      }
    });
  } finally {
    await session.endSession();
  }
  return { creditedUserId, balanceAfter: Number(account?.balance ?? points) };
}

/**
 * Settle a swap: prove the transfer, claim its hash, credit the points.
 *
 * The transfer is verified against the chain *before* the quote leaves 'quoted',
 * and the claim itself is atomic (`quoted` -> `crediting`, plus the unique index
 * on `txHash`), so two callers settling with one transfer cannot credit twice.
 * If the credit then fails the row stays at 'credit_failed' with the hash
 * attached, and calling again settles it — the holder's Mallcoin is never
 * stranded silently. A quote whose TTL has passed is still settled when its
 * transfer can be proved on-chain, so the holder is never asked to send twice.
 */
async function settleSwapToPoints({ swapId, txHash, address }) {
  if (!swapId) {
    const err = new Error('swapId is required');
    err.status = 400;
    err.code = 'missing_swap_id';
    throw err;
  }

  const row = await MallcoinSwap.findById(swapId).catch(() => null);
  if (!row) {
    const err = new Error('That swap quote does not exist');
    err.status = 404;
    err.code = 'swap_not_found';
    throw err;
  }
  if (address && row.address !== address) {
    const err = new Error('That quote belongs to a different wallet');
    err.status = 403;
    err.code = 'swap_address_mismatch';
    throw err;
  }
  if (row.status === 'credited') {
    return { ok: true, alreadySettled: true, swap: row.toJSON(), points: row.points, mlcns: row.mlcns };
  }
  // An expired quote normally dies here, but not before its transfer has been
  // checked: a holder who sent the quoted amount and came back late has already
  // paid for the trade, and refusing them would just confiscate their Mallcoin.
  // Past the grace window the rate is gone for good, and that is said plainly.
  const isExpired = row.status === 'expired'
    || (row.status === 'quoted' && row.expiresAt && row.expiresAt.getTime() < Date.now());
  const settleableExpired = isExpired && !!row.expiresAt
    && (Date.now() - row.expiresAt.getTime()) <= EXPIRED_SETTLE_GRACE_MS;
  if (isExpired && !settleableExpired) {
    if (row.status !== 'expired') {
      row.status = 'expired';
      await row.save().catch(() => {});
    }
    const err = new Error('That quote expired — request a new one to see the current rate');
    err.status = 400;
    err.code = 'quote_expired';
    throw err;
  }
  if (row.status === 'rejected') {
    const err = new Error(row.rejectReason || 'That transfer did not match the quote');
    err.status = 400;
    err.code = 'quote_rejected';
    throw err;
  }

  const retry = row.status === 'credit_failed';

  // Proof first, claim second. Claiming before the transfer was checked used to
  // consume the quote on any verification failure: an unindexed-but-real
  // transfer (the normal race when settle fires just after the broadcast) left
  // the row at 'crediting' with a hash that matched nothing, and the retry with
  // the correct hash was then refused with `quote_not_open` — Mallcoin at the
  // pool, no Mallpoints, and no way for the holder to finish the swap.
  let proof;
  try {
    proof = await verifySwapTransfer({ row, txHash });
  } catch (e) {
    // `transfer_not_found` and `transfer_failed` are not verdicts on the money:
    // the transfer may still be on its way, so the quote is left as it was.
    const transient = e.code === 'transfer_failed' || e.code === 'transfer_not_found';
    if (settleableExpired && !transient) {
      // The transfer behind that hash is provably not this quote's, and the rate it
      // was priced at is gone: the expiry is the state the holder has to act on.
      row.status = 'expired';
      await row.save().catch(() => {});
      const err = new Error('That quote expired and no transfer matching it was found on-chain — request a new one');
      err.status = 400;
      err.code = 'quote_expired';
      throw err;
    }
    if (!retry && !transient) {
      // A mismatch is permanent, so it goes on the record.
      await MallcoinSwap.updateOne(
        { _id: row._id, status: 'quoted' },
        { $set: { status: 'rejected', rejectReason: e.message } }
      ).catch(() => {});
    }
    throw e;
  }

  // A settle that arrives while an earlier one is still polling the chain (the
  // client gave up and retried) loses this race after having already been
  // credited, so it is answered as the success it is rather than a 409.
  let claimed = row;
  if (!retry) {
    try {
      claimed = await claimTransferHash(row, txHash, settleableExpired ? ['quoted', 'expired'] : ['quoted']);
    } catch (e) {
      if (e.code !== 'already_settled') throw e;
      const done = await MallcoinSwap.findById(swapId);
      return { ok: true, alreadySettled: true, swap: done.toJSON(), points: done.points, mlcns: done.mlcns };
    }
  }

  if (!retry) {
    await MallcoinSwap.updateOne(
      { _id: row._id, status: 'crediting' },
      { $set: { blockHeight: proof.height, transferAmountBase: proof.amountBase, transferFeeBase: proof.feeBase } }
    ).catch(() => {});
    claimed.blockHeight = proof.height;
    claimed.transferAmountBase = proof.amountBase;
    claimed.transferFeeBase = proof.feeBase;
  }

  let credit;
  try {
    credit = await creditPoints({ address: row.address, points: row.points });
  } catch (e) {
    await MallcoinSwap.updateOne(
      { _id: row._id },
      { $set: { status: 'credit_failed', creditError: e.message, txHash: proof.txHash } }
    ).catch(() => {});
    logger.error('swap', 'transfer verified but points credit failed — quote is recoverable', e, {
      swapId: String(row._id), address: row.address, points: row.points, txHash: proof.txHash,
    });
    const err = new Error(
      `Your ${row.mlcns} MLCNS reached the swap pool and is safe (quote ${String(row._id)}), `
      + 'but the Mallpoint credit did not complete. Settle again with the same transaction hash.'
    );
    err.status = 500;
    err.code = 'credit_failed';
    err.recoverable = true;
    throw err;
  }

  row.status = 'credited';
  row.txHash = proof.txHash;
  row.blockHeight = proof.height;
  row.transferAmountBase = proof.amountBase;
  row.transferFeeBase = proof.feeBase;
  row.creditError = null;
  row.settledAt = new Date();
  await row.save();

  // No new fiat entered the system, so — exactly like the forward conversion —
  // this row is written without affectsReserves and never moves the reserve floor.
  await recordLiquidityActivity({
    flow: 'mlcns_swap_to_points',
    stage: 'liquidity_settled',
    status: 'success',
    poolId: 2,
    walletAddress: row.address,
    amountMlcns: row.mlcns,
    fiatAmount: 0,
    creditTxHash: proof.txHash,
    // The Mallpoint side of the trade, journalled the way a purchase journals
    // `metadata.mallpointsAmount`, so the admin Mallpoints ledger can count
    // points created by a swap instead of only seeing the MLCNS that arrived.
    // A grace-window settlement is marked, because it created points at a rate
    // the oracle no longer publishes and an operator should be able to count them.
    metadata: { mlptsCredited: row.points, ...(settleableExpired ? { settledAfterExpiry: true } : {}) },
    note: `Swapped ${row.mlcns} MLCNS for ${row.points} MLPTS at ${row.proposedRate}/${row.rateScale} less ${(row.spreadBps / 100).toFixed(2)}%; Mallcoin custodied at ${row.poolAddress}. No fiat entered, so pool reserves are unchanged.`,
  }).catch(() => {});

  appendAuditEvent(
    { id: String(row.address), role: 'wallet-holder' },
    'mlcns_swap_to_points_settled',
    `wallet:${row.address}`,
    {
      userId: credit.creditedUserId || null,
      swapId: String(row._id),
      mlcns: row.mlcns,
      pointsCredited: row.points,
      proposedRate: row.proposedRate,
      spreadBps: row.spreadBps,
      poolAddress: row.poolAddress,
      txHash: proof.txHash,
      blockHeight: proof.height,
      balanceAfter: credit.balanceAfter,
      ...(settleableExpired ? { settledAfterExpiry: true } : {}),
    }
  ).catch(() => {});

  if (credit.creditedUserId) {
    emitMlptsSwapInCompleted(credit.creditedUserId, {
      input_amount: row.mlcns,
      output_amount: row.points,
      rate: `${row.mlcns / row.points} MLCNS per MLPTS`,
      swap_reference: proof.txHash,
    }).catch(() => {});
  }

  if (settleableExpired) {
    logger.warn('swap', 'settled an expired quote against a transfer that proved on-chain', {
      swapId: String(row._id), address: row.address, mlcns: row.mlcns, points: row.points,
      expiredAt: row.expiresAt?.toISOString(), txHash: proof.txHash,
    });
  }

  return {
    ok: true,
    swapId: String(row._id),
    mlcns: row.mlcns,
    points: row.points,
    pointsBalanceAfter: credit.balanceAfter,
    txHash: proof.txHash,
    blockHeight: proof.height,
    poolAddress: row.poolAddress,
    retryOfFailedCredit: retry,
    settledAfterExpiry: Boolean(settleableExpired),
  };
}

/**
 * Atomically move a quote out of 'quoted' and attach the transfer hash to it.
 *
 * A row already sitting at 'crediting' is reclaimable only with the *same* hash:
 * that is the holder retrying an attempt that was interrupted between the claim
 * and the credit, and its transfer has just been re-proved against the chain.
 * Refusing it would strand Mallcoin at the pool forever, because the row would
 * never accept the transfer that actually paid for it. A different hash for the
 * same quote is still refused, so one quote buys points once.
 */
async function claimTransferHash(row, txHash, fromStatuses = ['quoted']) {
  const clean = String(txHash || '').trim().replace(/^0x/i, '').toUpperCase();
  try {
    let res = await MallcoinSwap.updateOne(
      { _id: row._id, status: { $in: fromStatuses } },
      { $set: { status: 'crediting', txHash: clean } }
    );
    if (res.matchedCount !== 1) {
      res = await MallcoinSwap.updateOne(
        { _id: row._id, status: 'crediting', txHash: clean },
        { $set: { status: 'crediting' } }
      );
    }
    if (res.matchedCount !== 1) {
      // Best-effort read of *why* the claim lost, so a holder who is racing their
      // own retry gets "already settled" (a success) instead of "not open" (a
      // dead end). Awaited before chaining: a query-builder helper that is not
      // there must degrade to the generic 409, never become a 500.
      let now = null;
      try {
        now = await MallcoinSwap.findById(row._id);
      } catch (_) {
        now = null;
      }
      const reason = now?.status === 'credited'
        ? 'This quote has already been settled'
        : now?.status === 'crediting'
          ? 'This quote is already being settled with a different transfer'
          : 'This quote is no longer open for settlement';
      const err = new Error(reason);
      err.status = 409;
      err.code = now?.status === 'credited' ? 'already_settled' : 'quote_not_open';
      throw err;
    }
  } catch (e) {
    if (e && e.code === 11000) {
      const err = new Error('That transfer has already settled a swap — it cannot pay for a second one');
      err.status = 409;
      err.code = 'transfer_already_settled';
      throw err;
    }
    throw e;
  }
  row.status = 'crediting';
  row.txHash = clean;
  return row;
}

/** Anything settled on-chain but not credited — the operator's action list. */
async function listUncreditedSwaps({ limit = 50 } = {}) {
  const rows = await MallcoinSwap.find({ status: { $in: ['credit_failed', 'crediting'] } })
    .sort({ updatedAt: -1 })
    .limit(Math.min(Number(limit) || 50, 200));
  const owedPoints = rows.reduce((sum, r) => sum + (Number(r.points) || 0), 0);
  const heldMlcns = rows.reduce((sum, r) => sum + (Number(r.mlcns) || 0), 0);
  return { count: rows.length, owedPoints, heldMlcns, items: rows.map((r) => r.toJSON()) };
}

module.exports = {
  MICRO,
  DEFAULT_RATE_SCALE,
  QUOTE_TTL_MS,
  EXPIRED_SETTLE_GRACE_MS,
  swapSpreadBps,
  swapMinMlcns,
  swapMaxMlcns,
  swapPoolAddress,
  transferFeeBase,
  quoteSwapToPoints,
  swapStatus,
  swapHistory,
  settleSwapToPoints,
  verifySwapTransfer,
  listUncreditedSwaps,
  _resetSwapPoolCache,
};
