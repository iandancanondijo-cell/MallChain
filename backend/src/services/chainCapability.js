/**
 * Capability gate for client-signed transactions.
 *
 * app/app_config.go's moduleAccPerms registers only `governance` and `mlcoin`
 * among the custom modules. The auth keeper builds its module-address map from
 * that list alone, so `x/dex`, `x/marketplace` and `x/crosschain` have no
 * resolvable module account, and every one of their bank-moving handlers
 * panics inside the SDK ("module account %s does not exist"). baseapp recovers
 * that panic, so the transaction does not halt the node — it fails with an
 * opaque internal error after the sender has already paid gas.
 *
 * Rejecting those messages here, before broadcast, costs the caller nothing and
 * returns an explanation instead. Remove an entry once the module account is
 * registered and the swap/cutover has been verified on a live block.
 */

const NON_EXECUTABLE_MSG_URLS = new Set([
  '/marketplace.dex.v1.MsgCreatePool',
  '/marketplace.dex.v1.MsgAddLiquidity',
  '/marketplace.dex.v1.MsgRemoveLiquidity',
  '/marketplace.dex.v1.MsgSwap',
  '/marketplace.marketplace.v1.MsgCreateEscrow',
  '/marketplace.marketplace.v1.MsgReleaseFunds',
  '/marketplace.marketplace.v1.MsgRefundBuyer',
  '/marketplace.marketplace.v1.MsgOpenDispute',
  '/marketplace.crosschain.v1.MsgInitiateBridgeTransfer',
  '/marketplace.crosschain.v1.MsgCompleteBridgeTransfer',
]);

function toBuffer(txBytes) {
  if (typeof txBytes === 'string') return Buffer.from(txBytes, 'base64');
  if (Buffer.isBuffer(txBytes)) return txBytes;
  if (Array.isArray(txBytes)) return Buffer.from(txBytes);
  return null;
}

/**
 * Message type URLs carried by a signed tx, in order. Returns null when the
 * payload cannot be parsed — callers must treat that as "unknown", not
 * "allowed", but must not reject a tx merely because we cannot read it.
 */
function msgTypeUrls(txBytes) {
  const raw = toBuffer(txBytes);
  if (!raw || !raw.length) return null;
  try {
    const { TxRaw, TxBody } = require('cosmjs-types/cosmos/tx/v1beta1/tx');
    const body = TxBody.decode(TxRaw.decode(raw).bodyBytes);
    return (body.messages || []).map((m) => m.typeUrl).filter(Boolean);
  } catch (_) {
    return null;
  }
}

/**
 * @returns {null | {blocked: string[]}} the message types that cannot execute,
 * or null when the tx is safe to broadcast (or unreadable).
 */
function nonExecutableMessages(txBytes) {
  const urls = msgTypeUrls(txBytes);
  if (!urls) return null;
  const blocked = urls.filter((url) => NON_EXECUTABLE_MSG_URLS.has(url));
  return blocked.length ? { blocked } : null;
}

/** Body field names the relays use for a signed TxRaw, base64 or raw bytes. */
const TX_PAYLOAD_FIELDS = ['txBytes', 'tx_bytes', 'tx'];

/**
 * Express middleware for the relays that accept a caller-supplied signed tx.
 */
function rejectNonExecutableTx(req, res, next) {
  const body = req.validatedBody || req.body || {};
  const field = TX_PAYLOAD_FIELDS.find((key) => body[key]);
  if (!field) return next();

  const verdict = nonExecutableMessages(body[field]);
  if (verdict) {
    return res.status(501).json({
      success: false,
      error: 'chain_capability_unavailable',
      messages: verdict.blocked,
      message: `${verdict.blocked.join(', ')} cannot execute on mallchain-1 yet: the module account is not registered in the app, so the chain aborts these messages after charging gas. This is a node-side limitation, not a problem with your transaction.`,
    });
  }
  return next();
}

module.exports = { NON_EXECUTABLE_MSG_URLS, msgTypeUrls, nonExecutableMessages, rejectNonExecutableTx };
