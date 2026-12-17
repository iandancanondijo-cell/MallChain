const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const { asyncHandler } = require('../utils/errorHandler');
const linkedWalletsController = require('../controllers/linkedWalletsController');

router.get('/', auth, asyncHandler(linkedWalletsController.list));
router.post('/', auth, asyncHandler(linkedWalletsController.add));
router.delete('/:address', auth, asyncHandler(linkedWalletsController.remove));

module.exports = router;
