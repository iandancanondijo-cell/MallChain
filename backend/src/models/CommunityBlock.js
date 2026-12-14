const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * One account refusing another in the open stream.
 *
 * The edge is directional in storage (`blockerId` acted, `blockedId` was
 * refused) but every read treats it as mutual: a blocked pair never sees each
 * other's posts, suggestions or notifications, and neither can open a direct
 * message to the other. Treating it as mutual is what makes blocking a safety
 * tool rather than a one-way mute — the blocked account cannot keep replying
 * into a thread its target still reads.
 *
 * The unique pair index is the idempotence guard: blocking twice is one row,
 * and two requests racing each other cannot create two.
 */
const CommunityBlockSchema = new Schema({
  blockerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  blockedId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

CommunityBlockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true });
// The read that runs on every feed page asks "who is in a block with me" in
// both directions, so each side needs its own index.
CommunityBlockSchema.index({ blockedId: 1, createdAt: -1 });

module.exports = mongoose.model('CommunityBlock', CommunityBlockSchema);
