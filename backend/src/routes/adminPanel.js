const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const logger = require('../utils/logger')
const mongoose = require('mongoose');
const User = require('../models/user');
const AuditLog = require('../models/AuditLog');
const AuditChain = require('../models/AuditChain');
const AnchorRegistry = require('../models/AnchorRegistry');
const { appendAuditEvent } = require('../services/auditChainService');
const { verifyAuditChain } = require('../services/auditChainVerify');
const ValidatorApplication = require('../models/ValidatorApplication');
const MinesReviewer = require('../models/MinesReviewer');
const { allowedValidatorMap } = require('../services/validatorEligibility');
const KYC = require('../models/kyc');
// Referral payouts are gated on KYC verification, not wallet connection, and
// paid exactly once per referred account — see services/referralRewards.js.
const { creditReferrerForVerifiedKyc } = require('../services/referralRewards');
const WithdrawalAmlReview = require('../models/WithdrawalAmlReview');
const WithdrawalStructuringFlag = require('../models/WithdrawalStructuringFlag');
const TaskSubmission = require('../models/TaskSubmission');
const LiquidityReconciliation = require('../models/LiquidityReconciliation');
const WithdrawalRequest = require('../models/WithdrawalRequest');
// Availability and owner notice for Mines campaigns: a payout debits the
// campaign budget, and the campaign that can no longer cover one reward has
// to leave Discover and tell its owner. Same helper the participant routes
// and the reviewer settle path use, so all three doors agree.
const campaignLifecycle = require('../services/campaignLifecycle');
// Pool accounting (net-margin reserves, percentage floors, all-time receipts)
// and the 72-hour payment ceiling, so the treasury admin surfaces and the
// reconcile report read the same numbers the gates read instead of a second,
// coarser set.
const { getPoolReserveState, getAllTimeReceipts } = require('../services/poolReserveService');
// The one way a route tells every component about a movement that wrote no
// ledger row of its own. Routes must not hand-call
// poolReserveService.invalidatePoolReserveCache: that updates the pool and
// silently leaves the buy gate, the chain mirror and the wallet room behind.
const { announceExternalFlow, getFlowSyncHealth } = require('../services/flowSyncService');
// The chain half of the balance picture, read from x/mlcoin's own store
// (services/chainPositionService.js) and compared with this backend's durable
// record of the same movements (services/balanceParityService.js). These are
// the two halves of "everything is balanced and every component heard about it"
// — a screen that shows only one of them can be true while the platform is
// losing money.
const chainPosition = require('../services/chainPositionService');
const { runParityCheck, getLatestParity, DIRECT_TOLERANCE_BPS } = require('../services/balanceParityService');
const ChainBalanceParity = require('../models/ChainBalanceParity');
const FlowSyncIncident = require('../models/FlowSyncIncident');
const {
  describeSla,
  enforceNow: enforceSlaNow,
  MAX_DELAY_HOURS: MAX_WITHDRAWAL_DELAY_HOURS,
  HELD_STATUSES: HELD_WITHDRAWAL_STATUSES,
} = require('../services/withdrawalSlaService');
const { initiateB2CPayout } = require('../services/b2cPayoutService');
const { checkWalletWithdrawalAge, describeWalletAgeBlock } = require('../services/walletAgeService');
const { requireAdmin, requireSuperAdmin } = require('../middleware/adminAuth');
const { requireCategory, requireAnyCategory } = require('../middleware/categoryAccess');
const activityEvents = require('../services/activityEvents');
const { invalidateCachedUser } = require('../middleware/authCache');
const { BurnPolicy, DynamicBurnThreshold } = require('../models/BurnPolicy');
const TreasuryLedger = require('../models/TreasuryLedger');
const { notify } = require('../services/notify');
const { dispatchNotification } = require('../services/notificationDispatcher');
const MaintenanceMode = require('../models/MaintenanceMode');
const { invalidateCache: invalidateMaintenanceCache } = require('../middleware/maintenanceMode');
const Campaign = require('../models/Campaign');
const WalletTransaction = require('../models/WalletTransaction');
const BadgePurchase = require('../models/BadgePurchase');
// The authoritative money documents behind the treasury deposits/payouts view:
// a credited MallcoinPurchase is M-Pesa cash in, a successful
// mallpoints_purchase journal row is the only durable record of Mallpoints
// fiat (the purchase itself lives in Redis with a 10-minute TTL), and settled
// WithdrawalRequests are the money that has actually left the till. Same
// sources poolReserveService reads, so the admin window cannot disagree with
// the payout gates.
const MallcoinPurchase = require('../models/MallcoinPurchase');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const BadgeIssuance = require('../models/BadgeIssuance');
const BadgeDesign = require('../models/BadgeDesign');
const { getUserBadgeInfo } = require('../services/badgeService');
const { issueBadgeFromMnemonic } = require('../services/badgeTxBuilder');
const { notifyUser } = require('../services/notify');
const { limiters } = require('../middleware/rateLimiter');
const { blindIndex, decryptField } = require('../utils/fieldEncryption');
const { uploadBadgeImage, BADGE_UPLOAD_DIR } = require('../middleware/upload');
const { PROOFS_UPLOAD_DIR } = require('../middleware/upload');
const { syncMallPointAccount, requireWalletAddress } = require('../services/mallpointsService');
const fs = require('fs');
const path = require('path');
const { respondDriverError } = require('../utils/respondFailure');

// A submission in one of these states has already been paid (or finally
// refused) — no route may credit it again. Shared shape with
// routes/mines.js's TERMINAL_STATUSES and services/minesReviewService.js's
// settlement guard.
const MINING_TERMINAL_STATUSES = ['auto_approved', 'approved', 'rejected'];

const MAINTENANCE_SCOPES = ['send', 'withdraw', 'buy', 'payment', 'marketplace', 'staking', 'vault', 'key-vault', 'badge', 'dex'];

// ============ BOOTSTRAP: Create first admin (only works when no admins exist) ============
//
// This route deliberately sits above `router.use(requireAdmin)` further down —
// it is what creates the first admin. Its only guard used to be "no admin
// exists yet", so anyone who reached the API on a fresh deploy (or one where
// every admin had been removed) could claim superadmin for themselves.
//
// Now fail-closed: an out-of-band secret must be configured server-side and
// supplied in the request before the precondition is even evaluated.
const BOOTSTRAP_SECRET_HEADER = 'x-bootstrap-key';
const MIN_BOOTSTRAP_PASSWORD_LENGTH = 12;

/**
 * Resolved per request rather than at module load: operators commonly start a
 * first boot without this variable and add it before running bootstrap.
 */
function configuredBootstrapSecret() {
  if (process.env.BOOTSTRAP_SECRET_FILE) {
    try {
      return fs.readFileSync(process.env.BOOTSTRAP_SECRET_FILE, 'utf8').trim() || null;
    } catch (e) {
      // A configured-but-unreadable file is a misconfiguration, not an
      // invitation to fall back to the env value.
      logger.error('adminPanel', 'BOOTSTRAP_SECRET_FILE unreadable', e);
      return null;
    }
  }
  return process.env.BOOTSTRAP_SECRET || null;
}

// Both sides hashed to 32 bytes first: timingSafeEqual throws when lengths
// differ, and throw-vs-no-match would leak the configured secret's length.
function bootstrapSecretMatches(supplied) {
  const expected = configuredBootstrapSecret();
  if (!expected) return { configured: false, matches: false };
  if (!supplied) return { configured: true, matches: false };

  const a = crypto.createHash('sha256').update(String(supplied)).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return { configured: true, matches: crypto.timingSafeEqual(a, b) };
}

router.post('/bootstrap', limiters.strict, async (req, res) => {
  try {
    const { configured, matches } = bootstrapSecretMatches(req.get(BOOTSTRAP_SECRET_HEADER));
    if (!configured) {
      // 404 rather than 403: a deployment that never enabled bootstrap should
      // not advertise that a privileged route is here waiting for a key.
      return res.status(404).json({ ok: false, error: 'not found' });
    }
    if (!matches) {
      await AuditLog.create({ action: 'admin_bootstrap_denied', actor: req.body?.email || 'unknown', details: 'bootstrap key missing or invalid', outcome: 'failure' }).catch(() => null);
      return res.status(403).json({ ok: false, error: 'invalid bootstrap key' });
    }

    const adminExists = await User.findOne({ role: { $in: ['admin', 'superadmin'] } });
    if (adminExists) {
      return res.status(403).json({ ok: false, error: 'Admin already exists. Use normal admin auth to manage users.' });
    }

    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ ok: false, error: 'email and password are required' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
      return res.status(400).json({ ok: false, error: 'email is not valid' });
    }
    if (String(password).length < MIN_BOOTSTRAP_PASSWORD_LENGTH) {
      return res.status(400).json({ ok: false, error: `password must be at least ${MIN_BOOTSTRAP_PASSWORD_LENGTH} characters` });
    }

    // Create-only: never touch an existing user document. An
    // updateOne(..., {upsert: true}) keyed on email would promote whoever
    // registered that address the first time this endpoint's precondition
    // (zero admins in the DB) happens to hold, with no verification that the
    // caller controls the address. The unique index on email_blind still
    // covers the race — the duplicate key is reported as 409 in the catch
    // below. email is encrypted at rest, so the lookup uses the blind index.
    const existingUser = await User.findOne({ email_blind: blindIndex(email.toLowerCase().trim()) });
    if (existingUser) {
      return res.status(409).json({ ok: false, error: 'An account with this email already exists. Bootstrap only creates a brand-new superadmin account.' });
    }

    const bcrypt = require('bcryptjs');
    const hashedPassword = await bcrypt.hash(password, 12);

    // Admin/superadmin accounts are pre-verified (kycLevel: 2) — they
    // manage KYC for other users, so showing them an "Under Review" banner
    // would be confusing and incorrect.
    //
    // User.create rather than the updateOne({...}, {$setOnInsert}, {upsert})
    // the audit patch proposed: this schema encrypts email at rest in a
    // pre('save') hook and derives email_blind there too, so a raw driver
    // write would store plaintext with no blind index and break every
    // email-based lookup. The remaining check-then-create window is between
    // two callers that already hold the bootstrap secret, and a same-email
    // collision in that window is caught as E11000 below.
    const user = await User.create({ email, password: hashedPassword, role: 'superadmin', kycLevel: 2 });
    const publicUser = user.toObject();
    delete publicUser.password;

    await AuditLog.create({ action: 'admin_bootstrap', actor: email, details: 'First superadmin created via bootstrap', outcome: 'success' });
    // Hash-chained ledger too — bootstrap is THE most privileged action in
    // the system (mints a superadmin) and must be permanently evidenced.
    // Only the sha256 of {email} lands in the chain; no PII stored.
    appendAuditEvent({ id: String(user._id), role: 'superadmin' }, 'admin_bootstrap', `user:${user._id}`, { email });

    return res.json({ ok: true, user: publicUser, message: 'Superadmin created successfully' });
  } catch (err) {
    // Two bootstraps racing on the same email hit the unique index on
    // email_blind — report the conflict, not a 500.
    if (err && err.code === 11000) {
      return res.status(409).json({ ok: false, error: 'An account with this email already exists.' });
    }
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// All admin routes require admin authentication
router.use(requireAdmin);

// ============ AUDIT LOGGING ============
async function auditLog(action, actor, details, outcome = 'success') {
  try {
    // actor is usually req.user, whose email is encrypted at rest — decrypt
    // before recording, otherwise every audit entry stores ciphertext.
    const actorEmail = actor && typeof actor === 'object' && actor.email
      ? User.decryptUserPii(actor).email
      : null;
    await AuditLog.create({ action, actor: actorEmail || actor?.toString?.() || 'system', details, outcome });
  } catch (e) {
    logger.error('adminPanel', 'audit log failed', e);
  }
}

// ============ TAMPER-EVIDENT CHAIN AUDIT ============
// appendAuditEvent is internally non-fatal (logs, never throws) and
// serialized (module-level queue), so calling it fire-and-forget keeps the
// hash-chain order exact without adding a DB round-trip to the response
// path. Distinct `admin_*` action names per privileged mutation.
function chainAudit(req, action, target, payload) {
  const u = req.user || {};
  const actor = { id: String(u._id || u.id || 'anonymous'), role: String(u.role || (u.email ? 'admin' : 'system')) };
  return appendAuditEvent(actor, action, target, payload);
}

// ============ DASHBOARD ============
// Dashboard aggregates every category's KPIs, so only superadmins see it.
// Category admins get a single-category view inside their own window.
router.get('/dashboard', requireSuperAdmin, async (req, res) => {
  try {
    const [
      totalUsers,
      adminCount,
      pendingValidators,
      activeValidators,
      pendingSubmissions,
      totalCampaigns,
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ role: { $in: ['admin', 'superadmin'] } }),
      ValidatorApplication.countDocuments({ status: 'pending' }),
      ValidatorApplication.countDocuments({ status: 'approved', isActiveValidator: true }),
      TaskSubmission.countDocuments({ status: 'manual_review' }),
      Campaign.countDocuments(),
    ]);
    // email is encrypted at rest — decrypt for admin display after .lean()
    const rawRecentUsers = await User.find().sort({ createdAt: -1 }).limit(5).select('email role createdAt banned').lean();
    const recentUsers = rawRecentUsers.map((u) => ({ ...u, email: u.email ? decryptField(u.email) : u.email }));
    const bannedUsers = await User.countDocuments({ banned: true });

    const stats = {
      users: { total: totalUsers, admins: adminCount, banned: bannedUsers },
      validators: { pending: pendingValidators, active: activeValidators },
      mining: { pendingSubmissions, totalCampaigns },
      recentUsers,
    };

    await auditLog('dashboard_view', req.user, 'Admin viewed dashboard');
    return res.json({ ok: true, stats });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ USER MANAGEMENT ============
function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

router.get('/users', requireCategory('users'), async (req, res) => {
  try {
    const { page = 0, limit = 50, search, role, banned } = req.query;
    const query = {};
    // Email is encrypted at rest — search by exact-match blind index (regex
    // on ciphertext is meaningless). Also search username (not encrypted)
    // with regex for substring matching, since username is the non-sensitive
    // display name.
    if (search) {
      const escaped = escapeRegex(search);
      query.$or = [
        { email_blind: blindIndex(search.toLowerCase().trim()) },
        { username: { $regex: escaped, $options: 'i' } },
      ];
    }
    if (role) query.role = role;
    if (banned !== undefined) query.banned = banned === 'true';

    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;

    const [rawUsers, total] = await Promise.all([
      User.find(query).select('-password').sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean(),
      User.countDocuments(query),
    ]);
    // email is encrypted at rest — decrypt for admin display
    const users = rawUsers.map((u) => ({ ...u, email: u.email ? decryptField(u.email) : u.email }));

    // Bulk PII read (email + profile fields for up to 200 users at once) —
    // an admin browsing/searching every user is exactly the kind of
    // reconnaissance-style access a compliance audit trail should capture,
    // same as the KYC bulk read below.
    await auditLog('users_search', req.user, { search: search || null, role: role || null, resultCount: users.length });
    return res.json({ ok: true, users, total, page: Number(page) || 0, limit: safeLimit });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get('/users/:id', requireCategory('users'), async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-password').lean();
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    // email is encrypted at rest — decrypt for the audit log and admin response
    user.email = user.email ? decryptField(user.email) : user.email;
    await auditLog('user_view', req.user, { targetUserId: req.params.id, email: user.email });
    return res.json({ ok: true, user });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.put('/users/:id/role', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const { role } = req.body;
    if (!['user', 'admin', 'superadmin'].includes(role)) {
      return res.status(400).json({ ok: false, error: 'invalid role' });
    }

    const existing = await User.findById(req.params.id).select('role');
    if (!existing) return res.status(404).json({ ok: false, error: 'user not found' });
    // A superadmin's role is permanent — it can never be changed to
    // something else through this endpoint, by anyone, including another
    // superadmin. Prevents accidental or malicious demotion of the account
    // that ultimately controls role assignment for everyone else.
    if (existing.role === 'superadmin' && role !== 'superadmin') {
      return res.status(403).json({ ok: false, error: 'A superadmin account\'s role cannot be changed' });
    }

    const user = await User.findByIdAndUpdate(req.params.id, { $set: { role } }, { new: true }).select('-password');
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    await invalidateCachedUser(req.params.id);

    await auditLog('user_role_change', req.user, { targetUserId: req.params.id, newRole: role });
    chainAudit(req, 'admin_user_role_change', `user:${req.params.id}`, { newRole: role });
    notify(user._id, { kind: 'system', title: 'Account role updated', body: `Your account role is now ${role}` });
    return res.json({ ok: true, user });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.put('/users/:id/ban', requireCategory('users'), limiters.strict, async (req, res) => {
  try {
    const { banned, reason } = req.body;
    const update = { banned: !!banned };
    if (banned) update.banReason = reason || 'Banned by admin';
    else update.banReason = '';

    const user = await User.findByIdAndUpdate(req.params.id, { $set: update }, { new: true }).select('-password');
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    await invalidateCachedUser(req.params.id);

    await auditLog('user_ban', req.user, { targetUserId: req.params.id, banned: !!banned, reason });
    chainAudit(req, 'admin_user_ban', `user:${req.params.id}`, { banned: !!banned, reason: reason || null });
    notify(user._id, {
      kind: 'system',
      title: banned ? 'Account banned' : 'Account unbanned',
      body: banned ? (reason || 'Your account has been banned by an admin') : 'Your account is active again',
    });
    return res.json({ ok: true, user });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.delete('/users/:id', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const user = await User.findByIdAndDelete(req.params.id).select('-password');
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    await invalidateCachedUser(req.params.id);

    // email is encrypted at rest — decrypt for the audit log
    const decryptedEmail = user.email ? decryptField(user.email) : user.email;
    await auditLog('user_delete', req.user, { targetUserId: req.params.id, email: decryptedEmail });
    chainAudit(req, 'admin_user_delete', `user:${req.params.id}`, { email: decryptedEmail, role: user.role });
    return res.json({ ok: true, user });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ VALIDATOR MANAGEMENT ============

// Shared with /chain/overview — one shape for every gov proposal the panel
// surfaces, whatever the route that fetched it.
function mapGovProposal(p) {
  return {
    id: p.id,
    status: p.status,
    title: p.title || p.messages?.[0]?.value?.title || null,
    submitTime: p.submit_time || null,
    votingEndTime: p.voting_end_time || null,
    finalTallyResult: p.final_tally_result || null,
  };
}

// One aggregated read for the Validator window: the real on-chain validator
// set and x/gov proposals live on the chain, applications and the mines
// reviewer pool live in Mongo. nodeMode distinguishes applicants who bonded
// their own validator (their validatorAddress appears in the staking set)
// from applicants who only delegated stake to someone else's operator.
router.get('/validators/panel', requireCategory('validator'), async (req, res) => {
  const axios = require('axios');
  try {
    const chainRest = (process.env.CHAIN_REST || 'http://localhost:1317').replace(/\/$/, '');
    const { byKey } = await allowedValidatorMap();

    const [valsRes, propsRes, apps, reviewers] = await Promise.all([
      axios.get(`${chainRest}/cosmos/staking/v1beta1/validators?pagination.limit=200`, { timeout: 6000 }).catch(() => null),
      axios.get(`${chainRest}/cosmos/gov/v1/proposals`, { timeout: 6000 }).catch(() => null),
      ValidatorApplication.find({}).sort({ submittedAt: -1 }).limit(200).lean(),
      MinesReviewer.find({}).sort({ mining_reputation: -1 }).limit(100).lean(),
    ]);

    const activeSet = new Set((valsRes?.data?.validators || []).map((v) => v.operator_address));
    const chainValidators = (valsRes?.data?.validators || []).map((v) => ({
      moniker: v.description?.moniker || 'Unknown',
      operatorAddress: v.operator_address || '',
      consensusAddress: v.consensus_pubkey?.key || '',
      status: v.status || '',
      tokens: v.tokens || '0',
      delegatorShares: v.delegator_shares || '0',
      commission: v.commission?.commission_rates?.rate || '0',
      commissionMaxRate: v.commission?.commission_rates?.max_rate || '0',
      jailed: !!v.jailed,
      minSelfDelegation: v.min_self_delegation || '0',
    }));

    // One delegations probe per application with no validatorAddress: an
    // applicant who delegated stake to another operator shows up here, which
    // is the "delegated instead of running a node" answer. Failures read as 0
    // so a dead REST endpoint cannot hide the rest of the panel.
    const delegationCounts = new Map();
    await Promise.all(apps
      .filter((a) => !a.validatorAddress && a.applicantAddress)
      .map(async (a) => {
        const r = await axios.get(`${chainRest}/cosmos/staking/v1beta1/delegations/${encodeURIComponent(a.applicantAddress)}`, { timeout: 4000 }).catch(() => null);
        delegationCounts.set(a.applicantAddress, (r?.data?.delegation_responses || []).length);
      }));

    const applications = apps.map((a) => {
      const bonded = a.validatorAddress ? activeSet.has(a.validatorAddress) : false;
      const delegations = delegationCounts.get(a.applicantAddress) || 0;
      const nodeMode = bonded
        ? 'own-node'
        : a.validatorAddress ? 'own-node (not bonded)'
          : delegations > 0 ? 'delegated' : 'no chain footprint';
      return { ...a, onChainBonded: bonded, delegationsCount: delegations, nodeMode };
    });

    const proposals = (propsRes?.data?.proposals || []).map(mapGovProposal);

    const reviewersOut = reviewers.map((r) => ({
      moniker: r.moniker || byKey.get(String(r.validator_id))?.moniker || 'Unknown',
      email: r.email || '',
      stakedAmount: r.stakedAmount || 0,
      stakeStatus: r.stakeStatus || 'unstaked',
      totalSlashed: r.totalSlashed || 0,
      missedVoteStreak: r.missedVoteStreak || 0,
      tasksAssigned: r.tasks_assigned || 0,
      tasksVoted: r.tasks_voted || 0,
      tasksApproved: r.tasks_approved || 0,
      tasksRejected: r.tasks_rejected || 0,
      approvalRate: r.approval_rate || 0,
      responseRate: r.response_rate || 0,
      miningReputation: r.mining_reputation || 50,
      totalEarnings: r.total_earnings || 0,
      lastVoteAt: r.last_vote_at || null,
      lastAssignedAt: r.last_assigned_at || null,
      approvedApplication: byKey.has(String(r.validator_id)),
    }));

    return res.json({
      ok: true,
      chainValidators,
      proposals,
      applications,
      reviewers: reviewersOut,
      chainReachable: valsRes !== null,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get(['/validators/applications', '/reviewers/proposals'], requireCategory('validator'), async (req, res) => {
  try {
    const { status, page = 0, limit = 50 } = req.query;
    const query = {};
    if (status) query.status = status;

    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;

    const [applications, total] = await Promise.all([
      ValidatorApplication.find(query).sort({ submittedAt: -1 }).skip(skip).limit(safeLimit).lean(),
      ValidatorApplication.countDocuments(query),
    ]);

    return res.json({ ok: true, applications, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/validators/applications/:id/review', requireCategory('validator'), limiters.strict, async (req, res) => {
  try {
    const { action, notes } = req.body;
    if (!['approved', 'rejected'].includes(action)) {
      return res.status(400).json({ ok: false, error: 'action must be approved or rejected' });
    }

    const application = await ValidatorApplication.findById(req.params.id);
    if (!application) return res.status(404).json({ ok: false, error: 'application not found' });

    application.status = action;
    application.reviewedAt = new Date();
    application.reviewer = User.decryptUserPii(req.user).email;
    application.reviewNotes = notes || '';
    // isActiveValidator only grants mines task-review eligibility (see the
    // field comment in models/ValidatorApplication.js) — it has no effect
    // on, and isn't evidence of, real on-chain validator bonding.
    if (action === 'approved') application.isActiveValidator = true;

    await application.save();

    await auditLog('validator_review', req.user, { applicationId: req.params.id, action, applicantAddress: application.applicantAddress });
    chainAudit(req, 'admin_validator_review', `validatorApplication:${req.params.id}`, { action, applicantAddress: application.applicantAddress });
    return res.json({ ok: true, application });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Accept a pending reviewer proposal (a ValidatorApplication) so the applicant
// holds the approval half of the review-eligibility rule — they can then stake
// MLPTS on /api/task-assignment/reviewer/stake to complete the other half.
// Kept alongside the generic review route rather than replacing it: this is the
// one-way "accept to become a reviewer" action the admin UI and API consumers
// asked for, while /review still handles both decisions.
router.post(
  ['/reviewers/proposals/:id/accept', '/validators/applications/:id/accept'],
  requireCategory('validator'),
  limiters.strict,
  async (req, res) => {
    try {
      if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ ok: false, error: 'invalid proposal id' });
      }

      const application = await ValidatorApplication.findById(req.params.id);
      if (!application) return res.status(404).json({ ok: false, error: 'reviewer proposal not found' });

      if (application.status === 'rejected') {
        return res.status(409).json({
          ok: false,
          code: 'proposal_rejected',
          error: 'This reviewer proposal was already rejected; ask the applicant to submit a new application.',
        });
      }

      if (application.status === 'approved' && application.isActiveValidator) {
        return res.json({
          ok: true,
          accepted: true,
          alreadyAccepted: true,
          application,
          next_step: 'The applicant is approved for a reviewer seat and can now stake MLPTS to activate review duties.',
        });
      }

      application.status = 'approved';
      application.isActiveValidator = true;
      application.reviewedAt = new Date();
      application.reviewer = User.decryptUserPii(req.user).email;
      application.reviewNotes = typeof req.body?.notes === 'string' ? req.body.notes.trim() : '';

      await application.save();

      await auditLog('reviewer_proposal_accept', req.user, {
        applicationId: req.params.id,
        applicantAddress: application.applicantAddress,
      });
      chainAudit(req, 'admin_reviewer_proposal_accept', `validatorApplication:${req.params.id}`, {
        applicantAddress: application.applicantAddress,
      });

      if (application.userId) {
        try {
          const applicant = await User.findById(application.userId).lean();
          if (applicant) {
            await notifyUser(applicant, {
              kind: 'system',
              title: 'Reviewer proposal accepted',
              body: 'Your reviewer proposal was accepted. Stake MLPTS on the Proof Reviewer page to activate your seat.',
            });
          }
        } catch (notifyErr) {
          logger.warn('adminPanel', 'reviewer proposal notification failed', notifyErr);
        }
      }

      return res.json({
        ok: true,
        accepted: true,
        alreadyAccepted: false,
        application,
        next_step: 'The applicant is approved for a reviewer seat and can now stake MLPTS to activate review duties.',
      });
    } catch (err) {
      if (respondDriverError(res, err)) return;
      logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
      return res.status(500).json({ ok: false, error: 'internal error' });
    }
  }
);

// ============ KYC REVIEW ============
router.get('/kyc/pending', requireCategory('kyc'), async (req, res) => {
  try {
    const { page = 0, limit = 50 } = req.query;
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;
    const query = { status: { $in: ['pending', 'review'] } };

    const [rawSubmissions, total] = await Promise.all([
      KYC.find(query)
        .populate('userId', 'email username')
        .sort({ submittedAt: 1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      KYC.countDocuments(query),
    ]);

    // .lean() returns plain objects, bypassing the model's decryption
    // helper's usual toObject() path — decrypt idNumber/phoneNumber/
    // address/city/postalCode explicitly before this reaches an admin.
    const submissions = rawSubmissions.map((s) => KYC.decryptKycPii(s));

    // Bulk read of full KYC PII (name, DOB, nationality, ID number, address,
    // income, PEP status) for every pending applicant — this is exactly the
    // kind of access a compliance audit trail needs to capture, not just
    // approve/reject decisions.
    await auditLog('kyc_pending_view', req.user, { resultCount: submissions.length });
    return res.json({ ok: true, submissions, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Reviewed KYC decisions (approved/rejected) — the "history" side of the
// KYC/AML window. Pending list above only shows status pending/review, so
// without this endpoint an admin can never see what was already decided,
// by whom, or with what note/screenshot proof.
router.get('/kyc/reviewed', requireCategory('kyc'), async (req, res) => {
  try {
    const { page = 0, limit = 25 } = req.query;
    const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;
    const query = { status: { $in: ['approved', 'rejected'] } };

    const [rawSubmissions, total] = await Promise.all([
      KYC.find(query)
        .populate('userId', 'email username')
        .populate('reviewedBy', 'email username')
        .sort({ reviewedAt: -1, submittedAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      KYC.countDocuments(query),
    ]);

    const submissions = rawSubmissions.map((s) => KYC.decryptKycPii(s));
    await auditLog('kyc_reviewed_view', req.user, { resultCount: submissions.length });
    return res.json({ ok: true, submissions, total, page: Number(page) || 0, limit: safeLimit });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Minimal identity detail for the KYC window's "who is this applicant"
// expansion. Scoped to requireCategory('kyc') — the full /users/:id view
// stays behind the users category, this returns only what a KYC reviewer
// needs (account status, kycLevel, latest decisions) without exposing
// balances or unrelated profile data.
router.get('/kyc/user/:userId', requireCategory('kyc'), async (req, res) => {
  try {
    const user = await User.findById(req.params.userId)
      .select('email username role kycLevel banned createdAt lastSeenAt')
      .lean();
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });

    const [kycRecords, amlRecords] = await Promise.all([
      KYC.find({ userId: user._id }).select('status submittedAt reviewedAt riskLevel idType').sort({ submittedAt: -1 }).lean(),
      WithdrawalAmlReview.find({ userId: user._id }).select('status submittedAt reviewedAt').sort({ submittedAt: -1 }).lean(),
    ]);

    await auditLog('kyc_user_view', req.user, { targetUserId: String(user._id) });
    return res.json({
      ok: true,
      user: {
        _id: user._id,
        email: user.email ? decryptField(user.email) : null,
        username: user.username || null,
        role: user.role,
        kycLevel: user.kycLevel,
        banned: !!user.banned,
        createdAt: user.createdAt,
      },
      kyc: { total: kycRecords.length, latest: kycRecords[0] || null, history: kycRecords },
      aml: { total: amlRecords.length, pending: amlRecords.filter((r) => r.status === 'pending').length },
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/kyc/:id/review', requireCategory('kyc'), limiters.strict, async (req, res) => {
  try {
    const { action, notes } = req.body;
    if (!['approved', 'rejected'].includes(action)) {
      return res.status(400).json({ ok: false, error: 'action must be approved or rejected' });
    }

    const kyc = await KYC.findById(req.params.id);
    if (!kyc) return res.status(404).json({ ok: false, error: 'KYC submission not found' });

    kyc.status = action;
    kyc.reviewedAt = new Date();
    kyc.reviewedBy = req.user._id;
    kyc.notes = notes || '';
    await kyc.save();

    if (action === 'approved') {
      await User.findByIdAndUpdate(kyc.userId, { kycLevel: 2 });
      // Now that this account is verified, pay their referrer — exactly once,
      // and only now (services/referralRewards.js). Best-effort: a failed
      // payout must not fail the approval, so the service logs and swallows.
      await creditReferrerForVerifiedKyc(kyc.userId);
      // Template security.kyc_approved requires `kyc_level` — passing only
      // kycId made dispatchEvent reject the event ("Missing required
      // fields") so users were never told their KYC passed.
      activityEvents.emitKycApproved(String(kyc.userId), {
        kyc_level: 'Level 2',
        kycId: String(kyc._id),
        referenceId: String(kyc._id),
      }).catch((err) => logger.warn('adminPanel', 'KYC approval notification dispatch failed', { error: err.message }));
    } else {
      // Template security.kyc_rejected requires `user_safe_reason` — a
      // sanitized, user-presentable version of the admin notes, never the
      // raw internal note.
      activityEvents.emitKycRejected(String(kyc.userId), {
        user_safe_reason: activityEvents.userSafeReason(notes),
        kycId: String(kyc._id),
        referenceId: String(kyc._id),
      }).catch((err) => logger.warn('adminPanel', 'KYC rejection notification dispatch failed', { error: err.message }));
    }

    await auditLog('kyc_review', req.user, { kycId: req.params.id, action, applicantId: String(kyc.userId) });
    chainAudit(req, 'admin_kyc_review', `kyc:${req.params.id}`, { action, applicantId: String(kyc.userId) });
    return res.json({ ok: true, kyc });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ AML REVIEW ============
router.get('/aml-reviews/pending', requireCategory('kyc'), async (req, res) => {
  try {
    const { page = 0, limit = 50 } = req.query;
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;
    const query = { status: 'pending' };

    const [rawReviews, total] = await Promise.all([
      WithdrawalAmlReview.find(query)
        .populate('userId', 'email username')
        .sort({ submittedAt: 1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      WithdrawalAmlReview.countDocuments(query),
    ]);

    // .lean() bypasses the model's decrypt helper — decrypt the encrypted
    // narrative field explicitly before it reaches an admin, same pattern
    // as the KYC pending list above.
    const reviews = rawReviews.map((r) => WithdrawalAmlReview.decryptAmlPii(r));

    await auditLog('aml_pending_view', req.user, { resultCount: reviews.length });
    return res.json({ ok: true, reviews, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Reviewed AML decisions — companion to /aml-reviews/pending, same
// rationale as /kyc/reviewed: admins need the decision history, not just
// the queue.
router.get('/aml-reviews/reviewed', requireCategory('kyc'), async (req, res) => {
  try {
    const { page = 0, limit = 25 } = req.query;
    const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;
    const query = { status: { $in: ['approved', 'rejected'] } };

    const [rawReviews, total] = await Promise.all([
      WithdrawalAmlReview.find(query)
        .populate('userId', 'email username')
        .populate('reviewedBy', 'email username')
        .sort({ reviewedAt: -1, submittedAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      WithdrawalAmlReview.countDocuments(query),
    ]);

    const reviews = rawReviews.map((r) => WithdrawalAmlReview.decryptAmlPii(r));
    await auditLog('aml_reviewed_view', req.user, { resultCount: reviews.length });
    return res.json({ ok: true, reviews, total, page: Number(page) || 0, limit: safeLimit });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/aml-reviews/:id/review', requireCategory('kyc'), limiters.strict, async (req, res) => {
  try {
    const { action, notes } = req.body;
    if (!['approved', 'rejected'].includes(action)) {
      return res.status(400).json({ ok: false, error: 'action must be approved or rejected' });
    }

    const review = await WithdrawalAmlReview.findById(req.params.id);
    if (!review) return res.status(404).json({ ok: false, error: 'AML review not found' });

    review.status = action;
    review.reviewedAt = new Date();
    review.reviewedBy = req.user._id;
    review.reviewNotes = notes || '';
    await review.save();

    // AML decisions were previously silent — the applicant had to poll the
    // compliance window to find out. security.compliance_alert requires
    // alert_type + required_action; the user-facing action text is built
    // server-side, the raw admin note only appears (sanitized) for rejections.
    if (review.userId) {
      activityEvents.emitComplianceAlert(String(review.userId), {
        alert_type: 'Withdrawal AML review',
        required_action: action === 'approved'
          ? 'Enhanced due diligence cleared — you can proceed with your withdrawal.'
          : activityEvents.userSafeReason(notes, 'Additional documentation or clarification is required before this withdrawal can proceed. You may resubmit from the compliance window.'),
        referenceId: String(review._id),
      }).catch((err) => logger.warn('adminPanel', 'AML decision notification dispatch failed', { error: err.message }));
    }

    await auditLog('aml_review', req.user, { reviewId: req.params.id, action, userId: String(review.userId) });
    chainAudit(req, 'admin_aml_review', `amlReview:${req.params.id}`, { action, userId: String(review.userId) });
    return res.json({ ok: true, review: WithdrawalAmlReview.decryptAmlPii(review) });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ STRUCTURING FLAGS ============
// Treasury AND KYC/AML categories both need these: the flags are raised
// from withdrawal activity (treasury's domain) but acknowledged as part of
// the AML compliance flow (kyc's window). requireAnyCategory keeps the
// other categories out.
router.get('/structuring-flags', requireAnyCategory(['treasury', 'kyc']), async (req, res) => {
  try {
    const { acknowledged, page = 0, limit = 50 } = req.query;
    const query = {};
    if (acknowledged !== undefined) query.acknowledged = acknowledged === 'true';

    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;

    const [flags, total] = await Promise.all([
      WithdrawalStructuringFlag.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      WithdrawalStructuringFlag.countDocuments(query),
    ]);

    return res.json({ ok: true, flags, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/structuring-flags/:id/acknowledge', requireAnyCategory(['treasury', 'kyc']), limiters.strict, async (req, res) => {
  try {
    const flag = await WithdrawalStructuringFlag.findById(req.params.id);
    if (!flag) return res.status(404).json({ ok: false, error: 'Structuring flag not found' });
    if (flag.acknowledged) {
      return res.status(409).json({ ok: false, error: 'This flag has already been acknowledged' });
    }

    flag.acknowledged = true;
    flag.acknowledgedBy = req.user._id;
    flag.acknowledgedAt = new Date();
    await flag.save();

    await auditLog('structuring_flag_acknowledge', req.user, { flagId: req.params.id, walletAddress: flag.walletAddress });
    chainAudit(req, 'admin_structuring_flag_acknowledge', `structuringFlag:${req.params.id}`, { walletAddress: flag.walletAddress });
    return res.json({ ok: true, flag });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ TREASURY MANAGEMENT ============
router.get('/treasury/policies', requireCategory('treasury'), async (_req, res) => {
  try {
    const policies = await BurnPolicy.find({}).lean();
    return res.json({ ok: true, policies });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

router.post('/treasury/policies', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const { activity, burnPercentage, description, enabled } = req.body;
    if (!activity || typeof burnPercentage !== 'number') {
      return res.status(400).json({ error: 'activity and burnPercentage are required' });
    }
    const policy = await BurnPolicy.findOneAndUpdate(
      { activity },
      { burnPercentage, description: description || '', enabled: typeof enabled === 'boolean' ? enabled : true, updatedAt: new Date() },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    await auditLog('treasury_policy_update', req.user, { activity, burnPercentage });
    chainAudit(req, 'admin_treasury_policy_update', `burnPolicy:${activity}`, { activity, burnPercentage, enabled: policy.enabled });
    return res.json({ ok: true, policy });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

router.delete('/treasury/policies/:activity', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const result = await BurnPolicy.deleteOne({ activity: req.params.activity });
    await auditLog('treasury_policy_delete', req.user, { activity: req.params.activity });
    chainAudit(req, 'admin_treasury_policy_delete', `burnPolicy:${req.params.activity}`, { deleted: result.deletedCount === 1 });
    return res.json({ ok: true, deleted: result.deletedCount === 1 });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

router.get('/treasury/dynamic-thresholds', requireCategory('treasury'), async (_req, res) => {
  try {
    const thresholds = await DynamicBurnThreshold.find({}).sort({ activity: 1, supplyThreshold: -1 }).lean();
    return res.json({ ok: true, thresholds });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

router.post('/treasury/dynamic-thresholds', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const { activity, supplyThreshold, burnPercentage, order, enabled } = req.body;
    if (!activity || typeof supplyThreshold !== 'number' || typeof burnPercentage !== 'number') {
      return res.status(400).json({ error: 'activity, supplyThreshold, and burnPercentage are required' });
    }
    const threshold = await DynamicBurnThreshold.findOneAndUpdate(
      { activity, supplyThreshold },
      { burnPercentage, order: typeof order === 'number' ? order : 0, enabled: typeof enabled === 'boolean' ? enabled : true },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    await auditLog('treasury_threshold_update', req.user, { activity, supplyThreshold, burnPercentage });
    chainAudit(req, 'admin_treasury_threshold_update', `dynamicBurnThreshold:${activity}:${supplyThreshold}`, { activity, supplyThreshold, burnPercentage });
    return res.json({ ok: true, threshold });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

router.delete('/treasury/dynamic-thresholds/:id', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const result = await DynamicBurnThreshold.deleteOne({ _id: req.params.id });
    await auditLog('treasury_threshold_delete', req.user, { id: req.params.id });
    chainAudit(req, 'admin_treasury_threshold_delete', `dynamicBurnThreshold:${req.params.id}`, { deleted: result.deletedCount === 1 });
    return res.json({ ok: true, deleted: result.deletedCount === 1 });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

router.get('/treasury/burn-backlog', requireCategory('treasury'), async (req, res) => {
  // Required here rather than at the top of the file: burnBacklogService pulls
  // in burnTxBuilder and @cosmjs, and loading that into every consumer of this
  // router — including the several Jest suites that mount it without a cosmjs
  // mock — is a needless dependency for a route only an operator ever calls.
  const { getBurnBacklog } = require('../services/burnBacklogService');
  try {
    const backlog = await getBurnBacklog({ limit: req.query.limit });
    return res.json({ ok: true, ...backlog });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

// Destroying supply is a deliberate act, so this is manual-only and dry-run by
// default: a POST with an empty body reports the plan and changes nothing,
// apply:true executes it. Nothing schedules this call — in particular it is not
// wired into a cron, because an automatic supply reduction is not something a
// background job should ever decide to do.
router.post('/treasury/burn-backlog/replay', requireSuperAdmin, requireCategory('treasury'), limiters.strict, async (req, res) => {
  const { replayBurnBacklog } = require('../services/burnBacklogService');
  const apply = req.body && req.body.apply === true;
  try {
    const outcome = await replayBurnBacklog({ apply, limit: req.body?.limit, actor: req.user?.email || String(req.user?._id || 'unknown') });
    if (apply) {
      await auditLog('treasury_burn_backlog_replay', req.user, { burned: outcome.burned, mlcnsBurned: outcome.mlcnsBurned, remaining: outcome.remaining });
      chainAudit(req, 'admin_treasury_burn_replay', 'burnBacklog', { burned: outcome.burned, mlcnsBurned: outcome.mlcnsBurned, signingKeySource: outcome.signingKeySource });
    }
    return res.json({ ok: true, ...outcome });
  } catch (err) {
    if (err.code === 'burn_replay_in_progress') return res.status(409).json({ error: err.message });
    if (err.code === 'operator_key_unavailable') {
      return res.status(503).json({ error: err.message, hint: 'configure Vault (VAULT_ADDR + VAULT_ROLE_ID/VAULT_SECRET_ID) or OPERATOR_MNEMONIC for this process' });
    }
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

router.get('/treasury/ledger', requireCategory('treasury'), async (req, res) => {
  try {
    const { activity, direction, limit = 100 } = req.query;
    const query = {};
    if (activity) query.activity = activity;
    if (direction) query.direction = direction;

    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    const entries = await TreasuryLedger.find(query).sort({ createdAt: -1 }).limit(safeLimit).lean();
    return res.json({ ok: true, entries });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ error: 'internal error' });
  }
});

// --- treasury deposits & payouts --------------------------------------------
// The TreasuryLedger enum is written only by the burn services, so "inflow"
// summed from it is always 0 — that is why the old metrics response reported
// an empty treasury while the platform took in real M-Pesa money. Deposits
// and payouts are therefore read from the same authoritative documents the
// payout gates use (see the import comment and services/poolReserveService.js):
//   deposits   = MallcoinPurchase 'credited' + mallpoints_purchase journal
//                rows + paid badge fees (badge fees are treasury receipts,
//                though poolReserveService keeps them out of the liquidity pool)
//   payouts    = WithdrawalRequest 'completed' — money that actually left
//   committed  = WithdrawalRequest 'payout_initiated' — promised, not settled
// All windows and series are UTC so a bucket boundary is the same instant no
// matter where this process runs; every window carries its exact `since`.

const TREASURY_BADGE_PAID_STATUSES = ['confirmed', 'awaiting_admin', 'processing', 'issued'];
const TREASURY_WINDOW_KEYS = ['day', 'week', 'month', 'year'];

function treasuryRound(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function treasuryWindowStarts(now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const week = new Date(day);
  week.setUTCDate(week.getUTCDate() - ((week.getUTCDay() + 6) % 7));
  return {
    day,
    week,
    month: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
    year: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)),
  };
}

function treasurySeriesSince(granularity, periods, now = new Date()) {
  if (granularity === 'day') {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    start.setUTCDate(start.getUTCDate() - (periods - 1));
    return start;
  }
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (periods - 1), 1));
}

function treasurySeriesKeys(granularity, periods, now = new Date()) {
  const keys = [];
  if (granularity === 'day') {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    for (let i = periods - 1; i >= 0; i -= 1) {
      const d = new Date(start);
      d.setUTCDate(d.getUTCDate() - i);
      keys.push(d.toISOString().slice(0, 10));
    }
    return keys;
  }
  for (let i = periods - 1; i >= 0; i -= 1) {
    const m = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    keys.push(`${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return keys;
}

// One deposits snapshot over [since, ∞); `since = null` means all time.
// Badges are reported as their own line so including them in the total is a
// visible choice, not something a reader has to discover.
async function treasuryDepositBucket(since) {
  const dateMatch = since ? { createdAt: { $gte: since } } : {};
  const [mlcns, mlpts, badge] = await Promise.all([
    MallcoinPurchase.aggregate([
      { $match: { ...dateMatch, status: 'credited' } },
      { $group: { _id: null, kes: { $sum: '$fiatAmount' }, mlcns: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
    LiquidityPoolActivity.aggregate([
      { $match: { ...dateMatch, flow: 'mallpoints_purchase', status: 'success' } },
      { $group: { _id: null, kes: { $sum: '$fiatAmount' }, count: { $sum: 1 } } },
    ]),
    BadgePurchase.aggregate([
      { $match: { ...dateMatch, status: { $in: TREASURY_BADGE_PAID_STATUSES } } },
      { $group: { _id: null, kes: { $sum: '$fiatAmount' }, count: { $sum: 1 } } },
    ]),
  ]);
  const mallcoinKes = treasuryRound(mlcns[0]?.kes);
  const mallpointsKes = treasuryRound(mlpts[0]?.kes);
  const badgeKes = treasuryRound(badge[0]?.kes);
  return {
    mallcoinKes,
    mallcoinMlcns: treasuryRound(mlcns[0]?.mlcns),
    mallcoinCount: mlcns[0]?.count || 0,
    mallpointsKes,
    mallpointsCount: mlpts[0]?.count || 0,
    badgeKes,
    badgeCount: badge[0]?.count || 0,
    totalKes: treasuryRound(mallcoinKes + mallpointsKes + badgeKes),
  };
}

// WithdrawalRequest rows carry no dedicated completedAt; updatedAt is written
// by the same save() that flips status to 'completed', so it is the settle
// instant. A later post-completion save would move the row to a later bucket —
// it can never double-count or vanish.
async function treasuryWithdrawalBucket(since) {
  const dateMatch = since ? { updatedAt: { $gte: since } } : {};
  const [settled, committed] = await Promise.all([
    WithdrawalRequest.aggregate([
      { $match: { ...dateMatch, status: 'completed' } },
      { $group: { _id: null, kes: { $sum: '$amountKes' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
    ]),
    WithdrawalRequest.aggregate([
      { $match: { ...dateMatch, status: 'payout_initiated' } },
      { $group: { _id: null, kes: { $sum: '$amountKes' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
    ]),
  ]);
  return {
    kes: treasuryRound(settled[0]?.kes),
    mlcns: treasuryRound(settled[0]?.mlcns),
    count: settled[0]?.count || 0,
    committedKes: treasuryRound(committed[0]?.kes),
    committedMlcns: treasuryRound(committed[0]?.mlcns),
    committedCount: committed[0]?.count || 0,
  };
}

async function treasuryWindows() {
  const starts = treasuryWindowStarts();
  const entries = await Promise.all(TREASURY_WINDOW_KEYS.map(async (key) => {
    const [deposits, withdrawals] = await Promise.all([
      treasuryDepositBucket(starts[key]),
      treasuryWithdrawalBucket(starts[key]),
    ]);
    return [key, { since: starts[key].toISOString(), deposits, withdrawals }];
  }));
  return Object.fromEntries(entries);
}

// Per-day (or per-month) series with every period present, zeros included —
// a missing day must read as "nothing happened", not as a hole.
async function treasurySeries(granularity, periods) {
  const since = treasurySeriesSince(granularity, periods);
  const format = granularity === 'day' ? '%Y-%m-%d' : '%Y-%m';
  const [mlcns, mlpts, badge, payouts] = await Promise.all([
    MallcoinPurchase.aggregate([
      { $match: { createdAt: { $gte: since }, status: 'credited' } },
      { $group: { _id: { $dateToString: { format, date: '$createdAt' } }, kes: { $sum: '$fiatAmount' }, mlcns: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
    LiquidityPoolActivity.aggregate([
      { $match: { createdAt: { $gte: since }, flow: 'mallpoints_purchase', status: 'success' } },
      { $group: { _id: { $dateToString: { format, date: '$createdAt' } }, kes: { $sum: '$fiatAmount' }, count: { $sum: 1 } } },
    ]),
    BadgePurchase.aggregate([
      { $match: { createdAt: { $gte: since }, status: { $in: TREASURY_BADGE_PAID_STATUSES } } },
      { $group: { _id: { $dateToString: { format, date: '$createdAt' } }, kes: { $sum: '$fiatAmount' }, count: { $sum: 1 } } },
    ]),
    WithdrawalRequest.aggregate([
      { $match: { updatedAt: { $gte: since }, status: 'completed' } },
      { $group: { _id: { $dateToString: { format, date: '$updatedAt' } }, kes: { $sum: '$amountKes' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
    ]),
  ]);

  const byKey = new Map();
  const rowFor = (key) => {
    let row = byKey.get(key);
    if (!row) {
      row = {
        date: key,
        depositsKes: 0, depositsMlcns: 0, depositsCount: 0,
        mallpointsKes: 0, mallpointsCount: 0,
        badgeKes: 0,
        payoutsKes: 0, payoutsMlcns: 0, payoutsCount: 0,
      };
      byKey.set(key, row);
    }
    return row;
  };
  for (const r of mlcns) {
    const row = rowFor(r._id);
    row.depositsKes = treasuryRound(r.kes);
    row.depositsMlcns = treasuryRound(r.mlcns);
    row.depositsCount = r.count;
  }
  for (const r of mlpts) {
    const row = rowFor(r._id);
    row.mallpointsKes = treasuryRound(r.kes);
    row.mallpointsCount = r.count;
  }
  for (const r of badge) rowFor(r._id).badgeKes = treasuryRound(r.kes);
  for (const r of payouts) {
    const row = rowFor(r._id);
    row.payoutsKes = treasuryRound(r.kes);
    row.payoutsMlcns = treasuryRound(r.mlcns);
    row.payoutsCount = r.count;
  }

  return treasurySeriesKeys(granularity, periods).map(
    (key) => byKey.get(key) || { date: key, depositsKes: 0, depositsMlcns: 0, depositsCount: 0, mallpointsKes: 0, mallpointsCount: 0, badgeKes: 0, payoutsKes: 0, payoutsMlcns: 0, payoutsCount: 0 }
  );
}

router.get('/treasury/metrics', requireCategory('treasury'), async (req, res) => {
  try {
    const [totals, windows, daily, monthly, allTime] = await Promise.all([
      TreasuryLedger.aggregate([
        { $group: { _id: { activity: '$activity', direction: '$direction' }, totalAmount: { $sum: '$amount' }, count: { $sum: 1 } } },
        { $project: { activity: '$_id.activity', direction: '$_id.direction', totalAmount: 1, count: 1, _id: 0 } },
      ]),
      treasuryWindows(),
      treasurySeries('day', 30),
      treasurySeries('month', 12),
      (async () => ({
        deposits: await treasuryDepositBucket(null),
        withdrawals: await treasuryWithdrawalBucket(null),
      }))(),
    ]);
    return res.json({ ok: true, totals, windows, daily, monthly, allTime });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ MINING TASK MANAGEMENT ============
router.get('/mining/campaigns', requireCategory('mining'), async (req, res) => {
  try {
    const { status, page = 0, limit = 50 } = req.query;
    const query = {};
    if (status) query.status = status;

    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;

    const [campaigns, total] = await Promise.all([
      Campaign.find(query).sort({ created_at: -1 }).skip(skip).limit(safeLimit).lean(),
      Campaign.countDocuments(query),
    ]);

    return res.json({ ok: true, campaigns, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get('/mining/submissions/pending', requireCategory('mining'), async (req, res) => {
  try {
    const { page = 0, limit = 50 } = req.query;
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;

    const [submissions, total] = await Promise.all([
      TaskSubmission.find({ status: 'manual_review' }).sort({ created_at: -1 }).skip(skip).limit(safeLimit).lean(),
      TaskSubmission.countDocuments({ status: 'manual_review' }),
    ]);

    return res.json({ ok: true, submissions, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/mining/submissions/:id/approve', requireCategory('mining'), limiters.strict, async (req, res) => {
  try {
    const { rewardAmount } = req.body || {};
    const adminId = req.user?._id || req.user?.id;

    const sub = await TaskSubmission.findById(req.params.id).lean();
    if (!sub) return res.status(404).json({ ok: false, error: 'submission not found' });

    // A settled submission must never pay a second time. The previous version
    // of this route wrote status='auto_approved' and created a WalletTransaction
    // but never checked what was already there, so a double-click (or a second
    // admin with a fresh request) credited the reward again.
    if (MINING_TERMINAL_STATUSES.includes(sub.status)) {
      return res.status(409).json({ ok: false, error: `submission is already ${sub.status} — nothing to pay` });
    }

    // Valid-task enforcement at the payout boundary too: even after a
    // submission passed mines.js's POST /submissions gate, the campaign
    // or its creator could have changed status between submission and
    // approval. Re-check before crediting MLPTS so a banned creator or
    // paused campaign can't keep paying out.
    let finalReward = Number(rewardAmount) || 0;
    if (sub.campaign_id) {
      const campaign = await Campaign.findById(sub.campaign_id).lean();
      if (!campaign) {
        return res.status(400).json({ ok: false, error: 'submission references a campaign that no longer exists' });
      }
      if (campaign.status !== 'active') {
        return res.status(400).json({ ok: false, error: `campaign is ${campaign.status} — cannot approve rewards` });
      }
      const creator = await User.findById(campaign.creator_id).select('banned creator_level role').lean();
      if (!creator) {
        return res.status(400).json({ ok: false, error: 'campaign creator no longer exists' });
      }
      if (creator.banned === true) {
        return res.status(400).json({ ok: false, error: 'campaign creator is banned — cannot approve rewards' });
      }
      // The campaign's own rate is the promised price of a task. The SPA's
      // approve dialog lets an admin type an amount, which used to be the
      // only number ever paid — so a mistyped figure silently over/under-paid
      // against the published campaign. Default to the campaign rate and let
      // an explicit, valid amount override it.
      if (!finalReward) {
        // A campaign document with no usable rate is misconfigured, not free.
        // `Number(undefined) || 0` used to turn that into a 0-MLPTS payout that
        // still marked the submission approved and notified the miner "+0
        // MLPTS". Refuse instead so the admin sets the rate (or sends an
        // explicit rewardAmount) rather than discovering it after the fact.
        // A rate that is genuinely 0 still passes: that is the published price.
        const published = campaign.rate_per_task;
        if (published === undefined || published === null || !Number.isFinite(Number(published))) {
          return res.status(400).json({
            ok: false,
            error: `campaign "${campaign.title}" has no rate_per_task set — approving it would pay 0 MLPTS. Set the campaign rate, or send an explicit rewardAmount.`,
          });
        }
        finalReward = Number(published);
      }
    }
    if (finalReward < 0) finalReward = 0;

    // The claim and the payout share one transaction. Run separately, a
    // failing credit (miner unlinked, dead session) left the row already
    // marked 'auto_approved' while nothing was paid — the admin got a 500,
    // and the retry then answered 409 "nothing was paid", which was no longer
    // true. Inside one transaction a failed payout rolls the status write
    // back too, so the submission stays reviewable and the retry is honest.
    const session = await mongoose.startSession();
    let updated;
    let exhaustedCampaign = null;
    const appealOverturned = sub.appeal && sub.appeal.status === 'open'
      ? {
          'appeal.status': 'overturned',
          'appeal.reviewedAt': new Date(),
          'appeal.reviewedBy': adminId,
          'appeal.decisionNote': 'Submission approved on appeal',
        }
      : {};
    try {
      await session.withTransaction(async () => {
        // Atomic claim: the status filter is part of the update itself, so two
        // approvals racing — or an admin approval racing a reviewer vote —
        // cannot both land; the loser matches no document.
        updated = await TaskSubmission.findOneAndUpdate(
          { _id: req.params.id, status: { $nin: MINING_TERMINAL_STATUSES } },
          { $set: {
            status: 'auto_approved',
            // Closing the voting state is what stops minesReviewService
            // .checkAndResolve() from settling this task a second time (and
            // paying again) when a reviewer votes after an admin already
            // approved it. Leaving it 'assigned'/'voting' was the
            // double-payout path.
            assignment_status: 'approved',
            completed_at: new Date().toISOString(),
            reward_amount: finalReward,
            reviewedBy: adminId,
            ...appealOverturned,
          } },
          { new: true, session }
        ).lean();
        if (!updated) {
          const settled = new Error('already settled');
          settled.alreadySettled = true;
          throw settled;
        }

        // The reward has to actually reach the miner's balance. WalletTransaction
        // is a ledger record, not a credit: nothing reads it to update
        // User.mlpts_balance, so the previous version of this route left the
        // miner's Mines earnings and wallet view at zero while claiming the
        // reward was paid. Same transaction shape as routes/mines.js
        // /submissions/:id/approve and minesReviewService.settle().
        if (finalReward > 0) {
          const miner = await User.findById(sub.miner_id).session(session);
          if (!miner) throw new Error('miner user not found during transaction');

          // GATE 61.1: Wallet-first enforcement — no reward to a linked-less account.
          requireWalletAddress(miner, { userId: sub.miner_id, flow: 'mining_approval' });

          await WalletTransaction.create([{
            user_id: sub.miner_id,
            type: 'credit',
            amount: finalReward,
            currency: sub.reward_currency || 'MLPTS',
            description: 'Task reward approved by admin',
          }], { session });

          await User.findByIdAndUpdate(sub.miner_id, { $inc: { mlpts_balance: finalReward } }).session(session);

          // GATE 61: Synchronize mining reward to MallPointAccount (conversion-eligible ledger)
          await syncMallPointAccount(User.decryptUserPii(miner).walletAddress, finalReward, session, {
            userId: sub.miner_id,
            flow: 'mining_approval',
          });
        }

        if (sub.campaign_id) {
          await Campaign.findByIdAndUpdate(sub.campaign_id, {
            $inc: finalReward > 0
              ? { completions_count: 1, budget_remaining: -finalReward }
              : { completions_count: 1 },
          }).session(session);
          // Collected inside the paying transaction, announced after it —
          // see services/campaignLifecycle.
          exhaustedCampaign = await campaignLifecycle.completeIfExhausted(sub.campaign_id, session);
        }
      });
    } catch (err) {
      if (err.alreadySettled) {
        return res.status(409).json({ ok: false, error: 'submission was settled by another review moments ago — nothing was paid' });
      }
      throw err;
    } finally {
      session.endSession();
    }

    if (exhaustedCampaign) {
      campaignLifecycle.announceExhaustion(exhaustedCampaign).catch(() => {});
    }

    notify(sub.miner_id, {
      kind: 'mines',
      title: 'Submission approved',
      body: `Your Mines submission was approved — +${finalReward} ${sub.reward_currency || 'MLPTS'}`,
    });

    await auditLog('mining_submission_approve', req.user, { submissionId: req.params.id, rewardAmount: finalReward });
    chainAudit(req, 'admin_mining_submission_approve', `submission:${req.params.id}`, { minerId: String(sub.miner_id), rewardAmount: finalReward });
    return res.json({ ok: true, submission: updated });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/mining/submissions/:id/reject', requireCategory('mining'), limiters.strict, async (req, res) => {
  try {
    const { note } = req.body || {};
    const adminId = req.user?._id || req.user?.id;

    const existing = await TaskSubmission.findById(req.params.id).select('status appeal').lean();
    if (!existing) return res.status(404).json({ ok: false, error: 'submission not found' });

    // Rejection has to close the voting state too. While assignment_status
    // stayed 'assigned'/'voting', minesReviewService.checkAndResolve() would
    // still fire on the next reviewer vote and settle() the task — flipping
    // status back to 'auto_approved' and paying a submission the admin had
    // just refused. The status filter makes the claim atomic so a
    // already-paid submission can't be silently re-labelled 'rejected'
    // either.
    const appealUpheld = existing.appeal && existing.appeal.status === 'open'
      ? {
          'appeal.status': 'upheld',
          'appeal.reviewedAt': new Date(),
          'appeal.reviewedBy': adminId,
          'appeal.decisionNote': note || 'Rejection upheld after appeal',
        }
      : {};
    const row = await TaskSubmission.findOneAndUpdate(
      { _id: req.params.id, status: { $nin: MINING_TERMINAL_STATUSES } },
      { $set: {
        status: 'rejected',
        assignment_status: 'rejected',
        rejection_note: note || null,
        reviewedBy: adminId,
        ...appealUpheld,
      } },
      { new: true }
    ).lean();
    if (!row) return res.status(409).json({ ok: false, error: 'submission is already settled — nothing to reject' });

    await auditLog('mining_submission_reject', req.user, { submissionId: req.params.id, note });
    chainAudit(req, 'admin_mining_submission_reject', `submission:${req.params.id}`, { note: note || null });
    return res.json({ ok: true, submission: row });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(400).json({ ok: false, error: 'invalid request' });
  }
});

// Stream a previously-uploaded decision proof back to an admin. Reviews no
// longer require an uploaded screenshot, so this exists only to keep the
// evidence attached to decisions made before that rule was removed.
router.get('/proof/:ref', requireAdmin, async (req, res) => {
  const adminId = req.user?._id || req.user?.id;
  const isSuper = req.user?.role === 'superadmin';
  const ref = path.basename(req.params.ref);
  if (!isSuper && !ref.startsWith(`${adminId}-`)) {
    return res.status(403).json({ ok: false, error: 'forbidden' });
  }
  const filePath = path.join(PROOFS_UPLOAD_DIR, ref);
  if (!fs.existsSync(filePath)) return res.status(404).json({ ok: false, error: 'not found' });
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) res.status(404).json({ ok: false, error: 'not found' });
  });
});

router.put('/mining/campaigns/:id', requireCategory('mining'), limiters.strict, async (req, res) => {
  try {
    // Whitelist allowed fields — $set: req.body would let an attacker set
    // any model field (budget, creatorId, status, etc.).
    const allowed = ['title', 'description', 'platform', 'status', 'budget', 'endDate', 'rewardPerVerification'];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    const row = await Campaign.findByIdAndUpdate(req.params.id, { $set: updates }, { new: true }).lean();
    if (!row) return res.status(404).json({ ok: false, error: 'campaign not found' });
    await auditLog('mining_campaign_update', req.user, { campaignId: req.params.id });
    chainAudit(req, 'admin_mining_campaign_update', `campaign:${req.params.id}`, { updatedFields: Object.keys(updates) });
    return res.json({ ok: true, campaign: row });
  } catch (err) {
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(400).json({ ok: false, error: 'invalid request' });
  }
});

// ============ GOVERNANCE OVERSIGHT ============
router.get('/governance/stats', requireCategory('blockchain'), async (_req, res) => {
  try {
    // Forward to on-chain query or return basic info
    const axios = require('axios');
    const chainRest = process.env.CHAIN_REST || 'http://localhost:1317';
    try {
      const proposalsRes = await axios.get(`${chainRest}/cosmos/gov/v1beta1/proposals?pagination.limit=100`, { timeout: 5000 });
      const proposals = proposalsRes.data?.proposals || [];
      const stats = {
        total: proposals.length,
        voting: proposals.filter(p => p.status === 'PROPOSAL_STATUS_VOTING_PERIOD').length,
        passed: proposals.filter(p => p.status === 'PROPOSAL_STATUS_PASSED').length,
        rejected: proposals.filter(p => p.status === 'PROPOSAL_STATUS_REJECTED').length,
      };
      return res.json({ ok: true, stats, proposals: proposals.slice(0, 20) });
    } catch (e) {
      return res.json({ ok: true, stats: { total: 0, voting: 0, passed: 0, rejected: 0 }, proposals: [], note: 'chain unavailable' });
    }
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ AUDIT LOG ============
router.get('/audit', requireSuperAdmin, async (req, res) => {
  try {
    const { action, actor, page = 0, limit = 100 } = req.query;
    const query = {};
    if (action) query.action = action;
    if (actor) query.actor = { $regex: escapeRegex(actor), $options: 'i' };

    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;
    const [logs, total] = await Promise.all([
      AuditLog.find(query).sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean(),
      AuditLog.countDocuments(query),
    ]);
    return res.json({ ok: true, logs, total, page: Number(page) || 0, limit: safeLimit });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ SYSTEM OPERATIONS ============
router.post('/reconcile', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const liquidityController = require('../controllers/liquidityController');
    const mallcoinService = require('../services/mallcoinService');

    const pools = await liquidityController.fetchPoolsFromBlockchain();
    const metrics = await mallcoinService.getActivityMetrics();
    // The pool as the accounting now defines it — inflow minus settled payouts
    // with the percentage reserve floor carved out — plus how much of that is
    // already promised to held withdrawals. A reconcile report that showed
    // only `reserve1` could look healthy while every KES in it was committed.
    const [state, allTime] = await Promise.all([
      getPoolReserveState({ force: true }),
      getAllTimeReceipts(),
    ]);
    const heldWithdrawals = await WithdrawalRequest.find({
      status: { $in: HELD_WITHDRAWAL_STATUSES },
    })
      .select('withdrawalId status amountKes queuedAt slaDeadlineAt slaResolution')
      .lean();
    const report = {
      pools: pools.map(p => ({
        id: p.id,
        name: p.name,
        reserve0: p.reserve0,
        reserve1: p.reserve1,
        tvl: p.tvl,
        // gross inflow / net available / drawable-after-floor, plus the
        // percentages the gates actually operate on
        reserve1Gross: p.reserve1Gross,
        reserveFloorPct: p.reserveFloorPct,
        reserveFloorKes: p.reserveFloorKes,
        drawableKes: p.drawableKes,
        poolPercent: p.poolPercent,
        reserveSource: p.reserveSource,
      })),
      pool: state,
      receipts: allTime,
      paymentCeiling: {
        maxDelayHours: MAX_WITHDRAWAL_DELAY_HOURS,
        heldCount: heldWithdrawals.length,
        heldKes: heldWithdrawals.reduce((sum, w) => sum + Number(w.amountKes || 0), 0),
        held: heldWithdrawals.map((w) => ({ ...w, sla: describeSla(w) })),
      },
      metrics,
      generatedAt: new Date().toISOString(),
    };

    await auditLog('system_reconcile', req.user, 'Pool reconciliation triggered');
    return res.json({ ok: true, report });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/reconciliation/run', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const { runReconciliationJob } = require('../services/reconciliationService');
    const result = await runReconciliationJob();
    await auditLog('system_reconciliation_run', req.user, 'Reconciliation job triggered');
    chainAudit(req, 'admin_reconciliation_run', 'reconciliation:job', { detected: result?.detected, resolved: result?.resolved });
    return res.json({ ok: true, result });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get('/reconciliation/items', requireCategory('treasury'), async (req, res) => {
  try {
    const { status, page = 0, limit = 100 } = req.query;
    const query = {};
    if (status) query.status = status;

    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;
    const [items, total] = await Promise.all([
      LiquidityReconciliation.find(query).sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean(),
      LiquidityReconciliation.countDocuments(query),
    ]);

    return res.json({ ok: true, items, total, page: Number(page) || 0, limit: safeLimit });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Marks a reconciliation item resolved. This is a record-keeping action only —
// it does NOT itself perform any on-chain reversal or transfer. Matching
// reconciliationService.js's own compensateFailedLiquidity comment: silently
// claiming something was fixed without an actual reversal would be a
// financial-integrity bug, so this just lets an admin document how a
// pending_manual (or detected) item was actually handled out-of-band.
router.post('/reconciliation/:id/resolve', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const { note } = req.body || {};
    if (!note || !String(note).trim()) {
      return res.status(400).json({ ok: false, error: 'A resolution note is required' });
    }

    const item = await LiquidityReconciliation.findById(req.params.id);
    if (!item) return res.status(404).json({ ok: false, error: 'Reconciliation item not found' });
    if (item.status === 'resolved') {
      return res.status(409).json({ ok: false, error: 'This item is already resolved' });
    }

    item.status = 'resolved';
    item.resolutionNote = String(note).trim();
    item.resolvedBy = req.user?._id ? String(req.user._id) : undefined;
    item.resolvedAt = new Date();
    await item.save();

    await auditLog('reconciliation_resolved', req.user, { reconciliationId: item._id.toString(), note: item.resolutionNote });
    chainAudit(req, 'admin_reconciliation_resolved', `reconciliation:${item._id}`, { note: item.resolutionNote });
    return res.json({ ok: true, item });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get('/withdrawals', requireCategory('treasury'), async (req, res) => {
  try {
    const { status, page = 0, limit = 100 } = req.query;
    const query = {};
    // A comma-separated list is the "everything still owed money" filter the
    // treasury window needs: `failed` is the historical shape of a refused
    // payout (the user's MLCNS was sold and no KES was sent), and the ceiling
    // sweep does not touch it, so hiding those rows would make the only
    // available fix — recording a manual payment — unreachable.
    if (status) {
      const statuses = String(status).split(',').map((s) => s.trim()).filter(Boolean);
      query.status = statuses.length > 1 ? { $in: statuses } : statuses[0];
    }

    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;
    const [rawWithdrawals, total] = await Promise.all([
      WithdrawalRequest.find(query).sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean(),
      WithdrawalRequest.countDocuments(query),
    ]);
    // phone is encrypted at rest; decrypt for the admin-facing list so it
    // doesn't render as ciphertext.
    // `sla` is the 72-hour countdown for each held item — the treasury queue
    // has to show how long a user still has to wait, and what the sweep will
    // do at the deadline, or the ceiling is invisible until it fires.
    const withdrawals = rawWithdrawals.map((w) => ({
      ...WithdrawalRequest.decryptPhone(w),
      sla: describeSla(w),
    }));

    return res.json({
      ok: true,
      withdrawals,
      total,
      page: Number(page) || 0,
      limit: safeLimit,
      paymentCeilingHours: MAX_WITHDRAWAL_DELAY_HOURS,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Withdrawal status transitions used to be silent to users: the request is
// keyed by walletAddress (there is no userId on WithdrawalRequest), so resolve
// the holder via activityEvents.userIdForAddress and emit through the template
// engine fire-and-forget — a notification failure must never break or fail an
// admin payout action (same pattern as notifySeller in sellExecutionService).
function notifyWithdrawalHolder(walletAddress, emit, data) {
  activityEvents.userIdForAddress(walletAddress)
    .then((uid) => uid && emit(uid, data))
    .catch((err) => logger.warn('adminPanel', 'Withdrawal notification dispatch failed', { error: err && err.message }));
}

// Re-attempts the Safaricom B2C payout for a withdrawal whose prior attempt
// failed — the same call routes/withdraw.js and routes/buy.js's /sell make
// on the original request, just triggered manually instead of automatically.
router.post('/withdrawals/:id/retry', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const withdrawal = await WithdrawalRequest.findById(req.params.id);
    if (!withdrawal) return res.status(404).json({ ok: false, error: 'Withdrawal not found' });
    // Two shapes need a retry, and both are "the MLCNS is gone and the KES is
    // owed": a record closed as failed, and one held for review after a payout
    // that never started (sellExecutionService leaves it `pending_review` so the
    // SLA sweep can see it). A `pending_review` with no sellTxHash was never
    // broadcast, so re-pushing it would pay for a sell that did not happen —
    // that one goes through settle-now instead, which cancels it.
    const retryable = withdrawal.status === 'failed'
      || (withdrawal.status === 'pending_review' && Boolean(withdrawal.sellTxHash));
    if (!retryable) {
      return res.status(409).json({
        ok: false,
        error: `Only a withdrawal whose sell broadcast but whose payout did not can be retried (current status: ${withdrawal.status})`,
      });
    }

    // Wallet-age withdrawal rule — a retry initiates the same real B2C payout
    // as the original request, so it is bound by the same 29-day clock.
    // Without this, "retry" would be a working route around the rule for a
    // wallet that was old enough to file but not to be paid (or whose request
    // predates the rule entirely).
    const ageCheck = await checkWalletWithdrawalAge(withdrawal.walletAddress);
    if (!ageCheck.ok) {
      return res.status(403).json({
        ok: false,
        error: describeWalletAgeBlock(ageCheck),
        code: ageCheck.code,
        details: ageCheck,
      });
    }

    // A refund in flight or already on chain disqualifies a retry outright: the
    // holder would then have their MLCNS back AND receive the KES for the same
    // sale. `refundState` is set before anything is signed, so this cannot race
    // the refund into existence (see services/withdrawalRefundService.js).
    if (withdrawal.refundState && withdrawal.refundState !== 'abandoned') {
      return res.status(409).json({
        ok: false,
        error: `This cash-out was returned to the holder as ${withdrawal.refundAmountMlcns} MLCNS (refund ${withdrawal.refundState}${withdrawal.refundTxHash ? `, tx ${withdrawal.refundTxHash}` : ''}) — retrying the payout would pay it twice.`,
      });
    }

    const payoutResult = await initiateB2CPayout({
      sellerPhone: WithdrawalRequest.decryptPhone(withdrawal).phone,
      mlcnsAmount: withdrawal.amountMlcns,
      saleId: withdrawal.saleId || `withdrawal-${withdrawal.withdrawalId}`,
    });

    if (!payoutResult.ok) {
      if (payoutResult.retryable) {
        // Keep the prior failed status so treasury can retry this same record
        // when the chain price is readable again. Do not send another failure
        // notification for a temporary verification outage.
        withdrawal.notes = payoutResult.error || 'Payout deferred until the market price can be verified.';
        await withdrawal.save();
        await auditLog('withdrawal_retry', req.user, { withdrawalId: withdrawal.withdrawalId, outcome: 'deferred', reason: withdrawal.notes }, 'failure');
        chainAudit(req, 'admin_withdrawal_retry', `withdrawal:${withdrawal.withdrawalId}`, { outcome: 'deferred', reason: withdrawal.notes });
        return res.status(503).json({ ok: false, code: payoutResult.code, withdrawal });
      }
      withdrawal.status = payoutResult.requiresApproval ? 'pending_review' : 'failed';
      withdrawal.notes = payoutResult.error || 'Retried payout initiation failed.';
      await withdrawal.save();
      await auditLog('withdrawal_retry', req.user, { withdrawalId: withdrawal.withdrawalId, outcome: 'failed', reason: withdrawal.notes }, 'failure');
      chainAudit(req, 'admin_withdrawal_retry', `withdrawal:${withdrawal.withdrawalId}`, { outcome: 'failed', reason: withdrawal.notes });
      // A cap-rejection (requiresApproval) is not a dead end — the payout is
      // still going ahead manually — so only the hard-failure path tells the
      // user the withdrawal failed (matches sellExecutionService).
      if (!payoutResult.requiresApproval) {
        // wallet.withdrawal_failed requires amount, asset, user_safe_reason,
        // reference_id — anything less is rejected by dispatchEvent with
        // "Missing required fields" and the user is never told.
        notifyWithdrawalHolder(withdrawal.walletAddress, activityEvents.emitWithdrawalFailed, {
          amount: Number(withdrawal.amountMlcns),
          asset: 'MLCNS',
          user_safe_reason: activityEvents.userSafeReason(withdrawal.notes),
          reference_id: withdrawal.withdrawalId,
        });
      }
      return res.status(payoutResult.requiresApproval ? 202 : 502).json({ ok: payoutResult.requiresApproval, withdrawal });
    }

    withdrawal.status = 'payout_initiated';
    withdrawal.payoutRef = payoutResult.payoutRef;
    withdrawal.notes = 'Payout retried by admin and re-initiated with Safaricom.';
    await withdrawal.save();

    await auditLog('withdrawal_retry', req.user, { withdrawalId: withdrawal.withdrawalId, outcome: 'reinitiated', payoutRef: payoutResult.payoutRef });
    chainAudit(req, 'admin_withdrawal_retry', `withdrawal:${withdrawal.withdrawalId}`, { outcome: 'reinitiated', payoutRef: payoutResult.payoutRef, amountMlcns: withdrawal.amountMlcns });
    // wallet.withdrawal_processing requires amount, asset, reference_id.
    notifyWithdrawalHolder(withdrawal.walletAddress, activityEvents.emitWithdrawalProcessing, {
      amount: Number(withdrawal.amountMlcns),
      asset: 'MLCNS',
      reference_id: payoutResult.payoutRef || withdrawal.withdrawalId,
    });
    return res.json({ ok: true, withdrawal });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// The liquidity pool exactly as the gates see it: net-margin accounting with
// the percentage reserve floor, the committed-vs-drawable split, and how many
// withdrawals are currently waiting on it. Absolute KES is shown alongside,
// but every decision on this page is a percentage of inflow — see
// services/poolReserveService.js.
router.get('/treasury/pool', requireCategory('treasury'), async (_req, res) => {
  try {
    const [state, allTime, held] = await Promise.all([
      getPoolReserveState({ force: true }),
      getAllTimeReceipts(),
      WithdrawalRequest.find({ status: { $in: HELD_WITHDRAWAL_STATUSES } })
        .sort({ queuedAt: 1, createdAt: 1 })
        .select('withdrawalId status amountKes amountMlcns queuedAt slaDeadlineAt slaResolution slaBreachedAt')
        .lean(),
    ]);
    return res.json({
      ok: true,
      pool: state,
      receipts: allTime,
      paymentCeiling: {
        maxDelayHours: MAX_WITHDRAWAL_DELAY_HOURS,
        slaFloorPct: state.slaReserveFloorPct,
        heldCount: held.length,
        heldKes: held.reduce((sum, w) => sum + Number(w.amountKes || 0), 0),
        held: held.map((w) => ({ ...w, sla: describeSla(w) })),
      },
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: _req.originalUrl, error: err.message || String(err) });
    return res.status(503).json({ ok: false, error: 'Pool ledger is not readable right now', detail: err.message });
  }
});

// Runs the 72-hour ladder for one held withdrawal immediately. The same code
// path the scheduled sweep uses, so an admin settling early cannot create a
// state the automation would not itself have produced.
router.post('/withdrawals/:id/settle-now', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const outcome = await enforceSlaNow({ withdrawalId: req.params.id });
    if (!outcome.ok && outcome.reason === 'not_found') {
      return res.status(404).json({ ok: false, error: 'Withdrawal not found' });
    }
    if (!outcome.ok && outcome.reason === 'not_held') {
      return res.status(409).json({
        ok: false,
        error: `Only a withdrawal still held by the platform can be settled early (current status: ${outcome.status})`,
      });
    }
    if (!outcome.ok) {
      return res.status(503).json({ ok: false, error: outcome.error || 'Pool ledger unreadable', code: outcome.reason });
    }

    await auditLog('withdrawal_settled_now', req.user, {
      withdrawalId: outcome.withdrawalId,
      action: outcome.action,
      reason: outcome.reason,
    });
    chainAudit(req, 'admin_withdrawal_settle_now', `withdrawal:${outcome.withdrawalId}`, {
      action: outcome.action,
      reason: outcome.reason,
    });
    return res.json({ ok: true, ...outcome });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Records how a failed withdrawal was actually settled outside the automated
// payout path (e.g. a manual M-Pesa send, or a refund back to the user by
// another channel) — like reconciliation/resolve above, this is record-
// keeping only and does not itself move any money.
router.post('/withdrawals/:id/resolve', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const { note, outcome } = req.body || {};
    if (!['completed', 'refunded'].includes(outcome)) {
      return res.status(400).json({ ok: false, error: "outcome must be 'completed' or 'refunded'" });
    }
    if (!note || !String(note).trim()) {
      return res.status(400).json({ ok: false, error: 'A resolution note is required' });
    }

    const withdrawal = await WithdrawalRequest.findById(req.params.id);
    if (!withdrawal) return res.status(404).json({ ok: false, error: 'Withdrawal not found' });
    // Two states can be resolved by hand, and they are the two where the
    // platform genuinely owes the seller: a closed `failed` record, and a
    // `pending_review` whose sell broadcast but whose payout could not be
    // started (B2C credentials refused, price unverifiable, caps exceeded).
    // Excluding the second would leave a sold-but-unpaid seller with no route
    // to their money at all, which is the reported failure.
    // `queued_liquidity` / `resign_required` are deliberately NOT resolvable
    // here: nothing has been sold yet, so settle-now (which cancels cleanly and
    // leaves the MLCNS in the wallet) is the correct action.
    if (!['failed', 'pending_review'].includes(withdrawal.status)) {
      return res.status(409).json({
        ok: false,
        error: `Only a failed or payout-held withdrawal can be manually resolved (current status: ${withdrawal.status}). A cash-out that has not broadcast yet is closed with settle-now, which leaves the MLCNS in the wallet.`,
      });
    }

    withdrawal.status = outcome;
    withdrawal.notes = String(note).trim();
    await withdrawal.save();

    await auditLog('withdrawal_resolved', req.user, { withdrawalId: withdrawal.withdrawalId, outcome, note: withdrawal.notes });
    chainAudit(req, 'admin_withdrawal_resolved', `withdrawal:${withdrawal.withdrawalId}`, { outcome, note: withdrawal.notes });

    // Marking a withdrawal settled outside the automated path changes what the
    // pool has paid out — the same KES a payout callback would have recorded —
    // and nothing on this path writes a reserve-moving ledger row that would
    // trigger the sync for us. Done for both outcomes: 'completed' definitely
    // debits the till, and 'refunded' is re-checked rather than assumed, because
    // the money reached the user through a channel this ledger cannot see. A
    // spurious re-read costs one pool ledger aggregation; a missed one authorises
    // a cash-out against KES that is already gone.
    //
    // 'refunded' does also journal a row (WithdrawalRequest's post-save hook),
    // and that row pushes the owner's wallet room — so this announcement is
    // deliberately at status 'info' for that outcome: it re-checks the pool
    // without telling the same component twice.
    announceExternalFlow({
      flow: outcome === 'completed' ? 'withdraw' : 'refund',
      stage: `withdrawal_resolved_${outcome}`,
      status: outcome === 'completed' ? 'success' : 'info',
      affectsReserves: true,
      withdrawalId: withdrawal.withdrawalId,
      saleId: withdrawal.saleId || null,
      payoutRef: withdrawal.payoutRef || null,
      walletAddress: withdrawal.walletAddress,
      amountMlcns: Number(withdrawal.amountMlcns) || 0,
      fiatAmount: Number(withdrawal.amountKes) || 0,
      currency: withdrawal.currency || 'KES',
      note: withdrawal.notes,
      actor: req.user?.email || req.user?.sub || 'admin',
    });

    // Tell the user how their failed withdrawal was settled. 'completed' = the
    // payout did reach them (manually) → wallet.withdrawal_completed (requires
    // amount, asset, tx_status, reference_id). 'refunded' = funds were sent
    // back through another channel rather than the payout succeeding — that is
    // a compliance/settlement notice, so security.compliance_alert (requires
    // alert_type, required_action) is the matching template; there is no
    // withdrawal_refunded template in the catalogue.
    if (outcome === 'completed') {
      notifyWithdrawalHolder(withdrawal.walletAddress, activityEvents.emitWithdrawalCompleted, {
        amount: Number(withdrawal.amountMlcns),
        asset: 'MLCNS',
        tx_status: 'completed',
        reference_id: withdrawal.withdrawalId,
      });
    } else {
      notifyWithdrawalHolder(withdrawal.walletAddress, activityEvents.emitComplianceAlert, {
        alert_type: 'Withdrawal settlement update',
        required_action: activityEvents.userSafeReason(
          withdrawal.notes,
          'Your failed withdrawal was refunded through an alternate channel. No action is required from you.'
        ),
        referenceId: withdrawal.withdrawalId,
      });
    }
    return res.json({ ok: true, withdrawal });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Returns a dead cash-out's MLCNS to the holder's wallet ON-CHAIN — the action
// /withdrawals/:id/resolve can only record. The payout callback and the hourly
// sweep (jobs/withdrawalRefundSweeper.js) normally do this by themselves; this
// is for the row a treasury admin has decided will never be paid, or one the
// sweep could not sign (Vault sealed, treasury short) and has now fixed.
//
// Whether the holder is owed anything is the service's call, not the caller's:
// a withdrawal whose sell never broadcast still has its MLCNS in the wallet, and
// sending more would mint it. Its refundState claim makes a double-click or a
// concurrent sweep pay once.
router.post('/withdrawals/:id/refund', requireCategory('treasury'), limiters.strict, async (req, res) => {
  try {
    const withdrawal = await WithdrawalRequest.findById(req.params.id);
    if (!withdrawal) return res.status(404).json({ ok: false, error: 'Withdrawal not found' });

    const { refundFailedWithdrawal } = require('../services/withdrawalRefundService');
    const outcome = await refundFailedWithdrawal(withdrawal, {
      trigger: 'admin_retry',
      actor: req.user?.email || String(req.user?._id || 'admin'),
    });

    if (outcome.action === 'refunded') {
      await auditLog('withdrawal_refunded_onchain', req.user, {
        withdrawalId: withdrawal.withdrawalId,
        amountMlcns: outcome.amountMlcns,
        refundTxHash: outcome.txHash,
      });
      chainAudit(req, 'admin_withdrawal_refund', `withdrawal:${withdrawal.withdrawalId}`, {
        amountMlcns: outcome.amountMlcns,
        refundTxHash: outcome.txHash,
      });
      return res.json({ ok: true, outcome, withdrawal: await WithdrawalRequest.findById(req.params.id) });
    }

    await auditLog('withdrawal_refund_attempt', req.user, {
      withdrawalId: withdrawal.withdrawalId,
      outcome: outcome.action,
      reason: outcome.reason,
    }, 'failure');
    chainAudit(req, 'admin_withdrawal_refund', `withdrawal:${withdrawal.withdrawalId}`, {
      outcome: outcome.action,
      reason: outcome.reason,
    });

    if (outcome.action === 'retry_scheduled') {
      return res.status(202).json({ ok: false, code: 'refund_retry_scheduled', outcome });
    }
    return res.status(409).json({ ok: false, error: outcome.reason || 'this cash-out cannot be refunded', outcome });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// What the platform still owes holders in MLCNS after payouts died, and what it
// has stopped retrying. Read-only; the sweep itself runs hourly.
router.get('/withdrawals/refund-backlog', requireCategory('treasury'), async (req, res) => {
  try {
    const { getRefundBacklog } = require('../services/withdrawalRefundService');
    return res.json({ ok: true, ...(await getRefundBacklog({ limit: req.query.limit })) });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ BADGES ============
router.get('/badges/purchases', requireCategory('mining'), async (req, res) => {
  try {
    const { status, page = 0, limit = 50 } = req.query;
    const query = {};
    if (status) query.status = status;

    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;

    const [purchases, total] = await Promise.all([
      BadgePurchase.find(query).sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean(),
      BadgePurchase.countDocuments(query),
    ]);

    return res.json({ ok: true, purchases, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get('/badges/issuances', requireCategory('mining'), async (req, res) => {
  try {
    const { method, page = 0, limit = 50 } = req.query;
    const query = {};
    if (method) query.method = method;

    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;

    const [issuances, total] = await Promise.all([
      BadgeIssuance.find(query).sort({ issuedAt: -1 }).skip(skip).limit(safeLimit).lean(),
      BadgeIssuance.countDocuments(query),
    ]);

    return res.json({ ok: true, issuances, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Manual grant for support cases (streak missed due to a tracking gap, goodwill
// gesture, etc). Reuses the same on-chain issuance path as the streak snapshot
// and the paid-purchase flow, just recorded with method 'admin_manual'.
router.post('/badges/grant', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const { walletAddress } = req.body || {};
    if (!walletAddress) return res.status(400).json({ ok: false, error: 'walletAddress is required' });

    const existing = await getUserBadgeInfo(walletAddress);
    if (existing.exists) {
      return res.status(409).json({ ok: false, error: 'This wallet already has a badge' });
    }

    const operatorMnemonic = process.env.OPERATOR_MNEMONIC;
    if (!operatorMnemonic) {
      return res.status(503).json({ ok: false, error: 'Badge issuance is not configured yet' });
    }

    const result = await issueBadgeFromMnemonic({
      mnemonic: operatorMnemonic,
      recipient: walletAddress,
      badgeType: 'gold',
    });

    const user = await User.findOne({ walletAddress_blind: blindIndex(walletAddress) }).lean();
    await BadgeIssuance.create({
      userId: user?._id,
      walletAddress,
      method: 'admin_manual',
      badgeType: 'gold',
      txHash: result.txHash,
    });

    if (user) {
      await notifyUser(user, {
        kind: 'badge',
        title: 'You were granted a badge',
        body: 'An admin granted you a Mallchain badge — you can now convert Mallpoints to Mallcoin every month on the 15th.',
      });
    }

    await auditLog('badge_admin_grant', req.user, { walletAddress, txHash: result.txHash });
    chainAudit(req, 'admin_badge_grant', `wallet:${walletAddress}`, { txHash: result.txHash, badgeType: 'gold' });
    return res.json({ ok: true, txHash: result.txHash });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Off-chain support action only (mark a purchase as void/refunded) — there is
// no on-chain "revoke badge" message, so this can't undo an already-issued
// badge, only stop a purchase short of issuance.
router.post('/badges/purchases/:quoteId/void', requireCategory('mining'), limiters.strict, async (req, res) => {
  try {
    const { reason } = req.body || {};
    const purchase = await BadgePurchase.findOne({ quoteId: req.params.quoteId });
    if (!purchase) return res.status(404).json({ ok: false, error: 'purchase not found' });
    if (purchase.status === 'issued') {
      return res.status(400).json({ ok: false, error: 'This purchase already issued a badge and cannot be voided' });
    }

    purchase.status = 'failed';
    purchase.reason = reason || 'Voided by admin';
    await purchase.save();

    await auditLog('badge_purchase_void', req.user, { quoteId: req.params.quoteId, reason });
    chainAudit(req, 'admin_badge_purchase_void', `badgePurchase:${req.params.quoteId}`, { reason: reason || null });
    return res.json({ ok: true, purchase: purchase.toObject() });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Admin approves a paid purchase and issues the badge on-chain to the chosen wallet.
// The walletAddress can differ from the purchase's original walletAddress — this lets
// the buyer choose which of their wallets receives the badge at approval time.
router.post('/badges/approve', requireCategory('mining'), limiters.strict, async (req, res) => {
  try {
    const { quoteId, walletAddress } = req.body || {};
    if (!quoteId || !walletAddress) {
      return res.status(400).json({ ok: false, error: 'quoteId and walletAddress are required' });
    }

    const purchase = await BadgePurchase.findOne({ quoteId });
    if (!purchase) return res.status(404).json({ ok: false, error: 'Purchase not found' });

    if (purchase.status === 'issued') {
      return res.status(409).json({ ok: false, error: 'Badge already issued for this purchase' });
    }
    if (purchase.status !== 'awaiting_admin') {
      return res.status(400).json({ ok: false, error: `Purchase is not awaiting admin approval (current status: ${purchase.status})` });
    }

    const existing = await getUserBadgeInfo(walletAddress);
    if (existing.exists) {
      return res.status(409).json({ ok: false, error: 'This wallet already has a badge' });
    }

    const operatorMnemonic = process.env.OPERATOR_MNEMONIC;
    if (!operatorMnemonic) {
      return res.status(503).json({ ok: false, error: 'Badge issuance is not configured yet' });
    }

    purchase.status = 'processing';
    await purchase.save();

    try {
      const result = await issueBadgeFromMnemonic({
        mnemonic: operatorMnemonic,
        recipient: walletAddress,
        badgeType: 'gold',
      });

      purchase.status = 'issued';
      purchase.walletAddress = walletAddress;
      purchase.badgeTxHash = result.txHash;
      await purchase.save();

      const user = await User.findOne({ walletAddress_blind: blindIndex(walletAddress) }).lean();
      await BadgeIssuance.create({
        userId: user?._id,
        walletAddress,
        method: 'purchase',
        badgeType: 'gold',
        txHash: result.txHash,
      });

      if (user) {
        await notifyUser(user, {
          kind: 'badge',
          title: 'Badge approved and issued!',
          body: 'Your Mallchain badge has been approved and issued on-chain. You can now convert Mallpoints to Mallcoin every month on the 15th.',
        });
      }

      await auditLog('badge_admin_approve', req.user, { quoteId, walletAddress, txHash: result.txHash });
      chainAudit(req, 'admin_badge_approve', `badgePurchase:${quoteId}`, { walletAddress, txHash: result.txHash });
      return res.json({ ok: true, txHash: result.txHash });
    } catch (issueErr) {
      purchase.status = 'awaiting_admin';
      purchase.reason = issueErr.message;
      await purchase.save();
      throw issueErr;
    }
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Admin rejects a paid purchase — marks it as rejected without issuing a badge.
router.post('/badges/reject', requireCategory('mining'), limiters.strict, async (req, res) => {
  try {
    const { quoteId, reason } = req.body || {};
    if (!quoteId) return res.status(400).json({ ok: false, error: 'quoteId is required' });

    const purchase = await BadgePurchase.findOne({ quoteId });
    if (!purchase) return res.status(404).json({ ok: false, error: 'Purchase not found' });

    if (purchase.status === 'issued') {
      return res.status(400).json({ ok: false, error: 'Cannot reject — badge already issued' });
    }
    if (purchase.status !== 'awaiting_admin') {
      return res.status(400).json({ ok: false, error: `Purchase is not awaiting admin approval (current status: ${purchase.status})` });
    }

    purchase.status = 'rejected';
    purchase.reason = reason || 'Rejected by admin';
    await purchase.save();

    const user = await User.findOne({ walletAddress_blind: blindIndex(purchase.walletAddress) }).lean();
    if (user) {
      await notifyUser(user, {
        kind: 'badge',
        title: 'Badge purchase update',
        body: reason || 'Your badge purchase was not approved. Please contact support for details.',
      });
    }

    await auditLog('badge_admin_reject', req.user, { quoteId, reason });
    chainAudit(req, 'admin_badge_reject', `badgePurchase:${quoteId}`, { reason: reason || null });
    return res.json({ ok: true, purchase: purchase.toObject() });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Upload a new badge design image. Deactivates previous active designs.
router.post('/badges/design', requireCategory('mining'), limiters.strict, uploadBadgeImage.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: 'No image file provided' });

    const now = new Date();
    await BadgeDesign.updateMany({ active: true }, { $set: { active: false } });

    const design = await BadgeDesign.create({
      imageUrl: `/uploads/badges/${req.file.filename}`,
      originalName: req.file.originalname,
      month: now.getMonth() + 1,
      year: now.getFullYear(),
      uploadedBy: req.user?.id || req.user?._id,
      active: true,
    });

    await auditLog('badge_design_upload', req.user, { designId: design._id, filename: req.file.filename });
    chainAudit(req, 'admin_badge_design_upload', `badgeDesign:${design._id}`, { filename: req.file.filename });
    return res.json({ ok: true, design });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Get current active badge design
router.get('/badges/design', requireCategory('mining'), async (_req, res) => {
  try {
    const design = await BadgeDesign.findOne({ active: true }).sort({ createdAt: -1 }).lean();
    return res.json({ ok: true, design });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Serve badge images statically
router.get('/badges/design/image', requireCategory('mining'), async (_req, res) => {
  try {
    const design = await BadgeDesign.findOne({ active: true }).sort({ createdAt: -1 }).lean();
    if (!design) return res.status(404).json({ ok: false, error: 'No badge design uploaded yet' });
    const filePath = path.join(__dirname, '..', '..', design.imageUrl.replace(/^\//, ''));
    return res.sendFile(filePath);
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ CHAIN MONITORING ============
// One live chain snapshot for both /chain/status and /chain/flow. REST (:1317)
// answers identity + latest block; CometBFT RPC (:26657) answers mempool depth
// and consensus/validator metadata. The two surfaces fail independently —
// a dead RPC leaves the REST half intact rather than blanking the whole card.
async function readChainSnapshot() {
  const axios = require('axios');
  const chainRest = (process.env.CHAIN_REST || 'http://localhost:1317').replace(/\/$/, '');
  const chainRpc = (process.env.CHAIN_RPC || 'http://127.0.0.1:26657').replace(/\/$/, '');
  const timeout = 5000;

  const [nodeInfo, block, netInfo, rpcStatus, mempool] = await Promise.all([
    axios.get(`${chainRest}/cosmos/base/tendermint/v1beta1/node_info`, { timeout }).catch(() => null),
    axios.get(`${chainRest}/cosmos/base/tendermint/v1beta1/blocks/latest`, { timeout }).catch(() => null),
    axios.get(`${chainRest}/cosmos/base/tendermint/v1beta1/net_info`, { timeout }).catch(() => null),
    axios.get(`${chainRpc}/status`, { timeout: 4000 }).then((r) => r.data?.result || null).catch(() => null),
    axios.get(`${chainRpc}/num_unconfirmed_txs`, { timeout: 4000 }).then((r) => r.data?.result || null).catch(() => null),
  ]);

  const header = block?.data?.block?.header;
  const height = header ? parseInt(header.height, 10) : 0;

  let txCount = 0;
  if (height > 0) {
    try {
      const txRes = await axios.get(`${chainRest}/cosmos/tx/v1beta1/txs?events=tx.height=${height}&pagination.limit=100`, { timeout });
      txCount = txRes?.data?.tx_responses?.length || 0;
    } catch { /* ignore */ }
  }

  const toInt = (v) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));

  return {
    blockHeight: height,
    blockTime: header?.time || null,
    chainId: nodeInfo?.data?.default_node_info?.network || rpcStatus?.node_info?.network || 'unknown',
    nodeVersion: nodeInfo?.data?.default_node_info?.version || rpcStatus?.node_info?.version || 'unknown',
    moniker: nodeInfo?.data?.default_node_info?.moniker || rpcStatus?.node_info?.moniker || 'unknown',
    syncing: nodeInfo?.data?.sync_info?.catching_up ?? rpcStatus?.sync_info?.catching_up ?? false,
    latestBlockHash: block?.data?.block_id?.hash || rpcStatus?.sync_info?.latest_block_hash || null,
    peerCount: Number(netInfo?.data?.n_peers) || 0,
    txCountInBlock: txCount,
    nodeId: rpcStatus?.node_info?.id || null,
    listenAddr: rpcStatus?.node_info?.listen_addr || null,
    rpcAddress: rpcStatus?.node_info?.other?.rpc_address || null,
    txIndex: rpcStatus?.node_info?.other?.tx_index || null,
    latestAppHash: rpcStatus?.sync_info?.latest_app_hash || null,
    validatorAddress: rpcStatus?.validator_info?.address || null,
    votingPower: toInt(rpcStatus?.validator_info?.voting_power),
    mempoolTxCount: toInt(mempool?.n_txs),
    mempoolBytes: toInt(mempool?.total_bytes),
    rpcReachable: Boolean(rpcStatus),
    restReachable: Boolean(block),
  };
}

// IBC surface for the flow map: connections and channels from the same REST
// gateway as the chain snapshot. The node exposes no client-list REST route,
// so clients appear only as connection.clientId; a localhost client is the
// node's own loopback, not a remote counterparty.
async function readIbcSnapshot(chainRest) {
  const axios = require('axios');
  const timeout = 5000;
  const [connectionsRes, channelsRes] = await Promise.allSettled([
    axios.get(`${chainRest}/ibc/core/connection/v1/connections`, { timeout }),
    axios.get(`${chainRest}/ibc/core/channel/v1/channels`, { timeout }),
  ]);

  const reachable = connectionsRes.status === 'fulfilled' || channelsRes.status === 'fulfilled';
  const rawConnections = connectionsRes.status === 'fulfilled'
    ? (connectionsRes.value.data?.connections || [])
    : [];
  const rawChannels = channelsRes.status === 'fulfilled'
    ? (channelsRes.value.data?.channels || [])
    : [];

  const connections = rawConnections.map((c) => ({
    id: c.id || '',
    clientId: c.client_id || '',
    state: c.state || 'STATE_UNSPECIFIED',
    counterpartyClientId: c.counterparty?.client_id || '',
    counterpartyConnectionId: c.counterparty?.connection_id || '',
  }));
  const channels = rawChannels.map((ch) => ({
    portId: ch.port_id || '',
    channelId: ch.channel_id || '',
    state: ch.state || 'STATE_UNSPECIFIED',
    version: ch.version || '',
    connectionHops: ch.connection_hops || [],
    counterpartyPortId: ch.counterparty?.port_id || '',
    counterpartyChannelId: ch.counterparty?.channel_id || '',
  }));

  const heights = [connectionsRes, channelsRes]
    .filter((r) => r.status === 'fulfilled')
    .map((r) => Number(r.value.data?.height?.revision_height) || 0);
  const height = heights.length ? Math.max(...heights) : null;
  const failures = [connectionsRes, channelsRes]
    .filter((r) => r.status === 'rejected')
    .map((r) => r.reason?.message || 'query failed');

  return {
    reachable,
    height,
    connections,
    channels,
    counts: {
      connections: connections.length,
      openConnections: connections.filter((c) => c.state === 'STATE_OPEN').length,
      channels: channels.length,
      openChannels: channels.filter((ch) => ch.state === 'STATE_OPEN').length,
    },
    error: failures.length ? failures.join('; ') : null,
  };
}

router.get('/chain/status', requireCategory('blockchain'), async (_req, res) => {
  try {
    const status = await readChainSnapshot();
    return res.json({ ok: true, status });
  } catch (err) {
    logger.error('adminPanel', { route: '/chain/status', error: err.message || String(err) });
    return res.json({
      ok: true,
      status: {
        blockHeight: 0, chainId: 'unavailable', nodeVersion: 'unknown', moniker: 'unknown',
        syncing: false, peerCount: 0, txCountInBlock: 0, blockTime: null, latestBlockHash: null,
        nodeId: null, listenAddr: null, rpcAddress: null, txIndex: null, latestAppHash: null,
        validatorAddress: null, votingPower: null, mempoolTxCount: null, mempoolBytes: null,
        rpcReachable: false, restReachable: false,
      },
    });
  }
});

// Everything the Blockchain flow map needs in one admin-scoped read: chain
// snapshot (REST + RPC), backend dependency states, and user traffic from the
// in-process SSE/WebSocket counters and 30-minute SLO window. Guarded by
// requireCategory('blockchain'), so it exposes the same ops detail as
// /api/health/deep without requiring a superadmin.
router.get('/chain/flow', requireCategory('blockchain'), async (_req, res) => {
  try {
    const axios = require('axios');
    const chainRest = (process.env.CHAIN_REST || 'http://localhost:1317').replace(/\/$/, '');
    const [chain, ibc] = await Promise.all([
      readChainSnapshot().catch(() => null),
      readIbcSnapshot(chainRest).catch(() => ({
        reachable: false,
        height: null,
        connections: [],
        channels: [],
        counts: { connections: 0, openConnections: 0, channels: 0, openChannels: 0 },
        error: 'ibc read failed',
      })),
    ]);

    const vault = await (async () => {
      const addr = process.env.VAULT_ADDR;
      if (!addr) return { status: 'unconfigured' };
      try {
        const { data, status } = await axios.get(`${addr.replace(/\/$/, '')}/v1/sys/health`, {
          timeout: 2000,
          validateStatus: () => true,
        });
        if (status === 200) return { status: 'unsealed', version: data?.version || null };
        if (status === 429) return { status: 'sealed' };
        if (status === 501) return { status: 'not_initialized' };
        if (status === 503) return { status: 'standby' };
        return { status: 'unknown' };
      } catch {
        return { status: 'down' };
      }
    })();

    let database = 'ok';
    try {
      database = mongoose.connection.readyState === 1 ? 'ok' : 'disconnected';
    } catch {
      database = 'error';
    }

    let redis = 'ok';
    try {
      if (global.redisClient) {
        await global.redisClient.ping();
        redis = 'ok';
      } else {
        redis = 'not_configured';
      }
    } catch {
      redis = 'error';
    }

    let aml;
    try {
      const { describeAmlProvider } = require('../services/amlProvider');
      const { mode, screening } = describeAmlProvider();
      aml = { status: screening === 'live' ? 'live' : 'not-screening', mode };
    } catch (err) {
      aml = { status: 'error', mode: null };
    }

    let traffic = null;
    try {
      const { getSseStats } = require('./sse');
      const { computeSloStatus } = require('../middleware/sloTracker');
      const { getSlowQueryStats, SLOW_QUERY_THRESHOLD_MS } = require('../middleware/mongoProfiler');
      const sse = getSseStats();
      const slo = computeSloStatus();
      const slow = getSlowQueryStats();
      const ioConnections = global.io ? global.io.engine.clientsCount : 0;
      const sloStatus =
        slo.availability.status === 'critical' || slo.errorRate.status === 'critical' || slo.latency.status === 'critical'
          ? 'critical'
          : slo.availability.status === 'warning' || slo.errorRate.status === 'warning' || slo.latency.status === 'warning'
            ? 'warning'
            : 'healthy';
      traffic = {
        sse,
        websocket: {
          activeConnections: ioConnections,
          maxConnections: Number(process.env.MAX_IO_CONNECTIONS || 5000),
        },
        slo: {
          status: sloStatus,
          availability: slo.availability,
          errorRate: slo.errorRate,
          latency: slo.latency,
          errorBudget: slo.errorBudget || null,
          window: { requests: slo.windowRequests, durationMs: slo.windowMs },
        },
        database: {
          slowQueryThresholdMs: SLOW_QUERY_THRESHOLD_MS,
          slowQueries: slow.slow,
          totalQueries: slow.total,
        },
      };
    } catch {
      traffic = null;
    }

    const degradations = [];
    if (!chain || !chain.restReachable) degradations.push('chain:down');
    else if (chain.syncing) degradations.push('chain:syncing');
    if (database !== 'ok') degradations.push(`database:${database}`);
    if (redis !== 'ok') degradations.push(`redis:${redis}`);
    if (['sealed', 'down', 'unconfigured'].includes(vault.status)) degradations.push(`vault:${vault.status}`);
    if (aml.status === 'not-screening') degradations.push(`aml:${aml.mode}`);
    if (aml.status === 'error') degradations.push('aml:error');

    const chainOk = Boolean(chain && chain.restReachable);
    const overall = degradations.length === 0 ? 'ok' : chainOk ? 'degraded' : 'down';

    return res.json({
      ok: true,
      flow: {
        timestamp: new Date().toISOString(),
        overall,
        chain,
        ibc,
        backend: {
          status: overall,
          database: { status: database },
          redis: { status: redis },
          vault,
          aml,
          degradations,
        },
        traffic,
      },
    });
  } catch (err) {
    logger.error('adminPanel', { route: '/chain/flow', error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get('/chain/blocks', requireCategory('blockchain'), async (req, res) => {
  try {
    const axios = require('axios');
    const chainRest = process.env.CHAIN_REST || 'http://localhost:1317';
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);

    const latestRes = await axios.get(`${chainRest}/cosmos/base/tendermint/v1beta1/blocks/latest`, { timeout: 5000 }).catch(() => null);
    if (!latestRes?.data?.block?.header) {
      return res.json({ ok: true, blocks: [] });
    }

    const latestHeight = parseInt(latestRes.data.block.header.height, 10);
    const blocks = [];

    for (let i = 0; i < limit; i++) {
      const h = latestHeight - i;
      if (h <= 0) break;
      try {
        const blockRes = await axios.get(`${chainRest}/cosmos/base/tendermint/v1beta1/blocks/${h}`, { timeout: 3000 });
        const b = blockRes.data;
        blocks.push({
          height: h,
          hash: b.block_id?.hash || '',
          proposer: b.block?.header?.proposer_address || '',
          time: b.block?.header?.time || '',
          txCount: b.block?.data?.txs?.length || 0,
        });
      } catch { break; }
    }

    return res.json({ ok: true, blocks });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get('/chain/validators', requireCategory('blockchain'), async (_req, res) => {
  try {
    const axios = require('axios');
    const { consensusAddressFromPubkey } = require('../services/validatorCenterService');
    const chainRest = (process.env.CHAIN_REST || 'http://localhost:1317').replace(/\/$/, '');

    // signing_infos is keyed by consensus address (mallvalcons1…), which is
    // derived from the validator's ed25519 consensus_pubkey — not the
    // operator address and not the raw base64 key. Follow pagination so a
    // chain with more than one page of historical validators still resolves
    // the bonded set, and report whether the signing half was readable so a
    // failed slashing read shows as unknown uptime rather than 100%.
    const fetchSigningInfos = async () => {
      const infos = [];
      let continueKey = null;
      for (let page = 0; page < 10; page += 1) {
        const qs = new URLSearchParams({ 'pagination.limit': '100' });
        if (continueKey) qs.set('pagination.continue', continueKey);
        let response;
        try {
          response = await axios.get(`${chainRest}/cosmos/slashing/v1beta1/signing_infos?${qs.toString()}`, { timeout: 5000 });
        } catch {
          return { infos, reachable: page > 0, reason: 'signing_infos query failed' };
        }
        infos.push(...(response.data?.info || response.data?.signing_infos || []));
        continueKey = response.data?.pagination?.next_key || null;
        if (!continueKey) return { infos, reachable: true, reason: null };
      }
      return { infos, reachable: true, reason: 'signing_infos read hit the page cap' };
    };

    const [valsRes, poolRes, signing, slashingParamsRes] = await Promise.all([
      axios.get(`${chainRest}/cosmos/staking/v1beta1/validators?pagination.limit=100`, { timeout: 5000 }).catch(() => null),
      axios.get(`${chainRest}/cosmos/staking/v1beta1/pool`, { timeout: 5000 }).catch(() => null),
      fetchSigningInfos(),
      axios.get(`${chainRest}/cosmos/slashing/v1beta1/params`, { timeout: 5000 }).catch(() => null),
    ]);

    const signingByAddress = {};
    for (const info of signing.infos) {
      const address = info.address || info.validator_address;
      if (address) signingByAddress[address] = info;
    }

    const slashingParams = slashingParamsRes?.data?.params || null;
    const rawWindow = slashingParams ? Number(slashingParams.signed_blocks_window) : NaN;
    const signedBlocksWindow = Number.isFinite(rawWindow) && rawWindow > 0 ? rawWindow : null;
    const rawMinSigned = slashingParams ? Number(slashingParams.min_signed_per_window) : NaN;
    const minSignedPerWindow = Number.isFinite(rawMinSigned)
      ? Math.round(rawMinSigned * 1000) / 10
      : null;

    const validators = (valsRes?.data?.validators || []).map((v) => {
      const pubkey = v.consensus_pubkey?.key || '';
      const consensusAddress = consensusAddressFromPubkey(pubkey) || pubkey;
      const signingInfo = signingByAddress[consensusAddress] || null;
      const rawMissed = signingInfo ? Number(signingInfo.missed_blocks_counter) : NaN;
      const missedBlocks = Number.isFinite(rawMissed) ? rawMissed : null;
      const uptimePercent = missedBlocks != null && signedBlocksWindow != null
        ? Math.round(Math.max(0, Math.min(100, 100 - (missedBlocks / signedBlocksWindow) * 100)) * 100) / 100
        : null;
      const rates = v.commission?.commission_rates || {};

      return {
        moniker: v.description?.moniker || 'Unknown',
        operatorAddress: v.operator_address,
        consensusAddress,
        status: v.status,
        tokens: v.tokens,
        commission: rates.rate || '0',
        jailed: v.jailed,
        missedBlocks,
        uptimePercent,
        signedBlocksWindow,
        tombstoned: signingInfo ? Boolean(signingInfo.tombstoned) : null,
        jailedUntil: signingInfo?.jailed_until || null,
        minSelfDelegation: v.min_self_delegation || null,
        delegatorShares: v.delegator_shares || null,
        unbondingTime: v.unbonding_time || null,
        commissionMaxRate: rates.max_rate || null,
        commissionMaxChangeRate: rates.max_change_rate || null,
        commissionUpdateTime: v.commission?.update_time || null,
      };
    });

    return res.json({
      ok: true,
      validators,
      bondedTokens: poolRes?.data?.pool?.bonded_tokens || '0',
      slashing: {
        reachable: signing.reachable && Boolean(slashingParams),
        signedBlocksWindow,
        minSignedPerWindow,
        downtimeJailDuration: slashingParams?.downtime_jail_duration || null,
        error: signing.reason || (slashingParams ? null : 'slashing params query failed'),
      },
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Full on-chain exposure for the Blockchain compliance window: every module's
// live parameters and state, read straight off the node's REST surface. Each
// section is fetched independently — one dead module (IBC and the upgrade
// module are not compiled into this binary and answer the code-12 envelope)
// must not blank the rest; the failed section is named in `failed` and the UI
// says "not registered on this node" rather than inventing values. All reads,
// no broadcasts.
router.get('/chain/overview', requireCategory('blockchain'), async (_req, res) => {
  const axios = require('axios');
  const chainRest = (process.env.CHAIN_REST || 'http://localhost:1317').replace(/\/$/, '');
  const chainRpc = (process.env.CHAIN_RPC || 'http://127.0.0.1:26657').replace(/\/$/, '');
  const failed = [];

  // One REST GET that reports null instead of throwing; the section name is
  // recorded so the response can say exactly what could not be read.
  const restGet = async (path) => {
    try {
      const r = await axios.get(`${chainRest}/${path}`, { timeout: 6000 });
      return r.data;
    } catch {
      failed.push(path);
      return null;
    }
  };

  const [nodeInfo, rpcStatus, stakingParams, stakingPool, slashingParams, distributionParams, mintParams, authParams, govVoting, govTallying, govDeposit, proposals, supply, evidence] = await Promise.all([
    restGet('cosmos/base/tendermint/v1beta1/node_info'),
    axios.get(`${chainRpc}/status`, { timeout: 6000 }).then((r) => r.data?.result || null).catch(() => { failed.push('rpc:status'); return null; }),
    restGet('cosmos/staking/v1beta1/params'),
    restGet('cosmos/staking/v1beta1/pool'),
    restGet('cosmos/slashing/v1beta1/params'),
    restGet('cosmos/distribution/v1beta1/params'),
    restGet('cosmos/mint/v1beta1/params'),
    restGet('cosmos/auth/v1beta1/params'),
    restGet('cosmos/gov/v1/params/voting'),
    restGet('cosmos/gov/v1/params/tallying'),
    restGet('cosmos/gov/v1/params/deposit'),
    restGet('cosmos/gov/v1/proposals'),
    restGet('cosmos/bank/v1beta1/supply'),
    restGet('cosmos/evidence/v1beta1/evidence'),
  ]);

  const overview = {
    node: nodeInfo ? {
      chainId: nodeInfo.node_info?.network || null,
      moniker: nodeInfo.node_info?.moniker || null,
      version: nodeInfo.application_version?.version || nodeInfo.node_info?.version || null,
      cosmosSdk: nodeInfo.application_version?.cosmos_sdk_version || null,
      gitCommit: nodeInfo.application_version?.git_commit || null,
      goVersion: nodeInfo.application_version?.go || null,
      buildTags: nodeInfo.application_version?.build_tags || null,
    } : null,
    sync: rpcStatus ? {
      latestHeight: Number(rpcStatus.sync_info?.latest_block_height) || null,
      latestBlockTime: rpcStatus.sync_info?.latest_block_time || null,
      catchingUp: rpcStatus.sync_info?.catching_up ?? null,
      rpcPeers: rpcStatus.node_info?.peers ?? null,
    } : null,
    staking: stakingParams || stakingPool ? { params: stakingParams?.params || null, pool: stakingPool?.pool || null } : null,
    slashing: slashingParams?.params || null,
    distribution: distributionParams?.params || null,
    mint: mintParams ? { params: mintParams.params, inflation: mintParams.inflation || null, inflationRateChange: mintParams.inflation_rate_change || null, nextInflation: mintParams.next_inflation || null } : null,
    auth: authParams?.params || null,
    gov: {
      voting: govVoting?.params || null,
      tallying: govTallying?.params || null,
      deposit: govDeposit?.params || null,
      proposals: (proposals?.proposals || []).map(mapGovProposal),
    },
    supply: (supply?.supply || []).map((c) => ({ denom: c.denom, amount: c.amount })),
    evidenceCount: Array.isArray(evidence?.evidence) ? evidence.evidence.length : (evidence ? 0 : null),
  };

  return res.json({ ok: true, overview, failed });
});

// ============ BROADCAST NOTIFICATIONS ============
// Fan-out goes through notificationDispatcher.dispatchNotification per user —
// NOT a raw Notification.insertMany. A bulk insert bypassed notification
// preferences, unsubscribes, do-not-disturb windows, and the email/SMS/
// WhatsApp channel sends entirely: every non-banned user got an in-app row no
// matter what they had disabled, and the admin's channel checkboxes were
// ignored. The dispatcher persists the row itself, so nothing is lost here.
router.post('/notifications/broadcast', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const { title, message, type, channels } = req.body || {};
    if (!title || !message) {
      return res.status(400).json({ ok: false, error: 'title and message are required' });
    }

    // `type` already carries a singular Notification enum value; the
    // dispatcher's toNotificationType() normalizes it regardless.
    const validTypes = ['transaction', 'security', 'governance', 'campaign', 'badge', 'marketing', 'system'];
    const notifType = validTypes.includes(type) ? type : 'system';

    // Per-dispatch channel gate semantics preserved from the old row shape:
    // in-app on unless explicitly false; email/sms/whatsapp only when the
    // admin explicitly requested them (the dispatcher treats `!== false` as
    // open, so "not requested" must become an explicit false here).
    const channelGate = {
      email: channels?.email === true,
      sms: channels?.sms === true,
      whatsapp: channels?.whatsapp === true,
      inApp: channels?.inApp !== false,
    };

    const users = await User.find({ banned: { $ne: true } }).select('_id').lean();
    const recipientIds = users.map((u) => String(u._id));

    await auditLog('notification_broadcast', req.user, { title, recipientCount: recipientIds.length, type: notifType });
    chainAudit(req, 'admin_notification_broadcast', 'broadcast', { title, message, type: notifType, recipientCount: recipientIds.length });

    // Respond immediately with the queued count — a broadcast to hundreds of
    // users would otherwise hold the request open through the whole fan-out
    // (each dispatch awaits prefs lookup + provider sends). dispatchedCount/
    // skippedCount are queued-count-only here; per-user outcomes are logged
    // when the async fan-out completes.
    //
    // Scheduled BEFORE the response return (code after `return` inside the
    // handler never runs): sequential loop = a natural concurrency guard of 1,
    // per-user try/catch so one bad recipient can never stall or crash the
    // rest of the fan-out.
    setImmediate(async () => {
      let dispatched = 0;
      let skipped = 0;
      for (const userId of recipientIds) {
        try {
          const result = await dispatchNotification(userId, notifType, { title, message }, { channels: channelGate });
          if (result?.success) dispatched += 1;
          else skipped += 1;
        } catch (err) {
          skipped += 1;
          logger.warn('adminPanel', 'Broadcast dispatch failed for user', { userId, error: err.message || String(err) });
        }
      }
      logger.info('adminPanel', 'Broadcast fan-out complete', {
        type: notifType, queued: recipientIds.length, dispatched, skipped,
      });
    });

    return res.status(202).json({
      ok: true,
      queuedCount: recipientIds.length,
      recipientCount: recipientIds.length,
      dispatchedCount: recipientIds.length,
      skippedCount: 0,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ EMERGENCY PAUSE / MAINTENANCE MODE ============
// Break-glass control for money-moving surfaces (send/withdraw/buy/payment/
// marketplace/staking/vault). Read is available to any admin; toggling
// requires superadmin, the same bar as user role changes and deletes.
router.get('/maintenance', requireSuperAdmin, async (_req, res) => {
  try {
    const state = await MaintenanceMode.findById('singleton').lean();
    return res.json({
      ok: true,
      global: state?.global || false,
      scopes: state?.scopes || {},
      reason: state?.reason || '',
      updatedBy: state?.updatedBy || null,
      updatedAt: state?.updatedAt || null,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/maintenance', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const { global, scope, paused, reason } = req.body || {};

    if (scope !== undefined && !MAINTENANCE_SCOPES.includes(scope)) {
      return res.status(400).json({ ok: false, error: `unknown scope; must be one of ${MAINTENANCE_SCOPES.join(', ')}` });
    }
    if (global === undefined && scope === undefined) {
      return res.status(400).json({ ok: false, error: 'must provide either global or scope' });
    }

    // Preserve the existing reason when the caller doesn't supply a new one —
    // otherwise every scope toggle would wipe the reason the admin set when
    // enabling global pause (or a previous scope), leaving users with a blank
    // banner even though maintenance is still active.
    const existing = await MaintenanceMode.findById('singleton').lean();
    const update = {
      reason: reason !== undefined ? reason : (existing?.reason || ''),
      updatedBy: User.decryptUserPii(req.user).email || String(req.user._id),
    };
    if (global !== undefined) update.global = !!global;
    if (scope !== undefined) update[`scopes.${scope}`] = !!paused;

    const state = await MaintenanceMode.findByIdAndUpdate(
      'singleton',
      { $set: update },
      { upsert: true, new: true }
    ).lean();

    invalidateMaintenanceCache();

    await auditLog('maintenance_mode_change', req.user, { global, scope, paused, reason }, 'success');
    chainAudit(req, 'admin_maintenance_change', 'maintenance:singleton', { global: global ?? null, scope: scope ?? null, paused: paused ?? null, reason: reason ?? null });

    return res.json({
      ok: true,
      global: state.global,
      scopes: state.scopes,
      reason: state.reason,
      updatedBy: state.updatedBy || null,
      updatedAt: state.updatedAt || null,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

const Report = require('../models/Report');

const VALID_CATEGORIES = ['users', 'blockchain', 'validator', 'kyc', 'mining', 'treasury', 'marketplace', 'mlpts', 'reports'];

// ============ PRESENCE ============
// Tells category admins whether a superadmin is currently online so the
// Reports UI can colour the "awaiting reply" indicator. "Online" = a
// superadmin hit any authed route in the last 60 seconds; requireAuth has
// been doing the lastSeenAt touch since the category system was added.
router.get('/presence', async (_req, res) => {
  try {
    const since = new Date(Date.now() - 60 * 1000);
    const onlineAdmin = await User.findOne({
      role: 'superadmin',
      lastSeenAt: { $gte: since },
    }).select('email lastSeenAt').lean();

    // Email is encrypted at rest — decrypt for the presence response so
    // the UI can show "Super Admin X is online" without ever seeing the
    // ciphertext blob. Fall back gracefully if the row is unreadable.
    let decryptedEmail = null;
    if (onlineAdmin) {
      try {
        decryptedEmail = onlineAdmin.email ? decryptField(onlineAdmin.email) : null;
      } catch {
        decryptedEmail = null;
      }
    }

    return res.json({
      ok: true,
      superadminOnline: !!onlineAdmin,
      lastSeenAt: onlineAdmin ? onlineAdmin.lastSeenAt : null,
      lastSeenEmail: decryptedEmail,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ REPORTS ============
// Submitting a report — any admin can do this. category admins use this
// to escalate to the superadmin. The fromCategory snapshot is taken from
// req.user so an admin who later gets reassigned still has their reports
// labelled correctly.
router.post('/reports', limiters.strict, async (req, res) => {
  try {
    const { subject, body } = req.body || {};
    if (typeof subject !== 'string' || subject.trim().length < 3 || subject.length > 200) {
      return res.status(400).json({ ok: false, error: 'subject must be 3–200 chars' });
    }
    if (typeof body !== 'string' || body.trim().length < 10 || body.length > 5000) {
      return res.status(400).json({ ok: false, error: 'body must be 10–5000 chars' });
    }

    const report = await Report.create({
      fromUserId: req.user._id,
      fromCategory: req.user.adminCategory || 'reports',
      subject: subject.trim(),
      body: body.trim(),
    });

    chainAudit(req, 'admin_report_created', `report:${report._id}`, { subject: report.subject, fromCategory: report.fromCategory });

    return res.json({ ok: true, report });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Listing reports — superadmins see all (inbox view), category admins
// see only what they've sent (sent view). Both views need the list to
// drive the colour-coded status pills.
router.get('/reports', async (req, res) => {
  try {
    let reportsRaw;
    if (req.user.role === 'superadmin') {
      reportsRaw = await Report.find({}).sort({ createdAt: -1 }).limit(200);
    } else {
      reportsRaw = await Report.find({ fromUserId: req.user._id }).sort({ createdAt: -1 }).limit(200);
    }
    // Trim down to the payload shape the UI cares about — don't leak _id
    // internals or the as-objectId type
    const reports = reportsRaw.map((r) => ({
      _id: r._id,
      fromCategory: r.fromCategory,
      subject: r.subject,
      body: r.body,
      status: r.status,
      createdAt: r.createdAt,
      readAt: r.readAt,
      actionedAt: r.actionedAt,
      superadminReply: r.superadminReply,
      repliedAt: r.repliedAt,
    }));
    return res.json({ ok: true, reports });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Mark a report as read — superadmin only. This is the action that flips
// the sender's pill from orange to blue.
router.patch('/reports/:id/read', requireSuperAdmin, async (req, res) => {
  try {
    const report = await Report.findById(req.params.id);
    if (!report) return res.status(404).json({ ok: false, error: 'report not found' });

    // Idempotent: only set readAt the first time. Subsequent reads leave
    // the original timestamp so the sender can see when the superadmin
    // first opened it.
    if (report.status === 'sent') {
      report.status = 'read';
      report.readAt = new Date();
      await report.save();
      chainAudit(req, 'admin_report_read', `report:${report._id}`, {});
    }
    return res.json({ ok: true, report });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Mark a report for action — superadmin only. Flips the sender's pill
// from blue to green. A reply note is optional but recommended.
router.patch('/reports/:id/action', requireSuperAdmin, async (req, res) => {
  try {
    const { reply } = req.body || {};
    const report = await Report.findById(req.params.id);
    if (!report) return res.status(404).json({ ok: false, error: 'report not found' });

    report.status = 'actioned';
    report.actionedAt = new Date();
    if (!report.readAt) report.readAt = report.actionedAt;
    if (typeof reply === 'string' && reply.trim().length > 0) {
      if (reply.length > 1000) {
        return res.status(400).json({ ok: false, error: 'reply must be ≤1000 chars' });
      }
      report.superadminReply = reply.trim();
      report.repliedAt = new Date();
    }
    await report.save();
    chainAudit(req, 'admin_report_actioned', `report:${report._id}`, { replied: Boolean(report.superadminReply) });
    return res.json({ ok: true, report });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ CATEGORY ADMIN PROVISIONING ============
// Create a new category-scoped admin — superadmin only. The new admin
// gets role=admin and exactly one adminCategory. Password is bcrypt-hashed
// with cost 12 to match the rest of the auth system.
router.post('/users', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const { email, password, name, adminCategory } = req.body || {};

    if (typeof email !== 'string' || !email.includes('@') || email.length > 254) {
      return res.status(400).json({ ok: false, error: 'valid email required' });
    }
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ ok: false, error: 'password must be at least 8 chars' });
    }
    if (!VALID_CATEGORIES.includes(adminCategory)) {
      return res.status(400).json({ ok: false, error: 'valid adminCategory required' });
    }

    const blind = blindIndex(email.toLowerCase().trim());
    const existing = await User.findOne({ email_blind: blind }).select('_id').lean();
    if (existing) {
      return res.status(409).json({ ok: false, error: 'email already registered' });
    }

    const bcrypt = require('bcryptjs');
    const hashedPassword = await bcrypt.hash(password, 12);

    const user = await User.create({
      email,
      password: hashedPassword,
      name: name || email.split('@')[0],
      role: 'admin',
      adminCategory,
      kycLevel: 1,
      ageVerifiedAt: new Date(),
      tosAcceptedAt: new Date(),
      privacyAcceptedAt: new Date(),
    });

    await auditLog('category_admin_created', req.user, { createdEmail: email, category: adminCategory });
    chainAudit(req, 'admin_category_admin_created', `user:${user._id}`, { category: adminCategory, email });

    return res.json({
      ok: true,
      user: {
        _id: user._id,
        email: decryptField(user.email) || user.email,
        name: user.name,
        role: user.role,
        adminCategory: user.adminCategory,
        createdAt: user.createdAt,
      },
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Reassign a category admin's category — superadmin only. Used when an
// admin needs to be moved between categories. Cannot escalate to
// superadmin through this endpoint — that's a manual DB move.
router.patch('/users/:id/category', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const { adminCategory } = req.body || {};
    if (!VALID_CATEGORIES.includes(adminCategory)) {
      return res.status(400).json({ ok: false, error: 'valid adminCategory required' });
    }

    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ ok: false, error: 'user not found' });
    if (user.role !== 'admin') {
      return res.status(400).json({ ok: false, error: 'only admin users can be assigned a category' });
    }

    const oldCategory = user.adminCategory;
    user.adminCategory = adminCategory;
    await user.save();
    await auditLog('category_admin_reassigned', req.user, { userEmail: decryptField(user.email) || user.email, from: oldCategory, to: adminCategory });
    chainAudit(req, 'admin_category_admin_reassigned', `user:${req.params.id}`, { from: oldCategory, to: adminCategory });

    return res.json({
      ok: true,
      user: {
        _id: user._id,
        email: decryptField(user.email) || user.email,
        adminCategory: user.adminCategory,
      },
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ TAMPER-EVIDENT AUDIT CHAIN (superadmin) ============
// Paginated listing so an auditor UI can walk the hash chain; entries only
// ever contain ids, action names, and hashes — no PII is stored (payloads
// are sha256-of-canonical-JSON only).
router.get('/audit-chain', requireSuperAdmin, async (req, res) => {
  try {
    const { page = 0, limit = 50, action, actorId, seqFrom, seqTo } = req.query;
    const query = {};
    if (action) query.action = action;
    if (actorId) query['actor.id'] = String(actorId);
    if (seqFrom !== undefined || seqTo !== undefined) {
      query.seq = {};
      if (seqFrom !== undefined) query.seq.$gte = Number(seqFrom);
      if (seqTo !== undefined) query.seq.$lte = Number(seqTo);
    }

    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const skip = Math.max(Number(page) || 0, 0) * safeLimit;
    const [entries, total] = await Promise.all([
      AuditChain.find(query).sort({ seq: -1 }).skip(skip).limit(safeLimit).lean(),
      AuditChain.countDocuments(query),
    ]);
    return res.json({ ok: true, entries, total, page: Number(page) || 0, limit: safeLimit });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Recompute-and-compare integrity check of the whole hash chain plus
// cross-check against on-chain anchors (jobs/auditChainAnchor.js). Returns
// the first divergent seq if the DB was tampered with, and per-anchor
// matchesChain/confirmed status. from/to filter the anchors list only —
// recomputation always starts from genesis (a partial verify proves
// nothing).
router.get('/audit-chain/verify', requireSuperAdmin, async (req, res) => {
  try {
    const { from, to } = req.query;
    const result = await verifyAuditChain({
      from: from !== undefined ? from : undefined,
      to: to !== undefined ? to : undefined,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ INTEGRITY (superadmin only) ============
// The two endpoints behind the Platform window's "Integrity" section.
// GET /integrity/status is the cheap at-a-glance view: chain length, head
// hash, latest anchor, and a verify summary. POST /integrity/verify forces
// a full recompute from genesis (the status endpoint reuses the same
// walk, but callers may want the explicit action + fresh timestamps).
// Both are requireSuperAdmin — chain internals (head hashes, anchor tx
// hashes) are themselves evidence and should not be readable by category
// admins, who are subjects of the chain, not its auditors.
router.get('/integrity/status', requireSuperAdmin, async (req, res) => {
  try {
    const [result, lastAnchor, lastConfirmedAnchor] = await Promise.all([
      verifyAuditChain(),
      AnchorRegistry.findOne().sort({ _id: -1 }).lean(),
      AnchorRegistry.findOne({ status: 'confirmed' }).sort({ _id: -1 }).lean(),
    ]);

    const hmacSecretPresent = Boolean(process.env.ANCHOR_HMAC_SECRET);
    // 'unanchored-mode': either ANCHOR_HMAC_SECRET is missing (anchor rows
    // chain but are unsigned) or nothing has ever confirmed on-chain. The
    // chain is still tamper-EVIDENT internally; it is not externally
    // witnessed — see the plain-language card in the Platform window.
    const unanchoredMode = !hmacSecretPresent || !lastConfirmedAnchor;

    return res.json({
      ok: true,
      chain: {
        length: result.totalEntries,
        headSeq: result.headSeq,
        headHash: result.headHash,
        valid: result.valid,
        firstDivergence: result.firstDivergence,
      },
      anchors: {
        mismatch: result.anchorMismatch,
        chainBroken: Boolean(result.anchorChain && result.anchorChain.broken),
        chainIssue: result.anchorChain && result.anchorChain.broken ? result.anchorChain : null,
        total: Array.isArray(result.anchors) ? result.anchors.length : 0,
        last: lastAnchor
          ? { date: lastAnchor.anchorDate, headSeq: lastAnchor.headSeq, headHash: lastAnchor.headHash, status: lastAnchor.status, onChainTxHash: lastAnchor.onChainTxHash || null }
          : null,
        lastConfirmedAt: lastConfirmedAnchor ? lastConfirmedAnchor.createdAt : null,
      },
      mode: unanchoredMode ? 'unanchored-mode' : 'anchored',
      hmacSecretConfigured: hmacSecretPresent,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.post('/integrity/verify', requireSuperAdmin, async (req, res) => {
  try {
    const result = await verifyAuditChain();
    return res.json({
      ok: true,
      valid: result.valid,
      headSeq: result.headSeq,
      headHash: result.headHash,
      totalEntries: result.totalEntries,
      firstDivergence: result.firstDivergence,
      anchorMismatch: result.anchorMismatch,
      anchorChain: result.anchorChain,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Live pending-task counts per actionable category (validator / kyc / treasury
// / mining), from the same queries the notifier emails and the panel lists.
// A category admin sees only their own category; a super admin sees all. Lets
// an admin see "what's waiting on me" without waiting for the hourly email.
router.get('/pending-tasks/summary', requireAdmin, async (req, res) => {
  try {
    const notifier = require('../jobs/pendingTaskNotifier');
    const snapshot = await notifier.computePendingSnapshot();
    const isSuper = req.user.role === 'superadmin';
    const byCategory = isSuper
      ? snapshot.byCategory
      : (snapshot.byCategory[req.user.adminCategory] ? { [req.user.adminCategory]: snapshot.byCategory[req.user.adminCategory] } : {});
    const total = Object.values(byCategory).reduce((sum, c) => sum + (c.total || 0), 0);
    return res.json({ ok: true, byCategory, total });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// On-demand run of the pending-task email notifier (super admin). By default it
// honours the changed-counts/reminder cooldown; `force: true` (query or body)
// re-mails every admin with open queues regardless — the check-this-works path
// and the manual ops nudge. Returns the per-run sent/skipped/failed tally.
router.post('/pending-tasks/notify', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const force = req.query.force === 'true' || req.body?.force === true;
    const notifier = require('../jobs/pendingTaskNotifier');
    const result = await notifier.runPendingTaskNotify({ force });
    await auditLog('pending_tasks_notify_run', req.user, { force, sent: result.sent, skipped: result.skipped, failed: result.failed });
    return res.json({ ok: true, force, grandTotal: result.snapshot.grandTotal, sent: result.sent, skipped: result.skipped, failed: result.failed });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// ============ CHAIN POSITION / BALANCE PARITY / FLOW SYNC ============
// The Platform window's "Balance" section. Three questions, three endpoints:
//   what does the chain say per activity      -> GET /chain/position
//   does that agree with this backend         -> GET/POST /balance-parity
//   did every component hear about it         -> GET /flow-sync/health
// All reads are superadmin-or-treasury; the two POSTs (run a check, replay a
// sync) are superadmin, because they are the actions an operator takes when
// they do not trust the numbers, and both are audited.
//
// None of these endpoints moves money. chainPositionService and
// balanceParityService are read-only over the node and over Mongo, and
// /flow-sync/resync only re-runs cache invalidations and socket pushes.
router.get('/chain/position', requireAnyCategory(['treasury', 'blockchain']), async (req, res) => {
  try {
    const force = req.query.fresh === '1' || req.query.fresh === 'true';
    let state;
    try {
      state = await chainPosition.getChainState({ force });
    } catch (err) {
      // A failed read still carries the partial state (each half reports its
      // own reason), so the panel shows what could not be read instead of an
      // empty table that looks like "nothing has settled".
      state = err.state;
      if (!state) throw err;
    }
    return res.json({
      ok: true,
      available: Boolean(state.available),
      unavailableReason: state.unavailableReason || null,
      height: state.height,
      positions: state.positions,
      supplyBaseline: state.supplyBaseline,
      emission: state.emission,
      fees: state.fees,
      intervals: state.intervals,
      conversionWindow: state.conversionWindow,
      mirror: chainPosition.getChainStateStatus(),
      readAt: state.fetchedAt,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(503).json({ ok: false, error: 'On-chain position ledger is not readable right now', detail: err.message });
  }
});

// The stored answer, plus how it was produced. Never runs a check: a screen
// that polls this must not poll the node seven times a hit.
router.get('/balance-parity', requireAnyCategory(['treasury', 'blockchain']), async (req, res) => {
  try {
    const [latest, history, sync] = await Promise.all([
      getLatestParity(),
      ChainBalanceParity.findRecent({ limit: Number(req.query.limit) || 24 }).catch(() => []),
      Promise.resolve().then(() => getFlowSyncHealth()).catch(() => null),
    ]);
    return res.json({
      ok: true,
      toleranceBps: DIRECT_TOLERANCE_BPS,
      latest,
      // The verdict the operator acts on, per run, without shipping every
      // whole report to the client.
      history: (history || []).map((row) => ({
        computedAt: row.computedAt,
        verdict: row.verdict,
        height: row.height,
        durationMs: row.durationMs,
        triggeredBy: row.triggeredBy,
        unexplainedBase: row.identity?.unexplainedBase ?? null,
        findings: (row.findings || []).length,
      })),
      // What this process has seen since it started — the stored report is
      // chain/Mongo state, this is whether the components kept up with it.
      flowSync: sync ? { complete: sync.complete, components: sync.components, totalFailures: sync.totalFailures } : null,
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Runs one pass now: forces a fresh chain read (bypassing the mirror),
// recomputes the identity, re-compares every position with the ledger, and
// stores the snapshot. `?monitor=1` additionally takes the whole monitor path
// — metrics plus the admin alert — which is what the "check this works" button
// next to the hourly job wants.
router.post('/balance-parity/refresh', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const useMonitor = req.query.monitor === '1' || req.body?.monitor === true;
    const outcome = useMonitor
      ? await require('../jobs/chainParityMonitor').runChainParityMonitor({ triggeredBy: `admin:${req.user?.email ? User.decryptUserPii(req.user).email : 'unknown'}` })
      : { report: await runParityCheck({ persist: true, forceChainRefresh: true, triggeredBy: `admin:${req.user?.email ? User.decryptUserPii(req.user).email : 'unknown'}` }), sync: null, alertReasons: [], alerted: false };

    await auditLog('balance_parity_refresh', req.user, {
      verdict: outcome.report.verdict,
      height: outcome.report.chain?.height ?? null,
      findings: (outcome.report.findings || []).length,
      monitor: useMonitor,
    });
    chainAudit(req, 'admin_balance_parity_refresh', 'platform:balance-parity', {
      verdict: outcome.report.verdict,
      height: outcome.report.chain?.height ?? null,
    });
    return res.json({ ok: true, report: outcome.report, flowSync: outcome.sync, alertReasons: outcome.alertReasons, alerted: outcome.alerted });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(503).json({ ok: false, error: 'Balance check could not be completed', detail: err.message });
  }
});

// Has every component heard about every movement? `components[]` is the
// registry's own per-component counters, so "the wallet room pushed 4,112 times
// and the pool ledger updated 3,980" is visible as a shape rather than guessed.
router.get('/flow-sync/health', requireAnyCategory(['treasury', 'blockchain']), async (_req, res) => {
  try {
    const health = getFlowSyncHealth();
    const [open, byComponent] = await Promise.all([
      FlowSyncIncident.countOpen().catch(() => null),
      FlowSyncIncident.summarise({ sinceDays: Number(_req.query.days) || 7 }).catch(() => []),
    ]);
    return res.json({
      ok: true,
      ...health,
      incidents: {
        // null = could not be counted (no DB in this process). Reported as
        // unknown rather than as zero, because zero is an all-clear.
        open,
        openKnown: open !== null,
        byComponent: byComponent.map((row) => ({
          component: row._id, incidents: row.incidents, open: row.open, lastAt: row.lastAt, lastError: row.lastError,
        })),
      },
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

router.get('/flow-sync/incidents', requireAnyCategory(['treasury', 'blockchain']), async (req, res) => {
  try {
    const status = req.query.status === 'all' ? 'all' : 'open';
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const rows = status === 'open'
      ? await FlowSyncIncident.findOpen({ limit })
      : await FlowSyncIncident.find().sort({ at: -1 }).limit(limit).lean();
    return res.json({ ok: true, status, incidents: rows });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Closes an incident. Deliberately does not re-run the sync: resolving the
// record is a statement that the underlying movement has been dealt with (by
// /flow-sync/resync below, or by hand), and conflating the two would let an
// operator mark something healthy without anything actually having been
// re-synced.
router.post('/flow-sync/incidents/:id/resolve', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const note = String(req.body?.note || '').trim();
    if (!note) return res.status(400).json({ ok: false, error: 'A resolution note is required' });
    const resolved = await FlowSyncIncident.findByIdAndUpdate(
      req.params.id,
      {
        resolvedAt: new Date(),
        resolvedBy: (req.user?.email ? User.decryptUserPii(req.user).email : 'admin'),
        resolutionNote: note,
      },
      { new: true, lean: true },
    );
    if (!resolved) return res.status(404).json({ ok: false, error: 'Incident not found' });
    await auditLog('flow_sync_incident_resolved', req.user, { incident: req.params.id, component: resolved.component, note });
    return res.json({ ok: true, incident: resolved });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(500).json({ ok: false, error: 'internal error' });
  }
});

// Replays the component sync for recent ledger rows. This is the recovery path
// for "the backend was restarting while those purchases settled" or "the pool
// cache is distrusted": it writes nothing and moves nothing, it just makes every
// component re-read the state the journal already recorded.
//
// Only reserve-moving rows are replayed by default. A wallet push for a
// two-day-old reward would emit a socket update nobody is waiting for, while the
// pool ledger and the buy gate are exactly what a stale cache corrupts.
router.post('/flow-sync/resync', requireSuperAdmin, limiters.strict, async (req, res) => {
  try {
    const hours = Math.min(Number(req.body?.hours) || 6, 24 * 7);
    const limit = Math.min(Number(req.body?.limit) || 200, 1000);
    const includeInformational = req.body?.informational === true;
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);
    const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
    const query = { recordedAt: { $gte: since } };
    if (!includeInformational) query.affectsReserves = true;

    const rows = await LiquidityPoolActivity.find(query).sort({ recordedAt: -1 }).limit(limit).lean();
    const { syncFlow } = require('../services/flowSyncService');

    // Sequential on purpose: each handler is a cache invalidation or a socket
    // push, and replaying 200 of them concurrently would burst 200 wallet
    // balance reads at the node for a benefit nobody is measuring.
    const results = [];
    for (const row of rows) {
      // eslint-disable-next-line no-await-in-loop
      const outcome = await syncFlow({ ...row, row, source: 'resync', settled: row.status === 'success' });
      results.push(outcome);
    }
    const failed = results.reduce((sum, r) => sum + r.failed, 0);

    await auditLog('flow_sync_resync', req.user, {
      hours, limit, includeInformational, replayed: rows.length, failed,
    });
    chainAudit(req, 'admin_flow_sync_resync', 'platform:flow-sync', { replayed: rows.length, failed, hours });

    return res.json({
      ok: true,
      replayed: rows.length,
      failed,
      since: since.toISOString(),
      // Compact per-row outcomes; the full component list would be 5x the row
      // count for a screen that only needs to know whether anything failed.
      outcomes: results.map((r) => ({
        flow: r.flow, stage: r.stage, direction: r.direction, synced: r.synced, failed: r.failed,
      })),
    });
  } catch (err) {
    if (respondDriverError(res, err)) return;
    logger.error('adminPanel', { route: req.originalUrl, error: err.message || String(err) });
    return res.status(503).json({ ok: false, error: 'Resync could not run', detail: err.message });
  }
});

module.exports = router;
