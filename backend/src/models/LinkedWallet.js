const mongoose = require('mongoose');
const Schema = mongoose.Schema;
const { encryptField, blindIndex } = require('../utils/fieldEncryption');

// Additional wallets an account has proven it controls (on top of the primary
// User.walletAddress). Each row is one signature-verified address; the address
// is encrypted at rest like User.walletAddress, with a deterministic blind
// index so the same address cannot be linked twice or to two accounts.
const LinkedWalletSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  address: { type: String, required: true },
  address_blind: { type: String, required: true },
  label: { type: String, default: '', maxlength: 40 },
  linkedAt: { type: Date, default: Date.now },
});

LinkedWalletSchema.index({ address_blind: 1 }, { unique: true });
LinkedWalletSchema.index({ userId: 1, linkedAt: 1 });

LinkedWalletSchema.pre('save', function encryptAddressOnSave() {
  if (this.isModified('address') && this.address != null) {
    this.address_blind = blindIndex(this.address);
    this.address = encryptField(this.address);
  }
});

const LinkedWalletModel = mongoose.models.LinkedWallet || mongoose.model('LinkedWallet', LinkedWalletSchema);
module.exports = LinkedWalletModel;
