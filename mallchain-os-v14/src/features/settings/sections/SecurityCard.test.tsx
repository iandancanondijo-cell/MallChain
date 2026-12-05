import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SecurityCard } from './SecurityCard';
import type { SettingsData } from '../hooks/useSettingsData';

const { qrToDataURL, setup2fa } = vi.hoisted(() => ({
  qrToDataURL: vi.fn(),
  setup2fa: vi.fn(),
}));

vi.mock('qrcode', () => ({ default: { toDataURL: qrToDataURL } }));
vi.mock('../../../services/settingsApi', () => ({
  settingsApi: { setup2fa, enable2fa: vi.fn(), disable2fa: vi.fn(), changePassword: vi.fn() },
}));

const OTPAUTH = 'otpauth://totp/Mallchain:ada?secret=JBSWY3DPEHPK3PXP&issuer=Mallchain';

function makeData(): SettingsData {
  return {
    loading: false,
    loadedOnce: true,
    gaps: [],
    reload: vi.fn(async () => {}),
    profile: null,
    settings: { security: { twoFactorEnabled: false } },
    kyc: null,
    contact: null,
    sessionPolicy: null,
    has: () => true,
    setContact: () => {},
    save: vi.fn(),
  } as unknown as SettingsData;
}

beforeEach(() => {
  vi.clearAllMocks();
  qrToDataURL.mockResolvedValue('data:image/png;base64,QRX');
});

afterEach(cleanup);

describe('SecurityCard 2FA enrollment', () => {
  test('opens on a scannable QR and switches to the manual key', async () => {
    setup2fa.mockResolvedValue({ ok: true, data: { secret: 'JBSWY3DPEHPK3PXP', otpauthUrl: OTPAUTH } });
    render(<SecurityCard data={makeData()} onOpenSecurityPage={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: /set up 2fa/i }));

    const img = await screen.findByAltText(/qr code/i);
    expect(img.getAttribute('src')).toBe('data:image/png;base64,QRX');
    expect(qrToDataURL).toHaveBeenCalledWith(OTPAUTH, { width: 220, margin: 1 });

    const qrButton = screen.getByRole('button', { name: /scan qr code/i });
    const manualButton = screen.getByRole('button', { name: /enter key manually/i });
    expect(qrButton).toHaveAttribute('aria-pressed', 'true');
    expect(manualButton).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(manualButton);
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeInTheDocument();
    expect(screen.queryByAltText(/qr code/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /enter key manually/i })).toHaveAttribute('aria-pressed', 'true');
  });

  test('falls back to the manual key when the QR cannot be generated', async () => {
    qrToDataURL.mockRejectedValueOnce(new Error('cannot render'));
    setup2fa.mockResolvedValue({ ok: true, data: { secret: 'FALLBACKSECRET', otpauthUrl: 'otpauth://totp/x' } });
    render(<SecurityCard data={makeData()} onOpenSecurityPage={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: /set up 2fa/i }));

    expect(await screen.findByText('FALLBACKSECRET')).toBeInTheDocument();
    expect(screen.getByText(/could not be generated/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /scan qr code/i })).not.toBeInTheDocument();
  });
});
