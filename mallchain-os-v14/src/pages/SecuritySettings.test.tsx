import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SecuritySettings } from './SecuritySettings';
import { toastBus } from '../components/ui';
import { settingsApi, type UserSettingsData } from '../services/settingsApi';
import { store, type WalletProtectionMethod } from '../store/store';
import { saveWalletCredential } from '../features/wallet/credentialSave';
import { decryptMnemonic, validatePinFormat, verifyPin } from '../services/security';

// Everything on this page except the settings round trips belongs to another
// suite (CipherWall, vault recovery, key export, sessions).
vi.mock('../components/PrivateKeyExport', () => ({ default: () => <div data-testid="stub-export" /> }));
vi.mock('../components/CipherWall', () => ({
  CipherWall: ({ onSubmit, actionLabel }: { onSubmit: (secret: string) => void; actionLabel?: string }) => (
    <button type="button" data-testid="stub-cipher" onClick={() => onSubmit('riverstone19')}>{actionLabel || 'Unlock'}</button>
  ),
  CipherSetup: ({ onSubmit }: { onSubmit: (cipher: string) => void }) => (
    <button type="button" data-testid="stub-cipher-setup" onClick={() => onSubmit('newcipher')}>Engrave test cipher</button>
  ),
}));
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,x') } }));
vi.mock('../services/security', () => ({
  verifyPin: vi.fn(),
  decryptMnemonic: vi.fn(),
  validatePinFormat: vi.fn(),
}));
vi.mock('../features/wallet/credentialSave', () => ({ saveWalletCredential: vi.fn(async () => ({ ok: true })) }));
vi.mock('../services/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/auth')>();
  return { ...actual, authService: { signOutEverywhere: vi.fn(), getMe: vi.fn() } };
});
vi.mock('../services/mnemonicAccess', () => ({ requestMnemonic: vi.fn(async () => null) }));
// The page lists passkeys on mount (added with passkey sign-in). Left unmocked,
// that GET /api/webauthn/credentials runs against happy-dom's fetch, fails, and
// api.ts raises its global "Unable to connect" toast — which lands after any
// toast these tests are asserting on. Passkey UI has its own suites; here the
// list is simply empty.
vi.mock('../services/webauthnApi', () => ({
  passkeysSupported: () => false,
  webauthnApi: {
    listPasskeys: vi.fn(async () => ({ ok: true, data: [] })),
    registerPasskey: vi.fn(),
    deletePasskey: vi.fn(),
  },
}));
vi.mock('../services/vaultRecovery', () => ({
  getStatus: vi.fn(async () => ({ found: false })),
  setupKeyRecovery: vi.fn(),
  confirmKeyRecovery: vi.fn(),
  testRecovery: vi.fn(),
  disableKeyRecovery: vi.fn(),
}));
vi.mock('../services/settingsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/settingsApi')>();
  return { ...actual, settingsApi: { get: vi.fn(), update: vi.fn(), reset: vi.fn() } };
});

const readSettings = vi.mocked(settingsApi.get);
const update = vi.mocked(settingsApi.update);
const saveCredential = vi.mocked(saveWalletCredential);
const verify = vi.mocked(verifyPin);
const decrypt = vi.mocked(decryptMnemonic);
const validPin = vi.mocked(validatePinFormat);

function settingsDoc(security: Partial<UserSettingsData['security']> = {}): UserSettingsData {
  const channel = { transactions: true, campaigns: false, governance: false, marketing: false, security: true, badgeAlerts: false };
  return {
    prefs: { accent: 'gold', currency: 'USD', lang: 'EN', theme: 'dark' },
    notifications: { email: { ...channel }, push: { ...channel }, sms: { ...channel }, whatsapp: { ...channel }, frequency: 'daily' },
    contactInfo: { phoneNumber: '+254712345678', phoneVerified: true, phoneVerifiedAt: null, whatsappOptIn: false, whatsappOptInAt: null, emailVerified: true, emailVerifiedAt: null },
    privacy: { publicProfile: false, showBalances: false, allowDiscoverability: false, searchIndexing: false, dataSharing: false, shareActivity: false, publicTransactions: false, personalizedAds: false },
    security: {
      twoFactorEnabled: false, biometricEnabled: false, sessionTimeout: 15, require2faForWithdrawals: false,
      hideBalanceByDefault: false, allowScreenshot: false, loginAlerts: true, withdrawalAlerts: true,
      ...security,
    },
    ui: { compactMode: false, animationsEnabled: true, fontSize: 'medium', sidebarCollapsed: false },
    experimental: { devMode: false, testnet: false, betaFeatures: false },
    createdAt: '', updatedAt: '',
  } as UserSettingsData;
}

const toasts: string[] = [];
const PHRASE = 'scheme menu ridge verify spoon insane unable crouch craft danger file myth yoke browse van obvious purse ridge fog cruise zebra rhythm hat crouch';
const hearToast = (t: { text: string }) => { toasts.push(t.text); };

function seedDualCredentialWallet() {
  const w = store.state.wallet;
  w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
  w.mnemonic = '';
  w.pinHash = '$2b$10$activepin';
  w.pinEncryptedMnemonic = 'pin.salt.cipher';
  w.secretMode = '';
  w.credentials = {
    pin: { hash: '$2b$10$activepin', encryptedMnemonic: 'pin.salt.cipher' },
    cipher: { hash: '$2b$10$cipherhash', encryptedMnemonic: 'cipher.salt.cipher' },
  };
  w.activeProtectionMethod = 'pin';
  w.protectionVersion = 2;
  store.commit();
  verify.mockImplementation(async (_secret, hash) => ({ success: true, valid: hash === '$2b$10$cipherhash' }));
  decrypt.mockResolvedValue({ success: true, decrypted: PHRASE });
}

const timeoutButtons = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button.timeout-btn'))
    .map((b) => `${b.textContent?.trim()}:${b.className.includes('active') ? 'on' : 'off'}`);

beforeEach(() => {
  localStorage.clear();
  store.reset();
  toasts.length = 0;
  toastBus.listeners.add(hearToast);
  readSettings.mockReset();
  update.mockReset();
  saveCredential.mockReset();
  verify.mockReset();
  decrypt.mockReset();
  validPin.mockReset();
  saveCredential.mockResolvedValue({ ok: true });
  validPin.mockReturnValue(true);
  readSettings.mockResolvedValue({ ok: true, data: settingsDoc() } as never);
  update.mockImplementation(async () => ({ ok: true, data: settingsDoc() }) as never);
});

afterEach(() => {
  toastBus.listeners.delete(hearToast);
  cleanup();
});

describe('Security Settings — wallet protection', () => {
  test('does not offer protection changes or key export without local wallet keys', async () => {
    render(<SecuritySettings />);
    await screen.findByText('Not set');

    expect((screen.getByRole('button', { name: 'Set protection' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Export Key' }) as HTMLButtonElement).disabled).toBe(true);
    expect(saveCredential).not.toHaveBeenCalled();
  });

  test('shows both enrolled methods with one active and unlocks through the matching method only once', async () => {
    seedDualCredentialWallet();
    render(<SecuritySettings />);
    await screen.findByText('PIN active');

    expect(screen.getByText('Cipher Wall')).toBeTruthy();
    expect(screen.getByText(/either enrolled method unlocks the wallet in one challenge/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Manage methods' }));
    fireEvent.click(screen.getByTestId('stub-cipher'));

    await screen.findByText('Choose the method to enroll or replace');
    expect(verify).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledWith('riverstone19', '$2b$10$activepin');
    expect(verify).toHaveBeenCalledWith('riverstone19', '$2b$10$cipherhash');
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(decrypt).toHaveBeenCalledWith('cipher.salt.cipher', 'riverstone19');

    fireEvent.click(screen.getByRole('button', { name: /PIN.*Active now/i }));
    fireEvent.change(screen.getByLabelText('New PIN'), { target: { value: '13579246' } });
    fireEvent.change(screen.getByLabelText('Confirm new PIN'), { target: { value: '13579246' } });
    fireEvent.click(screen.getByRole('button', { name: 'Replace PIN' }));

    await waitFor(() => expect(saveCredential).toHaveBeenCalledWith(
      PHRASE,
      '13579246',
      expect.objectContaining({
        method: 'pin',
        currentSecret: 'riverstone19',
        currentMethod: 'cipher',
      }),
    ));
  });

  test('enrolls an initial PIN without asking for a current secret', async () => {
    const w = store.state.wallet;
    w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
    w.mnemonic = PHRASE;
    store.commit();
    render(<SecuritySettings />);

    fireEvent.click(screen.getByRole('button', { name: 'Set protection' }));
    fireEvent.click(screen.getByRole('button', { name: /PIN.*Not enrolled · add/i }));
    fireEvent.change(screen.getByLabelText('New PIN'), { target: { value: '13579246' } });
    fireEvent.change(screen.getByLabelText('Confirm new PIN'), { target: { value: '13579246' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set PIN' }));

    await waitFor(() => expect(saveCredential).toHaveBeenCalledWith(
      PHRASE,
      '13579246',
      expect.objectContaining({ method: 'pin', currentSecret: undefined, currentMethod: undefined }),
    ));
  });

  test('retries an uncertain save with the same method, secret, and idempotency key', async () => {
    seedDualCredentialWallet();
    saveCredential
      .mockResolvedValueOnce({
        ok: false,
        stage: 'server',
        error: 'Network request failed',
        retryable: true,
        idempotencyKey: 'wallet-protection-retry-key',
      } as never)
      .mockResolvedValueOnce({ ok: true });
    render(<SecuritySettings />);

    fireEvent.click(screen.getByRole('button', { name: 'Manage methods' }));
    fireEvent.click(screen.getByTestId('stub-cipher'));
    await screen.findByText('Choose the method to enroll or replace');
    fireEvent.click(screen.getByRole('button', { name: /Cipher Wall.*Enrolled/i }));
    // An enrolled method now defaults to a one-tap activation, so open the
    // explicit replace form to exercise the uncertain-save retry path.
    fireEvent.click(screen.getByRole('button', { name: /Or replace it with a new Cipher/i }));
    fireEvent.click(screen.getByTestId('stub-cipher-setup'));

    const retry = await screen.findByRole('button', { name: 'Retry the same cipher save' });
    expect(saveCredential).toHaveBeenCalledTimes(1);
    fireEvent.click(retry);

    await waitFor(() => expect(saveCredential).toHaveBeenCalledTimes(2));
    expect(saveCredential.mock.calls[1][1]).toBe('newcipher');
    expect(saveCredential.mock.calls[1][2]).toEqual(expect.objectContaining({ idempotencyKey: 'wallet-protection-retry-key' }));
  });

  test('activates an already-enrolled method in one tap without a new secret', async () => {
    seedDualCredentialWallet();
    render(<SecuritySettings />);

    fireEvent.click(screen.getByRole('button', { name: 'Manage methods' }));
    fireEvent.click(screen.getByTestId('stub-cipher'));
    await screen.findByText('Choose the method to enroll or replace');

    // Cipher is enrolled but inactive; make it active without carving anything.
    fireEvent.click(screen.getByRole('button', { name: /Cipher Wall.*Enrolled/i }));
    fireEvent.click(screen.getByRole('button', { name: /Use my existing Cipher/i }));

    await waitFor(() => expect(saveCredential).toHaveBeenCalledWith(
      PHRASE,
      'riverstone19',
      expect.objectContaining({
        method: 'cipher',
        currentSecret: 'riverstone19',
        currentMethod: 'cipher',
        activateExisting: true,
      }),
    ));
    // No PIN form and no cipher setup were required to switch.
    expect(screen.queryByText('Engrave test cipher')).toBeNull();
  });
});

describe('Security Settings — session timeout', () => {
  test('highlights what the account actually has saved, not a built-in guess', async () => {
    readSettings.mockResolvedValue({ ok: true, data: settingsDoc({ sessionTimeout: 30 }) } as never);
    render(<SecuritySettings />);
    await waitFor(() => expect(timeoutButtons()).toContain('30m:on'));
    expect(timeoutButtons()).toContain('15m:off');
  });

  test('an account with no saved preference has Default highlighted', async () => {
    readSettings.mockResolvedValue({ ok: true, data: settingsDoc({ sessionTimeout: null }) } as never);
    render(<SecuritySettings />);
    await waitFor(() => expect(timeoutButtons()).toContain('Default:on'));
  });

  test('a refused write does not leave the refused choice highlighted', async () => {
    render(<SecuritySettings />);
    await waitFor(() => expect(timeoutButtons()).toContain('15m:on'));

    update.mockResolvedValueOnce({ ok: false, error: 'Only the account owner can change this.' } as never);
    fireEvent.click(Array.from(document.querySelectorAll<HTMLButtonElement>('button.timeout-btn')).find((b) => b.textContent?.trim() === '5m')!);

    await waitFor(() => expect(timeoutButtons()).toContain('15m:on'));
    expect(timeoutButtons()).toContain('5m:off');
    expect(toasts).toContain('Only the account owner can change this.');
  });

  test('the server answer wins over the clicked value', async () => {
    render(<SecuritySettings />);
    await waitFor(() => expect(timeoutButtons()).toContain('15m:on'));

    update.mockResolvedValueOnce({ ok: true, data: settingsDoc({ sessionTimeout: 30 }) } as never);
    fireEvent.click(Array.from(document.querySelectorAll<HTMLButtonElement>('button.timeout-btn')).find((b) => b.textContent?.trim() === '5m')!);

    await waitFor(() => expect(timeoutButtons()).toContain('30m:on'));
    expect(timeoutButtons()).toContain('5m:off');
    expect(toasts[toasts.length - 1]).toContain('30');
  });

  test('clicking before the settings document arrives sends nothing', async () => {
    let release: ((v: unknown) => void) | null = null;
    readSettings.mockReturnValue(new Promise((resolve) => { release = resolve; }) as never);
    render(<SecuritySettings />);

    const five = Array.from(document.querySelectorAll<HTMLButtonElement>('button.timeout-btn')).find((b) => b.textContent?.trim() === '5m');
    if (five) fireEvent.click(five);

    expect(update).not.toHaveBeenCalled();
    release?.({ ok: true, data: settingsDoc() });
    await waitFor(() => expect(timeoutButtons()).toContain('15m:on'));
  });
});
