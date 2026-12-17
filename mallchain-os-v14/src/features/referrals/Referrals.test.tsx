/**
 * The invite QR — what a scanned invite actually carries.
 *
 * The promise is that scanning lands the visitor on sign-up with the code already
 * in the field. The prefill half lives in AuthPage (pinned in AuthPage.test.tsx);
 * the half pinned here is the payload: one link, used identically by the QR, the
 * copy button and the share sheet, and never generated at all when the account
 * has no code yet — a QR of `ref=null` would scan into an invite that credits
 * nobody, which is the bug this page already had once in text form.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import QRCode from 'qrcode';
import Referrals from './Referrals';
import { referralsApi } from '../../services/referralsApi';

vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn() } }));
vi.mock('../../services/referralsApi', () => ({
  referralsApi: { get: vi.fn(), getHistory: vi.fn(), claim: vi.fn() },
}));
vi.mock('../wallet/walletGate', () => ({
  useWalletGate: () => ({ gate: { allowed: true }, refresh: vi.fn() }),
}));

const CODE = 'MALL-AB12CD34';
const STATS = { code: CODE, walletConnected: true, earned: 30, count: 3, claimed: 10 };
// The public host, not this client's origin: an invite printed on a screen in a
// dev build or a native shell still has to open on the visitor's own phone.
const expectedLink = () => `https://mallchain.network/#/auth?ref=${CODE}`;

function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  return writeText;
}

describe('Referrals invite QR', () => {
  beforeEach(() => {
    vi.mocked(QRCode.toDataURL).mockReset();
    vi.mocked(QRCode.toDataURL).mockResolvedValue('data:image/png;base64,FAKEQR');
    vi.mocked(referralsApi.get).mockReset();
    vi.mocked(referralsApi.getHistory).mockReset();
    vi.mocked(referralsApi.getHistory).mockResolvedValue({ ok: true, data: [] } as never);
    stubClipboard();
  });

  test('the QR encodes the registration deep link carrying the code', async () => {
    vi.mocked(referralsApi.get).mockResolvedValue({ ok: true, data: STATS } as never);
    render(<Referrals />);

    const img = await screen.findByRole('img', { name: `Invite QR for referral code ${CODE}` });
    expect(img).toHaveAttribute('src', 'data:image/png;base64,FAKEQR');
    expect(QRCode.toDataURL).toHaveBeenCalledWith(expectedLink(), { width: 200, margin: 1 });
    expect(screen.getByText(/opens sign-up on the Register tab/i)).toBeInTheDocument();
  });

  test('copy and share send the same link the QR encodes', async () => {
    vi.mocked(referralsApi.get).mockResolvedValue({ ok: true, data: STATS } as never);
    const writeText = stubClipboard();
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'share', { value: share, configurable: true });
    render(<Referrals />);
    await screen.findByRole('img', { name: /Invite QR for referral code/ });

    await waitFor(() => expect(QRCode.toDataURL).toHaveBeenCalled());
    const encoded = vi.mocked(QRCode.toDataURL).mock.calls[0][0];

    fireEvent.click(screen.getByRole('button', { name: /Copy invite link/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(encoded));

    fireEvent.click(screen.getByRole('button', { name: /Share invite/ }));
    await waitFor(() => expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: encoded })));
  });

  test('an account with no code generates no QR and says why', async () => {
    vi.mocked(referralsApi.get).mockResolvedValue({
      ok: true,
      data: { code: null, walletConnected: false, earned: 0, count: 0, claimed: 0 },
    } as never);
    render(<Referrals />);

    await screen.findByText('No code yet');
    expect(QRCode.toDataURL).not.toHaveBeenCalled();
    expect(screen.queryByRole('img', { name: /Invite QR/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy invite link/ })).toBeDisabled();
  });

  test('a failed load leaves the QR unrendered rather than showing a placeholder code', async () => {
    vi.mocked(referralsApi.get).mockResolvedValue({ ok: false, error: 'Referral stats unavailable' } as never);
    render(<Referrals />);

    await screen.findByText('Referral stats unavailable');
    expect(QRCode.toDataURL).not.toHaveBeenCalled();
  });

  test('referral history shows rewarded and pending referrals from the server', async () => {
    vi.mocked(referralsApi.get).mockResolvedValue({ ok: true, data: STATS } as never);
    vi.mocked(referralsApi.getHistory).mockResolvedValue({
      ok: true,
      data: [
        { id: 'a', username: 'alice', joinedAt: '2026-12-10T00:00:00.000Z', kycVerified: true, status: 'rewarded', reward: 10, currency: 'MLPTS' },
        { id: 'b', username: null, joinedAt: '2026-12-08T00:00:00.000Z', kycVerified: false, status: 'pending_kyc', reward: 0, currency: 'MLPTS' },
      ],
    } as never);
    render(<Referrals />);

    expect(await screen.findByText('alice')).toBeInTheDocument();
    expect(screen.getByText('+10 MLPTS')).toBeInTheDocument();
    expect(screen.getByText('Mallchain user')).toBeInTheDocument();
    expect(screen.getByText('Pending KYC')).toBeInTheDocument();
  });
});
