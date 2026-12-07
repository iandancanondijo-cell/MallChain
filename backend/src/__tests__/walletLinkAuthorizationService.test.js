jest.mock('../models/user', () => ({
  findOne: jest.fn(),
  decryptUserPii: jest.fn((user) => ({ ...user })),
}));
jest.mock('../models/walletLinkAuthorization', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateMany: jest.fn(),
}));
jest.mock('../utils/fieldEncryption', () => ({ blindIndex: jest.fn((value) => `blind:${value}`) }));
jest.mock('../middleware/requireKyc', () => ({ kycVerdict: jest.fn() }));
jest.mock('../services/brevoService', () => ({ sendEmail: jest.fn() }));

const crypto = require('crypto');
const User = require('../models/user');
const Challenge = require('../models/walletLinkAuthorization');
const { kycVerdict } = require('../middleware/requireKyc');
const { sendEmail } = require('../services/brevoService');
const {
  CODE_LENGTH,
  requestWalletLinkAuthorization,
  verifyWalletLinkAuthorization,
  consumeWalletLinkAuthorization,
} = require('../services/walletLinkAuthorizationService');

const proof = { address: 'mall1owner', timestamp: new Date().toISOString(), pubKey: 'pub', signature: 'sig' };
const requester = { _id: 'target', email: 'target@example.com', kycLevel: 2 };
const owner = { _id: 'owner', email: 'owner@example.com', name: 'Owner Person', firstName: 'Owner', lastName: 'Person', kycLevel: 2 };
const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');

function ownerQuery(value) {
  return { select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(value) }) };
}

beforeEach(() => {
  jest.resetAllMocks();
  User.decryptUserPii.mockImplementation((user) => ({ ...user }));
  kycVerdict.mockResolvedValue({ verified: true, kycStatus: 'approved', verdict: 'verified' });
  User.findOne.mockReturnValue(ownerQuery(owner));
  Challenge.create.mockImplementation(async (value) => ({ _id: 'challenge-1', ...value }));
  Challenge.updateMany.mockResolvedValue({});
  Challenge.findByIdAndUpdate.mockResolvedValue({});
  sendEmail.mockResolvedValue({ success: true });
});

test('creates an eight-character uppercase alphanumeric owner challenge and sends it to the owner', async () => {
  const result = await requestWalletLinkAuthorization({ requester, proof });
  expect(result.authorizationRequired).toBe(true);
  expect(result.owner).toMatchObject({ email: owner.email, firstName: 'Owner', lastName: 'Person' });
  const record = Challenge.create.mock.calls[0][0];
  expect(record.ownerUserId).toBe('owner');
  expect(record.signerKeyHash).toBe(digest(proof.pubKey));
  expect(record.codeHash).toMatch(/^[a-f0-9]{64}$/);
  const html = sendEmail.mock.calls[0][2];
  const code = html.match(/<strong>([A-Z2-9]{8})<\/strong>/)[1];
  expect(code).toHaveLength(CODE_LENGTH);
  expect(record.codeHash).toBe(digest(code));
});

test('refuses a cross-account connection when the current owner is unverified and exposes the owner identity', async () => {
  User.findOne.mockReturnValue(ownerQuery({ ...owner, kycLevel: 1 }));
  kycVerdict.mockResolvedValueOnce({ verified: true }).mockResolvedValueOnce({ verified: false, kycStatus: 'unverified', verdict: 'not_submitted' });
  await expect(requestWalletLinkAuthorization({ requester, proof })).rejects.toMatchObject({
    status: 403,
    code: 'wallet_owner_verification_required',
    details: { owner: { email: owner.email, firstName: 'Owner', lastName: 'Person', verified: false } },
  });
  expect(Challenge.create).not.toHaveBeenCalled();
});

test('refuses an unverified target before sending an owner code', async () => {
  kycVerdict.mockResolvedValue({ verified: false });
  await expect(requestWalletLinkAuthorization({ requester: { ...requester, kycLevel: 1 }, proof })).rejects.toMatchObject({ code: 'wallet_link_verification_required' });
  expect(User.findOne).not.toHaveBeenCalled();
});

test('lets an owner reconnect their own wallet without an email challenge', async () => {
  const result = await requestWalletLinkAuthorization({ requester: { ...requester, _id: 'owner' }, proof });
  expect(result).toEqual({ authorizationRequired: false, owner: expect.objectContaining({ id: 'owner' }) });
  expect(Challenge.create).not.toHaveBeenCalled();
});

test('fails closed and creates no usable approval when owner email delivery fails', async () => {
  sendEmail.mockResolvedValue({ success: false, error: 'provider down' });
  await expect(requestWalletLinkAuthorization({ requester, proof })).rejects.toMatchObject({ status: 503, code: 'wallet_owner_email_failed' });
  expect(Challenge.findByIdAndUpdate).toHaveBeenCalledWith('challenge-1', { $set: { status: 'rejected' } });
});

test('rejects an incorrect code and counts the failed attempt atomically', async () => {
  Challenge.findOne.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: 'challenge-1', targetUserId: 'target', codeHash: digest('ABCDEFGH'), attempts: 0 }) });
  Challenge.findOneAndUpdate.mockResolvedValue({ attempts: 1 });
  await expect(verifyWalletLinkAuthorization({ requester, challengeId: 'challenge-1', code: 'ZZZZZZZZ' })).rejects.toMatchObject({ code: 'wallet_link_code_invalid' });
  expect(Challenge.findOneAndUpdate).toHaveBeenCalledWith(
    { _id: 'challenge-1', status: 'pending', attempts: { $lt: 5 } },
    { $inc: { attempts: 1 } },
    { new: true }
  );
});

test('verifies a correct code once and returns a bound single-use approval', async () => {
  Challenge.findOne.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: 'challenge-1', targetUserId: 'target', codeHash: digest('ABCDEFGH'), attempts: 0 }) });
  Challenge.findOneAndUpdate.mockResolvedValue({ _id: 'challenge-1', walletAddress: proof.address });
  const result = await verifyWalletLinkAuthorization({ requester, challengeId: 'challenge-1', code: 'abcdefgh' });
  expect(result.approvalToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(Challenge.findOneAndUpdate.mock.calls[0][1].$set.approvalTokenHash).toBe(digest(result.approvalToken));
});

test('does not verify a challenge issued to a different account', async () => {
  Challenge.findOne.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: 'challenge-1', targetUserId: 'someone-else', codeHash: digest('ABCDEFGH'), attempts: 0 }) });
  await expect(verifyWalletLinkAuthorization({ requester, challengeId: 'challenge-1', code: 'ABCDEFGH' })).rejects.toMatchObject({ code: 'wallet_link_code_invalid' });
  expect(Challenge.findOneAndUpdate).not.toHaveBeenCalled();
});

test('rejects the challenge when the atomic failed-attempt budget is exhausted', async () => {
  Challenge.findOne.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: 'challenge-1', targetUserId: 'target', codeHash: digest('ABCDEFGH'), attempts: 4 }) });
  Challenge.findOneAndUpdate.mockResolvedValue({ attempts: 5 });
  await expect(verifyWalletLinkAuthorization({ requester, challengeId: 'challenge-1', code: 'ZZZZZZZZ' })).rejects.toMatchObject({ status: 429, code: 'wallet_link_code_attempts_exceeded' });
  expect(Challenge.findByIdAndUpdate).toHaveBeenCalledWith('challenge-1', { $set: { status: 'rejected' } });
});

test('consumption rejects another account, another signer, or a reused approval', async () => {
  Challenge.findOne.mockReturnValue({ select: jest.fn().mockResolvedValue({
    targetUserId: 'target', walletAddress: proof.address, ownerUserId: 'owner',
    signerKeyHash: digest(proof.pubKey),
    approvalTokenHash: digest('approval-token'),
  }) });
  await expect(consumeWalletLinkAuthorization({
    requester: { ...requester, _id: 'someone-else' }, proof, challengeId: 'challenge-1', approvalToken: 'approval-token',
  })).rejects.toMatchObject({ code: 'wallet_link_authorization_invalid' });
  await expect(consumeWalletLinkAuthorization({
    requester, proof: { ...proof, pubKey: 'different-pubkey' }, challengeId: 'challenge-1', approvalToken: 'approval-token',
  })).rejects.toMatchObject({ code: 'wallet_link_authorization_invalid' });
  Challenge.findOneAndUpdate.mockResolvedValue(null);
  await expect(consumeWalletLinkAuthorization({
    requester, proof, challengeId: 'challenge-1', approvalToken: 'approval-token',
  })).rejects.toMatchObject({ code: 'wallet_link_authorization_used' });
});

test('accepts the fresh signature proof generated for the final link', async () => {
  Challenge.findOne.mockReturnValue({ select: jest.fn().mockResolvedValue({
    _id: 'challenge-1', targetUserId: 'target', walletAddress: proof.address, ownerUserId: 'owner',
    signerKeyHash: digest(proof.pubKey),
    approvalTokenHash: digest('approval-token'),
  }) });
  Challenge.findOneAndUpdate.mockResolvedValue({ _id: 'challenge-1' });
  await expect(consumeWalletLinkAuthorization({
    requester,
    proof: { ...proof, timestamp: new Date(Date.now() + 1000).toISOString(), signature: 'fresh-signature' },
    challengeId: 'challenge-1',
    approvalToken: 'approval-token',
  })).resolves.toBeUndefined();
  expect(Challenge.findOneAndUpdate).toHaveBeenCalledWith(
    { _id: 'challenge-1', status: 'approved', usedAt: null },
    { $set: { status: 'used', usedAt: expect.any(Date) } }
  );
});
