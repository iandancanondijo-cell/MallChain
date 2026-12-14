const express = require('express');
const router = express.Router();
const dexCtrl = require('../controllers/dexController');
const requireAuth = require('../middleware/requireAuth');
const { requireVerifiedKyc } = require('../middleware/requireKyc');
const { createLimiter } = require('../middleware/rateLimiter');
const { preventNoSQLInjection, limitPayloadSize } = require('../middleware/inputValidation');
const { rejectNonExecutableTx } = require('../services/chainCapability');

const auth = requireAuth();
const requireVerifiedTx = requireVerifiedKyc({ transactions: true });

// x/dex REST wrapper. Reads are live against the chain; writes are not — the
// module has no entry in app_config.go's moduleAccPerms, so its bank-moving
// handlers panic. /broadcast therefore answers 501 until that is fixed (see
// services/chainCapability.js). The swap UI computes quotes off-chain.
const txLimiter = createLimiter({ windowMs: 60 * 1000, max: 30 });

router.get('/params', preventNoSQLInjection, dexCtrl.getParams);
router.get('/pools', preventNoSQLInjection, dexCtrl.listPools);
router.get('/pools/:poolId', preventNoSQLInjection, dexCtrl.getPool);
router.get('/pools/:poolId/liquidity/:address', preventNoSQLInjection, dexCtrl.getPoolLiquidity);
router.get('/pools/:poolId/estimate', preventNoSQLInjection, dexCtrl.estimateSwap);

router.post('/broadcast',
  auth,
  requireVerifiedTx,
  txLimiter,
  limitPayloadSize(0.5),
  preventNoSQLInjection,
  rejectNonExecutableTx,
  dexCtrl.broadcast
);

module.exports = router;
