/**
 * Hourly participation snapshot.
 *
 * Runs at the top of every UTC hour and writes one ParticipationSnapshot row
 * answering two questions that no stored document can answer later:
 *
 *   who was at the top of the all-time board at that instant, and
 *   who earned the most *during* that hour.
 *
 * The first cannot be rebuilt because the board is derived from
 * TaskSubmission totals as they stand now — an hour that passed with a
 * different leader left no trace before this job existed. The second cannot be
 * derived from the board at all: the account that earned the most in a given
 * hour is frequently one sitting 40th overall, which is precisely the
 * participant an hourly view is meant to surface.
 *
 * Both halves respect the same privacy switches the public board does, because
 * this collection is readable by any signed-in participant.
 *
 * The write is upsert-on-hour, so a retried or manually re-run capture
 * replaces that hour instead of adding a competing row for the same point on a
 * chart.
 */
const cron = require('node-cron');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const ParticipationSnapshot = require('../models/ParticipationSnapshot');
const minesRoutes = require('../routes/mines');
const { privacyByAccount, isDiscoverable, isActivityShown } = require('../utils/profileVisibility');
const logger = require('../utils/logger');

const { rankedParticipants, listableParticipants, accountsByIdStrings } = minesRoutes._internals;

// Rows kept per half. The all-time half mirrors the public board's own limit;
// the hourly list is deliberately shorter, because the screen plots a line
// through the leaders rather than rendering a second leaderboard.
const ALL_TIME_TOP = 10;
const HOURLY_TOP = 10;

const hourKey = (when) => new Date(when).toISOString().slice(0, 13);

async function captureAllTime() {
  let ranked;
  try {
    ranked = await rankedParticipants();
  } catch (err) {
    // Recorded, not thrown: the hourly half below is still worth having, and a
    // snapshot that says "the board could not be read at 03:00, because X" is
    // more useful next month than an hour that is simply missing.
    return { available: false, reason: `ranking_unreadable: ${err.message || err}` };
  }
  const { entries, notListed } = listableParticipants(ranked);
  const leader = entries[0] || null;
  return {
    available: true,
    participants: ranked.length,
    listed: entries.length,
    hidden: notListed,
    leader: leader ? {
      account: String(leader.id),
      name: leader.name,
      earned: leader.earned,
      tasks: leader.tasks,
      rank_points: leader.rankPoints,
    } : null,
    top: entries.slice(0, ALL_TIME_TOP).map((r) => ({
      position: r.position,
      account: String(r.id),
      name: r.name,
      earned: r.earned,
      tasks: r.tasks,
    })),
  };
}

/**
 * Who earned what inside this hour, from the ledger rather than from the board.
 *
 * Only `flow: 'reward'` rows are grouped, because that is the flow that carries
 * a `userId`: a Mallpoints purchase or an MLCNS swap is journalled against the
 * wallet address and nothing links the address back to an account without
 * decrypting every user row. Those credits are reported as `unaccounted_mlpts`
 * for the hour instead of being silently added to a person's total or dropped.
 */
async function captureHourly(since, until) {
  const rows = await LiquidityPoolActivity.aggregate([
    { $match: { createdAt: { $gte: since, $lt: until }, flow: 'reward', status: 'success' } },
    { $addFields: { mlpts: { $ifNull: ['$metadata.mlptsAmount', 0] } } },
    { $match: { mlpts: { $gt: 0 }, userId: { $nin: [null, ''] } } },
    { $group: { _id: '$userId', earned: { $sum: '$mlpts' }, events: { $sum: 1 } } },
    { $sort: { earned: -1, _id: 1 } },
  ]);

  const other = await LiquidityPoolActivity.aggregate([
    { $match: {
      createdAt: { $gte: since, $lt: until },
      flow: { $in: ['mallpoints_purchase', 'mlcns_swap_to_points'] },
      status: 'success',
    } },
    { $addFields: { mlpts: { $ifNull: ['$metadata.mallpointsAmount', { $ifNull: ['$metadata.mlptsCredited', 0] }] } } },
    { $match: { mlpts: { $gt: 0 } } },
    { $group: { _id: null, earned: { $sum: '$mlpts' }, events: { $sum: 1 } } },
  ]);

  const accounts = await accountsByIdStrings(rows.map((r) => String(r._id)));
  const privacy = await privacyByAccount([...accounts.keys()]);
  const listed = rows
    .filter((r) => accounts.has(String(r._id)))
    .filter((r) => isActivityShown(privacy, r._id))
    .map((r) => {
      const u = accounts.get(String(r._id));
      return {
        account: String(r._id),
        // Same rule as the board: a name only when the account is discoverable,
        // otherwise the anonymous handle built from the id's tail.
        name: isDiscoverable(privacy, r._id) && u.username
          ? u.username
          : `participant ${String(r._id).slice(-6)}`,
        earned: Math.round(r.earned * 1000) / 1000,
        events: r.events,
      };
    });

  const total = rows.reduce((sum, r) => sum + r.earned, 0);
  return {
    available: true,
    scope: 'reward flows attributed to an account',
    since,
    until,
    leader: listed[0] || null,
    total_mlpts: Math.round(total * 1000) / 1000,
    events: rows.reduce((sum, r) => sum + r.events, 0),
    // Points created this hour that no account can be named for.
    unaccounted_mlpts: Math.round(((other[0]?.earned || 0)) * 1000) / 1000,
    unaccounted_events: other[0]?.events || 0,
    earners: rows.length,
    hidden: rows.length - listed.length,
    top: listed.slice(0, HOURLY_TOP),
  };
}

async function runParticipationSnapshot(now = new Date()) {
  const since = new Date(now.getTime() - 60 * 60 * 1000);
  const [allTime, hourly] = await Promise.all([captureAllTime(), captureHourly(since, now)]);

  const doc = {
    hour: hourKey(now),
    captured_at: now,
    all_time: allTime,
    hourly,
  };
  await ParticipationSnapshot.updateOne({ hour: doc.hour }, { $set: doc }, { upsert: true });

  logger.info('participationSnapshots', 'snapshot recorded', {
    hour: doc.hour,
    board_available: allTime.available,
    leader: allTime.leader?.name || null,
    hour_earners: hourly.earners,
    hour_mlpts: hourly.total_mlpts,
  });
  return doc;
}

function start() {
  if (process.env.DISABLE_CRON === '1') {
    logger.info('participationSnapshots', 'DISABLE_CRON=1 — hourly snapshot not scheduled');
    return;
  }
  if (process.env.PARTICIPATION_SNAPSHOT_ENABLED === '0') {
    logger.info('participationSnapshots', 'PARTICIPATION_SNAPSHOT_ENABLED=0 — snapshot disabled');
    return;
  }
  const schedule = process.env.PARTICIPATION_SNAPSHOT_CRON || '5 * * * *';
  cron.schedule(schedule, () => {
    runParticipationSnapshot().catch((err) => logger.error('participationSnapshots', 'snapshot run threw', err));
  });
  logger.info('participationSnapshots', 'started', { schedule });
}

module.exports = { runParticipationSnapshot, captureAllTime, captureHourly, start };
module.exports._internals = { ALL_TIME_TOP, HOURLY_TOP, hourKey };
