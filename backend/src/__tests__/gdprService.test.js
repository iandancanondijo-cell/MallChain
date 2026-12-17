// Regression coverage for GDPR export/erasure (services/gdprService.js).
// Erasure specifically has to balance the erasure right against AML/KYC
// record-retention obligations — this locks in that direct PII is redacted
// everywhere (KYC identity fields, phone numbers on financial records, the
// account itself) while financial/compliance records are kept rather than
// deleted (see docs/compliance/gdpr.md).
function mockModel(overrides = {}) {
  return {
    find: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
    findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
    deleteMany: jest.fn().mockResolvedValue({ deletedCount: 0 }),
    updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
    create: jest.fn().mockResolvedValue({}),
    ...overrides,
  };
}

// eraseUserData re-reads the account as a hydrated document before writing
// it (the caller's req.user is a lean POJO with no save) — this is that
// document, per test.
let mockAccountDoc = null;
jest.mock('../models/user', () =>
  mockModel({
    findById: jest.fn(() => ({ select: jest.fn(() => Promise.resolve(mockAccountDoc)) })),
  })
);
jest.mock('../models/kyc', () => mockModel());
jest.mock('../models/UserSettings', () => mockModel());
jest.mock('../models/devhubApiKey', () => mockModel());
jest.mock('../models/Contract', () => mockModel());
jest.mock('../models/Notification', () => mockModel());
jest.mock('../models/ValidatorApplication', () => mockModel());
jest.mock('../models/WalletTransaction', () => mockModel());
jest.mock('../models/transaction', () => mockModel());
jest.mock('../models/Conversation', () => mockModel());
jest.mock('../models/Message', () => mockModel());
jest.mock('../models/CommunityPost', () => mockModel());
jest.mock('../models/BadgeIssuance', () => mockModel());
jest.mock('../models/BadgePurchase', () => mockModel());
jest.mock('../models/MallcoinPurchase', () => mockModel());
jest.mock('../models/MallcoinSale', () => mockModel());
jest.mock('../models/WithdrawalRequest', () => mockModel());
jest.mock('../models/B2CPayout', () => mockModel());
jest.mock('../models/LiquidityPoolActivity', () => mockModel());
jest.mock('../models/LiquidityReconciliation', () => mockModel());
jest.mock('../models/AuditLog', () => mockModel());
jest.mock('../models/TaskSubmission', () => mockModel());
jest.mock('../models/MinesReviewer', () => mockModel());
jest.mock('../services/communityFeed', () => ({ publish: jest.fn() }));

const KYC = require('../models/kyc');
const User = require('../models/user');
const Message = require('../models/Message');
const CommunityPost = require('../models/CommunityPost');
const BadgePurchase = require('../models/BadgePurchase');
const MallcoinPurchase = require('../models/MallcoinPurchase');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const B2CPayout = require('../models/B2CPayout');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const Notification = require('../models/Notification');
const UserSettings = require('../models/UserSettings');
const ApiKey = require('../models/devhubApiKey');
const Contract = require('../models/Contract');
const AuditLog = require('../models/AuditLog');
const TaskSubmission = require('../models/TaskSubmission');
const MinesReviewer = require('../models/MinesReviewer');
const communityFeed = require('../services/communityFeed');

const { blindIndex } = require('../utils/fieldEncryption');
const { exportUserData, eraseUserData } = require('../services/gdprService');

// What requireAuth actually attaches: a lean POJO with no model methods
// (middleware/requireAuth.js + authCache.js) — so it cannot save itself.
function buildUser(overrides = {}) {
  return {
    _id: 'user-1',
    email: 'real@example.com',
    password: 'hashed',
    phone: '+254700000000',
    walletAddress: 'mall1realaddress',
    ...overrides,
  };
}

// The hydrated document eraseUserData re-reads and saves.
function buildAccountDoc() {
  return {
    _id: 'user-1',
    email: 'real@example.com',
    password: 'hashed',
    phone: '+254700000000',
    walletAddress: 'mall1realaddress',
    save: jest.fn().mockResolvedValue(undefined),
  };
}

describe('gdprService.exportUserData', () => {
  beforeEach(() => jest.clearAllMocks());

  test('strips the password hash from the exported account data', async () => {
    const user = buildUser();
    const data = await exportUserData(user);

    expect(data.account.password).toBeUndefined();
    expect(data.account.email).toBe('real@example.com');
  });

  test('includes mining submissions and reviewer records matched across Mixed id shapes', async () => {
    const user = buildUser();
    TaskSubmission.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([{ _id: 'sub-1', miner_id: 'user-1' }]) });
    MinesReviewer.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([{ _id: 'rev-1', validator_id: 'user-1' }]) });

    const data = await exportUserData(user);

    expect(TaskSubmission.find).toHaveBeenCalledWith({
      miner_id: { $in: ['user-1', 'mall1realaddress'] },
    });
    expect(MinesReviewer.find).toHaveBeenCalledWith({
      $or: [
        { validator_id: { $in: ['user-1', 'mall1realaddress'] } },
        { validator_address: 'mall1realaddress' },
      ],
    });
    expect(data.taskSubmissions).toHaveLength(1);
    expect(data.minesReviewer).toHaveLength(1);
  });
});

describe('gdprService.eraseUserData', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAccountDoc = buildAccountDoc();
  });

  test('hard-deletes non-financial per-user records', async () => {
    const user = buildUser();
    await eraseUserData(user);

    expect(Notification.deleteMany).toHaveBeenCalledWith({ userId: 'user-1' });
    expect(UserSettings.deleteMany).toHaveBeenCalledWith({ userId: 'user-1' });
    expect(ApiKey.deleteMany).toHaveBeenCalledWith({ userId: 'user-1' });
    expect(Contract.deleteMany).toHaveBeenCalledWith({ userId: 'user-1' });
  });

  test('redacts KYC identity fields but does not delete the KYC record', async () => {
    const user = buildUser();
    await eraseUserData(user);

    expect(KYC.updateMany).toHaveBeenCalledWith(
      { userId: 'user-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          firstName: '[erased]',
          idNumber: '[erased]',
          idDocumentUrl: null,
          'amlChecks.raw': null,
          erasedAt: expect.any(Date),
        }),
      })
    );
    expect(KYC.deleteMany).not.toHaveBeenCalled(); // retained for AML/KYC compliance, never deleted outright
  });

  test('tombstones message content instead of deleting the message', async () => {
    const user = buildUser();
    await eraseUserData(user);

    expect(Message.updateMany).toHaveBeenCalledWith(
      { senderId: 'user-1' },
      { $set: { text: '[message deleted by user]' } }
    );
  });

  // The platform owner's rule: taking an account away must not destroy what
  // that person posted in the open stream. The post body is untouched and the
  // document is neither removed nor flagged — the erasure reaches the *author*
  // (the anonymized User row renders as "deleted account", see
  // communityFeed.shapePosts), and the only per-account mark that goes with
  // them is their likes.
  test('keeps community posts exactly as written and only unlinks the author', async () => {
    const user = buildUser();
    await eraseUserData(user);

    expect(CommunityPost.updateMany).toHaveBeenCalledWith({}, { $pull: { likes: 'user-1' } });
    // No body rewrite, no removal flag, no deletion — the post stays as it was.
    expect(CommunityPost.updateMany).toHaveBeenCalledTimes(1);
    expect(CommunityPost.updateMany.mock.calls[0][1]).not.toHaveProperty('$set');
    expect(CommunityPost.deleteMany).not.toHaveBeenCalled();
  });

  test('tells the live stream which author just went anonymous', async () => {
    const user = buildUser();
    await eraseUserData(user);

    expect(communityFeed.publish).toHaveBeenCalledWith('community:anonymize', { authorId: 'user-1' });
  });

  test('redacts phone numbers on financial records while leaving them otherwise intact', async () => {
    const user = buildUser();
    await eraseUserData(user);

    // BadgePurchase / MallcoinPurchase / WithdrawalRequest / LiquidityPoolActivity /
    // MallcoinSale all encrypt `phone` at rest and carry a phone_blind column,
    // so the erasure can only find a user's rows through the blind index —
    // matching the plaintext column would erase nothing. B2CPayout is the
    // exception (sellerPhone is stored in plain text, no blind index), which is
    // why its filter below still carries the decrypted number.
    const expectedFilter = {
      $or: [{ walletAddress: 'mall1realaddress' }, { phone_blind: blindIndex('+254700000000') }],
    };
    expect(BadgePurchase.updateMany).toHaveBeenCalledWith(expectedFilter, { $set: { phone: '[erased]' } });
    expect(MallcoinPurchase.updateMany).toHaveBeenCalledWith(expectedFilter, { $set: { phone: '[erased]' } });
    expect(WithdrawalRequest.updateMany).toHaveBeenCalledWith(expectedFilter, { $set: { phone: '[erased]' } });
    expect(LiquidityPoolActivity.updateMany).toHaveBeenCalledWith(expectedFilter, { $set: { phone: '[erased]' } });
    expect(B2CPayout.updateMany).toHaveBeenCalledWith(
      { $or: [{ sellerAddress: 'mall1realaddress' }, { sellerPhone: '+254700000000' }] },
      { $set: { sellerPhone: '[erased]' } }
    );
  });

  test('anonymizes the account itself and force-bans it', async () => {
    const user = buildUser();
    await eraseUserData(user);

    // The account is re-read as a hydrated document before the write — the
    // caller's POJO has no save(), and the document is what runs the
    // pre-save hook (email encryption + email_blind).
    expect(User.findById).toHaveBeenCalledWith('user-1');
    expect(mockAccountDoc.email).toBe('erased-user-1@erased.mallchain.local');
    expect(mockAccountDoc.password).toBeUndefined();
    expect(mockAccountDoc.phone).toBeUndefined();
    expect(mockAccountDoc.walletAddress).toBeUndefined();
    expect(mockAccountDoc.banned).toBe(true);
    expect(mockAccountDoc.erasedAt).toBeInstanceOf(Date);
    expect(mockAccountDoc.save).toHaveBeenCalledTimes(1);
  });

  test('writes a compliance audit log entry for the erasure itself', async () => {
    const user = buildUser();
    await eraseUserData(user);

    expect(AuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'gdpr_erasure', outcome: 'success' })
    );
  });

  test('redacts task submission content and reviewer email/moniker, keeping the rows', async () => {
    const user = buildUser();
    await eraseUserData(user);

    expect(TaskSubmission.updateMany).toHaveBeenCalledWith(
      { miner_id: { $in: ['user-1', 'mall1realaddress'] } },
      { $set: { title: '[erased]', description: '[erased]', proof_url: '', rejection_note: '[erased]' } }
    );
    expect(TaskSubmission.deleteMany).not.toHaveBeenCalled();
    expect(MinesReviewer.updateMany).toHaveBeenCalledWith(
      {
        $or: [
          { validator_id: { $in: ['user-1', 'mall1realaddress'] } },
          { validator_address: 'mall1realaddress' },
        ],
      },
      { $set: { email: '[erased]', moniker: '[erased]' } }
    );
    expect(MinesReviewer.deleteMany).not.toHaveBeenCalled();
  });

  test('does not throw if the user has no walletAddress or phone at all', async () => {
    const user = buildUser({ phone: undefined, walletAddress: undefined });

    await expect(eraseUserData(user)).resolves.toEqual(expect.objectContaining({ ok: true }));
    expect(BadgePurchase.updateMany).not.toHaveBeenCalled();
    expect(TaskSubmission.updateMany).toHaveBeenCalledWith(
      { miner_id: { $in: ['user-1'] } },
      expect.any(Object)
    );
    expect(MinesReviewer.updateMany).toHaveBeenCalledWith(
      { validator_id: { $in: ['user-1'] } },
      expect.any(Object)
    );
  });
});
