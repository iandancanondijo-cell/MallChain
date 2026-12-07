const mongoose = require('mongoose');
const Schema = mongoose.Schema;

/**
 * A capacity poll: the platform asking its staked Proof Reviewers, in their own
 * Governance feed, whether more of them should be let in.
 *
 * It exists because the review pool is fixed-size and the work is not. When a
 * submission queue grows past what the seated reviewers can clear at a human
 * pace, the only two honest answers are "wait" and "let more people in" — and
 * the platform should not pick one of those alone, because the answer costs
 * either someone's review speed or someone else's approval. So the numbers decide:
 * jobs/reviewCapacityPoll.js opens a poll when the measured backlog crosses the
 * trigger, staked reviewers vote, and the larger side wins outright (models/
 * ReviewCapacityPoll.js is the record of that decision; models/ReviewCapacityState.js
 * holds what it changed).
 *
 * This is deliberately OFF-CHAIN. x/gov proposals are bonded MLCNS votes cast by
 * delegators against chain parameters; this poll moves an off-chain review-work
 * rule (how many reviewers a submission is assigned to, and which already-staked
 * applicants get platform approval) that never reaches the chain state. Keeping
 * the two in one list would read as "the chain decided this", which it did not.
 *
 * Vote weight is the reviewer's bond, the same quantity that weights their pay
 * (minesReviewService.reviewerPayShares) — a 100 MLPTS seat counts twice a 50
 * MLPTS seat here as it does in a task pool. `yesCount`/`noCount` travel beside
 * the weights so the page can show both "who has more votes" and "who has more
 * stake", which are different questions and can disagree.
 */
const ReviewCapacityPollSchema = new Schema({
  status: {
    type: String,
    enum: ['open', 'approved', 'rejected', 'expired', 'cancelled'],
    default: 'open',
    index: true,
  },
  openedAt: { type: Date, default: Date.now },
  closesAt: { type: Date, required: true },
  /** No further poll before this moment, win or lose, so a busy queue is not polled hourly. */
  cooldownUntil: { type: Date, default: null },
  decidedAt: { type: Date, default: null },

  /** The ballot text, written when the poll opens so a later edit cannot change what was voted on. */
  question: { type: String, default: '' },
  /** What a YES would change, fixed at open time rather than read at tally time. */
  proposal: {
    extraReviewersPerTask: { type: Number, default: 0 },
    reviewersPerTaskBefore: { type: Number, default: 0 },
    reviewersPerTaskAfter: { type: Number, default: 0 },
    ceiling: { type: Number, default: 0 },
    /** Whether a YES also approves the applicants who are already staked and only waiting on the platform. */
    autoApproveStakedApplicants: { type: Boolean, default: true },
  },

  /** The measurement that justified the poll, kept so the result is auditable against the claim. */
  trigger: {
    stakedReviewers: { type: Number, default: 0 },
    eligibleReviewers: { type: Number, default: 0 },
    openSubmissions: { type: Number, default: 0 },
    openVoteSlots: { type: Number, default: 0 },
    votesPerReviewer: { type: Number, default: 0 },
    minutesPerVote: { type: Number, default: 0 },
    minutesToClear: { type: Number, default: 0 },
    bandMinutes: { type: Number, default: 0 },
    triggerVotes: { type: Number, default: 0 },
    pendingApplicants: { type: Number, default: 0 },
    /**
     * The staked accounts a YES would approve, fixed at open time. Recording the
     * list rather than a count is what keeps the mandate from widening after the
     * votes are cast: an applicant who bonds and applies the night before a tally
     * was never asked about, so they are not approved by this poll.
     */
    approvableAccounts: [{ type: Schema.Types.Mixed }],
  },

  /** Staked accounts at open time — the electorate, and the denominator for quorum. */
  electorate: { type: Number, default: 0 },
  /** Ballots needed before either side may win; below it the poll expires undecided. */
  quorum: { type: Number, default: 1 },

  votes: [{
    validator_id: { type: Schema.Types.Mixed },
    option: { type: String, enum: ['yes', 'no'] },
    weight: { type: Number, default: 0 },
    at: { type: Date, default: Date.now },
  }],
  yesWeight: { type: Number, default: 0 },
  noWeight: { type: Number, default: 0 },
  yesCount: { type: Number, default: 0 },
  noCount: { type: Number, default: 0 },

  /** Set by the tally. `reason` names the rule that ended it: majority | tie | no_quorum | window | admin. */
  outcome: {
    approved: { type: Boolean, default: null },
    reason: { type: String, default: '' },
    bonusReviewers: { type: Number, default: null },
    reviewersPerTask: { type: Number, default: null },
    applicantsApproved: { type: Number, default: null },
    approvedAccounts: [{ type: Schema.Types.Mixed }],
  },

  /** Cancelled by an admin rather than decided; recorded so a pattern of cancellations is visible. */
  cancelledBy: { type: Schema.Types.Mixed, default: null },
  cancelReason: { type: String, default: '' },
}, {
  timestamps: { createdAt: false, updatedAt: 'updatedAt' },
});

// The sweep's two queries: open polls due to close, and the most recent poll's
// cooldown until another may open.
ReviewCapacityPollSchema.index({ status: 1, closesAt: 1 });
ReviewCapacityPollSchema.index({ openedAt: -1 });
ReviewCapacityPollSchema.index({ cooldownUntil: -1 });

module.exports = mongoose.models.ReviewCapacityPoll
  || mongoose.model('ReviewCapacityPoll', ReviewCapacityPollSchema);
