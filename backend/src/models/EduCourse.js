const mongoose = require('mongoose');

// A structured course built from existing published EDU resources in order.
// Completions and certificates live in EduEnrollment — a course itself carries
// no learner state.
const EduCourseSchema = new mongoose.Schema({
  authorId: { type: String, required: true, index: true },
  authorName: { type: String, default: '' },
  title: { type: String, required: true, trim: true, maxlength: 200 },
  description: { type: String, default: '', trim: true, maxlength: 2000 },
  category: {
    type: String,
    enum: ['blockchain-basics', 'tokenomics', 'security', 'governance', 'validators', 'general'],
    default: 'general',
    index: true,
  },
  resourceIds: {
    type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'EduResource' }],
    default: [],
  },
  status: { type: String, enum: ['published', 'removed'], default: 'published', index: true },
}, { timestamps: true });

EduCourseSchema.index({ status: 1, createdAt: -1 });
EduCourseSchema.index({ status: 1, category: 1, createdAt: -1 });

module.exports = mongoose.models.EduCourse || mongoose.model('EduCourse', EduCourseSchema);
