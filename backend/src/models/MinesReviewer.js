const mongoose = require('mongoose');
const Schema = mongoose.Schema;

/**
 * A Mines "Proof Reviewer" — a user who has staked MLPTS to become eligible
 * to be randomly assigned to vote on content-submission TaskSubmissions.
 * Distinct from x/mlcoin on-chain StakingRecords and from real Cosmos
 * x/staking validators (see ValidatorApplication.js) — this stake is an
 * off-chain deposit specific to the review game.
 */
const MinesReviewerSchema = new Schema({
  // Reviewer identity (keyed by the mines.js JWT user id — req.userId)
  validator_id: { type: Schema.Types.Mixed, required: true, unique: true, index: true },
  validator_address: { type: String, default: '' },
  moniker: { type: String, default: '' },
  email: { type: String, default: '' },

  // Reviewer-specific stake (off-chain MLPTS deposit; see minesReviewService.js)
  stakedAmount: { type: Number, default: 0 },
  minRequiredStake: { type: Number, default: 50 },
  stakeStatus: { type: String, enum: ['unstaked', 'active', 'suspended'], default: 'unstaked' },
  totalSlashed: { type: Number, default: 0 },
  missedVoteStreak: { type: Number, default: 0 },

  // Term of service. A seat in the review pool is scarce and paid work, so it is
  // held for a fixed window (REVIEWER_TERM_DAYS) and then given up automatically
  // — see jobs/reviewerTerm.js, which returns the whole stake and starts the
  // restake cooldown. All three are stamped/cleared together by the two writers:
  // routes/taskAssignment.js (stake, voluntary unstake) and that job.
  //   termStartedAt — when this stretch of active reviewing began (null once the
  //                   seat is given up, so a later re-stake starts a fresh term)
  //   termEndsAt    — termStartedAt + REVIEWER_TERM_DAYS; the sweep's due date
  //   eligibleAgainAt — earliest next stake. Set when a seat is given up, whether
  //                   the drop was forced (term end) or voluntary, because a
  //                   cooldown that self-unstaking skipped would let one account
  //                   hold a seat past its term by cycling instead.
  termStartedAt: { type: Date, default: null },
  termEndsAt: { type: Date, default: null },
  eligibleAgainAt: { type: Date, default: null },

  // Mining validation stats
  tasks_assigned: { type: Number, default: 0 },
  tasks_voted: { type: Number, default: 0 },
  tasks_approved: { type: Number, default: 0 },  // How many tasks this reviewer voted YES on
  tasks_rejected: { type: Number, default: 0 },   // How many tasks this reviewer voted NO on

  // Performance metrics
  approval_rate: { type: Number, default: 0 },    // tasks_approved / tasks_voted * 100
  response_rate: { type: Number, default: 0 },     // tasks_voted / tasks_assigned * 100
  avg_response_time_ms: { type: Number, default: 0 }, // Average time to vote after assignment

  // Reputation for mining validation
  mining_reputation: { type: Number, default: 50 }, // 0-100 score
  total_earnings: { type: Number, default: 0 },     // MLPTS earned from reviewing

  // Status
  last_vote_at: { type: Date },
  last_assigned_at: { type: Date },

}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
});

// Add additional indexes for common query patterns
MinesReviewerSchema.index({ validator_address: 1 }, { sparse: true })
MinesReviewerSchema.index({ moniker: 1 }, { sparse: true })
MinesReviewerSchema.index({ stakeStatus: 1 })
// The expiry sweep's query: active seats whose term has run out, soonest first.
MinesReviewerSchema.index({ stakeStatus: 1, termEndsAt: 1 })
MinesReviewerSchema.index({ mining_reputation: -1 })
MinesReviewerSchema.index({ total_earnings: -1 })
MinesReviewerSchema.index({ last_vote_at: -1 })
MinesReviewerSchema.index({ last_assigned_at: -1 })
MinesReviewerSchema.index({ created_at: -1 })

// Derived-stats recompute used to live in a pre('save') hook here, but every
// real call site updates this model via findOneAndUpdate/updateMany (atomic
// $inc, for concurrency safety) — document middleware never fires for those,
// so the hook was dead code in production. The formula now lives in
// minesReviewService.computeReputationStats() and is invoked explicitly by
// every call site that changes tasks_voted/tasks_approved/tasks_assigned.

module.exports = mongoose.models.MinesReviewer || mongoose.model('MinesReviewer', MinesReviewerSchema);
