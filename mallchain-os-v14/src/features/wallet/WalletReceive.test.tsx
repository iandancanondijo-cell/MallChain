/**
 * The receive QR as a single-use payment instruction.
 *
 * These pin the receiver's side of the one-time contract: the QR is only
 * rendered while a live scan code exists (a frame without a token would be the
 * old forever-reusable link), a consumed code shows the "generate a new one"
 * state instead of pretending to still work, and the link the QR encodes
 * carries the same token, so the copied link is exactly as single-use as the
 * scan. The payload is pinned as a full public URL, because a code printed by a
 * dev build or a native shell still has to open on someone else's phone.
 * First visit with nothing to restore mints a code.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import WalletReceive from './WalletReceive';
import { store } from '../../store/store';
import { receiveApi } from '../../services/receiveApi';
import QRCode from 'qrcode';

vi.mock('../../hooks/useWalletData', () => ({ useWalletData: vi.fn() }));
vi.mock('../../hooks/useLivePrice', () => ({ useLivePrice: () => ({ midKes: 0.62 }) }));
vi.mock('../../services/currency', () => ({
  useCurrencyConverter: () => () => null,
}));

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,FAKEQR') },
}));

vi.mock('../../services/receiveApi', () => ({
  receiveApi: {
    getSession: vi.fn(),
    mintCode: vi.fn(),
    claimCode: vi.fn(),
    createIntent: vi.fn(),
    cancelIntent: vi.fn(),
    getActive: vi.fn(),
  },
}));

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const TOKEN = 'ab'.repeat(12);
const SPENT_TOKEN = 'cd'.repeat(12);

const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

function codeView(overrides: Record<string, unknown> = {}) {
  return {
    token: TOKEN,
    walletAddress: ADDRESS,
    amountMlcns: null,
    status: 'active' as const,
    expiresAt: iso(2 * 60 * 60 * 1000),
    createdAt: iso(-60 * 1000),
    claimedAt: null,
    ...overrides,
  };
}

function session(active = null, latest = null, code = null, codeSpent = null) {
  return { ok: true, data: { success: true, active, latest, code, codeSpent } };
}

describe('WalletReceive — one-time QR', () => {
  beforeEach(() => {
    store.reset();
    act(() => {
      store.state.wallet.address = ADDRESS;
      store.state.balances.MALL = 100;
      store.commit();
    });
    vi.mocked(receiveApi.getSession).mockReset();
    vi.mocked(receiveApi.mintCode).mockReset();
    vi.mocked(QRCode.toDataURL).mockClear();
    vi.mocked(QRCode.toDataURL).mockResolvedValue('data:image/png;base64,FAKEQR');
    vi.mocked(receiveApi.getSession).mockResolvedValue(session());
    // No `error` field: this is the component's fallback path under test.
    vi.mocked(receiveApi.mintCode).mockResolvedValue({ ok: false });
  });

  test('with a live code the QR encodes the link carrying that token, once', async () => {
    vi.mocked(receiveApi.getSession).mockResolvedValue(session(null, null, codeView()));

    render(<WalletReceive />);

    const qr = await screen.findByRole('img', { name: /One-time payment QR/i });
    expect(qr).toBeInTheDocument();

    const payload = vi.mocked(QRCode.toDataURL).mock.calls.at(-1)?.[0] as string;
    // Exactly a public browser URL: whatever host this client runs on, the
    // scanned string has to open in the payer's browser on the send form.
    expect(payload).toBe(`https://mallchain.network/#/wallet/send?to=${ADDRESS}&scan=${TOKEN}`);
    expect(screen.getByText(/One-time code — the first scan consumes it/i)).toBeInTheDocument();
  });

  test('a consumed code shows the regenerate state instead of a still-working QR', async () => {
    vi.mocked(receiveApi.getSession).mockResolvedValue(
      session(null, null, null, codeView({
        token: SPENT_TOKEN,
        status: 'spent' as const,
        claimedAt: iso(-5 * 60 * 1000),
      })),
    );

    render(<WalletReceive />);

    // getSession resolves asynchronously — wait for the restored spent state.
    expect(await screen.findByText(/This code was used/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Generate a new code/i })).toBeInTheDocument();
    // No QR: a frame without a live token would be the old reusable link.
    expect(screen.queryByRole('img', { name: /One-time payment QR/i })).not.toBeInTheDocument();
    expect(vi.mocked(QRCode.toDataURL)).not.toHaveBeenCalled();
    expect(screen.getByText(/No live one-time code/i)).toBeInTheDocument();
  });

  test('a first visit with nothing to restore mints a code, and a mint failure says so', async () => {
    render(<WalletReceive />);

    // The mint must bind the address this page displays — a device wallet can
    // differ from the account's server-linked wallet, and the backend would
    // otherwise silently mint for that other address.
    await vi.waitFor(() => expect(receiveApi.mintCode).toHaveBeenCalledWith({ walletAddress: ADDRESS }));
    // The honest failure: no silent fallback to a reusable QR.
    expect(await screen.findByText(/Could not generate a payment code/i)).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /One-time payment QR/i })).not.toBeInTheDocument();
  });
});
