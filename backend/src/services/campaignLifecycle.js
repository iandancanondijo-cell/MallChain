const Campaign = require('../models/Campaign');
const User = require('../models/user');
const { notifyUser } = require('./notify');
const logger = require('../utils/logger');

/**
 * When a campaign stops being a task a participant can be offered.
 *
 * `budget_remaining > 0` was the rule every list, the task page and POST /open
 * used, and it is wrong in exactly the direction that hurts: a campaign with
 * 0.4 MLPTS left against a 5-MLPTS task is still "in budget" by that check, so
 * it stayed in Discover, handed out the participant's single link open, took
 * the screenshot — and then could not pay for it, because an approval debits
 * the full reward. The remaining budget therefore has to cover one more
 * reward, not merely be positive.
 */
function isFundable(campaign) {
  if (!campaign) return false;
  if (campaign.status !== 'active') return false;
  const remaining = Number(campaign.budget_remaining);
  if (!Number.isFinite(remaining)) return false;
  const rate = Number(campaign.rate_per_task);
  // A NaN rate is a broken row, and broken rows are not offered. A zero rate
  // has nothing to conserve: every further open costs zero.
  if (!Number.isFinite(rate)) return false;
  if (rate <= 0) return true;
  return remaining >= rate;
}

/**
 * The query clause every "what can this account still do here" read shares,
 * so the public list, the participant feed, the task page and POST /open
 * cannot drift on what "available" means. The floor is the campaign's own
 * rate_per_task, which is why this has to be $expr rather than a constant.
 */
function fundableFilter(extra = {}) {
  return {
    status: 'active',
    ...extra,
    $expr: {
      $gte: [
        { $ifNull: ['$budget_remaining', 0] },
        { $ifNull: ['$rate_per_task', 0] },
      ],
    },
  };
}

/**
 * Completions achieved against the completions the funded budget could buy.
 * The expectation is derived from the owner's own numbers (funded total /
 * rate per task) rather than invented, and is null when no funded total was
 * ever recorded — a legacy row gets "unknown", not a guessed comparison.
 */
function performanceSummary(campaign) {
  const rate = Number(campaign?.rate_per_task);
  const rateSafe = Number.isFinite(rate) ? rate : 0;
  const remainingRaw = Number(campaign?.budget_remaining);
  const remaining = Number.isFinite(remainingRaw) ? Math.max(0, remainingRaw) : 0;
  const totalRaw = campaign?.budget_total;
  const total = totalRaw === null || totalRaw === undefined ? null : Number(totalRaw);
  const completions = Number(campaign?.completions_count) || 0;
  const expected = total !== null && Number.isFinite(total) && rateSafe > 0
    ? Math.floor(total / rateSafe)
    : null;
  const spent = total !== null && Number.isFinite(total)
    ? Math.round(Math.max(0, total - remaining) * 100) / 100
    : null;
  return {
    campaign_id: campaign?._id ? String(campaign._id) : null,
    title: campaign?.title || 'Mines campaign',
    rate_per_task: Math.round(rateSafe * 100) / 100,
    completions_count: completions,
    expected_completions: expected,
    budget_total: total === null || !Number.isFinite(total) ? null : total,
    budget_remaining: Math.round(remaining * 100) / 100,
    spent_mlpts: spent,
    exhausted: campaign ? !isFundable(campaign) : false,
  };
}

/**
 * Called by every path that debits a campaign budget (admin approve, reviewer
 * settle), after the $inc. Returns the campaign *only* at the moment it stops
 * being fundable, and only once: `exhausted_notified_at` is the claim, so the
 * owner is told their campaign ran out exactly one time no matter how many
 * concurrent settlements crossed the line together.
 *
 * Status is deliberately left 'active'. An exhausted campaign is not a
 * completed one — it is funded-out but still the owner's record — and
 * availability is decided by budget, so a later top-up would list it again
 * without any status surgery.
 */
async function completeIfExhausted(campaignId, session) {
  if (!campaignId) return null;
  try {
    const campaign = await Campaign.findById(campaignId).session(session || null).lean();
    if (!campaign) return null;
    if (campaign.status !== 'active') return null;
    if (isFundable(campaign)) return null;
    if (campaign.exhausted_notified_at) return null;

    const claimed = await Campaign.findOneAndUpdate(
      { _id: campaign._id, exhausted_notified_at: null },
      { $set: { exhausted_notified_at: new Date() } },
      { session: session || undefined, new: true }
    ).lean();
    return claimed || null;
  } catch (e) {
    // Budget bookkeeping must not roll back a payout that already happened.
    logger.warn('campaign exhaustion check failed', { campaignId: String(campaignId), error: e.message });
    return null;
  }
}

/**
 * Tell the owner, once, that the campaign can no longer be offered, with how
 * it performed against what they funded. Runs after the paying transaction
 * commits; a failed notification is never allowed to look like a failed
 * payout.
 */
async function announceExhaustion(campaign) {
  if (!campaign?.creator_id) return;
  const summary = performanceSummary(campaign);
  try {
    const owner = await User.findById(campaign.creator_id);
    if (!owner) return;
    const performance = summary.expected_completions === null
      ? `${summary.completions_count} task${summary.completions_count === 1 ? '' : 's'} completed; this campaign has no recorded funded total, so there is no expected count to compare against`
      : `${summary.completions_count} of the ${summary.expected_completions} task${summary.expected_completions === 1 ? '' : 's'} your budget funded ${summary.completions_count === 1 ? 'was' : 'were'} completed`;
    const money = summary.spent_mlpts === null
      ? `${summary.budget_remaining} MLPTS remains, under one ${summary.rate_per_task} MLPTS reward`
      : `${summary.spent_mlpts} of ${summary.budget_total} MLPTS was paid out and ${summary.budget_remaining} MLPTS remains, under one ${summary.rate_per_task} MLPTS reward`;
    await notifyUser(owner, {
      kind: 'campaign',
      category: 'campaigns',
      title: 'Your campaign has run out of budget',
      body: `"${summary.title}" is no longer offered to participants: ${performance}, and ${money}.`,
      data: {
        campaign_id: summary.campaign_id,
        completions: summary.completions_count,
        expected_completions: summary.expected_completions,
        spent_mlpts: summary.spent_mlpts,
        budget_remaining: summary.budget_remaining,
      },
    });
  } catch (e) {
    logger.warn('campaign exhaustion notice failed', { campaignId: summary.campaign_id, error: e.message });
  }
}

module.exports = {
  isFundable,
  fundableFilter,
  performanceSummary,
  completeIfExhausted,
  announceExhaustion,
};
