const express = require('express');
const router = express.Router();
const stakingCtrl = require('../controllers/stakingController');
const requireAuth = require('../middleware/requireAuth');
const { requireVerifiedKyc } = require('../middleware/requireKyc');
const { createLimiter } = require('../middleware/rateLimiter');
const { preventNoSQLInjection, limitPayloadSize } = require('../middleware/inputValidation');

const auth = requireAuth();
const requireVerifiedTx = requireVerifiedKyc({ transactions: true });

const txLimiter = createLimiter({ windowMs: 60 * 1000, max: 30 });

// Task 8.6: Apply input validation to staking routes to prevent NoSQL injection and XSS
// Aggregated staking dashboard data (active + historical MsgStake records for an address)
router.get('/summary/:address', preventNoSQLInjection, stakingCtrl.summary);

// Broadcast a client-signed MsgStake/MsgUnstake (see mallchain-os-v14/src/services/stakingTx.ts)
//
// These three were reachable without a session at all: the signed bytes carry
// their own authority on-chain, so the route had no reason to ask who was
// uploading them. Requiring the account is what makes the identity rule apply —
// the verdict is about a person, and a person is only known through a session.
router.post('/broadcast',
  auth,
  requireVerifiedTx,
  txLimiter,
  limitPayloadSize(0.5),
  preventNoSQLInjection,
  stakingCtrl.broadcast
);

// Legacy aliases for older clients
router.post('/stake',
  auth,
  requireVerifiedTx,
  txLimiter,
  limitPayloadSize(0.5),
  preventNoSQLInjection,
  stakingCtrl.broadcast
);

router.post('/unstake',
  auth,
  requireVerifiedTx,
  txLimiter,
  limitPayloadSize(0.5),
  preventNoSQLInjection,
  stakingCtrl.broadcast
);

module.exports = router;
