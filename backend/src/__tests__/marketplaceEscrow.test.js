const request = require('supertest');
const express = require('express');

jest.mock('axios');
// The escrow relay uses bare axios; mounting /catalog on the same router pulls
// in utils/chainClient, which calls axios.create() at load time. Under the
// automock above that returns undefined, so the suite would die before its
// first test. Stubbing the transport here costs nothing — these tests never hit
// a listing route, and the node reader itself is covered by
// listingChainCodes.test.js and marketplaceCatalog.test.js.
jest.mock('../utils/chainClient', () => ({ get: jest.fn() }));
// POST /escrow/broadcast now demands a session and a verified identity
// (routes/marketplace.js) — the relay forwards bytes the buyer signed, so the
// account behind them has to be one a reviewer has approved. The gates stay
// real; this double only replaces the token lookup. GET /escrow/:id is a read
// and remains open, which the tests below would catch if it changed.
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
const axios = require('axios');
const marketplaceRoutes = require('../routes/marketplace');

describe('marketplace escrow relay routes', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/marketplace', marketplaceRoutes);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockState.user = { _id: 'user-1', kycLevel: 2 };
  });

  test('POST /escrow/broadcast refuses an unverified account before the node sees the bytes', async () => {
    mockState.user = { _id: 'user-1', kycLevel: 1 };

    const res = await request(app).post('/api/marketplace/escrow/broadcast').send({ txBytes: 'base64data' });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('kyc_verification_required');
    expect(res.body.next).toBe('/kyc');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('POST /escrow/broadcast requires a session', async () => {
    mockState.user = null;

    const res = await request(app).post('/api/marketplace/escrow/broadcast').send({ txBytes: 'base64data' });

    expect(res.status).toBe(401);
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('POST /escrow/broadcast requires txBytes', async () => {
    const res = await request(app).post('/api/marketplace/escrow/broadcast').send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('tx_bytes_required');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('POST /escrow/broadcast relays signed bytes and returns the tx hash on success', async () => {
    axios.post.mockResolvedValue({ data: { tx_response: { code: 0, txhash: 'ABC123' } } });

    const res = await request(app).post('/api/marketplace/escrow/broadcast').send({ txBytes: 'base64data' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, txHash: 'ABC123', txResponse: { code: 0, txhash: 'ABC123' } });
    expect(axios.post).toHaveBeenCalledWith(
      expect.stringContaining('/cosmos/tx/v1beta1/txs'),
      { tx_bytes: 'base64data', mode: 'BROADCAST_MODE_SYNC' }
    );
  });

  test('POST /escrow/broadcast surfaces the chain rawLog on a rejected tx', async () => {
    axios.post.mockResolvedValue({ data: { tx_response: { code: 5, raw_log: 'insufficient funds' } } });

    const res = await request(app).post('/api/marketplace/escrow/broadcast').send({ txBytes: 'base64data' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ success: false, error: 'insufficient funds' });
  });

  test('GET /escrow/:id proxies to the chain REST and returns the escrow', async () => {
    axios.get.mockResolvedValue({ data: { escrow: { id: 'e1', status: 'open' } } });

    const res = await request(app).get('/api/marketplace/escrow/e1');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, escrow: { id: 'e1', status: 'open' } });
  });

  // The storefront decides "paid, waiting on delivery", "delivered, buyer has
  // until X to dispute" and "the seller never delivered, reclaim it" from these
  // fields alone. A relay that reshaped the record down to the pre-fulfilment
  // subset would make a gated escrow look collectable before it is.
  //
  // The camelCase names are what this gateway answers with for this message:
  // `status`, `buyer` and `releaseTime` were read off the live node during the
  // dispute-release verification, and protojson lower-camel-cases every field.
  // The chain holds no escrows yet, so the new names ride on that precedent
  // rather than on a live record of their own.
  test('GET /escrow/:id passes the fulfilment gating through untouched', async () => {
    axios.get.mockResolvedValue({
      data: {
        escrow: {
          id: 'e1',
          status: 'open',
          listingId: 'MLCS-PLU-000007-2M',
          requireFulfillment: true,
          fulfilledAt: '0',
          fulfillmentNote: '',
          confirmDeadline: '0',
          refundAfter: '1790000000',
        },
      },
    });

    const res = await request(app).get('/api/marketplace/escrow/e1');

    expect(res.status).toBe(200);
    expect(res.body.escrow).toMatchObject({
      listingId: 'MLCS-PLU-000007-2M',
      requireFulfillment: true,
      fulfilledAt: '0',
      confirmDeadline: '0',
      refundAfter: '1790000000',
    });
  });

  test('GET /escrow filters the list by buyer when provided', async () => {
    axios.get.mockResolvedValue({ data: { escrows: [{ id: 'e1', buyer: 'mall1a' }, { id: 'e2', buyer: 'mall1b' }] } });

    const res = await request(app).get('/api/marketplace/escrow?buyer=mall1a');

    expect(res.status).toBe(200);
    expect(res.body.escrows).toEqual([{ id: 'e1', buyer: 'mall1a' }]);
  });

  // A marketplaced binary predating the query answers the gateway with HTTP
  // 200 + a grpc status body. Passing that through as data reads to the buyer
  // as "you have no escrows", which is a wrong answer, not an empty one.
  test('GET /escrow reports 503 when the node answers with a status envelope', async () => {
    axios.get.mockResolvedValue({ data: { code: 12, message: 'Not Implemented' } });

    const res = await request(app).get('/api/marketplace/escrow');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, error: 'Not Implemented' });
  });

  test('GET /escrow/:id reports 503 when the node answers with a status envelope', async () => {
    axios.get.mockResolvedValue({ data: { code: 12, message: 'Not Implemented' } });

    const res = await request(app).get('/api/marketplace/escrow/e1');

    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
  });

  test('GET /escrow still returns an genuinely empty list as empty', async () => {
    axios.get.mockResolvedValue({ data: { escrows: [] } });

    const res = await request(app).get('/api/marketplace/escrow');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, escrows: [] });
  });
});
