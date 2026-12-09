/**
 * Escrow route exposure for external marketplace integration — see the
 * header comment in controllers/marketplaceEscrowController.js for the
 * important caveat about x/marketplace's on-chain registration status.
 */
const express = require('express');
const router = express.Router();
const escrowController = require('../controllers/marketplaceEscrowController');
const { rejectNonExecutableTx } = require('../services/chainCapability');

router.post('/escrow/broadcast', rejectNonExecutableTx, escrowController.broadcast);
router.get('/escrow/:id', escrowController.getEscrow);
router.get('/escrow', escrowController.listEscrows);

module.exports = router;
