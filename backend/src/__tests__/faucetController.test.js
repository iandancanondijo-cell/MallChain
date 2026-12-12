// Regression coverage for the faucet controller (previously 0% covered):
// it's a thin pass-through to services/faucetService, but the error-mapping
// logic (err.status -> res.status, err.rawLog -> res.body.log) and the
// "address is required" 400 guards were never exercised by any test.
const request = require('supertest');
const express = require('express');

// Factory mock (not auto-mock) so Jest never has to load the real
// faucetService module tree — it pulls in @cosmjs/proto-signing ->
// @cosmjs/crypto's argon2 support, which drags in an ESM-only transitive
// dependency (@noble/hashes) that Jest's default CJS resolution can't parse.
jest.mock('../services/faucetService', () => ({
  creditMlcns: jest.fn(),
  getFaucetStatus: jest.fn(),
  fundGas: jest.fn(),
  // Default: free claims allowed, so the existing pass-through tests below keep
  // exercising the credit path. The production-policy test overrides it.
  isFreeGrantEnabled: jest.fn(() => true),
}));

const { creditMlcns, getFaucetStatus, fundGas, isFreeGrantEnabled } = require('../services/faucetService');
const { errorHandler } = require('../utils/errorHandler');
const faucetRoutes = require('../routes/faucet');

describe('faucet routes', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/faucet', faucetRoutes);
    // Matches index.js's global error-handling middleware — faucetController.js
    // now throws AppError/asyncHandler-caught errors instead of calling
    // res.status().json() directly.
    app.use(errorHandler());
  });

  // Note: /mlcns and /fund-gas share one rate limiter (10 req/min per IP —
  // see routes/faucet.js). This suite issues 7 POSTs total across all
  // tests, comfortably under the limit, so it's safe to reuse one app/router
  // for the whole file rather than rebuild it (and complicate the service
  // mock wiring) per test.
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /status', () => {
    test('returns the faucet status on success', async () => {
      getFaucetStatus.mockResolvedValue({ enabled: true, fundingAddress: 'mall1operator' });

      const res = await request(app).get('/api/faucet/status');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ enabled: true, fundingAddress: 'mall1operator' });
    });

    test('returns 500 when the status check throws', async () => {
      getFaucetStatus.mockRejectedValue(new Error('redis unavailable'));

      const res = await request(app).get('/api/faucet/status');

      expect(res.status).toBe(500);
      // The raw message is masked on purpose: this is a plain Error with no
      // HTTP status, i.e. an infrastructure failure whose text can echo
      // connection strings. B11 in errorHandler.js replaces it with the
      // generic copy (the full message still goes to the log). Only errors
      // faucetService authors with an explicit status — cooldown, disabled,
      // bad address — are forwarded, and those are covered below.
      expect(res.body.error.message).toBe('Internal server error. Please try again later.');
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
    });
  });

  describe('POST /mlcns', () => {
    test('rejects a request missing address', async () => {
      const res = await request(app).post('/api/faucet/mlcns').send({ amountMlcns: 100 });

      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('address is required');
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    // The custody decision is scoped to settlement credits, so the free-claim
    // endpoint keeps its own gate: enabling Vault-backed payouts in production
    // must not turn /api/faucet/mlcns into an open faucet.
    test('refuses a free claim when grants are off, without calling the payout path', async () => {
      isFreeGrantEnabled.mockReturnValueOnce(false);

      const res = await request(app).post('/api/faucet/mlcns').send({ address: 'mall1recipient' });

      expect(res.status).toBe(403);
      expect(res.body.error.message).toMatch(/Free faucet claims are not enabled/);
      expect(res.body.error.message).toMatch(/Converting Mallpoints and purchased Mallcoin are unaffected/);
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('credits MLCNS for a valid address and forwards the amount', async () => {
      creditMlcns.mockResolvedValue({
        success: true,
        transfer: { txHash: 'ABC' },
        balance: { mlcns: 1000 },
      });

      const res = await request(app)
        .post('/api/faucet/mlcns')
        .send({ address: 'mall1recipient', amountMlcns: 500 });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(creditMlcns).toHaveBeenCalledWith('mall1recipient', 500);
    });

    test('maps a service error status (e.g. cooldown) onto the HTTP response instead of defaulting to 500', async () => {
      const err = new Error('Please wait before requesting again');
      err.status = 429;
      creditMlcns.mockRejectedValue(err);

      const res = await request(app)
        .post('/api/faucet/mlcns')
        .send({ address: 'mall1recipient' });

      expect(res.status).toBe(429);
      expect(res.body.error.message).toBe('Please wait before requesting again');
    });

    test('falls back to 500 and includes rawLog when the chain rejects the tx', async () => {
      const err = new Error('out of gas');
      err.rawLog = 'execute wasm contract failed: out of gas';
      creditMlcns.mockRejectedValue(err);

      const res = await request(app)
        .post('/api/faucet/mlcns')
        .send({ address: 'mall1recipient' });

      expect(res.status).toBe(500);
      expect(res.body.error.message).toBe('out of gas');
      expect(res.body.error.details.log).toBe('execute wasm contract failed: out of gas');
    });
  });

  describe('POST /fund-gas', () => {
    test('rejects a request missing address', async () => {
      const res = await request(app).post('/api/faucet/fund-gas').send({});

      expect(res.status).toBe(400);
      expect(res.body.error.message).toBe('address is required');
      expect(fundGas).not.toHaveBeenCalled();
    });

    test('funds gas for a valid address', async () => {
      fundGas.mockResolvedValue({ success: true, txHash: 'DEF' });

      const res = await request(app)
        .post('/api/faucet/fund-gas')
        .send({ address: 'mall1recipient' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, txHash: 'DEF' });
      expect(fundGas).toHaveBeenCalledWith('mall1recipient');
    });

    test('maps a service error status onto the HTTP response', async () => {
      const err = new Error('faucet disabled');
      err.status = 403;
      fundGas.mockRejectedValue(err);

      const res = await request(app)
        .post('/api/faucet/fund-gas')
        .send({ address: 'mall1recipient' });

      expect(res.status).toBe(403);
      expect(res.body.error.message).toBe('faucet disabled');
    });
  });
});
