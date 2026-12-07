// SEC3 integration: initiateB2CPayout must consult the per-tx/daily caps
// BEFORE calling Safaricom at all — a rejected payout must never actually
// reach the B2C endpoint.
jest.mock('../config', () => ({
  config: {
    chain: { rest: 'http://localhost:1317' },
    payment: {
      safaricom: {
        apiBaseUrl: 'https://sandbox.safaricom.co.ke',
        consumerKey: 'test-key',
        consumerSecret: 'test-secret',
        b2cInitiatorName: 'testapi',
        businessShortCode: '174379',
        securityCredential: 'test-cred',
        commandId: 'BusinessPayment',
        payoutCallbackUrl: 'http://localhost:4000/api/buy/payout/callback',
      },
    },
  },
}));
jest.mock('../services/mallcoinService', () => ({
  getMarketPrice: jest.fn().mockResolvedValue({
    buyPriceKes: 0.93,
    sellPriceKes: 1,
    fallback: false,
    source: 'onchain',
  }), // above-ceiling input must clamp to 0.87
}));
jest.mock('../services/treasuryLimitsService', () => ({
  checkPayoutLimits: jest.fn(),
  recordPayout: jest.fn().mockResolvedValue(undefined),
}));
// initiateB2CPayout checks for an already-sent payout before it dials Safaricom
// (a re-push from the SLA sweep or the admin retry button must not pay a seller
// twice), so the model needs a stub — an unmocked mongoose query hangs the run.
const B2CPayout = require('../models/B2CPayout');
jest.mock('../models/B2CPayout', () => ({
  findOne: jest.fn(),
}));
const axios = require('axios');
jest.mock('axios');

const { checkPayoutLimits, recordPayout } = require('../services/treasuryLimitsService');
const { getMarketPrice } = require('../services/mallcoinService');
const { initiateB2CPayout } = require('../services/b2cPayoutService');

describe('initiateB2CPayout — treasury caps', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getMarketPrice.mockResolvedValue({ buyPriceKes: 0.93, sellPriceKes: 1, fallback: false, source: 'onchain' });
    B2CPayout.findOne.mockReset();
    B2CPayout.findOne.mockResolvedValue(null);
  });

  test('never calls Safaricom or the treasury ledger when the price is unverified', async () => {
    getMarketPrice.mockResolvedValue({ sellPriceKes: 0.58, fallback: true, source: 'fallback' });

    const result = await initiateB2CPayout({ sellerPhone: '254700000000', mlcnsAmount: 100, saleId: 'sale-price' });

    expect(result).toMatchObject({
      ok: false,
      code: 'market_price_unverified',
      retryable: true,
    });
    expect(checkPayoutLimits).not.toHaveBeenCalled();
    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
    expect(recordPayout).not.toHaveBeenCalled();
  });

  test('rejects a legacy cached quote with no provenance instead of trusting its normalized value', async () => {
    getMarketPrice.mockResolvedValue({ sellPriceKes: 0.58 });

    const result = await initiateB2CPayout({ sellerPhone: '254700000000', mlcnsAmount: 100, saleId: 'sale-legacy-price' });

    expect(result).toMatchObject({ ok: false, code: 'market_price_unverified', retryable: true });
    expect(checkPayoutLimits).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('rejects an incomplete chain quote instead of pricing a payout from one side', async () => {
    getMarketPrice.mockResolvedValue({ buyPriceKes: 0.62, fallback: false, source: 'onchain' });

    const result = await initiateB2CPayout({ sellerPhone: '254700000000', mlcnsAmount: 100, saleId: 'sale-incomplete-price' });

    expect(result).toMatchObject({ ok: false, code: 'market_price_unverified', retryable: true });
    expect(checkPayoutLimits).not.toHaveBeenCalled();
    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
    expect(recordPayout).not.toHaveBeenCalled();
  });

  test('never calls Safaricom when the caps check rejects the payout', async () => {
    checkPayoutLimits.mockResolvedValue({ ok: false, reason: 'exceeds the per-transaction limit' });

    const result = await initiateB2CPayout({ sellerPhone: '254700000000', mlcnsAmount: 100, saleId: 'sale-1' });

    expect(result.ok).toBe(false);
    expect(result.requiresApproval).toBe(true);
    expect(result.error).toMatch(/per-transaction limit/);
    expect(axios.get).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
    expect(recordPayout).not.toHaveBeenCalled();
  });

  test('calls Safaricom and records the payout when the caps check passes', async () => {
    checkPayoutLimits.mockResolvedValue({ ok: true });
    axios.get.mockResolvedValue({ data: { access_token: 'tok' } });
    axios.post.mockResolvedValue({ data: { ConversationID: 'conv-1' } });

    const result = await initiateB2CPayout({ sellerPhone: '254700000000', mlcnsAmount: 100, saleId: 'sale-2' });

    expect(result.ok).toBe(true);
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(checkPayoutLimits).toHaveBeenCalledWith(87); // 100 MLCNS * clamped 0.87 KES/MLCNS
    expect(recordPayout).toHaveBeenCalledWith(87);
  });

  // A payout may be re-pushed for the same sale twice: the 72h SLA sweep and the
  // treasury admin's retry button. Re-sending one Safaricom already accepted is
  // a real payment of real money, twice.
  test('returns the existing reference instead of re-sending a payout Safaricom accepted', async () => {
    checkPayoutLimits.mockResolvedValue({ ok: true });
    B2CPayout.findOne.mockResolvedValue({ payoutRef: 'conv-earlier', payoutStatus: 'initiated', pesaAmount: 87 });

    const result = await initiateB2CPayout({ sellerPhone: '254700000000', mlcnsAmount: 100, saleId: 'sale-3' });

    expect(result).toMatchObject({ ok: true, payoutRef: 'conv-earlier', deduplicated: true });
    expect(axios.post).not.toHaveBeenCalled();
    expect(recordPayout).not.toHaveBeenCalled();
  });

  test('still re-sends a payout whose previous attempt failed', async () => {
    checkPayoutLimits.mockResolvedValue({ ok: true });
    axios.get.mockResolvedValue({ data: { access_token: 'tok' } });
    axios.post.mockResolvedValue({ data: { ConversationID: 'conv-retry' } });
    // The query itself excludes 'failed'; assert the filter, not just the result.
    B2CPayout.findOne.mockResolvedValue(null);

    const result = await initiateB2CPayout({ sellerPhone: '254700000000', mlcnsAmount: 100, saleId: 'sale-4' });

    expect(result).toMatchObject({ ok: true, payoutRef: 'conv-retry' });
    expect(B2CPayout.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ saleId: 'sale-4' }),
    );
    expect(B2CPayout.findOne.mock.calls[0][0].payoutStatus.$in).toEqual(['pending', 'initiated', 'succeeded']);
  });

  test('holds rather than risks a double payment when the payout ledger is unreadable', async () => {
    checkPayoutLimits.mockResolvedValue({ ok: true });
    axios.get.mockResolvedValue({ data: { access_token: 'tok' } });
    B2CPayout.findOne.mockRejectedValue(new Error('mongo selection timeout'));

    const result = await initiateB2CPayout({ sellerPhone: '254700000000', mlcnsAmount: 100, saleId: 'sale-5' });

    expect(result).toMatchObject({ ok: false, requiresApproval: true });
    expect(axios.post).not.toHaveBeenCalled();
  });
});
