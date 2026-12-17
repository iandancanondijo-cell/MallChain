const axios = require('axios');
const mongoose = require('mongoose');
const logger = require('../utils/logger');
const { AppError, ErrorCodes } = require('../utils/errorHandler');
const {
  getWalletBalance,
  getMarketPrice,
  getActivityMetrics,
  isValidAddress,
} = require('../services/mallcoinService');
const { signAndBroadcastTransfer } = require('../services/mallcoinTxBuilder');
const { requireVerifiedMarketPrice } = require('../services/marketPriceContract');
const { recordTransferActivity } = require('../services/liquidityActivityService');
const activityEvents = require('../services/activityEvents');
const { config } = require('../config');

const CHAIN_RPC = process.env.CHAIN_RPC || 'http://localhost:26657';
const CHAIN_REST = (config.chain.rest || 'http://localhost:1317').replace(/\/$/, '');

function normalizeTxBytes(txBytes) {
  if (!txBytes) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'txBytes is required', 400);
  }
  if (Array.isArray(txBytes)) {
    return Buffer.from(Uint8Array.from(txBytes)).toString('base64');
  }
  if (typeof txBytes !== 'string') {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'txBytes must be a base64 string', 400);
  }
  try {
    Buffer.from(txBytes, 'base64')
    return txBytes
  } catch (e) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'txBytes is not valid base64', 400, {
      error: e.message,
    })
  }
}

async function broadcastTx(txBytes, mode = 'BROADCAST_MODE_SYNC') {
  const broadcastUrl = `${CHAIN_REST}/cosmos/tx/v1beta1/txs`;
  const payload = {
    tx_bytes: normalizeTxBytes(txBytes),
    mode,
  };

  try {
    const response = await axios.post(broadcastUrl, payload, {
      timeout: 10000,
      headers: { 'Content-Type': 'application/json' },
    });
    return response.data || {};
  } catch (err) {
    logger.error('sendController.broadcastTx', 'Broadcast failed', err, { broadcastUrl });
    if (err.code === 'ECONNREFUSED' || err.message?.includes('ECONNREFUSED')) {
      throw new AppError(ErrorCodes.BLOCKCHAIN_UNAVAILABLE, 'Blockchain is not responding', 503, {
        broadcastUrl,
      });
    }
    if (err.code === 'ECONNABORTED' || err.message?.includes('timeout')) {
      throw new AppError(ErrorCodes.RPC_TIMEOUT, 'Blockchain request timed out', 504, {
        broadcastUrl,
      });
    }
    throw new AppError(ErrorCodes.RPC_ERROR, 'Blockchain broadcast error', 503, {
      broadcastUrl,
      responseStatus: err.response?.status,
      responseData: err.response?.data,
    });
  }
}

exports.broadcastTx = broadcastTx;

/**
 * Off-chain guardrails check before broadcasting a transfer.
 *
 * - frozen wallet           -> 423 wallet_frozen (never broadcast)
 * - outside guardrails      -> 202 held: the signed tx is stored off-chain in
 *                               a 24-hour cooling-off hold (HeldTransfer) and
 *                               released by jobs/heldTransferReleaseJob.js
 * - within guardrails       -> null (proceed with the ordinary broadcast)
 *
 * Fails open: when the guard store is unreachable or errors, the transfer
 * proceeds so a guardrails outage cannot block money movement. Skipped when
 * mongoose is not connected (unit tests / pre-DB boot).
 */
async function applyWalletGuard({ req, from, recipients, isBatch, totalAmount, txBytes, memo }) {
  if (mongoose.connection.readyState !== 1) return null;
  const userId = req.user?._id || req.user?.id;
  if (!userId || !from) return null;
  try {
    const guardrails = require('../services/walletGuardrailsService');
    const impact = await guardrails.evaluateImpact({ userId, walletAddress: from, amount: totalAmount });
    if (!impact.allowed || impact.frozen) {
      return {
        status: 423,
        body: {
          success: false,
          error: 'wallet_frozen',
          message: impact.message,
          frozenUntil: impact.frozenUntil,
        },
      };
    }
    if (impact.requiresCoolingOff) {
      const held = await guardrails.createHeldTransfer({
        userId,
        walletAddress: from,
        recipients,
        isBatch,
        txBytes,
        memo,
        reasons: impact.reasons,
      });
      logger.info('sendMallcoins', 'transfer placed in cooling-off hold', {
        from,
        totalAmount,
        holdId: String(held._id || held.id),
        releaseAt: held.releaseAt,
        reasons: impact.reasons,
      });
      return {
        status: 202,
        held: true,
        body: {
          success: true,
          held: true,
          holdId: String(held._id || held.id),
          heldUntil: held.releaseAt,
          amount: totalAmount,
          reasons: impact.reasons,
          coolingOffHours: impact.coolingOffHours,
          message: impact.message,
        },
      };
    }
    return null;
  } catch (err) {
    logger.warn('sendMallcoins', 'wallet guard check skipped (non-fatal)', {
      error: err?.message || String(err),
    });
    return null;
  }
}

/**
 * Send mallcoins from one wallet to another
 * POST /api/send/mallcoins
 * Body: { from, to, amount, txBytes (optional, pre-signed) }
 */
exports.sendMallcoins = async (req, res) => {
  const body = req.validatedBody || req.body;
  const { from, to, amount, txBytes } = body;
  const isBatch = Array.isArray(body.recipients) && body.recipients.length > 0;
  const recipients = isBatch
    ? body.recipients.map((r) => ({ to: r.to, amount: Number(r.amount) }))
    : [{ to, amount: Number(amount) }];
  const totalAmount = recipients.reduce((sum, r) => sum + r.amount, 0);

  logger.info('sendMallcoins', 'Processing mallcoin transfer', isBatch
    ? { from, recipients: recipients.length, totalAmount }
    : { from, to, amount });

  if (!from || !recipients.length || recipients.some((r) => !r.to || !Number.isFinite(r.amount) || r.amount <= 0)) {
    throw new AppError(
      ErrorCodes.INVALID_REQUEST_FORMAT,
      isBatch
        ? 'Missing or invalid fields: from, recipients[{to, amount}]'
        : 'Missing required fields: from, to, amount',
      400
    );
  }

  const fromNormalized = String(from).trim().toLowerCase();
  if (recipients.some((r) => String(r.to).trim().toLowerCase() === fromNormalized)) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'You cannot send to your own wallet address.', 400, {
      code: 'cannot_send_to_self',
    });
  }

  const normalizedTxBytes = normalizeTxBytes(txBytes);
  const txBytesPreview = `${normalizedTxBytes.slice(0, 24)}... (len=${normalizedTxBytes.length})`;
  logger.debug('sendMallcoins', 'txBytes preview', { txBytesPreview });

  const guardDecision = await applyWalletGuard({
    req,
    from,
    recipients,
    isBatch,
    totalAmount,
    txBytes: normalizedTxBytes,
    memo: body.memo || '',
  });
  if (guardDecision) {
    if (guardDecision.held) res.locals.guardHeld = true;
    return res.status(guardDecision.status).json(guardDecision.body);
  }

  const chainResp = await broadcastTx(normalizedTxBytes);
  const txHash = chainResp.tx_response?.txhash || chainResp.txhash;
  const code = chainResp.tx_response?.code || chainResp.code;

  if (code && code !== 0) {
    const errorLog = chainResp.tx_response?.raw_log || chainResp.raw_log;
    logger.warn('sendMallcoins', 'Transaction failed on chain', { code, txHash, errorLog });
    throw new AppError(
      ErrorCodes.INVALID_TRANSACTION,
      'Transaction failed during broadcast',
      400,
      { code, txHash, errorLog }
    );
  }

  logger.info('sendMallcoins', 'Transaction broadcast successfully', isBatch
    ? { txHash, from, recipients: recipients.length, totalAmount }
    : { txHash, from, to, amount });

  // Guardrails bucket debit: the send has settled on-chain, so earmark it
  // against the wallet's virtual buckets (safe-to-spend first, then
  // essentials, then savings). Fire-and-forget — a guard write failure must
  // never fail a settled transfer.
  const guardUserId = req.user?._id || req.user?.id;
  if (guardUserId && txHash && mongoose.connection.readyState === 1) {
    try {
      require('../services/walletGuardrailsService')
        .recordSend({ userId: guardUserId, walletAddress: from, amount: totalAmount })
        .catch((guardErr) => logger.warn('sendMallcoins', 'guard bucket debit failed (non-fatal)', {
          txHash,
          error: guardErr?.message || String(guardErr),
        }));
    } catch (guardErr) {
      logger.warn('sendMallcoins', 'guard bucket hook failed (non-fatal)', {
        txHash,
        error: guardErr?.message || String(guardErr),
      });
    }
  }

  // Pool-ledger coverage: every confirmed P2P MLCNS transfer lands in the
  // liquidity activity ledger as an informational row (affectsReserves:
  // false — peer-to-peer movement shifts no fiat into or out of the pool).
  // Fire-and-forget: a ledger write failure must never fail a settled
  // transfer; the miss is logged instead. Batch tx: one row per recipient.
  const transferActorId = req.user?._id || req.user?.id;
  for (const recipient of recipients) {
    try {
      Promise.resolve(recordTransferActivity({
        from,
        to: recipient.to,
        amountMlcns: recipient.amount,
        txHash,
        userId: transferActorId ? String(transferActorId) : undefined,
        stage: 'p2p_transfer_broadcasted',
      })).catch((ledgerErr) => logger.warn('sendMallcoins', 'pool-activity ledger write failed (non-fatal)', {
        txHash,
        to: recipient.to,
        error: ledgerErr.message || String(ledgerErr),
      }));
    } catch (hookErr) {
      logger.warn('sendMallcoins', 'pool-activity ledger hook failed (non-fatal)', {
        txHash,
        to: recipient.to,
        error: hookErr?.message || String(hookErr),
      });
    }
  }

  // Wallet-activity emails for both holders. The previous call passed the
  // raw payload ({txHash, from, to, denom}) instead of the template's field
  // names (asset / recipient_display / tx_hash_short), so validateRequired
  // rejected every dispatch and no transfer email ever reached anyone.
  // Fire-and-forget: a notification failure must never fail a settled transfer.
  const senderId = req.user?._id || req.user?.id;
  if (senderId && txHash) {
    activityEvents.emitTransferSent(senderId.toString(), {
      amount: isBatch ? totalAmount : amount,
      asset: 'MLCNS',
      recipient_display: isBatch ? `${recipients.length} recipients` : activityEvents.displayAddress(to),
      transaction_status: 'broadcasted',
      tx_hash_short: `${String(txHash).slice(0, 12)}…`,
      // Without an eventId the engine's dedup cannot fire at all (it falls back
      // to a fresh UUID each call), so a retried request emailed twice. The hash
      // is the transaction's own identity; the listener's later
      // "confirmed on-chain" email keys on a different eventId on purpose.
      eventId: `transfer.broadcast:${txHash}`,
      referenceId: txHash,
    }).catch(() => {});
  }
  if (txHash) {
    for (const recipient of recipients) {
      activityEvents.userIdForAddress(recipient.to)
        .then((recipientId) => {
          if (!recipientId) return;
          return activityEvents.emitTransferReceived(recipientId, {
            amount: recipient.amount,
            asset: 'MLCNS',
            sender_display: activityEvents.displayAddress(from),
            reference_id: txHash,
            eventId: `transfer.received:${txHash}:${recipientId}`,
            referenceId: txHash,
          }).catch(() => {});
        })
        .catch(() => {});
    }
  }
  if (isBatch) {
    return res.json({
      success: true,
      txHash,
      from,
      amount: totalAmount,
      recipients,
      network: config.chain.id,
      denom: 'MLCNS',
    });
  }
  return res.json({
    success: true,
    txHash,
    from,
    to,
    amount,
    network: config.chain.id,
    denom: 'MLCNS',
  });
};

/**
 * Process payment using mallcoins
 * POST /api/send/payment
 * Body: { buyerAddress, sellerAddress, amountKES, description }
 */
exports.processPayment = async (req, res) => {
  const body = req.validatedBody || req.body;
  const { buyerAddress, sellerAddress, amountKES, txBytes, description } = body;

  logger.info('processPayment', 'Processing mallcoin payment', { buyerAddress, sellerAddress, amountKES });

  if (!buyerAddress || !sellerAddress || !amountKES) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'Missing required payment fields', 400);
  }
  if (String(buyerAddress).trim().toLowerCase() === String(sellerAddress).trim().toLowerCase()) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'You cannot pay your own wallet address.', 400, {
      code: 'cannot_send_to_self',
    });
  }

  const normalizedTxBytes = normalizeTxBytes(txBytes);

  const chainResp = await broadcastTx(normalizedTxBytes);
  const txHash = chainResp.tx_response?.txhash || chainResp.txhash;
  const code = chainResp.tx_response?.code || chainResp.code;

  if (code && code !== 0) {
    const errorLog = chainResp.tx_response?.raw_log || chainResp.raw_log;
    logger.warn('processPayment', 'Payment transaction failed', { code, txHash, errorLog });
    // The route throws, so the person sees the failure in the app — but only if
    // they are still looking at it. Wallet.withdrawal_failed already emails for
    // the other money path, so a rejected payment must not be the exception.
    const payerId = req.user?._id || req.user?.id;
    if (payerId && txHash) {
      activityEvents.emitTransferFailed(payerId.toString(), {
        amount: amountKES,
        asset: 'KES',
        user_safe_reason: activityEvents.userSafeReason(errorLog),
        eventId: `transfer.failed:${txHash}`,
        referenceId: txHash,
      }).catch(() => {});
    }
    throw new AppError(
      ErrorCodes.INVALID_TRANSACTION,
      'Payment transaction failed',
      400,
      { code, txHash, errorLog }
    );
  }

  logger.info('processPayment', 'Payment broadcast confirmed', { txHash, buyerAddress, sellerAddress, amountKES });
  // Same template-field fix as sendMallcoins. amountKES is the only amount
  // this route carries (the MLCNS figure is inside the opaque signed tx),
  // so the email states it honestly in KES.
  const payerId = req.user?._id || req.user?.id;
  if (payerId && txHash) {
    activityEvents.emitTransferSent(payerId.toString(), {
      amount: amountKES,
      asset: 'KES',
      recipient_display: activityEvents.displayAddress(sellerAddress),
      transaction_status: 'broadcasted',
      tx_hash_short: `${String(txHash).slice(0, 12)}…`,
      eventId: `transfer.broadcast:${txHash}`,
      referenceId: txHash,
    }).catch(() => {});
  }
  // The seller's money arrived whether or not they are watching their own
  // screen; resolve them the same way the withdrawal routes do.
  if (txHash) {
    activityEvents.userIdForAddress(sellerAddress)
      .then((sellerId) => {
        if (!sellerId) return;
        return activityEvents.emitTransferReceived(sellerId, {
          amount: amountKES,
          asset: 'KES',
          sender_display: activityEvents.displayAddress(buyerAddress),
          reference_id: txHash,
          eventId: `transfer.received:${txHash}:${sellerId}`,
          referenceId: txHash,
        }).catch(() => {});
      })
      .catch(() => {});
  }
  return res.json({
    success: true,
    txHash,
    buyer: buyerAddress,
    seller: sellerAddress,
    amountKES,
    description,
  });
};

/**
 * Belt-and-braces lookup used when the single-tx REST GET misses: this node's
 * REST tx-LIST endpoint rejects queries (see the tx-history fix), but the RPC
 * :26657/tx_search index does serve `tx.hash=` queries — same pattern
 * blockchainTxController.js uses. Returns null on a genuine miss; throws on
 * node unreachability so the caller can decide how to degrade.
 */
async function lookupTxViaRpcSearch(txHash) {
  const rpcUrl = `${CHAIN_RPC.replace(/\/$/, '')}/tx_search`;
  // The whole query must be a JSON string (outer double quotes) and the hash
  // plain hex: unlike the raw `/tx?hash=0x…` endpoint, tx_search hex-decodes
  // the value itself, so a `0x` prefix makes every lookup die on
  // "invalid byte: U+0078 'x'" and the confirmation poll falls back to
  // "pending" for a tx that already committed.
  const plain = String(txHash).replace(/^0x/i, '');
  const { data } = await axios.get(rpcUrl, {
    params: { query: `"tx.hash='${plain}'"`, per_page: 1 },
    timeout: 3000,
  });
  const item = data?.result?.txs?.[0];
  if (!item) return null;
  // Tendermint 0.33 nests the DeliverTxResult under `result`, CometBFT under
  // `tx_result`; `code` is omitted when 0 in some versions.
  const txResult = item.tx_result || item.result || {};
  return {
    height: String(item.height ?? txResult.height ?? ''),
    code: txResult.code ?? 0,
    gasUsed: txResult.gas_used,
    gasWanted: txResult.gas_wanted,
    timestamp: txResult.timestamp,
    rawLog: txResult.log,
    events: txResult.events || [],
  };
}

/**
 * Get transaction status from blockchain
 * GET /api/send/status/:txHash
 */
exports.getTransactionStatus = async (req, res) => {
  const { txHash } = req.params;
  logger.info('getTransactionStatus', 'Fetching transaction status', { txHash });

  if (!txHash || txHash.length === 0) {
    throw new AppError(ErrorCodes.MISSING_REQUIRED_FIELD, 'Transaction hash required', 400, { field: 'txHash' });
  }

  const txUrl = `${CHAIN_REST}/cosmos/tx/v1beta1/txs/${txHash}`;

  try {
    const txResp = await axios.get(txUrl, { timeout: 3000 });
    const tx = txResp.data?.tx_response || {};
    // The gateway returns the decoded tx alongside its result: body.messages is
    // what was signed (MsgSend fields, module messages) and memo is the note the
    // sender wrote. A receipt page renders these instead of re-decoding bytes.
    const body = txResp.data?.tx?.body || {};
    const status = tx.code === 0 ? 'confirmed' : 'failed';

    return res.json({
      success: true,
      hash: txHash,
      height: tx.height,
      code: tx.code,
      status,
      gasUsed: tx.gas_used,
      gasWanted: tx.gas_wanted,
      timestamp: tx.timestamp,
      rawLog: tx.raw_log,
      memo: typeof body.memo === 'string' ? body.memo : '',
      messages: Array.isArray(body.messages) ? body.messages : [],
      // Callers that need a specific message's response (e.g. the
      // escrow_id an x/marketplace MsgCreateEscrow emits) read it from
      // here rather than this endpoint knowing about any module's events.
      events: tx.events || [],
    });
  } catch (e) {
    if (e.response?.status === 404) {
      // REST miss — the tx is either genuinely unindexed yet or this node's
      // REST single-tx route is lagging its index. One RPC tx_search pass
      // before declaring "pending" so the frontend's confirmation poll can
      // still resolve instead of burning its budget. Non-fatal: any failure
      // here just falls through to the pending answer.
      let rpcTx = null;
      try {
        rpcTx = await lookupTxViaRpcSearch(txHash);
      } catch (fallbackErr) {
        logger.warn('getTransactionStatus', 'RPC tx_search fallback failed', {
          txHash,
          error: fallbackErr.message || String(fallbackErr),
        });
      }
      if (rpcTx) {
        logger.info('getTransactionStatus', 'Transaction resolved via RPC tx_search fallback', { txHash, height: rpcTx.height });
        return res.json({
          success: true,
          hash: txHash,
          status: rpcTx.code === 0 ? 'confirmed' : 'failed',
          source: 'rpc_tx_search',
          ...rpcTx,
        });
      }
      logger.warn('getTransactionStatus', 'Transaction not found yet', { txHash });
      return res.json({
        success: false,
        hash: txHash,
        status: 'pending',
        message: 'Transaction not yet on chain',
      });
    }
    logger.error('getTransactionStatus', 'Failed to fetch tx status', e, { txHash });
    if (e.code === 'ECONNABORTED') {
      throw new AppError(ErrorCodes.RPC_TIMEOUT, 'Blockchain request timed out', 504, { txHash });
    }
    throw new AppError(ErrorCodes.RPC_ERROR, 'Failed to fetch transaction status', 503, { txHash, originalError: e.message });
  }
};

/**
 * Fetch account metadata (account_number and sequence) for signing
 * GET /api/send/account/:address
 */
exports.getAccountInfo = async (req, res) => {
  const { address } = req.params;
  logger.info('getAccountInfo', 'Fetching account metadata', { address });

  if (!address) {
    throw new AppError(ErrorCodes.MISSING_REQUIRED_FIELD, 'Address is required', 400, { field: 'address' });
  }

  // account_info (not the older accounts/:address) — the latter 500s with
  // "no registered implementations of type types.AccountI" for any account
  // whose stored type isn't a plain BaseAccount (confirmed live against the
  // treasury/faucet accounts, which are some non-standard account type on
  // this chain). account_info returns the same account_number/sequence via
  // a flat, type-erased shape that doesn't hit that interface-registry gap.
  const accountUrl = `${CHAIN_REST}/cosmos/auth/v1beta1/account_info/${address}`;
  const resp = await axios.get(accountUrl, { timeout: 5000, validateStatus: () => true });

  if (resp.status >= 400) {
    logger.warn('getAccountInfo', 'Account not found or unavailable', { address, status: resp.status });
    return res.json({
      success: true,
      accountNumber: 0,
      sequence: 0,
      pubkey: null,
      notFound: true,
    });
  }

  const info = resp.data?.info;
  if (!info) {
    return res.json({ success: true, accountNumber: 0, sequence: 0, pubkey: null, notFound: true });
  }

  const accountNumber = Number(info.account_number);
  const sequence = Number(info.sequence);
  const pubkey = info.pub_key || null;

  if (Number.isNaN(accountNumber) || Number.isNaN(sequence)) {
    logger.error('getAccountInfo', 'Failed to parse account metadata', { address, info });
    throw new AppError(ErrorCodes.INTERNAL_ERROR, 'Failed to parse account metadata from chain response', 500, { address });
  }

  return res.json({
    success: true,
    accountNumber,
    sequence,
    pubkey,
    notFound: false,
  });
};

/** GET /api/send/mlcns/balance/:address */
exports.getMlcnsBalance = async (req, res) => {
  try {
    const { address } = req.params;
    if (!isValidAddress(address)) {
      return res.status(400).json({ error: 'invalid_address' });
    }
    const balance = await getWalletBalance(address);
    return res.json({ success: true, ...balance });
  } catch (err) {
    console.error('[MLCNS Balance]', err.message);
    return res.status(503).json({ error: 'balance_unavailable', message: err.message });
  }
};

/** GET /api/send/mlcns/price — live MLCNS/KES with activity momentum */
exports.getMlcnsPrice = async (req, res) => {
  try {
    const [price, emission, activity] = await Promise.all([
      getMarketPrice(),
      getActivityMetrics(),
      axios
        .get(`${CHAIN_REST}/tmp/marketplace/mlcoin/v1/market/price`, { timeout: 5000 })
        .then((r) => r.data)
        .catch(() => ({})),
    ]);
    const metrics = activity?.activity_metrics || activity || {};
    return res.json({
      success: true,
      symbol: 'MLCNS',
      basePriceKes: price.midPriceKes,
      market: price,
      momentum: {
        engagementScore: metrics.engagement_score || activity?.engagement_score,
        priceImpactMultiplier: metrics.price_impact_multiplier,
        description:
          'More daily usage increases Mallcoin momentum and can lift the effective price.',
      },
      emission,
      raw: activity,
    });
  } catch (err) {
    return res.status(503).json({ error: 'price_unavailable', message: err.message });
  }
};

/**
 * GET /api/send/stable-quote?amountKes=500
 * Convert an exact KES amount to the MLCNS amount worth that much at the
 * verified oracle midpoint, so a "send exactly KSh X" transfer can be built
 * without guessing a price. Refuses fallback/default prices — a quote that
 * may move real value must come from a live on-chain read.
 */
exports.getStableQuote = async (req, res) => {
  const amountKes = Number(req.query.amountKes);
  if (!Number.isFinite(amountKes) || amountKes <= 0) {
    return res.status(400).json({
      success: false,
      error: 'invalid_amount',
      message: 'amountKes must be a positive number',
    });
  }
  if (amountKes > 10_000_000) {
    return res.status(400).json({
      success: false,
      error: 'invalid_amount',
      message: 'amountKes must be at most 10,000,000',
    });
  }
  try {
    const market = requireVerifiedMarketPrice(await getMarketPrice());
    const amountMlcns = Math.round((amountKes / market.midPriceKes) * 1e6) / 1e6;
    if (!Number.isFinite(amountMlcns) || amountMlcns <= 0) {
      return res.status(400).json({
        success: false,
        error: 'invalid_amount',
        message: 'amountKes is too small to convert',
      });
    }
    const quotedAt = new Date();
    return res.json({
      success: true,
      amountKes,
      amountMlcns,
      rateKesPerMlcns: market.midPriceKes,
      market: {
        buyPriceKes: market.buyPriceKes,
        sellPriceKes: market.sellPriceKes,
        midPriceKes: market.midPriceKes,
      },
      quotedAt: quotedAt.toISOString(),
      expiresAt: new Date(quotedAt.getTime() + 60_000).toISOString(),
    });
  } catch (err) {
    return res.status(503).json({
      success: false,
      error: 'price_unavailable',
      message: err.message || 'Unable to verify the current market price right now.',
    });
  }
};

/**
 * POST /api/send/mlcns/transfer
 * Body: { from, to, amountMlcns, txBytes } — broadcast pre-signed tx
 *   OR { from, to, amountMlcns, privateKey } — dev/server sign (NODE_ENV !== production only)
 */
exports.transferMlcns = async (req, res) => {
  try {
    const { from, to, amountMlcns, txBytes, privateKey, memo } = req.body || {};

    if (!from || !to || amountMlcns === undefined) {
      return res.status(400).json({ error: 'from, to, and amountMlcns are required' });
    }
    if (!isValidAddress(from) || !isValidAddress(to)) {
      return res.status(400).json({ error: 'invalid_mall_address' });
    }
    if (from === to) {
      return res.status(400).json({ error: 'cannot_send_to_self' });
    }

    const amount = Number(amountMlcns);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'invalid_amount' });
    }

    const senderBal = await getWalletBalance(from);
    if (senderBal.availableDisplay < amount) {
      return res.status(400).json({
        error: 'insufficient_mlcns',
        available: senderBal.availableDisplay,
        requested: amount,
      });
    }

    if (txBytes) {
      // sendMallcoins reads req.validatedBody first, which at this point
      // still holds the mlcns/transfer schema's shape (amountMlcns, no
      // amount) — leaving it stale makes sendMallcoins see amount as
      // undefined and reject an otherwise-valid transfer.
      req.body = { from, to, amount, txBytes };
      req.validatedBody = req.body;
      return exports.sendMallcoins(req, res);
    }

    // Private key handling completely removed for security
    // All transactions must be signed client-side and submitted as txBytes
    return res.status(400).json({
      error: 'txBytes_required',
      message: 'Sign MsgTransferMallcoin in the wallet client and submit txBytes',
    });
  } catch (err) {
    if (err instanceof AppError || err.expose) throw err;
    console.error('[MLCNS Transfer]', err.message, err.rawLog || '');
    return res.status(500).json({
      error: 'transfer_failed',
      message: err.message,
      log: err.rawLog,
    });
  }
};

/** GET /api/send/gas-balance/:address — native stake for tx fees */
exports.getGasBalance = async (req, res) => {
  try {
    const { address } = req.params;
    if (!isValidAddress(address)) {
      return res.status(400).json({ error: 'invalid_address' });
    }
    const denom = config.chain.baseDenom || 'stake';
    const { data } = await axios.get(
      `${CHAIN_REST}/cosmos/bank/v1beta1/balances/${encodeURIComponent(address)}`,
      { timeout: 5000 }
    );
    const coin = (data.balances || []).find((b) => b.denom === denom);
    const amount = coin ? BigInt(coin.amount) : 0n;
    const decimals = 6;
    const display = Number(amount) / 10 ** decimals;
    const minGas = Number(process.env.MIN_GAS_BALANCE || 0.05);
    return res.json({
      success: true,
      denom,
      displayDenom: config.chain.displayDenom || 'MALL',
      amount: amount.toString(),
      display,
      sufficient: display >= minGas,
      recommendedMin: minGas,
    });
  } catch (err) {
    return res.status(503).json({ error: 'gas_balance_unavailable', message: err.message });
  }
};

/** GET /api/send/mlcns/validate/:address */
exports.validateMlcnsRecipient = async (req, res) => {
  try {
    const { address } = req.params;
    if (!isValidAddress(address)) {
      return res.json({ valid: false, reason: 'invalid_address_format' });
    }
    const bal = await getWalletBalance(address);
    return res.json({
      valid: true,
      exists: bal.exists,
      balance: bal.balanceDisplay,
      message: bal.exists
        ? 'Recipient has an MLCNS wallet on-chain'
        : 'New recipient — wallet will be created when they receive MLCNS',
    });
  } catch (err) {
    return res.status(503).json({ valid: false, error: err.message });
  }
};
