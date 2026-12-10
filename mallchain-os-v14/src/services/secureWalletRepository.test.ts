import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WalletSecrets } from '../store/store';

vi.mock('./secureStorage', () => ({
  secureStorage: {
    getItem: vi.fn(),
    setItem: vi.fn(),
    removeItem: vi.fn(),
  },
}));

import { secureStorage } from './secureStorage';
import {
  SECURE_WALLET_STORAGE_KEY,
  clearSecureWalletEnvelope,
  loadSecureWalletEnvelope,
  saveSecureWalletEnvelope,
} from './secureWalletRepository';

const secrets: WalletSecrets = {
  pinEncryptedMnemonic: 'encrypted.salt.iv',
  pinHash: '$2b$10$verifier',
  secretMode: 'cipher',
  credentials: {
    pin: { hash: '$2b$10$pinverifier', encryptedMnemonic: 'encrypted.salt.iv' },
    cipher: { hash: '$2b$10$cipherverifier', encryptedMnemonic: 'encrypted.salt.iv' },
  },
  protectionVersion: 1,
  activeProtectionMethod: 'cipher',
};

const getItem = vi.mocked(secureStorage.getItem);
const setItem = vi.mocked(secureStorage.setItem);
const removeItem = vi.mocked(secureStorage.removeItem);

beforeEach(() => {
  vi.clearAllMocks();
  setItem.mockResolvedValue(undefined);
  removeItem.mockResolvedValue(undefined);
});

describe('secure wallet repository', () => {
  it('returns no envelope when the OS keychain has no entry', async () => {
    getItem.mockResolvedValue(null);

    await expect(loadSecureWalletEnvelope()).resolves.toBeNull();
    expect(getItem).toHaveBeenCalledWith(SECURE_WALLET_STORAGE_KEY);
  });

  it('round-trips only the versioned encrypted credential envelope', async () => {
    getItem.mockResolvedValue(JSON.stringify({
      version: 1,
      address: 'mall1synthetic',
      accountId: 'account-1',
      secrets,
    }));

    await expect(loadSecureWalletEnvelope()).resolves.toEqual({
      version: 1,
      address: 'mall1synthetic',
      accountId: 'account-1',
      secrets,
    });

    await saveSecureWalletEnvelope('mall1synthetic', 'account-1', secrets);
    const [key, raw] = setItem.mock.calls[0];
    expect(key).toBe(SECURE_WALLET_STORAGE_KEY);
    expect(JSON.parse(raw)).toEqual({ version: 1, address: 'mall1synthetic', accountId: 'account-1', secrets });
    expect(raw).not.toContain('mnemonic');
  });

  it.each([
    ['malformed JSON', '{'],
    ['unsupported version', JSON.stringify({ version: 2 })],
    ['missing account', JSON.stringify({ version: 1, address: 'mall1synthetic', secrets })],
    ['plaintext credential payload', JSON.stringify({ version: 1, address: 'mall1synthetic', accountId: 'a', secrets: { mnemonic: 'secret words' } })],
    ['missing verifier', JSON.stringify({ version: 1, address: 'mall1synthetic', accountId: 'a', secrets: { pinEncryptedMnemonic: 'cipher' } })],
    ['invalid method credential', JSON.stringify({
      version: 1,
      address: 'mall1synthetic',
      accountId: 'a',
      secrets: { ...secrets, credentials: { pin: { hash: 7, encryptedMnemonic: 'cipher' } } },
    })],
  ])('fails closed for %s', async (_label, raw) => {
    getItem.mockResolvedValue(raw);

    await expect(loadSecureWalletEnvelope()).rejects.toThrow();
  });

  it('refuses to write an empty wallet and propagates keychain failures', async () => {
    await expect(saveSecureWalletEnvelope('', 'account-1', secrets)).rejects.toThrow(/empty/i);
    await expect(saveSecureWalletEnvelope('mall1synthetic', 'account-1', { ...secrets, pinEncryptedMnemonic: '' })).rejects.toThrow(/empty/i);
    expect(setItem).not.toHaveBeenCalled();

    setItem.mockRejectedValue(new Error('Keychain locked'));
    await expect(saveSecureWalletEnvelope('mall1synthetic', 'account-1', secrets)).rejects.toThrow('Keychain locked');
  });

  it('does not report a successful clear when the OS refuses removal', async () => {
    removeItem.mockRejectedValue(new Error('Keychain locked'));

    await expect(clearSecureWalletEnvelope()).rejects.toThrow('Keychain locked');
    expect(removeItem).toHaveBeenCalledWith(SECURE_WALLET_STORAGE_KEY);
  });
});
