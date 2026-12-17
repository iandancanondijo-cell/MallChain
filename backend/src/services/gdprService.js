const mongoose = require('mongoose');
const User = require('../models/user');
const KYC = require('../models/kyc');
const UserSettings = require('../models/UserSettings');
const ApiKey = require('../models/devhubApiKey');
const Contract = require('../models/Contract');
const Notification = require('../models/Notification');
const ValidatorApplication = require('../models/ValidatorApplication');
const WalletTransaction = require('../models/WalletTransaction');
const Transaction = require('../models/transaction');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const CommunityPost = require('../models/CommunityPost');
const BadgeIssuance = require('../models/BadgeIssuance');
const BadgePurchase = require('../models/BadgePurchase');
const MallcoinPurchase = require('../models/MallcoinPurchase');
const MallcoinSale = require('../models/MallcoinSale');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const B2CPayout = require('../models/B2CPayout');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const LiquidityReconciliation = require('../models/LiquidityReconciliation');
const AuditLog = require('../models/AuditLog');
const TaskSubmission = require('../models/TaskSubmission');
const MinesReviewer = require('../models/MinesReviewer');
const communityFeed = require('./communityFeed');
const logger = require('../utils/logger');
const { blindIndex, decryptField } = require('../utils/fieldEncryption');

const REDACTED = '[erased]';

/**
 * TaskSubmission.miner_id and MinesReviewer.validator_id are Schema.Types.Mixed:
 * current writers always store the account id as a string, but the schemas
 * allow either a string id, an ObjectId, or (legacy miner_id rows) the linked
 * wallet address. Match all three shapes so a record can never be missed just
 * because of how it was stored; wallet addresses are unique per account, so
 * including one cannot pull in another user's rows.
 */
function identityIdsFor(user, walletAddress) {
  const idString = String(user._id);
  const ids = [idString];
  if (mongoose.isValidObjectId(idString)) ids.push(new mongoose.Types.ObjectId(idString));
  if (walletAddress) ids.push(walletAddress);
  return ids;
}

function minesReviewerFilterFor(identityIds, walletAddress) {
  if (!walletAddress) return { validator_id: { $in: identityIds } };
  return {
    $or: [
      { validator_id: { $in: identityIds } },
      { validator_address: walletAddress },
    ],
  };
}

/**
 * Gathers every record this codebase links to a given user — by userId
 * where a real foreign key exists, and by walletAddress/phone for the
 * financial-flow models that only ever recorded those (see
 * docs/compliance/gdpr.md for the full model inventory this was built
 * from). Read-only — used for both the self-service export endpoint and as
 * a preview of what an erasure request is about to touch.
 */
async function gatherUserData(user) {
  const userId = user._id;
  // walletAddress and phone are encrypted at rest — decrypt to plaintext
  // before using them for cross-model queries (computing blindIndex on
  // ciphertext would produce a hash that matches nothing).
  const walletAddress = user.walletAddress ? decryptField(user.walletAddress) : null;
  const phone = user.phone ? decryptField(user.phone) : null;
  // Phone is now encrypted at rest — query by blind index instead
  const phoneBlind = phone ? blindIndex(phone) : null;

  const walletOrPhone = (walletField, phoneBlindField) => {
    const or = [];
    if (walletAddress) or.push({ [walletField]: walletAddress });
    if (phoneBlind && phoneBlindField) or.push({ [phoneBlindField]: phoneBlind });
    return or.length ? { $or: or } : null;
  };

  const identityIds = identityIdsFor(user, walletAddress);
  const [
    kyc,
    settings,
    apiKeys,
    contracts,
    notifications,
    validatorApplications,
    walletTransactions,
    transactions,
    conversations,
    messages,
    communityPosts,
    badgeIssuances,
    taskSubmissions,
    minesReviewer,
  ] = await Promise.all([
    KYC.find({ userId }).lean(),
    UserSettings.findOne({ userId }).lean(),
    ApiKey.find({ userId }).lean(),
    Contract.find({ userId }).lean(),
    Notification.find({ userId }).lean(),
    ValidatorApplication.find({ userId }).lean(),
    WalletTransaction.find({ user_id: userId }).lean(),
    Transaction.find({ userId }).lean(),
    Conversation.find({ participants: userId }).lean(),
    Message.find({ senderId: userId }).lean(),
    CommunityPost.find({ authorId: userId }).lean(),
    walletAddress ? BadgeIssuance.find({ walletAddress }).lean() : [],
    TaskSubmission.find({ miner_id: { $in: identityIds } }).lean(),
    MinesReviewer.find(minesReviewerFilterFor(identityIds, walletAddress)).lean(),
  ]);

  const financial = {};
  const bpQuery = walletOrPhone('walletAddress', 'phone_blind');
  const mpQuery = walletOrPhone('walletAddress', 'phone_blind');
  const msQuery = walletOrPhone('sellerAddress', 'phone_blind');
  const wrQuery = walletOrPhone('walletAddress', 'phone_blind');
  const b2cQuery = walletOrPhone('sellerAddress', 'sellerPhone');
  const lpaQuery = walletOrPhone('walletAddress', 'phone_blind');
  const lrQuery = walletAddress ? { walletAddress } : null;

  const [
    badgePurchases,
    mallcoinPurchases,
    mallcoinSales,
    withdrawalRequests,
    b2cPayouts,
    liquidityActivity,
    liquidityReconciliation,
  ] = await Promise.all([
    bpQuery ? BadgePurchase.find(bpQuery).lean() : [],
    mpQuery ? MallcoinPurchase.find(mpQuery).lean() : [],
    msQuery ? MallcoinSale.find(msQuery).lean() : [],
    wrQuery ? WithdrawalRequest.find(wrQuery).lean() : [],
    b2cQuery ? B2CPayout.find(b2cQuery).lean() : [],
    lpaQuery ? LiquidityPoolActivity.find(lpaQuery).lean() : [],
    lrQuery ? LiquidityReconciliation.find(lrQuery).lean() : [],
  ]);

  financial.badgePurchases = badgePurchases;
  financial.mallcoinPurchases = mallcoinPurchases;
  financial.mallcoinSales = mallcoinSales;
  financial.withdrawalRequests = withdrawalRequests;
  financial.b2cPayouts = b2cPayouts;
  financial.liquidityActivity = liquidityActivity;
  financial.liquidityReconciliation = liquidityReconciliation;

  return {
    account: user.toObject ? user.toObject() : user,
    // .lean() above bypasses the model's decryption helper's normal
    // toObject() path — decrypt idNumber/phoneNumber/address/city/
    // postalCode explicitly before this reaches a data-export response.
    kyc: kyc.map((k) => KYC.decryptKycPii(k)),
    settings,
    apiKeys,
    contracts,
    notifications,
    validatorApplications,
    walletTransactions,
    transactions,
    conversations,
    messages,
    communityPosts,
    badgeIssuances,
    taskSubmissions,
    minesReviewer,
    financial,
  };
}

/** GDPR Article 15 — right of access. Everything gatherUserData finds, minus the password hash. */
async function exportUserData(user) {
  const data = await gatherUserData(user);
  if (data.account) delete data.account.password;
  return data;
}

/**
 * GDPR Article 17 — right to erasure, balanced against AML/KYC
 * record-retention obligations (Article 17(3)(b)): direct PII is redacted
 * everywhere, but financial/compliance records themselves are kept (see the
 * per-model reasoning in docs/compliance/gdpr.md) rather than deleted, and
 * the User account is anonymized in place rather than removed — deleting it
 * outright would orphan every ref: 'User' elsewhere (KYC.reviewedBy, other
 * users' referredBy, AuditLog history) and break the referral tree.
 */
async function eraseUserData(user) {
  const userId = user._id;
  // walletAddress and phone are encrypted at rest — decrypt to plaintext
  // before using them for cross-model queries in the erasure flow.
  const walletAddress = user.walletAddress ? decryptField(user.walletAddress) : null;
  const phone = user.phone ? decryptField(user.phone) : null;
  const erasedAt = new Date();

  await Promise.all([
    Notification.deleteMany({ userId }),
    UserSettings.deleteMany({ userId }),
    ApiKey.deleteMany({ userId }),
    Contract.deleteMany({ userId }),
  ]);

  await KYC.updateMany(
    { userId },
    {
      $set: {
        firstName: REDACTED,
        lastName: REDACTED,
        address: REDACTED,
        city: REDACTED,
        postalCode: REDACTED,
        phoneNumber: REDACTED,
        idNumber: REDACTED,
        idDocumentUrl: null,
        sourceOfFunds: REDACTED,
        annualIncome: REDACTED,
        notes: REDACTED,
        'amlChecks.raw': null,
        erasedAt,
      },
    }
  );

  await Message.updateMany({ senderId: userId }, { $set: { text: '[message deleted by user]' } });

  // Mining records are kept as earnings/financial history (reward_amount,
  // status, tallies), but the user-authored submission text, rejection note,
  // and proof screenshot reference are direct content and go. The reviewer row
  // is likewise kept for stake/term/earnings accounting while its denormalized
  // email and moniker (copied from the account at stake time) are redacted.
  // miner_id / validator_id / validator_address stay as pseudonymous references
  // to the anonymized account, matching the financial models above.
  const identityIds = identityIdsFor(user, walletAddress);
  await Promise.all([
    TaskSubmission.updateMany(
      { miner_id: { $in: identityIds } },
      { $set: { title: REDACTED, description: REDACTED, proof_url: '', rejection_note: REDACTED } }
    ),
    MinesReviewer.updateMany(
      minesReviewerFilterFor(identityIds, walletAddress),
      { $set: { email: REDACTED, moniker: REDACTED } }
    ),
  ]);

  // Community posts survive erasure exactly as they were written — the platform
  // owner's rule is that taking an account away must not destroy what that
  // person said in the open stream. What goes away is the *authorship*: the
  // anonymized User row below is what every read resolves to "deleted account"
  // (see communityFeed.shapePosts), so nothing here touches the post body. The
  // one link left between the erased account and the posts is the like list,
  // which is a per-account mark rather than a statement — pulled so an erased
  // account's likes leave the counts with them.
  await CommunityPost.updateMany({}, { $pull: { likes: userId } });
  // Live clients are looking at rows shaped with the old name; the room hears
  // who went anonymous so they relabel in place instead of showing a dead name
  // until every reader happens to reload.
  communityFeed.publish('community:anonymize', { authorId: String(userId) });

  // Phone is now encrypted at rest — query by blind index instead
  const phoneBlind = phone ? blindIndex(phone) : null;

  const phoneOrWalletFilter = (walletField, phoneBlindField) => {
    const or = [];
    if (walletAddress) or.push({ [walletField]: walletAddress });
    if (phoneBlind && phoneBlindField) or.push({ [phoneBlindField]: phoneBlind });
    return or.length ? { $or: or } : null;
  };

  const redactPhoneOps = [];
  // Same field names (walletAddress + phone_blind) across all four of these schemas.
  const walletAddressPhoneFilter = phoneOrWalletFilter('walletAddress', 'phone_blind');
  if (walletAddressPhoneFilter) {
    redactPhoneOps.push(BadgePurchase.updateMany(walletAddressPhoneFilter, { $set: { phone: REDACTED } }));
    redactPhoneOps.push(MallcoinPurchase.updateMany(walletAddressPhoneFilter, { $set: { phone: REDACTED } }));
    redactPhoneOps.push(WithdrawalRequest.updateMany(walletAddressPhoneFilter, { $set: { phone: REDACTED } }));
    redactPhoneOps.push(LiquidityPoolActivity.updateMany(walletAddressPhoneFilter, { $set: { phone: REDACTED } }));
  }
  const sellerAddressPhoneFilter = phoneOrWalletFilter('sellerAddress', 'phone_blind');
  if (sellerAddressPhoneFilter) {
    redactPhoneOps.push(MallcoinSale.updateMany(sellerAddressPhoneFilter, { $set: { phone: REDACTED } }));
  }
  // B2CPayout is the one financial model whose phone is NOT encrypted at
  // rest: models/B2CPayout.js declares a plain `sellerPhone` string with no
  // ENCRYPTED_FIELDS entry and no phone_blind column (its index is on
  // sellerPhone itself). Routing it through phoneOrWalletFilter() compared a
  // blind index against a plaintext column, so this branch matched nothing and
  // a user's B2C payout phone numbers silently survived erasure. Match the
  // decrypted phone directly instead.
  const b2cOr = [];
  if (walletAddress) b2cOr.push({ sellerAddress: walletAddress });
  if (phone) b2cOr.push({ sellerPhone: phone });
  const b2cFilter = b2cOr.length ? { $or: b2cOr } : null;
  if (b2cFilter) {
    redactPhoneOps.push(B2CPayout.updateMany(b2cFilter, { $set: { sellerPhone: REDACTED } }));
  }
  await Promise.all(redactPhoneOps);

  // Anonymize the account itself last, once every other record that needed
  // the still-live email/phone/walletAddress to be matched has been handled.
  //
  // Persist through a freshly hydrated document, not the caller's object:
  // callers pass req.user, which is a lean plain object whenever the auth
  // cache answered (see middleware/requireAuth.js) and has no save() —
  // erasure died here with "user.save is not a function". A hydrated
  // document is also what runs the pre-save hook, so the anonymized email
  // is encrypted at rest and its email_blind recomputed like any other
  // write. +password because the hash is select:false: assigning undefined
  // only unsets a path the document actually holds.
  const doc = await User.findById(userId).select('+password');
  if (!doc) throw new Error(`erasure target ${userId} no longer exists`);
  doc.email = `erased-${userId}@erased.mallchain.local`;
  doc.password = undefined;
  doc.googleId = undefined;
  doc.name = undefined;
  doc.username = undefined;
  doc.phone = undefined;
  doc.walletAddress = undefined;
  doc.banned = true;
  doc.erasedAt = erasedAt;
  await doc.save();

  try {
    await AuditLog.create({
      action: 'gdpr_erasure',
      actor: `user:${userId}`,
      details: { userId: String(userId) },
      outcome: 'success',
    });
  } catch (e) {
    logger.error('gdprService', 'failed to write erasure audit log', e);
  }

  return { ok: true, erasedAt };
}

module.exports = { gatherUserData, exportUserData, eraseUserData };
