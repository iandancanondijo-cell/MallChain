/* eslint-env node */
/* global require, module, process */
// Extracted from routes/buy.js's POST /sell handler so the exact same
// broadcast -> burn -> payout sequence is callable from two places: the
// synchronous /sell request and the liquidity queue release path. The final
// verified-price preflight runs before any mutation or signature consumption.
const axios = require('axios');
const logger = require('../utils/logger');
const { config } = require('../config');
const { executeSellBurnWorkflow } = require('./sellBurnService');
const { initiateB2CPayout } = require('./b2cPayoutService');
const { getMarketPrice } = require('./mallcoinService');
const { requireVerifiedMarketPrice } = require('./marketPriceContract');
const B2CPayout = require('../models/B2CPayout');
const { recordWithdrawLiquidityActivity } = require('./liquidityActivityService');
const { emitWithdrawalProcessing, emitWithdrawalFailed, userIdForAddress } = require('./activityEvents');
const { checkWalletWithdrawalAge, describeWalletAgeBlock } = require('./walletAgeService');

/**
 * Email the holder of a wallet address about a withdrawal outcome
 * (fire-and-forget). A notification failure must never affect settlement.
 */
function notifySeller(sellerAddress, emit, data) {
  userIdForAddress(sellerAddress)
    .then((uid) => uid && emit(uid, data))
    .catch(() => {});
}

function getProviderMode() {
  return config.payment.safaricom.consumerKey && config.payment.safaricom.consumerSecret ? 'live' : 'unconfigured';
}

// Same env knob and default as withdrawalSlaService.js's MAX_DELAY_HOURS; read
// here rather than imported because that module reaches back to this one through
// withdrawalLiquidityQueueService, and a top-level require would be a cycle.
const WITHDRAWAL_MAX_DELAY_HOURS = (() => {
  const n = Number(process.env.WITHDRAWAL_MAX_DELAY_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 72;
})();

/**
 * Broadcasts a signed sell transaction. Returns a normalized result rather
 * than throwing, and classifies a Cosmos SDK sequence-mismatch error
 * distinctly — that's the specific failure mode a held (queued_liquidity)
 * transaction hits if the signer broadcasts anything else from that address
 * while it waits, per mallcoinTx.ts baking the account's *current* sequence
 * into the signature at sign time.
 */
async function broadcastSignedTx(txBytes) {
  const CHAIN_REST = process.env.CHAIN_REST_URL || process.env.VITE_CHAIN_REST || 'http://localhost:1317';
  const payload = { tx_bytes: txBytes, mode: config.chain.broadcastMode || 'BROADCAST_MODE_SYNC' };

  let chainResp;
  try {
    const resp = await axios.post(`${CHAIN_REST}/cosmos/tx/v1beta1/txs`, payload, { timeout: 10000 });
    chainResp = resp.data || {};
  } catch (err) {
    return { ok: false, sequenceMismatch: false, reason: err.message || 'broadcast failed' };
  }

  const txHash = chainResp.tx_response?.txhash || chainResp.txhash || null;
  const code = chainResp.tx_response?.code || chainResp.code || 0;

  if (code && code !== 0) {
    const rawLog = chainResp.tx_response?.raw_log || chainResp.raw_log || `code ${code}`;
    const sequenceMismatch = /account sequence mismatch|incorrect account sequence/i.test(rawLog);
    return { ok: false, sequenceMismatch, reason: rawLog, txHash };
  }

  return { ok: true, txHash };
}

/**
 * The broadcast -> burn -> B2C-payout sequence, unchanged from the original
 * inline /sell handler. Returns { status, body } for the caller to forward
 * as an HTTP response (the synchronous /sell path) or just inspect (the
 * queue-release path, which has no HTTP response to send).
 */
async function executeSellSettlement({ sale, withdrawal, txBytes, amount, phone, sellerAddress, saleId, withdrawalId, estimatedKes, saleSummary }) {
  // This is the last server-side gate before a signed sale can be broadcast and
  // burned. It deliberately runs before any record mutation or held-signature
  // consumption so a temporary chain-price outage leaves the withdrawal intact
  // and retryable.
  try {
    requireVerifiedMarketPrice(await getMarketPrice());
  } catch (err) {
    return {
      status: 503,
      body: {
        error: 'Unable to verify the current market price right now. Please try again shortly.',
        code: 'market_price_unverified',
        retryable: true,
      },
    };
  }

  // Wallet-age withdrawal rule, re-checked here rather than only at the
  // submission endpoint: this function is what actually moves value, and it
  // has callers beyond POST /api/buy/sell — the liquidity queue release
  // (withdrawalLiquidityQueueService.js) settles withdrawals that were filed
  // earlier, possibly before the rule existed. Refusing at the last step
  // before broadcast is the difference between a policy and a suggestion.
  // Nothing is written or broadcast when this fails.
  const ageCheck = await checkWalletWithdrawalAge(sellerAddress);
  if (!ageCheck.ok) {
    return {
      status: 403,
      body: {
        error: describeWalletAgeBlock(ageCheck),
        code: ageCheck.code,
        details: ageCheck,
      },
    };
  }

  if (!txBytes || typeof txBytes !== 'string') {
    sale.status = 'failed';
    sale.reason = 'txBytes (base64) required';
    withdrawal.status = 'failed';
    withdrawal.notes = sale.reason;
    await withdrawal.save();
    await recordWithdrawLiquidityActivity('cashout_rejected', withdrawal, {
      status: 'failed',
      saleId,
      reason: sale.reason,
    });
    await sale.save();
    return { status: 400, body: { error: 'txBytes must be provided as base64 string' } };
  }

  // Consume a queued signature only after every pre-broadcast gate has passed.
  // If price verification or wallet-age validation fails above, the encrypted
  // pendingTxBytes remain on the sale for the next queue scan.
  if (sale.pendingTxBytes) {
    sale.pendingTxBytes = null;
    sale.pendingTxBytesSetAt = null;
  }

  const broadcastResult = await broadcastSignedTx(txBytes);

  if (!broadcastResult.ok && !broadcastResult.sequenceMismatch) {
    sale.status = 'failed';
    sale.reason = broadcastResult.reason;
    withdrawal.status = 'failed';
    withdrawal.notes = broadcastResult.reason;
    await withdrawal.save();
    await recordWithdrawLiquidityActivity('sell_broadcast_failed', withdrawal, {
      status: 'failed',
      saleId,
      sellTxHash: broadcastResult.txHash || null,
      reason: broadcastResult.reason,
    });
    await sale.save();
    notifySeller(sellerAddress, emitWithdrawalFailed, {
      amount: Number(amount),
      asset: 'MLCNS',
      user_safe_reason: 'The cash-out transfer could not be processed. Your MLCNS is still in your wallet.',
      reference_id: withdrawalId,
      eventId: `withdrawal.failed:${withdrawalId}:broadcast`,
      referenceId: withdrawalId,
    });
    const isNetworkError = !broadcastResult.txHash && !broadcastResult.reason?.includes('code');
    return isNetworkError
      ? { status: 503, body: { error: 'Blockchain broadcast failed', details: broadcastResult.reason } }
      : { status: 400, body: { error: 'Transaction failed', details: broadcastResult.reason } };
  }

  if (!broadcastResult.ok && broadcastResult.sequenceMismatch) {
    // The signed tx is now stale (the account's on-chain sequence moved on
    // while this withdrawal was held) — held again, not broadcastable as-is,
    // needs POST /sell/:saleId/resign with a freshly-signed tx bytes.
    sale.status = 'resign_required';
    sale.reason = broadcastResult.reason;
    withdrawal.status = 'resign_required';
    withdrawal.notes = 'Held transaction went stale (account sequence moved) — a fresh signature is required.';
    await withdrawal.save();
    await recordWithdrawLiquidityActivity('withdraw_resign_required', withdrawal, {
      status: 'pending',
      saleId,
      reason: broadcastResult.reason,
    });
    await sale.save();
    return { status: 409, body: { error: withdrawal.notes, code: 'resign_required', details: { saleId, withdrawalId } } };
  }

  const txHash = broadcastResult.txHash;
  sale.status = 'broadcasted';
  sale.txHash = txHash;
  withdrawal.sellTxHash = txHash;
  withdrawal.status = 'pending_review';
  withdrawal.notes = 'Sell transfer broadcasted successfully; running burn and payout steps.';
  await withdrawal.save();
  await recordWithdrawLiquidityActivity('sell_broadcasted', withdrawal, {
    status: 'success',
    saleId,
    sellTxHash: txHash,
    fiatAmount: estimatedKes,
    note: 'Signed MLCNS sell transfer broadcasted to Mallchain.',
  });

  // "Broadcasted" is not "paid": the wallet notification for this step says
  // processing, and wallet.withdrawal_completed is reserved for the B2C
  // callback that proves the money actually reached the phone.
  notifySeller(sellerAddress, emitWithdrawalProcessing, {
    amount: Number(amount),
    asset: 'MLCNS',
    reference_id: txHash || withdrawalId,
    eventId: `withdrawal.processing:${txHash || withdrawalId}`,
    referenceId: txHash || withdrawalId,
  });

  // No key is handed in: sellBurnService resolves the operator signing key
  // through utils/signingKeys — Vault first, environment fallback only outside
  // production. Reading `process.env.OPERATOR_MNEMONIC` here is what made a
  // Vault-backed deployment unable to burn at all.
  const burnResult = await executeSellBurnWorkflow({
    saleId,
    amount,
    txHash,
    sale,
  });

  await sale.save();
  withdrawal.burnTxHash = burnResult.burnTxHash || withdrawal.burnTxHash;
  // The payout is not gated on the burn (the holder has been paid from the
  // pool either way), but the note and the activity row must not claim the
  // burn happened when it did not — until MsgBurnMallcoin existed this always
  // claimed success. See sellBurnService.js.
  withdrawal.notes = burnResult.burnExecuted
    ? 'Sell broadcast succeeded and the burn share was destroyed on-chain.'
    : `Sell broadcast succeeded; the burn share did NOT execute${
        burnResult.burnError ? ` (${burnResult.burnError})` : ''
      }. The treasury still holds it — see the sale's burnStatus.`;
  await withdrawal.save();
  await recordWithdrawLiquidityActivity(burnResult.burnExecuted ? 'burn_recorded' : 'burn_failed', withdrawal, {
    status: burnResult.burnExecuted ? 'success' : 'failed',
    saleId,
    sellTxHash: txHash,
    burnTxHash: burnResult.burnTxHash,
    note: burnResult.burnExecuted
      ? 'Cash-out burn and treasury split recorded.'
      : `Cash-out burn did not execute on-chain: ${burnResult.burnError || 'unknown reason'}. Treasury share recorded as unburned.`,
    metadata: {
      burnAmount: burnResult.burnAmount,
      treasuryAmount: burnResult.treasuryAmount,
      burnPercentage: burnResult.burnPercentage,
      burnExecuted: burnResult.burnExecuted,
      burnedTotalAfter: burnResult.burnedTotalAfter,
    },
  });

  // What actually happened to the KES, which is the only half of a cash-out the
  // user asked for: 'initiated' (Safaricom accepted the B2C transfer), 'held'
  // (outcome unknown, a re-push is scheduled) or 'refused' (Safaricom answered
  // "no"). Before this, the endpoint answered 200 {success:true} for all three,
  // which is the reported bug: the wallet said the payout was running while no
  // money had been sent. The sell itself has already broadcast at this point in
  // every branch, so none of these may be phrased as "nothing happened".
  let payoutState = 'refused';
  let payoutRef = null;
  let payoutPending = false;
  let payoutError = null;
  let settlementThrew = false;
  try {
    const payoutResult = await initiateB2CPayout({ sellerPhone: phone, mlcnsAmount: amount, saleId });

    if (payoutResult.ok) {
      payoutState = 'initiated';
      payoutRef = payoutResult.payoutRef;
      // Upsert rather than create: saleId is unique on B2CPayout, and this path
      // is also how a re-pushed payout (SLA sweep / admin retry after a
      // 'failed' row) gets recorded. A plain create threw a duplicate-key error
      // on exactly the retry that was supposed to rescue a stranded withdrawal.
      const payout = await B2CPayout.findOneAndUpdate(
        { saleId },
        {
          $set: {
            sellerPhone: phone,
            sellerAddress,
            amount,
            pesaAmount: payoutResult.pesaAmount,
            txHash,
            payoutRef,
            payoutStatus: 'initiated',
            payoutAttemptedAt: new Date(),
          },
          $unset: { payoutError: '' },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      logger.info('buy', 'B2C payout initiated', { payoutId: payout?._id, ref: payoutRef, deduplicated: payoutResult.deduplicated === true });
      withdrawal.status = 'payout_initiated';
      withdrawal.payoutRef = payoutRef;
      withdrawal.amountKes = payoutResult.pesaAmount || withdrawal.amountKes;
      withdrawal.notes = 'Safaricom payout initiated for the cash-out.';
      await withdrawal.save();
      await recordWithdrawLiquidityActivity('payout_initiated', withdrawal, {
        status: 'pending',
        saleId,
        payoutRef,
        sellTxHash: txHash,
        burnTxHash: burnResult.burnTxHash,
        fiatAmount: payoutResult.pesaAmount || estimatedKes,
        providerMode: payoutResult.providerMode,
        note: 'Safaricom payout has been initiated for the withdrawal.',
      });
    } else {
      logger.warn('buy', 'B2C payout initiation failed', { error: payoutResult.error, requiresApproval: payoutResult.requiresApproval, retryable: payoutResult.retryable });
      const heldForRetry = Boolean(payoutResult.requiresApproval || payoutResult.retryable);
      payoutState = heldForRetry ? 'held' : 'refused';
      payoutError = payoutResult.error || 'Safaricom payout initiation failed.';
      payoutPending = true;
      // Both outcomes stay on the platform's clock. The sell has already
      // broadcast and the MLCNS is burned, so closing the withdrawal as `failed`
      // here — which is what this used to do for a definite Safaricom refusal —
      // took it out of the SLA sweep (`HELD_STATUSES`), the Treasury countdown
      // and the "settle now" action, and left a paid-for-but-unpaid seller with
      // nothing but an admin button someone had to notice. `pending_review` with
      // `sellTxHash` set is the state the sweep already knows how to resolve: it
      // re-pushes the payout at the ceiling, and the dedup gate in
      // initiateB2CPayout keeps that re-push from paying a sale twice.
      withdrawal.status = 'pending_review';
      withdrawal.slaDeadlineAt = withdrawal.slaDeadlineAt
        || new Date(Date.now() + WITHDRAWAL_MAX_DELAY_HOURS * 36e5);
      withdrawal.notes = payoutError;
      await withdrawal.save();
      await recordWithdrawLiquidityActivity(
        'payout_requires_review',
        withdrawal,
        {
          status: 'pending',
          saleId,
          sellTxHash: txHash,
          burnTxHash: burnResult.burnTxHash,
          fiatAmount: estimatedKes,
          providerMode: payoutResult.providerMode,
          reason: payoutResult.error,
        }
      );
      if (!heldForRetry) {
        notifySeller(sellerAddress, emitWithdrawalFailed, {
          amount: Number(amount),
          asset: 'MLCNS',
          user_safe_reason: 'Safaricom refused the M-Pesa payment for your cash-out, so it has not been paid yet. Your MALL was already sold and is held on your behalf — the payment is queued for retry and our team has been alerted.',
          reference_id: withdrawalId,
          // Distinct from the broadcast-failure key above: the same withdrawal can
          // legitimately reach both states, and a retry of this route must not
          // re-email.
          eventId: `withdrawal.refused:${withdrawalId}`,
          referenceId: withdrawalId,
        });
      }
    }
  } catch (payoutErr) {
    logger.error('buy', 'B2C payout error', payoutErr);
    payoutError = payoutErr.message || 'Safaricom payout error.';
    if (payoutState !== 'initiated') {
      // initiateB2CPayout returns a structured failure rather than throwing, so
      // an escape here means the request never completed (breaker open, bug) —
      // Safaricom has not refused a payment it never saw. Holding is the only
      // honest state: the sale already broadcast, the MLCNS is gone, and closing
      // the withdrawal as 'failed' took it out of every recovery path (the SLA
      // sweep only reads queued_liquidity/pending_review/resign_required).
      payoutState = 'held';
      withdrawal.notes = `The M-Pesa payout could not be started (${payoutError}). Your MLCNS was already sold — the payment is queued for retry and our team has been alerted.`;
    } else {
      // Safaricom had already issued a reference; this throw came from our own
      // bookkeeping after that. A re-push would pay the same sale twice, so this
      // one is held for a human to check against Daraja instead.
      withdrawal.notes = `${payoutError} — the payout reference was already issued, so this needs a manual check against Safaricom rather than a re-send.`;
    }
    payoutPending = true;
    withdrawal.status = 'pending_review';
    withdrawal.slaDeadlineAt = withdrawal.slaDeadlineAt
      || new Date(Date.now() + WITHDRAWAL_MAX_DELAY_HOURS * 36e5);
    await withdrawal.save();
    // No failure email here: the payment is held, not lost. wallet.withdrawal_failed
    // is reserved for a refusal (the branch above) and for the callback saying
    // Safaricom tried and failed — the SLA sweep owns telling the holder what
    // happens at the deadline.
    await recordWithdrawLiquidityActivity('payout_requires_review', withdrawal, {
      status: 'pending',
      saleId,
      sellTxHash: txHash,
      burnTxHash: burnResult.burnTxHash,
      fiatAmount: estimatedKes,
      providerMode: getProviderMode(),
      reason: payoutError,
    });
  }

  // `success` now means what the user thinks it means: the cash-out completed.
  // The on-chain leg can succeed while the KES leg does not, so each payout
  // state answers with its own status, and none of them claims money moved.
  const shared = {
    saleId,
    withdrawalId,
    txHash,
    payoutRef,
    payoutPending,
    payoutStatus: payoutState,
    fundsMoved: true,
    burnAmount: burnResult.burnAmount,
    treasuryAmount: burnResult.treasuryAmount,
    burnPercentage: burnResult.burnPercentage,
    burnTxHash: burnResult.burnTxHash,
    providerMode: getProviderMode(),
    network: 'mlcoin',
  };

  if (payoutState === 'initiated') {
    return {
      status: 200,
      body: {
        ...shared,
        success: true,
        moneySent: false,
        message: 'M-Pesa payout started. The transfer is processing on Safaricom — you will get a notification the moment it lands.',
        sale: saleSummary ? await saleSummary(sale) : undefined,
      },
    };
  }

  // Held payouts carry the payment ceiling so the UI can show a deadline
  // instead of an open-ended "processing". Read off the record rather than
  // imported from withdrawalSlaService: that module reaches back here through
  // withdrawalLiquidityQueueService, so requiring it at this point is a load
  // cycle. `holdForLiquidity` stamps slaDeadlineAt; a payout that held without
  // ever being queued derives it from when the wait started.
  const ceilingOrigin = withdrawal.slaDeadlineAt
    ? null
    : (withdrawal.queuedAt || withdrawal.createdAt || new Date());
  const resolveBy = withdrawal.slaDeadlineAt
    || (ceilingOrigin ? new Date(new Date(ceilingOrigin).getTime() + WITHDRAWAL_MAX_DELAY_HOURS * 36e5) : null);

  if (payoutState === 'held') {
    return {
      status: 202,
      body: {
        ...shared,
        success: false,
        moneySent: false,
        code: 'payout_on_hold',
        error: payoutError || 'The M-Pesa payout could not be started yet.',
        resolveBy,
        maxDelayHours: WITHDRAWAL_MAX_DELAY_HOURS,
        message: 'Your MLCNS was sold and is with us, but the M-Pesa payment has not gone out yet. It is queued for retry and will be paid, or returned to your wallet, by the deadline shown.',
        sale: saleSummary ? await saleSummary(sale) : undefined,
      },
    };
  }

  const refusal = {
    ...shared,
    success: false,
    moneySent: false,
    code: 'payout_refused',
    error: payoutError || 'Safaricom refused the payout.',
    resolveBy,
    maxDelayHours: WITHDRAWAL_MAX_DELAY_HOURS,
    message: 'The sell went through on-chain, but Safaricom refused the M-Pesa payment. Do not submit the same cash-out again — your MLCNS has already left your wallet. Our team has been alerted and will pay it or return the coins.',
  };

  return {
    status: 502,
    // `details` mirrors the whole outcome because the client's fetch layer only
    // surfaces error/code/message/details for a non-2xx response. Without it a
    // 502 reads as "the cash-out failed, try again", which is exactly the
    // double-sell this response exists to prevent.
    body: {
      ...refusal,
      details: refusal,
      sale: saleSummary ? await saleSummary(sale) : undefined,
    },
  };
}

module.exports = { executeSellSettlement, broadcastSignedTx, getProviderMode };
