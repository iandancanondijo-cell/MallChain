const request = require('supertest');
const express = require('express');
const axios = require('axios');

jest.mock('axios');
jest.mock('../services/stakingService');

// POST /broadcast, /stake and /unstake now require a session and a verified
// identity (routes/staking.js). Both gates stay real here: this double only
// stands in for the token lookup that would need Mongo and Redis, and
// mockState carries the account the next request is treated as. Plain
// functions, not jest.fn, so resetAllMocks() below cannot disarm them.
const mockState = { user: { _id: 'user-1', kycLevel: 2 } };
jest.mock('../middleware/requireAuth', () => () => (req, res, next) => {
  if (!mockState.user) return res.status(401).json({ error: 'auth required' });
  req.user = mockState.user;
  return next();
});
jest.mock('../models/kyc', () => ({
  findOne: () => ({
    select: () => ({ sort: () => ({ lean: async () => null }) }),
  }),
}));

const { getStakingSummary } = require('../services/stakingService');
const { errorHandler } = require('../utils/errorHandler');
const stakingRouter = require('../routes/staking');

describe('staking routes', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/staking', stakingRouter);
    // Matches index.js's global error-handling middleware — stakingController.js
    // now throws AppError (see errorHandler.js) instead of calling res.status().json()
    // directly, so this test app needs the same middleware the real app registers.
    app.use(errorHandler());
  });

  beforeEach(() => {
    jest.resetAllMocks();
    mockState.user = { _id: 'user-1', kycLevel: 2 };
  });

  describe('GET /summary/:address', () => {
    test('returns the aggregated summary for a valid address', async () => {
      getStakingSummary.mockResolvedValue({
        address: 'mall1abc',
        displayDenom: 'MLCNS',
        totalStaked: 5,
        totalRewardsClaimed: 0,
        active: [],
        history: [],
      });

      const res = await request(app).get('/api/staking/summary/mall1abc');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.summary.address).toBe('mall1abc');
      expect(getStakingSummary).toHaveBeenCalledWith('mall1abc');
    });

    test('returns 500 when the service throws', async () => {
      getStakingSummary.mockRejectedValue(new Error('chain unreachable'));

      const res = await request(app).get('/api/staking/summary/mall1abc');

      expect(res.status).toBe(500);
      // B11 in errorHandler.js masks the message of any non-AppError so a raw
      // RPC/driver failure text (which can echo endpoints or payloads) never
      // reaches the client; the real message still goes to the log. The status
      // is what this endpoint's caller branches on, so that stays asserted.
      expect(res.body.error.message).toBe('Internal server error. Please try again later.');
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });

    test('passes a MongoDB-operator-shaped address straight through as a plain string', async () => {
      // preventNoSQLInjection only inspects req.body, not req.params — the address
      // here is just forwarded as an opaque string to the chain REST lookup, so this
      // documents that route params are not a NoSQL injection vector on this endpoint.
      getStakingSummary.mockResolvedValue({ address: '{"$ne":null}', active: [], history: [] });

      const res = await request(app).get('/api/staking/summary/%7B%22%24ne%22%3Anull%7D');

      expect(res.status).toBe(200);
      expect(getStakingSummary).toHaveBeenCalledWith('{"$ne":null}');
    });
  });

  describe('POST /broadcast', () => {
    test('rejects a request missing tx_bytes', async () => {
      const res = await request(app).post('/api/staking/broadcast').send({});

      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('tx_bytes_required');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('broadcasts a signed tx and returns the tx hash on success', async () => {
      axios.post.mockResolvedValue({
        data: { tx_response: { code: 0, txhash: 'ABC123' } },
      });

      const res = await request(app)
        .post('/api/staking/broadcast')
        .send({ txBytes: 'deadbeef' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.txHash).toBe('ABC123');
      expect(axios.post).toHaveBeenCalledWith(
        expect.stringContaining('/cosmos/tx/v1beta1/txs'),
        { tx_bytes: 'deadbeef', mode: 'BROADCAST_MODE_SYNC' },
        expect.any(Object)
      );
    });

    test('surfaces a non-zero chain response code as a 400', async () => {
      axios.post.mockResolvedValue({
        data: { tx_response: { code: 5, raw_log: 'insufficient funds' } },
      });

      const res = await request(app)
        .post('/api/staking/broadcast')
        .send({ txBytes: 'deadbeef' });

      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('insufficient funds');
    });

    test('returns 500 when the broadcast request itself fails', async () => {
      axios.post.mockRejectedValue(new Error('network error'));

      const res = await request(app)
        .post('/api/staking/broadcast')
        .send({ txBytes: 'deadbeef' });

      expect(res.status).toBe(500);
      // Same B11 masking as the summary route above: the transport error is a
      // plain Error, so the client gets the generic copy while the log keeps
      // 'network error'. Contrast with the non-zero chain code case, which the
      // controller deliberately turns into a 400 carrying the chain's raw_log.
      expect(res.body.error.message).toBe('Internal server error. Please try again later.');
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });

    test('an unverified account is refused before the bytes reach the node', async () => {
      mockState.user = { _id: 'user-1', kycLevel: 1 };

      const res = await request(app)
        .post('/api/staking/broadcast')
        .send({ txBytes: 'deadbeef' });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('kyc_verification_required');
      expect(res.body.verdict).toBe('not_submitted');
      expect(res.body.next).toBe('/kyc');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('no session, no broadcast', async () => {
      mockState.user = null;

      const res = await request(app)
        .post('/api/staking/broadcast')
        .send({ txBytes: 'deadbeef' });

      expect(res.status).toBe(401);
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('rejects a payload over the size limit', async () => {
      const res = await request(app)
        .post('/api/staking/broadcast')
        .send({ txBytes: 'x'.repeat(600 * 1024) });

      expect(res.status).toBe(413);
    });
  });

  describe('POST /stake and /unstake legacy aliases', () => {
    test('both route to the same broadcast handler', async () => {
      axios.post.mockResolvedValue({
        data: { tx_response: { code: 0, txhash: 'STAKE1' } },
      });

      const stakeRes = await request(app).post('/api/staking/stake').send({ txBytes: 'aa' });
      const unstakeRes = await request(app).post('/api/staking/unstake').send({ txBytes: 'bb' });

      expect(stakeRes.status).toBe(200);
      expect(unstakeRes.status).toBe(200);
      expect(axios.post).toHaveBeenCalledTimes(2);
    });
  });
});
