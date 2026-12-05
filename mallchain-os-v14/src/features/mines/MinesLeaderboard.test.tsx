/**
 * Mines leaderboard — participants board.
 *
 * The board ranks Campaign Participants by Mallpoints a panel actually approved
 * (backend/src/routes/mines.js: GET /leaderboard), and every row carries a
 * second, smaller figure: what that Mallpoints is worth. That conversion is the
 * security-critical part — Mallpoints has no price of its own, so the number
 * must come from the server's own rate (hooks/useMallpointsPrice.ts →
 * GET /api/mallpoints/price) and must disappear, not fall back to a guess, when
 * that rate is missing.
 *
 * The rest of this file pins the two things the board used to get wrong:
 *  - the board is a SLICE (`{entries, meta}`), so a participant's own standing
 *    comes from GET /leaderboard/me and their own settled rewards
 *    (GET /earnings/summary) — never from searching the 50 displayed rows, which
 *    told everyone 51st and below nothing at all;
 *  - the rank printed beside a name is the server's `position`, not this array's
 *    index, because the server drops banned and closed accounts before it cuts.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react';
import MinesLeaderboard from './MinesLeaderboard';
import { store } from '../../store/store';
import { minesApi } from '../../services/minesApi';

vi.mock('../../services/minesApi', () => ({
  minesApi: {
    campaignLeaderboard: vi.fn(),
    getProfile: vi.fn(),
    getEarningsSummary: vi.fn(),
    myParticipantRank: vi.fn(),
    // The reviewer tab is a sibling board on the same screen; the host imports
    // it eagerly, so its call has to exist in this mock even in tests that
    // never leave the participants tab.
    getReviewerLeaderboard: vi.fn(),
  },
}));

/** Mutable so one test can hand the component a rate and the next can take it away. */
const peg = { pointPriceKes: 2, pegSource: 'environment' as 'environment' | 'default' | null, loading: false, error: false };
vi.mock('../../hooks/useMallpointsPrice', () => ({
  useMallpointsPrice: () => ({ ...peg, defaultPointPriceKes: 2, conversion: null, conversionRate: null, asOf: null }),
}));
// KES in, KES out — the FX cross itself is tested in services/currency.
vi.mock('../../services/currency', () => ({
  useCurrencyConverter: () => (amount: number | null) => (amount === null ? null : amount),
}));

const ENTRY = (over: Record<string, unknown> = {}) => ({
  id: 'a2f73349b9c4464552faec93',
  name: 'miner-one',
  earned: 1200,
  tasks: 40,
  rankPoints: 0,
  position: 1,
  avatarUrl: null,
  ...over,
});

const profile = { id: 'a2f73349b9c4464552faec93', mlpts_balance: 400 };
const summary = { approvedMlpts: 1200, approvedCount: 40 };
/** This account is #1 of the three on the board — the boring, common answer. */
const RANK_1 = { ranked: true, rank: 1, earned: 1200, tasks: 40, totalParticipants: 3, boardLimit: 50 };

async function mount(rows: unknown[], earnings: unknown = { ...summary }, rank: unknown = RANK_1, meta: Record<string, unknown> = {}) {
  vi.mocked(minesApi.campaignLeaderboard).mockResolvedValue({
    ok: true,
    data: { entries: rows, meta: { totalParticipants: rows.length, boardLimit: 50, ...meta } },
  } as never);
  vi.mocked(minesApi.getProfile).mockResolvedValue({ ok: true, data: profile } as never);
  vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({ ok: true, data: earnings } as never);
  vi.mocked(minesApi.myParticipantRank).mockResolvedValue(
    rank === null ? ({ ok: false, error: 'The leaderboard could not be read right now.' } as never) : ({ ok: true, data: rank } as never),
  );
  vi.mocked(minesApi.getReviewerLeaderboard).mockResolvedValue({
    ok: true,
    data: { entries: [], meta: { totalReviewers: 0, boardLimit: 50, approval_list_available: true, ranking: 'mining_reputation, then total_earnings', requires: 'an active reviewer bond' } },
  } as never);
  const view = render(<MinesLeaderboard />);
  await waitFor(() => expect(screen.getByText('miner-one')).toBeTruthy());
  return view;
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  peg.pointPriceKes = 2;
  peg.pegSource = 'environment';
  peg.error = false;
  store.reset();
  // The rows assert "KES" digits; the default detection would follow the
  // test runner's locale and format them as dollars instead.
  store.state.prefs.currency = 'KES';
});

describe('the Mallpoints figure', () => {
  test('every ranked row shows the Mallpoints a panel approved', async () => {
    await mount([ENTRY()]);
    // The same figure appears twice by design: the row and your own total card.
    expect(screen.getAllByText('1.2k').length).toBeGreaterThan(1);
    expect(screen.getByText(/40 tasks completed/)).toBeTruthy();
  });

  test('your total is Mallpoints made, stated from your own settled rewards', async () => {
    await mount([ENTRY()]);
    expect(screen.getByText('Mallpoints you have made')).toBeTruthy();
    expect(screen.getByText(/across 40 completed campaign tasks/)).toBeTruthy();
    expect(screen.getByText('task_submissions · settled rewards')).toBeTruthy();
  });
});

describe('the small money figure', () => {
  test('converts at the live Mallpoints rate rather than a baked-in number', async () => {
    await mount([ENTRY({ earned: 1200 })]);
    // 1200 MLPTS x 2 KES = KSh 2,400 — and the rate itself is named.
    expect(screen.getAllByText(/2,400/).length).toBeGreaterThan(0);
    expect(screen.getByText(/live Mallpoints rate of/)).toBeTruthy();
    expect(screen.getByText(/mallpoints\/price · pointPriceKes/)).toBeTruthy();
  });

  test('says so when the rate is the deployment default rather than a configured one', async () => {
    // Same digits, different fact: KSh 2 because someone set MALLPOINT_PRICE_KES
    // and KSh 2 because nobody did. The source line is where that difference
    // has to surface, because a reader cannot tell it from the number.
    peg.pegSource = 'default';
    await mount([ENTRY({ earned: 1200 })]);
    expect(screen.getByText(/mallpoints\/price · pointPriceKes \(deployment default\)/)).toBeTruthy();
    // The money figure itself is unchanged — provenance is a label, not a rate.
    expect(screen.getAllByText(/2,400/).length).toBeGreaterThan(0);
  });

  test('says the rate moved the figure, and is not mistaken for a payout', async () => {
    peg.pointPriceKes = 3;
    await mount([ENTRY({ earned: 1200 })]);
    expect(screen.getAllByText(/3,600/).length).toBeGreaterThan(0);
    expect(screen.getByText(/not an amount anyone can withdraw/)).toBeTruthy();
  });

  test('prints no money digits when the rate has not loaded', async () => {
    peg.pointPriceKes = null;
    await mount([ENTRY()]);
    expect(screen.getAllByText('rate unavailable').length).toBeGreaterThan(0);
    expect(screen.getByText('No rate, so no money figure is printed.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/2,400|≈ K/);
  });

  test('distinguishes an unreachable rate feed from one still loading', async () => {
    peg.pointPriceKes = null;
    peg.error = true;
    await mount([ENTRY()]);
    expect(screen.getAllByText('rate feed unreachable').length).toBeGreaterThan(0);
  });
});

describe('a total the ranked rows cannot tell you', () => {
  // Deliberately re-asserted, not inherited: these two cases used to be the
  // same guess ("search the displayed rows"), and the board now answers them
  // from two different sources.
  test('a participant below the displayed rows gets their real place, counted over everyone', async () => {
    // 120 rankable participants, 50 of them on screen, and this account is 57th
    // — a position no amount of reading the visible rows could produce.
    const rows = Array.from({ length: 50 }, (_, i) => ENTRY({ id: `p${i}`, name: i === 0 ? 'miner-one' : `miner-${i}`, position: i + 1 }));
    await mount(
      rows,
      { approvedMlpts: 300, approvedCount: 12 },
      { ranked: true, rank: 57, earned: 300, tasks: 12, totalParticipants: 120, boardLimit: 50 },
      { totalParticipants: 120 },
    );
    expect(screen.getByText('#57 of 120 ranked participants')).toBeTruthy();
    expect(screen.getByText('Your rank: #57 of 120')).toBeTruthy();
    // And it says why the number has no row above it.
    expect(screen.getByText(/You are below the rows shown above/)).toBeTruthy();
    // "Showing 50 of 120", not "the top 50": what this list proves is how many
    // rows it contains, and a participant hidden from the view makes the two
    // counts differ.
    expect(screen.getByText(/Showing 50 of 120 ranked participants/)).toBeTruthy();
  });

  test('when the rank read itself fails the page falls back to settled rewards and says the ranking was not read', async () => {
    // rank: null from a failed /leaderboard/me (mount's `null` sentinel), so the
    // honest sentence is the old one, with the reason attached. This is the case
    // the board used to render as "not in the ranked list yet", i.e. as a fact
    // about the participant that nobody had established.
    await mount([ENTRY({ id: 'other', name: 'miner-one', earned: 9000 })], { approvedMlpts: 300, approvedCount: 12 }, null);
    expect(screen.getByText(/9k/)).toBeTruthy();
    expect(screen.getByText('Mallpoints you have made')).toBeTruthy();
    expect(screen.getByText(/You have earned rewards but are not in the rows above/)).toBeTruthy();
    expect(screen.getByText(/the full ranking could not be read just now/)).toBeTruthy();
    expect(screen.getByText('Rank not read')).toBeTruthy();
    expect(screen.queryByText(/You are not in the ranked list yet/)).toBeNull();
  });

  test('an account with nothing approved says so instead of showing a zero total as a rank', async () => {
    // /leaderboard/me answered properly this time: ranked false.
    await mount(
      [ENTRY({ id: 'other', name: 'miner-one' })],
      { approvedMlpts: 0, approvedCount: 0 },
      { ranked: false, rank: null, earned: 0, tasks: 0, totalParticipants: 1, boardLimit: 50 },
    );
    expect(screen.getByText('Not ranked yet')).toBeTruthy();
    expect(screen.getByText(/You are not in the ranked list yet/)).toBeTruthy();
    expect(screen.getByText(/not part of it/)).toBeTruthy();
  });
});

describe('the rank printed beside a name', () => {
  test('shows the server position, not the array index', async () => {
    // One row, ranked 4th: the server dropped three participants whose accounts
    // were closed before it cut the board, and this page must not quietly
    // renumber the survivor to 1.
    await mount([ENTRY({ position: 4 })]);
    // Scoped to the rank cell: the tab chip also carries a "1" (the pool size),
    // and this test is only about the number printed beside a name.
    const rankCell = document.querySelector('.lb-row .lb-rank');
    expect(rankCell?.textContent).toBe('4');
    expect(screen.queryByText('🥇')).toBeNull();
  });

  test('renders the participant picture when the account has one, and initials when it does not', async () => {
    await mount([
      ENTRY({ id: 'p1', name: 'miner-one', avatarUrl: 'https://cdn.example/a.png' }),
      ENTRY({ id: 'p2', name: 'miner-two', position: 2, avatarUrl: null }),
    ]);
    const img = document.querySelector('img.avatar-img') as HTMLImageElement | null;
    expect(img?.getAttribute('src')).toBe('https://cdn.example/a.png');
    // Two rows, one picture: the second account never uploaded one, so it shows
    // the initial rather than a broken image icon.
    expect(document.querySelectorAll('img.avatar-img')).toHaveLength(1);
  });

  test('refuses to turn a stored avatarUrl into an executable src', async () => {
    // avatarUrl is a free-form String on the user document. A ranked row is
    // public, so a value like this is expected to arrive someday.
    await mount([ENTRY({ avatarUrl: 'javascript:alert(1)' })]);
    expect(document.querySelectorAll('img.avatar-img')).toHaveLength(0);
    expect(document.body.innerHTML).not.toContain('javascript:');
  });
});

describe('the leaderboard read failing', () => {
  test('names a failed read as a failure instead of showing the empty board', async () => {
    vi.mocked(minesApi.campaignLeaderboard).mockResolvedValue({ ok: false, error: 'The leaderboard could not be read right now.' } as never);
    vi.mocked(minesApi.getProfile).mockResolvedValue({ ok: true, data: profile } as never);
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({ ok: true, data: summary } as never);
    vi.mocked(minesApi.myParticipantRank).mockResolvedValue({ ok: false, error: 'nope' } as never);
    render(<MinesLeaderboard />);

    // This is the copy the board used to print for a database outage.
    await waitFor(() => expect(screen.getByText(/The leaderboard could not be read/)).toBeTruthy());
    expect(screen.queryByText('No participants yet')).toBeNull();
    // The board says it could not be read rather than returning an empty list.
    expect(screen.getByText(/⚠ The leaderboard could not be read\. The leaderboard could not be read right now\./)).toBeTruthy();
    expect(screen.getAllByText('[Retry]').length).toBeGreaterThan(0);
  });

  test('an honest empty board says nobody has earned rewards yet', async () => {
    // The other half of the same rule: an empty list IS shown as empty, with the
    // reason, as long as the read succeeded. Only a failed read gets the error
    // card, and only an empty one gets this.
    vi.mocked(minesApi.campaignLeaderboard).mockResolvedValue({
      ok: true,
      data: { entries: [], meta: { totalParticipants: 0, boardLimit: 50 } },
    } as never);
    vi.mocked(minesApi.getProfile).mockResolvedValue({ ok: true, data: profile } as never);
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({ ok: true, data: { approvedMlpts: 0, approvedCount: 0 } } as never);
    vi.mocked(minesApi.myParticipantRank).mockResolvedValue({
      ok: true,
      data: { ranked: false, rank: null, earned: 0, tasks: 0, totalParticipants: 0, boardLimit: 50 },
    } as never);
    render(<MinesLeaderboard />);

    await waitFor(() => expect(screen.getByText('No participants yet')).toBeTruthy());
    expect(screen.getByText(/Nobody has had a campaign proof approved/)).toBeTruthy();
    expect(screen.queryByText(/could not be read/)).toBeNull();
  });
});

describe('the two boards on one screen', () => {
  test('the reviewer board is a second tab and is not fetched until it is opened', async () => {
    await mount([ENTRY()]);
    expect(screen.getByRole('tab', { name: /Proof Reviewers/ })).toBeTruthy();
    // Lazy on purpose: a participant who never opens this tab should not pay for
    // a second board's reads, and one who does should see it load rather than
    // see the participants panel still on screen with nothing behind it.
    expect(minesApi.getReviewerLeaderboard).not.toHaveBeenCalled();
    expect(screen.queryByText(/No Proof Reviewers are bonded yet/)).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /Proof Reviewers/ }));
    await waitFor(() => expect(screen.getByText(/No Proof Reviewers are bonded yet/)).toBeTruthy());
    expect(minesApi.getReviewerLeaderboard).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('tab', { name: /Proof Reviewers/ })).toHaveAttribute('aria-selected', 'true');
    // The participants panel is gone rather than hidden behind the reviewer one.
    expect(screen.queryByText('miner-one')).toBeNull();
  });

  test('the participant count rides the tab so the denominator is visible before opening a board', async () => {
    await mount([ENTRY(), ENTRY({ id: 'p2', name: 'miner-two', position: 2 })], summary, RANK_1, { totalParticipants: 3 });
    expect(screen.getByRole('tab', { name: /Participants/ })).toHaveTextContent('3');
  });
});

describe('what a participant chose to hide', () => {
  // The two privacy switches on Profile & Settings, which the board ranks
  // against (backend/src/utils/profileVisibility.js). Both are the server's
  // decision; what this file pins is that the page then SAYS the consequence
  // instead of leaving a faceless handle or a skipped rank number to be read
  // as missing data.
  test('a hidden profile is the anonymous handle, marked as a choice, with no picture', async () => {
    await mount([
      ENTRY(),
      ENTRY({ id: 'p2', name: 'participant 439051', position: 2, identified: false, avatarUrl: null }),
    ]);

    expect(screen.getByText('participant 439051')).toBeTruthy();
    expect(screen.getByText(/profile hidden by choice/)).toBeTruthy();
    // The named row carries no such marker, so the note cannot be mistaken for
    // a general caption about the board.
    expect(screen.getAllByText(/profile hidden by choice/)).toHaveLength(1);
    // And nothing on the page reconstructs an image for it: the picture is
    // absent from the payload, so an <img> here would have to be invented.
    expect(document.querySelector('img')).toBeNull();
  });

  test('counts the participants hidden from the view instead of leaving a gap', async () => {
    // Ranks 1 and 3 on screen: the middle participant is ranked, just not
    // listed, and the row numbers must not have been quietly renumbered.
    await mount(
      [ENTRY({ id: 'p1', name: 'miner-one', position: 1 }), ENTRY({ id: 'p3', name: 'miner-three', position: 3 })],
      summary,
      RANK_1,
      { totalParticipants: 3, activityHidden: 1 },
    );

    expect(screen.getByText('miner-three')).toBeTruthy();
    expect(screen.getByText(/1 ranked participant hid their activity/)).toBeTruthy();
    expect(screen.getByText(/Showing 2 of 3 ranked participants/)).toBeTruthy();
  });

  test('says nothing about hidden participants when the server reported none', async () => {
    await mount([ENTRY()]);
    expect(screen.queryByText(/hid their activity/)).toBeNull();
    expect(screen.getByText(/Showing 1 of 1 ranked participant/)).toBeTruthy();
  });
});
