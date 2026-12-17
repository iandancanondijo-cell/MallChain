const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { requireAdmin } = require('../middleware/adminAuth');
const requireAuth = require('../middleware/requireAuth');
const activityEvents = require('../services/activityEvents');
const logger = require('../utils/logger');
const idempotency = require('../middleware/idempotency');

const User = require('../models/user');
const TaskSubmission = require('../models/TaskSubmission');
const Campaign = require('../models/Campaign');
const CampaignOpen = require('../models/CampaignOpen');
const CampaignImpression = require('../models/CampaignImpression');
const WalletTransaction = require('../models/WalletTransaction');
const MallPointAccount = require('../models/MallPointAccount');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const ParticipationSnapshot = require('../models/ParticipationSnapshot');
const { getMallpointPeg } = require('../services/economyConstants');
const { autoAssignReviewers, checkAndResolve } = require('../services/minesReviewService');
const campaignLifecycle = require('../services/campaignLifecycle');
const { PLATFORMS, DEFAULT_DAILY_CAP_MLPTS, getDailyCapMlpts } = require('../config/socialRewardRates');
const { computeCampaignRate, clampMultiplier, MIN_CAMPAIGN_MULTIPLIER, MAX_CAMPAIGN_MULTIPLIER } = require('../services/rewardEngineService');
const { markActiveToday } = require('../utils/activityTracker');
const { syncMallPointAccount, requireWalletAddress } = require('../services/mallpointsService');
const { uploadProof, PROOFS_UPLOAD_DIR } = require('../middleware/upload');
const { appendAuditEvent } = require('../services/auditChainService');
const linkPolicy = require('../utils/linkPolicy');
const { privacyByAccount, isDiscoverable, isActivityShown } = require('../utils/profileVisibility');
const fs = require('fs');
const path = require('path');
const { respondFailure } = require('../utils/respondFailure');
const { notify } = require('../services/notify');

const SUBMISSION_CREATE_FIELDS = ['campaign_id', 'title', 'task_type', 'description', 'proof_url'];
const SUBMISSION_UPDATE_FIELDS = ['title', 'task_type', 'description', 'proof_url'];

// A submission that has already been paid or refused. The reviewer-vote path
// (minesReviewService.settle) and both admin approve/reject routes write one
// of these, and every route that moves money has to refuse to touch a
// submission already in the set — otherwise a second approval (or a late
// reviewer vote landing after an admin approval) pays the same task twice.
const TERMINAL_STATUSES = ['auto_approved', 'approved', 'rejected'];

// One appeal per rejection, filed by the miner inside this window. Filing
// reopens the row to the admin queue (assignment_status 'admin_review' so the
// reviewer sweep leaves it alone); the next admin decision resolves it.
const APPEAL_WINDOW_DAYS = Number(process.env.MINES_APPEAL_WINDOW_DAYS || 7);
const APPEAL_WINDOW_MS = APPEAL_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const APPEAL_REASON_MIN = 10;
const APPEAL_REASON_MAX = 500;

/**
 * Validates and normalizes an incoming `proof_url` for storage. Same rules on
 * every write path: an uploaded screenshot ref owned by this user and
 * present on disk, or a real http(s) URL. Anything else — including a
 * `javascript:` payload that would later fire on whoever reviews the
 * submission — is rejected with a message the submitter can act on.
 */
function storableProofUrl(value, userId) {
  return linkPolicy.assertStorableProofUrl(value, {
    userId,
    proofExistsOnDisk: (name) => fs.existsSync(path.join(PROOFS_UPLOAD_DIR, name)),
  });
}

function pick(obj, fields) {
  const out = {};
  for (const f of fields) {
    if (obj[f] !== undefined) out[f] = obj[f];
  }
  return out;
}

const _requireAuth = requireAuth();
const { requireVerifiedKyc } = require('../middleware/requireKyc');
function minesAuth(req, res, next) {
  _requireAuth(req, res, () => {
    req.userId = req.user?._id?.toString();
    next();
  });
}

// Funding a campaign escrows budget_mlpts out of the creator's own Mallpoints
// balance, so it is a transaction: earning (opening a task, submitting proof)
// stays open to an unverified account, spending does not.
const requireVerifiedTx = requireVerifiedKyc({ transactions: true });

function ok(data) { return { ok: true, data }; }
function fail(err, context = {}) {
  // Log full error internally with context
  logger.error('API error', { error: err.message || err, stack: err.stack, ...context });
  // Surface actual validation messages to the client (frontend reads `error`
  // key via minesApi unwrap()). Unexpected/internal errors stay generic to
  // avoid information leakage.
  if (typeof err === 'string') return { ok: false, error: err };
  if (err && err.name === 'ValidationError') {
    const details = Object.values(err.errors || {})
      .map((v) => v.message)
      .filter(Boolean)
      .join('; ');
    return { ok: false, error: details || err.message || 'Invalid request' };
  }
  if (err && err.name === 'CastError') {
    return { ok: false, error: `Invalid value for "${err.path}"` };
  }
  // Mongoose duplicate-key / other errors with a safe, purpose-written message
  if (err && err.name === 'MongoServerError' && err.code === 11000) {
    return { ok: false, error: 'Duplicate value for a unique field' };
  }
  return { ok: false, error: 'Invalid request' };
}
// For expected, safe-to-show rejections (validation, business-rule limits) —
// unlike fail(), which deliberately genericizes everything to avoid leaking
// internals on real errors, these messages are meant to be read by the user.
function badRequest(res, message, status = 400) {
  return res.status(status).json({ ok: false, error: message });
}

// A read that could not complete is reported as a read that could not complete.
// `fail()` above deliberately genericizes every message to "Invalid request" so
// a real error never leaks driver internals — correct for a 4xx the caller
// caused, wrong for a 5xx whose only remedy is to ask again. "Invalid request"
// on GET /leaderboard tells a reader their screen is broken when the database
// is, and the frontend has nothing honest left to show. Same
// `{ok:false, error, code}` shape respondFailure's 4xx branch produces, with
// the real cause kept in the log.
function failRead(err, context = {}) {
  logger.error('API error', { error: err?.message || err, stack: err?.stack, ...context });
  return { ok: false, error: 'The leaderboard could not be read right now.', code: 'leaderboard_unavailable' };
}

// Public: the base reward-rate table campaign creators pick from, and what
// participants see so they know what a given action is worth before doing it.
router.get('/reward-rates', (_req, res) => {
  res.json(ok({
    platforms: PLATFORMS,
    defaultDailyCapMlpts: DEFAULT_DAILY_CAP_MLPTS,
    minMultiplier: MIN_CAMPAIGN_MULTIPLIER,
    maxMultiplier: MAX_CAMPAIGN_MULTIPLIER,
  }));
});

// Public endpoints (no auth required) - return empty array if DB unavailable
router.get('/campaigns/active', async (_req, res) => {
  try {
    // Budget, not status alone, decides whether a campaign is still a task:
    // see services/campaignLifecycle for why "budget_remaining > 0" was the
    // wrong test (it advertised campaigns that could not pay one reward).
    const q = campaignLifecycle.fundableFilter();
    const rows = await Campaign.find(q).sort({ rate_per_task: -1 }).limit(50).lean();
    // `content_link` is deliberately not part of the list. A campaign link is
    // worth a reward, so it may only be handed out by POST
    // /campaigns/:id/open, which records the open and spends the slot. Any
    // other surface — an anchor in the card, a cached list, a shared link —
    // lets a participant reach the content without ever telling us, and then
    // "open once, then submit or forfeit" is a slogan instead of a rule.
    for (const row of rows) delete row.content_link;
    res.json(ok(rows));
  } catch (e) {
    // Return empty array if DB not configured for this collection
    res.json(ok([]));
  }
});

/**
 * campaign_id is Mixed and was written as a string by older paths, so every
 * lookup of a campaign's rows accepts both shapes.
 */
function campaignIdFilter(campaignId) {
  return { $in: [campaignId, String(campaignId)] };
}

/**
 * UTC calendar day as 'YYYY-MM-DD' — the same bucket `$dateToString` gives the
 * rewards aggregation below, so two series fetched different ways still line
 * up on one x-axis.
 */
function dayKey(when) {
  return new Date(when).toISOString().slice(0, 10);
}

/**
 * Note which campaigns appeared on this account's screen today.
 *
 * Upserted per (user, campaign, day) rather than per feed load, because the
 * metric being charted is "how many tasks crossed your window", not how many
 * times the browser asked. A refresh therefore cannot inflate it, and the
 * collection stays bounded at one row per task per day.
 *
 * Fire-and-forget on purpose, and called after the response is already sent:
 * a counter nobody can read is worth less than a Discover that stopped
 * working because the write failed.
 */
function recordImpressions(userId, campaigns) {
  if (!campaigns.length) return;
  const day = dayKey(Date.now());
  const now = new Date();
  CampaignImpression.bulkWrite(
    campaigns.map((c) => ({
      updateOne: {
        filter: { user_id: userId, campaign_id: c._id, day },
        update: { $set: { last_seen_at: now }, $setOnInsert: { first_seen_at: now } },
        upsert: true,
      },
    })),
    { ordered: false },
  ).catch((e) => logger.warn('campaign impressions not recorded', { error: e.message }));
}

/**
 * The participant's feed: what this account may still do, and nothing else.
 *
 * Three exclusions, each one a rule rather than a nicety:
 *  - campaigns the caller created — a creator must not merely be hidden from
 *    Discover, they must never be handed their own task at all (the same
 *    boundary is enforced where the money is, in /open and /submissions);
 *  - campaigns they have opened — that attempt is spent and the work now
 *    belongs to Participation as "finish your screenshot";
 *  - campaigns they have submitted — with reviewers, paid or refused, it has
 *    already crossed their path once and Discover must not show it again.
 *
 * `available_mlpts` is what the cards on this screen can actually pay this
 * account: rate x remaining slots per campaign, capped by what is left of that
 * campaign's budget. It is computed here rather than summed in the browser
 * because the slots a person has left is not list data — it is their history.
 */
router.get('/campaigns/available', minesAuth, async (req, res) => {
  try {
    const userId = String(req.userId);
    const [rows, opened, submitted] = await Promise.all([
      Campaign.find(campaignLifecycle.fundableFilter())
        .sort({ rate_per_task: -1 }).limit(200).lean(),
      CampaignOpen.distinct('campaign_id', { user_id: req.userId }),
      TaskSubmission.distinct('campaign_id', { miner_id: req.userId }),
    ]);
    const touched = new Set([...opened, ...submitted].map((id) => String(id)));
    const campaigns = rows
      .filter((c) => String(c.creator_id || '') !== userId)
      .filter((c) => !touched.has(String(c._id)))
      .slice(0, 50);
    for (const c of campaigns) delete c.content_link;
    const availableMlpts = campaigns.reduce((sum, c) => {
      const slots = Number(c.max_completions_per_user) || 1;
      const perCompletion = Number(c.rate_per_task) || 0;
      const left = Number(c.budget_remaining) || 0;
      return sum + Math.min(slots * perCompletion, left);
    }, 0);
    res.json(ok({
      campaigns,
      available_mlpts: Math.round(availableMlpts * 100) / 100,
    }));
    recordImpressions(userId, campaigns);
  } catch (e) { respondFailure(res, e, fail); }
});

/**
 * Link opens this account spent and never attached a screenshot to. Discover
 * drops a campaign the moment it is touched, so without this list the rule
 * "open once, then upload or forfeit" would strand the attempt: the offer has
 * to stay reachable somewhere until it is either completed or closed.
 */
router.get('/opens/pending', minesAuth, async (req, res) => {
  try {
    const userId = String(req.userId);
    const opens = await CampaignOpen.find({ user_id: req.userId, status: 'awaiting_proof' })
      .sort({ opened_at: -1 }).limit(50).lean();
    const ids = [...new Set(opens.map((o) => String(o.campaign_id)))];
    // campaign_id is Mixed, so a lookup accepts both stored shapes.
    const idFilter = ids.flatMap((id) => (
      mongoose.isValidObjectId(id) ? [new mongoose.Types.ObjectId(id), id] : [id]
    ));
    const rows = ids.length
      ? await Campaign.find({ _id: { $in: idFilter } })
        .select('title platform rate_per_task budget_remaining status creator_id').lean()
      : [];
    const byId = new Map(rows.map((c) => [String(c._id), c]));
    res.json(ok(opens.filter((o) => {
      // A row written before /open refused creators would otherwise keep
      // offering the creator their own task.
      const c = byId.get(String(o.campaign_id));
      return String(c?.creator_id || '') !== userId;
    }).map((o) => {
      const c = byId.get(String(o.campaign_id)) || null;
      return {
        open_id: String(o._id),
        campaign_id: String(o.campaign_id),
        slot: o.slot || 1,
        opened_at: o.opened_at || null,
        // Already released to this account by /open — showing it again costs
        // nothing, because the slot is spent either way.
        content_link: o.content_link || '',
        title: c?.title || '',
        platform: c?.platform || '',
        rate_per_task: c?.rate_per_task ?? null,
        campaign_status: c?.status || 'unknown',
        // Whether a screenshot filed now could actually be paid. A campaign
        // whose budget can no longer cover one reward still leaves this open
        // in the list; the participant has to be told to close it rather than
        // to keep chasing a screenshot that would be refused.
        campaign_fundable: c ? campaignLifecycle.isFundable(c) : false,
        budget_remaining: c?.budget_remaining ?? null,
      };
    })));
  } catch (e) { respondFailure(res, e, fail); }
});

/**
 * Close an open attempt without a screenshot.
 *
 * The attempt is already spent — Discover will not offer the campaign again —
 * but until now nothing could retire the pending open, so Participation kept
 * asking for a screenshot even when the participant had abandoned the task or
 * the campaign's budget could no longer pay for it. Forfeiting is explicit,
 * one-way and pays nothing: it makes "this slot earns nothing" a state the
 * participant chose instead of a prompt they keep dismissing.
 */
router.post('/opens/:id/forfeit', minesAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return badRequest(res, 'invalid open id', 400);
    const open = await CampaignOpen.findOne({ _id: req.params.id, user_id: req.userId }).lean();
    if (!open) return res.status(404).json(fail('open not found'));
    if (open.status === 'proof_submitted') {
      return badRequest(res, 'this open already has a screenshot filed — it is with review, not yours to close', 409);
    }
    // The status filter makes the close a claim: a submission racing this
    // forfeit either wins the open first (and the forfeit answers 409) or
    // loses to it, and never files proof against a forfeited slot.
    const row = await CampaignOpen.findOneAndUpdate(
      { _id: open._id, user_id: req.userId, status: 'awaiting_proof' },
      { $set: { status: 'forfeited', forfeited_at: new Date() } },
      { new: true }
    ).lean();
    if (!row) return badRequest(res, 'this open was filed or closed moments ago', 409);
    chainMinesAudit(req, 'mines_campaign_open_forfeited', `campaign:${open.campaign_id}`, {
      openId: String(open._id),
      slot: row.slot,
    });
    res.json(ok({ forfeited: true, open_id: String(row._id), slot: row.slot }));
  } catch (e) { respondFailure(res, e, fail); }
});

/**
 * Everything a participant needs to judge a task before spending their one
 * link open: who published it, when, what it pays, what is left of the
 * budget, what the owner actually asked for, and which stage of
 * open → screenshot → approval they are at.
 */
router.get('/campaigns/:id/task', minesAuth, async (req, res) => {
  try {
    const campaign = await Campaign.findById(req.params.id).lean();
    if (!campaign) return res.status(404).json(fail('campaign not found'));
    // A creator is not a participant, even as a reader. This endpoint is the
    // participant's view of a task, so reaching it for one's own campaign is
    // refused rather than rendered — "never meet your own creation" has to
    // hold for a deep link someone pastes in, not just for a list they scroll.
    if (String(campaign.creator_id || '') === String(req.userId)) {
      return badRequest(res, 'this campaign is yours — you cannot take part in your own task', 403);
    }

    const platformDef = PLATFORMS[campaign.platform];
    const activityDef = platformDef?.activities?.[campaign.activity_type];
    const allowance = Number(campaign.max_completions_per_user) || 1;

    const [opens, submissions, creator] = await Promise.all([
      CampaignOpen.find({ user_id: req.userId, campaign_id: campaignIdFilter(campaign._id) })
        .sort({ opened_at: 1 }).lean(),
      TaskSubmission.find({ miner_id: req.userId, campaign_id: campaignIdFilter(campaign._id) })
        .sort({ created_at: -1 })
        .select('status assignment_status reward_amount reward_currency created_at completed_at rejection_note proof_url task_type')
        .lean(),
      campaign.creator_id
        ? User.findById(campaign.creator_id).select('username name banned role').lean()
        : Promise.resolve(null),
    ]);

    const openableLink = linkPolicy.isSafeExternalUrl(campaign.content_link);
    let linkHost = null;
    if (openableLink) {
      try { linkHost = new URL(String(campaign.content_link).trim()).hostname.replace(/^www\./, ''); } catch (_) { /* left null */ }
    }
    const pendingOpen = opens.find((o) => o.status === 'awaiting_proof');
    res.json(ok({
      task: {
        id: String(campaign._id),
        title: campaign.title || '',
        description: campaign.description || '',
        directive: campaign.directive || '',
        platform: campaign.platform || '',
        platform_label: platformDef?.label || campaign.platform || '',
        activity_type: campaign.activity_type || '',
        activity_label: activityDef?.label || campaign.activity_type || '',
        status: campaign.status,
        created_at: campaign.created_at || null,
        updated_at: campaign.updated_at || null,
      },
      owner: {
        // Username only — the legal name and email are never published on a
        // participant-facing endpoint.
        display_name: String(creator?.username || '').trim() || null,
        banned: creator?.banned === true,
      },
      reward: {
        rate_per_task: Number(campaign.rate_per_task) || 0,
        currency: 'MLPTS',
        daily_cap_mlpts: getDailyCapMlpts(campaign.platform),
        // The promise the whole flow is built on: nothing is credited when the
        // link opens, and nothing is credited when the screenshot uploads.
        paid_when: 'reviewers approve the proof',
      },
      budget: {
        funded: Number.isFinite(campaign.budget_total) ? campaign.budget_total : null,
        remaining: Number(campaign.budget_remaining) || 0,
        completions: Number(campaign.completions_count) || 0,
        // Remaining divided by rate — what the campaign can still pay for.
        // Null when there is no rate to divide by. A campaign that is out of
        // budget reports 0 and `accepting: false`; the screen must not offer
        // a link it knows cannot be paid.
        rewards_left: Number(campaign.rate_per_task) > 0
          ? Math.floor(Math.max(0, Number(campaign.budget_remaining) || 0) / Number(campaign.rate_per_task))
          : null,
        accepting: campaignLifecycle.isFundable(campaign),
      },
      rules: {
        max_completions_per_user: allowance,
        cooldown_seconds: Number(campaign.cooldown_seconds) || 0,
      },
      link: {
        openable: openableLink,
        host: linkHost,
        // The address itself is only ever released by POST /campaigns/:id/open
        // (or below, for a slot that is already spent), so no listing, cache or
        // shared link can hand out a task without burning an open.
        released: Boolean(pendingOpen),
      },
      me: {
        allowance,
        openings_used: opens.length,
        openings_left: Math.max(0, allowance - opens.length),
        pending_open: pendingOpen
          ? {
              slot: pendingOpen.slot,
              opened_at: pendingOpen.opened_at,
              // Already spent slots keep showing their destination: a popup
              // blocker or a reload must not destroy the only open a
              // participant is allowed. It is the *second* open that is gone.
              content_link: pendingOpen.content_link,
            }
          : null,
        rewarded_submissions: submissions.filter((s) => s.status !== 'rejected').length,
        submissions: submissions.map((s) => ({
          id: String(s._id),
          status: s.status,
          assignment_status: s.assignment_status,
          reward_amount: s.reward_amount,
          currency: s.reward_currency || 'MLPTS',
          created_at: s.created_at,
          completed_at: s.completed_at || null,
          rejection_note: s.rejection_note || null,
          proof_url: s.proof_url || '',
        })),
      },
    }));
  } catch (e) { respondFailure(res, e, fail); }
});

/**
 * Spend one link open. Returns the task destination exactly once per slot:
 * the record it writes is what makes the second click, the refresh and the
 * second device all hit the same wall.
 */
router.post('/campaigns/:id/open', minesAuth, async (req, res) => {
  try {
    const campaign = await Campaign.findById(req.params.id).lean();
    if (!campaign) return res.status(404).json(fail('campaign not found'));
    if (!campaignLifecycle.isFundable(campaign)) {
      // "out of budget" here means the remaining budget cannot cover one more
      // reward, not merely that it is zero — see services/campaignLifecycle.
      // Issuing a link the approval step could not pay would burn the
      // participant's single open on a task that can never be rewarded.
      return badRequest(res, campaign.status !== 'active'
        ? `campaign is ${campaign.status} — no task links are being issued`
        : 'campaign budget can no longer cover one reward — no task links are being issued');
    }
    if (!linkPolicy.isSafeExternalUrl(campaign.content_link)) {
      return badRequest(res, 'this campaign published no openable task link — the owner must fix the address before it can be attempted');
    }
    if (!campaign.creator_id) return badRequest(res, 'campaign has no creator — cannot validate task origin');
    // A creator is not a participant in their own campaign. Without this, the
    // budget they funded could be paid straight back to themselves through the
    // reviewer path, and "never meet your own creation" would only be a rule
    // about which list the campaign appears in.
    if (String(campaign.creator_id) === String(req.userId)) {
      return badRequest(res, 'this campaign is yours — you cannot open or complete your own task', 403);
    }
    const creator = await User.findById(campaign.creator_id).select('banned creator_level role').lean();
    if (!creator) return badRequest(res, 'campaign creator no longer exists');
    if (creator.banned === true) return badRequest(res, 'campaign creator is banned — this task is closed');
    if ((creator.role === 'admin' || creator.role === 'superadmin') ? false : (Number(creator.creator_level) || 0) < 1) {
      return badRequest(res, 'campaign creator is no longer authorized to run campaigns');
    }

    const allowance = Number(campaign.max_completions_per_user) || 1;
    const filter = { user_id: req.userId, campaign_id: campaignIdFilter(campaign._id) };
    const opens = await CampaignOpen.find(filter).sort({ opened_at: 1 }).lean();
    const pending = opens.find((o) => o.status === 'awaiting_proof');
    if (pending) {
      return res.status(409).json({
        ok: false,
        error: `you opened this task ${pending.slot ? `for slot ${pending.slot}` : 'already'} — the link does not open twice. Upload the screenshot or this slot earns nothing.`,
      });
    }
    if (opens.length >= allowance) {
      return res.status(409).json({
        ok: false,
        error: `all ${allowance} link open${allowance === 1 ? '' : 's'} for this campaign are spent — a task you opened without submitting proof cannot be reopened`,
      });
    }

    // The same bounds POST /submissions applies. Checked before the open is
    // burned, because failing the cap or the cooldown afterwards would leave
    // the participant with a spent slot and no way to use it.
    const abuseCheck = await checkCampaignAbuseLimits(req.userId, campaign._id, null);
    if (!abuseCheck.ok) return badRequest(res, abuseCheck.error, 429);

    const row = await CampaignOpen.create({
      campaign_id: campaign._id,
      user_id: req.userId,
      slot: opens.length + 1,
      content_link: String(campaign.content_link).trim(),
    });

    chainMinesAudit(req, 'mines_campaign_link_opened', `campaign:${campaign._id}`, {
      userId: req.userId,
      slot: row.slot,
    });

    res.json(ok({
      opened: true,
      slot: row.slot,
      allowance,
      opened_at: row.opened_at,
      content_link: row.content_link,
    }));
  } catch (e) {
    // The unique (user_id, campaign_id, slot) index is the tie-breaker when
    // two clicks race for the same slot; only one of them may win a link.
    if (e?.code === 11000) {
      return res.status(409).json({ ok: false, error: 'this task link was already opened by your account — upload the screenshot for the open you already have' });
    }
    res.status(400).json(fail(e));
  }
});

router.get('/campaigns/creator/:creatorId', async (req, res) => {
  try {
    const { creatorId } = req.params;
    const rows = await Campaign.find({ creator_id: creatorId }).sort({ created_at: -1 }).limit(100).lean();
    // The owner's own list has to say what participants can see: a campaign
    // that ran out of budget still reads 'active' in this collection (budget,
    // not status, decides availability), so `fundable` and the performance
    // figures are what keep an owner from wondering why a live-looking
    // campaign is no longer offered anywhere.
    res.json(ok(rows.map((c) => ({
      ...c,
      fundable: campaignLifecycle.isFundable(c),
      performance: campaignLifecycle.performanceSummary(c),
    }))));
  } catch (e) { respondFailure(res, e, fail); }
});

// Public: top Campaign Participants by what Mines actually paid them.
//
// This used to rank every account by their *current* mlpts_balance and label
// it "lifetime Mallpoints" — so the board rewarded anyone who had never
// completed a task but had received a referral credit, and a top miner who
// spent or staked their points fell down it. It also fell back to an email
// local-part as the display name for users without a username, leaking a
// piece of a PII field on an unauthenticated endpoint.
// Now: sum the settled rewards on this user's approved submissions, show a
// username or an anonymous handle, and skip banned accounts.
//
// How many rows the board displays. It is a display limit and nothing else,
// which is why it is applied LAST — see rankedParticipants().
const BOARD_LIMIT = 50;

/**
 * The accounts behind a set of grouped miner ids, in ONE read, keyed by the
 * same string the grouping produced.
 *
 * miner_id is Mixed and is written as `req.userId` — a string — while
 * users._id is an ObjectId, so the two cannot be joined by value directly.
 * This used to be a `$lookup` inside the aggregation that projected
 * `idStr: {$toString:'$_id'}` and matched with `$expr $eq`: an expression
 * match the `_id` index cannot serve, so every row on the board paid for a
 * full scan of the users collection. Converting the ids here and issuing one
 * `_id: {$in: [...]}` read uses the index instead, and is the same shape
 * /opens/pending and /campaigns/available already use.
 *
 * Ids that are not valid ObjectIds resolve to no account and are therefore
 * dropped by the caller as "user row gone" — which is what they are.
 */
async function accountsByIdStrings(idStrings) {
  const objectIds = [...new Set(idStrings)]
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  if (!objectIds.length) return new Map();
  const rows = await User.find({ _id: { $in: objectIds } })
    .select('username banned rank_points avatarUrl')
    .lean();
  return new Map(rows.map((u) => [String(u._id), u]));
}

/**
 * EVERY rankable participant, in rank order — not "the top 50".
 *
 * Both halves of that sentence matter:
 *  - the board limit is applied by the caller, after banned and deleted
 *    accounts are dropped. Doing it the other way round (limit, then filter)
 *    is what made the board show 43 rows and renumber everybody under a
 *    dropped account, so "top 50" silently meant "top 50 minus whoever the
 *    users collection would not vouch for";
 *  - the full set is what makes a rank a fact about the participant pool
 *    rather than about a page. /leaderboard/me needs it to state "57th of
 *    120", and any rank a caller could not see in the rows would otherwise be
 *    a guess.
 *
 * The rules themselves are deliberately kept in this one function so the
 * public board and a person's own rank can never disagree about who is
 * rankable or in what order.
 *
 * Each row also carries what the account's own privacy switches allow others
 * to see about it, because this route is unauthenticated:
 *  - `identified` (from profileVisibility) gates the NAME and the PROFILE
 *    PICTURE. Without it the board was publishing a face next to what was
 *    meant to be an anonymous `participant xxxxxx` handle — a picture that
 *    undoes the anonymity the handle exists to provide. When the settings
 *    read itself fails this fails CLOSED: an anonymous-looking row is a
 *    modestly less informative row, not a false claim.
 *  - `activityVisible` (from showActivity, which Profile & Settings promises
 *    controls "mining streaks and completed tasks in the leaderboard views")
 *    gates whether the row is LISTED at all — see listableParticipants().
 *    This one fails OPEN, because the schema default is visible and dropping
 *    every row during a Mongo blip would answer "nobody has earned anything",
 *    which the file's own tests treat as a lie.
 *
 * Rank, earned and tasks stay computed over the whole pool either way: a
 * privacy switch changes what a reader is shown, not who is in the ranking.
 */
async function rankedParticipants() {
  const groups = await TaskSubmission.aggregate([
    { $match: { status: { $in: ['auto_approved', 'approved'] }, miner_id: { $ne: null } } },
    { $group: { _id: { $toString: '$miner_id' }, earnedMlpts: { $sum: '$reward_amount' }, tasks: { $sum: 1 } } },
    // `_id` closes the ordering: two accounts with the same Mallpoints AND the
    // same task count used to fall through to whatever order the aggregation
    // happened to return, which could shuffle between two page loads and show
    // the same person at 12th and then 13th for no reason they could see.
    { $sort: { earnedMlpts: -1, tasks: -1, _id: 1 } },
  ]);

  const accounts = await accountsByIdStrings(groups.map((g) => g._id));
  const privacy = await privacyByAccount([...accounts.keys()]);

  return groups
    .filter((g) => {
      const u = accounts.get(g._id);
      // No account, or a banned one: not rankable. A submission whose user row
      // is gone cannot be shown as a name, and a banned account must not be
      // advertised as a winner.
      return Boolean(u) && u.banned !== true;
    })
    .map((g, i) => {
      const u = accounts.get(g._id);
      // Username or an anonymous handle built from the id — never an email
      // local-part, which is what this line used to fall back to. The handle
      // is also what an account that has hidden its profile is shown as, so
      // hiding costs a name and not a place.
      const anonymous = `participant ${String(g._id).slice(-6)}`;
      const identified = isDiscoverable(privacy, g._id);
      return {
        id: g._id,
        name: identified && u.username ? u.username : anonymous,
        identified,
        activityVisible: isActivityShown(privacy, g._id),
        earned: g.earnedMlpts || 0,
        tasks: g.tasks || 0,
        rankPoints: u.rank_points || 0,
        avatarUrl: identified ? (u.avatarUrl || null) : null,
        position: i + 1,
      };
    });
}

/**
 * The rows a public board may list, taken out of the FULL ranking.
 *
 * A participant who has hidden their activity keeps their place: `position`
 * is a fact about the whole pool, and being #4 with the third row missing is
 * the truth, whereas renumbering everyone below a hidden account would make
 * the visible rows disagree with /leaderboard/me. What disappears is the row
 * itself, and the count of what disappeared travels with the answer so the
 * page can state "2 ranked participants are not listed" instead of leaving a
 * gap for a reader to interpret as a bug.
 */
function listableParticipants(ranked) {
  const entries = ranked.filter((r) => r.activityVisible !== false);
  return { entries, notListed: ranked.length - entries.length };
}

router.get('/leaderboard', async (_req, res) => {
  try {
    const { entries, notListed } = listableParticipants(await rankedParticipants());
    res.json(ok({
      entries: entries.slice(0, BOARD_LIMIT),
      // Without totalParticipants a 50-row board is indistinguishable from a
      // 50-participant platform, and "ranked 50th" reads as "there is nobody
      // better anywhere".
      meta: {
        totalParticipants: entries.length + notListed,
        boardLimit: BOARD_LIMIT,
        // How many ranked participants this list does not show because they
        // hid their activity. Without it the rows below the hidden one are
        // numbered strangely with no explanation, and "top 50 of 52" cannot
        // be distinguished from "top 50 of 50, two of which vanished".
        activityHidden: notListed,
      },
    }));
  } catch (e) {
    // A failure to READ is not an empty board. Answering `ok([])` here rendered
    // "No participants yet" during a Mongo outage — a lie that also told the
    // reader there was nothing to retry.
    respondFailure(res, e, failRead, { route: 'mines_leaderboard' });
  }
});

/**
 * The signed-in account's true position, over the whole rankable pool rather
 * than the 50 rows the public board happens to display.
 *
 * Before this existed the frontend found "your rank" by searching the top-50
 * array, so anyone ranked 51st was told nothing at all — including the people
 * most likely to care, who had earned rewards and could not see where they
 * counted. Same rankedParticipants() rules, so this and /leaderboard cannot
 * disagree about the ordering or about who is rankable.
 */
router.get('/leaderboard/me', minesAuth, async (req, res) => {
  try {
    const ranked = await rankedParticipants();
    const me = ranked.find((r) => r.id === String(req.userId)) || null;
    res.json(ok({
      // Not a 404 and not a zero: having nothing approved yet is a real state
      // of the account, and `rank: null` with the count beside it says exactly
      // that instead of implying the server does not know.
      ranked: Boolean(me),
      rank: me ? me.position : null,
      earned: me ? me.earned : 0,
      tasks: me ? me.tasks : 0,
      totalParticipants: ranked.length,
      boardLimit: BOARD_LIMIT,
    }));
  } catch (e) {
    respondFailure(res, e, failRead, { route: 'mines_leaderboard_me' });
  }
});

// Authenticated endpoints
// Tamper-evident chain audit for the admin-privileged mutations in this
// file (campaign CRUD, submission review, balance credit/deduct). The
// append is non-fatal and serialized inside the service.
function chainMinesAudit(req, action, target, payload = {}) {
  const u = req.user || {};
  return appendAuditEvent({ id: String(u._id || u.id || 'admin'), role: String(u.role || 'admin') }, action, target, payload);
}

router.post('/campaigns', requireAdmin, async (req, res) => {
  try {
    const body = { ...req.body };
    // Same rule as self-serve creation: even an admin-authored campaign must
    // not publish a link the participant UI cannot safely open.
    if (body.content_link !== undefined) {
      try {
        body.content_link = linkPolicy.assertStorableContentLink(body.content_link);
      } catch (e) {
        return badRequest(res, e.message);
      }
    }
    const row = await Campaign.create(body);
    chainMinesAudit(req, 'mines_campaign_created', `campaign:${row._id}`, { title: req.body?.title ?? null });
    res.json(ok(row));
  } catch (e) { res.status(400).json(fail(e)); }
});

// Self-serve campaign creation: any user can bring a content link +
// description, pick a platform/activity and a budget multiplier, and fund
// it from their own Mallpoints balance. rate_per_task is always
// server-computed (Base Reward x Campaign Multiplier) from the rate table —
// never trusted from the client — so a creator can't just declare an
// arbitrary payout. budget_mlpts is escrowed out of the creator's balance
// immediately so a campaign can never promise more than it can pay.
router.post('/campaigns/create', minesAuth, requireVerifiedTx, async (req, res) => {
  const { platform, activity_type, content_link, description, directive, multiplier, budget_mlpts } = req.body || {};

  const platformDef = PLATFORMS[platform];
  if (!platformDef) return badRequest(res, `unknown platform: ${platform}`);
  if (!platformDef.activities[activity_type]) {
    return badRequest(res, `unknown activity "${activity_type}" for platform "${platform}"`);
  }

  const budget = Number(budget_mlpts);
  if (!Number.isFinite(budget) || budget <= 0) {
    return badRequest(res, 'budget_mlpts must be a positive number');
  }
  if (!content_link || typeof content_link !== 'string') {
    return badRequest(res, 'content_link is required');
  }
  // The link is published to every participant as a clickable "open the task"
  // target, so it goes through the same allowlist as proof links: an http(s)
  // URL only. `new URL("javascript:…")` parses, so a scheme check — not a
  // parse check — is what keeps a creator from shipping a payload that runs
  // in each participant's session.
  let safeContentLink;
  try {
    safeContentLink = linkPolicy.assertStorableContentLink(content_link);
  } catch (e) {
    return badRequest(res, e.message);
  }

  const clampedMultiplier = clampMultiplier(multiplier);
  const ratePerTask = computeCampaignRate({ platform, activity: activity_type, multiplier: clampedMultiplier });
  if (ratePerTask === null) return badRequest(res, 'could not compute a rate for this platform/activity');
  if (budget < ratePerTask) {
    return badRequest(res, `budget_mlpts must cover at least one completion (${ratePerTask} MLPTS)`);
  }

  try {
    const session = await mongoose.startSession();
    let campaign;
    try {
      await session.withTransaction(async () => {
        // Campaigns spend purchased Mallpoints only — points earned from tasks
        // are reserved for conversion to Mallcoin. The atomic guard on
        // mlpts_purchased_balance enforces that without a read-then-write race.
        const user = await User.findOneAndUpdate(
          { _id: req.userId, mlpts_purchased_balance: { $gte: budget } },
          { $inc: { mlpts_balance: -budget, mlpts_purchased_balance: -budget } },
          { session, new: true }
        );
        if (!user) {
          throw new Error('insufficient purchased Mallpoints — campaigns can be funded only with purchased Mallpoints (earned Mallpoints convert to Mallcoin instead)');
        }

        const created = await Campaign.create([{
          creator_id: req.userId,
          title: `${platformDef.label} — ${activity_type.replace(/_/g, ' ')}`,
          description: description || '',
          content_link: safeContentLink,
          directive: directive || '',
          platform,
          activity_type,
          base_rate_mlpts: ratePerTask / clampedMultiplier,
          multiplier: clampedMultiplier,
          rate_per_task: ratePerTask,
          budget_total: budget,
          budget_remaining: budget,
          status: 'active',
        }], { session });
        campaign = created[0];

        await WalletTransaction.create([{
          user_id: req.userId,
          type: 'debit',
          amount: budget,
          currency: 'MLPTS',
          description: `Campaign funding — ${platformDef.label} ${activity_type}`,
        }], { session });

        // GATE 61: Synchronize campaign debit to MallPointAccount for conversion consistency
        await syncMallPointAccount(User.decryptUserPii(user).walletAddress, -budget, session, {
          userId: req.userId,
          flow: 'mines_campaign_create',
          bucket: 'purchased',
        });
      });
    } finally {
      session.endSession();
    }

    res.json(ok(campaign));
  } catch (e) {
    if (e.message === 'insufficient purchased Mallpoints — campaigns can be funded only with purchased Mallpoints (earned Mallpoints convert to Mallcoin instead)') {
      return badRequest(res, e.message);
    }
    respondFailure(res, e, fail, { operation: 'campaign_create', userId: req.userId });
  }
});

router.put('/campaigns/:id', requireAdmin, async (req, res) => {
  try {
    // Whitelist allowed fields — $set: req.body would let an attacker set
    // any model field (budget, creatorId, status, etc.).
    const allowed = ['title', 'description', 'platform', 'status', 'budget', 'endDate', 'rewardPerVerification'];
    const updates = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) updates[key] = req.body[key];
    }
    const row = await Campaign.findByIdAndUpdate(req.params.id, { $set: updates }, { new: true }).lean();
    if (!row) return res.status(404).json(fail('campaign not found'));
    chainMinesAudit(req, 'mines_campaign_updated', `campaign:${req.params.id}`, { updatedFields: Object.keys(updates) });
    res.json(ok(row));
  } catch (e) { res.status(400).json(fail(e)); }
});

router.get('/profile/me', minesAuth, async (req, res) => {
   try {
     const raw = await User.findById(req.userId).lean();
     if (!raw) return res.status(404).json(fail('user not found'));
     const u = User.decryptUserPii(raw);
     res.json(ok({
       id: u._id.toString(),
       username: u.username || null,
       name: u.name || null,
       email: u.email,
       phone: u.phone || null,
       role: u.role,
       creator_level: u.creator_level,
       mlpts_balance: u.mlpts_balance || 0,
       mlpts_purchased_balance: Math.min(u.mlpts_balance || 0, u.mlpts_purchased_balance || 0),
       mallcoin_balance: u.mallcoin_balance || 0,
       streak_count: u.streak_count || 0,
       tasks_completed: u.tasks_completed || 0,
       rank_points: u.rank_points || 0,
       fraud_strikes: u.fraud_strikes || 0,
       fraud_status: u.fraud_status || 'clear',
       created_at: (u.createdAt || u.created_at)?.toISOString() || new Date().toISOString(),
       updated_at: (u.updatedAt || u.updated_at)?.toISOString() || new Date().toISOString()
     }));
   } catch (e) { respondFailure(res, e, fail); }
 });

router.put('/profile', minesAuth, async (req, res) => {
  try {
    // Hydrated doc + save(), not findByIdAndUpdate: the pre('save') hook is
    // what encrypts phone and recomputes phone_blind. A $set through
    // findByIdAndUpdate would store plaintext phone and leave the blind
    // index pointing at the old value.
    const u = await User.findById(req.userId);
    if (!u) return res.status(404).json(fail('user not found'));
    if (req.body.username !== undefined) u.username = req.body.username;
    if (req.body.phone !== undefined) u.phone = req.body.phone;
    await u.save();
    const plain = User.decryptUserPii(u);
    delete plain.password;
    res.json(ok(plain));
  } catch (e) { res.status(400).json(fail(e)); }
});

router.get('/transactions', minesAuth, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit || '30', 10), 100);
    const rows = await WalletTransaction.find({ user_id: req.userId }).sort({ created_at: -1 }).limit(limit).lean();
    res.json(ok(rows));
  } catch (e) { respondFailure(res, e, fail); }
});

router.post('/transactions', minesAuth, async (req, res) => {
  try {
    const allowed = pick(req.body, ['type', 'amount', 'currency', 'description', 'reference_id', 'reference_type']);
    const row = await WalletTransaction.create({ ...allowed, user_id: req.userId });
    res.json(ok(row));
  } catch (e) { res.status(400).json(fail(e)); }
});

/**
 * What a submission is doing, in the participant's words rather than the
 * database's. `status: 'manual_review'` and `assignment_status: 'voting'` are
 * two columns; a person reading their own task wants one answer, and the same
 * row has to read the same way on every Mines panel (the frontend's
 * submissionState() keeps the four-way chip vocabulary this maps onto).
 *
 * Vote counts decide the difference between "with reviewers" meaning *nobody has
 * looked at it yet* and *half the panel has said no*, which is the only part of
 * a pending reward a participant can act on.
 */
function participationPhase(submission) {
  const s = submission || {};
  if (s.status === 'approved' || s.status === 'auto_approved') return 'awarded';
  if (s.status === 'rejected') return 'refused';
  if (['vote_complete', 'admin_review'].includes(s.assignment_status)) return 'with_admin';
  const votes = s.votes || {};
  if (['assigned', 'voting'].includes(s.assignment_status) && votes.assigned > 0) {
    return votes.cast > 0 ? 'voting' : 'waiting_first_vote';
  }
  return 'queued';
}

/**
 * Add the task's name, the account that published it, and the running vote
 * tally to a participant's own submissions.
 *
 * The publisher is a display name or nothing: an email local-part on someone
 * else's task would be PII on a participant-facing screen, and a raw ObjectId
 * answers no question. campaign_id/creator_id are Mixed and were written as
 * strings before they were ObjectIds, so both shapes are matched, the same way
 * /opens/pending and the pending-reward lookup already do it.
 */
async function hydrateParticipation(submissions) {
  if (!submissions.length) return submissions;

  const campaignIds = [...new Set(submissions.map((s) => String(s.campaign_id || '')).filter(Boolean))];
  const idFilter = campaignIds.flatMap((id) => (
    mongoose.isValidObjectId(id) ? [new mongoose.Types.ObjectId(id), id] : [id]
  ));
  const campaigns = idFilter.length
    ? await Campaign.find({ _id: { $in: idFilter } })
      .select('title creator_id status rate_per_task').lean()
    : [];
  const byCampaign = new Map(campaigns.map((c) => [String(c._id), c]));

  const creatorIds = [...new Set(campaigns.map((c) => String(c.creator_id || '')).filter(Boolean))]
    .filter(mongoose.isValidObjectId);
  const creators = creatorIds.length
    ? await User.find({ _id: { $in: creatorIds } }).select('username name').lean()
    : [];
  const byCreator = new Map(creators.map((u) => [String(u._id), u]));

  return submissions.map((s) => {
    const c = byCampaign.get(String(s.campaign_id || '')) || null;
    const creator = c ? byCreator.get(String(c.creator_id || '')) : null;
    const assigned = Array.isArray(s.assigned_validators) ? s.assigned_validators.length : 0;
    const cast = s.validator_votes && typeof s.validator_votes === 'object'
      ? Object.keys(s.validator_votes).length
      : (Number(s.votes_yes) || 0) + (Number(s.votes_no) || 0);
    const votes = {
      yes: Number(s.votes_yes) || 0,
      no: Number(s.votes_no) || 0,
      cast,
      // `votes_required` is the panel size the votes were collected from; the
      // number of votes that must be cast before a verdict is possible is the
      // 2/3 quorum minesReviewService.checkAndResolve() applies.
      required: Number(s.votes_required) || assigned,
      assigned,
      quorum: assigned ? Math.ceil((assigned * 2) / 3) : (Number(s.votes_required) || 0),
      yes_weight: Number(s.votes_yes_weight) || 0,
      no_weight: Number(s.votes_no_weight) || 0,
    };
    const deadline = s.voting_deadline ? new Date(s.voting_deadline) : null;
    const rejectedAt = s.completed_at || s.updated_at || s.created_at;
    const appealDeadline = s.status === 'rejected' && rejectedAt
      ? new Date(new Date(rejectedAt).getTime() + APPEAL_WINDOW_MS)
      : null;
    const appealable = Boolean(
      appealDeadline
      && !Number.isNaN(appealDeadline.getTime())
      && !s.appeal
      && appealDeadline > new Date()
    );
    const hydrated = {
      ...s,
      campaign_title: c?.title || s.title || null,
      publisher: String(creator?.username || '').trim() || null,
      campaign_status: c?.status || null,
      rate_per_task: c?.rate_per_task ?? s.reward_amount ?? null,
      votes,
      voting_deadline: deadline && Number.isFinite(deadline.getTime()) ? deadline.toISOString() : null,
      can_appeal: appealable,
      appeal_deadline: appealDeadline && Number.isFinite(appealDeadline.getTime()) ? appealDeadline.toISOString() : null,
    };
    return { ...hydrated, phase: participationPhase(hydrated) };
  });
}

router.get('/submissions/me', minesAuth, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit || '20', 10), 100);
    const page = Math.max(parseInt(req.query.page || '0', 10), 0);
    // Hydrated documents, not .lean(): a submission whose voting window has
    // closed still has to be settle()d, and settle() saves. There is no
    // scheduler in this codebase, so reads are the sweep — reviewers already
    // resolve expired tasks when they open their queue
    // (taskAssignment.js /my-assigned); before this, a task assigned to
    // reviewers who never opened the app stayed "pending" for its owner
    // forever, with the campaign budget stuck behind it.
    const rows = await TaskSubmission.find({ miner_id: req.userId })
      .sort({ created_at: -1 }).skip(page * limit).limit(limit);

    const out = [];
    for (const t of rows) {
      let doc = t;
      if (['assigned', 'voting'].includes(t.assignment_status)
        && t.voting_deadline && new Date(t.voting_deadline) < new Date()) {
        try {
          const resolved = await checkAndResolve(t);
          if (resolved) doc = resolved;
        } catch (e) {
          // A settlement that cannot complete (e.g. the miner has no linked
          // wallet yet) must not blank the list — show it as still pending.
          logger.error('minesSweep', { submissionId: String(t._id), error: e.message || String(e) });
        }
      }
      out.push(doc.toObject ? doc.toObject() : doc);
    }

    res.json(ok(await hydrateParticipation(out)));
  } catch (e) { respondFailure(res, e, fail); }
});

/**
 * Earnings summary for the Mines panels — computed from what the server
 * actually paid, not from the wallet ledger.
 *
 * The Earnings/Analytics screens used to sum every MLPTS *credit* in
 * WalletTransaction and label it "Total earned from campaigns", which counted
 * referral payouts, conversions and admin credits as if they were mining
 * rewards and left the "avg reward/task" figure wrong whenever any of those
 * existed. Mining earnings only exist as settled TaskSubmissions, so that is
 * what this reads: reward_amount on each approved submission, its completed_at
 * for the window, and — for still-open ones — the campaign's committed
 * rate_per_task as the amount at stake.
 *
 * It also answers the owner's other question, "what appeared against what I
 * did", as `activity`: per day, `shown` from the impressions the Discover feed
 * recorded, `opened` from CampaignOpen, `done` from submissions and `paid_*`
 * from settled rewards. `impressions_since` is the first day that counting
 * existed, because any earlier day would read as an empty screen when it was
 * simply an unmeasured one.
 */
router.get('/earnings/summary', minesAuth, async (req, res) => {
  try {
    const userId = req.userId;
    const approvedStatuses = ['auto_approved', 'approved'];
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [byStatus, weekly, balanceRow] = await Promise.all([
      TaskSubmission.aggregate([
        { $match: { miner_id: userId } },
        { $group: { _id: '$status', count: { $sum: 1 }, mlpts: { $sum: '$reward_amount' } } },
      ]),
      TaskSubmission.aggregate([
        { $match: { miner_id: userId, status: { $in: approvedStatuses }, completed_at: { $gte: weekAgo } } },
        { $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$completed_at' } },
          mlpts: { $sum: '$reward_amount' },
          count: { $sum: 1 },
        } },
        { $sort: { _id: 1 } },
      ]),
      User.findById(userId).select('mlpts_balance tasks_completed').lean(),
    ]);

    const tally = (statuses) => byStatus.reduce((acc, r) => (
      statuses.includes(r._id) ? { count: acc.count + r.count, mlpts: acc.mlpts + (r.mlpts || 0) } : acc
    ), { count: 0, mlpts: 0 });

    const approved = tally(approvedStatuses);
    const rejected = tally(['rejected']);
    const openCounts = byStatus
      .filter((r) => !TERMINAL_STATUSES.includes(r._id))
      .reduce((acc, r) => acc + r.count, 0);

    // What the still-open submissions could pay if approved. Same tolerant
    // lookup as checkCampaignAbuseLimits: campaign_id is Mixed and has been
    // written as a string, so a plain localField/foreignField join against
    // campaigns._id matches nothing.
    const openPending = await TaskSubmission.aggregate([
      { $match: { miner_id: userId, status: { $nin: TERMINAL_STATUSES } } },
      { $lookup: {
        from: 'campaigns',
        let: { cid: { $toString: '$campaign_id' } },
        pipeline: [
          { $project: { idStr: { $toString: '$_id' }, rate_per_task: 1 } },
          { $match: { $expr: { $eq: ['$idStr', '$$cid'] } } },
        ],
        as: 'campaign',
      } },
      { $unwind: { path: '$campaign', preserveNullAndEmptyArrays: true } },
      { $group: { _id: null, atStake: { $sum: { $ifNull: ['$campaign.rate_per_task', 0] } }, known: { $sum: { $cond: [{ $eq: ['$campaign', null] }, 0, 1] } } } },
    ]);

    const pending = openPending[0] || { atStake: 0, known: 0 };

    // Screen-vs-action, for the Earnings charts: how many tasks appeared on
    // this account's window, how many it opened, how many it actually did, and
    // what was paid — per UTC day for the last seven.
    //
    // Days with nothing in them are still emitted. A chart that only carries
    // the days something happened turns "you did not act" into "nothing was
    // offered", and that gap is precisely the thing being measured.
    const days = [];
    for (let i = 6; i >= 0; i -= 1) days.push(dayKey(Date.now() - i * 24 * 60 * 60 * 1000));

    const [shownRows, openedRows, doneRows, firstSeen] = await Promise.all([
      CampaignImpression.aggregate([
        { $match: { user_id: userId, day: { $gte: days[0] } } },
        { $group: { _id: '$day', count: { $sum: 1 } } },
      ]),
      CampaignOpen.aggregate([
        { $match: { user_id: userId, opened_at: { $gte: weekAgo } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$opened_at' } }, count: { $sum: 1 } } },
      ]),
      TaskSubmission.aggregate([
        { $match: { miner_id: userId, created_at: { $gte: weekAgo } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$created_at' } }, count: { $sum: 1 } } },
      ]),
      // The oldest day this account has on the books, so the screen can say
      // where the comparison begins instead of implying it has always been
      // measured: days before this one were never counted at all.
      CampaignImpression.findOne({ user_id: userId }).sort({ day: 1 }).select('day').lean(),
    ]);

    const byDay = (rows) => new Map(rows.map((r) => [r._id, r.count]));
    const shownBy = byDay(shownRows);
    const openedBy = byDay(openedRows);
    const doneBy = byDay(doneRows);
    const paidBy = new Map(weekly.map((r) => [r._id, r]));

    const activity = days.map((date) => {
      const paid = paidBy.get(date);
      return {
        date,
        shown: shownBy.get(date) || 0,
        opened: openedBy.get(date) || 0,
        done: doneBy.get(date) || 0,
        paid_count: paid?.count || 0,
        paid_mlpts: paid?.mlpts || 0,
      };
    });
    const totalOf = (key) => activity.reduce((a, r) => a + r[key], 0);

    res.json(ok({
      currency: 'MLPTS',
      approvedCount: approved.count,
      approvedMlpts: approved.mlpts,
      rejectedCount: rejected.count,
      pendingCount: openCounts,
      pendingMlptsAtStake: pending.atStake,
      pendingCampaignsUnresolved: openCounts - (pending.known || 0),
      // Same seven UTC days the chart below draws, so the headline figure and
      // the bars can never disagree at a day boundary — two definitions of
      // "this week" on one screen is how a panel starts to look wrong.
      thisWeekMlpts: Math.round(totalOf('paid_mlpts') * 1000) / 1000,
      avgRewardMlpts: approved.count ? Math.round((approved.mlpts / approved.count) * 1000) / 1000 : 0,
      daily: weekly.map((r) => ({ date: r._id, mlpts: r.mlpts, count: r.count })),
      activity,
      impressions_since: firstSeen?.day || null,
      balanceMlpts: balanceRow?.mlpts_balance || 0,
      tasksCompleted: balanceRow?.tasks_completed || 0,
      // Honest provenance: these numbers count settled submissions only, so
      // they never silently include referral or admin credits.
      source: 'task_submissions',
    }));
  } catch (e) { respondFailure(res, e, fail); }
});

/**
 * Where Mallpoints came from, as the ledger recorded it.
 *
 * `/earnings/summary` answers "what did campaigns pay me" from settled
 * TaskSubmissions, which is the right source for that question and the wrong
 * one for this: a participant who was paid for a referral vote, or who bought
 * points with M-Pesa, earns nothing on the submissions table, so a chart of
 * submissions alone draws a week of empty bars around a headline that says
 * "+38.5 MLPTS".
 *
 * Every Mallpoint accrual does land in one place: LiquidityPoolActivity.
 * syncMallPointAccount() writes a row as a side effect of paying (GATE 61), a
 * Mallpoints purchase writes its own, and so does the MLCNS→MLPTS swap. That is
 * what these groups read.
 *
 * `reward` rows are signed — creating a campaign debits, an approval credits —
 * so every group is filtered to positive amounts before it is named. The sign,
 * not the stage, is what separates reviewer_stake from reviewer_unstake.
 */
const EARNING_SOURCES = [
  { key: 'tasks', label: 'Campaign tasks', stages: ['mining_approval', 'mines_reviewer_miner_reward'] },
  { key: 'reviewer', label: 'Reviewer work', stages: ['mines_reviewer_vote_reward'] },
  { key: 'referrals', label: 'Referrals', stages: ['referral_claim'] },
  { key: 'learning', label: 'Learning rewards', stagePrefix: 'edu_' },
  { key: 'purchases', label: 'Mallpoints bought', flows: ['mallpoints_purchase'] },
  { key: 'swaps', label: 'Mallcoin swapped', flows: ['mlcns_swap_to_points'] },
  { key: 'other', label: 'Other credits', stages: ['admin_balance_credit', 'reviewer_unstake'] },
];

const LEDGER_CREDIT_FLOWS = ['reward', 'mallpoints_purchase', 'mlcns_swap_to_points'];

// The MLPTS amount rides in a different metadata field per flow, because each
// writer predates the others: rewards journal a signed `mlptsAmount`, a
// purchase journals `mallpointsAmount`, a swap journals `mlptsCredited`.
const LEDGER_VALUE_EXPR = {
  $switch: {
    branches: [
      { case: { $eq: ['$flow', 'reward'] }, then: { $ifNull: ['$metadata.mlptsAmount', 0] } },
      { case: { $eq: ['$flow', 'mallpoints_purchase'] }, then: { $ifNull: ['$metadata.mallpointsAmount', 0] } },
      { case: { $eq: ['$flow', 'mlcns_swap_to_points'] }, then: { $ifNull: ['$metadata.mlptsCredited', 0] } },
    ],
    default: 0,
  },
};

/**
 * Named group plus whether the stage was recognised. An unrecognised credit
 * still has to be counted — the bars must add up to what the account was paid —
 * but `matched: false` is what lets the route list the stage name instead of
 * quietly labelling a new reward source "Other credits" forever.
 */
function sourceOf(flow, stage) {
  const s = String(stage || '');
  for (const def of EARNING_SOURCES) {
    if (def.flows && def.flows.includes(flow)) return { key: def.key, matched: true };
    if (def.stages && def.stages.includes(s)) return { key: def.key, matched: true };
    if (def.stagePrefix && s.startsWith(def.stagePrefix)) return { key: def.key, matched: true };
  }
  return { key: 'other', matched: false };
}

router.get('/earnings/sources', minesAuth, async (req, res) => {
  try {
    const requested = Number.parseInt(req.query.days || '7', 10);
    const windowDays = Math.min(Math.max(Number.isFinite(requested) ? requested : 7, 1), 30);

    // Same UTC buckets as /earnings/summary's `activity`, so the two charts on
    // one screen cannot put the same day in different columns.
    const days = [];
    for (let i = windowDays - 1; i >= 0; i -= 1) days.push(dayKey(Date.now() - i * 24 * 60 * 60 * 1000));
    const since = new Date(`${days[0]}T00:00:00.000Z`);

    // Purchases and swaps are attributed by wallet address, not by user id —
    // neither writer knows the account, only the address the money moved for.
    // An account with no linked wallet therefore cannot show those two groups,
    // which is reported as `wallet_linked: false` rather than drawn as a zero.
    const userRow = await User.findById(req.userId).select('walletAddress').lean();
    const wallet = String((userRow && User.decryptUserPii(userRow).walletAddress) || '').trim();
    const ownerFilter = wallet
      ? { $or: [{ userId: String(req.userId) }, { walletAddress: wallet }] }
      : { userId: String(req.userId) };

    const [rows, oldest] = await Promise.all([
      LiquidityPoolActivity.aggregate([
        { $match: { ...ownerFilter, flow: { $in: LEDGER_CREDIT_FLOWS }, status: 'success', createdAt: { $gte: since } } },
        { $addFields: { mlpts: LEDGER_VALUE_EXPR } },
        { $match: { mlpts: { $gt: 0 } } },
        { $group: {
          _id: {
            day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            flow: '$flow',
            stage: '$stage',
          },
          mlpts: { $sum: '$mlpts' },
          events: { $sum: 1 },
        } },
        { $sort: { '_id.day': 1 } },
      ]),
      // Where this account's ledger begins. Rows before it are not zeroes: the
      // accounting did not exist, and a chart has to say so instead of
      // plotting an empty stretch as an idle week.
      LiquidityPoolActivity.findOne({ ...ownerFilter, flow: { $in: LEDGER_CREDIT_FLOWS }, status: 'success' })
        .sort({ createdAt: 1 }).select('createdAt').lean(),
    ]);

    const round = (n) => Math.round((Number(n) || 0) * 1000) / 1000;
    const perDay = new Map(days.map((date) => [date, {
      date,
      total: 0,
      amounts: Object.fromEntries(EARNING_SOURCES.map((s) => [s.key, 0])),
    }]));
    const totals = new Map(EARNING_SOURCES.map((s) => [s.key, { key: s.key, label: s.label, total: 0, events: 0 }]));
    const unnamed = new Set();

    for (const r of rows) {
      const day = perDay.get(r._id?.day);
      if (!day) continue;
      const { key, matched } = sourceOf(r._id.flow, r._id.stage);
      if (!matched) unnamed.add(`${r._id.flow}:${r._id.stage}`);
      day.amounts[key] += r.mlpts;
      day.total += r.mlpts;
      const t = totals.get(key);
      t.total += r.mlpts;
      t.events += r.events;
    }

    const peg = getMallpointPeg();
    const kes = (mlpts) => Math.round(round(mlpts) * peg.kes * 100) / 100;
    const sources = [...totals.values()].map((s) => ({ ...s, total: round(s.total), kes: kes(s.total) }));
    const grandTotal = sources.reduce((a, s) => a + s.total, 0);

    res.json(ok({
      currency: 'MLPTS',
      window_days: windowDays,
      since: days[0],
      until: days[days.length - 1],
      sources,
      days: [...perDay.values()].map((d) => ({
        ...d,
        total: round(d.total),
        amounts: Object.fromEntries(Object.entries(d.amounts).map(([k, v]) => [k, round(v)])),
        kes: kes(d.total),
      })),
      totals: { mlpts: round(grandTotal), kes: kes(grandTotal) },
      // A group with no rows is reported as zero events, never omitted: the
      // chart still draws its legend entry, because "you did no reviewing" is
      // a fact about the week and not a missing series.
      wallet_linked: Boolean(wallet),
      ledger_since: oldest?.createdAt ? dayKey(oldest.createdAt) : null,
      // Positive credits this route could not name, so a new reward source
      // shows up as a label instead of disappearing into "Other credits".
      unnamed_stages: [...unnamed],
      price_kes: peg.kes,
      price_source: peg.source,
      source: 'liquidity_pool_activity',
    }));
  } catch (e) { respondFailure(res, e, failRead, { route: 'mines_earnings_sources' }); }
});

/**
 * What is still open to this account, and what finishing all of it would pay.
 *
 * /campaigns/available answers "what should Discover show" and is deliberately
 * capped at one page of rows with a budget-aware total (slots × rate, floored by
 * what the budget can actually pay). That is the right number for a feed and the
 * wrong one for "how much is left for me to earn": it cannot say how many tasks
 * exist beyond the page, and it multiplies out repeat slots this platform does
 * not intend a participant to use twice.
 *
 * So this counts the whole fundable pool, applies the same exclusions (own
 * campaigns, campaigns already opened or submitted to — one task per account),
 * and totals `rate_per_task` once per campaign. The repeatable figure is still
 * returned, beside it and labelled, because when a campaign genuinely allows a
 * second completion the honest reading is "one attempt pays X, this campaign
 * would let you file twice".
 */
const CAMPAIGN_SCAN_CAP = 2000;

router.get('/participation/available', minesAuth, async (req, res) => {
  try {
    const userId = String(req.userId);
    const [rows, opened, submitted, fundableTotal] = await Promise.all([
      Campaign.find(campaignLifecycle.fundableFilter())
        .select('title platform creator_id rate_per_task budget_remaining max_completions_per_user')
        .sort({ rate_per_task: -1 }).limit(CAMPAIGN_SCAN_CAP).lean(),
      CampaignOpen.distinct('campaign_id', { user_id: req.userId }),
      TaskSubmission.distinct('campaign_id', { miner_id: req.userId }),
      Campaign.countDocuments(campaignLifecycle.fundableFilter()),
    ]);

    const touched = new Set([...opened, ...submitted].map((id) => String(id)));
    const own = rows.filter((c) => String(c.creator_id || '') === userId).length;
    const eligible = rows
      .filter((c) => String(c.creator_id || '') !== userId)
      .filter((c) => !touched.has(String(c._id)));

    const peg = getMallpointPeg();
    const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const oneAttempt = eligible.reduce((sum, c) => sum + (Number(c.rate_per_task) || 0), 0);
    // What the funded budgets could pay if this account used every slot it is
    // allowed — the ceiling /campaigns/available publishes.
    const allSlots = eligible.reduce((sum, c) => {
      const slots = Number(c.max_completions_per_user) || 1;
      const rate = Number(c.rate_per_task) || 0;
      const left = Number(c.budget_remaining) || 0;
      return sum + Math.min(slots * rate, left);
    }, 0);

    res.json(ok({
      currency: 'MLPTS',
      available_tasks: eligible.length,
      // One completion per account, which is what "earn it by doing the task"
      // means here: a campaign that pays 40 appears once and adds 40.
      mlpts_available: round(oneAttempt),
      kes_available: round(oneAttempt * peg.kes),
      // Reported separately rather than folded in, so a reader who wants the
      // repeatable ceiling is not being quietly promised money the campaign
      // rules may not pay.
      mlpts_if_repeatable: round(allSlots),
      kes_if_repeatable: round(allSlots * peg.kes),
      single_attempt_only: eligible.every((c) => (Number(c.max_completions_per_user) || 1) === 1),
      fundable_campaigns: fundableTotal,
      excluded: { own_campaigns: own, already_touched: rows.length - own - eligible.length },
      preview: eligible.slice(0, 8).map((c) => ({
        id: String(c._id),
        title: c.title,
        platform: c.platform || null,
        rate_per_task: Number(c.rate_per_task) || 0,
        kes_per_task: round((Number(c.rate_per_task) || 0) * peg.kes),
      })),
      // The scan is bounded; when the pool is bigger than the bound, this count
      // is a floor and has to be readable as one.
      truncated: fundableTotal > rows.length,
      scanned: rows.length,
      price_kes: peg.kes,
      price_source: peg.source,
    }));
  } catch (e) { respondFailure(res, e, failRead, { route: 'mines_participation_available' }); }
});

/**
 * Mallchain's totals since the first block, for the leaderboard footer.
 *
 * These are platform aggregates with no per-account detail, so they are safe to
 * show a signed-in participant, and they answer the question a ranked list
 * always raises: "ranked 4th out of how many, out of how much".
 *
 * `mlpts_earned` is the ledger's positive credit side — tasks, reviewer votes,
 * referrals, learning rewards, purchases and swaps together — because
 * summing users.mlpts_balance instead would report what is left rather than what
 * was ever paid out, and a platform whose holders had spent anything would look
 * like a platform that had issued nothing.
 */
router.get('/lifetime', minesAuth, async (req, res) => {
  try {
    const peg = getMallpointPeg();
    const round = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

    const [
      campaignsEver,
      campaignsActive,
      submissionsEver,
      awarded,
      creditRows,
      convertRows,
      heldRows,
      firstCampaign,
    ] = await Promise.all([
      Campaign.countDocuments({}),
      Campaign.countDocuments({ status: 'active' }),
      TaskSubmission.countDocuments({}),
      TaskSubmission.countDocuments({ status: { $in: ['approved', 'auto_approved'] } }),
      LiquidityPoolActivity.aggregate([
        { $match: { flow: { $in: LEDGER_CREDIT_FLOWS }, status: 'success' } },
        { $addFields: { mlpts: LEDGER_VALUE_EXPR } },
        { $match: { mlpts: { $gt: 0 } } },
        { $group: { _id: { flow: '$flow', stage: '$stage' }, mlpts: { $sum: '$mlpts' }, events: { $sum: 1 } } },
      ]),
      // MLPTS→MLCNS conversions. Rows store the KES value and the Mallcoin
      // issued, never the Mallpoints redeemed, so the points side can only be
      // back-derived from today's peg — which is a statement about the price,
      // not about the trade, and is labelled as one.
      LiquidityPoolActivity.aggregate([
        { $match: { flow: 'mallpoints_convert', status: 'success' } },
        { $group: {
          _id: null,
          kes: { $sum: '$fiatAmount' },
          mlcns: { $sum: '$amountMlcns' },
          count: { $sum: 1 },
          recorded: { $sum: { $ifNull: ['$metadata.mlptsRedeemed', 0] } },
        } },
      ]),
      User.aggregate([{ $group: { _id: null, mlpts: { $sum: '$mlpts_balance' }, accounts: { $sum: 1 } } }]),
      Campaign.findOne({}).sort({ created_at: 1, createdAt: 1 }).select('created_at createdAt').lean(),
    ]);

    const bySource = new Map();
    let earned = 0;
    for (const r of creditRows) {
      const { key, matched } = sourceOf(r._id.flow, r._id.stage);
      bySource.set(key, (bySource.get(key) || 0) + r.mlpts);
      if (!matched) bySource.set('unattributed', (bySource.get('unattributed') || 0) + r.mlpts);
      earned += r.mlpts;
    }
    const conversions = convertRows[0] || { kes: 0, mlcns: 0, count: 0, recorded: 0 };
    const held = heldRows[0] || { mlpts: 0, accounts: 0 };
    const first = firstCampaign?.created_at || firstCampaign?.createdAt || null;

    res.json(ok({
      currency: 'MLPTS',
      tasks_ever_posted: campaignsEver,
      tasks_active_now: campaignsActive,
      proofs_ever_filed: submissionsEver,
      proofs_awarded: awarded,
      mlpts_earned: round(earned),
      kes_equivalent: round(earned * peg.kes),
      mlpts_by_source: Object.fromEntries([...bySource.entries()].map(([k, v]) => [k, round(v)])),
      mlpts_held_now: round(held.mlpts),
      accounts: held.accounts,
      conversions: {
        count: conversions.count,
        kes: round(conversions.kes),
        mlcns: round(conversions.mlcns),
        mlpts_redeemed_recorded: round(conversions.recorded),
        // Only a derived estimate: the row never stored the points side, so this
        // divides the KES by the *current* peg. Exact for trades made at today's
        // price, wrong by whatever the price has moved since for the rest.
        mlpts_redeemed_estimated: peg.kes ? round(conversions.kes / peg.kes) : 0,
        estimated: conversions.recorded === 0,
      },
      since: first ? dayKey(first) : null,
      price_kes: peg.kes,
      price_source: peg.source,
      source: 'campaigns,task_submissions,liquidity_pool_activity',
    }));
  } catch (e) { respondFailure(res, e, failRead, { route: 'mines_lifetime' }); }
});

// x/mallpoints/types/consts.go — `MonthlyPointsCap uint64 = 10_000_000_000`.
// Stated here because the chain has no REST route for its own params (the
// mallpoints module exposes none for this value), so this is a compiled
// constant rather than a live read, and the payload says so.
const MONTHLY_POINTS_CAP_MLPTS = 10_000_000_000;

/**
 * Per calendar month: what Mallpoints were created from, what was converted
 * out, and what is left of the monthly issuance cap.
 *
 * The cap guards `MsgAwardPoints` on-chain (x/mallpoints/keeper/
 * msg_server_award_points.go sums a `monthlyPointsIssued/<YYYY-MM>` counter).
 * That counter is unreadable from here — there is no grpc-gateway route for it
 * and the store query path this build uses fails on this node (see
 * chainPositionService) — so `issued_on_chain` is reported as unavailable
 * rather than as zero. What this route *can* state is what the backend paid,
 * because every Mallpoint accrual writes a LiquidityPoolActivity row.
 *
 * A conversion row stores the KES taken and the Mallcoin issued, never the
 * Mallpoints redeemed, so the points side is divided out of the KES at the
 * current peg and marked `estimated`. Newer rows that recorded
 * `metadata.mlptsRedeemed` are used exactly, so the estimate shrinks over time
 * instead of becoming permanent history.
 */
router.get('/monthly', minesAuth, async (req, res) => {
  try {
    const requested = Number.parseInt(req.query.months || '12', 10);
    const months = Math.min(Math.max(Number.isFinite(requested) ? requested : 12, 1), 24);
    const peg = getMallpointPeg();
    const round = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
    const keys = [];
    for (let i = months - 1; i >= 0; i -= 1) {
      const m = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      keys.push(`${m.getUTCFullYear()}-${String(m.getUTCMonth() + 1).padStart(2, '0')}`);
    }
    const MONTH_FORMAT = '%Y-%m';

    const [created, converted, swappedMlcns] = await Promise.all([
      LiquidityPoolActivity.aggregate([
        { $match: { createdAt: { $gte: since }, flow: { $in: LEDGER_CREDIT_FLOWS }, status: 'success' } },
        { $addFields: { mlpts: LEDGER_VALUE_EXPR } },
        { $match: { mlpts: { $gt: 0 } } },
        { $group: {
          _id: {
            month: { $dateToString: { format: MONTH_FORMAT, date: '$createdAt' } },
            flow: '$flow',
            stage: '$stage',
          },
          mlpts: { $sum: '$mlpts' },
          events: { $sum: 1 },
        } },
      ]),
      LiquidityPoolActivity.aggregate([
        { $match: { createdAt: { $gte: since }, flow: 'mallpoints_convert', status: 'success' } },
        { $group: {
          _id: { $dateToString: { format: MONTH_FORMAT, date: '$createdAt' } },
          kes: { $sum: '$fiatAmount' },
          mlcns: { $sum: '$amountMlcns' },
          count: { $sum: 1 },
          recorded: { $sum: { $ifNull: ['$metadata.mlptsRedeemed', 0] } },
        } },
      ]),
      // Mallcoin handed over in the reverse leg, kept out of the conversion
      // figure: one is points redeemed for cash-bearing Mallcoin, the other is
      // a holder buying points back, and summing them reports both directions
      // of a pair as if it were volume.
      LiquidityPoolActivity.aggregate([
        { $match: { createdAt: { $gte: since }, flow: 'mlcns_swap_to_points', status: 'success' } },
        { $group: {
          _id: { $dateToString: { format: MONTH_FORMAT, date: '$createdAt' } },
          mlcns: { $sum: '$amountMlcns' },
          count: { $sum: 1 },
        } },
      ]),
    ]);

    const byMonth = new Map(keys.map((month) => [month, {
      month,
      created: Object.fromEntries(EARNING_SOURCES.map((s) => [s.key, 0])),
      created_total: 0,
      created_events: 0,
    }]));

    for (const r of created) {
      const row = byMonth.get(r._id?.month);
      if (!row) continue;
      const { key } = sourceOf(r._id.flow, r._id.stage);
      row.created[key] += r.mlpts;
      row.created_total += r.mlpts;
      row.created_events += r.events;
    }

    const convertBy = new Map(converted.map((r) => [r._id, r]));
    const swapBy = new Map(swappedMlcns.map((r) => [r._id, r]));

    const rows = keys.map((month) => {
      const base = byMonth.get(month);
      const cv = convertBy.get(month) || { kes: 0, mlcns: 0, count: 0, recorded: 0 };
      const sw = swapBy.get(month) || { mlcns: 0, count: 0 };
      const redeemed = cv.recorded > 0 ? cv.recorded : (peg.kes ? cv.kes / peg.kes : 0);
      return {
        month,
        created: Object.fromEntries(Object.entries(base.created).map(([k, v]) => [k, round(v)])),
        created_total: round(base.created_total),
        created_events: base.created_events,
        created_kes: round(base.created_total * peg.kes),
        converted: {
          count: cv.count,
          kes: round(cv.kes),
          mlcns: round(cv.mlcns),
          mlpts: round(redeemed),
          estimated: cv.recorded === 0 && cv.count > 0,
        },
        swapped_back: { count: sw.count, mlcns: round(sw.mlcns) },
        // Against the cap, which is what makes the monthly figure mean anything:
        // the cap is per month and platform-wide, so a month that issued 40
        // points used 4e-9 of it.
        cap_mlpts: MONTHLY_POINTS_CAP_MLPTS,
        remaining_mlpts: MONTHLY_POINTS_CAP_MLPTS - round(base.created_total),
        used_pct: Math.round((base.created_total / MONTHLY_POINTS_CAP_MLPTS) * 1e6) / 1e6,
      };
    });

    res.json(ok({
      currency: 'MLPTS',
      months: rows,
      cap: {
        mlpts: MONTHLY_POINTS_CAP_MLPTS,
        // 'constant' rather than 'chain' until the store read works: this is a
        // policy number compiled into the module, not a value observed on it.
        source: 'x/mallpoints/types/consts.go:MonthlyPointsCap',
        observed_from_chain: false,
        issued_on_chain: { available: false, reason: 'no REST route and /abci_query GET fails on this node' },
      },
      price_kes: peg.kes,
      price_source: peg.source,
      window_months: months,
      source: 'liquidity_pool_activity',
    }));
  } catch (e) { respondFailure(res, e, failRead, { route: 'mines_monthly' }); }
});

/**
 * The recorded history behind the leaderboard — GET /api/mines/analytics/leaders
 *
 * The board itself is a now-shaped answer: it says who leads at the moment the
 * page loads. This answers the questions a ranking can never answer on its own
 * — who has ALWAYS been on top, whether the lead is growing, who earned the
 * most inside a single hour, and where this account's own position has moved.
 *
 * Those facts only exist because jobs/participationSnapshots.js writes one row
 * per UTC hour. Nothing here is reconstructed from today's totals: a line drawn
 * from the current board backwards would be a straight line invented rather than
 * measured.
 *
 * `coverage` is part of the answer, not a footnote. The job was added on a
 * certain date and can be switched off, so the readable statement is "these
 * hours were recorded, these were not" — otherwise a chart with a three-week
 * hole in it plots a plateau across it and the plateau is read as a fact about
 * the players.
 */
router.get('/analytics/leaders', minesAuth, async (req, res) => {
  try {
    const requested = Number.parseInt(req.query.hours || '72', 10);
    const hours = Math.min(Math.max(Number.isFinite(requested) ? requested : 72, 1), 24 * 30);

    const rows = await ParticipationSnapshot.find({}).sort({ hour: -1 }).limit(hours).lean();
    rows.reverse();

    const accountId = String(req.userId);
    const series = rows.map((r) => ({
      hour: r.hour,
      captured_at: r.captured_at,
      participants: r.all_time?.participants ?? null,
      listed: r.all_time?.listed ?? null,
      hidden: r.all_time?.hidden ?? null,
      board_available: Boolean(r.all_time?.available),
      board_reason: r.all_time?.reason || null,
      all_time_leader: r.all_time?.leader
        ? { name: r.all_time.leader.name, earned: r.all_time.leader.earned, tasks: r.all_time.leader.tasks }
        : null,
      hourly_leader: r.hourly?.leader
        ? { name: r.hourly.leader.name, earned: r.hourly.leader.earned }
        : null,
      hour_total_mlpts: r.hourly?.total_mlpts ?? null,
      hour_earners: r.hourly?.earners ?? null,
      hour_hidden: r.hourly?.hidden ?? null,
      hour_unaccounted_mlpts: r.hourly?.unaccounted_mlpts ?? null,
      hour_scope: r.hourly?.scope || null,
      // Where this account stood at that instant, if the board showed it. Absent
      // is not last place: an account with no approved tasks was never in the
      // ranking, and an account that hid its activity was left out on purpose.
      my_position: (r.all_time?.top || []).find((t) => String(t.account) === accountId)?.position ?? null,
    }));

    const recordedHours = new Set(rows.map((r) => r.hour));
    const missing = [];
    if (rows.length) {
      // Walk the span the series claims to cover and name the hours that are
      // not in it, capped so a two-month hole reports as "many" rather than as
      // two thousand list items.
      const first = Date.parse(`${rows[0].hour}:00:00Z`);
      const last = Date.parse(`${rows[rows.length - 1].hour}:00:00Z`);
      for (let t = first; Number.isFinite(first) && Number.isFinite(last) && t <= last; t += 3600000) {
        const key = new Date(t).toISOString().slice(0, 13);
        if (!recordedHours.has(key)) missing.push(key);
        if (missing.length >= 48) { missing.push('…'); break; }
      }
    }

    // The span is measured from the hours themselves, not counted from
    // missing.length: that list is capped at 48 entries, so a series with a
    // two-month hole would report a two-day span.
    const spanHours = (() => {
      if (!rows.length) return 0;
      const first = Date.parse(`${rows[0].hour}:00:00Z`);
      const last = Date.parse(`${rows[rows.length - 1].hour}:00:00Z`);
      if (!Number.isFinite(first) || !Number.isFinite(last)) return rows.length;
      return Math.round((last - first) / 3600000) + 1;
    })();

    // When the recorder itself started, which is not the same as where this
    // window starts. A reader shown a single point has to be able to tell
    // "the platform had one interesting hour" from "the job was installed
    // yesterday", and the window cannot answer that on its own.
    const earliestSnapshot = await ParticipationSnapshot.findOne({}).sort({ hour: 1 }).lean();

    res.json(ok({
      series,
      my_account: accountId,
      coverage: {
        recorded_hours: rows.length,
        span_hours: spanHours,
        missing_hours: missing,
        earliest: rows[0]?.hour || null,
        latest: rows[rows.length - 1]?.hour || null,
        first_capture: earliestSnapshot?.hour || rows[0]?.hour || null,
      },
      source: 'participation_snapshots',
    }));
  } catch (e) { respondFailure(res, e, failRead, { route: 'mines_analytics_leaders' }); }
});

// Anti-abuse for campaign submissions: caps how many times one user can be
// rewarded per campaign, enforces a cooldown between their submissions to
// it, and caps how much they can have pending/earned on that platform in a
// rolling 24h window. Not unrestricted engagement farming — a submission
// only ever pays out after reviewer-vote approval (settle(), see
// minesReviewService.js), this just bounds how much can be *queued up*.
// No-op (returns ok) for non-campaign submissions.
async function checkCampaignAbuseLimits(userId, campaignId, session) {
  if (!campaignId) return { ok: true };

  const campaign = await Campaign.findById(campaignId).session(session).lean();
  if (!campaign) return { ok: false, error: 'campaign not found' };
  // Not merely "budget_remaining > 0": a remainder that cannot cover one
  // reward will fail at the approval debit, so accepting the proof would take
  // the screenshot for a task that cannot be paid — see campaignLifecycle.
  if (!campaignLifecycle.isFundable(campaign)) {
    return { ok: false, error: 'campaign is no longer accepting submissions' };
  }

  const existing = await TaskSubmission.find({
    miner_id: userId,
    campaign_id: campaignId,
    status: { $ne: 'rejected' },
  }).session(session).sort({ created_at: -1 }).lean();

  const maxPerUser = campaign.max_completions_per_user || 1;
  if (existing.length >= maxPerUser) {
    return { ok: false, error: `you've already reached the limit (${maxPerUser}) of rewarded submissions for this campaign` };
  }

  const cooldownMs = (campaign.cooldown_seconds || 0) * 1000;
  if (cooldownMs > 0 && existing[0]) {
    const lastAt = new Date(existing[0].created_at).getTime();
    const elapsedMs = Date.now() - lastAt;
    if (elapsedMs < cooldownMs) {
      const waitSec = Math.ceil((cooldownMs - elapsedMs) / 1000);
      return { ok: false, error: `please wait ${waitSec}s before submitting to this campaign again` };
    }
  }

  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  let recentSameplatform;
  try {
    recentSameplatform = await TaskSubmission.aggregate([
      { $match: { miner_id: userId, status: { $ne: 'rejected' }, created_at: { $gte: dayAgo }, campaign_id: { $ne: null } } },
      { $lookup: { from: 'campaigns', localField: 'campaign_id', foreignField: '_id', as: 'campaign' } },
      { $unwind: '$campaign' },
      { $match: { 'campaign.platform': campaign.platform } },
      // reward_amount is only populated at settle() time (0 for anything
      // still pending review), so summing it here would silently ignore
      // every not-yet-reviewed submission and let the daily cap be blown
      // through by queuing many pending ones. campaign.rate_per_task is
      // each submission's committed value regardless of review state — a
      // rejected one is already excluded by the $match above.
      { $group: { _id: null, total: { $sum: '$campaign.rate_per_task' }, pendingCount: { $sum: 1 } } },
    ]).session(session);
  } catch (err) {
    // Fail closed: an unreadable aggregate must not silently disable the
    // cap (same reasoning as sellGateService's liquidity check).
    return { ok: false, error: 'unable to verify daily earning cap right now, please try again shortly' };
  }

  const dailyCap = getDailyCapMlpts(campaign.platform);
  const pendingTotal = (recentSameplatform[0]?.total || 0) + campaign.rate_per_task;
  if (pendingTotal > dailyCap) {
    return { ok: false, error: `daily earning cap for ${campaign.platform} is ${dailyCap} MLPTS — try again tomorrow` };
  }

  return { ok: true };
}

// Upload a screenshot proof of activity — required before /submissions
// will accept a `proof_url` that references a local file. The returned
// `documentRef` is the on-disk filename inside PROOFS_UPLOAD_DIR; the
// client passes that ref to /submissions, which then resolves and
// confirms the file actually exists. This breaks the old "any string is
// a valid proof" loophole that let submitters paste a placeholder URL
// and get rewarded.
router.post('/upload', minesAuth, uploadProof.single('proof'), (req, res) => {
  if (!req.file) return badRequest(res, 'proof file is required (PNG or JPG)');
  res.json(ok({ documentRef: req.file.filename }));
});

// Look up an uploaded proof file. Same authorization model as KYC's
// /document — owner can read their own, admin/superadmin can read any
// for review purposes. Path-traversal hardening mirrors kycController.js
// (only the basename may be served), and every read is logged.
//
// "Owner or admin" was not enough for Mines: the reviewer queue is opened by
// staked reviewers, who are neither the submitter nor an admin, so every proof
// link this UI shows them answered 403. They were being asked to vote
// yes/no on evidence they could not open. A reviewer is therefore allowed to
// read a proof exactly while it is assigned to them.
router.get('/proof/:ref', minesAuth, async (req, res) => {
  const userId = req.userId;
  const isAdmin = req.user?.role === 'admin' || req.user?.role === 'superadmin';
  const ref = path.basename(req.params.ref);
  const filePath = path.join(PROOFS_UPLOAD_DIR, ref);
  if (!fs.existsSync(filePath)) return badRequest(res, 'proof not found', 404);
  // Owner check: filename must start with `${userId}-` unless the
  // caller is admin. Without this, any logged-in user could request
  // another user's proof filename and read it.
  if (!isAdmin && !ref.startsWith(`${userId}-`)) {
    // Fail closed: if the assignment lookup itself fails, the caller must
    // not be granted the proof (a 500 here would also leak that the ref is
    // readable by someone).
    let assigned;
    try {
      assigned = await TaskSubmission.findOne({
        proof_url: ref,
        assigned_validators: { $in: [userId] },
        assignment_status: { $in: ['assigned', 'voting'] },
      }).lean();
    } catch (err) {
      logger.warn('minesProofLookupFailed', { ref, reviewerId: String(userId), error: err.message || String(err) });
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    if (!assigned) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    logger.info('minesProofReviewed', { submissionId: String(assigned._id), reviewerId: String(userId) });
  }
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) res.status(404).json({ ok: false, error: 'not found' });
  });
});

router.post('/submissions', minesAuth, async (req, res) => {
  // Validate required fields
  const { campaign_id, proof_url, description } = req.body;

  if (!campaign_id) {
    return badRequest(res, 'campaign_id is required');
  }

  if (!proof_url || typeof proof_url !== 'string') {
    return badRequest(res, 'proof_url is required (screenshot ref or external URL)');
  }

  // The campaign is read before the proof is validated, because for a creator
  // the answer is "this is yours, and a task you published is not a task you
  // take part in" — and that is more useful than a complaint about their
  // screenshot. Same valid-task enforcement as below.
  let campaign;
  try {
    campaign = await Campaign.findById(campaign_id).lean();
  } catch (_) {
    campaign = null;
  }
  if (!campaign) {
    return badRequest(res, 'campaign not found');
  }
  if (String(campaign.creator_id || '') === String(req.userId)) {
    return badRequest(res, 'this campaign is yours — you cannot submit proof for your own task', 403);
  }
  // Same "can this campaign still pay" test the lists and POST /open use, and
  // checked before the proof is validated: the budget, not the screenshot,
  // is the thing that decides whether this task can be rewarded, and the
  // remedy ("close the open, pick a funded campaign") is the useful answer.
  // Only for an active campaign — a paused/completed one is refused below
  // with its own message.
  if (campaign.status === 'active' && !campaignLifecycle.isFundable(campaign)) {
    return badRequest(
      res,
      'this campaign can no longer pay a reward — its remaining budget is under one task. Close the open from My Participation and pick a campaign that is still funded.',
      409
    );
  }

  // proof_url must be EITHER a local screenshot ref produced by /upload
  // (filename starts with the userId- prefix and lives in PROOFS_UPLOAD_DIR)
  // OR a real external URL. Two separate rules instead of one permissive
  // regex — anything not matching both is rejected. The filesystem check
  // for local refs is what closes the "any string is fine" hole; just
  // passing `https://example.com/x.png` does not satisfy the local-ref
  // branch, so submitters are pushed toward the upload path that
  // produces an actual on-disk image.
  // Identical rules now run on PUT /submissions/:id — before, an editable
  // submission could be re-pointed at a `javascript:` string that POST would
  // have refused, and reviewers clicked it.
  let proof;
  try {
    proof = storableProofUrl(proof_url, req.userId);
  } catch (e) {
    return badRequest(res, e.message);
  }

  // Description validation if provided
  if (description && typeof description === 'string' && description.length > 500) {
    return badRequest(res, 'Description must be under 500 characters');
  }

  // Valid-task enforcement: refuse submissions pointing at a campaign
  // that isn't active, doesn't exist, or was created by a user who's
  // since been banned / downgraded below creator_level 1. Without this
  // guard, a previously-valid campaign keeps paying out rewards long
  // after its creator lost the right to run one — turning the Mines
  // queue into a way for banned accounts to launder activity.
  if (campaign.status !== 'active') {
    return badRequest(res, `campaign is ${campaign.status} — no longer accepting submissions`);
  }
  if (!campaign.creator_id) {
    return badRequest(res, 'campaign has no creator — cannot validate task origin');
  }
  const creator = await User.findById(campaign.creator_id)
    .select('banned creator_level role')
    .lean();
  if (!creator) {
    return badRequest(res, 'campaign creator no longer exists');
  }
  if (creator.banned === true) {
    return badRequest(res, 'campaign creator is banned — submissions blocked');
  }
  if ((creator.role === 'admin' || creator.role === 'superadmin') ? false : (Number(creator.creator_level) || 0) < 1) {
    return badRequest(res, 'campaign creator is no longer authorized to run campaigns');
  }

  // The issued link is the task. Proof only counts when it closes an open
  // this account was actually given, otherwise a submission could be filed
  // against a campaign whose content was never seen — and "open once, then
  // upload or forfeit" would be decorative. Campaigns that publish no
  // openable link (admin-authored rows predating the rule) keep accepting
  // proof directly so their participants are not stranded.
  const linkIssued = linkPolicy.isSafeExternalUrl(campaign.content_link);
  if (linkIssued) {
    if (!linkPolicy.localProofRefOwnedBy(proof, req.userId)) {
      return badRequest(res, 'attach the screenshot you uploaded — for a campaign with a task link, a URL is not proof');
    }
    const awaitingOpen = await CampaignOpen.findOne({
      user_id: req.userId,
      campaign_id: campaignIdFilter(campaign._id),
      status: 'awaiting_proof',
    }).lean();
    if (!awaitingOpen) {
      const usedOpens = await CampaignOpen.countDocuments({
        user_id: req.userId,
        campaign_id: campaignIdFilter(campaign._id),
        status: 'proof_submitted',
      });
      return badRequest(res, usedOpens > 0
        ? `you already filed proof for that link — a campaign allows ${Number(campaign.max_completions_per_user) || 1} completion(s), each needing its own open`
        : 'open the task link first — proof is only accepted for a task this account was sent to', 409);
    }
  }

  // The check-then-create below must be atomic: without a transaction,
  // concurrent requests for the same campaign can all read the same
  // under-limit submission count before any of their creates land,
  // letting a user blow past max_completions_per_user/cooldown/daily-cap.
  const session = await mongoose.startSession();
  try {
    let row;
    let closedOpen;
    await session.withTransaction(async () => {
      const abuseCheck = await checkCampaignAbuseLimits(req.userId, req.body?.campaign_id, session);
      if (!abuseCheck.ok) {
        const err = new Error(abuseCheck.error);
        err.abuseCheck = true;
        throw err;
      }

      // Consume the open here, not before: a submission that fails the abuse
      // limits above must leave the slot spendable, and two proofs racing for
      // one open must only let one of them file.
      if (linkIssued) {
        const live = await CampaignOpen.findOne({
          user_id: req.userId,
          campaign_id: campaignIdFilter(campaign._id),
          status: 'awaiting_proof',
        }).session(session).sort({ opened_at: 1 }).lean();
        if (!live) {
          const err = new Error('this task link open has already been used — submit once per open');
          err.linkOpenUsed = true;
          throw err;
        }
        closedOpen = await CampaignOpen.findOneAndUpdate(
          { _id: live._id, status: 'awaiting_proof' },
          { $set: { status: 'proof_submitted', proof_submitted_at: new Date() } },
          { session, new: true }
        ).lean();
        if (!closedOpen) {
          const err = new Error('this task link open has already been used — submit once per open');
          err.linkOpenUsed = true;
          throw err;
        }
      }

      const body = { ...pick(req.body, SUBMISSION_CREATE_FIELDS), proof_url: proof, miner_id: req.userId };
      [row] = await TaskSubmission.create([body], { session });
      if (closedOpen) {
        await CampaignOpen.updateOne({ _id: closedOpen._id }, { $set: { submission_id: row._id } }).session(session);
      }
    });
    // Randomly assign up to 6 staked reviewers; if none are eligible yet the
    // submission is untouched and falls back to the admin manual-review queue.
    await autoAssignReviewers(row);
    // Template-required field names (campaign_name/submission_reference) —
    // validateRequired in the notification engine rejects anything else, and
    // a rejected dispatch is silent apart from this log line, so the old
    // camelCase payload meant submitters never got "proof received".
    activityEvents.emitProofSubmitted(req.userId, {
      campaign_name: campaign.title || campaign.platform || 'Mining task',
      submission_reference: String(row._id),
      campaignId: row.campaign_id,
      taskType: row.task_type,
    }).catch(() => {});
    res.json(ok(row));
  } catch (e) {
    if (e.abuseCheck) return badRequest(res, e.message, 429);
    if (e.linkOpenUsed) return badRequest(res, e.message, 409);
    res.status(400).json(fail(e));
  } finally {
    session.endSession();
  }
});

router.put('/submissions/:id', minesAuth, async (req, res) => {
  try {
    const sub = await TaskSubmission.findById(req.params.id).lean();
    if (!sub) return res.status(404).json(fail('submission not found'));
    if (sub.miner_id.toString() !== req.userId) return res.status(403).json(fail('forbidden: not your submission'));
    if (!['manual_review', 'pending_assignment'].includes(sub.status)) {
      return res.status(409).json(fail('submission can no longer be edited'));
    }

    const updates = pick(req.body, SUBMISSION_UPDATE_FIELDS);
    // The same proof rules as POST /submissions. Without this, editing a
    // still-open submission replaced a legitimate screenshot ref with an
    // arbitrary string — and the reviewer queue rendered it as an href, so a
    // `javascript:` payload executed in the reviewer's own session.
    if (updates.proof_url !== undefined) {
      try {
        updates.proof_url = storableProofUrl(updates.proof_url, req.userId);
      } catch (e) {
        return badRequest(res, e.message);
      }
    }
    if (typeof updates.description === 'string' && updates.description.length > 500) {
      return badRequest(res, 'Description must be under 500 characters');
    }

    const row = await TaskSubmission.findByIdAndUpdate(
      req.params.id,
      { $set: updates },
      { new: true }
    ).lean();
    res.json(ok(row));
  } catch (e) { res.status(400).json(fail(e)); }
});

router.post('/submissions/:id/appeal', minesAuth, async (req, res) => {
  try {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < APPEAL_REASON_MIN) {
      return badRequest(res, `Explain why the rejection should be reconsidered (at least ${APPEAL_REASON_MIN} characters)`);
    }
    if (reason.length > APPEAL_REASON_MAX) {
      return badRequest(res, `Appeal reason must be under ${APPEAL_REASON_MAX} characters`);
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return badRequest(res, 'submission not found', 404);
    }

    const sub = await TaskSubmission.findOne({ _id: req.params.id, miner_id: req.userId }).lean();
    if (!sub) return res.status(404).json(fail('submission not found'));
    if (sub.status !== 'rejected') {
      return badRequest(res, `only rejected submissions can be appealed — this one is ${sub.status}`, 409);
    }
    if (sub.appeal) {
      return badRequest(res, 'this submission has already been appealed — one appeal is allowed per rejection', 409);
    }
    const rejectedAt = new Date(sub.completed_at || sub.updated_at || sub.created_at || Date.now());
    if (Number.isNaN(rejectedAt.getTime()) || rejectedAt.getTime() + APPEAL_WINDOW_MS < Date.now()) {
      return badRequest(res, `the ${APPEAL_WINDOW_DAYS}-day appeal window for this rejection has closed`, 409);
    }

    // Reopen to the admin queue, not the reviewer pool: assignment_status
    // 'admin_review' is skipped by assignPendingTasks() and by checkAndResolve(),
    // so this second look is handled by an admin through the existing
    // approve/reject routes (which resolve the appeal field on decision).
    const updated = await TaskSubmission.findOneAndUpdate(
      { _id: req.params.id, miner_id: req.userId, status: 'rejected', appeal: null },
      { $set: {
        status: 'manual_review',
        assignment_status: 'admin_review',
        appeal: {
          status: 'open',
          reason,
          requestedAt: new Date(),
          reviewedAt: null,
          reviewedBy: null,
          decisionNote: null,
        },
      } },
      { new: true }
    ).lean();
    if (!updated) {
      return badRequest(res, 'this submission is no longer eligible for an appeal', 409);
    }

    notify(req.userId, {
      kind: 'mines',
      title: 'Appeal submitted',
      body: `Your appeal is in the admin review queue. Decision: ${sub.rejection_note || 'rejected submission'}`,
    });
    res.json(ok(updated));
  } catch (e) { respondFailure(res, e, fail); }
});

router.get('/submissions/pending', requireAdmin, async (_req, res) => {
  try {
    const rows = await TaskSubmission.find({ status: 'manual_review' }).sort({ created_at: -1 }).limit(50).lean();
    res.json(ok(rows));
  } catch (e) { res.json(ok([])); }
});

// P0 ISSUE #3 WORKAROUND: Add idempotency to reward approval
// Prevents double-crediting if endpoint called twice (race condition fix)
router.post('/submissions/:id/approve', requireAdmin, idempotency({ required: true }), async (req, res) => {
  try {
    const { rewardAmount } = req.body || {};
    const sub = await TaskSubmission.findById(req.params.id).lean();
    if (!sub) return res.status(404).json(fail('submission not found'));

    // Never re-pay a settled task. The idempotency middleware above only keys
    // on the caller's Idempotency-Key header, so a second approval with a
    // fresh key (or a different admin) would otherwise credit the reward
    // again — and leaving assignment_status at 'assigned'/'voting' would also
    // let a late reviewer vote re-run settle() and pay a third time.
    if (TERMINAL_STATUSES.includes(sub.status)) {
      return badRequest(res, `submission is already ${sub.status} — nothing to pay`, 409);
    }

    // Determine reward: use provided amount, or auto-use campaign rate_per_task
    let finalReward = Number(rewardAmount) || 0;
    if (sub.campaign_id && !rewardAmount) {
      const campaign = await Campaign.findById(sub.campaign_id).lean();
      if (campaign && campaign.rate_per_task) {
        finalReward = campaign.rate_per_task;
      }
    }
    // A negative or non-numeric rewardAmount from the request body would
    // otherwise flow straight into $inc: the miner debited and the campaign
    // budget inflated. Same clamp as adminPanel's approve route.
    if (!Number.isFinite(finalReward) || finalReward < 0) finalReward = 0;

    // The claim and the payout share one transaction. Run separately, a
    // failing credit (miner unlinked, dead session) left the row already
    // marked 'auto_approved' while nothing was paid — the caller got a 500,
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
          'appeal.reviewedBy': req.user?._id || req.user?.id || null,
          'appeal.decisionNote': 'Submission approved on appeal',
        }
      : {};
    try {
      await session.withTransaction(async () => {
        // Atomic claim: the status filter is part of the update itself, so two
        // approvals racing (different idempotency keys, or admin + reviewer vote)
        // cannot both land — the loser matches no document.
        updated = await TaskSubmission.findOneAndUpdate(
          { _id: req.params.id, status: { $nin: TERMINAL_STATUSES } },
          { $set: {
            status: 'auto_approved',
            // Closing the voting state is what stops checkAndResolve() from
            // settling this task a second time after an admin approves it first.
            assignment_status: 'approved',
            completed_at: new Date().toISOString(),
            reward_amount: finalReward,
            ...appealOverturned,
          } },
          { new: true, session }
        ).lean();
        if (!updated) {
          const settled = new Error('already settled');
          settled.alreadySettled = true;
          throw settled;
        }

        if (finalReward > 0) {
          // Fetch full user document (need walletAddress for MallPointAccount sync)
          const user = await User.findById(sub.miner_id).session(session);
          if (!user) {
            throw new Error('miner user not found during transaction');
          }

          // GATE 61.1: Wallet-first enforcement — reject reward if no wallet linked
          requireWalletAddress(user, { userId: sub.miner_id, flow: 'mining_approval' });

          // Create wallet transaction record
          await WalletTransaction.create([{
            user_id: sub.miner_id,
            type: 'credit',
            amount: finalReward,
            currency: 'MLPTS',
            description: 'Task reward approved by admin',
          }], { session });

          // Update user's mlpts_balance atomically
          await User.findByIdAndUpdate(sub.miner_id, { $inc: { mlpts_balance: finalReward } }).session(session);

          // GATE 61: Synchronize mining reward to MallPointAccount (conversion-eligible ledger)
          await syncMallPointAccount(User.decryptUserPii(user).walletAddress, finalReward, session, {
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
          // This debit is what can make a campaign unfundable. The claimant
          // is collected here and told after the transaction commits — a
          // notification is never part of the money movement.
          exhaustedCampaign = await campaignLifecycle.completeIfExhausted(sub.campaign_id, session);
        }
      });
    } catch (e) {
      if (e.alreadySettled) {
        return badRequest(res, 'submission was settled by another review moments ago — nothing was paid', 409);
      }
      throw e;
    } finally {
      session.endSession();
    }
    // The campaign just stopped being fundable: tell its owner once, with how
    // it performed against what they funded. Fire-and-forget — the payout
    // already committed, and a failed notice must not look like a failed pay.
    if (exhaustedCampaign) {
      campaignLifecycle.announceExhaustion(exhaustedCampaign).catch(() => {});
    }
    const minerId = sub.miner_id.toString();
    // Template-required field names (campaign_name/reward_amount/
    // submission_reference, amount/earning_activity/reward_status/
    // activity_reference) — the previous payloads used camelCase keys the
    // engine's validateRequired rejected, so these emails never sent.
    let campaignName = 'Mining task';
    if (sub.campaign_id) {
      const camp = await Campaign.findById(sub.campaign_id).select('title').lean().catch(() => null);
      if (camp?.title) campaignName = camp.title;
    }
    activityEvents.emitProofApproved(minerId, {
      campaign_name: campaignName,
      reward_amount: finalReward,
      submission_reference: String(sub._id),
    }).catch(() => {});
    activityEvents.emitMlptsEarned(minerId, {
      amount: finalReward,
      earning_activity: 'Mining submission approved',
      reward_status: 'approved',
      activity_reference: String(sub._id),
    }).catch(() => {});
    chainMinesAudit(req, 'mines_submission_approved', `submission:${req.params.id}`, { minerId: sub.miner_id.toString(), rewardAmount: finalReward });
    res.json(ok(updated));
  } catch (e) { respondFailure(res, e, fail); }
});

router.post('/submissions/:id/reject', requireAdmin, async (req, res) => {
  try {
    const { note } = req.body || {};
    const existing = await TaskSubmission.findById(req.params.id).select('status appeal').lean();
    if (!existing) return res.status(404).json(fail('submission not found'));
    if (TERMINAL_STATUSES.includes(existing.status)) {
      return badRequest(res, `submission is already ${existing.status} — nothing to reject`, 409);
    }

    // Same two guards as adminPanel's reject route, because both are admin
    // doors onto the same row:
    //  - the terminal-status filter keeps a decision from being overwritten,
    //    so an already-paid submission cannot be re-labelled 'rejected' (or
    //    the reverse) and leave the ledger disagreeing with the review record;
    //  - setting assignment_status closes the reviewer voting state. Left at
    //    'assigned'/'voting', the next reviewer vote reached
    //    minesReviewService.checkAndResolve() -> settle(), which flipped the
    //    rejected row to 'auto_approved' and paid a task an admin had refused.
    const appealUpheld = existing.appeal && existing.appeal.status === 'open'
      ? {
          'appeal.status': 'upheld',
          'appeal.reviewedAt': new Date(),
          'appeal.reviewedBy': req.user?._id || req.user?.id || null,
          'appeal.decisionNote': note || 'Rejection upheld after appeal',
        }
      : {};
    const row = await TaskSubmission.findOneAndUpdate(
      { _id: req.params.id, status: { $nin: TERMINAL_STATUSES } },
      { $set: { status: 'rejected', assignment_status: 'rejected', rejection_note: note || null, ...appealUpheld } },
      { new: true }
    ).lean();
    if (!row) return badRequest(res, 'submission is already settled — nothing to reject', 409);
    if (row.miner_id) {
      // Same catalogue contract as the submit path: mining.proof_rejected
      // requires campaign_name + user_safe_reason, so the old {submissionId,
      // note} payload never dispatched. userSafeReason is the engine's
      // sanitizer for admin free-text and supplies the generic-but-honest
      // fallback when the admin left the note empty.
      let campaignName = 'Mining task';
      if (row.campaign_id) {
        const camp = await Campaign.findById(row.campaign_id).select('title').lean().catch(() => null);
        if (camp?.title) campaignName = camp.title;
      }
      activityEvents.emitProofRejected(row.miner_id.toString(), {
        campaign_name: campaignName,
        user_safe_reason: activityEvents.userSafeReason(note, 'The submission did not meet the campaign requirements'),
        submission_reference: String(req.params.id),
      }).catch(() => {});
    }
    chainMinesAudit(req, 'mines_submission_rejected', `submission:${req.params.id}`, { note: note || null });
    res.json(ok(row));
  } catch (e) { res.status(400).json(fail(e)); }
});

// Balance operations - for cross-app MLPTS sync (admin only)
router.post('/balance/credit', idempotency({ required: true }), requireAdmin, async (req, res) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const { amount, userId } = req.body;
      if (typeof amount !== 'number' || amount <= 0) throw new Error('invalid amount');
      if (!userId) throw new Error('userId required');
      if (!mongoose.Types.ObjectId.isValid(userId)) throw new Error('invalid userId format');
      
      const user = await User.findById(userId).session(session);
      if (!user) throw new Error('user not found');

      // GATE 61.1: Wallet-first enforcement — reject credit if no wallet linked
      requireWalletAddress(user, { userId, flow: 'admin_balance_credit' });

      await User.findByIdAndUpdate(userId, { $inc: { mlpts_balance: amount } }).session(session);
      await WalletTransaction.create([{
        user_id: userId,
        type: 'credit',
        amount,
        currency: 'MLPTS',
        description: 'Balance credit by admin',
      }], { session });
      // GATE 61: Synchronize admin credit to MallPointAccount for conversion
      await syncMallPointAccount(User.decryptUserPii(user).walletAddress, amount, session, {
        userId,
        flow: 'admin_balance_credit',
      });
      chainMinesAudit(req, 'admin_mlpts_credit', `user:${userId}`, { amount, currency: 'MLPTS' });
    });
    res.json(ok({ success: true }));
  } catch (e) { respondFailure(res, e, fail, { operation: 'balance_credit' }); }
  finally { session.endSession(); }
});

router.post('/balance/deduct', idempotency({ required: true }), requireAdmin, async (req, res) => {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const { amount, userId } = req.body;
      if (typeof amount !== 'number' || amount <= 0) throw new Error('invalid amount');
      if (!userId) throw new Error('userId required');
      if (!mongoose.Types.ObjectId.isValid(userId)) throw new Error('invalid userId format');
      
      // C5: Atomic earned-balance check and deduct — purchased points are for
      // campaign funding and are never admin-deducted as if they were earned.
      const result = await User.findOneAndUpdate(
        {
          _id: userId,
          $expr: {
            $gte: [
              { $subtract: [{ $ifNull: ['$mlpts_balance', 0] }, { $ifNull: ['$mlpts_purchased_balance', 0] }] },
              amount,
            ],
          },
        },
        { $inc: { mlpts_balance: -amount } },
        { session, new: true }
      );
      
      if (!result) throw new Error('insufficient balance or user not found');
      
      await WalletTransaction.create([{
        user_id: userId,
        type: 'debit',
        amount,
        currency: 'MLPTS',
        description: 'Balance deduction by admin',
      }], { session });
      // GATE 61: Synchronize admin deduct to MallPointAccount for conversion consistency
      await syncMallPointAccount(User.decryptUserPii(result).walletAddress, -amount, session, {
        userId,
        flow: 'admin_balance_deduct',
      });
      chainMinesAudit(req, 'admin_mlpts_deduct', `user:${userId}`, { amount, currency: 'MLPTS' });
    });
    res.json(ok({ success: true }));
  } catch (e) { respondFailure(res, e, fail, { operation: 'balance_deduct' }); }
  finally { session.endSession(); }
});

module.exports = router;
// The hourly analytics snapshot (jobs/participationSnapshots.js) records the
// board, so it has to rank people by exactly these rules rather than
// re-deriving them: a second implementation of "who is rankable, and what may
// be shown about them" is how a leaderboard and its own history start telling
// different stories about the same account on the same day.
module.exports._internals = { rankedParticipants, listableParticipants, accountsByIdStrings, BOARD_LIMIT };