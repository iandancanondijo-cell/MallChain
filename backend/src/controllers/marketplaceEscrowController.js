/**
 * Escrow REST relay for the on-chain x/marketplace module, so an external
 * e-commerce platform can settle purchases via Mallchain escrow instead of
 * building its own Cosmos SDK client. Same architecture as
 * stakingController.js / governanceController.js: the caller signs the message
 * client-side and POSTs the signed txBytes here; this just broadcasts.
 *
 * Nothing here holds a key, and that is the point of the message set:
 *  - the buyer signs MsgCreateEscrow (funds leave their own wallet into the
 *    module's escrow account);
 *  - the seller signs MsgMarkFulfilled (the delivery/completion record);
 *  - the buyer signs MsgReleaseFunds, or waits out the confirmation window and
 *    the seller signs MsgCollectAfterWindow;
 *  - MsgRefundBuyer / MsgClaimRefund and MsgOpenDispute are the two sides of a
 *    failed transaction, each signed by whoever it protects.
 * So money moves only on a signature from the account it belongs to, and the
 * chain — not this backend, not the seller's word — is what refuses to pay out
 * before fulfilment is recorded (x/marketplace/keeper/fulfillment.go).
 *
 * x/marketplace is registered in app.go with real generated protobuf
 * Msg/Query bindings (see proto/marketplace/marketplace/v1/), so these routes
 * are live. The REST gateway paths below match the google.api.http annotations
 * in proto/marketplace/marketplace/v1/query.proto.
 */
const axios = require('axios');
const { config } = require('../config');

const CHAIN_REST = config.chain.rest.replace(/\/$/, '');

/**
 * This gateway answers a path it has never registered with HTTP 200 (or 501,
 * depending on the route) plus a grpc status body instead of real data — e.g.
 * `/marketplace/marketplace/v1/escrows`, the plural, which the proto does not
 * declare. Reading that as data yields an empty list, which the storefront
 * then shows as "you have no escrows": a silent wrong answer where an honest
 * 503 is owed.
 *
 * Verified on the live node on 2026-11-14, against the binary built from this
 * tree: `/escrow` → `{"escrows":[]}`, `/escrow/{id}` → the record or a gRPC
 * not-found, `/escrows` → the status envelope. So this guard is about wrong
 * PATHS, not about an outdated binary — the earlier reading of the same
 * envelope blamed the node build, and the node was fine.
 */
function isGrpcStatusBody(payload) {
  return Boolean(payload)
    && typeof payload === 'object'
    && payload.escrow == null
    && payload.escrows == null
    && Number.isFinite(payload.code)
    && typeof payload.message === 'string';
}

function unavailable(res, message) {
  return res.status(503).json({
    success: false,
    error: message || 'node did not answer the escrow query',
    hint: 'The node returned a grpc status body instead of escrow data. Check the gateway path against proto/marketplace/marketplace/v1/query.proto (the list is /escrow, not /escrows) before suspecting the node build.',
  });
}

exports.broadcast = async (req, res) => {
  try {
    const { txBytes, mode } = req.body || {};
    if (!txBytes) {
      return res.status(400).json({
        success: false,
        error: 'tx_bytes_required',
        hint: 'Sign the message on the client (MsgCreateEscrow to fund, MsgMarkFulfilled to record delivery/completion, MsgReleaseFunds or MsgCollectAfterWindow to pay out, MsgRefundBuyer/MsgClaimRefund, MsgOpenDispute) and POST { txBytes: base64 }',
      });
    }

    const response = await axios.post(`${CHAIN_REST}/cosmos/tx/v1beta1/txs`, {
      tx_bytes: txBytes,
      mode: mode || 'BROADCAST_MODE_SYNC',
    });

    const txResponse = response.data?.tx_response;
    if (txResponse && txResponse.code !== 0) {
      return res.status(400).json({ success: false, error: txResponse.raw_log, txResponse });
    }

    return res.json({ success: true, txHash: txResponse?.txhash, txResponse });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.response?.data?.message || e.message });
  }
};

exports.getEscrow = async (req, res) => {
  try {
    const { id } = req.params;
    const { data } = await axios.get(`${CHAIN_REST}/marketplace/marketplace/v1/escrow/${encodeURIComponent(id)}`, { timeout: 8000 });
    if (isGrpcStatusBody(data)) return unavailable(res, data.message);
    return res.json({ success: true, escrow: data.escrow || data });
  } catch (e) {
    const chainMessage = e.response?.data?.message || e.message;
    // The chain's gRPC-gateway maps "not found" the same as any other
    // internal error — HTTP 500, codespace-agnostic — so a nonexistent
    // escrow id comes back indistinguishable from a real chain fault
    // unless we read the message. Only escrow lookups hit this (listing
    // never 404s), so a plain substring check is enough here.
    const isNotFound = /not found/i.test(chainMessage);
    return res.status(isNotFound ? 404 : (e.response?.status || 503)).json({ success: false, error: chainMessage });
  }
};

exports.listEscrows = async (req, res) => {
  try {
    const { buyer, seller } = req.query;
    const { data } = await axios.get(`${CHAIN_REST}/marketplace/marketplace/v1/escrow`, { timeout: 8000 });
    if (isGrpcStatusBody(data)) return unavailable(res, data.message);
    let escrows = data.escrows || [];
    if (buyer) escrows = escrows.filter((e) => e.buyer === buyer);
    if (seller) escrows = escrows.filter((e) => e.seller === seller);
    return res.json({ success: true, escrows });
  } catch (e) {
    return res.status(e.response?.status || 503).json({ success: false, error: e.response?.data?.message || e.message });
  }
};
