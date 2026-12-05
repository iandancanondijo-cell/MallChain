const mongoose = require('mongoose');
const Schema = mongoose.Schema;

// Private address book. Labels and addresses are encrypted; the blind index
// supports duplicate prevention without making the book searchable by address.
const ContactSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  label: { type: String, required: true, select: false },
  address: { type: String, required: true, select: false },
  addressIndex: { type: String, required: true },
  network: { type: String, enum: ['mainnet', 'devnet', 'testnet'], default: 'mainnet' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { timestamps: false });

ContactSchema.index({ userId: 1, addressIndex: 1 }, { unique: true });

module.exports = mongoose.models.Contact || mongoose.model('Contact', ContactSchema);
