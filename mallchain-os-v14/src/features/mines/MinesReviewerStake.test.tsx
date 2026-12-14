/**
 * Stake-to-Review — the stake half of a two-half rule.
 *
 * backend/src/services/validatorEligibility.js grants review work only to an
 * account with BOTH an approved validator application and an active MLPTS
 * bond, and GET /api/task-assignment/reviewer/profile now reports each half
 * (validator_allowed) plus the pair (review_eligible). This page used to
 * promise that staking alone made the reader assignable. These pin the
 * corrected wording, including the difference between "not approved" and
 * "the server could not read the approval list".
 *
 * The third thing it used to omit is that a seat is held for a term: 19 days,
 * then the whole bond comes back by itself and the account waits 12 hours
 * before re-bonding. The seat countdown and the cooldown are read from the
 * server's timestamps here, so the page cannot advertise a rule the rotation
 * job is not enforcing.
 *
 * The fourth is that the bond decides the pay. A task pool is split by stake
 * (backend/src/services/minesReviewService.js), and the rate behind it moves
 * with MINES_REVIEWER_VOTE_REWARD_KES and the price oracle, so the numbers on
 * this page come from the profile's payout block rather than constants here.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import MinesReviewerStake from './MinesReviewerStake';
import { minesApi, type ReviewerProfile } from '../../services/minesApi';

vi.mock('../../services/minesApi', () => ({
  minesApi: { getReviewerProfile: vi.fn(), stake: vi.fn(), unstake: vi.fn() },
}));

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const isoDaysFromNow = (n: number) => new Date(Date.now() + n * DAY).toISOString();
const isoDaysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString();

const PROFILE = (over: Partial<ReviewerProfile> = {}): ReviewerProfile => ({
  validator_id: 'reviewer-1',
  stakedAmount: 80,
  minRequiredStake: 50,
  stakeStatus: 'active',
  mining_reputation: 55,
  tasks_assigned: 3,
  tasks_voted: 2,
  tasks_approved: 1,
  tasks_rejected: 1,
  total_earnings: 20,
  validator_allowed: true,
  review_eligible: true,
  term_days: 19,
  restake_cooldown_hours: 12,
  term_started_at: isoDaysAgo(14),
  term_ends_at: isoDaysFromNow(5),
  days_left_in_term: 5,
  eligible_again_at: null,
  restake_cooldown: false,
  payout: {
    per_reviewer_mlpts: 0.245,
    per_reviewer_kes: 0.49,
    reviewers_per_task: 6,
    bond_mlpts: 80,
    min_bond_mlpts: 50,
  },
  ...over,
});

async function mount(profile: ReviewerProfile) {
  vi.mocked(minesApi.getReviewerProfile).mockResolvedValue({ ok: true, data: profile } as never);
  render(<MinesReviewerStake />);
  // Wait for a figure the page can only state from the server's profile. The card
  // labels ("Validator approval", "Seat expires") are on screen from the first
  // paint, so waiting on one of them released these tests while every value was
  // still '—' and the assertions below raced the fetch — green alone, flaky under
  // load. The term sentence appears once term_days is known, i.e. once loaded.
  await waitFor(() => expect(screen.getByText(/held for a 19-day term/)).toBeTruthy());
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the two halves stated separately', () => {
  test('an active bond with an approved application is the only all-clear state', async () => {
    await mount(PROFILE());
    expect(screen.getByText('approved')).toBeTruthy();
    expect(screen.queryByText(/Assignments need both/)).toBeNull();
    expect(screen.getByText(/one half of what assignment requires/)).toBeTruthy();
  });

  test('a bond without an approval says the approval is what is missing', async () => {
    await mount(PROFILE({ validator_allowed: false, review_eligible: false }));
    expect(screen.getByText('not approved')).toBeTruthy();
    expect(screen.getByText(/The stake half is met, but no admin has approved a validator application/)).toBeTruthy();
  });

  test('an approval without a bond says the bond is what is missing', async () => {
    await mount(PROFILE({ stakedAmount: 0, stakeStatus: 'unstaked', review_eligible: false }));
    expect(screen.getByText(/Your application is approved, but this bond is unstaked/)).toBeTruthy();
  });

  test('neither half in place names both halves', async () => {
    await mount(PROFILE({ stakedAmount: 0, stakeStatus: 'unstaked', validator_allowed: false, review_eligible: false }));
    expect(screen.getByText(/Neither half is in place/)).toBeTruthy();
  });

  test('an unread approval list is reported as unknown, not as a rejection', async () => {
    await mount(PROFILE({ validator_allowed: null, review_eligible: null }));
    expect(screen.getByText('not reported')).toBeTruthy();
    expect(screen.getByText(/The approval list could not be read just now/)).toBeTruthy();
    expect(screen.queryByText(/no admin has approved a validator application/)).toBeNull();
  });
});

describe('the stake form', () => {
  test('the minimum is described as one half of the rule, not as the whole rule', async () => {
    await mount(PROFILE({ stakedAmount: 10 }));
    expect(screen.getByText(/is the stake half of the rule; an approved validator application is the other/)).toBeTruthy();
    expect(screen.getByText('Top up to the minimum')).toBeTruthy();
  });

  test('a suspended bond keeps its own warning and names both missing halves', async () => {
    await mount(PROFILE({ stakeStatus: 'suspended', stakedAmount: 20, validator_allowed: false, review_eligible: false }));
    expect(screen.getByText(/suspended after missed votes/)).toBeTruthy();
    expect(screen.getByText(/Neither half is in place/)).toBeTruthy();
    expect(screen.queryByText(/The stake half is met/)).toBeNull();
  });
});

describe('the 19-day seat', () => {
  test('an active seat is shown with its own expiry date, not as a permanent state', async () => {
    await mount(PROFILE());
    expect(screen.getByText('Seat expires')).toBeTruthy();
    expect(screen.getByText('in 5 days')).toBeTruthy();
    expect(screen.getByText(/held for a 19-day term/)).toBeTruthy();
    // The minimum is no longer described only as money that vanishes into the system.
    expect(screen.getByText(/comes back to you in full when the 19-day term ends/)).toBeTruthy();
    expect(screen.queryByText(/given up on/)).toBeNull();
  });

  test('a seat close to its expiry says the stake returns by itself', async () => {
    await mount(PROFILE({ days_left_in_term: 2, term_ends_at: isoDaysFromNow(2), stakedAmount: 320 }));
    expect(screen.getByText(/given up on/)).toBeTruthy();
    expect(screen.getByText(/Your full 320 MLPTS/)).toBeTruthy();
    expect(screen.getByText(/can bond for a new term 12 hours after that/)).toBeTruthy();
  });

  // A seat funded before the rotation existed has no expiry until the sweep stamps
  // one. Showing "in NaN days" or the date of a term that does not exist would be
  // the page inventing a deadline.
  test('a seat with no term stamped yet says so instead of guessing a date', async () => {
    await mount(PROFILE({ days_left_in_term: null, term_started_at: null, term_ends_at: null }));
    expect(screen.getByText('term not yet set')).toBeTruthy();
    expect(screen.queryByText(/given up on/)).toBeNull();
  });

  test('an account with no seat is told it has no seat, not a zero-day term', async () => {
    await mount(PROFILE({ stakeStatus: 'unstaked', stakedAmount: 0, days_left_in_term: null, term_ends_at: null }));
    expect(screen.getByText('no active seat')).toBeTruthy();
  });
});

describe('the 12-hour wait before re-bonding', () => {
  test('the wait is counted down and the stake button says when it opens', async () => {
    await mount(PROFILE({
      stakeStatus: 'unstaked',
      stakedAmount: 0,
      review_eligible: false,
      days_left_in_term: null,
      term_started_at: null,
      term_ends_at: null,
      eligible_again_at: new Date(Date.now() + 5 * HOUR).toISOString(),
      restake_cooldown: true,
    }));
    expect(screen.getByText(/this term belongs to someone else/)).toBeTruthy();
    expect(screen.getByText(/stake again in 5h/)).toBeTruthy();
    // Money already earned and rounds still settling survive the drop — the page
    // has to say that, or a returning reviewer reads the wait as a forfeit.
    expect(screen.getByText(/returned to your balance in full/)).toBeTruthy();
    expect(screen.getByText(/still pays you when it settles/)).toBeTruthy();
    const button = screen.getByRole('button', { name: /stake again in/i });
    expect(button.disabled).toBe(true);
  });

  test('a wait that has run out is not shown, and staking is offered again', async () => {
    await mount(PROFILE({ eligible_again_at: isoDaysAgo(1), restake_cooldown: false }));
    expect(screen.queryByText(/belongs to someone else/)).toBeNull();
    expect(screen.getByRole('button', { name: /^\s*Stake\s*$/ }).disabled).toBe(false);
  });
});

describe('how a seat is paid', () => {
  // Pay is the reason a reviewer picks a bigger bond, so the rule and its rate
  // come from the profile's payout block. The rate tracks
  // MINES_REVIEWER_VOTE_REWARD_KES and the MLPTS/KSh oracle on the server; a
  // number written into this component would go stale behind the API's back.
  test('states the pool per matching vote from the server, not from a constant', async () => {
    await mount(PROFILE());
    expect(screen.getByText('Pay per task vote')).toBeTruthy();
    expect(screen.getByText('0.245 MLPTS')).toBeTruthy();
    expect(screen.getByText(/about KSh 0\.49/)).toBeTruthy();
    expect(screen.getByText(/into it\. That pool is divided by bond, not shared out equally/)).toBeTruthy();
  });

  test('names how many reviewers a submission goes to', async () => {
    await mount(PROFILE());
    expect(screen.getByText(/Up to 6 reviewers are assigned to each submission/)).toBeTruthy();
  });

  // The example the rule was written for: 100 MLPTS against 50 takes twice the
  // share of the same task pool.
  test('a 100 bond against a 50 minimum-bond seat reads as twice its share', async () => {
    await mount(PROFILE({ payout: { ...PROFILE().payout!, bond_mlpts: 100 } }));
    expect(screen.getByText(/you take about 0\.327 MLPTS/)).toBeTruthy();
    expect(screen.getByText(/they take 0\.163/)).toBeTruthy();
    expect(screen.getByText(/2× their share/)).toBeTruthy();
  });

  test('re-runs the split for the amount being typed', async () => {
    await mount(PROFILE({ stakedAmount: 0, stakeStatus: 'unstaked' }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '200' } });
    // 2 x 0.245 pool, 200 against a 50 minimum: 0.392 vs 0.098.
    expect(screen.getByText(/you take about 0\.392 MLPTS/)).toBeTruthy();
    expect(screen.getByText(/4× their share/)).toBeTruthy();
  });

  // A bond smaller than the minimum is still worth explaining — it is what the
  // form allows someone to type before the server refuses it.
  test('a bond below the minimum says it takes less, not that it doubles', async () => {
    await mount(PROFILE({ stakedAmount: 0, stakeStatus: 'unstaked' }));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '25' } });
    expect(screen.getByText(/about 0\.5 of their share/)).toBeTruthy();
    expect(screen.queryByText(/× their share/)).toBeNull();
  });

  test('asks for an amount instead of projecting from a zero bond', async () => {
    await mount(PROFILE({
      stakedAmount: 0,
      stakeStatus: 'unstaked',
      // No seat, so no weight — which is what the server reports for bond_mlpts.
      payout: { ...PROFILE().payout!, bond_mlpts: 0 },
    }));
    expect(screen.getByText(/Enter the amount you are thinking of bonding/)).toBeTruthy();
    expect(screen.queryByText(/you take about/)).toBeNull();
  });

  // An older response without payout reports no rate rather than inventing one.
  test('says nothing about pay when the server reports nothing', async () => {
    await mount(PROFILE({ payout: null }));
    expect(screen.queryByText('What a seat pays')).toBeNull();
    expect(screen.getByText('Pay per task vote')).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });
});
