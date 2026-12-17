const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * A non-custodial rotating savings circle (chama / ROSCA).
 *
 * No funds ever sit in this service: each cycle every member except that
 * cycle's recipient sends the contribution directly to the recipient's
 * address in an ordinary signed transfer, then submits the tx hash. The
 * route verifies each hash against the chain, and once every payer for the
 * cycle has been verified the circle advances to the next recipient in join
 * order.
 */
const ContributionSchema = new Schema({
  memberAddress: { type: String, required: true },
  txHash: { type: String, required: true },
  amount: { type: Number, required: true },
  paidAt: { type: Date, default: Date.now },
}, { _id: false });

const CycleSchema = new Schema({
  index: { type: Number, required: true },
  recipientAddress: { type: String, required: true },
  startedAt: { type: Date, default: Date.now },
  completedAt: { type: Date, default: null },
  contributions: { type: [ContributionSchema], default: [] },
}, { _id: false });

const MemberSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  address: { type: String, required: true },
  name: { type: String, default: '' },
  joinedAt: { type: Date, default: Date.now },
}, { _id: false });

const ChamaSchema = new Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  description: { type: String, default: '', maxlength: 200 },
  creatorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  contributionMlcns: { type: Number, required: true, min: 0.000001 },
  memberCap: { type: Number, required: true, min: 2, max: 50, default: 10 },
  cycleIntervalDays: { type: Number, required: true, min: 1, max: 90, default: 30 },
  inviteCode: { type: String, required: true, unique: true },
  status: {
    type: String,
    enum: ['open', 'active', 'completed', 'cancelled'],
    default: 'open',
    index: true,
  },
  members: { type: [MemberSchema], default: [] },
  currentCycle: { type: Number, default: 0 },
  cycles: { type: [CycleSchema], default: [] },
}, { timestamps: true });

ChamaSchema.index({ 'members.userId': 1, createdAt: -1 });
ChamaSchema.index({ 'cycles.contributions.txHash': 1 }, { unique: true, sparse: true });

module.exports = mongoose.models.Chama || mongoose.model('Chama', ChamaSchema);
