/**
 * Reviewer capacity: measuring when the review pool is too small, and letting the
 * reviewers themselves decide whether to grow it.
 *
 * The pool is a fixed number of staked accounts (minesReviewService) doing paid,
 * human-pace work on everyone else's submissions. When the queue grows past what
 * they can clear, submissions sit — and the platform's two options (make people
 * wait, or approve more reviewers) are both somebody else's problem, so neither
 * should be decided by a cron alone. This service turns the first option into a
 * measurement and the second into a ballot.
 *
 * The measurement is the trigger the feature was asked for, in its own words: a
 * reviewer who would have to cast REVIEW_CAPACITY_TRIGGER_VOTES (5) votes inside
 * REVIEW_CAPACITY_BAND_MINUTES (3) minutes is not reviewing, they are clicking.
 * So `measure()` asks how many uncast votes each eligible reviewer owes, converts
 * that to minutes at REVIEW_CAPACITY_MINUTES_PER_VOTE, and calls the pool short
 * when the votes owed cross the trigger and the minutes cross the band. Both
 * figures travel with the poll, because a ballot that says "capacity is short"
 * without the arithmetic is not a ballot, it is an instruction.
 *
 * The ballot belongs to the accounts holding an active review stake, weighted by
 * that stake — the same quantity that divides a task's pay pool
 * (minesReviewService.reviewerPayShares), so one's say in the rule and one's share
 * of the reward move together. Larger side wins outright. Below
 * `quorum` ballots nothing is decided (a poll carried by the single reviewer whose
 * pay would rise the most is not a mandate), and either way there is a cooldown
 * before the queue may ask again.
 *
 * A YES does exactly two things, both recorded on the poll:
 *   1. raises the reviewers-per-submission bonus on models/ReviewCapacityState.js,
 *      up to minesReviewService.REVIEWERS_PER_TASK_CEILING;
 *   2. grants platform approval to the accounts named in `trigger.approvableAccounts`
 *      — staked, already applied, and waiting on nothing but approval. Accounts
 *      that applied after the poll opened are NOT approved by it.
 *
 * It never touches money. Review pay is an issuance per vote, so growing the pool
 * grows what a round pays out in total; that is why the ceiling exists and why the
 * question text states the new number rather than "add reviewers".
 */
const ReviewCapacityPoll = require('../models/ReviewCapacityPoll');
const ReviewCapacityState = require('../models/ReviewCapacityState');
const MinesReviewer = require('../models/MinesReviewer');
const TaskSubmission = require('../models/TaskSubmission');
const ValidatorApplication = require('../models/ValidatorApplication');
const minesReviewService = require('./minesReviewService');
const validatorEligibility = require('./validatorEligibility');
const { notifyUser } = require('./notify');
const { appendAuditEvent } = require('./auditChainService');
const logger = require('../utils/logger');

const HOUR = 60 * 60 * 1000;

/** Votes one reviewer would have to cast inside the band to count as overloaded. */
const TRIGGER_VOTES = Number(process.env.REVIEW_CAPACITY_TRIGGER_VOTES || 5);
/** The band "2 to 3 minutes", taken at its upper edge so the trigger is the slower, rarer one. */
const BAND_MINUTES = Number(process.env.REVIEW_CAPACITY_BAND_MINUTES || 3);
/** How long one careful look at a submission takes, used to turn votes into minutes. */
const MINUTES_PER_VOTE = Number(process.env.REVIEW_CAPACITY_MINUTES_PER_VOTE || 2.5);
const VOTING_HOURS = Number(process.env.REVIEW_CAPACITY_VOTING_HOURS || 24);
const COOLDOWN_HOURS = Number(process.env.REVIEW_CAPACITY_COOLDOWN_HOURS || 24);
/** Reviewers a passed poll adds to each submission. */
const STEP = Number(process.env.REVIEW_CAPACITY_STEP || 2);
/** Share of the staked pool that must ballot for the result to count. */
const QUORUM_SHARE = Number(process.env.REVIEW_CAPACITY_QUORUM_SHARE || 1 / 3);

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * How far behind the pool is, as a number a ballot can be written from.
 *
 * `openVoteSlots` counts uncast votes on rounds that already went out; the
 * unassigned queue is projected at `reviewersPerTask` slots each, because that is
 * what assigning them would cost. A pool with no eligible reviewer reports
 * `votesPerReviewer: null` rather than Infinity — a poll cannot be voted on by
 * nobody, and `can_open_poll: false` with a reason is the honest answer.
 */
async function measure({ now = new Date() } = {}) {
  const reviewersPerTask = await minesReviewService.effectiveReviewersPerTask();

  const [openRounds, stakedRows, allowedKeys, pendingApplications] = await Promise.all([
    TaskSubmission.find({ assignment_status: { $in: ['assigned', 'voting'] } })
      .select('assigned_validators validator_votes votes_required')
      .lean(),
    MinesReviewer.find({ stakeStatus: 'active' })
      .select('validator_id stakedAmount minRequiredStake')
      .lean(),
    validatorEligibility.allowedAccountKeys().catch((err) => {
      logger.warn('reviewCapacity', 'allow-list unreadable while measuring capacity', { error: err.message });
      return null;
    }),
    ValidatorApplication.find({ status: 'pending' }).select('userId').lean(),
  ]);

  let openVoteSlots = 0;
  let openSubmissions = 0;
  for (const round of openRounds) {
    const cast = Object.keys(round.validator_votes || {}).length;
    const owed = Math.max(0, num(round.votes_required, (round.assigned_validators || []).length || 0) - cast);
    if (owed > 0) {
      openSubmissions += 1;
      openVoteSlots += owed;
    }
  }

  const unassigned = await TaskSubmission.countDocuments({
    status: 'manual_review',
    assignment_status: { $in: ['none', 'pending_assignment'] },
  }).catch(() => 0);
  const projectedSlots = openVoteSlots + unassigned * reviewersPerTask;

  const eligible = allowedKeys === null
    ? null
    : stakedRows.filter((row) => allowedKeys.has(String(row.validator_id)));
  const pendingKeys = new Set(pendingApplications.filter((app) => app.userId).map((app) => String(app.userId)));
  // Staked, not yet approved, and with an application on file: the exact set a
  // YES can act on. A staked account that never applied stays out of it — the
  // poll approves reviewers, it does not enrol them.
  const approvableAccounts = (eligible === null ? [] : stakedRows)
    .map((row) => String(row.validator_id))
    .filter((key) => !(allowedKeys && allowedKeys.has(key)) && pendingKeys.has(key));

  const votesPerReviewer = eligible && eligible.length > 0
    ? Math.ceil(projectedSlots / eligible.length)
    : null;
  const minutesToClear = votesPerReviewer === null
    ? null
    : Math.round(votesPerReviewer * MINUTES_PER_VOTE * 10) / 10;

  return {
    measured_at: now.toISOString(),
    reviewers_per_task: reviewersPerTask,
    ceiling: minesReviewService.REVIEWERS_PER_TASK_CEILING,
    staked_reviewers: stakedRows.length,
    // null means "the approval list could not be read", which is not the same
    // answer as 0 and must not open a poll either.
    eligible_reviewers: eligible === null ? null : eligible.length,
    open_submissions: openSubmissions,
    open_vote_slots: openVoteSlots,
    unassigned_submissions: unassigned,
    projected_vote_slots: projectedSlots,
    votes_per_reviewer: votesPerReviewer,
    minutes_per_vote: MINUTES_PER_VOTE,
    minutes_to_clear: minutesToClear,
    band_minutes: BAND_MINUTES,
    trigger_votes: TRIGGER_VOTES,
    pending_applicants: approvableAccounts.length,
    approvable_accounts: approvableAccounts,
    allow_list_readable: allowedKeys !== null,
    overloaded: votesPerReviewer !== null
      && votesPerReviewer >= TRIGGER_VOTES
      && minutesToClear > BAND_MINUTES,
  };
}

/** The question as it will be recorded — written once, at open time. */
function questionText({ extra, from, to, applicants }) {
  const grant = extra > 0
    ? `Raise the reviewers assigned to each submission from ${from} to ${to}`
    : 'Keep the reviewers assigned to each submission at ' + from;
  const approval = applicants > 0
    ? ` and approve the ${applicants} account${applicants === 1 ? '' : 's'} already holding a review stake whose application is only waiting on platform approval`
    : '';
  return `The review queue is behind. Should the platform ${grant}${approval}?`;
}

function pollOpenBlockers(snapshot) {
  if (!snapshot.allow_list_readable) return 'approval_list_unreadable';
  if (snapshot.staked_reviewers === 0) return 'no_staked_reviewers';
  if (snapshot.eligible_reviewers === 0) return 'no_eligible_reviewers';
  if (!snapshot.overloaded) return 'not_overloaded';
  if (snapshot.reviewers_per_task >= snapshot.ceiling && snapshot.pending_applicants === 0) {
    return 'at_ceiling';
  }
  return null;
}

/**
 * Open a poll for the measured backlog, if the rules allow it.
 *
 * Returns { opened: false, reason } for every refusal, so the caller (the cron,
 * the admin panel, the Governance page) can say why nothing appeared rather than
 * looking broken.
 */
async function openPoll({ now = new Date(), snapshot } = {}) {
  const view = snapshot || await measure({ now });
  const blocker = pollOpenBlockers(view);
  if (blocker) return { opened: false, reason: blocker, snapshot: view };

  const existing = await ReviewCapacityPoll.findOne({ status: 'open' }).lean();
  if (existing) return { opened: false, reason: 'poll_already_open', pollId: String(existing._id), snapshot: view };

  const last = await ReviewCapacityPoll.findOne({}).sort({ openedAt: -1 }).lean();
  if (last?.cooldownUntil && new Date(last.cooldownUntil) > now) {
    return {
      opened: false,
      reason: 'cooldown',
      cooldownUntil: new Date(last.cooldownUntil).toISOString(),
      snapshot: view,
    };
  }

  const from = view.reviewers_per_task;
  const to = Math.min(from + STEP, view.ceiling);
  const extra = to - from;
  const electorate = view.staked_reviewers;
  const poll = await ReviewCapacityPoll.create({
    status: 'open',
    openedAt: now,
    closesAt: new Date(now.getTime() + VOTING_HOURS * HOUR),
    question: questionText({ extra, from, to, applicants: view.pending_applicants }),
    proposal: {
      extraReviewersPerTask: extra,
      reviewersPerTaskBefore: from,
      reviewersPerTaskAfter: to,
      ceiling: view.ceiling,
      autoApproveStakedApplicants: view.pending_applicants > 0,
    },
    trigger: {
      stakedReviewers: view.staked_reviewers,
      eligibleReviewers: view.eligible_reviewers,
      openSubmissions: view.open_submissions,
      openVoteSlots: view.open_vote_slots,
      votesPerReviewer: view.votes_per_reviewer,
      minutesPerVote: view.minutes_per_vote,
      minutesToClear: view.minutes_to_clear,
      bandMinutes: view.band_minutes,
      triggerVotes: view.trigger_votes,
      pendingApplicants: view.pending_applicants,
      approvableAccounts: view.approvable_accounts,
    },
    electorate,
    quorum: Math.max(1, Math.ceil(electorate * QUORUM_SHARE)),
  });

  logger.info('reviewCapacity', 'capacity poll opened', {
    pollId: String(poll._id),
    votesPerReviewer: view.votes_per_reviewer,
    minutesToClear: view.minutes_to_clear,
    from,
    to,
    electorate,
  });

  try {
    const seats = await MinesReviewer.find({ stakeStatus: 'active' }).select('validator_id').lean();
    await Promise.all(seats.map((seat) => notifyUser(
      { _id: seat.validator_id },
      {
        kind: 'governance',
        title: 'Reviewer capacity poll is open',
        body: `${view.votes_per_reviewer} review votes are waiting per reviewer — about ${view.minutes_to_clear} minutes of work `
          + `against a ${view.band_minutes}-minute band. A poll is open for ${VOTING_HOURS} hours on raising `
          + `each submission's reviewers from ${from} to ${to}`
          + `${view.pending_applicants > 0 ? ` and approving the ${view.pending_applicants} staked account(s) waiting on approval` : ''}. `
          + 'Your vote counts with your stake.',
        category: 'governance',
        data: { pollId: String(poll._id), votesPerReviewer: view.votes_per_reviewer },
      },
    )));
  } catch (err) {
    logger.warn('reviewCapacity', 'opening notice failed (poll is still open)', { error: err.message });
  }

  return { opened: true, poll, snapshot: view };
}

/**
 * One ballot, from a staked account, weighted by that account's bond.
 *
 * The write is the guard: `status: 'open'` plus the not-in-votes filter mean a
 * double-click and a tally running at the same second cannot cast twice, and a
 * vote that arrives after the close is refused rather than silently retallying a
 * decided poll.
 */
async function castVote({ pollId, userId, option, now = new Date() }) {
  if (!['yes', 'no'].includes(option)) return { ok: false, code: 'bad_option' };

  const seat = await MinesReviewer.findOne({ validator_id: userId, stakeStatus: 'active' }).lean();
  if (!seat) {
    return { ok: false, code: 'not_staked', error: 'Only accounts holding an active review stake may ballot on reviewer capacity.' };
  }
  // A seat with no readable bond still gets one vote: a ballot worth 0 would
  // silence someone for a data problem they cannot see.
  const weight = Math.max(1, minesReviewService.stakeWeight(seat));

  const claimed = await ReviewCapacityPoll.findOneAndUpdate(
    { _id: pollId, status: 'open', closesAt: { $gt: now }, 'votes.validator_id': { $ne: userId } },
    {
      $push: { votes: { validator_id: userId, option, weight, at: now } },
      $inc: option === 'yes' ? { yesWeight: weight, yesCount: 1 } : { noWeight: weight, noCount: 1 },
    },
    { returnDocument: 'after' }
  ).lean().catch(() => null);

  if (claimed) return { ok: true, poll: claimed, weight };

  const poll = await ReviewCapacityPoll.findOne({ _id: pollId }).lean();
  if (!poll) return { ok: false, code: 'not_found' };
  if (poll.status !== 'open') return { ok: false, code: 'closed', status: poll.status };
  if (new Date(poll.closesAt) <= now) return { ok: false, code: 'closed', status: 'open' };
  const already = (poll.votes || []).find((v) => String(v.validator_id) === String(userId));
  if (already) {
    return {
      ok: false,
      code: 'already_voted',
      option: already.option,
      error: 'This stake has already balloted. Votes cannot be changed once cast.',
    };
  }
  return { ok: false, code: 'not_electorate' };
}

/**
 * Grant what the voters approved.
 *
 * The bonus is an increment, not an absolute, so a poll that runs while an admin
 * has already raised the number by hand cannot undo their change. Approvals use a
 * conditional write per application, so an applicant an admin rejected in the
 * meantime is not quietly approved by a poll they won.
 */
async function applyOutcome(poll, now) {
  const applied = {
    bonusReviewers: null,
    reviewersPerTask: null,
    applicantsApproved: 0,
    approvedAccounts: [],
  };

  const extra = Number(poll.proposal?.extraReviewersPerTask) || 0;
  if (extra > 0) {
    const state = await ReviewCapacityState.findOneAndUpdate(
      { _id: 'singleton' },
      { $inc: { bonusReviewers: extra }, $set: { lastPollId: poll._id, raisedAt: now } },
      { upsert: true, returnDocument: 'after' }
    );
    const ceiling = minesReviewService.REVIEWERS_PER_TASK_CEILING;
    const base = minesReviewService.REVIEWERS_PER_TASK;
    const maxBonus = Math.max(0, ceiling - base);
    if (state && Number(state.bonusReviewers) > maxBonus) {
      await ReviewCapacityState.updateOne({ _id: 'singleton' }, { $set: { bonusReviewers: maxBonus } });
      applied.bonusReviewers = maxBonus;
    } else {
      applied.bonusReviewers = Number(state?.bonusReviewers) || 0;
    }
    applied.reviewersPerTask = Math.min(base + applied.bonusReviewers, ceiling);
  }

  const keys = (poll.trigger?.approvableAccounts || []).map(String);
  if (poll.proposal?.autoApproveStakedApplicants && keys.length > 0) {
    const applications = await ValidatorApplication.find({ status: 'pending', userId: { $in: keys } })
      .select('userId moniker applicantAddress')
      .lean();
    for (const app of applications) {
      const updated = await ValidatorApplication.findOneAndUpdate(
        { _id: app._id, status: 'pending' },
        {
          $set: {
            status: 'approved',
            reviewedAt: now,
            reviewer: `capacity-poll:${poll._id}`,
            // isActiveValidator is off-chain review bookkeeping only (see the
            // model's own note) — setting it here claims no on-chain bond.
            isActiveValidator: true,
            reviewNotes: `Approved by reviewer-capacity poll ${poll._id} (${poll.yesWeight} vs ${poll.noWeight} stake weight, `
              + `${poll.yesCount}/${poll.yesCount + poll.noCount} ballots)`,
          },
        },
        { returnDocument: 'after' }
      ).catch(() => null);
      if (!updated) continue;

      applied.approvedAccounts.push(String(app.userId));
      applied.applicantsApproved += 1;
      appendAuditEvent(
        { id: 'reviewer_capacity_poll', role: 'system' },
        'validator_capacity_approved',
        `user:${String(app.userId)}`,
        { pollId: String(poll._id), applicationId: String(app._id), approvedBy: 'capacity_poll' }
      ).catch(() => {});

      const account = await MinesReviewer.findOne({ validator_id: app.userId }).lean().catch(() => null);
      if (account) {
        notifyUser({ _id: app.userId }, {
          kind: 'governance',
          title: 'Approved as a Proof Reviewer by vote',
          body: `Reviewers voted to grow the pool, and your staked application was approved as part of it `
            + `(${poll.proposal.reviewersPerTaskAfter} reviewers per submission from now on). `
            + 'Submissions will start landing in your reviewer queue.',
          category: 'governance',
          data: { pollId: String(poll._id), reviewersPerTask: poll.proposal.reviewersPerTaskAfter },
        }).catch(() => {});
      }
    }
  }

  appendAuditEvent(
    { id: 'reviewer_capacity_poll', role: 'system' },
    'reviewer_capacity_poll_approved',
    `poll:${String(poll._id)}`,
    {
      yesWeight: poll.yesWeight,
      noWeight: poll.noWeight,
      ballots: poll.yesCount + poll.noCount,
      electorate: poll.electorate,
      bonusReviewers: applied.bonusReviewers,
      reviewersPerTask: applied.reviewersPerTask,
      applicantsApproved: applied.applicantsApproved,
      backlog: {
        votesPerReviewer: poll.trigger?.votesPerReviewer,
        minutesToClear: poll.trigger?.minutesToClear,
      },
    }
  ).catch(() => {});

  return applied;
}

/**
 * Close a poll whose window has run out and make its result true.
 *
 * The claim (status open -> decided) is the conditional write, so two sweeps on
 * the same clock cannot both apply a YES and double the bonus. Below quorum,
 * nothing changes either way: the poll expires, and the reason is recorded so the
 * page can say the pool stayed small because nobody voted, not because voters
 * refused.
 */
async function closeDuePolls({ now = new Date() } = {}) {
  const due = await ReviewCapacityPoll.find({ status: 'open', closesAt: { $lte: now } })
    .sort({ closesAt: 1 })
    .lean();

  const results = [];
  for (const poll of due) {
    const ballots = poll.yesCount + poll.noCount;
    const quorate = ballots >= poll.quorum;
    const approved = quorate && poll.yesWeight > poll.noWeight;
    const reason = !quorate ? 'no_quorum' : (poll.yesWeight === poll.noWeight ? 'tie' : (approved ? 'majority_yes' : 'majority_no'));

    const claimed = await ReviewCapacityPoll.findOneAndUpdate(
      { _id: poll._id, status: 'open' },
      {
        $set: {
          status: approved ? 'approved' : (quorate ? 'rejected' : 'expired'),
          decidedAt: now,
          cooldownUntil: new Date(now.getTime() + COOLDOWN_HOURS * HOUR),
          'outcome.approved': approved,
          'outcome.reason': reason,
        },
      },
      { returnDocument: 'after' }
    ).catch(() => null);
    if (!claimed) {
      results.push({ pollId: String(poll._id), closed: false, reason: 'already_closed' });
      continue;
    }

    let applied = { applicantsApproved: 0, approvedAccounts: [] };
    if (approved) {
      try {
        applied = await applyOutcome(claimed, now);
        await ReviewCapacityPoll.updateOne({ _id: poll._id }, {
          $set: {
            'outcome.bonusReviewers': applied.bonusReviewers,
            'outcome.reviewersPerTask': applied.reviewersPerTask,
            'outcome.applicantsApproved': applied.applicantsApproved,
            'outcome.approvedAccounts': applied.approvedAccounts,
          },
        });
      } catch (err) {
        // The vote is still on record as approved; what failed is the grant. Say
        // so in the log and the outcome rather than pretending the poll decided
        // nothing, and let an admin finish it from the Validators window.
        logger.error('reviewCapacity', 'capacity poll approved but applying its outcome failed', err, {
          pollId: String(poll._id),
        });
        await ReviewCapacityPoll.updateOne({ _id: poll._id }, {
          $set: { 'outcome.reason': `${reason}_apply_failed`, 'outcome.applicantsApproved': 0 },
        }).catch(() => {});
      }
    }

    try {
      const seats = await MinesReviewer.find({ stakeStatus: 'active' }).select('validator_id').lean();
      const perTaskNow = applied.reviewersPerTask
        ?? claimed.proposal.reviewersPerTaskAfter
        ?? claimed.proposal.reviewersPerTaskBefore;
      const approvedPlural = applied.applicantsApproved === 1 ? '' : 's';
      await Promise.all(seats.map((seat) => notifyUser({ _id: seat.validator_id }, {
        kind: 'governance',
        title: approved
          ? 'Reviewer capacity poll passed'
          : (reason === 'no_quorum'
            ? 'Reviewer capacity poll closed without enough ballots'
            : 'Reviewer capacity poll was voted down'),
        body: approved
          ? `Each submission now goes to ${perTaskNow} reviewers`
            + (applied.applicantsApproved > 0
              ? `, and ${applied.applicantsApproved} staked account${approvedPlural} waiting only on platform approval ${approvedPlural ? 'were' : 'was'} approved by the vote.`
              : '.')
          : (reason === 'no_quorum'
            ? `Only ${ballots} of ${claimed.electorate} staked reviewers balloted, so nothing changed: each submission still goes to `
              + `${claimed.proposal.reviewersPerTaskBefore} reviewers.`
            : `The vote went ${reason === 'tie' ? 'even' : 'against'} growing the pool, so nothing changed: each submission still goes to `
              + `${claimed.proposal.reviewersPerTaskBefore} reviewers.`),
        category: 'governance',
        data: { pollId: String(poll._id), approved, reason, reviewersPerTask: perTaskNow },
      })));
    } catch (err) {
      logger.warn('reviewCapacity', 'result notice failed', { error: err.message });
    }

    results.push({
      pollId: String(poll._id),
      closed: true,
      status: claimed.status,
      reason,
      ballots,
      quorum: poll.quorum,
      ...applied,
    });
  }

  return results;
}

/** The cron's run: settle anything due, then ask for more hands if the queue still says so. */
async function sweep({ now = new Date() } = {}) {
  const closed = await closeDuePolls({ now });
  const opened = await openPoll({ now });
  return { closed, opened };
}

function capacityPollEnabled() {
  const flag = String(process.env.REVIEW_CAPACITY_POLLS ?? '').toLowerCase();
  // Off only on an explicit 'false'/'0'; an unset flag means the balance rule is live.
  return flag !== 'false' && flag !== '0';
}

/**
 * An admin ends a ballot without letting it be decided.
 *
 * Cancellation is auditable and costs the same cooldown a decided poll would, so
 * "cancel it until the reviewers vote the way we want" is not a way to keep asking.
 */
async function cancelPoll({ pollId, actor, reason, now = new Date() }) {
  const claimed = await ReviewCapacityPoll.findOneAndUpdate(
    { _id: pollId, status: 'open' },
    {
      $set: {
        status: 'cancelled',
        decidedAt: now,
        cooldownUntil: new Date(now.getTime() + COOLDOWN_HOURS * HOUR),
        cancelledBy: actor ? { id: String(actor._id || actor.id || ''), role: actor.role || 'admin' } : 'system',
        cancelReason: String(reason || '').slice(0, 300),
        'outcome.approved': false,
        'outcome.reason': 'admin',
      },
    },
    { returnDocument: 'after' }
  ).catch(() => null);
  if (!claimed) return { ok: false, code: 'not_open' };

  appendAuditEvent(actor, 'reviewer_capacity_poll_cancelled', `poll:${String(pollId)}`, {
    reason: claimed.cancelReason,
    ballots: claimed.yesCount + claimed.noCount,
    yesWeight: claimed.yesWeight,
    noWeight: claimed.noWeight,
  }).catch(() => {});
  return { ok: true, poll: claimed };
}

/** What the Governance page needs: the live measurement and whatever is being voted on. */
async function currentView({ userId, now = new Date() }) {
  const snapshot = await measure({ now });
  const [openPollDoc, state, recent] = await Promise.all([
    ReviewCapacityPoll.findOne({ status: 'open' }).lean(),
    ReviewCapacityState.findOne({ _id: 'singleton' }).lean().catch(() => null),
    ReviewCapacityPoll.find({ status: { $in: ['approved', 'rejected', 'expired', 'cancelled'] } })
      .sort({ decidedAt: -1 }).limit(5).lean(),
  ]);
  const seat = userId
    ? await MinesReviewer.findOne({ validator_id: userId }).select('stakeStatus stakedAmount minRequiredStake').lean().catch(() => null)
    : null;
  const last = recent[0] || null;

  return {
    snapshot,
    // A running poll is the actual reason there is no new ballot, and it outranks
    // the measurement: "not_overloaded" would be wrong to show while a vote on
    // this exact backlog is open right now.
    blocker: openPollDoc ? 'poll_already_open' : pollOpenBlockers(snapshot),
    bonus_reviewers: Number(state?.bonusReviewers) || 0,
    next_poll_at: openPollDoc?.cooldownUntil
      || (last?.cooldownUntil && new Date(last.cooldownUntil) > now ? new Date(last.cooldownUntil).toISOString() : null),
    open_poll: openPollDoc
      ? {
        ...openPollDoc,
        my_ballot: userId
          ? (openPollDoc.votes || []).find((v) => String(v.validator_id) === String(userId))?.option || null
          : null,
      }
      : null,
    can_vote: Boolean(seat && seat.stakeStatus === 'active' && openPollDoc && new Date(openPollDoc.closesAt) > now),
    recent: recent.map((poll) => ({
      _id: poll._id,
      status: poll.status,
      question: poll.question,
      openedAt: poll.openedAt,
      decidedAt: poll.decidedAt,
      yesWeight: poll.yesWeight,
      noWeight: poll.noWeight,
      yesCount: poll.yesCount,
      noCount: poll.noCount,
      quorum: poll.quorum,
      outcome: poll.outcome,
      proposal: poll.proposal,
      trigger: { votesPerReviewer: poll.trigger?.votesPerReviewer, minutesToClear: poll.trigger?.minutesToClear },
    })),
  };
}

module.exports = {
  TRIGGER_VOTES,
  BAND_MINUTES,
  MINUTES_PER_VOTE,
  VOTING_HOURS,
  COOLDOWN_HOURS,
  STEP,
  QUORUM_SHARE,
  measure,
  pollOpenBlockers,
  openPoll,
  castVote,
  closeDuePolls,
  applyOutcome,
  cancelPoll,
  sweep,
  currentView,
  capacityPollEnabled,
};
