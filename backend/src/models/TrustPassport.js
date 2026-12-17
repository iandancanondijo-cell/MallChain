const mongoose = require('mongoose');
const Schema = mongoose.Schema;

/**
 * A shareable, revocable proof-of-standing link. The token is the only handle
 * a viewer gets; the aggregate claims are read live from the account so the
 * passport never becomes a stale copy. No name, email, wallet or account id
 * is ever part of the public answer.
 */
const TrustPassportSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
  token: { type: String, required: true, unique: true, index: true },
  views: { type: Number, default: 0 },
  rotatedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
}, { timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' } });

module.exports = mongoose.models.TrustPassport || mongoose.model('TrustPassport', TrustPassportSchema);
