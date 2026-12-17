const express = require('express')
const router = express.Router()

// These endpoints used to mint a random `mpesa-…` providerRef, store a pending
// payment and let an unauthenticated webhook mark it successful — no STK push
// was ever sent, no money moved and no coins were credited. Real purchases go
// through POST /api/buy (M-Pesa STK push + signed callback) and
// /api/mallpoints/purchase, so this legacy pipeline is retired rather than
// faked: existing clients get an explicit 410 instead of a plausible dead ref.
const RETIRED = {
  error: 'Legacy payment endpoint retired',
  code: 'legacy_payment_endpoint_retired',
  use: ['/api/buy', '/api/mallpoints/purchase'],
}

router.all('/mpesa/initiate', (req, res) => res.status(410).json(RETIRED))
router.all('/mpesa/confirm', (req, res) => res.status(410).json(RETIRED))
router.all('/mpesa/status', (req, res) => res.status(410).json(RETIRED))

module.exports = router
