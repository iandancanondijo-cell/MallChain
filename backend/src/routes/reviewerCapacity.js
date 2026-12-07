/**
 * The reviewer-capacity poll: the one governance surface that decides a
 * Mines review-work rule rather than a chain parameter.
 *
 * It lives under /api/governance because that is where users look for "the
 * platform is asking me to vote", but it is deliberately not x/gov: the
 * electorate is staked Proof Reviewers and each ballot carries that account's
 * bond as its weight (see services/reviewCapacityService.js), not delegated
 * MLCNS. A poll opens itself when the review queue gets long enough that one
 * reviewer would owe ~5 votes and need more than a few minutes to clear them —
 * the frontend never posts to /poll, so nothing here can be prodded into
 * minting a ballot early.
 */
const express = require('express');
const router = express.Router();
const requireAuth = require('../middleware/requireAuth');
const optionalAuth = require('../middleware/optionalAuth');
const capacity = require('../services/reviewCapacityService');
const { preventNoSQLInjection } = require('../middleware/inputValidation');
const { respondFailure } = require('../utils/respondFailure');
const logger = require('../utils/logger');

function ok(data) { return { ok: true, data }; }
function fail(err) {
  if (typeof err === 'string') return { ok: false, error: err };
  logger.error('reviewerCapacity', { error: (err && err.message) || String(err) });
  return { ok: false, error: 'internal error' };
}

// How a vote was refused, and what the client should say. `closed` carries the
// poll's real status so a tab left open since the tally can tell the reviewer
// whether it ended approved, rejected, or out of time.
const VOTE_FAILURES = {
  bad_option: { status: 400, error: 'Choose yes or no.' },
  not_staked: { status: 403, error: 'Only accounts holding an active review stake may ballot on reviewer capacity.' },
  not_found: { status: 404, error: 'poll not found' },
  already_voted: { status: 409 },
  not_electorate: { status: 403, error: 'This account is not part of the electorate for this poll.' },
};

// The whole panel in one read: the live queue measurement, why a poll is or is
// not on the table, the open ballot, and the last few results. Auth is
// optional — the capacity argument is public, and a signed-out user should be
// able to see what reviewers are being asked to decide.
router.get('/current', optionalAuth, async (req, res) => {
  try {
    res.json(ok(await capacity.currentView({ userId: req.user?._id || null })));
  } catch (e) {
    if (respondFailure(res, e, fail)) return;
    res.status(500).json(fail(e));
  }
});

router.post('/poll/:id/vote', preventNoSQLInjection, requireAuth(), async (req, res) => {
  try {
    const result = await capacity.castVote({
      pollId: req.params.id,
      userId: req.user._id,
      option: req.body?.option,
    });
    if (!result.ok) {
      if (result.code === 'closed') {
        return res.status(409).json({
          ok: false,
          error: 'This poll is no longer open for voting.',
          code: 'poll_closed',
          // What it ended as — approved, rejected, expired — so a tab left open
          // since the tally can show the result instead of a dead button.
          poll_status: result.status,
        });
      }
      const known = VOTE_FAILURES[result.code] || { status: 400, error: 'Vote could not be recorded.' };
      return res.status(known.status).json({
        ok: false,
        // The code always travels: `already_voted` and `not_electorate` are both
        // 4xx refusals the page has to answer with different sentences.
        code: result.code,
        error: result.error || known.error,
        ...(result.option ? { previous_option: result.option } : {}),
      });
    }
    res.json(ok({
      poll_id: String(result.poll._id),
      option: req.body.option,
      weight: result.weight,
      yes_weight: result.poll.yesWeight,
      no_weight: result.poll.noWeight,
      ballots: result.poll.yesCount + result.poll.noCount,
      quorum: result.poll.quorum,
      closes_at: result.poll.closesAt,
    }));
  } catch (e) {
    if (respondFailure(res, e, fail)) return;
    res.status(500).json(fail(e));
  }
});

// Admin escape hatch: a poll the platform no longer needs — the backlog cleared
// while it was running, or it opened on a measurement an admin knows to be
// wrong. Cancelling costs the same cooldown an expired poll would, so a poll
// cannot be cancelled and immediately re-run to fish for a better result.
router.post('/poll/:id/cancel', preventNoSQLInjection, requireAuth('admin'), async (req, res) => {
  try {
    const result = await capacity.cancelPoll({
      pollId: req.params.id,
      actor: req.user,
      reason: req.body?.reason,
    });
    if (!result.ok) {
      return res.status(409).json({
        ok: false,
        code: 'poll_not_open',
        error: 'This poll is not open, so there is nothing to cancel.',
      });
    }
    res.json(ok({ poll_id: String(result.poll._id), status: result.poll.status }));
  } catch (e) {
    if (respondFailure(res, e, fail)) return;
    res.status(500).json(fail(e));
  }
});

module.exports = router;
