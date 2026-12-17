import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import TrustPassport from './TrustPassport';
import { store } from '../../store/store';
import { trustPassportApi, type TrustClaims } from '../../services/trustPassportApi';

vi.mock('../../services/trustPassportApi', () => ({
  trustPassportApi: {
    me: vi.fn(),
    share: vi.fn(),
    revoke: vi.fn(),
    public: vi.fn(),
  },
}));

const CLAIMS: TrustClaims = {
  verifiedKyc: true,
  kycLevel: 2,
  accountAgeDays: 45,
  tasksCompleted: 7,
  badgeCount: 1,
  reviewer: { active: true, reputation: 80, votes: 12, approvalRate: 91 },
  fraudStatusClear: true,
  trustScore: 82,
  scoreBasis: 'KYC 30 + badge 15 + completed tasks up to 20 + reviewer reputation up to 25 + clean fraud status 10',
};

beforeEach(() => {
  store.reset();
  store.state.user.authed = true;
  store.state.user.id = 'u1';
  store.commit();
  vi.mocked(trustPassportApi.me).mockReset();
  vi.mocked(trustPassportApi.share).mockReset();
  vi.mocked(trustPassportApi.revoke).mockReset();
  vi.mocked(trustPassportApi.public).mockReset();
});

describe('TrustPassport', () => {
  test('shows the live aggregate score and can mint then revoke a share link', async () => {
    vi.mocked(trustPassportApi.me).mockResolvedValue({
      ok: true,
      data: { claims: CLAIMS, sharePath: null, views: 0, sharedAt: null },
    });
    vi.mocked(trustPassportApi.share).mockResolvedValue({
      ok: true,
      data: { success: true, token: 'SHARETOKEN123456', sharePath: '/trust/SHARETOKEN123456', sharedAt: new Date().toISOString() },
    });
    vi.mocked(trustPassportApi.revoke).mockResolvedValue({ ok: true, data: { success: true, revoked: true } });
    render(<TrustPassport navigate={vi.fn()} />);

    expect(await screen.findByText('82')).toBeInTheDocument();
    expect(screen.getByText(/KYC verified/i)).toBeInTheDocument();
    expect(screen.getByText(/Not a reviewer|80\/100 reputation/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Create share link/i }));
    await waitFor(() => expect(trustPassportApi.share).toHaveBeenCalled());
    expect(await screen.findByText(/\/trust\/SHARETOKEN123456$/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Revoke link/i }));
    await waitFor(() => expect(trustPassportApi.revoke).toHaveBeenCalled());
    expect(await screen.findByText(/No active share link/i)).toBeInTheDocument();
  });

  test('a public token renders aggregate claims without requiring a session', async () => {
    store.state.user.authed = false;
    store.commit();
    vi.mocked(trustPassportApi.public).mockResolvedValue({
      ok: true,
      data: {
        passport: {
          ...CLAIMS,
          sharedAt: new Date().toISOString(),
          views: 5,
          scope: 'Aggregate standing only — no name, email, wallet address or account id is included.',
        },
      },
    });
    render(<TrustPassport navigate={vi.fn()} token="SHARETOKEN123456" />);

    expect(await screen.findByText('82')).toBeInTheDocument();
    expect(screen.getByText(/Aggregate standing only/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Create share link/i })).not.toBeInTheDocument();
    expect(trustPassportApi.me).not.toHaveBeenCalled();
  });

  test('a revoked or unknown token shows a clear not-found state', async () => {
    vi.mocked(trustPassportApi.public).mockResolvedValue({
      ok: false,
      error: 'Passport not found or revoked',
      code: 404,
    });
    render(<TrustPassport navigate={vi.fn()} token="MISSINGTOKEN12345" />);
    expect(await screen.findByText(/not found or revoked/i)).toBeInTheDocument();
  });
});
