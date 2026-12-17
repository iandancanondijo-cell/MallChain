const router = require('express').Router();
const explorer = require('../services/explorerService');

router.get('/ibc', async (_req, res) => {
  try {
    res.json(await explorer.getIbcOverview());
  } catch (error) {
    res.status(error.status || 503).json({
      success: false,
      error: error.message,
      details: error.details,
    });
  }
});

router.get('/blocks', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 20;
    const blocks = await explorer.getRecentBlocks(limit);
    res.json({ blocks });
  } catch (error) {
    res.status(503).json({ success: false, error: error.message });
  }
});

router.get('/latest', async (_req, res) => {
  try {
    const data = await explorer.getLatest();
    res.json(data);
  } catch (error) {
    res.status(503).json({ success: false, error: error.message });
  }
});

router.get('/block/:height', async (req, res) => {
  try {
    const data = await explorer.getBlock(req.params.height);
    res.json(data);
  } catch (error) {
    const status = error.status || 500;
    res.status(status).json({
      success: false,
      error: error.message,
      details: error.details,
    });
  }
});

router.get('/tx/:hash', async (req, res) => {
  try {
    const data = await explorer.getTransaction(req.params.hash);
    res.json(data);
  } catch (error) {
    const status = error.status || 500;
    res.status(status).json({
      success: false,
      error: error.message,
      details: error.details,
    });
  }
});

module.exports = router;
