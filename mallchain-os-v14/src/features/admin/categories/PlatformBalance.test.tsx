/**
 * The Balance & flow-sync panel (Platform window).
 *
 * The properties worth pinning are the ones that stop a monitoring screen from
 * becoming a false all-clear:
 *
 *  1. It reads the STORED report on mount and never triggers a chain pass. A
 *     fresh check costs seven node reads, so the panel may only recompute when a
 *     person presses the button — a page load must not become a poll of the chain.
 *  2. `unverified` is rendered as its own state, with its reason, and is never
 *     shown as balanced. Today the deployed binary predates the position ledger,
 *     so this is the state the panel is actually in on a real stack, and the
 *     difference between "everything agrees" and "nothing has been compared yet"
 *     is the whole point of the checker.
 *  3. Direct comparisons and advisory ones are separated, because only the former
 *     can say anything is wrong. The production purchase flow is advisory by
 *     design (fiat buys are settled by a treasury transfer, so the chain's `buy`
 *     bucket is legitimately empty) and flattening the two would raise an alarm
 *     on every genuine purchase.
 *  4. An incident count that could not be read says "unknown", not "0" — zero is
 *     an all-clear and an unreadable query is not one.
 *  5. Nothing here can move money: no method other than the four parity/sync ones
 *     is reachable, and a resync reports itself as caches-and-sockets only.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within, act } from '@testing-library/react';
import BalanceSection from './PlatformBalance';
import { adminApi, type BalanceParityView, type FlowSyncHealth, type ParityReport } from '../../../services/adminApi';
import { toastBus } from '../../../components/ui';

vi.mock('../../../services/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/adminApi')>();
  const stubs: Record<string | symbol, unknown> = {
    getBalanceParity: vi.fn(),
    getFlowSyncHealth: vi.fn(),
    refreshBalanceParity: vi.fn(),
    resyncFlows: vi.fn(),
  };
  // `adminApi` is a class instance, so its methods live on the prototype and a
  // spread of it yields an object with no methods. Anything this panel calls that
  // is not stubbed below answers with a refusal, so an accidental new call site
  // shows up as a failing assertion rather than a network hit.
  const proxy = new Proxy(stubs, {
    get: (target, prop) => {
      if (prop in target) return target[prop];
      if (typeof prop === 'symbol') return undefined;
      return vi.fn(async () => ({ ok: false, error: `${String(prop)} is not stubbed in this test` }));
    },
    set: (target, prop, value) => { target[prop] = value; return true; },
  });
  return { ...actual, adminApi: proxy as unknown as typeof actual.adminApi };
});

const BASE = 1_000_000;

function report(over: Partial<ParityReport> = {}): ParityReport {
  return {
    verdict: 'balanced',
    toleranceBps: 25,
    identity: {
      verdict: 'balanced',
      mintedBase: 30 * BASE,
      burnedBase: 4 * BASE,
      soldBase: 2 * BASE,
      settlements: 12,
      expectedDeltaBase: 24 * BASE,
      actualDeltaBase: 24 * BASE,
      unexplainedBase: 0,
      allowanceBase: 12,
      circulatingBase: 160_024_000 * BASE,
      totalSupplyBase: 670_000_000 * BASE,
      kesInCents: 250_000_00,
      kesOutCents: 90_000_00,
      fiatNetCents: 160_000_00,
      feesAccruedBase: BASE,
      feesPaidBase: 0,
      bankMintedBase: 0,
      findings: [],
    },
    chain: { ledgerPopulated: true, height: 4_120_000, available: true },
    ledger: {},
    pool: {
      inflowKes: 2500000, outflowKes: 900000, committedKes: 120000,
      availableKes: 1480000, drawableKes: 1000000, reserveFloorPct: 20, percent: 59.2,
    },
    comparisons: [
      {
        label: 'Cash-out burns: chain `burn` bucket vs sales whose burn executed',
        kind: 'direct', chain: 4, ledger: 4, delta: 0, divergenceBps: 0,
        note: 'MsgBurnMallcoin is the only producer of either figure', status: 'match',
      },
      {
        label: 'Fiat into the pool: chain `buy` KES vs Mallcoin + Mallpoints purchases',
        kind: 'advisory', chain: 0, ledger: 2500000, delta: -2500000, divergenceBps: 10000,
        note: 'fiat buys are settled by MsgTransferMallcoin from a treasury wallet', status: 'advisory',
      },
    ],
    findings: [],
    triggeredBy: 'cron',
    computedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    durationMs: 420,
    fresh: false,
    ...over,
  };
}

function view(latest: ParityReport | null, over: Partial<BalanceParityView> = {}): BalanceParityView {
  return {
    ok: true,
    toleranceBps: 25,
    latest,
    history: latest
      ? [{
        computedAt: latest.computedAt, verdict: latest.verdict, height: 4_120_000,
        durationMs: 420, triggeredBy: 'cron', unexplainedBase: 0, findings: 0,
      }]
      : [],
    flowSync: { complete: true, components: [], totalFailures: 0 },
    ...over,
  };
}

function health(over: Partial<FlowSyncHealth> = {}): FlowSyncHealth {
  return {
    complete: true,
    registered: ['pool-ledger', 'buy-gate', 'market-feed', 'wallet-sync', 'chain-position'],
    components: [
      { id: 'pool-ledger', name: 'Liquidity pool net-margin ledger', calls: 8, successes: 8, failures: 0, skipped: 0, lastAt: null, lastDurationMs: 1, lastSuccessAt: null, lastError: null, resident: true },
      { id: 'buy-gate', name: 'Direct-buy gate', calls: 8, successes: 8, failures: 0, skipped: 0, lastAt: null, lastDurationMs: 1, lastSuccessAt: null, lastError: null, resident: true },
      { id: 'market-feed', name: 'Realtime market feed', calls: 8, successes: 7, failures: 0, skipped: 1, lastAt: null, lastDurationMs: 1, lastSuccessAt: null, lastError: null, resident: true },
      { id: 'wallet-sync', name: 'Wallet realtime balance', calls: 6, successes: 6, failures: 0, skipped: 2, lastAt: null, lastDurationMs: 3, lastSuccessAt: null, lastError: null, resident: true },
      { id: 'chain-position', name: "On-chain activity position ledger", calls: 0, successes: 0, failures: 0, skipped: 0, lastAt: null, lastDurationMs: null, lastSuccessAt: null, lastError: null, resident: false },
    ],
    totalFailures: 0,
    recentFailures: [],
    chainPosition: null,
    checkedAt: new Date().toISOString(),
    incidents: { open: 0, openKnown: true, byComponent: [] },
    ...over,
  };
}

async function renderPanel(v: BalanceParityView, h: FlowSyncHealth = health()) {
  vi.mocked(adminApi.getBalanceParity).mockResolvedValue({ ok: true, data: v } as never);
  vi.mocked(adminApi.getFlowSyncHealth).mockResolvedValue({ ok: true, data: h } as never);
  render(<BalanceSection />);
  await screen.findByText('Balance & flow sync');
  // The heading and the empty cards render while the first read is pending.
  // Wait for the read to settle before asserting which empty state is honest.
  await waitFor(() => expect(screen.queryByText('Loading balance and flow-sync state…')).toBeNull());
  if (v.latest) await screen.findByText(/stored report, not a live read/);
}

/**
 * Scoped to one stat card. Verdict words and bare figures legitimately repeat
 * across this panel — the chip, the history table, a comparison delta — so a
 * document-wide `getByText('balanced')` is ambiguous in exactly the cases that
 * matter. Asserting inside the card that owns the figure is what makes a
 * failure mean "this card said the wrong thing".
 */
const card = (id: 'stat-verdict' | 'stat-unexplained' | 'stat-gaps' | 'stat-incidents') =>
  within(screen.getByTestId(id));

const toasts: string[] = [];
const hearToast = (t: { text: string }) => { toasts.push(t.text); };

beforeEach(() => {
  vi.clearAllMocks();
  toasts.length = 0;
  toastBus.listeners.add(hearToast);
});

afterEach(() => {
  toastBus.listeners.delete(hearToast);
  cleanup();
});

describe('what a mount is allowed to cost', () => {
  test('the panel reads the stored report and never runs a check to paint itself', async () => {
    await renderPanel(view(report()));

    expect(adminApi.getBalanceParity).toHaveBeenCalledTimes(1);
    expect(adminApi.getFlowSyncHealth).toHaveBeenCalledTimes(1);
    // The distinction the whole design rests on: a screen that polls the parity
    // endpoint would poll the node seven times per hit.
    expect(adminApi.refreshBalanceParity).not.toHaveBeenCalled();
    expect(adminApi.resyncFlows).not.toHaveBeenCalled();
  });

  test('a report that came from storage is labelled as one', async () => {
    await renderPanel(view(report()));
    expect(screen.getByText(/stored report, not a live read/)).toBeDefined();
  });
});

describe('the verdict, and what it is not allowed to imply', () => {
  test('a balanced pass shows the verdict and the identity math it came from', async () => {
    await renderPanel(view(report()));

    expect(card('stat-verdict').getByText('balanced')).toBeDefined();
    // MLCNS display figures, divided from base units rather than re-derived.
    expect(screen.getByText(/minted 30 · burned 4/)).toBeDefined();
    expect(screen.getByText(/expected Δ 24/)).toBeDefined();
    expect(screen.getByText(/allowance 12 base units/)).toBeDefined();
    expect(card('stat-unexplained').getByText(/^0 MLCNS$/)).toBeDefined();
  });

  test('unverified because the ledger is empty is stated as an undeployed check, never as balanced', async () => {
    const unverified = report({
      verdict: 'unverified',
      chain: { available: true, ledgerPopulated: false },
    });
    unverified.identity.verdict = 'unverified';
    await renderPanel(view(unverified));

    expect(card('stat-verdict').getByText('unverified')).toBeDefined();
    expect(screen.getByText(/running binary predates it/)).toBeDefined();
    // The word may appear in the history table for a past run, but the verdict
    // the operator is being shown must not be `balanced`.
    expect(card('stat-verdict').queryByText('balanced')).toBeNull();
  });

  test('an unreadable chain reports the reason instead of an empty table', async () => {
    await renderPanel(view(report({
      verdict: 'unverified',
      chain: { available: false, reason: 'rpc_unreachable: connect ECONNREFUSED' },
    })));

    expect(screen.getByText(/Chain state unreadable/)).toBeDefined();
    expect(screen.getByText(/rpc_unreachable: connect ECONNREFUSED/)).toBeDefined();
  });

  test('supply movement beyond the rounding allowance is shown, and drives the verdict', async () => {
    const bad = report({ verdict: 'imbalanced' });
    bad.identity.verdict = 'imbalanced';
    bad.identity.unexplainedBase = 9 * BASE;
    bad.identity.actualDeltaBase = 33 * BASE;
    await renderPanel(view(bad));

    expect(card('stat-verdict').getByText('imbalanced')).toBeDefined();
    expect(card('stat-unexplained').getByText(/^9 MLCNS$/)).toBeDefined();
    // The allowance is 12 base units; 9 MLCNS is 9,000,000 of them.
    expect(card('stat-unexplained').getByText(/allowance 12 base units/)).toBeDefined();
  });
});

describe('direct versus advisory: only one kind may say anything is wrong', () => {
  test('the advisory purchase row is rendered as advisory, not as a gap', async () => {
    await renderPanel(view(report()));

    expect(screen.getByText('direct')).toBeDefined();
    // The purchase row carries `advisory` twice — its kind column and its
    // status chip — and `gap` nowhere. That distinction is the whole design: a
    // row that is not allowed to raise a verdict must not look like one.
    const purchaseRow = screen
      .getByText('Fiat into the pool: chain `buy` KES vs Mallcoin + Mallpoints purchases')
      .closest('tr') as HTMLElement;
    expect(within(purchaseRow).getAllByText('advisory')).toHaveLength(2);
    expect(within(purchaseRow).queryByText('gap')).toBeNull();
    expect(screen.getByText(/tolerance 25 bps/)).toBeDefined();
    // 2.5M KES of divergence on the buy-KES row is expected on production flows;
    // counting it as a gap would fire on every genuine purchase.
    expect(within(purchaseRow).getByText('10000 bps')).toBeDefined();
    expect(card('stat-gaps').getByText(/^0$/)).toBeDefined();  // zero direct gaps
  });

  test('a direct gap is counted and coloured, and the advisory rows never join that count', async () => {
    const withGap = report({
      verdict: 'needs_attention',
      comparisons: [
        {
          label: 'Sell volume: chain `sell` vs completed MallcoinSale documents',
          kind: 'direct', chain: 100, ledger: 40, delta: 60, divergenceBps: 6000,
          note: 'MsgSellMallcoin is the only producer of both figures', status: 'gap',
        },
        {
          label: 'Reward mints: chain `reward` vs journaled reward credits',
          kind: 'advisory', chain: 9, ledger: 0, delta: 9, divergenceBps: 10000,
          note: 'only MLCNS reward payouts reach the chain', status: 'advisory',
        },
      ],
    });
    await renderPanel(view(withGap));

    expect(card('stat-verdict').getByText('needs_attention')).toBeDefined();
    expect(screen.getByText('6000 bps')).toBeDefined();
    expect(screen.getByTitle('MsgSellMallcoin is the only producer of both figures')).toBeDefined();
    // The gap count is one, and it counts the direct row only — the 10000 bps
    // advisory row beside it stays out of it.
    expect(card('stat-gaps').getByText(/^1$/)).toBeDefined();
    expect(screen.getByText(/of 1 direct comparison\(s\)/)).toBeDefined();
  });
});

describe('component sync', () => {
  test('every registered component is listed with its own counters', async () => {
    await renderPanel(view(report()));

    expect(screen.getByText('Liquidity pool net-margin ledger')).toBeDefined();
    expect(screen.getByText('On-chain activity position ledger')).toBeDefined();
    expect(screen.getByText('5 components · 0 failure(s) this process')).toBeDefined();
  });

  test('a component whose target is not loaded here says so rather than looking idle', async () => {
    await renderPanel(view(report()));
    expect(screen.getByText(/not loaded in this process/)).toBeDefined();
  });

  test('an incident count that could not be read is "unknown", not zero', async () => {
    await renderPanel(view(report()), health({
      incidents: { open: null, openKnown: false, byComponent: [] },
    }));

    expect(card('stat-incidents').getByText('unknown')).toBeDefined();
    expect(card('stat-incidents').queryByText(/^0$/)).toBeNull();
  });

  test('an open incident surfaces as a number the operator can act on', async () => {
    await renderPanel(view(report()), health({
      complete: false,
      totalFailures: 3,
      incidents: { open: 2, openKnown: true, byComponent: [] },
    }));

    expect(card('stat-incidents').getByText(/^2$/)).toBeDefined();
    expect(card('stat-incidents').getByText(/3 failure\(s\) this process/)).toBeDefined();
  });
});

describe('the three actions', () => {
  test('running the check asks for a fresh pass and reports the verdict it produced', async () => {
    await renderPanel(view(report()));
    vi.mocked(adminApi.refreshBalanceParity).mockResolvedValue({
      ok: true,
      data: { ok: true, report: report({ verdict: 'needs_attention' }), flowSync: null, alertReasons: [], alerted: false },
    } as never);

    fireEvent.click(screen.getByText('Run balance check now'));
    await screen.findByText(/verdict needs_attention · 2 comparison\(s\) in 420ms/);
    expect(adminApi.refreshBalanceParity).toHaveBeenCalledWith(false);
  });

  test('running as the hourly job says who got mailed, and says so when nobody did', async () => {
    await renderPanel(view(report()));
    vi.mocked(adminApi.refreshBalanceParity).mockResolvedValue({
      ok: true,
      data: {
        ok: true, report: report({ verdict: 'imbalanced' }), flowSync: health(),
        alertReasons: ['verdict imbalanced'], alerted: false,
      },
    } as never);

    fireEvent.click(screen.getByText('Run as the hourly job would'));
    // The honest half: reasons existed and the cooldown/roster meant nobody was
    // told. Silently reporting "ran" here would let an operator believe treasury
    // had been notified.
    await screen.findByText(/reasons present, nobody mailed/);
    expect(adminApi.refreshBalanceParity).toHaveBeenCalledWith(true);
  });

  test('re-telling components reports rows replayed and states that nothing was settled twice', async () => {
    await renderPanel(view(report()));
    vi.mocked(adminApi.resyncFlows).mockResolvedValue({
      ok: true, data: { ok: true, replayed: 14, failed: 0, since: new Date().toISOString(), outcomes: [] },
    } as never);

    fireEvent.click(screen.getByText('Re-tell components (last 24h)'));
    await screen.findByText(/Re-told 14 reserve-moving row\(s\).*nothing was settled twice/);
    expect(adminApi.resyncFlows).toHaveBeenCalledWith({ hours: 24 });
  });

  test('a failed check toasts the backend error and leaves the stored report on screen', async () => {
    await renderPanel(view(report()));
    vi.mocked(adminApi.refreshBalanceParity).mockResolvedValue({
      ok: false, error: 'Balance check could not be completed',
    } as never);

    fireEvent.click(screen.getByText('Run balance check now'));
    // Toasts are emitted on the toast bus, and this panel is rendered without a
    // ToastHost, so the assertion listens where the message actually goes.
    await waitFor(() => expect(toasts).toContain('Balance check could not be completed'));
    // The previously stored verdict must survive a failed re-run — a monitoring
    // screen that blanks itself on an error looks like a clean slate.
    expect(card('stat-verdict').getByText('balanced')).toBeDefined();
  });

  test('the buttons are inert while one action is in flight', async () => {
    await renderPanel(view(report()));
    let release: ((v: unknown) => void) | null = null;
    vi.mocked(adminApi.refreshBalanceParity).mockReturnValue(
      new Promise((resolve) => { release = resolve; }) as never,
    );

    fireEvent.click(screen.getByText('Run balance check now'));
    await screen.findByText('Checking…');
    expect((screen.getByText('Re-tell components (last 24h)') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText('Run as the hourly job would') as HTMLButtonElement).disabled).toBe(true);
    // Flushed inside act(): the continuation sets busy, reloads both endpoints
    // and only then prints the notice, so releasing outside act would leave that
    // chain of updates running past the end of the test.
    await act(async () => {
      release?.({ ok: true, data: { ok: true, report: report(), flowSync: null, alertReasons: [], alerted: false } });
    });
    expect((screen.getByText('Run balance check now') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('nothing on record yet', () => {
  test('no snapshot says the panel knows nothing, instead of implying agreement', async () => {
    await renderPanel(view(null));

    expect(card('stat-verdict').getByText('never run')).toBeDefined();
    expect(screen.getByText(/can honestly say nothing about whether the two sides agree/)).toBeDefined();
    // Every chain-derived figure is an em dash rather than a zero: with nothing
    // measured, "0" would read as "no unexplained movement" and "no gaps".
    expect(card('stat-unexplained').getByText('—')).toBeDefined();
    expect(card('stat-gaps').getByText('—')).toBeDefined();
    expect(card('stat-verdict').queryByText('balanced')).toBeNull();
  });

  test('a pending parity read does not claim there is no snapshot', async () => {
    let release!: (value: unknown) => void;
    vi.mocked(adminApi.getBalanceParity).mockReturnValue(
      new Promise((resolve) => { release = resolve; }) as never,
    );
    vi.mocked(adminApi.getFlowSyncHealth).mockResolvedValue({ ok: true, data: health() } as never);
    render(<BalanceSection />);

    expect(screen.getByText('Loading balance and flow-sync state…')).toBeTruthy();
    expect(screen.queryByText(/No parity snapshot on record/)).toBeNull();

    await act(async () => { release({ ok: true, data: view(null) }); });
    expect(await screen.findByText(/No parity snapshot on record/)).toBeTruthy();
  });

  test('a flow-sync health failure stays visible even when parity succeeds', async () => {
    vi.mocked(adminApi.getBalanceParity).mockResolvedValue({ ok: true, data: view(report()) } as never);
    vi.mocked(adminApi.getFlowSyncHealth).mockResolvedValue({ ok: false, error: 'sync registry unavailable' } as never);
    render(<BalanceSection />);

    expect(await screen.findByText(/sync registry unavailable/)).toBeTruthy();
    expect(card('stat-incidents').getByText('unknown')).toBeDefined();
    expect(card('stat-verdict').getByText('balanced')).toBeDefined();
  });

  test('an unreadable parity endpoint is reported as an error banner, not as a balanced chain', async () => {
    vi.mocked(adminApi.getBalanceParity).mockResolvedValue({ ok: false, error: 'internal error' } as never);
    vi.mocked(adminApi.getFlowSyncHealth).mockResolvedValue({ ok: true, data: health() } as never);
    render(<BalanceSection />);

    await screen.findByText('Balance & flow sync');
    await waitFor(() => expect(screen.getByText(/internal error/)).toBeDefined());
    expect(screen.queryByText('balanced')).toBeNull();
  });
});
