import type { WalletSecrets } from '../store/store';
import { secureStorage } from './secureStorage';
import type { SecureWalletEnvelope } from './secureWalletBootstrap';

export const SECURE_WALLET_STORAGE_KEY = 'mallchain.wallet-protection.v1';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEnvelope(raw: string): SecureWalletEnvelope {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || value.version !== 1) throw new Error('Unsupported secure-wallet envelope.');
  if (typeof value.address !== 'string' || !value.address) throw new Error('Secure-wallet envelope has no address.');
  if (typeof value.accountId !== 'string') throw new Error('Secure-wallet envelope has no account identity.');
  if (!isRecord(value.secrets)) throw new Error('Secure-wallet envelope has no credential payload.');

  const secrets = value.secrets;
  if (typeof secrets.pinEncryptedMnemonic !== 'string' || !secrets.pinEncryptedMnemonic) {
    throw new Error('Secure-wallet envelope has no encrypted mnemonic.');
  }
  if (typeof secrets.pinHash !== 'string' || !secrets.pinHash) {
    throw new Error('Secure-wallet envelope has no verifier.');
  }
  if (!isRecord(secrets.credentials)) throw new Error('Secure-wallet envelope has no method credentials.');

  const credentials: WalletSecrets['credentials'] = {};
  for (const method of ['pin', 'cipher'] as const) {
    const candidate = secrets.credentials[method];
    if (candidate === undefined) continue;
    if (!isRecord(candidate)
        || typeof candidate.hash !== 'string'
        || typeof candidate.encryptedMnemonic !== 'string') {
      throw new Error('Secure-wallet envelope contains an invalid credential.');
    }
    credentials[method] = { hash: candidate.hash, encryptedMnemonic: candidate.encryptedMnemonic };
  }

  return {
    version: 1,
    address: value.address,
    accountId: value.accountId,
    secrets: {
      pinEncryptedMnemonic: secrets.pinEncryptedMnemonic,
      pinHash: secrets.pinHash,
      secretMode: secrets.secretMode === 'cipher' ? 'cipher' : '',
      credentials,
      protectionVersion: typeof secrets.protectionVersion === 'number' ? secrets.protectionVersion : 0,
      activeProtectionMethod: secrets.activeProtectionMethod === 'pin' || secrets.activeProtectionMethod === 'cipher'
        ? secrets.activeProtectionMethod
        : '',
    },
  };
}

export async function loadSecureWalletEnvelope(): Promise<SecureWalletEnvelope | null> {
  const raw = await secureStorage.getItem(SECURE_WALLET_STORAGE_KEY);
  return raw ? parseEnvelope(raw) : null;
}

export async function saveSecureWalletEnvelope(
  address: string,
  accountId: string,
  secrets: WalletSecrets,
): Promise<void> {
  if (!address || !secrets.pinEncryptedMnemonic) throw new Error('Refusing to save an empty secure-wallet envelope.');
  const envelope: SecureWalletEnvelope = { version: 1, address, accountId, secrets };
  await secureStorage.setItem(SECURE_WALLET_STORAGE_KEY, JSON.stringify(envelope));
}

export async function clearSecureWalletEnvelope(): Promise<void> {
  await secureStorage.removeItem(SECURE_WALLET_STORAGE_KEY);
}
