/**
 * Enforces the KYC data-retention policy that models/kyc.js promises:
 * records carry `retentionExpiresAt` (7 years by default) but until this
 * job existed nothing ever deleted them — the field was decorative.
 *
 * Deletion is deliberately narrow. A record is removed only when BOTH hold:
 *   - its `retentionExpiresAt` has passed, and
 *   - it was already erased at the subject's request (`erasedAt` set, PII
 *     redacted by POST /api/kyc/request-erasure).
 * That mirrors GDPR Art. 17(3)(b): a subject's erasure right beats
 * retention, while records kept for regulatory purposes (never erased)
 * survive their retention date untouched — those stay until a compliance
 * decision says otherwise; this job never makes that call silently.
 *
 * DRY_RUN=1 (or KYC_RETENTION_DRY_RUN=1) counts what WOULD be deleted and
 * writes nothing — the mode used to verify the schedule in production.
 */
const cron = require('node-cron');
const mongoose = require('mongoose');
const logger = require('../utils/logger');

const DRY_RUN = process.env.KYC_RETENTION_DRY_RUN === '1' || process.env.DRY_RUN === '1';
const SCHEDULE = process.env.KYC_RETENTION_CRON || '30 2 * * *';

async function runRetentionSweep(now = new Date()) {
  const KYC = mongoose.model('KYC');
  const query = { retentionExpiresAt: { $lt: now }, erasedAt: { $exists: true, $ne: null } };
  const matched = await KYC.countDocuments(query);
  if (DRY_RUN) {
    logger.info('kyc-retention', `DRY RUN: ${matched} expired+erased KYC record(s) would be deleted`, { matched, dryRun: true });
    return { matched, deleted: 0, dryRun: true };
  }
  if (matched === 0) return { matched, deleted: 0, dryRun: false };
  const result = await KYC.deleteMany(query);
  logger.info('kyc-retention', `Deleted ${result.deletedCount} expired+erased KYC record(s)`, {
    matched, deleted: result.deletedCount, dryRun: false,
  });
  return { matched, deleted: result.deletedCount, dryRun: false };
}

function start() {
  cron.schedule(SCHEDULE, () => {
    runRetentionSweep().catch(err => logger.error('kyc-retention', 'Retention sweep failed', err));
  });
  logger.info('kyc-retention', `Retention sweeper scheduled (${SCHEDULE})${DRY_RUN ? ' — DRY RUN mode' : ''}`);
}

module.exports = { runRetentionSweep, start };
module.exports._internals = { SCHEDULE, DRY_RUN };
