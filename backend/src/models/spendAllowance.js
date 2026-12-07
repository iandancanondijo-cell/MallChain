const mongoose = require('mongoose');

const reservationSchema = new mongoose.Schema({
  reservationId: { type: String, required: true },
  amountKes: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['reserved', 'settled', 'released'], required: true },
  createdAt: { type: Date, default: Date.now },
  settledAt: { type: Date },
}, { _id: false });

const spendAllowanceSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  month: { type: String, required: true },
  reservations: { type: [reservationSchema], default: [] },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

spendAllowanceSchema.index({ userId: 1, month: 1 }, { unique: true });

module.exports = mongoose.models.SpendAllowance || mongoose.model('SpendAllowance', spendAllowanceSchema);
