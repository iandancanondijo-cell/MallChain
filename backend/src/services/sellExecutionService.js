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
const { emitWithdrawalCompleted, emitWithdrawalFailed, userIdForAddress } = require('./activityEvents');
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

  notifySeller(sellerAddress, emitWithdrawalCompleted, {
    amount: Number(amount),
    asset: 'MLCNS',
    tx_status: 'broadcasted',
    reference_id: txHash || withdrawalId,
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

  let payoutRef = null;
  let payoutPending = false;
  try {
    const payoutResult = await initiateB2CPayout({ sellerPhone: phone, mlcnsAmount: amount, saleId });

    if (payoutResult.ok) {
      payoutRef = payoutResult.payoutRef;
      const payout = await B2CPayout.create({
        saleId,
        sellerPhone: phone,
        sellerAddress,
        amount,
        pesaAmount: payoutResult.pesaAmount,
        txHash,
        payoutRef,
        payoutStatus: 'initiated',
      });
      logger.info('buy', 'B2C payout initiated', { payoutId: payout._id, ref: payoutRef });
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
      payoutPending = heldForRetry;
      withdrawal.status = heldForRetry ? 'pending_review' : 'failed';
      withdrawal.notes = payoutResult.error || 'Safaricom payout initiation failed.';
      await withdrawal.save();
      await recordWithdrawLiquidityActivity(
        heldForRetry ? 'payout_requires_review' : 'payout_initiation_failed',
        withdrawal,
        {
          status: heldForRetry ? 'pending' : 'failed',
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
          user_safe_reason: 'The Safaricom payout for your cash-out could not be started. Our team has been alerted.',
          reference_id: withdrawalId,
        });
      }
    }
  } catch (payoutErr) {
    logger.error('buy', 'B2C payout error', payoutErr);
    withdrawal.status = 'failed';
    withdrawal.notes = payoutErr.message || 'Safaricom payout error.';
    await withdrawal.save();
    notifySeller(sellerAddress, emitWithdrawalFailed, {
      amount: Number(amount),
      asset: 'MLCNS',
      user_safe_reason: 'The Safaricom payout for your cash-out could not be started. Our team has been alerted.',
      reference_id: withdrawalId,
    });
    await recordWithdrawLiquidityActivity('payout_initiation_failed', withdrawal, {
      status: 'failed',
      saleId,
      sellTxHash: txHash,
      burnTxHash: burnResult.burnTxHash,
      fiatAmount: estimatedKes,
      providerMode: getProviderMode(),
      reason: payoutErr.message || String(payoutErr),
    });
  }

  return {
    status: 200,
    body: {
      success: true,
      saleId,
      withdrawalId,
      txHash,
      payoutRef,
      payoutPending,
      burnAmount: burnResult.burnAmount,
      treasuryAmount: burnResult.treasuryAmount,
      burnPercentage: burnResult.burnPercentage,
      burnTxHash: burnResult.burnTxHash,
      providerMode: getProviderMode(),
      sale: saleSummary ? await saleSummary(sale) : undefined,
      network: 'mlcoin',
    },
  };
}

module.exports = { executeSellSettlement, broadcastSignedTx, getProviderMode };
