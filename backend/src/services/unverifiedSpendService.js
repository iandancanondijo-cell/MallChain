const crypto = require('crypto');
const SpendAllowance = require('../models/spendAllowance');
const User = require('../models/user');
const { blindIndex } = require('../utils/fieldEncryption');
const { kycVerdict } = require('../middleware/requireKyc');
const { TxBody, TxRaw } = require('cosmjs-types/cosmos/tx/v1beta1/tx');

const MAX_AMOUNT_KES = 99;
const MAX_SPENDS_PER_MONTH = 3;
const MLCNS_BASE_UNITS = 1000000n;
const MSG_TRANSFER_MALLCOIN = '/marketplace.mlcoin.v1.MsgTransferMallcoin';

function decodeVarint(bytes, start) {
  let value = 0n;
  let shift = 0n;
  for (let index = start; index < bytes.length; index += 1) {
    const byte = bytes[index];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: index + 1 };
    shift += 7n;
    if (shift > 63n) throw new Error('varint overflow');
  }
  throw new Error('truncated varint');
}

function decodeTransferMessage(bytes) {
  const fields = {};
  for (let offset = 0; offset < bytes.length;) {
    const tag = decodeVarint(bytes, offset);
    offset = tag.next;
    const number = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 0) {
      const value = decodeVarint(bytes, offset);
      if (![1, 2, 3].includes(number)) throw new Error('unknown field');
      fields[number] = value.value;
      offset = value.next;
      continue;
    }
    if (wireType === 2 && [1, 3].includes(number)) {
      const length = decodeVarint(bytes, offset);
      offset = length.next;
      const end = offset + Number(length.value);
      if (end > bytes.length) throw new Error('truncated field');
      fields[number] = Buffer.from(bytes.subarray(offset, end)).toString('utf8');
      offset = end;
      continue;
    }
    throw new Error('invalid wire type');
  }
  if (!fields[1] || fields[2] === undefined || !fields[3]) throw new Error('missing transfer field');
  return { creator: fields[1], amount: fields[2], to: fields[3] };
}

function signedTransfer(txBytes) {
  const encoded = Array.isArray(txBytes) ? Buffer.from(txBytes) : Buffer.from(txBytes, 'base64');
  const tx = TxRaw.decode(encoded);
  const body = TxBody.decode(tx.bodyBytes);
  if (body.messages.length !== 1 || body.messages[0].typeUrl !== MSG_TRANSFER_MALLCOIN) {
    throw new Error('expected one MLCNS transfer');
  }
  return decodeTransferMessage(body.messages[0].value);
}

function authoritativeSpend({ txBytes, expectedAmountMlcns, expectedFrom, expectedTo, sellPriceKes }) {
  let transfer;
  try {
    transfer = signedTransfer(txBytes);
  } catch (error) {
    throw allowanceError('invalid_signed_transaction', 'The signed wallet transaction could not be verified for spending limits.', 400);
  }
  if (transfer.creator !== expectedFrom) {
    throw allowanceError('spend_sender_mismatch', 'The signed transaction sender does not match the spending wallet.', 400);
  }
  if (transfer.to !== expectedTo) {
    throw allowanceError('spend_recipient_mismatch', 'The signed transaction recipient does not match this payment.', 400);
  }
  if (transfer.amount <= 0n || transfer.amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw allowanceError('invalid_spend_amount', 'The signed transaction amount is invalid.', 400);
  }
  if (expectedAmountMlcns !== undefined) {
    const expected = BigInt(Math.round(Number(expectedAmountMlcns) * Number(MLCNS_BASE_UNITS)));
    if (transfer.amount !== expected) {
      throw allowanceError('spend_amount_mismatch', 'The signed transaction amount does not match the requested amount.', 400);
    }
  }
  const value = (Number(transfer.amount) / Number(MLCNS_BASE_UNITS)) * Number(sellPriceKes);
  if (!Number.isFinite(value) || value <= 0) {
    throw allowanceError('invalid_spend_amount', 'The signed transaction value could not be verified.', 400);
  }
  return value;
}

function nairobiMonth(at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(at);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return `${year}-${month}`;
}

function allowanceError(code, message, statusCode, details = {}) {
  const error = new Error(message);
  error.code = code;
  error.status = statusCode;
  error.expose = true;
  error.details = details;
  return error;
}

async function allowanceAccount(walletAddress, requester) {
  const owner = await User.findOne({ walletAddress_blind: blindIndex(walletAddress) })
    .select('_id kycLevel')
    .lean();
  if (owner) return owner;
  return requester;
}

async function getUnverifiedSpendAllowance(walletAddress, requester) {
  const account = await allowanceAccount(walletAddress, requester);
  const verdict = await kycVerdict(account);
  if (verdict.verified) {
    return { verified: true, limitKes: null, used: 0, remaining: 3, month: nairobiMonth() };
  }
  const month = nairobiMonth();
  const record = await SpendAllowance.findOne({ userId: account._id, month }).lean();
  const reservations = record?.reservations || [];
  const used = reservations.filter((entry) => entry.status !== 'released').length;
  return {
    verified: false,
    limitKes: MAX_AMOUNT_KES,
    used,
    remaining: Math.max(0, MAX_SPENDS_PER_MONTH - used),
    month,
  };
}

async function reserveUnverifiedSpend({
  walletAddress,
  requester,
  amountKes,
  txBytes,
  sellPriceKes,
  expectedAmountMlcns,
  expectedFrom,
  expectedTo,
}) {
  if (!Number.isFinite(Number(amountKes)) || Number(amountKes) <= 0) {
    throw allowanceError('invalid_spend_amount', 'A positive spending amount is required.', 400);
  }
  const account = await allowanceAccount(walletAddress, requester);
  const verdict = await kycVerdict(account);
  if (verdict.verified) return { reservationId: null, verified: true, amountKes: Number(amountKes) };

  const value = txBytes
    ? Math.round(authoritativeSpend({
      txBytes,
      expectedAmountMlcns,
      expectedFrom,
      expectedTo,
      sellPriceKes,
    }) * 1e6) / 1e6
    : Math.round(Number(amountKes) * 1e6) / 1e6;
  if (value > MAX_AMOUNT_KES) {
    throw allowanceError(
      'unverified_spend_limit_exceeded',
      `Unverified wallets can spend up to KSh ${MAX_AMOUNT_KES} per transaction. Verify your identity for higher amounts.`,
      403,
      { limitKes: MAX_AMOUNT_KES, requestedKes: value, requiresVerification: true }
    );
  }

  const month = nairobiMonth();
  const reservationId = crypto.randomBytes(16).toString('hex');
  const reservation = {
    reservationId,
    amountKes: value,
    status: 'reserved',
    createdAt: new Date(),
  };
  let record;
  try {
    record = await SpendAllowance.findOneAndUpdate(
      {
        userId: account._id,
        month,
        $expr: {
          $lt: [
            { $size: { $filter: { input: '$reservations', as: 'entry', cond: { $ne: ['$$entry.status', 'released'] } } } },
            MAX_SPENDS_PER_MONTH,
          ],
        },
      },
      { $setOnInsert: { userId: account._id, month }, $push: { reservations: reservation } },
      { new: true, upsert: true }
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
    record = await SpendAllowance.findOneAndUpdate(
      {
        userId: account._id,
        month,
        $expr: {
          $lt: [
            { $size: { $filter: { input: '$reservations', as: 'entry', cond: { $ne: ['$$entry.status', 'released'] } } } },
            MAX_SPENDS_PER_MONTH,
          ],
        },
      },
      { $push: { reservations: reservation } },
      { new: true }
    );
  }

  if (!record) {
    const existing = await SpendAllowance.findOne({ userId: account._id, month }).lean();
    const used = (existing?.reservations || []).filter((entry) => entry.status !== 'released').length;
    throw allowanceError(
      'unverified_monthly_spend_limit_reached',
      `Unverified wallets can make ${MAX_SPENDS_PER_MONTH} successful spends per month. Verify your identity to continue.`,
      403,
      { used, limit: MAX_SPENDS_PER_MONTH, remaining: 0, month, requiresVerification: true }
    );
  }
  return { reservationId, verified: false, amountKes: value, month };
}

async function settleSpendReservation(reservationId) {
  if (!reservationId) return;
  await SpendAllowance.updateOne(
    { 'reservations.reservationId': reservationId },
    { $set: { 'reservations.$.status': 'settled', 'reservations.$.settledAt': new Date(), updatedAt: new Date() } }
  );
}

async function releaseSpendReservation(reservationId) {
  if (!reservationId) return;
  await SpendAllowance.updateOne(
    { reservations: { $elemMatch: { reservationId, status: 'reserved' } } },
    { $set: { 'reservations.$.status': 'released', updatedAt: new Date() } }
  );
}

async function requireVerifiedWalletForCashout(walletAddress) {
  const owner = await User.findOne({ walletAddress_blind: blindIndex(walletAddress) })
    .select('_id kycLevel')
    .lean();
  const verdict = await kycVerdict(owner);
  if (!verdict.verified) {
    throw allowanceError(
      'kyc_verification_required',
      'Verify your identity before withdrawing Mallchain funds to M-Pesa.',
      403,
      { kycStatus: verdict.kycStatus, verdict: verdict.verdict, requiresVerification: true }
    );
  }
  return owner;
}

module.exports = {
  MAX_AMOUNT_KES,
  MAX_SPENDS_PER_MONTH,
  nairobiMonth,
  getUnverifiedSpendAllowance,
  reserveUnverifiedSpend,
  settleSpendReservation,
  releaseSpendReservation,
  requireVerifiedWalletForCashout,
};
