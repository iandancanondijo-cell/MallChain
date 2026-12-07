/* eslint-env node */
/* global require, module, process */
const axios = require('axios');
const { Buffer } = require('buffer');
const { config } = require('../config');
const { createBlockchainBreaker, createPaymentBackoff } = require('../utils/circuitBreaker');
const { paymentFailuresTotal } = require('../utils/metrics');
const { getMarketPrice } = require('./mallcoinService');
const { requireVerifiedMarketPrice } = require('./marketPriceContract');
const { checkPayoutLimits, recordPayout } = require('./treasuryLimitsService');
const logger = require('../utils/logger');

const {
  apiBaseUrl: SAFARICOM_API,
  consumerKey: SAFARICOM_KEY,
  consumerSecret: SAFARICOM_SECRET,
  b2cInitiatorName: B2C_INITIATOR_NAME,
  businessShortCode: BUSINESS_SHORT_CODE,
  securityCredential: SECURITY_CREDENTIAL,
  commandId: COMMAND_ID,
  payoutCallbackUrl: PAYOUT_CALLBACK_URL,
} = config.payment.safaricom;
const safaricomBreaker = createBlockchainBreaker();
const paymentBackoff = createPaymentBackoff();

function getProviderMode() {
  return SAFARICOM_KEY && SAFARICOM_SECRET ? 'live' : 'unconfigured';
}

/**
 * Resolve `promise` or reject after `ms`, whichever comes first. The underlying
 * query is NOT cancelled by the timeout — Mongo will still finish it — but the
 * payout path gets a bounded answer instead of waiting on mongoose's command
 * buffer, which holds a request open indefinitely while the replica set is
 * unreachable.
 */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    }),
  ]);
}

async function getSafaricomToken() {
  if (!SAFARICOM_KEY || !SAFARICOM_SECRET) {
    return null;
  }

  try {
    const auth = Buffer.from(`${SAFARICOM_KEY}:${SAFARICOM_SECRET}`).toString('base64');
    // Two attempts, and a window wide enough for Daraja's OAuth tier. This token
    // is fetched on the way to a payout whose sell transaction has ALREADY been
    // broadcast — the user's MLCNS has left their wallet — so a single 5s blip
    // here used to end the request as a permanently 'failed' withdrawal with no
    // money sent and nothing left to retry it.
    let tokenRes;
    for (let attempt = 1; ; attempt++) {
      try {
        tokenRes = await safaricomBreaker.execute(async () => {
          return await axios.get(
            `${SAFARICOM_API.replace(/\/$/, '')}/oauth/v1/generate?grant_type=client_credentials`,
            { headers: { Authorization: `Basic ${auth}` }, timeout: 15000 }
          );
        });
        break;
      } catch (err) {
        const transient = !err.response || err.response.status >= 500 || err.code === 'ECONNABORTED';
        if (!transient || attempt >= 2) throw err;
        logger.warn('b2cPayout', 'token fetch failed, retrying', { attempt, error: err.message || String(err) });
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }

    const token = tokenRes.data?.access_token;
    if (!token) throw new Error('No access token from Safaricom');
    return token;
  } catch (err) {
    logger.error('b2cPayout', 'Failed to get Safaricom token', err);
    return null;
  }
}

async function initiateB2CPayout({ sellerPhone, mlcnsAmount, saleId }) {
  // A payout is a financial action: never price it from configured defaults or
  // a legacy cache entry whose provenance cannot be proven. The caller can
  // retry after the chain read recovers; no Safaricom request has been made.
  let effectiveSellPriceKes;
  try {
    const market = await getMarketPrice();
    effectiveSellPriceKes = requireVerifiedMarketPrice(market).sellPriceKes;
  } catch (err) {
    paymentFailuresTotal.inc({ reason: 'b2c_price_unverified' });
    return {
      ok: false,
      error: 'Unable to verify the current market price right now. Please try again shortly.',
      code: 'market_price_unverified',
      retryable: true,
      providerMode: getProviderMode(),
    };
  }

  // Calculate pesa amount from MLCNS
  const pesaAmount = Math.round(mlcnsAmount * effectiveSellPriceKes * 100);
  if (!pesaAmount || pesaAmount <= 0) {
    return { ok: false, error: 'Invalid pesa amount' };
  }

  if (!SAFARICOM_KEY || !SAFARICOM_SECRET || !SECURITY_CREDENTIAL || !BUSINESS_SHORT_CODE) {
    // Held, not failed: nothing was sent to Safaricom, so this is a deployment
    // gap rather than a refused payment, and the caller's sell transaction has
    // already moved the user's MLCNS. Marking it 'failed' here used to close the
    // only door a later re-payout could walk through.
    return { ok: false, error: 'Safaricom payout is not configured yet', retryable: true, providerMode: 'unconfigured' };
  }

  // SEC3: per-tx / daily caps — checked before any Safaricom call is made.
  // A rejection here is not a hard failure; callers (routes/withdraw.js,
  // routes/buy.js's /sell) already treat a non-ok result as "hold this for
  // manual review" rather than discarding the underlying withdrawal/sale.
  const limitsCheck = await checkPayoutLimits(pesaAmount / 100);
  if (!limitsCheck.ok) {
    paymentFailuresTotal.inc({ reason: 'b2c_limit_exceeded' });
    return { ok: false, error: limitsCheck.reason, requiresApproval: true, providerMode: 'live' };
  }

  try {
    const token = await getSafaricomToken();
    if (!token) {
      paymentFailuresTotal.inc({ reason: 'b2c_token_unavailable' });
      // Retryable: the payout request was never made, so Safaricom has not
      // refused anything and the money is still ours to send.
      return { ok: false, error: 'Safaricom token could not be generated', retryable: true, providerMode: 'unconfigured' };
    }

    // Idempotency gate. Two callers re-push a payout for a sale that has
    // already broadcast: the 72h SLA sweep (retryStalledPayout) and the treasury
    // admin's retry-payout button. Without this check, re-running a transfer that
    // Safaricom ALREADY accepted — a row left 'initiated' because its callback
    // never arrived — would pay the same seller twice from the treasury. An
    // in-flight or succeeded row therefore returns its existing reference
    // instead of a new request; only a 'failed' row may be re-sent.
    const B2CPayout = require('../models/B2CPayout');
    // Bounded: an unreachable Mongo must not stall a payout indefinitely, and an
    // unreadable answer is treated as "cannot prove we have not already paid",
    // which holds the withdrawal for review rather than risking a double payment.
    let existing = null;
    try {
      existing = await withTimeout(
        B2CPayout.findOne({ saleId, payoutStatus: { $in: ['pending', 'initiated', 'succeeded'] } }),
        4000,
        'existing payout lookup'
      );
    } catch (err) {
      paymentFailuresTotal.inc({ reason: 'b2c_dedup_lookup_failed' });
      logger.warn('b2cPayout', 'could not check for an existing payout, holding', { saleId, error: err.message });
      return {
        ok: false,
        error: 'Could not confirm whether this payout was already sent, so it is being held for review.',
        requiresApproval: true,
        providerMode: 'live',
      };
    }
    if (existing) {
      logger.warn('b2cPayout', 'payout already exists for this sale, not re-sending', {
        saleId,
        payoutRef: existing.payoutRef || null,
        payoutStatus: existing.payoutStatus,
      });
      return {
        ok: true,
        payoutRef: existing.payoutRef || `B2C-${saleId}`,
        status: existing.payoutStatus,
        pesaAmount: existing.pesaAmount,
        deduplicated: true,
        providerMode: 'live',
      };
    }

    // Prepare B2C request
    const b2cPayload = {
      InitiatorName: B2C_INITIATOR_NAME,
      SecurityCredential: SECURITY_CREDENTIAL,
      CommandID: COMMAND_ID,
      Amount: pesaAmount / 100, // convert back to KES
      PartyA: BUSINESS_SHORT_CODE,
      PartyB: sellerPhone,
      Remarks: `Mallcoin redemption ${saleId}`,
      QueueTimeOutURL: PAYOUT_CALLBACK_URL,
      ResultURL: PAYOUT_CALLBACK_URL,
    };

    const b2cRes = await paymentBackoff.execute(async () => {
      try {
        return await axios.post(
          `${SAFARICOM_API.replace(/\/$/, '')}/mpesa/b2c/v1/paymentrequest`,
          b2cPayload,
          { headers: { Authorization: `Bearer ${token}` }, timeout: 10000 }
        );
      } catch (err) {
        if (err.response && err.response.status < 500) err.retryable = false;
        throw err;
      }
    }, 'b2c-payout');

    const resp = b2cRes.data || {};
    const payoutRef = resp.ConversationID || resp.conversationID || 'B2C' + Date.now();

    await recordPayout(pesaAmount / 100);

    return {
      ok: true,
      payoutRef,
      status: 'initiated',
      pesaAmount: pesaAmount / 100,
      providerMode: 'live',
      raw: resp,
    };
  } catch (err) {
    logger.warn('b2cPayout', 'B2C payout initiation failed', { error: err.message || String(err) });
    paymentFailuresTotal.inc({ reason: 'b2c_initiation_error' });
    // Safaricom answered -> the payment was refused, and that is terminal.
    // No answer at all (timeout, connection reset, 5xx) -> the request may have
    // been accepted, so this is held for a human to confirm against Daraja
    // rather than closed as 'failed'. Auto-retrying it could pay twice;
    // marking it failed strands the user's MLCNS with nothing left to re-send.
    const refusedByProvider = Boolean(err.response);
    return {
      ok: false,
      error: refusedByProvider
        ? (err.response.data?.errorMessage || err.message || 'Safaricom refused the payout')
        : 'Payout initiation did not reach Safaricom — awaiting confirmation',
      requiresApproval: !refusedByProvider,
      providerMode: 'live',
    };
  }
}

async function handlePayoutCallback(callbackData) {
  const B2CPayout = require('../models/B2CPayout');
  const MallcoinSale = require('../models/MallcoinSale');
  const WithdrawalRequest = require('../models/WithdrawalRequest');
  const { recordWithdrawLiquidityActivity } = require('./liquidityActivityService');
  const result = callbackData?.Result || {};

  if (!result.ConversationID && !result.conversationID) {
    return { ResultCode: 1 };
  }

  const payoutRef = result.ConversationID || result.conversationID;
  const resultCode = result.ResultCode || 0;
  const resultDesc = result.ResultDesc || '';

  const payout = await B2CPayout.findOne({ payoutRef });
  if (!payout) {
    return { ResultCode: 0 };
  }

  // Safaricom retries a callback it didn't get ResultCode 0 for, and our own
  // DLQ (paymentCallbackQueue) can also replay this payload — once a payout
  // has already reached a terminal state, re-applying it would re-save the
  // sale/withdrawal and re-emit liquidity activity for something already done.
  if (payout.payoutStatus === 'succeeded' || payout.payoutStatus === 'failed') {
    logger.info('b2cPayout', 'ignoring duplicate payout callback delivery — already processed', { payoutRef, status: payout.payoutStatus });
    return { ResultCode: 0 };
  }

  if (resultCode === 0) {
    payout.payoutStatus = 'succeeded';
    payout.payoutResult = result;
  } else {
    payout.payoutStatus = 'failed';
    payout.payoutError = resultDesc;
    paymentFailuresTotal.inc({ reason: 'b2c_callback_failed' });
  }

  payout.payoutAttemptedAt = new Date();
  await payout.save();

  if (payout.saleId) {
    const sale = await MallcoinSale.findOne({ saleId: payout.saleId });
    if (sale) {
      sale.status = resultCode === 0 ? 'completed' : 'failed';
      if (resultCode !== 0) {
        sale.reason = resultDesc || 'Cash-out payout failed.';
      }
      await sale.save();
    }
  }

  const withdrawal = await WithdrawalRequest.findOne({
    $or: [{ payoutRef }, { saleId: payout.saleId }, { withdrawalId: payout.saleId }],
  });
  if (withdrawal) {
    withdrawal.status = resultCode === 0 ? 'completed' : 'failed';
    withdrawal.payoutRef = payoutRef;
    withdrawal.notes =
      resultCode === 0
        ? 'Safaricom payout completed successfully.'
        : resultDesc || 'Safaricom payout failed.';
    await withdrawal.save();

    // Terminal payout transitions were silent to users: the callback moved the
    // withdrawal to completed/failed but nothing told them. Fire-and-forget
    // via the template engine (wallet.withdrawal_completed requires amount,
    // asset, tx_status, reference_id; wallet.withdrawal_failed requires
    // amount, asset, user_safe_reason, reference_id). A notification failure
    // must never affect callback acknowledgement.
    const { emitWithdrawalCompleted, emitWithdrawalFailed, userIdForAddress, userSafeReason } = require('./activityEvents');
    userIdForAddress(withdrawal.walletAddress)
      .then((uid) => {
        if (!uid) return undefined;
        if (resultCode === 0) {
          return emitWithdrawalCompleted(uid, {
            amount: Number(withdrawal.amountMlcns),
            asset: 'MLCNS',
            tx_status: 'completed',
            reference_id: payoutRef || withdrawal.withdrawalId,
            // Safaricom redelivers this callback until it gets a 200, so without
            // a key the holder got one "paid" email per retry.
            eventId: `withdrawal.completed:${withdrawal.withdrawalId}`,
            referenceId: payoutRef || withdrawal.withdrawalId,
          });
        }
        return emitWithdrawalFailed(uid, {
          amount: Number(withdrawal.amountMlcns),
          asset: 'MLCNS',
          user_safe_reason: userSafeReason(resultDesc, 'The Safaricom payout for your withdrawal could not be completed. Our team has been alerted.'),
          reference_id: payoutRef || withdrawal.withdrawalId,
          eventId: `withdrawal.failed:${withdrawal.withdrawalId}`,
          referenceId: payoutRef || withdrawal.withdrawalId,
        });
      })
      .catch(() => {});

    await recordWithdrawLiquidityActivity(
      resultCode === 0 ? 'payout_completed' : 'payout_failed',
      withdrawal,
      {
        status: resultCode === 0 ? 'success' : 'failed',
        payoutRef,
        providerMode: getProviderMode(),
        reason: resultCode === 0 ? undefined : withdrawal.notes,
        metadata: { callbackResult: result },
      }
    );

    // Safaricom has now refused this payout for good, so if the MLCNS behind it
    // already left the user's wallet at the sell step, they are owed it back
    // (services/withdrawalRefundService.js). Fired off the response path on
    // purpose: a refund signs a transaction and polls for its confirmation, and
    // Daraja re-delivers a callback it doesn't get a fast ResultCode for.
    // The service decides whether anything is actually owed — with no
    // `sellTxHash` the wallet never lost the MLCNS and there is nothing to return.
    if (resultCode !== 0) {
      require('./withdrawalRefundService')
        .refundFailedWithdrawal(withdrawal, { trigger: 'payout_callback' })
        .then((outcome) => {
          if (outcome.action !== 'refunded') {
            logger.info('b2cPayout', 'payout failed without an MLCNS refund', {
              withdrawalId: withdrawal.withdrawalId,
              action: outcome.action,
              reason: outcome.reason,
            });
          }
        })
        .catch(() => {});
    }
  } else {
    await recordWithdrawLiquidityActivity(
      resultCode === 0 ? 'payout_completed' : 'payout_failed',
      payout,
      {
        status: resultCode === 0 ? 'success' : 'failed',
        payoutRef,
        providerMode: getProviderMode(),
        reason: resultCode === 0 ? undefined : resultDesc,
        metadata: { callbackResult: result },
      }
    );
  }

  return { ResultCode: 0 };
}

module.exports = {
  initiateB2CPayout,
  handlePayoutCallback,
  getProviderMode,
};
