const mongoose = require('mongoose');

const MallPointAccountSchema = new mongoose.Schema({
  address: { type: String, required: true, index: true, unique: true },
  balance: { type: Number, default: 0, min: 0 },
  // Portion of `balance` bought with money (M-Pesa purchase or MLCNS swap).
  // Purchased points can fund campaigns but never convert to Mallcoin; earned
  // points are the remainder (`balance - purchasedBalance`).
  purchasedBalance: { type: Number, default: 0, min: 0 },
  lastConversionAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('MallPointAccount', MallPointAccountSchema);
