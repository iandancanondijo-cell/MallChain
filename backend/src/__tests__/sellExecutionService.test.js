jest.mock('axios');
jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../config', () => ({
  config: {
    chain: { broadcastMode: 'BROADCAST_MODE_SYNC' },
    payment: { safaricom: { consumerKey: '', consumerSecret: '' } },
  },
}));
jest.mock('../services/sellBurnService', () => ({
  executeSellBurnWorkflow: jest.fn(),
}));
jest.mock('../services/b2cPayoutService', () => ({
  initiateB2CPayout: jest.fn(),
}));
jest.mock('../services/mallcoinService', () => ({
  getMarketPrice: jest.fn(),
}));
jest.mock('../models/B2CPayout', () => ({
  create: jest.fn(),
}));
jest.mock('../services/liquidityActivityService', () => ({
  recordWithdrawLiquidityActivity: jest.fn(),
}));
jest.mock('../services/activityEvents', () => ({
  emitWithdrawalCompleted: jest.fn(),
  emitWithdrawalFailed: jest.fn(),
  userIdForAddress: jest.fn(),
}));
jest.mock('../services/walletAgeService', () => ({
  checkWalletWithdrawalAge: jest.fn(),
  describeWalletAgeBlock: jest.fn(() => 'Wallet is not old enough for withdrawal.'),
}));

const axios = require('axios');
const { executeSellBurnWorkflow } = require('../services/sellBurnService');
const { initiateB2CPayout } = require('../services/b2cPayoutService');
const { getMarketPrice } = require('../services/mallcoinService');
const B2CPayout = require('../models/B2CPayout');
const { recordWithdrawLiquidityActivity } = require('../services/liquidityActivityService');
const { emitWithdrawalFailed, userIdForAddress } = require('../services/activityEvents');
const { checkWalletWithdrawalAge } = require('../services/walletAgeService');
const { executeSellSettlement } = require('../services/sellExecutionService');

const VERIFIED_PRICE = {
  buyPriceKes: 0.62,
  sellPriceKes: 0.58,
  midPriceKes: 0.6,
  fallback: false,
  source: 'onchain',
};

function makeSale(overrides = {}) {
  return {
    saleId: 'sale-1',
    status: 'queued_liquidity',
    pendingTxBytes: 'ENCRYPTED_TX',
    pendingTxBytesSetAt: new Date('2026-11-29T00:00:00.000Z'),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function makeWithdrawal(overrides = {}) {
  return {
    withdrawalId: 'withdrawal-1',
    saleId: 'sale-1',
    status: 'queued_liquidity',
    amountKes: 58,
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function settlementArgs(sale, withdrawal) {
  return {
    sale,
    withdrawal,
    txBytes: 'BASE64_TX',
    amount: 100,
    phone: '254712345678',
    sellerAddress: 'mall1seller',
    saleId: sale.saleId,
    withdrawalId: withdrawal.withdrawalId,
    estimatedKes: withdrawal.amountKes,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  axios.post.mockReset();
  axios.post.mockResolvedValue({
    data: { tx_response: { txhash: 'SELL_TX_HASH', code: 0 } },
  });
  getMarketPrice.mockReset();
  getMarketPrice.mockResolvedValue({ ...VERIFIED_PRICE });
  checkWalletWithdrawalAge.mockReset();
  checkWalletWithdrawalAge.mockResolvedValue({ ok: true });
  executeSellBurnWorkflow.mockReset();
  executeSellBurnWorkflow.mockResolvedValue({
    burnExecuted: true,
    burnTxHash: 'BURN_TX_HASH',
    burnAmount: 10,
    treasuryAmount: 90,
    burnPercentage: 10,
    burnedTotalAfter: 100,
  });
  initiateB2CPayout.mockReset();
  initiateB2CPayout.mockResolvedValue({
    ok: true,
    payoutRef: 'PAYOUT_REF',
    pesaAmount: 58,
    providerMode: 'unconfigured',
  });
  B2CPayout.create.mockReset();
  B2CPayout.create.mockResolvedValue({ _id: 'payout-1' });
  recordWithdrawLiquidityActivity.mockReset();
  recordWithdrawLiquidityActivity.mockResolvedValue(undefined);
  userIdForAddress.mockReset();
  userIdForAddress.mockResolvedValue(null);
});

describe('executeSellSettlement price preflight', () => {
  test.each([
    ['fallback', { ...VERIFIED_PRICE, fallback: true, source: 'fallback' }],
    ['provenance-less', { buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6 }],
  ])('rejects a %s quote before mutation, signature consumption, broadcast, burn, or payout', async (_label, market) => {
    getMarketPrice.mockResolvedValue(market);
    const sale = makeSale();
    const withdrawal = makeWithdrawal();

    const result = await executeSellSettlement(settlementArgs(sale, withdrawal));

    expect(result).toMatchObject({
      status: 503,
      body: { code: 'market_price_unverified', retryable: true },
    });
    expect(sale.status).toBe('queued_liquidity');
    expect(sale.pendingTxBytes).toBe('ENCRYPTED_TX');
    expect(withdrawal.status).toBe('queued_liquidity');
    expect(sale.save).not.toHaveBeenCalled();
    expect(withdrawal.save).not.toHaveBeenCalled();
    expect(checkWalletWithdrawalAge).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
    expect(executeSellBurnWorkflow).not.toHaveBeenCalled();
    expect(initiateB2CPayout).not.toHaveBeenCalled();
    expect(recordWithdrawLiquidityActivity).not.toHaveBeenCalled();
  });

  test('keeps the queued signature when the final wallet-age gate rejects the withdrawal', async () => {
    checkWalletWithdrawalAge.mockResolvedValue({ ok: false, code: 'wallet_age_not_met' });
    const sale = makeSale();
    const withdrawal = makeWithdrawal();

    const result = await executeSellSettlement(settlementArgs(sale, withdrawal));

    expect(result).toMatchObject({ status: 403, body: { code: 'wallet_age_not_met' } });
    expect(sale.pendingTxBytes).toBe('ENCRYPTED_TX');
    expect(sale.save).not.toHaveBeenCalled();
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('consumes the queued signature only after every pre-broadcast gate passes', async () => {
    const sale = makeSale();
    const withdrawal = makeWithdrawal();

    const result = await executeSellSettlement(settlementArgs(sale, withdrawal));

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ success: true, txHash: 'SELL_TX_HASH' });
    expect(sale.pendingTxBytes).toBeNull();
    expect(sale.pendingTxBytesSetAt).toBeNull();
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(executeSellBurnWorkflow).toHaveBeenCalledTimes(1);
    expect(initiateB2CPayout).toHaveBeenCalledTimes(1);
    expect(B2CPayout.create).toHaveBeenCalledTimes(1);
    expect(withdrawal.status).toBe('payout_initiated');
  });

  test('keeps an already-broadcast sale pending review when payout verification is retryable', async () => {
    initiateB2CPayout.mockResolvedValue({
      ok: false,
      error: 'Unable to verify the current market price right now. Please try again shortly.',
      code: 'market_price_unverified',
      retryable: true,
      providerMode: 'unconfigured',
    });
    const sale = makeSale();
    const withdrawal = makeWithdrawal();

    const result = await executeSellSettlement(settlementArgs(sale, withdrawal));

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ success: true, payoutPending: true });
    expect(sale.status).toBe('broadcasted');
    expect(withdrawal.status).toBe('pending_review');
    expect(withdrawal.notes).toContain('Unable to verify');
    expect(recordWithdrawLiquidityActivity).toHaveBeenCalledWith(
      'payout_requires_review',
      withdrawal,
      expect.objectContaining({ status: 'pending', reason: expect.stringContaining('Unable to verify') })
    );
    expect(emitWithdrawalFailed).not.toHaveBeenCalled();
    expect(B2CPayout.create).not.toHaveBeenCalled();
  });
});
