/**
 * The burn backlog panel in the Platform window.
 *
 * A failed burn is the one cash-out defect that costs nobody anything *today* and
 * quietly costs everyone later: the SELL pays the seller, the burn runs
 * afterwards, so a burn that fails leaves supply circulating with no error on any
 * dashboard. This panel exists to make that countable — and the properties worth
 * pinning are exactly the ones that keep it from becoming the thing that destroys
 * supply by accident:
 *
 *  1. It renders what the backend recorded. The error string in the table is the
 *     sale's own `burnError`, verbatim; nothing here paraphrases chain state into
 *     a claim about whether burns work.
 *  2. Preview is a dry run. The only call it can make is `apply:false`.
 *  3. Applying takes two clicks, and the first one must not reach the network.
 *  4. An empty backlog is reported as "nothing failed", never as "burns work".
 *     Production has completed zero cash-outs, so those two statements are not
 *     the same and the panel must not conflate them.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within, act } from '@testing-library/react';
import PlatformAdmin from './PlatformAdmin';
import { adminApi, type BurnBacklog, type BurnReplayOutcome } from '../../../services/adminApi';
import { store } from '../../../store/store';

vi.mock('../../../services/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/adminApi')>();
  const stubs: Record<string | symbol, unknown> = {
    getBurnBacklog: vi.fn(),
    replayBurnBacklog: vi.fn(),
  };
  // `adminApi` is a class *instance*, so its methods live on the prototype and
  // `{ ...actual.adminApi }` — the pattern the other admin tests use — produces
  // an object with no methods at all. For a single-window test that is invisible
  // (only the two methods it overrides get called); for the Platform window,
  // which mounts eight sections, it turns every other section into an
  // "adminApi.getX is not a function" unhandled rejection. Everything this panel
  // does not explicitly stub is answered with a refusal instead, so the suite
  // exercises the real error paths without reaching the network.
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

const SELLER = 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f';
const BURN_TX = 'B1C2D3E4F5061728394A5B6C7D8E9F0A1B2C3D4E5F60718293A4B5C6D7E8F901';

function backlog(over: Partial<BurnBacklog> = {}): BurnBacklog {
  return {
    sales: 2,
    mlcnsOwed: 540,
    oldest: '2026-11-12T08:00:00.000Z',
    newest: '2026-11-13T08:00:00.000Z',
    items: [
      {
        saleId: '6520f00000000000000000aa',
        sellerAddress: SELLER,
        sellTxHash: 'AABBCC',
        soldMlcns: 1800,
        burnOwedMlcns: 540,
        burnPercentage: 30,
        lastError: 'BURN DID NOT EXECUTE: MsgBurnMallcoin is unknown to the node',
        createdAt: '2026-11-12T08:00:00.000Z',
      },
    ],
    ...over,
  };
}

const PLAN: BurnReplayOutcome = {
  dryRun: true,
  wouldReplay: 2,
  mlcnsOwed: 540,
  items: [{ saleId: '6520f00000000000000000aa', burnOwedMlcns: 540, lastError: 'not deployed' }],
};

const APPLIED: BurnReplayOutcome = {
  dryRun: false,
  signingKeySource: 'env',
  attempted: 2,
  burned: 1,
  mlcnsBurned: 540,
  remaining: 1,
  results: [
    { saleId: '6520f00000000000000000aa', status: 'executed', burnTxHash: BURN_TX, burnedMlcns: 540 },
    { saleId: '6520f00000000000000000bb', status: 'failed', reason: 'code 1102 insufficient operator balance' },
  ],
};

async function renderPanel(data: BurnBacklog) {
  vi.mocked(adminApi.getBurnBacklog).mockResolvedValue({ ok: true, data } as never);
  render(<PlatformAdmin />);
  await screen.findByText('Burn backlog');
  // Then wait for the payload itself. The heading renders before the read
  // returns, and the pre-fetch state shows "0 outstanding" — clicking in that
  // window would test the loading skeleton, not the panel.
  if (data.items.length) await screen.findByText(`${data.items[0].sellerAddress.slice(0, 12)}…`);
  else await screen.findByText(/No failed burns on record/);
}

beforeEach(() => {
  store.state.user.role = 'superadmin';
  store.state.user.adminCategory = null;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  store.state.user.role = 'user';
});

describe('Platform burn backlog', () => {
  test('shows the outstanding count, the amount owed, and the recorded error verbatim', async () => {
    await renderPanel(backlog());

    const card = within(screen.getByText('Sales awaiting burn').parentElement as HTMLElement);
    expect(card.getByText('2')).toBeTruthy();

    const owedCard = within(screen.getByText('MLCNS owed to circulation').parentElement as HTMLElement);
    expect(owedCard.getByText('540')).toBeTruthy();

    // The panel quotes the sale's own burnError rather than summarising it into
    // a claim about the node — an operator reading this sees the chain's words.
    expect(screen.getByText(/MsgBurnMallcoin is unknown to the node/)).toBeTruthy();
    expect(screen.getByText('30%')).toBeTruthy();
  });

  test('previewing a replay can only ever ask for a dry run', async () => {
    await renderPanel(backlog());
    vi.mocked(adminApi.replayBurnBacklog).mockResolvedValue({ ok: true, data: PLAN } as never);

    fireEvent.click(screen.getByText('Preview replay (dry run)'));

    await waitFor(() => expect(adminApi.replayBurnBacklog).toHaveBeenCalledWith(false));
    expect(adminApi.replayBurnBacklog).not.toHaveBeenCalledWith(true);
    expect(await screen.findByText(/Nothing was sent to the chain/)).toBeTruthy();
    expect(screen.getByText(/Dry run: 2 sale\(s\), 540 MLCNS would be destroyed/)).toBeTruthy();
  });

  test('applying needs a second click, and the first click touches nothing', async () => {
    await renderPanel(backlog());
    vi.mocked(adminApi.replayBurnBacklog).mockResolvedValue({ ok: true, data: APPLIED } as never);

    fireEvent.click(screen.getByText('Replay 2 burn(s)…'));
    await screen.findByText('Replay the outstanding burns');

    // Opening the modal is not the action. Asserting no call *here* is the whole
    // point of the gate; the applied call is asserted after the confirm.
    expect(adminApi.replayBurnBacklog).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Destroy 540 MLCNS'));
    await waitFor(() => expect(adminApi.replayBurnBacklog).toHaveBeenCalledWith(true));
  });

  test('renders the chain result per sale, with the burn tx the node returned', async () => {
    await renderPanel(backlog());
    vi.mocked(adminApi.replayBurnBacklog).mockResolvedValue({ ok: true, data: APPLIED } as never);

    fireEvent.click(screen.getByText('Replay 2 burn(s)…'));
    fireEvent.click(await screen.findByText('Destroy 540 MLCNS'));

    const executed = await screen.findByText('executed');
    const row = within(executed.closest('tr') as HTMLElement);
    expect(row.getByText(`${BURN_TX.slice(0, 16)}…`)).toBeTruthy();

    const failed = await screen.findByText('failed');
    expect(within(failed.closest('tr') as HTMLElement).getByText('code 1102 insufficient operator balance')).toBeTruthy();

    // Which key store signed it is part of the record, not a detail to drop.
    expect(await screen.findByText('signed with the env operator key')).toBeTruthy();
  });

  test('re-reads the backlog after an applied replay so the count cannot go stale', async () => {
    await renderPanel(backlog());
    vi.mocked(adminApi.replayBurnBacklog).mockResolvedValue({ ok: true, data: APPLIED } as never);
    const before = vi.mocked(adminApi.getBurnBacklog).mock.calls.length;

    fireEvent.click(screen.getByText('Replay 2 burn(s)…'));
    fireEvent.click(await screen.findByText('Destroy 540 MLCNS'));

    await waitFor(() => expect(vi.mocked(adminApi.getBurnBacklog).mock.calls.length).toBeGreaterThan(before));
  });

  test('an empty backlog is reported as nothing outstanding, never as burns working', async () => {
    await renderPanel(backlog({ sales: 0, mlcnsOwed: 0, oldest: null, newest: null, items: [] }));

    expect(await screen.findByText(/No failed burns on record/)).toBeTruthy();
    // The sentence that matters: it refuses to turn "no failures recorded" into
    // "the feature is verified", because zero cash-outs means zero chances to fail.
    expect(screen.getByText(/not that burns are known to work in production/)).toBeTruthy();
    // and there is nothing to act on, so no path to destroying supply is offered.
    expect(screen.queryByText(/Replay \d+ burn\(s\)/)).toBeNull();
  });

  test('a pending read does not flash an empty backlog', async () => {
    let release!: (value: unknown) => void;
    vi.mocked(adminApi.getBurnBacklog).mockReturnValue(
      new Promise((resolve) => { release = resolve; }) as never,
    );
    render(<PlatformAdmin />);
    await screen.findByText('Burn backlog');

    expect(screen.getByText('Loading burn backlog…')).toBeTruthy();
    expect(screen.queryByText(/No failed burns on record/)).toBeNull();

    await act(async () => {
      release({ ok: true, data: backlog({ sales: 0, mlcnsOwed: 0, oldest: null, newest: null, items: [] }) });
    });
    expect(await screen.findByText(/No failed burns on record/)).toBeTruthy();
  });

  test('a refused read is shown as an error, not as an empty backlog', async () => {
    vi.mocked(adminApi.getBurnBacklog).mockResolvedValue({ ok: false, error: '403 forbidden' } as never);
    render(<PlatformAdmin />);
    await screen.findByText('Burn backlog');

    expect(await screen.findByText(/403 forbidden/)).toBeTruthy();
    expect(screen.queryByText(/No failed burns on record/)).toBeNull();
  });
});
