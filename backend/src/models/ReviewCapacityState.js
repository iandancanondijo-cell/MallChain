const mongoose = require('mongoose');
const Schema = mongoose.Schema;

/**
 * The one mutable knob the reviewer-capacity poll exists to turn: how many
 * Proof Reviewers a submission is assigned to.
 *
 * minesReviewService.REVIEWERS_PER_TASK is a compiled constant, so it cannot be
 * the runtime value — a poll that "passed" and changed nothing would be worse
 * than no poll at all. This document holds the BONUS on top of that constant
 * rather than the absolute number, so raising the base in .env still takes
 * effect and a passed poll never silently pins the value back to the day it ran.
 *
 * Singleton by fixed _id (same shape as models/EconomyState.js): one platform,
 * one number, no query to find "the" row.
 */
const ReviewCapacityStateSchema = new Schema({
  _id: { type: String, default: 'singleton' },
  /** Extra reviewers per submission that passed polls have granted. 0 = base rule. */
  bonusReviewers: { type: Number, default: 0 },
  /** The poll that last moved it, so the number on the page names its mandate. */
  lastPollId: { type: Schema.Types.ObjectId, ref: 'ReviewCapacityPoll', default: null },
  raisedAt: { type: Date, default: null },
}, {
  timestamps: { createdAt: false, updatedAt: 'updatedAt' },
});

module.exports = mongoose.models.ReviewCapacityState
  || mongoose.model('ReviewCapacityState', ReviewCapacityStateSchema);
