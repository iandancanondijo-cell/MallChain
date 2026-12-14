/**
 * Earnings screen tests.
 *
 * Three rules hold this panel together. The first is structural: every figure is
 * a card that explains itself — value, what it counts, and where it came from —
 * because a bare "12" on an earnings screen gets read as whatever the viewer
 * hoped for. The second is the owner's comparison: tasks that appeared on the
 * user's window against tasks they actually did, drawn as both bars and lines
 * from server records (campaign_impressions, task_submissions). A day with
 * nothing in it must still be drawn, and a figure the server never reported
 * must read as unknown rather than as zero — an unmeasured day and an idle day
 * are different claims, and the difference is what the chart is for. The third
 * is the ledger split: one column per day, subdivided by what actually paid it
 * (campaign work, review votes, referrals, learning, purchases, swaps), because
 * a flat bar has two opposite causes and only the source breakdown tells them
 * apart. That chart counts a different pool from the cards above it, so both
 * have to say which one they count.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import MinesEarnings from './MinesEarnings';
import { minesApi, type EarningsSummary, type EarningSourcesFeed } from '../../services/minesApi';

// The real module is kept for `sourceColor` / `sourceLabel`: those maps are the
// legend's contract with the server's EARNING_SOURCES, and a stub that returned
// one colour for every group would pass a "different colour per activity"
// assertion while the screen painted a single hue.
vi.mock('../../services/minesApi', async (importActual) => ({
  ...(await importActual<typeof import('../../services/minesApi')>()),
  minesApi: {
    getEarningsSummary: vi.fn(),
    getEarningSources: vi.fn(),
  },
}));

function summary(over: Partial<EarningsSummary> = {}): EarningsSummary {
  return {
    currency: 'MLPTS',
    approvedCount: 3,
    approvedMlpts: 45.88,
    rejectedCount: 1,
    pendingCount: 2,
    pendingMlptsAtStake: 12,
    pendingCampaignsUnresolved: 0,
    thisWeekMlpts: 15,
    avgRewardMlpts: 15.293,
    daily: [],
    balanceMlpts: 400,
    tasksCompleted: 3,
    source: 'task_submissions',
    ...over,
  };
}

/** Seven UTC days, mostly empty on purpose: the empty ones are under test. */
const activity = (todayShown: number, todayDone: number) => ([
  { date: '2026-11-04', shown: 0, opened: 0, done: 0, paid_count: 0, paid_mlpts: 0 },
  { date: '2026-11-05', shown: 0, opened: 0, done: 0, paid_count: 0, paid_mlpts: 0 },
  { date: '2026-11-06', shown: 0, opened: 1, done: 1, paid_count: 0, paid_mlpts: 0 },
  { date: '2026-11-07', shown: 0, opened: 0, done: 0, paid_count: 0, paid_mlpts: 0 },
  { date: '2026-11-08', shown: 0, opened: 0, done: 0, paid_count: 0, paid_mlpts: 0 },
  { date: '2026-11-09', shown: 0, opened: 0, done: 0, paid_count: 1, paid_mlpts: 15 },
  { date: '2026-11-10', shown: todayShown, opened: 0, done: todayDone, paid_count: 0, paid_mlpts: 0 },
]);

/**
 * The seven groups `/earnings/sources` names, in the server's order. A group
 * with no rows is returned with a zero total rather than dropped, so a legend
 * entry that is absent here means the screen lost a series, not that the
 * account did no reviewing.
 */
const SOURCE_KEYS = ['tasks', 'reviewer', 'referrals', 'learning', 'purchases', 'swaps', 'other'];
const SOURCE_NAMES: Record<string, string> = {
  tasks: 'Campaign tasks',
  reviewer: 'Reviewer work',
  referrals: 'Referrals',
  learning: 'Learning rewards',
  purchases: 'Mallpoints bought',
  swaps: 'Mallcoin swapped',
  other: 'Other credits',
};
const KES_PER_POINT = 2;

function ledger(days: Array<[string, Record<string, number>]>, over: Partial<EarningSourcesFeed> = {}): EarningSourcesFeed {
  // The day rows are the only source written by hand: totals, event counts and
  // the money columns are derived from them, so a fixture whose legend
  // contradicted its own bars cannot be authored here.
  const rows = days.map(([date, amounts]) => {
    const total = Object.values(amounts).reduce((a, b) => a + b, 0);
    return { date, amounts, total, kes: Math.round(total * KES_PER_POINT * 100) / 100 };
  });
  const sources = SOURCE_KEYS.map((key) => {
    const total = Math.round(rows.reduce((sum, r) => sum + (r.amounts[key] ?? 0), 0) * 1000) / 1000;
    return {
      key,
      label: SOURCE_NAMES[key],
      total,
      events: rows.filter((r) => (r.amounts[key] ?? 0) > 0).length,
      kes: Math.round(total * KES_PER_POINT * 100) / 100,
    };
  });
  const mlpts = Math.round(sources.reduce((sum, s) => sum + s.total, 0) * 1000) / 1000;
  return {
    currency: 'MLPTS',
    window_days: rows.length,
    since: rows[0]?.date ?? '',
    until: rows[rows.length - 1]?.date ?? '',
    sources,
    days: rows,
    totals: { mlpts, kes: Math.round(mlpts * KES_PER_POINT * 100) / 100 },
    wallet_linked: true,
    ledger_since: '2026-11-04',
    unnamed_stages: [],
    price_kes: KES_PER_POINT,
    price_source: 'environment',
    source: 'liquidity_pool_activity',
    ...over,
  };
}

/** A week the ledger has nothing in, so the card tests above stay about campaign money. */
const emptyLedger = ledger([]);

/** Two payers on one day, three on another, and days nobody earned anything. */
const WEEK: Array<[string, Record<string, number>]> = [
  ['2026-11-04', { tasks: 10 }],
  ['2026-11-05', {}],
  ['2026-11-06', { reviewer: 4, referrals: 6 }],
  ['2026-11-07', {}],
  ['2026-11-08', {}],
  ['2026-11-09', { tasks: 15, purchases: 25 }],
  ['2026-11-10', { tasks: 10 }],
];

beforeEach(() => {
  vi.mocked(minesApi.getEarningSources).mockResolvedValue({ ok: true, data: emptyLedger });
});

describe('MinesEarnings cards', () => {
  beforeEach(() => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({
      ok: true,
      data: summary({ activity: activity(4, 1), impressions_since: '2026-11-04' }),
    });
  });

  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
  });

  // The structural rule: no card is allowed to be only a number.
  test('every figure carries its own definition and its own provenance', async () => {
    render(<MinesEarnings />);
    await screen.findByText('Earned from campaigns');

    const cards = Array.from(document.querySelectorAll('.earn-card'));
    expect(cards.length).toBeGreaterThanOrEqual(10);
    for (const card of cards) {
      expect(card.querySelector('.lbl')).not.toBeNull();
      expect(card.querySelector('.num')).not.toBeNull();
      expect(card.querySelector('.def')?.textContent?.trim().length).toBeGreaterThan(10);
      expect(card.querySelector('.src')?.textContent?.trim().length).toBeGreaterThan(3);
    }
  });

  test('the settled money is separated from the money still with reviewers', async () => {
    render(<MinesEarnings />);
    expect(await screen.findByText('45.88')).toBeInTheDocument();
    expect(screen.getByText(/worth up to 12 MLPTS if the panel approves them/)).toBeInTheDocument();
    expect(screen.getByText(/The attempt is closed and no Mallpoints moved/)).toBeInTheDocument();
  });

  test('the balance card refuses to be read as campaign earnings', async () => {
    render(<MinesEarnings />);
    expect(await screen.findByText(/not only tasks/)).toBeInTheDocument();
  });

  test('the week\'s offer and the week\'s work are stated as separate figures', async () => {
    render(<MinesEarnings />);
    await screen.findByText('On your window this week');
    expect(screen.getByText(/Distinct campaigns Discover actually showed you/)).toBeInTheDocument();
    expect(screen.getByText(/Only a submitted screenshot can be paid/)).toBeInTheDocument();
    expect(screen.getByText(/counted since/)).toBeInTheDocument();
    // 4 appeared today and 2 submissions went in across the window: the card
    // that divides them must show the ratio the server's rows support.
    expect(screen.getByText('Screen to action')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
  });
});

describe('MinesEarnings screen-vs-action charts', () => {
  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
  });

  test('one comparison is drawn as bars and as lines, from the same two series', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({
      ok: true,
      data: summary({ activity: activity(4, 1), impressions_since: '2026-11-04' }),
    });
    render(<MinesEarnings />);
    await screen.findByText('Tasks shown against tasks done');

    expect(screen.getAllByText('Appeared on your window')).toHaveLength(2);
    expect(screen.getAllByText('You did')).toHaveLength(2);

    // Seven days, two bars each — a day nothing happened is still a bar, so
    // "the screen was full and you did nothing" stays visible.
    expect(document.querySelectorAll('.chart-group')).toHaveLength(7);
    expect(document.querySelectorAll('.chart-group .chart-bar')).toHaveLength(14);
    // Two trend lines over the same axis, plus the reward-paid line below.
    expect(document.querySelectorAll('svg polyline')).toHaveLength(3);
  });

  test('the reward-paid counter is tied to the window the charts draw', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({
      ok: true,
      data: summary({ activity: activity(4, 1), impressions_since: '2026-11-04' }),
    });
    render(<MinesEarnings />);
    expect(await screen.findByText(/4 appeared on your window · 2 you did/)).toBeInTheDocument();
    expect(screen.getByText(/15 MLPTS paid across 1 approved task/)).toBeInTheDocument();
  });

  test('a server that never recorded impressions is told, not plotted as zeros', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({
      ok: true,
      data: summary({ activity: undefined, impressions_since: undefined }),
    });
    render(<MinesEarnings />);
    await screen.findByText('Earned from campaigns');

    expect(screen.getAllByText(/does not report what appeared on your Discover/)).toHaveLength(2);
    expect(document.querySelectorAll('.chart-group')).toHaveLength(0);

    const unknown = Array.from(document.querySelectorAll('.earn-card'))
      .filter((card) => card.querySelector('.num')?.textContent?.trim().startsWith('—'));
    expect(unknown).toHaveLength(3);
    expect(screen.getByText('not measured by this server')).toBeInTheDocument();
    // The settled money is still reported in full.
    expect(screen.getByText('45.88')).toBeInTheDocument();
  });

  test('nothing shown this week is not reported as 0% effort', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({
      ok: true,
      data: summary({ activity: activity(0, 0), impressions_since: null }),
    });
    render(<MinesEarnings />);
    await screen.findByText('Screen to action');

    const card = Array.from(document.querySelectorAll('.earn-card'))
      .find((c) => c.querySelector('.lbl')?.textContent === 'Screen to action');
    expect(card?.querySelector('.num')?.textContent).toContain('—');
    expect(screen.getByText(/nothing to divide by/)).toBeInTheDocument();
    expect(screen.queryByText('0%')).toBeNull();
    // Counting exists but has served this account nothing yet.
    expect(screen.getByText(/no shared history yet/)).toBeInTheDocument();
  });

  test('proofs that predate the offer counter are never divided into a 500% ratio', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({
      ok: true,
      data: summary({ activity: activity(1, 5), impressions_since: '2026-11-10' }),
    });
    render(<MinesEarnings />);
    await screen.findByText('Screen to action');

    expect(screen.queryByText('500%')).toBeNull();
    expect(screen.getByText(/the ratio cannot be computed yet/)).toBeInTheDocument();
    expect(screen.getByText(/more proofs than recorded offers/)).toBeInTheDocument();
    // The raw counts are still plotted — the counters disagree, the data does not.
    expect(screen.getByText('On your window this week')).toBeInTheDocument();
  });

  test('an unreadable summary retries rather than showing an empty earnings screen', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({ ok: false, error: 'earnings unavailable' });
    render(<MinesEarnings />);
    expect(await screen.findByText(/earnings unavailable/)).toBeInTheDocument();
    expect(screen.getByText('Earnings unavailable')).toBeInTheDocument();
    expect(document.querySelectorAll('.earn-card')).toHaveLength(0);
  });
});

describe('MinesEarnings daily bars split by what paid them', () => {
  afterEach(() => {
    cleanup();
    vi.resetAllMocks();
  });

  /** Renders with a given ledger and returns once both reads have landed. */
  async function mountLedger(feed: EarningSourcesFeed) {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({
      ok: true,
      data: summary({ activity: activity(4, 1), impressions_since: '2026-11-04' }),
    });
    vi.mocked(minesApi.getEarningSources).mockResolvedValue({ ok: true, data: feed });
    render(<MinesEarnings />);
    // The card's heading and day toggles are on screen from the first paint, so
    // waiting on the heading released these tests before the ledger read answered
    // and the assertions raced it — green alone, failing under parallel load. Once
    // the feed lands the card states either the split (the stacked chart) or why
    // there is nothing to split, so wait for one of those.
    await waitFor(() => {
      const stated = document.querySelectorAll('.chart-stack').length > 0
        || /ledger has rows|no Mallpoints credit recorded at all/.test(document.body.textContent || '');
      expect(stated).toBe(true);
    });
  }

  test('one column per day, each stacked with the sources that paid it', async () => {
    await mountLedger(ledger(WEEK));

    const stacks = Array.from(document.querySelectorAll('.chart-stack'));
    // Seven days in the window, seven columns — a day that paid nothing keeps
    // its place, or the week reads as a shorter one.
    expect(stacks).toHaveLength(7);
    // 35 tasks + 4 reviewer + 6 referrals + 15 tasks + 25 purchases + 10 tasks.
    const segments = Array.from(document.querySelectorAll('.chart-seg'));
    expect(segments).toHaveLength(6);

    // The busiest day is two activities stacked, not one number: reviewing and
    // buying have to be separable at a glance.
    const busiest = Array.from(stacks[5].children).filter((c) => c.classList.contains('chart-seg'));
    expect(busiest).toHaveLength(2);
    expect(busiest[0].getAttribute('style')).toContain('var(--gold)');
    expect(busiest[1].getAttribute('style')).toContain('var(--blue)');

    // A colour per activity, and the same activity in the same colour wherever
    // it appears in the week.
    const colours = segments.map((s) => s.getAttribute('style')?.match(/var\(--[a-z]+\)|#[0-9a-f]{6}/)?.[0]);
    expect(new Set(colours).size).toBe(4);

    // Zero days are columns with nothing in them rather than missing columns.
    expect(stacks[1].getAttribute('style')).toContain('height: 0%');
    expect(stacks[3].querySelectorAll('.chart-seg')).toHaveLength(0);
  });

  test('the bars are drawn against a real scale and a named day axis', async () => {
    await mountLedger(ledger(WEEK));

    // Scoped to this chart: the screen draws four of them and every one of them
    // has an axis, so a document-wide query would prove nothing about these bars.
    const section = screen.getByText('Every Mallpoint you received, by where it came from')
      .closest('.card') as HTMLElement;

    // The tallest day paid 40 MLPTS, so the top of the ruler is a figure and not
    // the height of the plot.
    const ticks = Array.from(section.querySelectorAll('.chart-y-in span')).map((s) => s.textContent);
    expect(ticks).toEqual(['40', '30', '20', '10', '0']);

    const axis = Array.from(section.querySelectorAll('.chart-x span')).map((s) => s.textContent);
    expect(axis).toHaveLength(7);
    // Day names, not the server's ISO keys, and in the window's own order.
    expect(axis.some((l) => /^\d{4}-\d{2}-\d{2}$/.test(l || ''))).toBe(false);
    expect(axis[6]).toMatch(/10/);
    expect(section.querySelectorAll('.chart-grid i')).toHaveLength(5);
  });

  test('every source the server names gets a legend entry and a row, including the ones that paid nothing', async () => {
    await mountLedger(ledger(WEEK));

    const rows = Array.from(document.querySelectorAll('.src-row'));
    expect(rows).toHaveLength(SOURCE_KEYS.length);
    const named = rows.map((r) => r.querySelector('.nm')?.textContent);
    expect(named).toEqual(SOURCE_KEYS.map((k) => SOURCE_NAMES[k]));

    // "You did no reviewing this week" is a fact about the week. A group with no
    // rows is printed as zero, not quietly removed from the chart.
    const swapped = rows.find((r) => r.querySelector('.nm')?.textContent === 'Mallcoin swapped');
    expect(swapped?.textContent).toContain('0');
    expect(screen.getAllByText('Mallcoin swapped').length).toBeGreaterThan(1); // legend + row
  });

  test('the split states which pool it counts and which rate priced it', async () => {
    await mountLedger(ledger(WEEK));

    // 35 of 70 from campaign work.
    const tasksRow = Array.from(document.querySelectorAll('.src-row'))
      .find((r) => r.querySelector('.nm')?.textContent === 'Campaign tasks');
    expect(tasksRow?.textContent).toContain('35');
    expect(tasksRow?.textContent).toContain('50%');
    expect(tasksRow?.textContent).toContain('3 credits');

    const footer = screen.getByText(/MLPTS across these 7 days/);
    expect(footer.textContent).toContain('at');
    // Deployment-default peg, so the KSh figure is not sold as a live quote.
    expect(footer.textContent).not.toContain('not a live quote');
  });

  test('a rate the deployment guessed is labelled as guessed', async () => {
    await mountLedger(ledger(WEEK, { price_source: 'default' }));
    expect(screen.getByText(/deployment default rate, not a live quote/)).toBeInTheDocument();
  });

  test('changing the plotted window re-reads the ledger and nothing else', async () => {
    await mountLedger(ledger(WEEK));
    expect(minesApi.getEarningsSummary).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '30 days' }));

    await waitFor(() => expect(minesApi.getEarningSources).toHaveBeenLastCalledWith(30));
    // The campaign cards above count a fixed week; redrawing 30 days of ledger
    // must not re-read them, or the figures a reader is looking at move.
    expect(minesApi.getEarningsSummary).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: '30 days' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '7 days' })).toHaveAttribute('aria-pressed', 'false');
  });

  test('an account with no linked wallet is told which two bars cannot fill', async () => {
    await mountLedger(ledger(WEEK, { wallet_linked: false }));

    expect(screen.getByText(/no wallet address linked to it/)).toBeInTheDocument();
    // It is a limitation of the attribution, not of the chart: the attributable
    // sources are still drawn.
    expect(document.querySelectorAll('.chart-stack')).toHaveLength(7);
  });

  test('the ledger\'s first day is stated so an empty stretch is not read as an idle week', async () => {
    await mountLedger(ledger(WEEK, { ledger_since: '2026-11-06' }));

    const footer = screen.getByText(/MLPTS across these 7 days/);
    expect(footer.textContent).toContain('before that nothing was recorded, which is not the same as earning nothing');
  });

  test('a credit type the screen has no name for is reported, not hidden inside Other', async () => {
    await mountLedger(ledger(WEEK, { unnamed_stages: ['reward:mines_new_reward'] }));

    expect(screen.getByText(/1 credit type was counted under/)).toBeInTheDocument();
    expect(screen.getByText(/reward:mines_new_reward/)).toBeInTheDocument();
    expect(screen.getByText(/The bars include the amount; only the label is missing/)).toBeInTheDocument();
  });

  test('an empty ledger inside a window that has history says which of the two it is', async () => {
    await mountLedger(ledger([['2026-11-04', {}], ['2026-11-05', {}], ['2026-11-06', {}]], { ledger_since: '2026-10-02' }));

    expect(screen.getByText(/the ledger has rows, none of them positive inside 3 days/)).toBeInTheDocument();
    expect(document.querySelectorAll('.chart-stack')).toHaveLength(0);
  });

  test('an account with no ledger row at all is told what would write the first one', async () => {
    await mountLedger(ledger([], { ledger_since: null }));

    expect(screen.getByText(/no Mallpoints credit recorded at all yet/)).toBeInTheDocument();
    expect(screen.getByText(/Completing a task, casting a review vote or claiming a referral/)).toBeInTheDocument();
  });

  test('a failed ledger read leaves the campaign money on screen', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({
      ok: true,
      data: summary({ activity: activity(4, 1), impressions_since: '2026-11-04' }),
    });
    vi.mocked(minesApi.getEarningSources).mockResolvedValue({ ok: false, error: 'ledger unreadable' });
    render(<MinesEarnings />);

    expect(await screen.findByText(/ledger unreadable/)).toBeInTheDocument();
    // Only this section's Retry, not a duplicate of the summary one.
    expect(screen.getAllByText('[Retry]')).toHaveLength(1);
    expect(document.querySelectorAll('.chart-stack')).toHaveLength(0);
    // The settled campaign figures come from a different route and survive.
    expect(screen.getByText('45.88')).toBeInTheDocument();
  });
});
