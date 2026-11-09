const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const TaskSubmissionSchema = new Schema({
  // Core fields
  miner_id: { type: Schema.Types.Mixed, required: true, index: true },
  campaign_id: { type: Schema.Types.Mixed },
  title: { type: String, default: '' },
  task_type: { type: String, default: '' },
  description: { type: String, default: '' },
  proof_url: { type: String, default: '' },

  // Status: pending_assignment | assigned | voting | approved | rejected
  status: { type: String, default: 'manual_review', index: true },

  // Task assignment window fields
  assigned_validators: [{ type: Schema.Types.Mixed }], // Array of validator IDs (user _id or validatorAddress)
  assigned_at: { type: Date },
  assignment_status: {
    type: String,
    // 'no_reviewers' is set by autoAssignReviewers when no staked reviewer
    // other than the submitter exists. It replaces the old silent `none`
    // fallback so the admin queue can say WHY the task is sitting there
    // instead of showing a task with votes_required=6 and nobody assigned.
    enum: ['none', 'pending_assignment', 'assigned', 'voting', 'vote_complete', 'admin_review', 'approved', 'rejected', 'no_reviewers'],
    default: 'none'
  },

  // Validator voting
  validator_votes: { type: Schema.Types.Mixed, default: {} }, // { validatorId: 'yes'|'no', ... }
  votes_required: { type: Number, default: 6 },
  votes_yes: { type: Number, default: 0 },
  votes_no: { type: Number, default: 0 },
  votes_yes_weight: { type: Number, default: 0 }, // reputation-weighted tally, see minesReviewService.js
  votes_no_weight: { type: Number, default: 0 },
  voting_deadline: { type: Date },

  // Reward
  reward_amount: { type: Number, default: 0 },
  reward_currency: { type: String, default: 'MLPTS' },

  // Admin decision evidence (mirrors the KYC pattern — see kyc.js
  // `reviewedScreenshotRef`). When an admin approves or rejects a
  // submission they must attach a screenshot proving what they reviewed;
  // the filename is `${adminId}-${ts}-name.png` and lives in
  // PROOFS_UPLOAD_DIR. The prefix is what the adminPanel routes use to
  // confirm the file belongs to the same admin making the call.
  reviewedScreenshotRef: { type: String },
  reviewedBy: { type: Schema.Types.Mixed },

  // Timestamps
  created_at: { type: Date, default: Date.now },
  completed_at: { type: Date },
  rejection_note: { type: String },
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
});

TaskSubmissionSchema.index({ status: 1, created_at: -1 });
TaskSubmissionSchema.index({ miner_id: 1, created_at: -1 });
TaskSubmissionSchema.index({ assignment_status: 1 });

module.exports = mongoose.models.TaskSubmission || mongoose.model('TaskSubmission', TaskSubmissionSchema);
