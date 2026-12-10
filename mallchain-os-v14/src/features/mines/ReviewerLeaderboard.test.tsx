/**
 * The Proof Reviewer board.
 *
 * This is the UI for GET /api/task-assignment/reviewer/leaderboard — a route
 * whose client call existed for a long time with nothing in the app ever making
 * it, so the people who decide whether a participant's campaign proof gets paid
 * had no page at all. The three rules this file exists to keep:
 *
 *  1. It publishes only what the route returns. The route ranks on
 *     `mining_reputation` then `total_earnings` and nothing else, so a combined
 *     "reviewer score" here would be a number this app invented.
 *  2. An empty pool is a fact about the deployment, not a fault — a reviewer
 *     holds a bond or is not on the board. The empty state says what the seat
 *     requires; only a failed read is allowed to look like an error.
 *  3. Unknown is not "not approved". When the approval list cannot be read every
 *     row's `application_approved` is null, and the page must say the column is
 *     unavailable rather than leave nine rows that read as nine rejections.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import ReviewerLeaderboard from './ReviewerLeaderboard';
import { minesApi, type ReviewerLeaderboardEntry } from '../../services/minesApi';

vi.mock('../../services/minesApi', () => ({
  minesApi: { getReviewerLeaderboard: vi.fn() },
}));

const REVIEWER = (over: Partial<ReviewerLeaderboardEntry> = {}): ReviewerLeaderboardEntry => ({
  id: 'r1',
  position: 1,
  display_name: 'amina',
  stake_status: 'active',
  staked_amount: 120,
  min_required_stake: 50,
  total_slashed: 0,
  missed_vote_streak: 0,
  mining_reputation: 60,
  total_earnings: 30,
  tasks_assigned: 5,
  tasks_voted: 4,
  tasks_approved: 3,
  tasks_rejected: 1,
  approval_rate: 75,
  response_rate: 80,
  avg_response_time_ms: 900000,
  last_vote_at: null,
  last_assigned_at: null,
  application_approved: true,
  ...over,
});

const META = {
  totalReviewers: 1,
  boardLimit: 50,
  approval_list_available: true,
  ranking: 'mining_reputation, then total_earnings',
  requires: 'an active reviewer bond',
};

async function mount(entries: ReviewerLeaderboardEntry[], meta: Partial<typeof META> = {}) {
  vi.mocked(minesApi.getReviewerLeaderboard).mockResolvedValue({
    ok: true,
    data: { entries, meta: { ...META, ...meta } },
  } as never);
  const view = render(<ReviewerLeaderboard />);
  if (entries.length) await waitFor(() => expect(screen.getByText(entries[0].display_name)).toBeTruthy());
  return view;
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('a bonded reviewer row', () => {
  test('shows the record that put them where they are, and nothing else', async () => {
    await mount([REVIEWER()]);
    // The two fields the route sorts on, plus the bond that made them a reviewer.
    expect(screen.getByText('60')).toBeTruthy();
    expect(screen.getByText(/mining reputation/)).toBeTruthy();
    expect(screen.getByText('30')).toBeTruthy();
    expect(screen.getByText(/earned from reviews/)).toBeTruthy();
    expect(screen.getByText('120')).toBeTruthy();
    expect(screen.getByText(/of 50 required/)).toBeTruthy();
    expect(screen.getByText(/4 of 5 assigned proofs voted/)).toBeTruthy();
    expect(screen.getByText(/80% answered/)).toBeTruthy();
    // The badge is the route's own stake status, not this page's inference.
    expect(screen.getByText('active')).toBeTruthy();
  });

  test('prints no reviewer score of its own', async () => {
    // reputation 60, earnings 30, bond 120: any single number derived from those
    // would be a ranking nobody computed. The validators board labels a column
    // "score" (backend really does weight three terms); this route does not, so
    // the word must not appear as a column label here.
    await mount([REVIEWER()]);
    expect(screen.queryByText('score')).toBeNull();
    expect(screen.queryByText('reputation score')).toBeNull();
    expect(screen.queryByText('reviewer rating')).toBeNull();
  });

  test('leaves an unrated reputation blank instead of scoring it zero', async () => {
    await mount([REVIEWER({ mining_reputation: null })]);
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.queryByText(/^0$/)).toBeNull();
  });

  test('uses the server position, not the array index, for the rank', async () => {
    // The route drops reviewers whose accounts are banned or closed before it
    // cuts to 50, so row one of the response can legitimately be rank four.
    await mount([REVIEWER({ position: 4, display_name: 'amina' })]);
    expect(document.querySelector('.lb-row .lb-rank')?.textContent).toBe('4');
    expect(screen.queryByText('🥇')).toBeNull();
  });

  test('names a suspended bond and the missed votes behind it', async () => {
    await mount([REVIEWER({ stake_status: 'suspended', missed_vote_streak: 3 })]);
    expect(screen.getByText('suspended')).toBeTruthy();
    expect(screen.getByText(/3 missed in a row/)).toBeTruthy();
  });

  test('says nothing has been assigned yet rather than reporting a 0% response rate', async () => {
    await mount([REVIEWER({ tasks_assigned: 0, tasks_voted: 0, response_rate: 0 })]);
    expect(screen.getByText(/nothing assigned yet/)).toBeTruthy();
    expect(screen.queryByText(/0% answered/)).toBeNull();
  });

  test('renders only the fields it was given, even if a caller hands it more', async () => {
    // The route is public and projects a safe subset (backend/src/routes/
    // taskAssignment.js). The page is the second line of that rule: a field that
    // arrives but is not rendered cannot leak, so nothing here reads `email` or
    // `validator_address` off the row even when a test puts them there.
    await mount([REVIEWER({ email: 'amina@example.com', validator_address: 'mall1abc' } as never)]);
    expect(document.body.textContent).not.toContain('example.com');
    expect(document.body.textContent).not.toContain('mall1abc');
  });
});

describe('what the board is', () => {
  test('states the ranking rule and the pool it was counted over', async () => {
    await mount(
      Array.from({ length: 50 }, (_, i) => REVIEWER({ id: `r${i}`, position: i + 1, display_name: i === 0 ? 'amina' : `reviewer-${i}` })),
      { totalReviewers: 51 },
    );
    expect(screen.getByText(/Ranked by mining_reputation, then total_earnings/)).toBeTruthy();
    // 50 rows out of 51 bonded reviewers: without the denominator the cut is
    // invisible and the missing reviewer looks like it was left out by accident.
    expect(screen.getByText(/the top 50 of 51/)).toBeTruthy();
  });

  test('says every bonded reviewer is listed when none were cut', async () => {
    await mount([REVIEWER(), REVIEWER({ id: 'r2', position: 2, display_name: 'kevin' })], { totalReviewers: 2 });
    expect(screen.getByText(/all 2 bonded reviewers are listed/)).toBeTruthy();
  });
});

describe('the application half of the reviewer rule', () => {
  test('shows an approved application and a pending one as different things', async () => {
    await mount([REVIEWER(), REVIEWER({ id: 'r2', position: 2, display_name: 'kevin', application_approved: false })]);
    expect(screen.getByText('application approved')).toBeTruthy();
    expect(screen.getByText('application pending')).toBeTruthy();
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });

  test('reports an unreadable approval list as unknown instead of as rejections', async () => {
    await mount(
      [REVIEWER({ application_approved: null }), REVIEWER({ id: 'r2', position: 2, display_name: 'kevin', application_approved: null })],
      { approval_list_available: false },
    );
    // No per-row verdict at all: null is not false.
    expect(screen.queryByText('application approved')).toBeNull();
    expect(screen.queryByText('application pending')).toBeNull();
    // ...and the reason, once, for the whole board.
    expect(screen.getByText(/The validator application list could not be read/)).toBeTruthy();
    expect(screen.getByText(/That is a read that failed, not a rejection/)).toBeTruthy();
  });
});

describe('failure is not emptiness', () => {
  test('a failed read says the board could not be read and offers a retry', async () => {
    vi.mocked(minesApi.getReviewerLeaderboard).mockResolvedValue({ ok: false, error: 'Reviewer board unavailable' } as never);
    render(<ReviewerLeaderboard />);

    await waitFor(() => expect(screen.getByText(/The reviewer board could not be read\. Reviewer board unavailable/)).toBeTruthy());
    // The empty pool copy is a claim about who holds a bond, and a 500 cannot
    // establish it.
    expect(screen.queryByText(/No Proof Reviewers are bonded yet/)).toBeNull();
    expect(screen.getByText('[Retry]')).toBeTruthy();
  });

  test('an empty pool says what being a reviewer requires, with no error and no retry', async () => {
    vi.mocked(minesApi.getReviewerLeaderboard).mockResolvedValue({
      ok: true,
      data: { entries: [], meta: { ...META, totalReviewers: 0 } },
    } as never);
    render(<ReviewerLeaderboard />);
    await waitFor(() => expect(screen.getByText('No Proof Reviewers are bonded yet')).toBeTruthy());
    expect(screen.getByText(/a staked reviewer status/)).toBeTruthy();
    expect(screen.getByText(/approved validator application/)).toBeTruthy();
    expect(screen.queryByText(/could not be read/)).toBeNull();
    expect(screen.queryByText('[Retry]')).toBeNull();
    // And it points at the thing that would change the answer.
    expect(document.querySelector('a[href="#/mines/reviewer-stake"]')).toBeTruthy();
  });

  test('shows a loading state before the first answer arrives', async () => {
    // Held open deliberately: the page must not paint the empty pool for the
    // duration of a request that is going to return five reviewers.
    let release: (value: unknown) => void = () => {};
    vi.mocked(minesApi.getReviewerLeaderboard).mockReturnValue(new Promise((resolve) => { release = resolve; }) as never);
    render(<ReviewerLeaderboard />);
    await waitFor(() => expect(screen.getByText('Loading the reviewer board…')).toBeTruthy());
    expect(screen.queryByText('No Proof Reviewers are bonded yet')).toBeNull();

    release({ ok: true, data: { entries: [REVIEWER()], meta: META } });
    await waitFor(() => expect(screen.getByText('amina')).toBeTruthy());
  });
});
