/**
 * The reviewer-capacity ballot on the Governance page.
 *
 * backend/src/services/reviewCapacityService.js decides three things the page has
 * to state without inventing any of them: the winning side is the larger by review
 * BOND (headcount travels beside it and can disagree), a ballot below quorum
 * expires rather than passing, and the numbers on the card are the ones recorded
 * when the poll opened — a queue that grew afterwards is not what anyone voted on.
 * It is also the only place a signed-in account finds out it cannot ballot, so the
 * three reasons (not signed in, no active bond, window closed) must read differently.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import ReviewerCapacity from './ReviewerCapacity';
import { store } from '../../store/store';
import { governanceApi } from '../../services/governanceApi';
import { toast } from '../../components/ui';

vi.mock('../../services/governanceApi', () => ({
  governanceApi: { getReviewerCapacity: vi.fn(), voteReviewerCapacity: vi.fn() },
}));

vi.mock('../../components/ui', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../components/ui')>();
  return { ...real, toast: vi.fn() };
});

const HOUR = 60 * 60 * 1000;
const isoFromNow = (ms: number) => new Date(Date.now() + ms).toISOString();

function snapshot(over: Record<string, unknown> = {}) {
  return {
    measured_at: isoFromNow(-60_000),
    reviewers_per_task: 6,
    ceiling: 12,
    staked_reviewers: 9,
    eligible_reviewers: 7,
    open_submissions: 14,
    open_vote_slots: 96,
    unassigned_submissions: 0,
    projected_vote_slots: 96,
    votes_per_reviewer: 14,
    minutes_per_vote: 2.5,
    minutes_to_clear: 35,
    band_minutes: 3,
    trigger_votes: 5,
    pending_applicants: 3,
    approvable_accounts: ['a', 'b', 'c'],
    allow_list_readable: true,
    overloaded: true,
    ...over,
  };
}

function poll(over: Record<string, unknown> = {}) {
  return {
    _id: 'poll-1',
    status: 'open',
    question: 'The review queue is behind. Should the platform Raise the reviewers assigned to each submission from 6 to 8?',
    openedAt: isoFromNow(-3 * HOUR),
    closesAt: isoFromNow(21 * HOUR),
    cooldownUntil: null,
    decidedAt: null,
    electorate: 12,
    quorum: 4,
    proposal: {
      extraReviewersPerTask: 2,
      reviewersPerTaskBefore: 6,
      reviewersPerTaskAfter: 8,
      ceiling: 12,
      autoApproveStakedApplicants: true,
    },
    trigger: {
      stakedReviewers: 9,
      eligibleReviewers: 7,
      openSubmissions: 14,
      openVoteSlots: 96,
      votesPerReviewer: 14,
      minutesPerVote: 2.5,
      minutesToClear: 35,
      bandMinutes: 3,
      triggerVotes: 5,
      pendingApplicants: 3,
      approvableAccounts: ['a', 'b', 'c'],
    },
    votes: [],
    // Deliberately contradictory: more bond on Yes, more reviewers on No.
    yesWeight: 130,
    noWeight: 100,
    yesCount: 2,
    noCount: 3,
    my_ballot: null,
    ...over,
  };
}

function view(over: Record<string, unknown> = {}) {
  return {
    snapshot: snapshot(),
    blocker: null,
    bonus_reviewers: 0,
    next_poll_at: null,
    open_poll: null,
    can_vote: false,
    recent: [],
    ...over,
  };
}

async function mount(v: unknown) {
  vi.mocked(governanceApi.getReviewerCapacity).mockResolvedValue({ ok: true, data: v } as never);
  render(<ReviewerCapacity />);
  await waitFor(() => expect(screen.queryByText('Measuring the review queue…')).toBeNull());
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  store.reset();
  store.state.user.authed = true;
});

describe('an open ballot', () => {
  test('restates the numbers recorded when it opened, not the queue as it grows', async () => {
    await mount(view({
      open_poll: poll({ trigger: { ...poll().trigger, votesPerReviewer: 4, minutesToClear: 10 } }),
      snapshot: snapshot({ votes_per_reviewer: 40, minutes_to_clear: 100 }),
    }));

    expect(screen.getByText(/4 review votes owed per reviewer/)).toBeTruthy();
    expect(screen.queryByText(/40 review votes owed per reviewer/)).toBeNull();
  });

  test('shows bond and headcount as two answers and names the one that decides', async () => {
    await mount(view({ open_poll: poll() }));

    expect(screen.getByText('Yes 130')).toBeTruthy();
    expect(screen.getByText('No 100')).toBeTruthy();
    expect(screen.getByText('Yes 2')).toBeTruthy();
    expect(screen.getByText('No 3')).toBeTruthy();
    expect(screen.getByText(/The larger side by review bond wins outright/)).toBeTruthy();
  });

  test('says quorum is reached once enough ballots are in', async () => {
    await mount(view({ open_poll: poll() }));
    expect(screen.getByText(/5 of 4 ballots needed for either side to win — quorum reached/)).toBeTruthy();
  });

  test('says a ballot short of quorum expires rather than loses', async () => {
    await mount(view({ open_poll: poll({ yesCount: 1, noCount: 1, quorum: 4 }) }));
    expect(screen.getByText(/2 of 4 ballots needed/)).toBeTruthy();
    expect(screen.getByText(/below it the ballot expires undecided and nothing changes/)).toBeTruthy();
  });

  test('offers both options only to an account the server says may ballot', async () => {
    await mount(view({ open_poll: poll(), can_vote: true }));
    expect(screen.getByRole('button', { name: /Yes, add reviewers/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /No, keep the pool as is/ })).toBeTruthy();
  });

  test('posts the chosen option with the poll id and confirms the bond it weighed', async () => {
    vi.mocked(governanceApi.voteReviewerCapacity).mockResolvedValue({ ok: true, data: { weight: 80 } } as never);
    await mount(view({ open_poll: poll(), can_vote: true }));

    fireEvent.click(screen.getByRole('button', { name: /Yes, add reviewers/ }));

    await waitFor(() => expect(governanceApi.voteReviewerCapacity).toHaveBeenCalledWith('poll-1', 'yes'));
    expect(toast).toHaveBeenCalledWith('Ballot counted — 80 MLPTS of review bond');
  });

  test('re-reads the panel after a ballot so the tally on screen is the server’s', async () => {
    vi.mocked(governanceApi.voteReviewerCapacity).mockResolvedValue({ ok: true, data: { weight: 80 } } as never);
    await mount(view({ open_poll: poll(), can_vote: true }));
    const before = vi.mocked(governanceApi.getReviewerCapacity).mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: /No, keep the pool as is/ }));

    await waitFor(() => expect(governanceApi.getReviewerCapacity).toHaveBeenCalledTimes(before + 1));
  });

  test('refuses to claim a counted ballot when the server rejected it', async () => {
    vi.mocked(governanceApi.voteReviewerCapacity).mockResolvedValue({
      ok: false,
      error: 'This stake has already balloted. Votes cannot be changed once cast.',
    } as never);
    await mount(view({ open_poll: poll(), can_vote: true }));

    fireEvent.click(screen.getByRole('button', { name: /Yes, add reviewers/ }));

    expect(await screen.findByText(/already balloted\. Votes cannot be changed once cast/)).toBeTruthy();
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });

  test('replaces the buttons with the ballot already on record', async () => {
    await mount(view({ open_poll: poll({ my_ballot: 'no' }), can_vote: true }));

    expect(screen.getByText(/Your ballot is counted: No/)).toBeTruthy();
    expect(screen.getByText(/Ballots cannot be changed once cast/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Yes, add reviewers/ })).toBeNull();
  });

  test('drops the buttons once the window has run, while the tally is still being counted', async () => {
    await mount(view({ open_poll: poll({ closesAt: isoFromNow(-60_000) }), can_vote: true }));

    expect(screen.getByText(/window closed/)).toBeTruthy();
    expect(screen.getByText(/The tally runs against the ballots on record/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Yes, add reviewers/ })).toBeNull();
  });

  test('tells a signed-out reader to sign in rather than implying they are ineligible', async () => {
    store.state.user.authed = false;
    await mount(view({ open_poll: poll() }));

    expect(screen.getByText(/Sign in to ballot/)).toBeTruthy();
    expect(screen.queryByText(/holds no active review bond/)).toBeNull();
  });

  test('points a bonded-less account at what bonding pays instead of a dead button', async () => {
    await mount(view({ open_poll: poll() }));

    expect(screen.getByText(/Your account holds no active review bond/)).toBeTruthy();
    expect(document.querySelector('a[href="#/mines/reviewer/stake"]')).toBeTruthy();
  });
});

describe('no ballot on the table', () => {
  test('shows the live arithmetic and says the platform opens the ballot itself', async () => {
    await mount(view({ blocker: null }));

    expect(screen.getByText(/The queue is past the trigger/)).toBeTruthy();
    expect(screen.getByText(/The platform opens this ballot on its own, on its next check/)).toBeTruthy();
    expect(screen.queryByText(/Ballot open/)).toBeNull();
  });

  const blockers: Array<[string, RegExp]> = [
    ['approval_list_unreadable', /could not read its own reviewer approval list/],
    ['no_staked_reviewers', /No account holds an active review bond/],
    ['no_eligible_reviewers', /none of them is approved to take submissions/],
    ['at_ceiling', /ceiling of 12 reviewers per submission/],
  ];
  for (const [blocker, text] of blockers) {
    test(`${blocker} states its own reason`, async () => {
      await mount(view({ blocker, snapshot: snapshot({ eligible_reviewers: blocker === 'no_eligible_reviewers' ? 0 : 7 }) }));
      expect(screen.getByText(text)).toBeTruthy();
    });
  }

  test('"not overloaded" quotes the trigger the rule actually compares against', async () => {
    await mount(view({
      blocker: 'not_overloaded',
      snapshot: snapshot({ overloaded: false, votes_per_reviewer: 2, minutes_to_clear: 5 }),
    }));

    expect(screen.getByText(/2 review votes owed per reviewer/)).toBeTruthy();
    expect(screen.getByText(/against a 3-minute band and a 5-vote trigger/)).toBeTruthy();
  });

  test('names the cooldown that blocks the next ballot', async () => {
    await mount(view({ blocker: 'not_overloaded', next_poll_at: isoFromNow(18 * HOUR) }));
    expect(screen.getByText(/No ballot before/)).toBeTruthy();
    expect(screen.getByText(/a busy queue is not polled repeatedly/)).toBeTruthy();
  });

  test('counts unassigned submissions in the projection it shows', async () => {
    await mount(view({ blocker: 'not_overloaded', snapshot: snapshot({ unassigned_submissions: 5, reviewers_per_task: 6 }) }));
    expect(screen.getByText(/5 submissions still to be assigned/)).toBeTruthy();
    expect(screen.getByText(/counted in the projection above at 6 reviewers each/)).toBeTruthy();
  });

  test('shows a raised pool from passed ballots', async () => {
    await mount(view({ blocker: 'not_overloaded', bonus_reviewers: 2 }));
    expect(screen.getByText('+2 from passed ballots')).toBeTruthy();
  });
});

describe('ballots already decided', () => {
  test('reports each result by bond, ballots and what it changed', async () => {
    await mount(view({
      blocker: 'not_overloaded',
      recent: [{
        _id: 'poll-0',
        status: 'approved',
        question: 'Should the platform raise reviewers per submission from 4 to 6?',
        openedAt: isoFromNow(-50 * HOUR),
        decidedAt: isoFromNow(-26 * HOUR),
        quorum: 3,
        yesWeight: 250,
        noWeight: 60,
        yesCount: 4,
        noCount: 1,
        proposal: { extraReviewersPerTask: 2, reviewersPerTaskBefore: 4, reviewersPerTaskAfter: 6, ceiling: 12, autoApproveStakedApplicants: true },
        outcome: { approved: true, reason: 'majority_yes', bonusReviewers: 2, reviewersPerTask: 6, applicantsApproved: 3, approvedAccounts: [] },
        trigger: { votesPerReviewer: 9, minutesToClear: 22 },
      }],
    }));

    expect(screen.getByText(/250 vs 60 MLPTS of review bond/)).toBeTruthy();
    expect(screen.getByText(/5 ballots of 3 needed/)).toBeTruthy();
    expect(screen.getByText(/3 reviewers approved/)).toBeTruthy();
    expect(screen.getByText(/now 6 per submission/)).toBeTruthy();
  });

  test('says when a passed ballot could not be granted', async () => {
    await mount(view({
      blocker: 'not_overloaded',
      recent: [{
        _id: 'poll-0',
        status: 'approved',
        question: 'Should the platform raise reviewers per submission?',
        openedAt: isoFromNow(-50 * HOUR),
        decidedAt: isoFromNow(-26 * HOUR),
        quorum: 3,
        yesWeight: 250,
        noWeight: 60,
        yesCount: 4,
        noCount: 1,
        proposal: { extraReviewersPerTask: 2, reviewersPerTaskBefore: 4, reviewersPerTaskAfter: 6, ceiling: 12, autoApproveStakedApplicants: true },
        outcome: { approved: true, reason: 'majority_yes_apply_failed', bonusReviewers: null, reviewersPerTask: null, applicantsApproved: 0, approvedAccounts: [] },
        trigger: {},
      }],
    }));

    expect(screen.getByText('passed, grant incomplete')).toBeTruthy();
    expect(screen.getByText(/granting it failed part way/)).toBeTruthy();
  });
});

describe('the read itself', () => {
  test('says the capacity panel failed without touching anything else, and retries', async () => {
    vi.mocked(governanceApi.getReviewerCapacity).mockResolvedValue({ ok: false, error: 'boom' } as never);
    render(<ReviewerCapacity />);

    expect(await screen.findByText('boom')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(governanceApi.getReviewerCapacity).toHaveBeenCalledTimes(2));
  });

  test('fetches once on mount', async () => {
    await mount(view({ blocker: 'not_overloaded' }));
    expect(governanceApi.getReviewerCapacity).toHaveBeenCalledTimes(1);
  });
});
