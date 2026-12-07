/**
 * Analytics flow tests.
 *
 * The screen turns GET /api/mines/earnings/summary's `activity` rows into a
 * four-stage funnel — offered, opened, proof sent, approved — because only the
 * last stage pays and the gap between stages is the thing a participant can
 * actually act on. That makes the denominators the subject under test rather
 * than decoration: a stage that is larger than the one before it means the
 * offer counter started later than the history it is being compared against, so
 * the screen must refuse to call that a drop-off rate (backend/src/routes/
 * mines.js: recordImpressions alongside GET /campaigns/available, and
 * /earnings/summary). These also pin the two ways "not measured" differs from
 * "zero", and that an approval rate is never printed without a decided
 * submission to divide by.
 *
 * The last two groups cover the platform-level sections, which run on their own
 * reads and their own failures. GET /analytics/leaders returns one row per
 * snapshot hour and an hour is not a data point: the screen plots only hours
 * whose board read succeeded, excludes the rest with the server's stated reason,
 * and reports coverage as recorded-over-covered rather than as a completeness
 * percentage — a capped `missing_hours` list is a truncation, not a count.
 * GET /monthly sets each month's issuance against the on-chain ceiling, and its
 * subject is honesty about two figures the build cannot truly know: the ceiling
 * is a compiled constant until the chain counter is readable, and a redemption
 * total divided out of KES at today's rate is an estimate. Both must say so in
 * the card rather than in a comment.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import MinesAnalytics from './MinesAnalytics';
import { minesApi, type EarningsSummary, type LeaderAnalyticsFeed, type LeaderSnapshotPoint, type MinesMonthlyFeed, type MinesMonthlyRow } from '../../services/minesApi';

// The source colour/label maps stay real on purpose: the monthly stack is only
// meaningful if the legend under it uses the same words the earnings screen
// uses, and a mock that returned them would let a rename pass silently.
vi.mock('../../services/minesApi', async (importActual) => ({
  ...(await importActual<typeof import('../../services/minesApi')>()),
  minesApi: {
    getEarningsSummary: vi.fn(),
    mySubmissions: vi.fn(),
    leaderAnalytics: vi.fn(),
    monthlyPoints: vi.fn(),
  },
}));

const utcDay = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);

/** Snapshot hour keys as the server writes them: "YYYY-MM-DDTHH", UTC. */
const utcHour = (back: number) => new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - back * 3_600_000).toISOString().slice(0, 13);

const row = (back: number, over: Record<string, number> = {}) => ({
  date: utcDay(back), shown: 0, opened: 0, done: 0, paid_count: 0, paid_mlpts: 0, ...over,
});

/** `daily` rows are a different shape from `activity` rows: {date, mlpts, count}. */
const paid = (back: number, mlpts: number) => ({ date: utcDay(back), mlpts, count: mlpts ? 1 : 0 });

/** One hour's snapshot row, exactly as GET /analytics/leaders shapes it. */
function snapshot(hour: string, over: Partial<LeaderSnapshotPoint> = {}): LeaderSnapshotPoint {
  return {
    hour,
    captured_at: `${hour}:00:00Z`,
    participants: 12,
    listed: 10,
    hidden: 2,
    board_available: true,
    board_reason: null,
    all_time_leader: { name: 'miner-one', earned: 1200, tasks: 40 },
    hourly_leader: { name: 'miner-two', earned: 30 },
    hour_total_mlpts: 90,
    hour_earners: 3,
    hour_hidden: 1,
    hour_unaccounted_mlpts: 0,
    hour_scope: 'the hour before the snapshot',
    my_position: 4,
    ...over,
  };
}

function leadersFeed(series: LeaderSnapshotPoint[], over: Record<string, unknown> = {}): LeaderAnalyticsFeed {
  const coverage = {
    recorded_hours: series.length,
    span_hours: series.length,
    missing_hours: [] as string[],
    earliest: series[0]?.hour ?? null,
    latest: series[series.length - 1]?.hour ?? null,
    first_capture: series[0]?.hour ?? null,
    ...over,
  };
  return { series, my_account: 'a2f73349b9c4464552faec93', coverage, source: 'participation_snapshots' } as LeaderAnalyticsFeed;
}

const CAP = 10_000_000_000;

/** One calendar month of issuance, as GET /monthly shapes it. */
function monthRow(month: string, over: Record<string, unknown> = {}): MinesMonthlyRow {
  return {
    month,
    created: { tasks: 1200, reviewer: 300, referrals: 100, purchases: 500 },
    created_total: 2100,
    created_events: 42,
    created_kes: 4200,
    converted: { count: 3, kes: 900, mlcns: 1500, mlpts: 450, estimated: false },
    swapped_back: { count: 0, mlcns: 0 },
    cap_mlpts: CAP,
    remaining_mlpts: CAP - 2100,
    used_pct: 0.000021,
    ...over,
  };
}

function monthlyFeed(months: MinesMonthlyRow[], over: Record<string, unknown> = {}): MinesMonthlyFeed {
  return {
    currency: 'MLPTS',
    months,
    cap: {
      mlpts: CAP,
      source: 'x/mallpoints/types/consts.go:MonthlyPointsCap',
      observed_from_chain: false,
      issued_on_chain: { available: false, reason: 'this node exposes no REST route for the counter' },
    },
    price_kes: 2,
    price_source: 'environment',
    window_months: Math.max(months.length, 1),
    source: 'liquidity_pool_activity',
    ...over,
  } as MinesMonthlyFeed;
}

function summary(over: Partial<EarningsSummary> = {}): EarningsSummary {
  return {
    currency: 'MLPTS',
    approvedCount: 3,
    approvedMlpts: 45,
    rejectedCount: 1,
    pendingCount: 2,
    pendingMlptsAtStake: 30,
    pendingCampaignsUnresolved: 0,
    thisWeekMlpts: 15,
    avgRewardMlpts: 15,
    daily: [paid(1, 0), paid(0, 15)],
    balanceMlpts: 400,
    tasksCompleted: 4,
    source: 'task_submissions',
    activity: [row(6), row(5), row(4), row(3), row(2), row(1), row(0)],
    impressions_since: utcDay(6),
    ...over,
  } as EarningsSummary;
}

async function mount(
  earnings: EarningsSummary,
  feeds: { leaders?: LeaderAnalyticsFeed; monthly?: MinesMonthlyFeed } = {},
) {
  vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({ ok: true, data: earnings } as never);
  vi.mocked(minesApi.mySubmissions).mockResolvedValue({ ok: true, data: [] } as never);
  vi.mocked(minesApi.leaderAnalytics).mockResolvedValue(
    (feeds.leaders ? { ok: true, data: feeds.leaders } : { ok: true, data: leadersFeed([]) }) as never,
  );
  vi.mocked(minesApi.monthlyPoints).mockResolvedValue(
    (feeds.monthly ? { ok: true, data: feeds.monthly } : { ok: true, data: monthlyFeed([]) }) as never,
  );
  const view = render(<MinesAnalytics />);
  // Four reads are fired on mount. Waiting only for the funnel leaves the two
  // platform sections' state updates to land after the test body returns, which
  // React reports as an act() violation and turns a later assertion into a race.
  await waitFor(() => {
    expect(screen.getByText('How your tasks move')).toBeTruthy();
    expect(screen.getByText('The board, hour by hour')).toBeTruthy();
    expect(screen.getByText('Mallpoints issued per month')).toBeTruthy();
  });
  return view;
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the four stages of a task', () => {
  test('each stage is its own packed card, naming where its number comes from', async () => {
    await mount(summary({
      activity: [row(1, { shown: 4, opened: 2, done: 2, paid_count: 1, paid_mlpts: 15 }), row(0, { shown: 2, opened: 1, done: 0 })],
    }));
    for (const label of ['Offered on your window', 'Links opened', 'Proofs sent', 'Approved and paid']) {
      const card = screen.getByText(label).parentElement as HTMLElement;
      expect(card.querySelector('.num')?.textContent?.trim()).toBeTruthy();
      expect(card.querySelector('.def')?.textContent?.trim().length).toBeGreaterThan(20);
      expect(card.querySelector('.src')?.textContent?.trim()).toBeTruthy();
    }
    expect(screen.getByText('campaign_impressions · since', { exact: false }).textContent).toMatch(/since /);
  });

  test('plots every stage on one chart so the drop is visible', async () => {
    await mount(summary({
      activity: [row(0, { shown: 6, opened: 3, done: 2, paid_count: 1 })],
    }));
    expect(screen.getByText('Your flow of task completion')).toBeTruthy();
    const groups = document.querySelectorAll('.chart-group');
    expect(groups.length).toBe(4);
    expect(screen.getByLabelText(/Offered 6/)).toBeTruthy();
    expect(screen.getByText('Most tasks are lost between offered and opened — 6 offered, 3 opened, a gap of 3.')).toBeTruthy();
  });

  test('names the largest gap rather than the first one it finds', async () => {
    await mount(summary({
      activity: [row(0, { shown: 8, opened: 7, done: 2, paid_count: 2 })],
    }));
    expect(screen.getByText(/lost between opened and proof sent — 7 opened, 2 proofs sent, a gap of 5/)).toBeTruthy();
  });

  test('says nothing dropped out when each stage carried to the next', async () => {
    await mount(summary({
      activity: [row(0, { shown: 3, opened: 3, done: 3, paid_count: 3 })],
    }));
    expect(screen.getByText(/Nothing dropped out/)).toBeTruthy();
    expect(screen.queryByText(/lost between/)).toBeNull();
  });

  test('refuses a gap when more proofs than offers fall in the window', async () => {
    await mount(summary({
      activity: [row(0, { shown: 1, opened: 0, done: 5, paid_count: 1 })],
    }));
    expect(screen.getByText(/not comparable yet/)).toBeTruthy();
    expect(screen.queryByText(/lost between/)).toBeNull();
    expect(screen.queryByText(/gap of -/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/a gap of -/);
  });
});

describe('a server that records less than this screen needs', () => {
  test('an unrecorded offer count is a gap in the story, not a zero', async () => {
    await mount(summary({ activity: [row(0, { shown: 0, opened: 4, done: 4, paid_count: 2 })], impressions_since: null }));
    const offered = screen.getByText('Offered on your window').parentElement as HTMLElement;
    expect(offered.querySelector('.num')?.textContent?.trim()).toBe('—');
    expect(offered.querySelector('.src')?.textContent).toContain('not recorded');
    expect(screen.getByText(/does not record what it offered you/)).toBeTruthy();
    // Three stages, not four: the funnel drops the stage that has no source.
    expect(document.querySelectorAll('.chart-group').length).toBe(3);
    expect(screen.queryByText(/gap of 4/)).toBeNull();
  });

  test('no activity rows at all leaves the trend unplotted instead of flatlining it', async () => {
    await mount(summary({ activity: [] }));
    expect(screen.getByText(/returns no daily activity for the window/)).toBeTruthy();
    expect(document.querySelectorAll('svg polyline').length).toBe(0);
  });
});

describe('what reviewers decided', () => {
  test('the approval rate is a share of decided submissions only', async () => {
    await mount(summary({ approvedCount: 3, rejectedCount: 1, pendingCount: 2 }));
    const rate = screen.getByText('Approval rate').parentElement as HTMLElement;
    expect(rate.querySelector('.num')?.textContent).toContain('75.0%');
    expect(rate.querySelector('.def')?.textContent).toContain('Open submissions count neither way.');
    expect(screen.getByText('3 approved, 1 refused, 2 still awaiting a vote.')).toBeTruthy();
  });

  test('prints no rate at all before the first decision', async () => {
    await mount(summary({ approvedCount: 0, rejectedCount: 0, pendingCount: 2, avgRewardMlpts: 0, approvedMlpts: 0 }));
    const rate = screen.getByText('Approval rate').parentElement as HTMLElement;
    expect(rate.querySelector('.num')?.textContent?.trim()).toBe('—');
    expect(rate.querySelector('.def')?.textContent).toContain('Needs at least one decided submission');
    expect(document.body.textContent).not.toMatch(/NaN/);
  });

  test('pairs proofs with approvals as lines so the review lag is readable', async () => {
    await mount(summary({ activity: [row(1, { done: 3, paid_count: 1 }), row(0, { done: 1, paid_count: 2 })] }));
    expect(screen.getByText('Proofs sent against rewards paid')).toBeTruthy();
    expect(document.querySelectorAll('svg polyline').length).toBe(2);
    expect(screen.getByText('Proofs you sent')).toBeTruthy();
    expect(screen.getByText('Approved and paid by a panel')).toBeTruthy();
  });
});

describe('when the summary does not load', () => {
  test('says so and draws no cards', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({ ok: false, error: 'mines offline' } as never);
    vi.mocked(minesApi.mySubmissions).mockResolvedValue({ ok: true, data: [] } as never);
    // The two platform reads succeed and come back empty, so the one [Retry]
    // this test finds belongs to the summary and nothing else on the screen.
    vi.mocked(minesApi.leaderAnalytics).mockResolvedValue({ ok: true, data: leadersFeed([]) } as never);
    vi.mocked(minesApi.monthlyPoints).mockResolvedValue({ ok: true, data: monthlyFeed([]) } as never);
    render(<MinesAnalytics />);
    await waitFor(() => {
      expect(screen.getByText(/mines offline/)).toBeTruthy();
      expect(screen.getByText('The board, hour by hour')).toBeTruthy();
      expect(screen.getByText('Mallpoints issued per month')).toBeTruthy();
    });
    expect(document.querySelectorAll('.earn-card').length).toBe(0);
    // Counted after both platform reads have landed, so the single [Retry] here
    // is proved against the settled screen and not a half-rendered one.
    fireEvent.click(screen.getByText('[Retry]'));
    expect(minesApi.getEarningsSummary).toHaveBeenCalledTimes(2);
    // The retry fails again. Both halves of that round trip are awaited so the
    // trailing state updates land inside act rather than after the test ends.
    await waitFor(() => expect(screen.getByText('Loading…')).toBeTruthy());
    await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  });
});

/** Scopes an assertion to one card so a figure cannot be matched elsewhere. */
const cardOf = (heading: string) => screen.getByText(heading).closest('.card') as HTMLElement;

describe('the board as it was actually recorded', () => {
  test('plots the lifetime lead and that hour\'s top earner side by side', async () => {
    await mount(summary({}), {
      leaders: leadersFeed([snapshot(utcHour(2)), snapshot(utcHour(1)), snapshot(utcHour(0))]),
    });
    await waitFor(() => expect(screen.getByText('The board, hour by hour')).toBeTruthy());
    const card = cardOf('The board, hour by hour');
    expect(card.querySelectorAll('svg polyline').length).toBe(2);
    expect(card.textContent).toContain('Lifetime lead (top of the board)');
    expect(card.textContent).toContain("That hour's top earner");
    // The two figures are different claims and must not be merged into one axis.
    expect(card.textContent).toContain('it can only ever stay flat or rise');
    expect(card.querySelector('.chart-x')?.textContent).toContain('h');
  });

  test('drops an hour whose board read failed instead of drawing the lead at zero', async () => {
    const unreadable = snapshot(utcHour(1), {
      board_available: false,
      board_reason: 'leaderboard read timed out',
      all_time_leader: null,
      hourly_leader: null,
      hour_total_mlpts: null,
      hour_earners: null,
    });
    await mount(summary({}), { leaders: leadersFeed([snapshot(utcHour(2)), unreadable, snapshot(utcHour(0))]) });
    const card = cardOf('The board, hour by hour');
    expect(card.textContent).toContain('1 recorded hour could not read the board (leaderboard read timed out) and is left out of both lines rather than drawn as zero.');
    // Only the two readable hours count as the record's length.
    expect(card.textContent).toContain('led in every one of the 2 recorded hours');
    expect(screen.getByText('Busiest recorded hour').parentElement?.textContent).not.toMatch(/NaN/);
  });

  test('counts the hours the lead changed hands from the record itself', async () => {
    const nine = { name: 'miner-nine', earned: 1500, tasks: 44 };
    await mount(summary({}), {
      leaders: leadersFeed([snapshot(utcHour(2)), snapshot(utcHour(1), { all_time_leader: nine }), snapshot(utcHour(0), { all_time_leader: nine })]),
    });
    const holder = screen.getByText('Who holds the lead').parentElement as HTMLElement;
    expect(holder.querySelector('.num')?.textContent?.trim()).toBe('miner-nine');
    expect(holder.textContent).toContain('Led in 2 of 3 recorded hours; 1 time the lead passed to somebody else.');
    expect(holder.textContent).toContain('miner-one led 1');
    expect(holder.querySelector('.src')?.textContent).toContain('participation_snapshots');
  });

  test('states coverage as recorded over covered, and names where the recorder began', async () => {
    const firstCapture = utcHour(30);
    await mount(summary({}), {
      leaders: leadersFeed(
        [snapshot(utcHour(4)), snapshot(utcHour(3)), snapshot(utcHour(0))],
        { span_hours: 5, missing_hours: [utcHour(2), utcHour(1)], first_capture: firstCapture },
      ),
    });
    const complete = screen.getByText('How complete the record is').parentElement as HTMLElement;
    expect(complete.querySelector('.num')?.textContent?.trim()).toBe('3 / 5');
    expect(complete.textContent).toContain('2 gaps');
    // The window start and the recorder's own start are different facts, and
    // the sentence has to cite the latter.
    const began = new Date(`${firstCapture}:00:00Z`).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    expect(complete.textContent).toContain(`The recorder began ${began}`);
  });

  test('says the list was truncated rather than reporting a gap count it capped', async () => {
    await mount(summary({}), {
      leaders: leadersFeed([snapshot(utcHour(1)), snapshot(utcHour(0))], { span_hours: 400, missing_hours: ['…'] }),
    });
    expect(screen.getByText('How complete the record is').parentElement?.textContent).toContain('with many gaps');
  });

  test('an unreadable snapshot job does not blank the account\'s own week', async () => {
    vi.mocked(minesApi.getEarningsSummary).mockResolvedValue({ ok: true, data: summary({}) } as never);
    vi.mocked(minesApi.mySubmissions).mockResolvedValue({ ok: true, data: [] } as never);
    vi.mocked(minesApi.leaderAnalytics).mockResolvedValue({ ok: false, error: 'snapshot table empty' } as never);
    vi.mocked(minesApi.monthlyPoints).mockResolvedValue({ ok: true, data: monthlyFeed([]) } as never);
    render(<MinesAnalytics />);
    await waitFor(() => {
      expect(screen.getByText(/snapshot table empty/)).toBeTruthy();
      // The screen's own claim is that the other three reads still land, so the
      // wait has to cover them rather than only the one that failed.
      expect(screen.getByText('How your tasks move')).toBeTruthy();
      expect(screen.getByText('The board, hour by hour')).toBeTruthy();
      expect(screen.getByText('Mallpoints issued per month')).toBeTruthy();
    });
  });
});

describe('Mallpoints issued per month against the ceiling', () => {
  test('the ceiling is named as a compiled constant while the chain counter is unreadable', async () => {
    await mount(summary({}), { monthly: monthlyFeed([monthRow('2026-12')]) });
    const ceiling = screen.getByText('Monthly ceiling').parentElement as HTMLElement;
    // Grouped digits, because "10000M" is also what the remainder renders as.
    expect(ceiling.querySelector('.num')?.textContent).toContain('10,000,000,000');
    expect(ceiling.textContent).toContain('This build cannot read the on-chain counter');
    expect(ceiling.textContent).not.toContain('Read from the chain.');
    expect(ceiling.querySelector('.src')?.textContent).toContain('consts.go:MonthlyPointsCap');
  });

  test('says the ceiling was read from the chain once it can be', async () => {
    await mount(summary({}), {
      monthly: monthlyFeed([monthRow('2026-12')], {
        cap: { mlpts: CAP, source: 'x/mallpoints/params.MonthlyPointsCap', observed_from_chain: true, issued_on_chain: { available: true, reason: '' } },
      }),
    });
    const ceiling = screen.getByText('Monthly ceiling').parentElement as HTMLElement;
    expect(ceiling.textContent).toContain('Read from the chain.');
    expect(ceiling.textContent).not.toContain('compiled constant');
  });

  test('the remainder is a different number from the ceiling it was cut from', async () => {
    await mount(summary({}), { monthly: monthlyFeed([monthRow('2026-11'), monthRow('2026-12')]) });
    const left = screen.getByText('Ceiling left this month').parentElement as HTMLElement;
    const shown = left.querySelector('.num')?.textContent ?? '';
    expect(shown).toContain('9,999,997,900');
    // The bug this pins: abbreviated, the ceiling and its remainder were both
    // "10000M", so the card appeared to say nothing had been issued at all.
    expect(shown).not.toContain('10,000,000,000');
    expect(left.textContent).toContain('2.1k has been issued');
    expect(left.textContent).toContain('is still unclaimed');
    // A 10-billion ceiling against a few thousand points rounds to 0%, so the
    // figure is stated as a ratio instead.
    expect(left.textContent).toMatch(/1 point in /);
    expect(left.querySelector('.src')?.textContent).toContain('2026-12');
  });

  test('stacks each month by source using the server\'s own group names', async () => {
    await mount(summary({}), { monthly: monthlyFeed([monthRow('2026-12')]) });
    const card = cardOf('Mallpoints issued per month');
    for (const label of ['Campaign tasks', 'Reviewer work', 'Referrals', 'Mallpoints bought']) {
      expect(card.textContent).toContain(label);
    }
    // A group that paid nothing in the window gets no swatch.
    expect(card.textContent).not.toContain('Other credits');
    expect(card.querySelectorAll('.chart-legend').length).toBe(2);
    expect(card.textContent).toContain('every account, not only yours');
  });

  test('labels a points figure derived from today\'s rate as an estimate', async () => {
    await mount(summary({}), {
      monthly: monthlyFeed([
        monthRow('2026-11', { converted: { count: 2, kes: 400, mlcns: 600, mlpts: 200, estimated: true } }),
        monthRow('2026-12'),
      ]),
    });
    const out = screen.getByText('Converted back out').parentElement as HTMLElement;
    expect(out.textContent).toContain('Taken in 5 exchanges');
    expect(out.textContent).toContain('1 month of those point figures are derived from today\'s rate');
    expect(out.querySelector('.src')?.textContent).toContain('mallpoints_convert');
  });

  test('says nothing left the points economy rather than printing a zero', async () => {
    await mount(summary({}), {
      monthly: monthlyFeed([monthRow('2026-12', { converted: { count: 0, kes: 0, mlcns: 0, mlpts: 0, estimated: false } })]),
    });
    const out = screen.getByText('Converted back out').parentElement as HTMLElement;
    expect(out.querySelector('.num')?.textContent).toContain('0');
    expect(out.textContent).toContain('Nobody has exchanged points for Mallcoin in this window');
  });

  test('keeps a buy-back leg out of the issued and redeemed bars and says so', async () => {
    await mount(summary({}), {
      monthly: monthlyFeed([monthRow('2026-12', { swapped_back: { count: 4, mlcns: 900 } })]),
    });
    expect(screen.getByText('Issued against redeemed')).toBeTruthy();
    expect(cardOf('Issued against redeemed').closest('.card')?.textContent).toContain('is the reverse leg and is kept out of both bars');
    const groups = document.querySelectorAll('.chart-group');
    expect(groups.length).toBeGreaterThan(0);
  });
});
