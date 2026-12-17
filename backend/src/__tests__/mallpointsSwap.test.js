// Coverage for the MLCNS -> MLPTS swap (services/swapService.js + the three
// /api/mallpoints/swap routes).
//
// What matters here is that a swap cannot pay out points for a transfer that did
// not happen, cannot pay twice for one transfer, and prices itself off the same
// rate the forward conversion publishes. The on-chain read is faked (a real
// MsgTransferMallcoin is never broadcast from a test); everything else, including
// the keeper's fee arithmetic, is exercised for real.
const request = require('supertest');
const express = require('express');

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

// verifyAdr036 requires @cosmjs/amino at module scope, which Jest's CJS
// resolution cannot parse (see the note at the top of mallpointsConvert.test.js).
jest.mock('../mallwallet/security/verifyAdr036', () => ({
  verifyConvertSignature: jest.fn(),
  verifySwapSignature: jest.fn(),
}));

jest.mock('../models/MallPointAccount', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../models/user', () => ({
  // Two shapes: creditPoints/settle read findOne().session(tx), and the
  // transaction gate in routes/mallpoints.js reads
  // findOne().select('_id kycLevel').lean(). The implementation is set in
  // beforeEach, because clearAllMocks() does not restore a chain a test replaced.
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
jest.mock('../utils/fieldEncryption', () => ({
  blindIndex: (v) => `blind:${v}`,
  encryptField: (v) => v,
  decryptField: (v) => v,
  isEncrypted: () => false,
  KEY_VERSION: 'v1',
}));
jest.mock('../services/mallpointsService', () => ({
  getChainUserPoints: jest.fn(),
  getConversionWindow: jest.fn(),
  mergePoints: jest.fn(),
  buildConversionStatus: jest.fn(),
}));
jest.mock('../services/badgeService', () => ({ getUserBadgeInfo: jest.fn() }));
jest.mock('../services/faucetService', () => ({
  creditMlcns: jest.fn(),
  preflightMlcnsPayout: jest.fn(),
  payoutMaxMlcns: jest.fn(() => 10000),
  getFaucetStatus: jest.fn(),
}));
jest.mock('../services/mallcoinService', () => ({
  getMarketPrice: jest.fn(),
  getChainParams: jest.fn(),
  getMlptsPerMlcnsScale: jest.fn().mockReturnValue(1000000),
  mlptsPerMlcnsToNumber: jest.fn((s) => Number(s) / 1000000),
  isValidAddress: jest.fn((a) => typeof a === 'string' && /^mall1[a-z0-9]+$/.test(a)),
  getWalletBalance: jest.fn(),
}));
// The oracle is mocked so the spread arithmetic is asserted against a pinned
// rate; the "both legs price from one source" property is covered separately by
// the swap status test reading the same function the convert route calls.
jest.mock('../services/conversionRateOracle', () => ({
  getDynamicConversionRate: jest.fn(),
  RATE_SCALE: 1000000,
}));
jest.mock('../services/mallcoinTxBuilder', () => ({ pollTxConfirmation: jest.fn() }));
jest.mock('../services/liquidityActivityService', () => ({
  recordLiquidityActivity: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/activityEvents', () => ({
  emitMlptsConversionCompleted: jest.fn().mockResolvedValue(undefined),
  emitMlptsSwapInCompleted: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../mallwallet/queue/redis', () => () => {
  throw new Error('redis must not be reached: these tests run with TEST_MODE=true');
});

// The fake model must be required from its own file: a jest.mock factory cannot
// reference anything declared in this module.
jest.mock('../models/MallcoinSwap', () => require('./mallcoinSwapFake').makeSwapModel());

const address = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const pool = 'mall1faucet0000000000000000000000000000000pool';
const ORACLE = {
  source: 'market',
  proposedRate: 3200000, // 3.2 MLCNS per MLPTS
  rateScale: 1000000,
  minRate: 580000,
  maxRate: 10000000,
  clamped: false,
  mlptsPriceKes: 2,
  mlcnsMidPriceKes: 0.625,
};

const MallcoinSwap = require('../models/MallcoinSwap');
const User = require('../models/user');
const MallPointAccount = require('../models/MallPointAccount');
const swapService = require('../services/swapService');
const { getDynamicConversionRate } = require('../services/conversionRateOracle');
const { getFaucetStatus } = require('../services/faucetService');
const { getWalletBalance } = require('../services/mallcoinService');
const { pollTxConfirmation } = require('../services/mallcoinTxBuilder');
const { recordLiquidityActivity } = require('../services/liquidityActivityService');
const { appendAuditEvent } = require('../services/auditChainService');
const { emitMlptsSwapInCompleted } = require('../services/activityEvents');
const { verifySwapSignature } = require('../mallwallet/security/verifyAdr036');

/** The transfer event the keeper emits, as CometBFT returns it. */
function transferEvent({ from = address, to = pool, amountBase, feeBase = 97 }) {
  return {
    type: 'mlcoin_transfer',
    attributes: [
      { key: 'from', value: from },
      { key: 'to', value: to },
      { key: 'amount', value: String(amountBase) },
      { key: 'fee', value: String(feeBase) },
    ],
  };
}

function confirmedTx(events, code = 0) {
  return { height: 1234, code, log: code ? 'failed' : '', events };
}

const HASH_A = 'A'.repeat(64);
const HASH_B = 'B'.repeat(64);

beforeEach(() => {
  jest.clearAllMocks();
  // jest.clearAllMocks() does not touch module-scope state: without this the
  // pool resolved by an earlier quote is still served after a later case makes
  // the payout wallet unreadable, so the fail-closed tests cannot fail closed.
  swapService._resetSwapPoolCache();
  process.env.TEST_MODE = 'true';
  delete process.env.MALLCOIN_SWAP_POOL_ADDRESS;
  delete process.env.MALLPOINTS_SWAP_SPREAD_BPS;
  MallcoinSwap._rows.clear();
  MallcoinSwap._claimed.clear();
  getDynamicConversionRate.mockResolvedValue(ORACLE);
  getFaucetStatus.mockResolvedValue({ faucetAddress: pool });
  getWalletBalance.mockResolvedValue({ availableDisplay: 500, exists: true });
  pollTxConfirmation.mockResolvedValue(confirmedTx([transferEvent({ amountBase: 10000000 })]));
  recordLiquidityActivity.mockResolvedValue(undefined);
  appendAuditEvent.mockResolvedValue(undefined);
  emitMlptsSwapInCompleted.mockResolvedValue(undefined);
  verifySwapSignature.mockReturnValue(true);
  // creditPoints looks the profile up by blind index to mirror the debit side of
  // /convert, so a swap must have a user to notify for these cases. The same row
  // answers the identity gate, which needs a verified owner: kycLevel 2 is what
  // the admin approval path writes and settles the verdict on its own.
  User.findOne.mockImplementation(() => ({
    session: jest.fn(async () => ({ _id: 'user-1' })),
    select: jest.fn(() => ({ lean: jest.fn(async () => ({ _id: 'user-1', kycLevel: 2 })) })),
  }));
});

describe('the keeper transfer fee', () => {
  // x/mlcoin/keeper/msg_server_transfer_mallcoin.go: fee = amount*97/10_000_000,
  // floored, minimum 1 base unit. The quote's balance check depends on this
  // matching, because the sender is debited amount + fee.
  test.each([
    [1000000, 9],
    [10000000, 97],
    [100000000, 970],
    [1030928, 10],
    [10000, 1], // 0.097 floors to 0, so the minimum applies
    [1, 1],
  ])('fee for %p base units is %p', (amount, fee) => {
    expect(swapService.transferFeeBase(amount)).toBe(fee);
  });
});

describe('quoteSwapToPoints', () => {
  test('prices the swap off the oracle rate and takes the entry spread', async () => {
    const quote = await swapService.quoteSwapToPoints({ address, mlcns: 10 });

    // gross = 10 / 3.2 = 3.125 points; 1000 bps spread -> floor(3.125/1.1) = 2.
    expect(quote.points).toBe(2);
    expect(quote.gross_points_at_chain_rate).toBeCloseTo(3.125, 6);
    expect(quote.points_lost_to_spread).toBeCloseTo(1.125, 6);
    expect(quote.spread_bps).toBe(1000);
    expect(quote.rate.proposed_rate).toBe(ORACLE.proposedRate);
    // The number the holder is paid by, not the raw chain rate.
    expect(quote.mlcns_per_point_quoted).toBeCloseTo(5, 6);
  });

  test('tells the caller the debit is amount plus fee, and whether it is affordable', async () => {
    getWalletBalance.mockResolvedValue({ availableDisplay: 9, exists: true });
    const quote = await swapService.quoteSwapToPoints({ address, mlcns: 10 });

    expect(quote.transfer.amount_base).toBe(10000000);
    expect(quote.transfer.fee_base).toBe(97);
    expect(quote.transfer.total_debit_mlcns).toBeCloseTo(10.000097, 8);
    // 9 MLCNS on hand cannot pay a 10.000097 debit.
    expect(quote.wallet.sufficient).toBe(false);
    expect(quote.wallet.available_mlcns).toBe(9);
  });

  test('still quotes when the balance read fails, rather than inventing one', async () => {
    getWalletBalance.mockRejectedValue(new Error('chain rest down'));
    const quote = await swapService.quoteSwapToPoints({ address, mlcns: 10 });

    expect(quote.wallet).toBeNull();
    expect(quote.points).toBe(2);
  });

  test('honours MALLCOIN_SWAP_POOL_ADDRESS over the payout wallet', async () => {
    process.env.MALLCOIN_SWAP_POOL_ADDRESS = pool.replace(/pool$/, 'other1');
    const quote = await swapService.quoteSwapToPoints({ address, mlcns: 10 });
    expect(quote.poolAddress).toBe(process.env.MALLCOIN_SWAP_POOL_ADDRESS);
    expect(getFaucetStatus).not.toHaveBeenCalled();
  });

  test('fails closed when no pool can be named', async () => {
    getFaucetStatus.mockResolvedValue(null);
    await expect(swapService.quoteSwapToPoints({ address, mlcns: 10 })).rejects.toMatchObject({
      status: 503,
      code: 'swap_unconfigured',
    });
    expect(MallcoinSwap.create).not.toHaveBeenCalled();
  });

  test('writes one quote row, at the rate it published', async () => {
    const before = MallcoinSwap._rows.size;
    const quote = await swapService.quoteSwapToPoints({ address, mlcns: 10 });

    expect(MallcoinSwap._rows.size).toBe(before + 1);
    const row = MallcoinSwap._rows.get(quote.swapId);
    expect(row).toMatchObject({
      address, mlcns: 10, points: 2, proposedRate: 3200000, rateScale: 1000000,
      spreadBps: 1000, poolAddress: pool, status: 'quoted',
    });
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  test('rejects an amount that cannot be transferred exactly', async () => {
    await expect(swapService.quoteSwapToPoints({ address, mlcns: 1.0000001 })).rejects.toMatchObject({
      code: 'invalid_precision',
    });
  });

  test.each([[0.5], [10001], [-1], [NaN], ['ten'], [true], [[]]])('rejects mlcns %p', async (mlcns) => {
    await expect(swapService.quoteSwapToPoints({ address, mlcns })).rejects.toMatchObject({
      status: expect.any(Number),
    });
  });

  test('rejects an address that is not on this chain', async () => {
    await expect(swapService.quoteSwapToPoints({ address: 'cosmos1abc', mlcns: 10 })).rejects.toMatchObject({
      code: 'invalid_address',
    });
  });

  test('refuses an amount worth less than one point instead of settling zero', async () => {
    getDynamicConversionRate.mockResolvedValue({ ...ORACLE, proposedRate: 1000000000 }); // 1000 MLCNS/point
    await expect(swapService.quoteSwapToPoints({ address, mlcns: 1 })).rejects.toMatchObject({
      code: 'amount_too_small',
    });
  });
});

async function quoted(mlcns = 10) {
  return swapService.quoteSwapToPoints({ address, mlcns });
}

describe('settleSwapToPoints', () => {
  test('credits both point ledgers and records the swap once the transfer checks out', async () => {
    const quote = await quoted();
    const res = await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });

    expect(res).toMatchObject({ ok: true, mlcns: 10, points: 2, blockHeight: 1234 });
    expect(MallcoinSwap._rows.get(quote.swapId)).toMatchObject({
      status: 'credited', txHash: HASH_A, transferAmountBase: 10000000,
    });
    // Both stores move together, mirroring the forward conversion's debit, and
    // the credited points land in the purchased bucket (bought with MLCNS).
    expect(MallPointAccount.findOneAndUpdate).toHaveBeenCalledWith(
      { address },
      expect.objectContaining({ $inc: { balance: 2, purchasedBalance: 2 } }),
      expect.objectContaining({ upsert: true })
    );
    expect(recordLiquidityActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        flow: 'mlcns_swap_to_points', status: 'success', amountMlcns: 10,
        // The Mallpoint side has no column of its own on the ledger row, and the
        // admin Mallpoints ledger reads it out of metadata — dropping this would
        // silently report zero points created by swaps.
        metadata: { mlptsCredited: 2 },
      })
    );
    expect(appendAuditEvent).toHaveBeenCalledWith(
      expect.anything(), 'mlcns_swap_to_points_settled', expect.any(String), expect.objectContaining({ txHash: HASH_A })
    );
  });

  test('does not claim a reserve change, because no fiat entered', async () => {
    const quote = await quoted();
    await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });

    const entry = recordLiquidityActivity.mock.calls[0][0];
    expect(entry.affectsReserves).not.toBe(true);
    expect(entry.fiatAmount).toBe(0);
  });

  test('settles one transfer once: a second call reports the first credit', async () => {
    const quote = await quoted();
    await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });
    const creditsAfterFirst = MallPointAccount.findOneAndUpdate.mock.calls.length;

    const again = await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });

    expect(again.alreadySettled).toBe(true);
    expect(MallPointAccount.findOneAndUpdate.mock.calls.length).toBe(creditsAfterFirst);
  });

  test('refuses to let one transfer pay for two quotes', async () => {
    // Both quotes are the same size on purpose. A reused transfer of a *different*
    // size is refused earlier by the amount check, so it never reaches the guard
    // this test pins: the unique index on txHash, which is what stops one
    // 10-MLCNS transfer from buying points twice.
    const first = await quoted(10);
    const second = await quoted(10);
    await swapService.settleSwapToPoints({ swapId: first.swapId, txHash: HASH_A });

    await expect(swapService.settleSwapToPoints({ swapId: second.swapId, txHash: HASH_A }))
      .rejects.toMatchObject({ status: 409, code: 'transfer_already_settled' });

    expect(MallPointAccount.findOneAndUpdate.mock.calls.length).toBe(1);
    // The spent hash is not attached to the second quote, so it stays open for the
    // holder's own transfer rather than being consumed by someone else's.
    const row = MallcoinSwap._rows.get(second.swapId);
    expect(row.status).toBe('quoted');
    expect(row.txHash).toBeNull();
  });

  test('a hash the chain has not recorded leaves the quote open and settleable', async () => {
    // The race this fixes: settle fired right after the broadcast, before the node
    // could answer for the hash. Consuming the quote on that timing answer used to
    // strand the Mallcoin at the pool with no way to finish the swap.
    pollTxConfirmation.mockRejectedValueOnce(new Error('transaction not found'));
    const quote = await quoted();

    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_B }))
      .rejects.toMatchObject({ status: 409, code: 'transfer_not_found' });

    const before = MallcoinSwap._rows.get(quote.swapId);
    expect(before.status).toBe('quoted');
    expect(before.txHash).toBeNull();
    expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();

    const res = await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });
    expect(res).toMatchObject({ ok: true, mlcns: 10, points: 2 });
    expect(MallcoinSwap._rows.get(quote.swapId).status).toBe('credited');
  });

  test('finishes a quote interrupted between the claim and the credit', async () => {
    const quote = await quoted();
    // An earlier attempt attached the hash and then died before crediting. Without
    // this path the row would refuse the very transfer that paid for it.
    Object.assign(MallcoinSwap._rows.get(quote.swapId), { status: 'crediting', txHash: HASH_A });
    MallcoinSwap._claimed.set(HASH_A, quote.swapId);

    const res = await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: '0x' + HASH_A });

    expect(res).toMatchObject({ ok: true, points: 2 });
    expect(MallcoinSwap._rows.get(quote.swapId).status).toBe('credited');
  });

  test('will not let a second, different transfer pay the same quote', async () => {
    const quote = await quoted();
    Object.assign(MallcoinSwap._rows.get(quote.swapId), { status: 'crediting', txHash: HASH_A });
    MallcoinSwap._claimed.set(HASH_A, quote.swapId);

    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_B }))
      .rejects.toMatchObject({ status: 409, code: 'quote_not_open' });

    expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
    expect(MallcoinSwap._rows.get(quote.swapId).txHash).toBe(HASH_A);
  });

  test('a retry that loses the race to its own first attempt reports the credit', async () => {
    const quote = await quoted();
    // The client gave up on the first settle and asked again; while this call was
    // polling the chain, the earlier one finished and credited the quote.
    pollTxConfirmation.mockImplementation(async () => {
      await MallcoinSwap.updateOne(
        { _id: quote.swapId },
        { $set: { status: 'credited', txHash: HASH_A } }
      );
      return confirmedTx([transferEvent({ amountBase: 10000000 })]);
    });

    const res = await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });

    expect(res).toMatchObject({ ok: true, alreadySettled: true, points: 2 });
    expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test.each([
    ['sender_mismatch', () => [transferEvent({ from: 'mall1someoneelse', amountBase: 10000000 })]],
    ['recipient_mismatch', () => [transferEvent({ to: 'mall1somewhereelse', amountBase: 10000000 })]],
    ['amount_mismatch', () => [transferEvent({ amountBase: 9000000 })]],
    ['not_a_mlcns_transfer', () => [{ type: 'message', attributes: [{ key: 'action', value: 'send' }] }]],
  ])('rejects a transfer that is not the quoted one (%s)', async (code, events) => {
    pollTxConfirmation.mockResolvedValue(confirmedTx(events()));
    const quote = await quoted();

    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_B }))
      .rejects.toMatchObject({ code });

    expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
    // The refusal is on the record, so the holder is told rather than left retrying.
    expect(MallcoinSwap._rows.get(quote.swapId).status).toBe('rejected');
  });

  test('reports an on-chain failure as retryable rather than rejecting the quote', async () => {
    pollTxConfirmation.mockResolvedValue(confirmedTx([transferEvent({ amountBase: 10000000 })], 5));
    const quote = await quoted();

    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_B }))
      .rejects.toMatchObject({ code: 'transfer_failed' });

    // Still 'quoted' with no hash attached: the transfer may be retried and land in
    // a later block, and the row must stay open so the holder is not locked out of
    // their own credit.
    expect(MallcoinSwap._rows.get(quote.swapId).status).toBe('quoted');
    expect(MallcoinSwap._rows.get(quote.swapId).txHash).toBeNull();
  });

  test('keeps the hash attached and recovers when the credit fails', async () => {
    MallPointAccount.findOneAndUpdate.mockRejectedValueOnce(new Error('mongo write concern'));
    const quote = await quoted();

    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A }))
      .rejects.toMatchObject({ code: 'credit_failed', status: 500, recoverable: true });

    const row = MallcoinSwap._rows.get(quote.swapId);
    expect(row.status).toBe('credit_failed');
    expect(row.txHash).toBe(HASH_A);
    expect(row.creditError).toBe('mongo write concern');
    expect(recordLiquidityActivity).not.toHaveBeenCalled();

    // Retry with the same hash settles the debt and notifies once.
    const res = await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });
    expect(res.retryOfFailedCredit).toBe(true);
    expect(MallcoinSwap._rows.get(quote.swapId).status).toBe('credited');
    expect(emitMlptsSwapInCompleted).toHaveBeenCalledTimes(1);
  });

  test('lists anything settled on-chain but unpaid, with what is owed', async () => {
    MallPointAccount.findOneAndUpdate.mockRejectedValueOnce(new Error('boom'));
    const quote = await quoted(10);
    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A })).rejects.toMatchObject({ code: 'credit_failed' });

    const backlog = await swapService.listUncreditedSwaps();
    expect(backlog).toMatchObject({ count: 1, owedPoints: 2, heldMlcns: 10 });
  });

  test('expires an aged quote instead of honouring an old rate', async () => {
    const quote = await quoted();
    MallcoinSwap._rows.get(quote.swapId).expiresAt =
      new Date(Date.now() - swapService.EXPIRED_SETTLE_GRACE_MS - 1000);

    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A }))
      .rejects.toMatchObject({ code: 'quote_expired' });
    // Past the grace window the chain is not consulted at all: no transfer can buy
    // points at a rate the oracle stopped publishing.
    expect(pollTxConfirmation).not.toHaveBeenCalled();
  });

  test('settles a late quote whose transfer really landed, and says so on the ledger', async () => {
    const quote = await quoted();
    // The holder sent the quoted amount and came back after the TTL. Their Mallcoin
    // is sitting at the pool, so the swap is honoured rather than confiscated.
    MallcoinSwap._rows.get(quote.swapId).expiresAt = new Date(Date.now() - 60 * 60 * 1000);

    const res = await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });

    expect(res).toMatchObject({ ok: true, points: 2, settledAfterExpiry: true });
    expect(recordLiquidityActivity).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { mlptsCredited: 2, settledAfterExpiry: true } })
    );
    expect(MallcoinSwap._rows.get(quote.swapId).status).toBe('credited');
  });

  test('will not invent a settlement for an expired quote paid for by a different transfer', async () => {
    const quote = await quoted();
    MallcoinSwap._rows.get(quote.swapId).expiresAt = new Date(Date.now() - 60 * 60 * 1000);
    pollTxConfirmation.mockResolvedValueOnce(confirmedTx([transferEvent({ amountBase: 9000000 })]));

    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_B }))
      .rejects.toMatchObject({ status: 400, code: 'quote_expired' });

    expect(MallcoinSwap._rows.get(quote.swapId).status).toBe('expired');
    expect(MallPointAccount.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('leaves an expired quote retryable while its transfer may still be coming', async () => {
    const quote = await quoted();
    MallcoinSwap._rows.get(quote.swapId).expiresAt = new Date(Date.now() - 60 * 60 * 1000);
    pollTxConfirmation.mockRejectedValueOnce(new Error('transaction not found'));

    await expect(swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_B }))
      .rejects.toMatchObject({ status: 409, code: 'transfer_not_found' });

    // Not marked expired: the transfer may yet show, and the grace window is what
    // settles it. Closing the row here would strand the Mallcoin in flight.
    expect(MallcoinSwap._rows.get(quote.swapId).status).toBe('quoted');
    const res = await swapService.settleSwapToPoints({ swapId: quote.swapId, txHash: HASH_A });
    expect(res).toMatchObject({ ok: true, settledAfterExpiry: true });
  });

  test('refuses a quote belonging to another wallet', async () => {
    const quote = await quoted();
    await expect(swapService.settleSwapToPoints({
      swapId: quote.swapId, txHash: HASH_A, address: 'mall1other',
    })).rejects.toMatchObject({ status: 403, code: 'swap_address_mismatch' });
  });
});

describe('the swap routes', () => {
  let app;
  const signatureBody = { address, timestamp: new Date().toISOString(), pubKey: 'pk', signature: 'sig' };

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mallpoints', require('../routes/mallpoints'));
  });

  test('POST /swap/quote requires a wallet signature bound to the amount', async () => {
    const missing = await request(app).post('/api/mallpoints/swap/quote').send({ address, mlcns: 10 });
    expect(missing.status).toBe(401);
    expect(verifySwapSignature).not.toHaveBeenCalled();

    const res = await request(app).post('/api/mallpoints/swap/quote').send({ ...signatureBody, mlcns: 10 });
    expect(res.status).toBe(200);
    expect(verifySwapSignature).toHaveBeenCalledWith(
      expect.objectContaining({ address, timestamp: signatureBody.timestamp, mlcns: 10 })
    );
    expect(res.body).toMatchObject({ ok: true, points: 2, poolAddress: pool });
  });

  test('POST /swap/quote surfaces the service refusal with its code', async () => {
    const res = await request(app).post('/api/mallpoints/swap/quote').send({ ...signatureBody, mlcns: 0.5 });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('amount_out_of_range');
  });

  test('an invalid signature never reaches the quote engine', async () => {
    verifySwapSignature.mockReturnValue(false);
    const res = await request(app).post('/api/mallpoints/swap/quote').send({ ...signatureBody, mlcns: 10 });
    expect(res.status).toBe(401);
    expect(MallcoinSwap.create).not.toHaveBeenCalled();
  });

  test('a quote for an unverified wallet is refused before the nonce is spent', async () => {
    // A swap spends the sender's MLCNS, so it is a transaction and needs the
    // verified identity — and the check runs ahead of claimSwapNonce, because a
    // nonce consumed on a request that was always going to be refused burns the
    // one signature the client holds and forces a re-sign.
    User.findOne.mockImplementation(() => ({
      session: jest.fn(async () => ({ _id: 'user-1' })),
      select: jest.fn(() => ({ lean: jest.fn(async () => ({ _id: 'user-1', kycLevel: 1 })) })),
    }));

    const res = await request(app).post('/api/mallpoints/swap/quote').send({ ...signatureBody, mlcns: 10 });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('kyc_verification_required');
    expect(res.body.details.verdict).toBe('not_submitted');
    expect(MallcoinSwap.create).not.toHaveBeenCalled();
  });

  test('POST /swap/settle verifies against the quoted amount, not whatever is sent', async () => {
    const quote = await quoted();
    const res = await request(app).post('/api/mallpoints/swap/settle').send({
      ...signatureBody, swapId: quote.swapId, txHash: HASH_A, mlcns: 999999,
    });

    expect(res.status).toBe(200);
    // 999999 is not what was quoted; the row's own amount is what must be signed.
    expect(verifySwapSignature.mock.calls[0][0].mlcns).toBe(10);
    expect(res.body).toMatchObject({ ok: true, points: 2 });
  });

  test('POST /swap/settle on an unknown quote is a 404, not a crash', async () => {
    const res = await request(app).post('/api/mallpoints/swap/settle').send({
      ...signatureBody, swapId: 'swap-nope', txHash: HASH_A,
    });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('swap_not_found');
  });

  test('GET /swap/status reports the same rate the convert flow publishes', async () => {
    const res = await request(app).get('/api/mallpoints/swap/status').query({ address });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, available: true, pool_address: pool, spread_bps: 1000 });
    // 3.2 chain rate, 3.52 effective after the 10% entry spread.
    expect(res.body.mlcns_per_point_chain_rate).toBeCloseTo(3.2, 6);
    expect(res.body.mlcns_per_point_effective).toBeCloseTo(3.52, 6);
    expect(res.body.rate.proposed_rate).toBe(ORACLE.proposedRate);
    expect(getDynamicConversionRate).toHaveBeenCalled();
    expect(res.body.wallet.available_mlcns).toBe(500);
  });

  test('GET /swap/status says why a swap is unavailable instead of claiming it is', async () => {
    getFaucetStatus.mockResolvedValue(null);
    const res = await request(app).get('/api/mallpoints/swap/status');
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
    expect(res.body.code).toBe('swap_unconfigured');
  });

  test('GET /swap/records/:address reads only that wallet and rejects a bad one', async () => {
    await quoted(10);
    const res = await request(app).get(`/api/mallpoints/swap/records/${address}`);
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.totals).toEqual({ mlcns: 10, points: 2 });

    const bad = await request(app).get('/api/mallpoints/swap/records/not-an-address');
    expect(bad.status).toBe(400);
  });
});
