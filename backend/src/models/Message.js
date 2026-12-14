const mongoose = require('mongoose');
const Schema = mongoose.Schema;

// An image sent alongside (or instead of) text. Only URLs that
// routes/upload.js wrote under uploads/messages are accepted by the route.
const AttachmentSchema = new Schema({
  url: { type: String, required: true },
  name: { type: String, default: '', maxlength: 120 },
  size: { type: Number, default: 0 },
}, { _id: false });

const MessageSchema = new Schema({
  conversationId: { type: Schema.Types.ObjectId, ref: 'Conversation', required: true, index: true },
  senderId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  // Empty when the message is an image on its own.
  text: { type: String, default: '', maxlength: 2000 },
  attachment: { type: AttachmentSchema, default: null },
  readBy: { type: [Schema.Types.ObjectId], default: [] },
  // Set when the sender deletes their own message for everyone. The row
  // survives so the thread keeps its order; text names the deleter.
  deletedAt: { type: Date, default: null },
  // Participants who deleted this message for themselves only. The row is
  // filtered out of their reads; everyone else still sees it.
  hiddenFor: { type: [Schema.Types.ObjectId], default: [] },
}, {
  timestamps: { createdAt: 'createdAt', updatedAt: false },
});

MessageSchema.index({ conversationId: 1, createdAt: -1 });
MessageSchema.index({ senderId: 1 });
MessageSchema.index({ conversationId: 1, senderId: 1 });

module.exports = mongoose.models.Message || mongoose.model('Message', MessageSchema);
