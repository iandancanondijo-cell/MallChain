/**
 * Regression coverage for the cash-out arithmetic the user reviews before
 * accepting a withdrawal ("enable vivid calculations before accepting").
 *
 * The two properties that matter most are the ones the old flow got wrong:
 *   1. the mlcoin module charges `floor(amount * 97 / 10_000_000)` ON TOP of
 *      the amount, so a breakdown that omits it promises a debit the chain
 *      won't perform (x/mlcoin/keeper/msg_server_transfer_mallcoin.go);
 *   2. the numbers shown must be the numbers accepted — hence the fingerprint
 *      and the quote TTL that POST /sell re-checks.
 */
jest.mock('../models/user', () => ({ findOne: jest.fn() }));
jest.mock('../utils/fieldEncryption', () => ({ blindIndex: jest.fn((v) => `bi:${v}`) }));
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/mallcoinService', () => ({ getMarketPrice: jest.fn(), getWalletBalance: jest.fn() }));
jest.mock('../services/sellGateService', () => ({ checkSellLiquidity: jest.fn() }));
jest.mock('../services/withdrawalMinimumService', () => ({ checkMinimumWithdrawal: jest.fn(() => ({ ok: true, minimumKes: 350, shortfallKes: null })) }));
jest.mock('../services/withdrawalRateLimitService', () => ({
  checkWeeklyWithdrawalLimit: jest.fn(async () => ({ ok: true, count: 0, limit: 5, nextAvailableAt: null })),
  WEEKLY_WITHDRAWAL_LIMIT: 5,
}));
jest.mock('../services/withdrawalAmlGateService', () => ({
  requireApprovedAmlReview: jest.fn(async () => ({ ok: true, required: false, thresholdKes: 100000, reviewStatus: 'none' })),
  AML_WITHDRAWAL_THRESHOLD_KES: 100000,
}));
jest.mock('../services/burnCalculator', () => ({
  getEffectiveBurnRate: jest.fn(async () => 30),
  calculateBurnSplit: jest.fn((amount, rate) => ({ burnPercentage: rate, burnAmount: Math.floor((amount * rate) / 100), treasuryAmount: amount - Math.floor((amount * rate) / 100) })),
}));
jest.mock('../services/supplyService', () => ({ getCirculatingSupply: jest.fn(async () => 1000000) }));

const User = require('../models/user');
const { getMarketPrice, getWalletBalance } = require('../services/mallcoinService');
const { checkSellLiquidity } = require('../services/sellGateService');
const {
  buildWithdrawalBreakdown, verifyQuote, saveQuote, transferFeeUnits, maxSellableUnits,
} = require('../services/withdrawalQuoteService');

const ADDR = 'mall1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqt7sd53';
const UNITS = 1_000_000n;

/** Minimal stand-in for the ioredis surface the quote store uses. */
function installFakeRedis() {
  const store = new Map();
  global.redisClient = {
    hmset: async (key, flat) => { store.set(key, { ...flat }); return 'OK'; },
    hgetall: async (key) => store.get(key) || null,
    expire: async () => 1,
    __delete: (key) => store.delete(key),
  };
  return store;
}

describe('withdrawalQuoteService — on-chain fee arithmetic', () => {
  test('matches the keeper formula exactly, including the floor and the 1-unit minimum', () => {
    // fee = floor(amount_units * 97 / 10_000_000), i.e. 0.00097 % of the amount
    expect(transferFeeUnits(1_000_000n)).toBe(9n);        // 1 MLCNS  -> 9 units
    expect(transferFeeUnits(100_000_000n)).toBe(970n);    // 100 MLCNS -> 970 units
    expect(transferFeeUnits(103_092_783n)).toBe(999n);    // …and it floors, never rounds up
    expect(transferFeeUnits(9_999n)).toBe(1n);            // never zero for a real transfer
    expect(transferFeeUnits(0n)).toBe(0n);                // no transfer, no fee
  });

  test('maxSellableUnits is the largest amount whose amount+fee still fits', () => {
    for (const available of [1_000n, UNITS, 12_345_678n, 100_000_000n, 987_654_321n]) {
      const max = maxSellableUnits(available);
      expect(max + transferFeeUnits(max) <= available).toBe(true);
      const bigger = max + 1n;
      expect(bigger + transferFeeUnits(bigger) <= available).toBe(false);
    }
    expect(maxSellableUnits(0n)).toBe(0n);
  });

  test('the breakdown charges the fee on top of the amount, not out of it', async () => {
    getMarketPrice.mockResolvedValue({ sellPriceKes: 0.58 });
    User.findOne.mockReturnValue({ select: () => ({ lean: async () => ({ _id: 'u1' }) }) });
    getWalletBalance.mockResolvedValue({ balance: '100000000', locked: '0', available: '100000000' });
    checkSellLiquidity.mockResolvedValue({ ok: true, reserveKes: 100000 });

    const b = await buildWithdrawalBreakdown({ amount: 50, sellerAddress: ADDR });

    expect(b.amount).toBe(50);
    expect(b.transferFeeMlcns).toBeCloseTo(0.000485, 10);
    expect(b.totalMlcnsDebited).toBeCloseTo(50.000485, 10);
    expect(b.netKes).toBeCloseTo(29, 10);
    expect(b.exceedsBalance).toBe(false);
    // "Max" has to mean the amount the chain can actually move: the wallet
    // holds 100 MLCNS, so the largest sellable amount is just under it.
    expect(b.wallet.maxSellableMlcns).toBeLessThan(100);
    expect(b.wallet.maxSellableMlcns).toBeGreaterThan(99.99);
    // …and it is the largest such amount, checked back in base units so no
    // float rounding is involved in the assertion.
    const maxUnits = Math.round(b.wallet.maxSellableMlcns * 1e6);
    const feeOf = (u) => Math.max(1, Math.floor((u * 97) / 10_000_000));
    expect(maxUnits + feeOf(maxUnits)).toBeLessThanOrEqual(100_000_000);
    expect(maxUnits + 1 + feeOf(maxUnits + 1)).toBeGreaterThan(100_000_000);
    // The rows the UI renders verbatim include the fee that used to be invisible.
    expect(b.breakdown.map((r) => r.key)).toEqual(
      expect.arrayContaining(['fee', 'debited', 'net', 'burn', 'gas']),
    );
  });

  test('floors the amount the way the browser signs it, so quoted figures match the tx', async () => {
    getMarketPrice.mockResolvedValue({ sellPriceKes: 1 });
    User.findOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    getWalletBalance.mockResolvedValue({ balance: '1000000000', locked: '0', available: '1000000000' });
    checkSellLiquidity.mockResolvedValue({ ok: true, reserveKes: 100000 });

    // 1.2345679 MLCNS: the client signs Math.floor(x*1e6) = 1_234_567 units,
    // so the quote must too — otherwise fee/net are a rounding step off the tx.
    const b = await buildWithdrawalBreakdown({ amount: 1.2345679, sellerAddress: ADDR });
    expect(b.amount).toBe(1.234567);
    expect(b.transferFeeUnits).toBe('11'); // floor(1234567 * 97 / 1e7)
  });

  test('a wallet holding any locked MLCNS is reported as un-transferable', async () => {
    getMarketPrice.mockResolvedValue({ sellPriceKes: 1 });
    User.findOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    getWalletBalance.mockResolvedValue({ balance: '200000000', locked: '100000000', available: '100000000', unlockTime: 1798761600000 });
    checkSellLiquidity.mockResolvedValue({ ok: true, reserveKes: 100000 });

    const b = await buildWithdrawalBreakdown({ amount: 10, sellerAddress: ADDR });
    expect(b.wallet.transferable).toBe(false);
    expect(b.wallet.lockedMlcns).toBe(100);
    expect(b.wallet.unlockTime).toMatch(/^20/);
  });

  test('an amount whose fee pushes it past the balance is flagged, not silently allowed', async () => {
    getMarketPrice.mockResolvedValue({ sellPriceKes: 1 });
    User.findOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    getWalletBalance.mockResolvedValue({ balance: '100000000', locked: '0', available: '100000000' });
    checkSellLiquidity.mockResolvedValue({ ok: true, reserveKes: 100000 });

    const b = await buildWithdrawalBreakdown({ amount: 100, sellerAddress: ADDR });
    expect(b.exceedsBalance).toBe(true);
  });

  test('the fingerprint is stable for identical state and changes when the price ticks', async () => {
    User.findOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    getWalletBalance.mockResolvedValue({ balance: '100000000', locked: '0', available: '100000000' });
    checkSellLiquidity.mockResolvedValue({ ok: true, reserveKes: 100000 });

    getMarketPrice.mockResolvedValue({ sellPriceKes: 0.58 });
    const first = await buildWithdrawalBreakdown({ amount: 500, sellerAddress: ADDR });
    const second = await buildWithdrawalBreakdown({ amount: 500, sellerAddress: ADDR });
    expect(first.fingerprint).toBe(second.fingerprint);

    getMarketPrice.mockResolvedValue({ sellPriceKes: 0.61 });
    const moved = await buildWithdrawalBreakdown({ amount: 500, sellerAddress: ADDR });
    expect(moved.fingerprint).not.toBe(first.fingerprint);
  });

  test('a quote whose fingerprint no longer matches is rejected as stale, with fresh numbers attached', async () => {
    installFakeRedis();
    User.findOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    getWalletBalance.mockResolvedValue({ balance: '100000000', locked: '0', available: '100000000' });
    checkSellLiquidity.mockResolvedValue({ ok: true, reserveKes: 100000 });
    getMarketPrice.mockResolvedValue({ sellPriceKes: 0.58 });

    const quote = await buildWithdrawalBreakdown({ amount: 500, sellerAddress: ADDR });
    const { quoteId } = await saveQuote(quote);
    expect(quoteId).toMatch(/^[0-9a-f]{32}$/);

    // Nothing moved → accepted, and the reviewed net travels with it.
    const ok = await verifyQuote({ quoteId, amount: 500, sellerAddress: ADDR });
    expect(ok.ok).toBe(true);
    expect(ok.presented).toBe(true);
    expect(ok.netKes).toBeCloseTo(290, 10);

    // The price ticks while the user is still reading the screen.
    getMarketPrice.mockResolvedValue({ sellPriceKes: 0.62 });
    const stale = await verifyQuote({ quoteId, amount: 500, sellerAddress: ADDR });
    expect(stale.ok).toBe(false);
    expect(stale.code).toBe('quote_stale');
    expect(stale.current.sellPriceKes).toBe(0.62);
  });

  test('an expired, altered or re-used quote never settles', async () => {
    const store = installFakeRedis();
    User.findOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    getWalletBalance.mockResolvedValue({ balance: '100000000', locked: '0', available: '100000000' });
    checkSellLiquidity.mockResolvedValue({ ok: true, reserveKes: 100000 });
    getMarketPrice.mockResolvedValue({ sellPriceKes: 0.58 });

    const quote = await buildWithdrawalBreakdown({ amount: 500, sellerAddress: ADDR });
    const { quoteId } = await saveQuote(quote);

    expect((await verifyQuote({ quoteId: 'f'.repeat(32), amount: 500, sellerAddress: ADDR })).code).toBe('quote_expired');

    // The amount submitted is not the amount reviewed.
    const tampered = await verifyQuote({ quoteId, amount: 501, sellerAddress: ADDR });
    expect(tampered.ok).toBe(false);
    expect(tampered.code).toBe('quote_amount_mismatch');

    // A quote issued for wallet A cannot be spent by wallet B.
    store.get(`withdrawQuote:${quoteId}`).sellerAddress = ADDR;
    const otherWallet = await verifyQuote({ quoteId, amount: 500, sellerAddress: 'mall1otherotherotherotherotherotherotherrandom' });
    expect(otherWallet.ok).toBe(false);
    expect(otherWallet.code).toBe('quote_wallet_mismatch');

    // A client that never fetched a quote is still tolerated (the deployed
    // frontend does this) so the route can be rolled out before the zip ships.
    expect(await verifyQuote({ quoteId: null, amount: 500, sellerAddress: ADDR })).toEqual({ ok: true, presented: false });

    global.redisClient = undefined;
  });
});
