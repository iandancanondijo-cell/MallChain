const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const UserSettingsSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },

  prefs: {
    accent: { type: String, default: 'gold' },
    // No default here on purpose — the frontend derives an initial currency
    // from the browser's locale (services/locale.ts) and only writes a real
    // value back once the user (or that detection) explicitly sets one.
    // A hardcoded default here would silently overwrite that on first load.
    currency: { type: String },
    lang: { type: String, default: 'EN' },
    theme: { type: String, default: 'dark' },
  },

  notifications: {
    email: {
      transactions: { type: Boolean, default: true },
      campaigns: { type: Boolean, default: true },
      governance: { type: Boolean, default: true },
      marketing: { type: Boolean, default: false },
      security: { type: Boolean, default: true },
      badgeAlerts: { type: Boolean, default: true },
    },
    push: {
      transactions: { type: Boolean, default: true },
      campaigns: { type: Boolean, default: true },
      governance: { type: Boolean, default: false },
      marketing: { type: Boolean, default: false },
      security: { type: Boolean, default: true },
      badgeAlerts: { type: Boolean, default: true },
    },
    // SMS and WhatsApp are opt-in only — email (Gmail) is the sole
    // default-on channel, so a user who never touches settings still gets
    // notified but is never charged for SMS/WhatsApp they didn't ask for.
    sms: {
      transactions: { type: Boolean, default: false },
      campaigns: { type: Boolean, default: false },
      governance: { type: Boolean, default: false },
      marketing: { type: Boolean, default: false },
      security: { type: Boolean, default: false },
      badgeAlerts: { type: Boolean, default: false },
    },
    whatsapp: {
      transactions: { type: Boolean, default: false },
      campaigns: { type: Boolean, default: false },
      governance: { type: Boolean, default: false },
      marketing: { type: Boolean, default: false },
      security: { type: Boolean, default: false },
      badgeAlerts: { type: Boolean, default: false },
    },
    frequency: { type: String, default: 'realtime' },
  },

  // Contact information for notification delivery
  contactInfo: {
    // Phone number for SMS/WhatsApp (E.164 format: +1234567890)
    phoneNumber: { type: String, default: null },
    phoneVerified: { type: Boolean, default: false },
    phoneVerifiedAt: { type: Date },
    // WhatsApp-specific opt-in (separate from phone verification)
    whatsappOptIn: { type: Boolean, default: false },
    whatsappOptInAt: { type: Date },
    // Email verification status (email itself is on User model)
    emailVerified: { type: Boolean, default: false },
    emailVerifiedAt: { type: Date },
    // Opt-in: lets other signed-in users resolve this verified phone number to
    // this account's wallet address for payments (GET /api/contacts/resolve).
    // Off by default; cleared whenever the phone number changes or is removed.
    phonePaymentsEnabled: { type: Boolean, default: false },
    // Recovery backup address, set only after a code sent TO IT was verified
    // (routes/emailManagement.js). recovery-options and the account-recovery
    // flows read this; it used to answer from a User.backupEmail path that the
    // schema never had, so it could only ever report "no backup".
    backupEmail: { type: String, default: null },
    backupEmailVerifiedAt: { type: Date },
    // Temporary OTP for phone verification — cleared after use or expiry.
    // Stored as a SHA-256 hash, never the digits: this document is readable
    // through GET /api/settings, and a plaintext code there would let the
    // holder of a session prove they own a phone number they do not own.
    // `select: false` keeps it out of ordinary queries; the verify route
    // asks for it explicitly.
    pendingPhoneOtpHash: { type: String, select: false },
    pendingPhoneOtpExpiry: { type: Date, select: false },
    pendingPhoneOtpAttempts: { type: Number, default: 0, select: false },
  },

  security: {
    twoFactorEnabled: { type: Boolean, default: false },
    twoFactorEnabledAt: { type: Date },
    twoFactorDisabledAt: { type: Date },
    // Pending secret from /2fa/setup, promoted to twoFactorSecret only once
    // a real TOTP code generated from it is verified in /2fa/enable.
    twoFactorPendingSecret: { type: String, select: false },
    twoFactorSecret: { type: String, select: false },
    twoFactorBackupCodeHashes: { type: [String], default: undefined, select: false },
    // Minutes a sign-in stays valid, chosen in Settings > Security. null is
    // "this account has no preference", which lets utils/sessionPolicy.js use
    // the deployment's SESSION_TTL_MIN. It used to default to 120, so an
    // operator raising SESSION_TTL_MIN above 120 would silently get 120 for
    // every account that never opened that page.
    sessionTimeout: { type: Number, default: null, min: 1, max: 480 },
    loginNotifications: { type: Boolean, default: true },
    deviceManagement: { type: Boolean, default: true },
    trustedDevices: { type: [String], default: [] },
  },

  privacy: {
    profileVisibility: { type: String, default: 'public' },
    showActivity: { type: Boolean, default: true },
    // Master switch for showing MLPTS/MLCNS balances on the Community profile.
    // It only ever reveals them to accounts in a connection with this one; the
    // per-person opt-outs below narrow that further.
    showBalance: { type: Boolean, default: false },
    // Connections who never see the balance even while the master switch is on.
    balanceHiddenFrom: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
    allowMessages: { type: Boolean, default: true },
    dataSharing: { type: Boolean, default: false },
  },

  display: {
    compactMode: { type: Boolean, default: false },
    showBalances: { type: Boolean, default: true },
    defaultView: { type: String, default: 'dashboard' },
    itemsPerPage: { type: Number, default: 20 },
  },

  // Academy lesson progress, synced per account so it follows the user across
  // devices instead of living only in the local store.
  learning: {
    completed: { type: [Number], default: [] },
  },

  // Connected social accounts (Profile & Settings → Social Accounts section).
  // One entry per platform; platform is validated against the frontend's enum
  // in routes/settings.js before writing.
  socialAccounts: [{
    platform: { type: String, required: true },
    handle: { type: String, required: true, maxlength: 100 },
    connected: { type: Boolean, default: true },
    url: { type: String },
    lastConnected: { type: Date },
  }],
}, {
  timestamps: { createdAt: false, updatedAt: 'updatedAt' },
});

// Exact-match lookup for pay-by-phone resolution.
UserSettingsSchema.index({ 'contactInfo.phoneNumber': 1 }, { sparse: true });

module.exports = mongoose.models.UserSettings || mongoose.model('UserSettings', UserSettingsSchema);
