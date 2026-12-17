// Regression coverage for POST /api/mallpoints/convert:
// 1. The conversion rate bug — it used to fetch the live MLCNS price and
//    then ignore it, hardcoding 1 MLPTS = 1 MLCNS regardless of the
//    established baseline (1 MLPTS = KSh 2, 1 MLCNS ~= KSh 0.60-0.62).
// 2. Liquidity bookkeeping — the pool is the credited-purchase ledger (see
//    liquidityController.fetchLedgerPoolReserves), so a conversion must
//    settle its liquidity bookkeeping without attempting the impossible
//    operator-signed MsgAddLiquidity (unfunded operator account; MLCNS is
//    an internal-ledger token the bank-coin dex can't hold) that used to
//    dead-letter every conversion into the convert-liquidity DLQ.
// 3. The route requires an ADR-036 wallet signature proving control of
//    `address` (see mallwallet/security/verifyAdr036.js) — without it,
//    anyone who knew an address with a badge + balance could force a real
//    operator-signed MLCNS credit + liquidity-add for it.
//
// verifyAdr036 itself is mocked here (not exercised with real crypto) for
// the same reason faucetService.test.js mocks @cosmjs/proto-signing:
// @cosmjs/crypto@0.39's argon2 support pulls in an ESM-only transitive
// dependency Jest's default CJS resolution can't parse — and unlike a
// service that only *uses* the offending package, verifyAdr036.js itself
// requires @cosmjs/amino at module scope, so Jest can't load the real file
// at all (mocked or not, any test importing it — even to test it directly
// — hits the same parse error). Its actual signature-verification math
// (valid signature accepted, wrong-address replay rejected, tampered
// signature rejected, missing fields rejected) was verified manually with
// a real @cosmjs/amino wallet outside Jest; these tests cover the route's
// wiring instead: does it call verifyConvertSignature with the right
// arguments, and does it actually gate on the result.
const request = require('supertest');
const express = require('express');

// The /convert handler debits balances inside a real Mongo transaction
// (mongoose.startSession → withTransaction). With no mongoose connection in
// the test process, commitTransaction buffers until timeout — fake the
// session layer to just run the transaction body. Everything else stays real.
jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    startSession: jest.fn(() => ({
      withTransaction: jest.fn(async (fn) => { await fn(); }),
      endSession: jest.fn().mockResolvedValue(undefined),
    })),
  };
});

jest.mock('../models/MallPointAccount', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
// The /convert handler debits User.mlpts_balance inside the same Mongo
// transaction as the MallPointAccount debit — the real model would buffer
// against a never-connected mongoose instance and time the test out.
jest.mock('../models/user', () => ({
  // Two shapes on one object: the balance debit reads
  // findOne(...).session(tx) while the identity gate reads
  // findOne(...).select('_id kycLevel').lean() (middleware/requireKyc.js
  // requireVerifiedWalletOwner). The implementation is set in beforeEach,
  // because clearAllMocks() does not restore a chain a test replaced.
  findOne: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({}),
}));
// Only consulted when the owner's kycLevel is below 2.
jest.mock('../models/kyc', () => ({
  findOne: jest.fn(() => ({
    select: jest.fn(() => ({
      sort: jest.fn(() => ({
        lean: jest.fn(() => Promise.resolve(null)),
      })),
    })),
  })),
}));
jest.mock('../services/mallpointsService', () => ({
  getChainUserPoints: jest.fn(),
  getConversionWindow: jest.fn(),
  mergePoints: jest.fn(),
  buildConversionStatus: jest.fn(),
}));
jest.mock('../services/badgeService', () => ({
  getUserBadgeInfo: jest.fn(),
}));
jest.mock('../services/faucetService', () => ({
  creditMlcns: jest.fn(),
  preflightMlcnsPayout: jest.fn(),
  // The per-conversion payout ceiling the route now converts into a points
  // cap. Kept at the deployed default (FAUCET_MAX_MLCNS) so the tests describe
  // real numbers rather than an arbitrary fixture.
  payoutMaxMlcns: jest.fn(() => 10000),
}));
jest.mock('../services/mallcoinService', () => ({
  getMarketPrice: jest.fn(),
  // (100 MLPTS * 2 KES/MLPTS) / 0.625 KES/MLCN = 320 MLCNS
  // ratio math: mlcns = (points * fixed) / scale → 320 = (100 * fixed) / 1e6 → fixed = 3,200,000
  getChainParams: jest.fn().mockResolvedValue({
    source: 'onchain',
    mlpts_per_mlcns: '3200000', // 3.2 MLPTS per 1 MLCNS
  }),
  getMlptsPerMlcnsScale: jest.fn().mockReturnValue(1000000),
  mlptsPerMlcnsToNumber: jest.fn().mockImplementation((s) => Number(s) / 1000000),
}));
jest.mock('../services/liquidityActivityService', () => ({
  recordLiquidityActivity: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../mallwallet/security/verifyAdr036', () => ({
  verifyConvertSignature: jest.fn(),
}));

const MallPointAccount = require('../models/MallPointAccount');
const User = require('../models/user');
const { buildConversionStatus, getChainUserPoints, getConversionWindow, mergePoints } = require('../services/mallpointsService');
const { getUserBadgeInfo } = require('../services/badgeService');
const { creditMlcns, preflightMlcnsPayout, payoutMaxMlcns } = require('../services/faucetService');
const { getMarketPrice } = require('../services/mallcoinService');
const { recordLiquidityActivity } = require('../services/liquidityActivityService');
const { verifyConvertSignature } = require('../mallwallet/security/verifyAdr036');
const mallpointsRouter = require('../routes/mallpoints');

const address = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const validBody = { address, timestamp: new Date().toISOString(), pubKey: 'fake-pubkey-b64', signature: 'fake-signature-b64' };

// One User collection answering both shapes this route reads: the identity gate
// wants findOne().select('_id kycLevel').lean() and the profile debit wants
// findOne().session(tx). kycLevel 2 is what the admin approval path writes and
// it settles the verdict on its own (middleware/requireKyc.js:117); a lower
// level falls through to the KYC document, mocked above as 'nothing submitted'.
function userCollection(profile = null, kycLevel = 2) {
  return () => ({
    session: jest.fn(async () => profile),
    select: jest.fn(() => ({ lean: jest.fn(async () => ({ _id: 'user-1', kycLevel })) })),
  });
}

describe('POST /api/mallpoints/convert', () => {
  let app;

  const ORIGINAL_TEST_MODE = process.env.TEST_MODE;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mallpoints', mallpointsRouter);
  });

  afterAll(() => {
    // process.env is a real Node global shared by every test file a Jest
    // worker happens to reuse — restore it rather than leave TEST_MODE
    // permanently 'true' for whatever file runs next in this worker.
    if (ORIGINAL_TEST_MODE === undefined) delete process.env.TEST_MODE;
    else process.env.TEST_MODE = ORIGINAL_TEST_MODE;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.MALLPOINT_PRICE_KES;
    // routes/mallpoints.js's /convert handler only skips its real Redis-
    // backed signature-replay guard (SET NX against
    // adr036_consumed:convert:<sig>) when TEST_MODE==='true' — without
    // this, every test here that reuses the same fixed fake `signature`
    // from validBody would hit a REAL Redis instance if one happens to be
    // reachable in the environment, and the second+ test to use it would
    // get rejected as a replay ("signature already used"). That made this
    // suite's pass/fail depend on whether a real Redis was running
    // wherever it happened to execute, rather than on the code under test.
    process.env.TEST_MODE = 'true';
    payoutMaxMlcns.mockReturnValue(10000);
    getUserBadgeInfo.mockResolvedValue({ exists: false });
    buildConversionStatus.mockReturnValue({ canConvert: true, reason: null });
    verifyConvertSignature.mockReturnValue(true);
    User.findOne.mockImplementation(userCollection());
    // Default: the payout path can pay. Cases that need a refusal set their own.
    preflightMlcnsPayout.mockResolvedValue(null);
  });

  function mockAccount(balance, purchasedBalance = 0) {
    const acc = { balance, purchasedBalance, lastConversionAt: null, save: jest.fn().mockResolvedValue(undefined) };
    MallPointAccount.findOne.mockResolvedValue(acc);
    // The transactional debit must find a matching row or the route 400s.
    MallPointAccount.findOneAndUpdate.mockResolvedValue({ address: 'mall1x', balance: balance - 1 });
    return acc;
  }

  // The rate the amount cap is derived from is computed by the real
  // services/conversionRateOracle, so the cap is read from GET /api/mallpoints/price
  // rather than hardcoded: that endpoint is what the conversion screen uses to
  // offer the choice, and the two must agree by construction rather than by two
  // tests both saying "3000".
  //
  // The price is pinned through buy/sell rather than midPriceKes because
  // marketPriceContract.normalizeMarketPrice derives the mid from buy+sell and
  // silently falls back to the protocol defaults (0.62/0.58 → mid 0.60) when
  // they are absent — a `{ midPriceKes }` fixture is not the quote the oracle
  // actually sees.
  async function publishedConversion(buyPriceKes = 0.625, sellPriceKes = 0.625) {
    getMarketPrice.mockResolvedValue({ buyPriceKes, sellPriceKes });
    const res = await request(app).get('/api/mallpoints/price');
    expect(res.status).toBe(200);
    expect(res.body.conversion).toBeTruthy();
    return res.body.conversion;
  }

  test('converts using the live MLCNS price, not a flat 1:1 rate', async () => {
    mockAccount(100); // 100 MLPTS
    getMarketPrice.mockResolvedValue({
      buyPriceKes: 0.625,
      sellPriceKes: 0.625,
      midPriceKes: 0.625,
    }); // MLCNS price; the oracle recomputes mid from normalized buy/sell
    creditMlcns.mockResolvedValue({ txHash: '0xabc' });

    const res = await request(app).post('/api/mallpoints/convert').send(validBody);

    expect(res.status).toBe(200);
    // 100 MLPTS * 2 KES/MLPTS = 200 KES; 200 / 0.625 = 320 MLCNS. NOT 100 (1:1).
    expect(res.body.mallcoins).toBe(320);
    expect(res.body.mallcoins).not.toBe(100);
    expect(creditMlcns).toHaveBeenCalledWith(address, 320);
  });

  test('settles liquidity bookkeeping via the ledger instead of an on-chain add', async () => {
    mockAccount(50);
    getMarketPrice.mockResolvedValue({ midPriceKes: 0.6 });
    creditMlcns.mockResolvedValue({ txHash: '0xdef' });

    const res = await request(app).post('/api/mallpoints/convert').send(validBody);

    expect(res.status).toBe(200);
    expect(res.body.liquidity).toEqual({ ledgerTracked: true });
    expect(recordLiquidityActivity).toHaveBeenCalledWith(
      expect.objectContaining({ flow: 'mallpoints_convert', stage: 'liquidity_settled', status: 'success' })
    );
  });

  test('rejects when the conversion window is closed', async () => {
    mockAccount(50);
    buildConversionStatus.mockReturnValue({ canConvert: false, reason: 'not yet' });

    const res = await request(app).post('/api/mallpoints/convert').send(validBody);

    expect(res.status).toBe(400);
    expect(creditMlcns).not.toHaveBeenCalled();
    expect(recordLiquidityActivity).not.toHaveBeenCalled();
  });

  test('refuses an unverified wallet owner even with a valid signature and an open window', async () => {
    // The conversion pays MLCNS out of the platform's own supply against
    // whoever holds the points, so it is a transaction and needs a verified
    // identity — and it needs it *after* the ADR-036 signature, because the
    // signature only proves control of the key, not who is behind it. The
    // points account must not even be read: a refusal that arrives after the
    // balance lookup is a refusal that could still race a debit.
    mockAccount(100);
    User.findOne.mockImplementation(userCollection(null, 1));

    const res = await request(app).post('/api/mallpoints/convert').send(validBody);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('kyc_verification_required');
    expect(res.body.details.verdict).toBe('not_submitted');
    expect(res.body.pointsDeducted).not.toBe(true);
    expect(MallPointAccount.findOne).not.toHaveBeenCalled();
    expect(creditMlcns).not.toHaveBeenCalled();
  });

  test('restores the points balance if the MLCNS credit itself fails', async () => {
    const acc = mockAccount(50);
    getMarketPrice.mockResolvedValue({ midPriceKes: 0.6 });
    creditMlcns.mockRejectedValue(new Error('faucet down'));

    const res = await request(app).post('/api/mallpoints/convert').send(validBody);

    expect(res.status).toBe(502);
    expect(acc.balance).toBe(50); // restored after being decremented
    expect(recordLiquidityActivity).not.toHaveBeenCalled();
  });

  describe('payout pre-flight: never debit points the server cannot pay for', () => {
    test('refuses before touching any balance when payouts are switched off', async () => {
      mockAccount(50);
      getMarketPrice.mockResolvedValue({ midPriceKes: 0.6 });
      preflightMlcnsPayout.mockResolvedValue({
        status: 503,
        code: 'payout_disabled',
        error: 'Mallcoin payouts are switched off on this deployment, so Mallpoints cannot be converted yet.',
      });

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('payout_disabled');
      expect(res.body.pointsDeducted).toBe(false);
      expect(res.body.conversionStatus.canConvert).toBe(false);
      expect(res.body.conversionStatus.reason).toBe(
        'Mallcoin payouts are switched off on this deployment, so Mallpoints cannot be converted yet.'
      );
      // Nothing was touched: no debit, no payout attempt, no ledger row.
      expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
      expect(recordLiquidityActivity).not.toHaveBeenCalled();
    });

    test('turns the payout cap into the number of points a holder can convert', async () => {
      // Backstop for a disagreement between the two views of the cap: the route
      // already refuses an over-limit amount from its own oracle reading, so the
      // only way to reach preflightMlcnsPayout with `over_payout_limit` is the
      // payout path computing a different number (rate moved between the preview
      // and the payout, or FAUCET_MAX_MLCNS differs from what /price published).
      // The response must still hand back a convertible amount instead of a dead
      // end — hence the balance below the cap and the untouched 3000 assertion.
      mockAccount(2500);
      getMarketPrice.mockResolvedValue({ midPriceKes: 0.6 });
      preflightMlcnsPayout.mockResolvedValue({
        status: 400,
        code: 'over_payout_limit',
        error: 'This conversion pays out 16666.665 Mallcoin, above the 10000 maximum for a single conversion.',
        maxMlcns: 10000,
      });

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('over_payout_limit');
      expect(res.body.payoutMaxMlcns).toBe(10000);
      // 10000 MALL ÷ 3.333333 MALL per point = 3000 points per conversion.
      expect(res.body.maxPointsPerConversion).toBe(3000);
      expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('lets a convertible amount through to the payout unchanged', async () => {
      mockAccount(100);
      getMarketPrice.mockResolvedValue({ midPriceKes: 0.625 });
      creditMlcns.mockResolvedValue({ txHash: '0xfeed' });

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(200);
      // Asserted against the rate the response itself reports rather than a
      // fixed 320: services/conversionRateOracle.js caches its answer for a
      // TTL, so within one Jest process the rate can be the one an earlier
      // test caused it to compute. What must hold regardless is that the
      // payout is asked for exactly what the pre-flight was asked about, and
      // that the amount matches the published rate.
      const ratio = res.body.ratio.proposed_rate / res.body.ratio.rate_scale;
      expect(res.body.mallcoins).toBeCloseTo(100 * ratio, 6);
      expect(preflightMlcnsPayout).toHaveBeenCalledWith(address, res.body.mallcoins);
      expect(creditMlcns).toHaveBeenCalledWith(address, res.body.mallcoins);
    });

    test('restores the profile MLPTS balance, not just the points account, when the payout fails', async () => {
      mockAccount(50);
      getMarketPrice.mockResolvedValue({ midPriceKes: 0.6 });
      User.findOne.mockImplementation(userCollection({ _id: 'user-1', walletAddress: address }));
      creditMlcns.mockRejectedValue(new Error('broadcast failed'));

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(502);
      expect(res.body.pointsDeducted).toBe(false);
      const moves = User.updateOne.mock.calls.map(([, u]) => u.$inc.mlpts_balance);
      // The transaction debited the profile by 50; the rollback must add 50
      // back, or a failed payout silently destroys the user's points.
      expect(moves).toEqual([-50, 50]);
    });
  });

  describe('choosing how many points to convert', () => {
    // Before this, /convert always converted Math.floor(balance). A single
    // payout is capped (10,000 MLCNS ≈ 3,125 points at 0.625 KES), so holders
    // above the cap were refused outright and holders below it had no say.
    test('the ceiling /price publishes is the ceiling /convert enforces', async () => {
      const conversion = await publishedConversion();

      expect(conversion.payoutMaxMlcns).toBe(10000);
      expect(conversion.valueRatio).toBeCloseTo(3.2, 6);
      expect(conversion.maxPointsPerConversion).toBe(Math.floor(10000 / conversion.valueRatio));
      expect(conversion.maxPointsPerConversion).toBe(3125);
    });

    test('honours an explicit partial amount and reports what is left', async () => {
      const { maxPointsPerConversion } = await publishedConversion();
      const balance = maxPointsPerConversion * 2; // comfortably over one conversion
      mockAccount(balance);
      // The profile debit has to follow the chosen amount too, or GATE 61's
      // MallPointAccount ↔ User.mlpts_balance parity breaks on partials.
      User.findOne.mockImplementation(userCollection(
        { _id: 'user-1', walletAddress: address, mlpts_balance: balance }
      ));
      creditMlcns.mockResolvedValue({ txHash: '0xpartial' });

      const res = await request(app).post('/api/mallpoints/convert')
        .send({ ...validBody, points: maxPointsPerConversion });

      expect(res.status).toBe(200);
      expect(res.body.convertedPoints).toBe(maxPointsPerConversion);
      expect(res.body.remainingPoints).toBe(balance - maxPointsPerConversion);
      expect(MallPointAccount.findOneAndUpdate.mock.calls[0][1].$inc.balance).toBe(-maxPointsPerConversion);
      expect(User.updateOne.mock.calls[0][1].$inc.mlpts_balance).toBe(-maxPointsPerConversion);
      expect(creditMlcns).toHaveBeenCalledWith(address, res.body.mallcoins);
      const ratio = res.body.ratio.proposed_rate / res.body.ratio.rate_scale;
      expect(res.body.mallcoins).toBeCloseTo(maxPointsPerConversion * ratio, 6);
      // Half the balance deliberately survives the window.
      expect(res.body.mallcoins).toBeLessThan(10001);
    });

    test('asks for an amount instead of silently spending the window on part of the balance', async () => {
      const { maxPointsPerConversion } = await publishedConversion();
      mockAccount(maxPointsPerConversion + 250);

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('amount_required');
      expect(res.body.pointsDeducted).toBe(false);
      expect(res.body.balancePoints).toBe(maxPointsPerConversion + 250);
      expect(res.body.maxPointsPerConversion).toBe(maxPointsPerConversion);
      expect(res.body.payoutMaxMlcns).toBe(10000);
      // The window itself is still open — the refusal is about the amount, so
      // the client must not be told it cannot convert at all.
      expect(res.body.conversionStatus.canConvert).toBe(true);
      expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
      expect(recordLiquidityActivity).not.toHaveBeenCalled();
    });

    test('refuses an explicit amount above the ceiling before consulting the payout path', async () => {
      const { maxPointsPerConversion } = await publishedConversion();
      mockAccount(maxPointsPerConversion * 3);

      const res = await request(app).post('/api/mallpoints/convert')
        .send({ ...validBody, points: maxPointsPerConversion + 1 });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('over_payout_limit');
      expect(res.body.balancePoints).toBe(maxPointsPerConversion * 3);
      expect(res.body.maxPointsPerConversion).toBe(maxPointsPerConversion);
      expect(res.body.pointsDeducted).toBe(false);
      expect(preflightMlcnsPayout).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('refuses an amount the holder does not have', async () => {
      const { maxPointsPerConversion } = await publishedConversion();
      mockAccount(40);

      const res = await request(app).post('/api/mallpoints/convert')
        .send({ ...validBody, points: maxPointsPerConversion });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('insufficient_points');
      expect(res.body.balancePoints).toBe(40);
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test.each([[10.5], [0], [-5], ['ten'], [true], [[]], [{}]])('rejects a points value that is not a positive whole number (%p)', async (points) => {
      mockAccount(500);

      const res = await request(app).post('/api/mallpoints/convert').send({ ...validBody, points });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('invalid_points');
      expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('accepts a whole number sent as a string, the way a form field submits it', async () => {
      mockAccount(500);
      getMarketPrice.mockResolvedValue({ buyPriceKes: 0.625, sellPriceKes: 0.625 });
      creditMlcns.mockResolvedValue({ txHash: '0xstr' });

      const res = await request(app).post('/api/mallpoints/convert').send({ ...validBody, points: '200' });

      expect(res.status).toBe(200);
      expect(res.body.convertedPoints).toBe(200);
      expect(res.body.remainingPoints).toBe(300);
    });

    test('rolls back the chosen amount, not the whole balance, when the payout fails', async () => {
      const { maxPointsPerConversion } = await publishedConversion();
      const acc = mockAccount(maxPointsPerConversion * 2);
      creditMlcns.mockRejectedValue(new Error('broadcast failed'));

      const res = await request(app).post('/api/mallpoints/convert')
        .send({ ...validBody, points: maxPointsPerConversion });

      expect(res.status).toBe(502);
      expect(res.body.pointsDeducted).toBe(false);
      expect(acc.balance).toBe(maxPointsPerConversion * 2);
      expect(MallPointAccount.findOneAndUpdate.mock.calls.pop()[1].$inc.balance).toBe(maxPointsPerConversion);
    });

    test('a balance under the ceiling still converts in full when no amount is sent', async () => {
      mockAccount(100);
      getMarketPrice.mockResolvedValue({ midPriceKes: 0.625 });
      creditMlcns.mockResolvedValue({ txHash: '0xfull' });

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(200);
      expect(res.body.convertedPoints).toBe(100);
      expect(res.body.remainingPoints).toBe(0);
      expect(res.body.nextAllowedConversionAt).toBeNull();
    });
  });

  describe('wallet-ownership signature requirement', () => {
    test('rejects a request missing any signature field, without even checking the balance', async () => {
      mockAccount(50);

      const res = await request(app).post('/api/mallpoints/convert').send({ address });

      expect(res.status).toBe(401);
      expect(verifyConvertSignature).not.toHaveBeenCalled();
      expect(MallPointAccount.findOne).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('rejects an expired timestamp before even attempting verification', async () => {
      mockAccount(50);
      const staleTimestamp = new Date(Date.now() - 11 * 60 * 1000).toISOString(); // past the 10-minute window, not exactly on its edge

      const res = await request(app)
        .post('/api/mallpoints/convert')
        .send({ ...validBody, timestamp: staleTimestamp });

      expect(res.status).toBe(401);
      expect(verifyConvertSignature).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('rejects when verifyConvertSignature reports the signature invalid', async () => {
      mockAccount(50);
      verifyConvertSignature.mockReturnValue(false);

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(401);
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('verifies against the claimed address/timestamp/pubKey/signature, not just presence', async () => {
      mockAccount(50);
      getMarketPrice.mockResolvedValue({ midPriceKes: 0.6 });
      creditMlcns.mockResolvedValue({ txHash: '0xok' });

      await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(verifyConvertSignature).toHaveBeenCalledWith(
        expect.objectContaining({
          address: validBody.address,
          timestamp: validBody.timestamp,
          pubKeyBase64: validBody.pubKey,
          signatureBase64: validBody.signature,
        })
      );
    });

    test('a valid signature is accepted and the conversion proceeds', async () => {
      mockAccount(50);
      getMarketPrice.mockResolvedValue({ midPriceKes: 0.6 });
      creditMlcns.mockResolvedValue({ txHash: '0xok' });

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(200);
      expect(creditMlcns).toHaveBeenCalled();
    });
  });

  describe('purchased vs earned buckets', () => {
    // Rule: Mallpoints bought with money can fund campaigns only; points earned
    // from tasks/rewards are the only ones convertible to Mallcoin.
    test('refuses to convert purchased Mallpoints', async () => {
      mockAccount(100, 100); // all purchased
      getMarketPrice.mockResolvedValue({ buyPriceKes: 0.625, sellPriceKes: 0.625 });

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('purchased_points_not_convertible');
      expect(res.body.pointsDeducted).toBe(false);
      expect(res.body.purchasedPoints).toBe(100);
      expect(res.body.earnedPoints).toBe(0);
      expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('converts only the earned slice of a mixed balance and leaves purchased untouched', async () => {
      mockAccount(150, 100); // 100 purchased + 50 earned
      getMarketPrice.mockResolvedValue({ buyPriceKes: 0.625, sellPriceKes: 0.625 });
      creditMlcns.mockResolvedValue({ txHash: '0xmixed' });

      const res = await request(app).post('/api/mallpoints/convert').send(validBody);

      expect(res.status).toBe(200);
      expect(res.body.convertedPoints).toBe(50);
      expect(res.body.remainingPoints).toBe(0);
      const [debitFilter, debitUpdate] = MallPointAccount.findOneAndUpdate.mock.calls[0];
      // Only total balance moves; purchasedBalance is not debited, so the
      // purchased slice stays intact and the earned remainder hits zero.
      expect(debitUpdate.$inc).toEqual({ balance: -50 });
      expect(JSON.stringify(debitFilter)).toContain('$purchasedBalance');
      expect(creditMlcns).toHaveBeenCalledWith(address, res.body.mallcoins);
    });

    test('refuses an explicit amount that would spill into purchased points', async () => {
      mockAccount(150, 100); // earned = 50
      getMarketPrice.mockResolvedValue({ buyPriceKes: 0.625, sellPriceKes: 0.625 });

      const res = await request(app).post('/api/mallpoints/convert')
        .send({ ...validBody, points: 60 });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('insufficient_points');
      expect(res.body.balancePoints).toBe(50);
      expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
      expect(creditMlcns).not.toHaveBeenCalled();
    });

    test('GET /:address reports earned, purchased and convertible amounts separately', async () => {
      mockAccount(150, 100);
      getChainUserPoints.mockResolvedValue({ exists: false, points: 0, tasksCompleted: 0, lastEarned: 0 });
      mergePoints.mockImplementation(({ dbBalance }) => ({
        balance: dbBalance, chainPoints: 0, dbPoints: dbBalance, sources: { database: dbBalance },
      }));
      getConversionWindow.mockResolvedValue(null);

      const res = await request(app).get(`/api/mallpoints/${address}`);

      expect(res.status).toBe(200);
      expect(res.body.balance).toBe(150);
      expect(res.body.purchasedPoints).toBe(100);
      expect(res.body.earnedPoints).toBe(50);
      expect(res.body.convertiblePoints).toBe(50);
    });
  });
});
