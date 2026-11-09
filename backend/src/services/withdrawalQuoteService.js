/**
 * Withdrawal (cash-out) quote builder.
 *
 * The platform owner asked for withdrawals to be allowed but for the user to
 * see the full arithmetic BEFORE the request is accepted. Two things were
 * wrong with the old flow:
 *
 *   1. `GET /api/buy/sell/preview` showed a rate and an estimate, but not the
 *      on-chain transfer fee. MsgTransferMallcoin charges
 *      `fee = floor(amount * 97 / 10_000_000)` (0.00097%) ON TOP of the amount
 *      (x/mlcoin/keeper/msg_server_transfer_mallcoin.go), so a user who tried
 *      to cash out their whole wallet got a confusing on-chain
 *      "insufficient balance" after signing, and nobody saw the true debit.
 *   2. Nothing bound the number the user reviewed to the number that got
 *      submitted — the price ticks every 100 blocks, so a preview could go
 *      stale between "review" and "accept".
 *
 * This service is the single source for both: it computes the authoritative
 * breakdown from live chain state, and (when the client asks to accept) issues
 * a short-lived quote the submission must match.
 *
 * All chain arithmetic is done in BigInt base units (1 MLCNS = 1e6 units) so
 * the displayed numbers match what the module will actually move, to the unit.
 */
const crypto = require('crypto');
const User = require('../models/user');
const { blindIndex } = require('../utils/fieldEncryption');
const { getMarketPrice, getWalletBalance } = require('./mallcoinService');
const { checkSellLiquidity } = require('./sellGateService');
const { checkMinimumWithdrawal } = require('./withdrawalMinimumService');
const { checkWeeklyWithdrawalLimit, WEEKLY_WITHDRAWAL_LIMIT } = require('./withdrawalRateLimitService');
const { requireApprovedAmlReview, AML_WITHDRAWAL_THRESHOLD_KES } = require('./withdrawalAmlGateService');
const { getEffectiveBurnRate, calculateBurnSplit } = require('./burnCalculator');
const { getCirculatingSupply } = require('./supplyService');
const logger = require('../utils/logger');

// --- on-chain constants, mirrored from x/mlcoin/keeper/msg_server_transfer_mallcoin.go
const MLCNS_BASE_UNITS = 1_000_000n;
const TRANSFER_FEE_NUM = 97n;
const TRANSFER_FEE_DEN = 10_000_000n; // 97/10,000,000 = 0.00097 %
const MIN_TRANSFER_FEE_UNITS = 1n;    // the module never charges a zero fee

/**
 * The fee as a human-readable percentage. Said from the constants rather than
 * typed out, because the Go comment next to the formula calls this "0.0097%"
 * and is off by a factor of ten — 97/1e7 is 0.0000097, i.e. 0.00097%. Quoting
 * the wrong rate on a money screen is exactly the kind of thing this breakdown
 * exists to prevent, so it is derived here.
 */
const TRANSFER_FEE_PERCENT = ((Number(TRANSFER_FEE_NUM) / Number(TRANSFER_FEE_DEN)) * 100).toFixed(5);

// Gas is estimated client-side at signing time (simulation against the node),
// so this is the range we can honestly quote before a tx exists.
const GAS_FEE_STAKE_ESTIMATE = '≈ 1,000 stake';

const QUOTE_TTL_SECONDS = 180;
const QUOTE_PREFIX = 'withdrawQuote:';

// The browser signs `Math.floor(amount * 1e6)` base units
// (mallchain-os-v14/src/services/mallcoinTx.ts), so the quote must floor the
// same way or the fee and net figures would be a rounding step off the tx.
const units = (mlcns) => BigInt(Math.floor(Number(mlcns) * 1e6));
const toMlcns = (u) => Number(u) / 1e6;
const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** The module's own fee formula, in base units. */
function transferFeeUnits(amountUnits) {
  const fee = (amountUnits * TRANSFER_FEE_NUM) / TRANSFER_FEE_DEN;
  return fee === 0n && amountUnits > 0n ? MIN_TRANSFER_FEE_UNITS : fee;
}

/**
 * Largest MLCNS amount whose `amount + fee` still fits in `availableUnits`,
 * i.e. the real meaning of "Max" in a cash-out form.
 */
function maxSellableUnits(availableUnits) {
  if (availableUnits <= 0n) return 0n;
  let a = (availableUnits * TRANSFER_FEE_DEN) / (TRANSFER_FEE_DEN + TRANSFER_FEE_NUM);
  const fits = (x) => x + transferFeeUnits(x) <= availableUnits;
  while (!fits(a)) a -= 1n;
  while (a + 1n > 0n && fits(a + 1n)) a += 1n;
  return a > 0n ? a : 0n;
}

function getRedis() {
  return global.redisClient;
}

/**
 * Compute the full cash-out arithmetic from live chain + pool state.
 * Read-only: nothing is created and no money moves.
 */
async function buildWithdrawalBreakdown({ amount, sellerAddress }) {
  const marketPrice = await getMarketPrice();
  const sellPriceKes = Number(marketPrice?.sellPriceKes || 0);

  const amountUnits = units(amount);
  const feeUnits = transferFeeUnits(amountUnits);
  const debitedUnits = amountUnits + feeUnits;
  const grossKes = round2(toMlcns(amountUnits) * sellPriceKes);

  const out = {
    ok: true,
    // Carried on the quote so verifyQuote can bind an issued quote to the
    // wallet it was computed for (a quote for wallet A must not be spendable
    // by wallet B), and so the settlement check has it without re-parsing.
    sellerAddress: sellerAddress || null,
    amount: toMlcns(amountUnits),
    sellPriceKes,
    grossKes,

    // What leaves the wallet, and why it is more than `amount`.
    transferFeeMlcns: toMlcns(feeUnits),
    transferFeeUnits: feeUnits.toString(),
    transferFeePercent: TRANSFER_FEE_PERCENT,
    totalMlcnsDebited: toMlcns(debitedUnits),
    gasFeeStake: GAS_FEE_STAKE_ESTIMATE,

    // What arrives in KES. Safaricom's B2C fee is borne by the platform, so
    // the user's net is the gross — said out loud rather than left implied.
    providerFeeKes: 0,
    netKes: grossKes,
    settlementCurrency: 'KES',
  };

  // The wallet's own capacity to fund this, including the vesting rule: a
  // wallet with ANY unreleased locked amount cannot transfer at all, so
  // "available" alone would be a lie for those holders.
  if (sellerAddress) {
    try {
      const w = await getWalletBalance(sellerAddress);
      const balanceU = BigInt(w.balance || '0');
      const lockedU = BigInt(w.locked || '0');
      const availableU = BigInt(w.available || '0');
      const maxUnits = maxSellableUnits(availableU);
      out.wallet = {
        address: sellerAddress,
        balanceMlcns: toMlcns(balanceU),
        lockedMlcns: toMlcns(lockedU),
        availableMlcns: toMlcns(availableU),
        maxSellableMlcns: toMlcns(maxUnits),
        // keeper: `if wallet.Locked > 0 → ErrLockedFunds` until UnlockTime passes
        transferable: lockedU === 0n,
        // getWalletBalance already returns epoch milliseconds (or null)
        unlockTime: w.unlockTime ? new Date(Number(w.unlockTime)).toISOString() : null,
      };
      out.exceedsBalance = debitedUnits > availableU;
    } catch (err) {
      logger.warn('withdrawalQuote', 'wallet balance unavailable', { error: err.message });
      out.wallet = null;
      out.exceedsBalance = false;
    }

    out.rateLimit = await checkWeeklyWithdrawalLimit(sellerAddress);
    const aml = await requireApprovedAmlReview(sellerAddress, grossKes);
    // Whether this address is linked to a registered account — the AML gate
    // itself does not report it, and the UI needs it to explain why a
    // verification is impossible until the wallet is linked
    // (same lookup buy.js's preview does).
    const walletLinked = Boolean(await User.findOne({ walletAddress_blind: blindIndex(sellerAddress) }).select('_id').lean());
    out.aml = {
      required: aml.required,
      thresholdKes: aml.thresholdKes,
      reviewStatus: aml.reviewStatus,
      reviewId: aml.reviewId || null,
      ok: aml.ok,
      walletLinked,
    };
  } else {
    out.rateLimit = { ok: true, count: 0, limit: WEEKLY_WITHDRAWAL_LIMIT, nextAvailableAt: null };
    out.aml = {
      required: false,
      thresholdKes: AML_WITHDRAWAL_THRESHOLD_KES,
      reviewStatus: 'none',
      walletLinked: null,
    };
  }

  out.minimum = checkMinimumWithdrawal(grossKes);
  const liquidity = await checkSellLiquidity(grossKes);

  // What happens to the MLCNS after it lands in the protocol's cash-out
  // wallet: a share is burned, the rest is treasury. This used to be a
  // hardcoded 30% in the preview while settlement read the real BurnPolicy.
  // Same call the settlement makes (sellBurnService.js), same floor().
  out.burn = { burnPercentage: 30, burnAmount: Math.floor(out.amount * 0.3), treasuryAmount: Math.floor(out.amount * 0.7), source: 'default' };
  try {
    const supply = await getCirculatingSupply();
    const rate = await getEffectiveBurnRate('cash_out', supply);
    const split = calculateBurnSplit(Math.floor(out.amount), rate);
    out.burn = { ...split, source: 'policy', circulatingSupply: supply };
  } catch (err) {
    logger.warn('withdrawalQuote', 'burn policy unavailable, showing default split', { error: err.message });
  }
  out.burnPercentage = out.burn.burnPercentage;
  out.burnAmount = out.burn.burnAmount;
  out.treasuryAmount = out.burn.treasuryAmount;

  out.liquidity = {
    ok: liquidity.ok,
    reserveKes: liquidity.reserveKes,
    error: liquidity.ok ? null : liquidity.error,
    wouldQueue: !liquidity.ok,
  };
  out.settlement = liquidity.ok
    ? { mode: 'instant', label: 'Paid out to M-Pesa as soon as the signed transaction lands' }
    : { mode: 'queued_liquidity', label: 'Queued — the pool KES side cannot cover this yet, so your MLCNS stays in your wallet until liquidity recovers' };

  // The rows the UI renders verbatim. Keeping them server-side means the
  // screen can never drift from the arithmetic that was actually checked.
  out.breakdown = [
    { key: 'rate', label: 'Sell price', value: `${sellPriceKes.toFixed(2)} KES / MLCNS`, note: 'On-chain price, updated every 100 blocks' },
    { key: 'send', label: 'MLCNS you sell', value: `${out.amount.toFixed(2)} MLCNS` },
    { key: 'fee', label: 'On-chain transfer fee', value: `− ${out.transferFeeMlcns.toFixed(6)} MLCNS`, note: `${TRANSFER_FEE_PERCENT}% of the amount, charged on top by the mlcoin module` },
    { key: 'debited', label: 'Total taken from your wallet', value: `${out.totalMlcnsDebited.toFixed(6)} MLCNS`, emphasise: true },
    { key: 'gross', label: 'Value of the MLCNS sold', value: `${grossKes.toFixed(2)} KES` },
    { key: 'provider', label: 'M-Pesa payout fee', value: '0.00 KES', note: 'Absorbed by the platform' },
    { key: 'gas', label: 'Network fee', value: out.gasFeeStake, note: 'Paid in `stake` gas, not deducted from your KES' },
    { key: 'burn', label: `Token burn (${out.burn.burnPercentage}% of the MLCNS sold)`, value: `${out.burn.burnAmount} MLCNS burned`, note: `${out.burn.treasuryAmount} MLCNS goes to the protocol treasury. This is what happens to the coin after the sale — it does not reduce your KES.` },
    { key: 'net', label: 'You receive', value: `${out.netKes.toFixed(2)} KES`, emphasise: true },
  ];

  // Server-side fingerprint: if the price ticks between review and accept,
  // this hash changes and the submission is rejected until the user re-reviews.
  out.fingerprint = crypto
    .createHash('sha256')
    .update([sellPriceKes, out.amount, out.transferFeeUnits, out.netKes, out.wallet?.maxSellableMlcns ?? '', out.settlement.mode].join('|'))
    .digest('hex')
    .slice(0, 32);
  out.generatedAt = new Date().toISOString();
  return out;
}

async function saveQuote(quote) {
  const redis = getRedis();
  if (!redis) return null; // fail open: no Redis → the client just re-previews
  const quoteId = crypto.randomBytes(16).toString('hex');
  const flat = {};
  for (const [k, v] of Object.entries(quote)) {
    flat[k] = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
  flat.quoteId = quoteId;
  await redis.hmset(QUOTE_PREFIX + quoteId, flat);
  await redis.expire(QUOTE_PREFIX + quoteId, QUOTE_TTL_SECONDS);
  return { quoteId, expiresIn: QUOTE_TTL_SECONDS };
}

async function loadQuote(quoteId) {
  const redis = getRedis();
  if (!redis || !quoteId) return null;
  const data = await redis.hgetall(QUOTE_PREFIX + quoteId);
  if (!data || !data.quoteId) return null;
  return data;
}

/**
 * Called by POST /api/buy/sell when the client brings a quoteId. A quote is
 * only accepted if the numbers still hold; an absent quoteId is tolerated so
   the already-deployed frontend keeps working until it is replaced.
 */
async function verifyQuote({ quoteId, amount, sellerAddress }) {
  if (!quoteId) return { ok: true, presented: false };
  const stored = await loadQuote(quoteId);
  if (!stored) return { ok: false, code: 'quote_expired', error: 'That cash-out quote expired. Ask for a fresh calculation and review it again.' };
  if (Math.abs(Number(stored.amount) - toMlcns(units(amount))) > 1e-9) {
    return { ok: false, code: 'quote_amount_mismatch', error: 'The amount you are submitting no longer matches the cash-out you reviewed.' };
  }
  if (sellerAddress && stored.sellerAddress && stored.sellerAddress !== sellerAddress) {
    return { ok: false, code: 'quote_wallet_mismatch', error: 'That quote was issued for a different wallet.' };
  }
  const fresh = await buildWithdrawalBreakdown({ amount, sellerAddress: stored.sellerAddress || sellerAddress });
  if (fresh.fingerprint !== stored.fingerprint) {
    return { ok: false, code: 'quote_stale', error: 'The on-chain price or pool state moved since you reviewed this cash-out.', current: fresh };
  }
  return { ok: true, presented: true, quote: stored, netKes: Number(stored.netKes) };
}

module.exports = {
  buildWithdrawalBreakdown,
  verifyQuote,
  loadQuote,
  saveQuote,
  transferFeeUnits,
  maxSellableUnits,
  QUOTE_TTL_SECONDS,
  MLCNS_BASE_UNITS,
};
