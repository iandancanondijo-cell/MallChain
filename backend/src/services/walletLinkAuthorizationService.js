const crypto = require('crypto');
const User = require('../models/user');
const WalletLinkAuthorization = require('../models/walletLinkAuthorization');
const { blindIndex } = require('../utils/fieldEncryption');
const { kycVerdict } = require('../middleware/requireKyc');
const brevoService = require('../services/brevoService');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function signerKeyHash(proof) {
  return digest(proof.pubKey);
}

function codeMatches(candidate, storedHash) {
  if (!storedHash || typeof candidate !== 'string') return false;
  const actual = Buffer.from(digest(candidate.toUpperCase()), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function linkError(status, code, message, details = {}) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.expose = true;
  error.details = details;
  return error;
}

async function verifiedOwner(walletAddress) {
  const owner = await User.findOne({ walletAddress_blind: blindIndex(walletAddress) })
    .select('_id email name firstName lastName kycLevel')
    .lean();
  if (!owner) return null;
  const verdict = await kycVerdict(owner);
  const plain = User.decryptUserPii(owner);
  const nameParts = String(plain.name || '').trim().split(/\s+/).filter(Boolean);
  return {
    id: String(owner._id),
    email: plain.email || '',
    name: plain.name || '',
    firstName: plain.firstName || nameParts[0] || '',
    lastName: plain.lastName || nameParts.slice(1).join(' ') || '',
    verified: verdict.verified,
    kycStatus: verdict.kycStatus,
    verdict: verdict.verdict,
  };
}

async function requireVerifiedAccount(account, label) {
  const verdict = await kycVerdict(account);
  if (!verdict.verified) {
    throw linkError(403, 'wallet_link_verification_required',
      `Verify the ${label} account before connecting this wallet to another account.`,
      { account: label, kycStatus: verdict.kycStatus, verdict: verdict.verdict, requiresVerification: true });
  }
}

async function requestWalletLinkAuthorization({ requester, proof }) {
  await requireVerifiedAccount(requester, 'target');
  const owner = await verifiedOwner(proof.address);
  if (!owner) return { authorizationRequired: false, owner: null };
  if (owner.id === String(requester._id || requester.id)) {
    return { authorizationRequired: false, owner };
  }
  if (!owner.verified) {
    throw linkError(403, 'wallet_owner_verification_required',
      'Both the current wallet owner and this account must be verified before this wallet can be connected to another account.',
      { owner, requiresVerification: true });
  }
  if (!owner.email) {
    throw linkError(503, 'wallet_owner_email_unavailable', 'The wallet owner has no registered email address. Contact support before moving this wallet.');
  }

  await WalletLinkAuthorization.updateMany(
    { targetUserId: requester._id || requester.id, walletAddress: proof.address, status: 'pending' },
    { $set: { status: 'rejected' } }
  );
  const code = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  const challenge = await WalletLinkAuthorization.create({
    targetUserId: requester._id || requester.id,
    ownerUserId: owner.id,
    walletAddress: proof.address,
    signerKeyHash: signerKeyHash(proof),
    codeHash: digest(code),
    codeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
    status: 'pending',
  });
  const delivery = await brevoService.sendEmail(
    owner.email,
    'Approve connecting your Mallchain wallet to another account',
    `<p>Someone signing in as ${escapeHtml(requester.email || 'another Mallchain account')} asked to connect your wallet <strong>${escapeHtml(proof.address)}</strong>.</p><p>Enter this code on that device only if you approve the connection:</p><p style="font-size:28px;letter-spacing:5px"><strong>${code}</strong></p><p>This code expires in 15 minutes and can be used once. If you did not approve this request, ignore this email; the wallet has not been moved.</p>`
  );
  if (!delivery.success) {
    await WalletLinkAuthorization.findByIdAndUpdate(challenge._id, { $set: { status: 'rejected' } });
    throw linkError(503, 'wallet_owner_email_failed', 'The owner approval email could not be delivered. No wallet was connected. Try again shortly.');
  }
  return { authorizationRequired: true, challengeId: String(challenge._id), owner, expiresAt: challenge.codeExpiresAt };
}

async function verifyWalletLinkAuthorization({ requester, challengeId, code }) {
  const challenge = await WalletLinkAuthorization.findOne({
    _id: challengeId,
    targetUserId: requester._id || requester.id,
    status: 'pending',
    codeExpiresAt: { $gt: new Date() },
  }).select('+codeHash');
  if (!challenge || String(challenge.targetUserId) !== String(requester._id || requester.id)) {
    throw linkError(400, 'wallet_link_code_invalid', 'This owner approval code is invalid or has expired. Request a new code.');
  }
  if (challenge.attempts >= MAX_ATTEMPTS) {
    await WalletLinkAuthorization.findByIdAndUpdate(challenge._id, { $set: { status: 'rejected' } });
    throw linkError(429, 'wallet_link_code_attempts_exceeded', 'Too many incorrect codes. Request a new owner approval email.');
  }
  if (!codeMatches(code, challenge.codeHash)) {
    const updated = await WalletLinkAuthorization.findOneAndUpdate(
      { _id: challenge._id, status: 'pending', attempts: { $lt: MAX_ATTEMPTS } },
      { $inc: { attempts: 1 } },
      { new: true }
    );
    if (!updated || updated.attempts >= MAX_ATTEMPTS) {
      await WalletLinkAuthorization.findByIdAndUpdate(challenge._id, { $set: { status: 'rejected' } });
      throw linkError(429, 'wallet_link_code_attempts_exceeded', 'Too many incorrect codes. Request a new owner approval email.');
    }
    throw linkError(400, 'wallet_link_code_invalid', 'That owner approval code is incorrect. Check the latest email and try again.');
  }
  const approvalToken = crypto.randomBytes(32).toString('base64url');
  const updated = await WalletLinkAuthorization.findOneAndUpdate(
    { _id: challenge._id, status: 'pending', attempts: { $lt: MAX_ATTEMPTS }, codeExpiresAt: { $gt: new Date() } },
    { $set: { status: 'approved', approvalTokenHash: digest(approvalToken) } },
    { new: true }
  );
  if (!updated) throw linkError(400, 'wallet_link_code_invalid', 'This owner approval request is no longer available. Request a new code.');
  return { approvalToken, walletAddress: updated.walletAddress };
}

async function consumeWalletLinkAuthorization({ requester, proof, challengeId, approvalToken }) {
  const challenge = await WalletLinkAuthorization.findOne({
    _id: challengeId,
    targetUserId: requester._id || requester.id,
    walletAddress: proof.address,
    status: 'approved',
    usedAt: null,
  }).select('+approvalTokenHash');
  if (!challenge || String(challenge.targetUserId) !== String(requester._id || requester.id) || !approvalToken || digest(approvalToken) !== challenge.approvalTokenHash || challenge.signerKeyHash !== signerKeyHash(proof)) {
    throw linkError(403, 'wallet_link_authorization_invalid', 'Owner approval is missing or does not match this wallet connection. Start the connection again.');
  }
  await requireVerifiedAccount(requester, 'target');
  const owner = await verifiedOwner(proof.address);
  if (!owner || owner.id !== String(challenge.ownerUserId)) {
    throw linkError(403, 'wallet_owner_changed', 'The wallet owner has changed. Start the connection again.');
  }
  await requireVerifiedAccount(owner, 'owner');
  const consumed = await WalletLinkAuthorization.findOneAndUpdate(
    { _id: challenge._id, status: 'approved', usedAt: null },
    { $set: { status: 'used', usedAt: new Date() } }
  );
  if (!consumed) throw linkError(403, 'wallet_link_authorization_used', 'This owner approval has already been used. Start the connection again.');
}

module.exports = {
  CODE_LENGTH,
  requestWalletLinkAuthorization,
  verifyWalletLinkAuthorization,
  consumeWalletLinkAuthorization,
};
