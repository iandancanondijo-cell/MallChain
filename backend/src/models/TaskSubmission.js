const mongoose = require('mongoose');
const Schema = mongoose.Schema;
const { isSafeExternalUrl, looksLikeLocalProofRef } = require('../utils/linkPolicy');

const TaskSubmissionSchema = new Schema({
  // Core fields
  miner_id: { type: Schema.Types.Mixed, required: true, index: true },
  campaign_id: { type: Schema.Types.Mixed },
  title: { type: String, default: '' },
  task_type: { type: String, default: '' },
  description: { type: String, default: '' },
  // Either an uploaded screenshot ref or an http(s) URL — the same two shapes
  // utils/linkPolicy.js defines, because reviewers render this as an <a href>
  // and a `javascript:` / `data:` URI there executes in the reviewer's
  // session. A plain http(s)-only rule here would reject every screenshot
  // proof, which POST /api/mines/upload exists to produce.
  proof_url: {
    type: String,
    default: '',
    validate: {
      validator: (v) => !v || looksLikeLocalProofRef(v) || isSafeExternalUrl(v),
      message: 'proof_url must be an uploaded screenshot ref or an http(s) URL',
    },
  },

  // Status: pending_assignment | assigned | voting | approved | rejected
  status: { type: String, default: 'manual_review', index: true },

  // Task assignment window fields
  assigned_validators: [{ type: Schema.Types.Mixed }], // Array of validator IDs (user _id or validatorAddress)
  assigned_at: { type: Date },
  assignment_status: {
    type: String,
    enum: ['none', 'pending_assignment', 'assigned', 'voting', 'vote_complete', 'admin_review', 'approved', 'rejected'],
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

  // One appeal per rejection. Filing an appeal reopens the row to the admin
  // queue (`status: manual_review`, `assignment_status: admin_review`) so it is
  // not auto-assigned back to the reviewer pool, and the admin's next decision
  // resolves it to overturned/upheld so the outcome stays on the record.
  appeal: {
    type: new Schema({
      status: { type: String, enum: ['open', 'overturned', 'upheld'], default: 'open' },
      reason: { type: String, required: true, maxlength: 500 },
      requestedAt: { type: Date, default: Date.now },
      reviewedAt: { type: Date, default: null },
      reviewedBy: { type: Schema.Types.Mixed, default: null },
      decisionNote: { type: String, default: null },
    }, { _id: false }),
    default: null,
  },
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' }
});

TaskSubmissionSchema.index({ status: 1, created_at: -1 });
TaskSubmissionSchema.index({ miner_id: 1, created_at: -1 });
TaskSubmissionSchema.index({ assignment_status: 1 });
TaskSubmissionSchema.index({ 'appeal.status': 1 });

module.exports = mongoose.models.TaskSubmission || mongoose.model('TaskSubmission', TaskSubmissionSchema);
