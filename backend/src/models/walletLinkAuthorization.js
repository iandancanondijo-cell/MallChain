const mongoose = require('mongoose');

const walletLinkAuthorizationSchema = new mongoose.Schema({
  targetUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  ownerUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  walletAddress: { type: String, required: true },
  signerKeyHash: { type: String, required: true },
  codeHash: { type: String, required: true, select: false },
  approvalTokenHash: { type: String, select: false },
  status: { type: String, enum: ['pending', 'approved', 'used', 'rejected'], default: 'pending' },
  attempts: { type: Number, default: 0, max: 5 },
  codeExpiresAt: { type: Date, required: true },
  usedAt: Date,
  createdAt: { type: Date, default: Date.now },
}, { timestamps: true });

walletLinkAuthorizationSchema.index({ targetUserId: 1, createdAt: -1 });
walletLinkAuthorizationSchema.index({ codeExpiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.models.WalletLinkAuthorization || mongoose.model('WalletLinkAuthorization', walletLinkAuthorizationSchema);
