/* eslint-env node */
/* global require, module, process */
const express = require('express');
const crypto = require('crypto');

const router = express.Router();
const logger = require('../utils/logger')

const WithdrawalRequest = require('../models/WithdrawalRequest');
const B2CPayout = require('../models/B2CPayout');
const { initiateB2CPayout } = require('../services/b2cPayoutService');
const { validateRequest } = require('../utils/validationSchemas');
const schemas = require('../utils/validationSchemas');
const idempotency = require('../middleware/idempotency');
const { config } = require('../config');
const { checkWalletWithdrawalAge, describeWalletAgeBlock } = require('../services/walletAgeService');
const { recordWithdrawLiquidityActivity } = require('../services/liquidityActivityService');
const { emitWithdrawalRequested, userIdForAddress } = require('../services/activityEvents');
const { requireAdmin } = require('../middleware/adminAuth');
const optionalAuth = require('../middleware/optionalAuth');
const { ownsRecord, redactIdentity } = require('../utils/recordOwnership');
const { appendAuditEvent } = require('../services/auditChainService');
const { describeSla } = require('../services/withdrawalSlaService');
const { requireVerifiedWalletForCashout } = require('../services/unverifiedSpendService');
// This mirror is one of the two ways a withdrawal reaches 'completed' — the
// other is the payout callback itself, which writes a reserve-moving ledger row
// and is synced by liquidityActivityService. A movement that settles without
// writing its own row has to announce itself, or the pool keeps counting money
// that is already gone for up to a cache TTL. announceExternalFlow runs the same
// component registry that a journaled row does (pool ledger, buy gate, chain
// mirror, and on a real settlement the wallet room), so there is only ever one
// definition of "everything heard about it".
const { announceExternalFlow } = require('../services/flowSyncService');

function autoPayoutEnabled() {
  return config.payment.safaricom.autoPayoutEnabled;
}

async function syncWithdrawalStatus(withdrawal) {
  if (!withdrawal?.payoutRef) return withdrawal;

  const payout = await B2CPayout.findOne({ payoutRef: withdrawal.payoutRef });
  if (!payout) return withdrawal;

  let changed = false;
  if (payout.payoutStatus === 'succeeded' && withdrawal.status !== 'completed') {
    withdrawal.status = 'completed';
    withdrawal.notes = 'B2C payout completed successfully.';
    changed = true;
  } else if (payout.payoutStatus === 'failed' && withdrawal.status !== 'failed') {
    withdrawal.status = 'failed';
    withdrawal.notes = payout.payoutError || 'B2C payout failed.';
    changed = true;
  }
  if (changed) {
    await withdrawal.save();
    // The WithdrawalRequest post-save hook journals a `refund` row when a
    // payout transitions to refunded, and that row syncs itself. This covers
    // the two transitions that write no row of their own — completed (the
    // till has paid) and failed (the hold is released) — both of which change
    // what the pool may draw.
    //
    // 'completed' publishes to the owner's wallet room; 'failed' does not,
    // because for a review-mode cash-out a failed payout leaves the user's MLCNS
    // exactly where it was. For a SIGNED sell it doesn't — the transfer already
    // broadcast — and that is what the refund below is for: it returns the MLCNS
    // on-chain and moves the row to 'refunded', which does publish.
    announceExternalFlow({
      flow: 'withdraw',
      stage: `payout_status_mirror_${withdrawal.status}`,
      status: withdrawal.status === 'completed' ? 'success' : 'failed',
      // Both outcomes change the drawable figure, so both drop the pool cache
      // — the same defensive behaviour this line had before the registry
      // existed.
      affectsReserves: true,
      withdrawalId: withdrawal.withdrawalId,
      saleId: withdrawal.saleId || null,
      payoutRef: withdrawal.payoutRef || null,
      walletAddress: withdrawal.walletAddress,
      amountMlcns: Number(withdrawal.amountMlcns) || 0,
      fiatAmount: Number(withdrawal.amountKes) || 0,
      currency: withdrawal.currency || 'KES',
      note: withdrawal.notes,
    });

    if (withdrawal.status === 'failed') {
      // Required lazily: the refund service pulls the chain-signing stack, which
      // has no business being loaded by a route that only reports a status.
      const { refundFailedWithdrawal } = require('../services/withdrawalRefundService');
      // Not awaited: this signs and confirms a chain transaction, and a status
      // read must not block on it. A refund left claimed-but-unfinished here is
      // picked up by the hourly sweep, never by the next read — the claim is what
      // stops two writers from signing the same MLCNS twice.
      refundFailedWithdrawal(withdrawal, { trigger: 'payout_status_mirror' }).catch(() => {});
    }
  }

  return withdrawal;
}

function withdrawalSummary(withdrawal) {
  return {
    withdrawalId: withdrawal.withdrawalId,
    status: withdrawal.status,
    payoutRef: withdrawal.payoutRef || null,
    notes: withdrawal.notes || null,
    amountMlcns: withdrawal.amountMlcns,
    amountKes: withdrawal.amountKes,
    currency: withdrawal.currency,
    walletAddress: withdrawal.walletAddress,
    phone: WithdrawalRequest.decryptPhone(withdrawal).phone,
    settlementMode: withdrawal.settlementMode || 'review',
    saleId: withdrawal.saleId || null,
    sellTxHash: withdrawal.sellTxHash || null,
    burnTxHash: withdrawal.burnTxHash || null,
    // The 72-hour promise, in the response the user's own screen reads: while
    // a payment is held (queued_liquidity / pending_review / resign_required)
    // this names the instant by which it is paid, re-pushed or closed with the
    // user's MLCNS left untouched. See services/withdrawalSlaService.js.
    sla: describeSla(withdrawal),
    // What became of the MLCNS after a payout died, so the holder's own screen
    // can show "returned to your wallet" with a transaction hash instead of
    // leaving them reading `failed` (see services/withdrawalRefundService.js).
    refund: withdrawal.refundState
      ? {
        state: withdrawal.refundState,
        amountMlcns: withdrawal.refundAmountMlcns ?? null,
        txHash: withdrawal.refundTxHash || null,
        refundedAt: withdrawal.refundedAt || null,
      }
      : null,
    updatedAt: withdrawal.updatedAt,
    createdAt: withdrawal.createdAt,
  };
}

router.get('/config', async (_req, res) => {
  return res.json({
    ok: true,
    payoutProvider: 'safaricom_mpesa',
    providerMode:
      config.payment.safaricom.consumerKey && config.payment.safaricom.consumerSecret
        ? 'live'
        : 'unconfigured',
    configured: {
      payout:
        Boolean(config.payment.safaricom.consumerKey && config.payment.safaricom.consumerSecret) &&
        Boolean(config.payment.safaricom.securityCredential && config.payment.safaricom.businessShortCode),
      receiver: Boolean(config.payment.safaricom.cashoutReceiverAddress),
    },
    autoPayoutEnabled: autoPayoutEnabled(),
    settlement: {
      chainBackedCashout: true,
      sellRoute: '/api/buy/sell',
      cashoutReceiverAddress: config.payment.safaricom.cashoutReceiverAddress || null,
    },
    envPlacementFile: '.env',
    envKeys: config.payment.envPlacement || [],
  });
});

// initiateB2CPayout moves real money via Safaricom B2C with no dedupe key of
// its own — a client retry (timeout, double-tap) previously meant a second
// real payout for the same withdrawal intent. Require an Idempotency-Key so
// a retried request returns the cached first response instead of paying out
// twice.
//
// Unlike /api/buy/sell, this route has no way to prove the caller actually
// controls `walletAddress` — there's no signed txBytes here, just a plain
// body. It exists for staff to file a cash-out request on a customer's
// behalf during manual review, not for a customer's browser to call
// directly (the frontend never calls it). requireAdmin closes what was
// otherwise an unauthenticated path to create fabricated withdrawal records
// — and, if ENABLE_WITHDRAWAL_AUTO_PAYOUT is on, trigger a real Safaricom
// payout to an attacker-supplied phone number for a self-declared amount.
router.post('/mpesa', requireAdmin, idempotency({ required: true }), validateRequest(schemas.withdrawMpesaSchema), async (req, res) => {
  try {
    const { walletAddress, phone, amountMlcns, amountKes, currency } = req.validatedBody;
    const withdrawalId = crypto.randomBytes(12).toString('hex');

    try {
      await requireVerifiedWalletForCashout(walletAddress);
    } catch (error) {
      if (error.code === 'kyc_verification_required') {
        return res.status(error.status).json({ ok: false, error: error.code, message: error.message, details: error.details });
      }
      throw error;
    }

    // Wallet-age withdrawal rule, applied to the staff-filed path too. It is
    // the same rule as POST /api/buy/sell and the settlement itself, so an
    // admin cannot route around it by filing the request by hand; a payout
    // for a wallet under the minimum simply isn't available through any
    // caller. (A genuine exception is a human decision made outside this
    // API, not a bug in it.)
    const ageCheck = await checkWalletWithdrawalAge(walletAddress);
    if (!ageCheck.ok) {
      return res.status(403).json({
        ok: false,
        error: describeWalletAgeBlock(ageCheck),
        code: ageCheck.code,
        details: ageCheck,
      });
    }

    const withdrawal = await WithdrawalRequest.create({
      withdrawalId,
      walletAddress,
      phone,
      amountMlcns,
      amountKes,
      currency,
      status: 'pending_review',
      notes: 'Awaiting settlement review before fiat payout.',
      settlementMode: 'review',
    });
    // Tamper-evident chain audit: this endpoint can trigger a REAL Safaricom
    // B2C payout when auto-payout is on — privileged money-moving action.
    // Phone is PII and deliberately excluded; the rest is hash-only anyway.
    appendAuditEvent(
      { id: String(req.user?._id || req.user?.id || 'admin'), role: String(req.user?.role || 'admin') },
      'withdrawal_request_created',
      `withdrawal:${withdrawalId}`,
      { walletAddress, amountMlcns, amountKes, currency, autoPayoutEnabled: autoPayoutEnabled() }
    );
    await recordWithdrawLiquidityActivity('withdraw_request_created', withdrawal, {
      status: 'pending',
      providerMode:
        config.payment.safaricom.consumerKey && config.payment.safaricom.consumerSecret ? 'live' : 'unconfigured',
      note: 'Manual withdrawal request created for fiat settlement review.',
    });

    // The request was silent to the wallet holder (this route is staff-filed
    // on the customer's behalf). Same convention as buy.js's /sell: resolve
    // the holder from the wallet address and emit wallet.withdrawal_requested
    // fire-and-forget — required fields amount, asset, destination_short,
    // reference_id; a missing one makes dispatchEvent reject the event.
    userIdForAddress(walletAddress)
      .then((uid) => uid && emitWithdrawalRequested(uid, {
        amount: Number(amountMlcns),
        asset: 'MLCNS',
        destination_short: 'Safaricom M-Pesa',
        reference_id: withdrawalId,
        eventId: `withdrawal.requested:${withdrawalId}`,
        referenceId: withdrawalId,
      }))
      .catch(() => {});

    if (!autoPayoutEnabled()) {
      return res.status(202).json({
        ok: true,
        withdrawalId,
        status: withdrawal.status,
        settlementMode: withdrawal.settlementMode,
        message: 'Withdrawal request received and queued for review.',
      });
    }

    const payoutResult = await initiateB2CPayout({
      sellerPhone: phone,
      mlcnsAmount: amountMlcns,
      saleId: `withdrawal-${withdrawalId}`,
    });

    if (!payoutResult.ok) {
      // A cap rejection or temporary price-verification outage means this
      // withdrawal is still valid and held for review, not a dead end.
      const heldForRetry = Boolean(payoutResult.requiresApproval || payoutResult.retryable);
      withdrawal.status = heldForRetry ? 'pending_review' : 'failed';
      withdrawal.notes = payoutResult.error || 'Automatic payout initiation failed.';
      await withdrawal.save();
      await recordWithdrawLiquidityActivity(
        heldForRetry ? 'withdraw_payout_requires_review' : 'withdraw_payout_failed',
        withdrawal,
        {
          status: heldForRetry ? 'pending' : 'failed',
          payoutRef: payoutResult.payoutRef,
          providerMode: payoutResult.providerMode,
          reason: withdrawal.notes,
        }
      );
      return res.status(heldForRetry ? 202 : 502).json({
        ok: heldForRetry,
        withdrawalId,
        status: withdrawal.status,
        code: payoutResult.code,
        error: withdrawal.notes,
      });
    }

    withdrawal.status = 'payout_initiated';
    withdrawal.payoutRef = payoutResult.payoutRef;
    withdrawal.notes = 'Automatic payout initiated with Safaricom.';
    await withdrawal.save();

    await B2CPayout.create({
      saleId: `withdrawal-${withdrawalId}`,
      sellerPhone: phone,
      sellerAddress: walletAddress,
      amount: amountMlcns,
      pesaAmount: payoutResult.pesaAmount || amountKes,
      payoutRef: payoutResult.payoutRef,
      payoutStatus: 'initiated',
    });
    await recordWithdrawLiquidityActivity('withdraw_payout_initiated', withdrawal, {
      status: 'pending',
      payoutRef: payoutResult.payoutRef,
      fiatAmount: payoutResult.pesaAmount || amountKes,
      providerMode: payoutResult.providerMode,
      note: 'Safaricom payout initiated for withdrawal request.',
    });

    return res.status(202).json({
      ok: true,
      withdrawalId,
      payoutRef: payoutResult.payoutRef,
      status: withdrawal.status,
      settlementMode: withdrawal.settlementMode,
      message: 'Withdrawal payout initiated successfully.',
    });
  } catch (error) {
    logger.error('withdraw', 'withdraw mpesa error', error);
    return res.status(500).json({ error: error.message || 'withdrawal failed' });
  }
});

router.get('/status/:withdrawalId', optionalAuth, async (req, res) => {
  try {
    const withdrawal = await WithdrawalRequest.findOne({ withdrawalId: req.params.withdrawalId });
    if (!withdrawal) return res.status(404).json({ error: 'withdrawal not found' });

    await syncWithdrawalStatus(withdrawal);

    const summary = withdrawalSummary(withdrawal);
    return res.json(ownsRecord(req.user, withdrawal) ? summary : redactIdentity(summary));
  } catch (error) {
    logger.error('withdraw', 'withdraw status error', error);
    return res.status(500).json({ error: error.message || 'status failed' });
  }
});

module.exports = router;
