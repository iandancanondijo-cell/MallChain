/* eslint-env node */
/* global require, module */
const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * One component that failed to hear about a value movement.
 *
 * Written by services/flowSyncService.js. Rows are rare by construction — the
 * components are cache invalidations and socket pushes — which is what makes
 * the collection meaningful: an empty collection is evidence that every flow
 * reached every component, and a row is a specific, attributable gap rather
 * than one line among thousands of info logs.
 *
 * Nothing is deleted automatically except age-based trimming of RESOLVED rows;
 * an unresolved row stays until somebody closes it, because a silently-expiring
 * record of "the pool was not told about this payout" is the exact failure mode
 * this file exists to remove.
 */
const FlowSyncIncidentSchema = new Schema({
  at: { type: Date, default: Date.now, index: true },
  component: { type: String, required: true, index: true },
  componentName: { type: String },
  flow: { type: String, required: true },
  stage: { type: String },
  direction: { type: String, enum: ['in', 'out', 'neutral'], default: 'neutral' },
  walletAddress: { type: String },
  amountMlcns: { type: Number, default: null },
  fiatAmount: { type: Number, default: null },
  // Whatever identifies the movement: a tx hash first, then the business
  // reference, so an operator can find the flow this incident belongs to.
  reference: { type: String },
  error: { type: String, required: true },
  durationMs: { type: Number, default: null },
  resolvedAt: { type: Date, default: null },
  resolvedBy: { type: String, default: null },
  resolutionNote: { type: String, default: null },
}, { timestamps: false });

FlowSyncIncidentSchema.index({ resolvedAt: 1, at: -1 });

FlowSyncIncidentSchema.statics.findOpen = function findOpen({ limit = 50 } = {}) {
  return this.find({ resolvedAt: null }).sort({ at: -1 }).limit(Math.min(Number(limit) || 50, 200)).lean();
};

FlowSyncIncidentSchema.statics.countOpen = function countOpen() {
  return this.countDocuments({ resolvedAt: null });
};

/** Per-component failure counts over a window, for the health panel. */
FlowSyncIncidentSchema.statics.summarise = async function summarise({ sinceDays = 7 } = {}) {
  const since = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000);
  return this.aggregate([
    { $match: { at: { $gte: since } } },
    {
      $group: {
        _id: '$component',
        incidents: { $sum: 1 },
        open: { $sum: { $cond: [{ $eq: ['$resolvedAt', null] }, 1, 0] } },
        lastAt: { $max: '$at' },
        lastError: { $last: '$error' },
      },
    },
    { $sort: { incidents: -1 } },
  ]);
};

module.exports = mongoose.models.FlowSyncIncident || mongoose.model('FlowSyncIncident', FlowSyncIncidentSchema);
