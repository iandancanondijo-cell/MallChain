/**
 * The swap backlog panel in the Mallpoints window.
 *
 * A swap that stops half-done is the one place where the pool can end up holding
 * someone's Mallcoin while their Mallpoints were never minted. The metrics count
 * that Mallcoin as custodied, so without this list the money shows up in a total
 * nobody can trace to a wallet. What is worth pinning:
 *
 *  1. It renders the backend's own numbers and error strings — the held MLCNS,
 *     the owed MLPTS, and the `creditError` verbatim.
 *  2. A row interrupted between the claim and the credit is labelled as that,
 *     not as a failure, because its transfer is already recorded and settling
 *     it again is the fix.
 *  3. It offers no write. Nothing here mints points: only a transfer proven
 *     on-chain may do that, and the route that proves it belongs to the holder.
 *  4. Pending, empty and refused are three different states. Flashing "nothing
 *     waiting" before the read returns, or after it fails, tells an operator
 *     nobody is owed anything when that has not been established.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import CategoryPage from './CategoryPage';
import { adminApi, type UncreditedSwapList } from '../../../services/adminApi';
import { store } from '../../../store/store';

vi.mock('../../../services/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/adminApi')>();
  const stubs: Record<string | symbol, unknown> = {
    getUncreditedSwaps: vi.fn(),
  };
  // adminApi is a class instance, so its methods sit on the prototype; the
  // spread pattern other tests use yields an object with none of them. Anything
  // this panel does not stub is refused, so the suite hits real error paths.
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

const WALLET = 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f';
const TX = '9F3C1D70B5A24E8C61097D3B4A05C2E8F7163D90AB4C5E27F8091B3D6E240A5C';

function list(over: Partial<UncreditedSwapList> = {}): UncreditedSwapList {
  return {
    // The route derives `count` from the rows it returns, so a fixture whose
    // count disagreed with its items would be describing a payload that cannot
    // exist.
    count: 1,
    owedPoints: 25,
    heldMlcns: 100,
    items: [
      {
        _id: 'swap-1',
        address: WALLET,
        mlcns: 100,
        points: 25,
        status: 'credit_failed',
        txHash: TX,
        creditError: 'Your 100 MLCNS reached the swap pool and is safe (quote swap-1), but the Mallpoint credit did not complete.',
        expiresAt: '2026-12-05T10:00:00.000Z',
        createdAt: '2026-12-05T09:50:00.000Z',
        updatedAt: '2026-12-05T09:58:00.000Z',
      },
    ],
    ...over,
  };
}

// The panel abbreviates both ends of the wallet, so the anchor is a prefix.
const addrRe = (address: string) => new RegExp(`^${address.slice(0, 12)}…`);

async function renderPanel(data: UncreditedSwapList) {
  vi.mocked(adminApi.getUncreditedSwaps).mockResolvedValue({ ok: true, data } as never);
  render(<CategoryPage category="mlpts" />);
  await screen.findByText('Swap backlog');
  if (data.items.length) await screen.findByText(addrRe(data.items[0].address));
  else await screen.findByText(/No swap is waiting on a credit/);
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

describe('Mallpoints window — swap backlog', () => {
  test('states the held Mallcoin and the owed Mallpoints the backend counted', async () => {
    await renderPanel(list());

    expect(await screen.findByText(/100 MLCNS held at the pool/)).toBeTruthy();
    expect(screen.getByText(/25 MLPTS owed/)).toBeTruthy();
    expect(screen.getByText(/1 swap not yet credited/)).toBeTruthy();
    // Both legs of the debt, per row, so the operator can match it to a wallet.
    const row = screen.getByText(addrRe(WALLET)).closest('tr') as HTMLElement;
    expect(row.textContent).toContain('100');
    expect(row.textContent).toContain('25');
  });

  test('quotes the credit failure in the ledger\'s own words and names the fix', async () => {
    await renderPanel(list());

    expect(await screen.findByText(/the Mallpoint credit did not complete/)).toBeTruthy();
    // The instruction the panel exists to give: the same transfer may be
    // settled again, and doing it cannot pay the holder twice.
    expect(screen.getByText(/Settling again with the same transfer hash/)).toBeTruthy();
    expect(screen.getByText(/never counted twice/)).toBeTruthy();
  });

  test('calls an interrupted settle what it is rather than a failure', async () => {
    await renderPanel(list({
      items: [{
        _id: 'swap-2', address: WALLET, mlcns: 40, points: 10, status: 'crediting',
        txHash: TX, creditError: null, expiresAt: null,
        createdAt: '2026-12-05T09:50:00.000Z', updatedAt: '2026-12-05T09:52:00.000Z',
      }],
    }));

    expect(await screen.findByText('interrupted mid-settle')).toBeTruthy();
    expect(screen.queryByText('credit_failed')).toBeNull();
    expect(screen.getByText('settle did not finish')).toBeTruthy();
  });

  test('a quote whose transfer was never recorded says so instead of implying funds arrived', async () => {
    await renderPanel(list({
      owedPoints: 10, heldMlcns: 0, items: [{
        _id: 'swap-3', address: WALLET, mlcns: 0, points: 10, status: 'crediting',
        txHash: null, creditError: null, expiresAt: null,
        createdAt: '2026-12-05T09:50:00.000Z', updatedAt: '2026-12-05T09:51:00.000Z',
      }],
    }));

    expect(await screen.findByText('— no transfer recorded')).toBeTruthy();
    expect(screen.getByText(/quote opened, transfer never claimed/)).toBeTruthy();
  });

  test('offers no way to mint points from the panel', async () => {
    await renderPanel(list());
    await screen.findByText(addrRe(WALLET));

    // Only the holder's settle call — which proves the transfer on-chain — may
    // credit. An admin button here would create Mallpoints against nothing.
    expect(screen.queryByRole('button', { name: /credit|settle|mint|retry/i })).toBeNull();
  });

  test('an empty backlog is read as nothing outstanding, and never flashes before the read lands', async () => {
    let release!: (value: unknown) => void;
    vi.mocked(adminApi.getUncreditedSwaps).mockReturnValue(
      new Promise((resolve) => { release = resolve; }) as never,
    );
    render(<CategoryPage category="mlpts" />);
    await screen.findByText('Swap backlog');

    expect(screen.getByText('Loading swap backlog…')).toBeTruthy();
    expect(screen.queryByText(/No swap is waiting on a credit/)).toBeNull();

    await act(async () => { release({ ok: true, data: list({ count: 0, owedPoints: 0, heldMlcns: 0, items: [] }) }); });
    expect(await screen.findByText(/No swap is waiting on a credit/)).toBeTruthy();
    expect(screen.getByText(/0 MLCNS held at the pool/)).toBeTruthy();
  });

  test('a refused read is reported as an error, not as a clean backlog', async () => {
    vi.mocked(adminApi.getUncreditedSwaps).mockResolvedValue({ ok: false, error: '403 forbidden' } as never);
    render(<CategoryPage category="mlpts" />);
    await screen.findByText('Swap backlog');

    expect(await screen.findByText(/swap backlog: 403 forbidden|403 forbidden/)).toBeTruthy();
    expect(screen.queryByText(/No swap is waiting on a credit/)).toBeNull();
    expect(screen.getByText('backlog not read')).toBeTruthy();
  });

  test('re-reads the backlog on the window timer rather than freezing the first answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(adminApi.getUncreditedSwaps).mockResolvedValue({ ok: true, data: list() } as never);
      render(<CategoryPage category="mlpts" />);
      await screen.findByText(addrRe(WALLET));
      const before = vi.mocked(adminApi.getUncreditedSwaps).mock.calls.length;

      await act(async () => { vi.advanceTimersByTime(30000); });
      await waitFor(() => expect(vi.mocked(adminApi.getUncreditedSwaps).mock.calls.length).toBeGreaterThan(before));
    } finally {
      vi.useRealTimers();
    }
  });
});
