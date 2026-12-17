const mongoose = require('mongoose');
const Schema = mongoose.Schema;
const { encryptField, decryptField, blindIndex } = require('../utils/fieldEncryption');

// Fields encrypted at rest with AES-256-GCM (see utils/fieldEncryption.js).
// email and walletAddress also have deterministic blind-index fields
// (email_blind, walletAddress_blind) for exact-match lookups — blind indexes
// use a separate HMAC key so recovering the index key doesn't decrypt data.
// Phone has no blind index because no code path queries User by phone, but
// it's encrypted for consistency with the other financial models.
const ENCRYPTED_FIELDS = ['email', 'phone', 'walletAddress'];

const UserSchema = new Schema({
  // Auth — email is encrypted at rest; email_blind holds a deterministic
  // HMAC for exact-match lookups (login, registration duplicate check).
  // The unique constraint moved from email → email_blind.
  email: { type: String, required: true },
  // Index (unique+sparse) defined once in the UserSchema.index() block below —
  // do not also set unique/sparse here or Mongoose emits a duplicate-index warning.
  email_blind: { type: String },
  password: { type: String, select: false },
  googleId: { type: String },

  // Roles & moderation
  role: { type: String, enum: ['user', 'admin', 'superadmin'], default: 'user', index: true },
  // The single admin category this account is scoped to. Null for superadmins
  // (who see everything) and for regular users. The middleware in
  // middleware/categoryAccess.js is the gatekeeper — adminCategory is a
  // promise the route layer enforces, not a hint.
  adminCategory: {
    type: String,
    enum: ['users', 'blockchain', 'validator', 'kyc', 'mining', 'treasury', 'marketplace', 'mlpts', 'reports'],
    default: null,
    index: true,
  },
  banned: { type: Boolean, default: false },
  banReason: { type: String },

  // Updated by requireAuth on every superadmin-authed request, then read by
  // /api/admin/presence so category admins can tell whether anyone with the
  // authority to read their messages is currently online. The presence
  // endpoint considers a superadmin "online" if lastSeenAt is within the
  // last 60 seconds. null for non-superadmins.
  lastSeenAt: { type: Date },

  // Profile (used by mines / task system)
  name: { type: String },
  username: { type: String },
  phone: { type: String },
  phone_blind: { type: String },
  creator_level: { type: Number, default: 0 },

  // Public URL of the user's uploaded profile picture (see POST /api/upload/avatar).
  // Relative path like `/uploads/avatars/<id>-<ts>-<name>.<ext>`; the frontend
  // resolves it against config.apiBaseUrl. null until the user uploads one.
  avatarUrl: { type: String, default: null },

  // The short self-description shown on a Community profile. Plain text, capped
  // at 160 characters by PATCH /api/community/me.
  bio: { type: String, maxlength: 160, default: null },

  // The on-chain wallet this account has linked (see POST /api/auth/link-wallet).
  // Wallets are otherwise purely client-side/self-custodied — this is the
  // only place a login identity is associated with an address, needed so
  // the badge snapshot job knows which address to issue a badge to.
  // Encrypted at rest like email; walletAddress_blind for exact-match lookups.
  walletAddress: { type: String },
  walletAddress_blind: { type: String },

  // When `walletAddress` first became associated with this account, written by
  // POST /api/auth/link-wallet (see authController.linkWallet). The server-side
  // clock behind the wallet-age withdrawal rule in
  // services/walletAgeService.js — deliberately not the client's
  // `store.wallet.createdAt`, which any browser tab could move backwards.
  // Re-stamped only when a *different* address is linked: re-confirming the
  // same wallet after the cipher wall disconnects it must not restart a
  // 29-day clock the person already served.
  walletLinkedAt: { type: Date },

  // bcrypt hashes of the wallet's enrolled secrets. The secrets themselves
  // never leave the device; these hashes exist so verify-pin and protection
  // rotation can apply server-side rate limiting. A wallet may enroll either
  // method or both, but activeMethod names the single method the UI presents
  // first. Unlock accepts one secret, never a PIN-then-cipher sequence.
  // protectionVersion is a compare-and-swap token for rotations. The last
  // operation fingerprints let an idempotent retry recover a successful CAS
  // if the process stopped before its replay record was completed.
  // select:false — hashes and operation fingerprints are never returned by a
  // plain findById.
  wallet: {
    pinHash: { type: String, select: false },
    cipherHash: { type: String, select: false },
    activeMethod: { type: String, enum: ['pin', 'cipher'], default: null },
    protectionVersion: { type: Number, default: 0, min: 0 },
    lastOperationKeyHash: { type: String, select: false },
    lastOperationRequestHash: { type: String, select: false },
    updatedAt: { type: Date },
  },

  // Balances
  mlpts_balance: { type: Number, default: 0, min: 0 },
  // Portion of mlpts_balance that was bought (M-Pesa purchase or MLCNS swap).
  // Purchased MLPTS can fund campaigns only; earned MLPTS convert to MLCNS.
  mlpts_purchased_balance: { type: Number, default: 0, min: 0 },
  mallcoin_balance: { type: Number, default: 0, min: 0 },

  // Activity / reputation
  streak_count: { type: Number, default: 0 },
  tasks_completed: { type: Number, default: 0 },
  rank_points: { type: Number, default: 0 },

  // Fraud tracking
  fraud_strikes: { type: Number, default: 0 },
  fraud_status: { type: String, enum: ['clear', 'warned', 'suspended', 'banned'], default: 'clear' },

  // KYC: 1 = unverified/pending, 2 = approved. Set by kycController on a low-risk KYC decision.
  kycLevel: { type: Number, default: 1 },

  // Compliance & Regulatory
  ageVerifiedAt: { type: Date },
  tosAcceptedAt: { type: Date },
  tosVersion: { type: String }, // e.g., "1.0"
  privacyAcceptedAt: { type: Date },
  privacyVersion: { type: String }, // e.g., "1.0"

  // Referrals
  referralCode: { type: String, unique: true, sparse: true },
  referredBy: { type: Schema.Types.ObjectId, ref: 'User' },
  referralEarnings: { type: Number, default: 0 },
  referralCount: { type: Number, default: 0 },
  referralClaimed: { type: Number, default: 0 },
  // Set once this account's referrer has actually been paid (services/
  // referralRewards.js), which happens only after THIS account passes KYC.
  // The atomic set is the exactly-once guard: re-approvals, re-links and
  // concurrent clicks all hit this flag and stop at the second write.
  referralRewarded: { type: Boolean, default: false },

  // Timestamps
  lastLoginAt: { type: Date },
  createdAt: { type: Date, default: Date.now },

  // Set by services/gdprService.js on a self-service erasure request. The
  // account is anonymized in place rather than deleted outright — deleting
  // the document would orphan every `ref: 'User'` elsewhere (KYC.reviewedBy,
  // referredBy on OTHER users' accounts, AuditLog history, etc.) and break
  // the referral tree. banned:true is also forced at erasure time as a
  // second, independent guard against ever logging into an erased account.
  erasedAt: { type: Date },
});

// Add additional indexes for common query patterns
// NOTE: the old indexes { email: 1 } (unique), { phone: 1 } (sparse), and
// { walletAddress: 1 } (sparse) were replaced by blind-index equivalents
// below when PII encryption was added. A production migration must drop
// the old indexes first — `db.users.dropIndex('email_1')`, etc. — before
// Mongoose can create the new ones via syncIndexes().
UserSchema.index({ googleId: 1 }, { sparse: true })
UserSchema.index({ email_blind: 1 }, { unique: true, sparse: true })
UserSchema.index({ phone_blind: 1 }, { sparse: true })
UserSchema.index({ walletAddress_blind: 1 }, { sparse: true })
UserSchema.index({ username: 1 }, { sparse: true })
UserSchema.index({ banned: 1 })
UserSchema.index({ fraud_status: 1 })
UserSchema.index({ createdAt: -1 })
UserSchema.index({ lastLoginAt: -1 })
UserSchema.index({ role: 1, banned: 1 })
UserSchema.index({ fraud_status: 1, banned: 1 })
UserSchema.index({ role: 1, createdAt: -1 })
UserSchema.index({ banned: 1, createdAt: -1 })

// Encrypt PII fields before writing to the database. Also computes
// deterministic blind indexes for email and walletAddress so exact-match
// queries can still work without decrypting every record.
//
// Blind indexes are computed from the PLAINTEXT value BEFORE encrypting,
// since encryption overwrites the field with ciphertext.
//
// Synchronous, zero-argument form — Mongoose 9's Kareem middleware runner
// detects this as a sync-or-promise hook and does not pass a `next`
// callback (see the same pattern in models/kyc.js for the full rationale).
UserSchema.pre('save', function encryptPiiOnSave() {
  // 1. Blind indexes first (plaintext still available)
  if (this.isModified('email') && this.email != null) {
    this.email_blind = blindIndex(this.email.toLowerCase().trim());
  } else if (this.email == null) {
    this.email_blind = undefined;
  }
  if (this.isModified('walletAddress') && this.walletAddress != null) {
    this.walletAddress_blind = blindIndex(this.walletAddress);
  } else if (this.walletAddress == null) {
    this.walletAddress_blind = undefined;
  }
  if (this.isModified('phone') && this.phone != null) {
    this.phone_blind = blindIndex(this.phone);
  } else if (this.phone == null) {
    this.phone_blind = undefined;
  }
  // 2. Encrypt after (overwrites plaintext with ciphertext)
  for (const field of ENCRYPTED_FIELDS) {
    if (this.isModified(field) && this[field] != null) {
      this[field] = encryptField(this[field]);
    }
  }
});

/**
 * Decrypts PII fields on a plain object (from `.lean()`) or a hydrated
 * document. Every route that reads email/phone/walletAddress for display
 * or downstream querying must pass results through this first.
 */
function decryptUserPii(user) {
  if (!user) return user;
  const plain = typeof user.toObject === 'function' ? user.toObject() : { ...user };
  for (const field of ENCRYPTED_FIELDS) {
    if (plain[field] != null) plain[field] = decryptField(plain[field]);
  }
  return plain;
}

const UserModel = mongoose.models.User || mongoose.model('User', UserSchema);
UserModel.decryptUserPii = decryptUserPii;
module.exports = UserModel;
