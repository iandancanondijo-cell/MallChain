const mongoose = require('mongoose');

/**
 * Replay records for wallet-protection enrollment and rotation.
 *
 * Only a SHA-256 fingerprint of the request is retained. In particular, the
 * current secret, the new bcrypt hash, and key material are never stored here.
 * The user document carries the matching last-operation fingerprints so a
 * retry can recover a successful atomic update if the process stopped before
 * this record was marked complete.
 */
const WalletProtectionOperationSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  key: { type: String, required: true },
  requestHash: { type: String, required: true },
  status: { type: String, enum: ['pending', 'success', 'failure'], default: 'pending' },
  responseStatus: { type: Number },
  responseBody: { type: mongoose.Schema.Types.Mixed },
  createdAt: { type: Date, default: Date.now, expires: 7 * 24 * 60 * 60 },
}, { timestamps: false });

WalletProtectionOperationSchema.index({ userId: 1, key: 1 }, { unique: true });

module.exports = mongoose.models.WalletProtectionOperation
  || mongoose.model('WalletProtectionOperation', WalletProtectionOperationSchema);
