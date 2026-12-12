jest.mock('@cosmjs/proto-signing', () => ({ Registry: jest.fn() }));
jest.mock('@cosmjs/stargate', () => ({ defaultRegistryTypes: [] }));
jest.mock('../models/spendAllowance', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../models/user', () => ({ findOne: jest.fn() }));
jest.mock('../utils/fieldEncryption', () => ({ blindIndex: jest.fn((value) => `blind:${value}`) }));
jest.mock('../middleware/requireKyc', () => ({ kycVerdict: jest.fn() }));

const SpendAllowance = require('../models/spendAllowance');
const User = require('../models/user');
const { kycVerdict } = require('../middleware/requireKyc');
const { blindIndex } = require('../utils/fieldEncryption');
const { TxBody, TxRaw } = require('cosmjs-types/cosmos/tx/v1beta1/tx');
const { encodeMsgTransferMallcoin, MSG_TRANSFER_MALLCOIN } = require('../services/mlcoinProto');
const {
  nairobiMonth,
  reserveUnverifiedSpend,
  settleSpendReservation,
  releaseSpendReservation,
  requireVerifiedWalletForCashout,
} = require('../services/unverifiedSpendService');

const requester = { _id: 'requester' };
const walletAddress = 'mall1wallet';

function ownerQuery(result) {
  return { select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(result) }) };
}

function signedTransfer({ amountMlcns = 100, from = walletAddress, to = 'mall1recipient' } = {}) {
  const message = encodeMsgTransferMallcoin({ creator: from, amount: String(amountMlcns * 1e6), to });
  return Buffer.from(TxRaw.encode({
    bodyBytes: TxBody.encode({ messages: [{ typeUrl: MSG_TRANSFER_MALLCOIN, value: message, extensionOptions: [] }], memo: '', timeoutHeight: 0, extensionOptions: [], nonCriticalExtensionOptions: [] }).finish(),
    authInfoBytes: new Uint8Array(),
    signatures: [],
  }).finish()).toString('base64');
}

beforeEach(() => {
  jest.resetAllMocks();
  blindIndex.mockImplementation((value) => `blind:${value}`);
  User.findOne.mockReturnValue(ownerQuery({ _id: 'owner', kycLevel: 1 }));
  kycVerdict.mockResolvedValue({ verified: false, kycStatus: 'unverified', verdict: 'not_submitted' });
  SpendAllowance.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
  SpendAllowance.findOneAndUpdate.mockResolvedValue({ reservations: [] });
});

test('uses the Africa/Nairobi calendar month, including the UTC year boundary', () => {
  expect(nairobiMonth(new Date('2026-01-01T00:30:00Z'))).toBe('2026-01');
  expect(nairobiMonth(new Date('2026-01-31T21:00:00Z'))).toBe('2026-02');
});

test('verified wallet owners do not consume the unverified allowance', async () => {
  kycVerdict.mockResolvedValue({ verified: true });
  await expect(reserveUnverifiedSpend({ walletAddress, requester, amountKes: 500 })).resolves.toMatchObject({ reservationId: null, verified: true });
  expect(SpendAllowance.findOneAndUpdate).not.toHaveBeenCalled();
});

test('checks the linked wallet owner instead of a different requester', async () => {
  await reserveUnverifiedSpend({ walletAddress, requester, amountKes: 50 });
  expect(User.findOne).toHaveBeenCalledWith({ walletAddress_blind: 'blind:mall1wallet' });
  expect(kycVerdict).toHaveBeenCalledWith({ _id: 'owner', kycLevel: 1 });
  expect(SpendAllowance.findOneAndUpdate.mock.calls[0][0].userId).toBe('owner');
});

test('rejects an unverified spend over KSh 99 before reserving a slot', async () => {
  await expect(reserveUnverifiedSpend({ walletAddress, requester, amountKes: 99.01 })).rejects.toMatchObject({
    code: 'unverified_spend_limit_exceeded', status: 403,
  });
  expect(SpendAllowance.findOneAndUpdate).not.toHaveBeenCalled();
});

test('allows exactly KSh 99 and atomically checks at most three active reservations', async () => {
  await expect(reserveUnverifiedSpend({ walletAddress, requester, amountKes: 99 })).resolves.toMatchObject({ amountKes: 99 });
  const [query, update, options] = SpendAllowance.findOneAndUpdate.mock.calls[0];
  expect(query.$expr.$lt[1]).toBe(3);
  expect(update.$push.reservations.status).toBe('reserved');
  expect(options.upsert).toBe(true);
});

test('a full month is refused without creating another reservation', async () => {
  SpendAllowance.findOneAndUpdate.mockResolvedValue(null);
  SpendAllowance.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue({ reservations: [{ status: 'settled' }, { status: 'settled' }, { status: 'settled' }] }) });
  await expect(reserveUnverifiedSpend({ walletAddress, requester, amountKes: 20 })).rejects.toMatchObject({
    code: 'unverified_monthly_spend_limit_reached', status: 403, details: { used: 3, remaining: 0 },
  });
});

test('settles and releases reservations idempotently', async () => {
  await settleSpendReservation('reservation-a');
  await releaseSpendReservation('reservation-a');
  expect(SpendAllowance.updateOne.mock.calls[0][0]).toEqual({ 'reservations.reservationId': 'reservation-a' });
  expect(SpendAllowance.updateOne.mock.calls[1][0]).toEqual({ reservations: { $elemMatch: { reservationId: 'reservation-a', status: 'reserved' } } });
  await settleSpendReservation(null);
  await releaseSpendReservation(null);
  expect(SpendAllowance.updateOne).toHaveBeenCalledTimes(2);
});

test('uses the signed transfer value instead of a smaller claimed payment amount', async () => {
  await expect(reserveUnverifiedSpend({
    walletAddress,
    requester,
    amountKes: 1,
    sellPriceKes: 0.58,
    txBytes: signedTransfer({ amountMlcns: 200 }),
    expectedFrom: walletAddress,
    expectedTo: 'mall1recipient',
  })).rejects.toMatchObject({ code: 'unverified_spend_limit_exceeded', status: 403 });
  expect(SpendAllowance.findOneAndUpdate).not.toHaveBeenCalled();
});

test('rejects a signed amount that differs from the requested MLCNS amount', async () => {
  await expect(reserveUnverifiedSpend({
    walletAddress,
    requester,
    amountKes: 58,
    sellPriceKes: 0.58,
    txBytes: signedTransfer({ amountMlcns: 200 }),
    expectedAmountMlcns: 100,
    expectedFrom: walletAddress,
    expectedTo: 'mall1recipient',
  })).rejects.toMatchObject({ code: 'spend_amount_mismatch', status: 400 });
  expect(SpendAllowance.findOneAndUpdate).not.toHaveBeenCalled();
});

test('rejects a signed transfer to a different recipient', async () => {
  await expect(reserveUnverifiedSpend({
    walletAddress,
    requester,
    amountKes: 58,
    sellPriceKes: 0.58,
    txBytes: signedTransfer(),
    expectedFrom: walletAddress,
    expectedTo: 'mall1someoneelse',
  })).rejects.toMatchObject({ code: 'spend_recipient_mismatch', status: 400 });
});

test('rejects an unreadable signed transaction before reserving a slot', async () => {
  await expect(reserveUnverifiedSpend({
    walletAddress,
    requester,
    amountKes: 1,
    sellPriceKes: 0.58,
    txBytes: Buffer.from('not a transaction').toString('base64'),
    expectedFrom: walletAddress,
    expectedTo: 'mall1recipient',
  })).rejects.toMatchObject({ code: 'invalid_signed_transaction', status: 400 });
  expect(SpendAllowance.findOneAndUpdate).not.toHaveBeenCalled();
});

test('reserves the verified market value of an authentic signed transfer', async () => {
  await expect(reserveUnverifiedSpend({
    walletAddress,
    requester,
    amountKes: 1,
    sellPriceKes: 0.58,
    txBytes: signedTransfer({ amountMlcns: 100 }),
    expectedAmountMlcns: 100,
    expectedFrom: walletAddress,
    expectedTo: 'mall1recipient',
  })).resolves.toMatchObject({ amountKes: 58 });
  expect(SpendAllowance.findOneAndUpdate.mock.calls[0][1].$push.reservations.amountKes).toBe(58);
});

test('cash-out requires the linked wallet owner to be verified', async () => {
  await expect(requireVerifiedWalletForCashout(walletAddress)).rejects.toMatchObject({ code: 'kyc_verification_required', status: 403 });
  kycVerdict.mockResolvedValue({ verified: true });
  await expect(requireVerifiedWalletForCashout(walletAddress)).resolves.toEqual({ _id: 'owner', kycLevel: 1 });
});
