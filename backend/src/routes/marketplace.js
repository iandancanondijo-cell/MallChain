/**
 * Escrow route exposure for external marketplace integration — see the
 * header comment in controllers/marketplaceEscrowController.js for the
 * important caveat about x/marketplace's on-chain registration status.
 *
 * `/catalog` is the storefront's shelf (routes/marketplaceCatalog.js) and sits
 * beside these escrow routes on purpose: a buyer browses the catalog, then the
 * cart settles through MsgCreateEscrow below. What the split is, precisely:
 * Mongo holds the copy a buyer reads — photographs, price, stock, spec sheet,
 * and the job terms of a service listing — and x/marketplace holds the identity
 * of the thing being sold (MsgRegisterListing mints MLCL-… plus MLCP-…/MLCS-…,
 * from an on-chain sequence, alongside a content hash of that copy). So the
 * catalog is not the authority on what a code means, and the chain is not the
 * place a seller edits a description.
 *
 * `/orders` is the buyer's account-side receipt for a settled purchase
 * (routes/marketplaceOrders.js): the order id is server-issued, and the
 * amount/seller/buyer it stores are cross-checked against the escrow above
 * whenever the node answers.
 *
 * Money still moves only on a signature the client makes: this router relays
 * signed txBytes and reads the node, and never builds or signs a message.
 *
 * The escrow messages themselves are pre-broadcast rejected for now — see
 * services/chainCapability.js, since x/marketplace has no registered module
 * account and the chain aborts those messages after charging gas.
 */
const express = require('express');
const router = express.Router();
const escrowController = require('../controllers/marketplaceEscrowController');
const requireAuth = require('../middleware/requireAuth');
const { requireVerifiedKyc } = require('../middleware/requireKyc');
const { rejectNonExecutableTx } = require('../services/chainCapability');

const auth = requireAuth();
const requireVerifiedTx = requireVerifiedKyc({ transactions: true });

// Listing reviews live under the catalog resource; mount them first so
// /catalog/:listingId/reviews never reaches the catalog router's /:id fallback.
router.use('/catalog/:listingId/reviews', require('./marketplaceReviews'));
router.use('/catalog', require('./marketplaceCatalog'));
router.use('/orders', require('./marketplaceOrders'));

// The settlement a buyer signs. This route had no session requirement at all —
// the escrow messages are pre-broadcast rejected today (rejectNonExecutableTx),
// so nothing depended on it, but a checkout cannot be open to an unverified
// identity once the module is registered. The account is asked for first so the
// refusal reads as the identity rule rather than as a chain-capability note.
router.post('/escrow/broadcast', auth, requireVerifiedTx, rejectNonExecutableTx, escrowController.broadcast);
router.get('/escrow/:id', escrowController.getEscrow);
router.get('/escrow', escrowController.listEscrows);

module.exports = router;
