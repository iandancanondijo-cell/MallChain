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
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../services/liquidityActivityService', () => ({
  recordWithdrawLiquidityActivity: jest.fn(),
}));
jest.mock('../services/activityEvents', () => ({
  emitWithdrawalProcessing: jest.fn(),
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
  B2CPayout.findOneAndUpdate.mockReset();
  B2CPayout.findOneAndUpdate.mockResolvedValue({ _id: 'payout-1' });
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
    expect(result.body).toMatchObject({
      success: true,
      txHash: 'SELL_TX_HASH',
      payoutStatus: 'initiated',
      payoutRef: 'PAYOUT_REF',
      // Daraja accepts a B2C request before the money lands; only the callback
      // may say the KES moved.
      moneySent: false,
    });
    expect(sale.pendingTxBytes).toBeNull();
    expect(sale.pendingTxBytesSetAt).toBeNull();
    expect(axios.post).toHaveBeenCalledTimes(1);
    expect(executeSellBurnWorkflow).toHaveBeenCalledTimes(1);
    expect(initiateB2CPayout).toHaveBeenCalledTimes(1);
    expect(B2CPayout.findOneAndUpdate).toHaveBeenCalledTimes(1);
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

    // 202, not 200: the cash-out was accepted and the sell broadcast, but no
    // payment has been sent. Answering success here is what made the wallet
    // report a withdrawal the user then waited on forever.
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({
      success: false,
      code: 'payout_on_hold',
      moneySent: false,
      payoutPending: true,
      payoutStatus: 'held',
      fundsMoved: true,
    });
    expect(result.body.resolveBy).toBeInstanceOf(Date);
    expect(result.body.maxDelayHours).toBe(72);
    expect(sale.status).toBe('broadcasted');
    expect(withdrawal.status).toBe('pending_review');
    expect(withdrawal.notes).toContain('Unable to verify');
    expect(recordWithdrawLiquidityActivity).toHaveBeenCalledWith(
      'payout_requires_review',
      withdrawal,
      expect.objectContaining({ status: 'pending', reason: expect.stringContaining('Unable to verify') })
    );
    expect(emitWithdrawalFailed).not.toHaveBeenCalled();
    expect(B2CPayout.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('answers 502 when Safaricom refused the payout, and keeps the sold coins on the platform clock', async () => {
    userIdForAddress.mockResolvedValue('user-1');
    initiateB2CPayout.mockResolvedValue({
      ok: false,
      error: 'Invalid Account or Consumer.',
      providerMode: 'live',
    });
    const sale = makeSale();
    const withdrawal = makeWithdrawal();

    const result = await executeSellSettlement(settlementArgs(sale, withdrawal));
    await new Promise((resolve) => setImmediate(resolve));

    expect(result.status).toBe(502);
    expect(result.body).toMatchObject({
      success: false,
      code: 'payout_refused',
      moneySent: false,
      error: 'Invalid Account or Consumer.',
    });
    // The client's fetch layer only surfaces `details` from a non-2xx body, so
    // the refusal has to carry enough for the UI to say "sold, not paid,
    // deadline X" instead of "cash-out failed, try again".
    expect(result.body.details).toMatchObject({
      saleId: 'sale-1',
      withdrawalId: 'withdrawal-1',
      txHash: 'SELL_TX_HASH',
      moneySent: false,
      fundsMoved: true,
    });
    // A refusal is told to the holder as a failure, but the record stays where
    // the SLA sweep can find it: closing it as `failed` used to mean the MLCNS
    // was sold and burned with nothing left to ever re-send it.
    expect(withdrawal.status).toBe('pending_review');
    expect(withdrawal.sellTxHash).toBe('SELL_TX_HASH');
    expect(new Date(withdrawal.slaDeadlineAt).getTime()).toBeGreaterThan(Date.now());
    expect(emitWithdrawalFailed).toHaveBeenCalledTimes(1);
    expect(recordWithdrawLiquidityActivity).toHaveBeenCalledWith(
      'payout_requires_review',
      withdrawal,
      expect.objectContaining({ status: 'pending', reason: 'Invalid Account or Consumer.' })
    );
  });

  test('holds rather than closes the withdrawal when the payout call throws', async () => {
    initiateB2CPayout.mockRejectedValue(new Error('circuit breaker open'));
    const sale = makeSale();
    const withdrawal = makeWithdrawal();

    const result = await executeSellSettlement(settlementArgs(sale, withdrawal));

    // An exception escaping initiateB2CPayout means no request completed, so the
    // payment is still ours to send. Marking it 'failed' took the record out of
    // every recovery path (the SLA sweep only reads held statuses) while the
    // user's MLCNS had already been sold.
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ success: false, code: 'payout_on_hold', moneySent: false });
    expect(withdrawal.status).toBe('pending_review');
    expect(recordWithdrawLiquidityActivity).toHaveBeenCalledWith(
      'payout_requires_review',
      withdrawal,
      expect.objectContaining({ status: 'pending', reason: 'circuit breaker open' })
    );
    expect(emitWithdrawalFailed).not.toHaveBeenCalled();
  });

  test('tells the holder the cash-out is processing, never completed, before the callback', async () => {
    userIdForAddress.mockResolvedValue('user-1');
    const sale = makeSale();
    const withdrawal = makeWithdrawal();

    await executeSellSettlement(settlementArgs(sale, withdrawal));
    // notifySeller is deliberately fire-and-forget (a dead mail server must not
    // affect settlement), so its promise chain needs a turn before asserting.
    await new Promise((resolve) => setImmediate(resolve));

    const events = require('../services/activityEvents');
    expect(events.emitWithdrawalProcessing).toHaveBeenCalledWith('user-1', expect.objectContaining({
      amount: 100,
      asset: 'MLCNS',
      reference_id: 'SELL_TX_HASH',
    }));
    // wallet.withdrawal_completed belongs to b2cPayoutService's callback, which
    // fires when Safaricom confirms the money reached the phone.
    expect(events.emitWithdrawalCompleted).toBeUndefined();
    expect(emitWithdrawalFailed).not.toHaveBeenCalled();
  });
});
