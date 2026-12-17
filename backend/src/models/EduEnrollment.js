const mongoose = require('mongoose');

// One learner's progress through an EduCourse. Completion of every resource
// in the course issues a certificate whose code and hash are stored here and
// anchored on-chain (best-effort) under docId `cert-<certificateCode>`.
const EduEnrollmentSchema = new mongoose.Schema({
  courseId: { type: mongoose.Schema.Types.ObjectId, ref: 'EduCourse', required: true, index: true },
  userId: { type: String, required: true, index: true },
  recipientName: { type: String, default: '' },
  completedResourceIds: {
    type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'EduResource' }],
    default: [],
  },
  status: { type: String, enum: ['enrolled', 'completed'], default: 'enrolled', index: true },
  enrolledAt: { type: Date, default: Date.now },
  completedAt: { type: Date, default: null },

  certificateCode: { type: String },
  certificateHash: { type: String, default: '' },
  certificateIssuedAt: { type: Date, default: null },
  certificateChainStatus: { type: String, enum: ['pending', 'registered', 'failed'], default: 'pending' },
  certificateChainRecordId: { type: String, default: '' },
  certificateChainError: { type: String, default: '' },
}, { timestamps: true });

EduEnrollmentSchema.index({ courseId: 1, userId: 1 }, { unique: true });
EduEnrollmentSchema.index({ certificateCode: 1 }, { unique: true, sparse: true });

module.exports = mongoose.models.EduEnrollment || mongoose.model('EduEnrollment', EduEnrollmentSchema);
