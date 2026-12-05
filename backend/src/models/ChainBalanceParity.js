/* eslint-env node */
/* global require, module */
const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * One stored run of the chain↔ledger balance check
 * (services/balanceParityService.js).
 *
 * The document IS the report, kept verbatim, because the value of this
 * collection is being able to answer "was it balanced yesterday?" — a
 * recomputed summary would only ever show what today's code thinks the numbers
 * meant. Everything below the top-level queryable fields is Mixed for that
 * reason: the report shape is allowed to grow without a migration, and the
 * fields an operator filters on are declared explicitly.
 */
const ChainBalanceParitySchema = new Schema({
  // 'balanced' | 'needs_attention' | 'imbalanced' | 'unverified'
  verdict: { type: String, enum: ['balanced', 'needs_attention', 'imbalanced', 'unverified'], required: true, index: true },
  computedAt: { type: Date, required: true, index: true },
  // Block height the chain half was read at, so a report can be tied to a
  // specific state of the chain. Null when the chain was unreachable — which is
  // itself the finding.
  height: { type: Number, default: null },
  durationMs: { type: Number, default: null },
  // The recompute of keeper/supply_balance.go's identity, in base units.
  identity: { type: Schema.Types.Mixed, default: null },
  chain: { type: Schema.Types.Mixed, default: null },
  ledger: { type: Schema.Types.Mixed, default: null },
  pool: { type: Schema.Types.Mixed, default: null },
  comparisons: { type: Schema.Types.Mixed, default: [] },
  decomposition: { type: Schema.Types.Mixed, default: null },
  findings: { type: Schema.Types.Mixed, default: [] },
  // True for the run the operator forced from the admin panel rather than the
  // hourly job, so a screen can tell a scheduled all-clear from a check
  // somebody ran because they were worried.
  triggeredBy: { type: String, default: 'cron' },
}, {
  timestamps: { createdAt: 'createdAt', updatedAt: false },
});

ChainBalanceParitySchema.index({ createdAt: -1 });

/**
 * Store one run and trim history.
 *
 * Retention is by age rather than count: an hourly job writes 24 rows a day,
 * and 30 days is enough to see whether a divergence is new or has been there
 * since a deployment. Rows are never updated in place — a report that could be
 * rewritten after the fact is not evidence.
 */
ChainBalanceParitySchema.statics.replaceLatest = async function replaceLatest(report, { keepDays = 30 } = {}) {
  const created = await this.create({
    verdict: report.verdict,
    computedAt: new Date(report.computedAt),
    height: report.chain?.height ?? null,
    durationMs: report.durationMs,
    identity: report.identity,
    chain: report.chain,
    ledger: report.ledger,
    pool: report.pool,
    comparisons: report.comparisons,
    decomposition: report.decomposition,
    findings: report.findings,
    triggeredBy: report.triggeredBy || 'cron',
  });

  const cutoff = new Date(Date.now() - keepDays * 24 * 60 * 60 * 1000);
  await this.deleteMany({ createdAt: { $lt: cutoff } }).catch(() => {});

  return created;
};

ChainBalanceParitySchema.statics.findLatest = function findLatest() {
  return this.findOne().sort({ computedAt: -1 }).lean();
};

ChainBalanceParitySchema.statics.findRecent = function findRecent({ limit = 24, verdict } = {}) {
  const query = verdict ? { verdict } : {};
  return this.find(query).sort({ computedAt: -1 }).limit(Math.min(Number(limit) || 24, 200)).lean();
};

module.exports = mongoose.models.ChainBalanceParity || mongoose.model('ChainBalanceParity', ChainBalanceParitySchema);
