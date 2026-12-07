/**
 * The save-and-prove contract in credentialSave.ts.
 *
 * A credential is not saved until the ciphertext that landed in this browser
 * has been read back and opened with the new secret, then accepted by the
 * wallet-protection protocol. These tests also cover the difficult recovery
 * case: the server accepted a change but its response was lost, so a retry must
 * reconcile the already-prepared local state with the same idempotency key.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { store, type WalletProtectionMethod } from '../../store/store';
import { api } from '../../services/api';
import { decryptMnemonic, encryptMnemonic, hashPin } from '../../services/security';
import { backfillWalletProtection, captureWalletCredentialRollback, saveWalletCredential } from './credentialSave';

vi.mock('../../services/api', () => ({
  api: {
    post: vi.fn(),
    get: vi.fn(),
  },
}));

const PHRASE = 'scheme menu ridge verify spoon insane unable crouch craft danger file myth yoke browse van obvious purse ridge fog cruise zebra rhythm hat crouch';
const OS_KEY = 'mallchain_os_v1_v14';
const post = vi.mocked(api.post);
const get = vi.mocked(api.get);

function walletFields() {
  const w = store.state.wallet;
  return {
    pinHash: w.pinHash,
    pinEncryptedMnemonic: w.pinEncryptedMnemonic,
    secretMode: w.secretMode,
    mnemonic: w.mnemonic,
    credentials: w.credentials,
    protectionVersion: w.protectionVersion,
    activeProtectionMethod: w.activeProtectionMethod,
  };
}

/** The browser saying no to localStorage is the whole failure mode; happy-dom
 * keeps `setItem` as an own property of its window's storage, so it is mocked
 * there rather than on Storage.prototype. */
function blockWrites() {
  return vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
    throw new DOMException('QuotaExceededError');
  });
}

function protectionState(methods: WalletProtectionMethod[], activeMethod: WalletProtectionMethod, protectionVersion: number) {
  return {
    ok: true as const,
    methods,
    activeMethod,
    protectionVersion,
    hasSecretSet: methods.length > 0,
  };
}

/** A small in-memory stand-in for the server's method/version state. */
function installProtectionServer() {
  let methods = new Set<WalletProtectionMethod>();
  let version = 0;
  post.mockImplementation(async (path, body) => {
    const request = body as Record<string, unknown>;
    if (path === '/api/wallet/pin/set-pin') {
      methods = new Set([request.method as WalletProtectionMethod]);
      version = 1;
      return { ok: true, data: protectionState([...methods], request.method as WalletProtectionMethod, version) };
    }
    if (path === '/api/wallet/pin/rotate') {
      methods.add(request.newMethod as WalletProtectionMethod);
      version = Number(request.expectedVersion) + 1;
      return { ok: true, data: protectionState([...methods], request.newMethod as WalletProtectionMethod, version) };
    }
    throw new Error(`Unexpected wallet-protection path: ${path}`);
  });
  return {
    state: () => ({ methods: [...methods], version }),
  };
}

describe('saveWalletCredential', () => {
  beforeEach(() => {
    localStorage.clear();
    store.reset();
    post.mockReset();
    get.mockReset();
    installProtectionServer();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('persists a ciphertext that the new secret actually unlocks', async () => {
    const saved = await saveWalletCredential(PHRASE, 'riverstone19');
    expect(saved).toEqual({ ok: true });

    const onDisk = store.readPersistedWalletSecrets();
    expect(onDisk?.pinEncryptedMnemonic).toBe(store.state.wallet.pinEncryptedMnemonic);
    expect(onDisk?.secretMode).toBe('cipher');
    expect(onDisk?.credentials?.cipher?.encryptedMnemonic).toBe(store.state.wallet.pinEncryptedMnemonic);

    const unlocked = await decryptMnemonic(onDisk!.pinEncryptedMnemonic, 'riverstone19');
    expect(unlocked.decrypted).toBe(PHRASE);
  });

  it('restores the previous credential and persisted state after a final wallet link fails', async () => {
    expect(await saveWalletCredential(PHRASE, 'riverstone19')).toEqual({ ok: true });
    const before = walletFields();
    const rollback = captureWalletCredentialRollback();

    expect(await saveWalletCredential(PHRASE, '13579246', {
      method: 'pin',
      currentSecret: 'riverstone19',
      currentMethod: 'cipher',
    })).toEqual({ ok: true });
    expect(store.getEnrolledWalletMethods()).toEqual(['pin', 'cipher']);

    expect(await rollback()).toBe(true);
    expect(walletFields()).toEqual(before);
    expect(store.getEnrolledWalletMethods()).toEqual(['cipher']);
    expect(store.readPersistedWalletSecrets()?.credentials?.cipher?.hash).toBe(before.credentials.cipher?.hash);
    expect(store.readPersistedWalletSecrets()?.credentials?.pin).toBeUndefined();
  });

  it('does not resurrect a disconnected wallet during rollback', async () => {
    expect(await saveWalletCredential(PHRASE, 'riverstone19')).toEqual({ ok: true });
    const rollback = captureWalletCredentialRollback();
    store.disconnectWallet();
    store.state.wallet.pinEncryptedMnemonic = '';

    expect(await rollback()).toBe(true);
    expect(store.isWalletDisconnected()).toBe(true);
    expect(store.state.wallet.pinEncryptedMnemonic).toBe('');
    expect(store.state.wallet.credentials).toEqual({});
  });

  it('rolls back and says so when the browser refuses the write', async () => {
    const before = walletFields();
    const setItem = blockWrites();

    const saved = await saveWalletCredential(PHRASE, '4819');
    setItem.mockRestore();

    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.stage).toBe('persist');
    expect(walletFields()).toEqual(before);
    expect(store.readPersistedWalletSecrets()).toBeNull();
  });

  it('rejects a secret no unlock path would accept, before touching anything', async () => {
    const before = walletFields();
    expect((await saveWalletCredential(PHRASE, 'wi')).ok).toBe(false);
    expect((await saveWalletCredential(PHRASE, '123456')).ok).toBe(false);
    expect(walletFields()).toEqual(before);
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses to report success when a second tab overwrote the copy', async () => {
    const realSet = localStorage.setItem.bind(localStorage);
    let first = true;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === OS_KEY && first) {
        first = false;
        return realSet(key, JSON.stringify({ version: 14, wallet: { pinEncryptedMnemonic: 'other.salt.iv', pinHash: '$2b$other', secretMode: 'cipher' } }));
      }
      return realSet(key, value);
    });

    const saved = await saveWalletCredential(PHRASE, 'northglass7');
    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.stage).toBe('persist');
    expect(store.state.wallet.pinEncryptedMnemonic).toBe('');
  });

  it('keeps a digits-only secret in the legacy PIN mode, not the cipher mode', async () => {
    const saved = await saveWalletCredential(PHRASE, '13579246');
    expect(saved).toEqual({ ok: true });
    expect(store.state.wallet.secretMode).toBe('');
    expect(store.readPersistedWalletSecrets()?.secretMode).toBe('');
    expect(store.getEnrolledWalletMethods()).toEqual(['pin']);
    const unlocked = await decryptMnemonic(store.state.wallet.pinEncryptedMnemonic, '13579246');
    expect(unlocked.decrypted).toBe(PHRASE);
  });

  it('clears the legacy plaintext mnemonic only once the new copy is proven', async () => {
    store.state.wallet.mnemonic = PHRASE;
    const setItem = blockWrites();
    const failed = await saveWalletCredential(PHRASE, '13579246');
    expect(failed.ok).toBe(false);
    expect(store.state.wallet.mnemonic).toBe(PHRASE);
    setItem.mockRestore();

    const ok = await saveWalletCredential(PHRASE, '13579246');
    expect(ok.ok).toBe(true);
    expect(store.state.wallet.mnemonic).toBe('');
  });

  it('will not secure an empty phrase', async () => {
    const saved = await saveWalletCredential('   ', '13579246');
    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.stage).toBe('phrase');
  });

  it('requires current-secret proof before replacing or adding a method', async () => {
    expect(await saveWalletCredential(PHRASE, 'riverstone19')).toEqual({ ok: true });
    const before = walletFields();
    post.mockClear();

    const saved = await saveWalletCredential(PHRASE, '13579246');
    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.stage).toBe('proof');
    expect(walletFields()).toEqual(before);
    expect(post).not.toHaveBeenCalled();
  });

  it('retains both credentials, makes only the new one active, and proves each independently', async () => {
    expect(await saveWalletCredential(PHRASE, 'riverstone19')).toEqual({ ok: true });
    const cipherHash = store.getWalletCredential('cipher')!.hash;

    const saved = await saveWalletCredential(PHRASE, '13579246', {
      method: 'pin',
      currentSecret: 'riverstone19',
      currentMethod: 'cipher',
    });
    expect(saved).toEqual({ ok: true });
    expect(store.getEnrolledWalletMethods()).toEqual(['pin', 'cipher']);
    expect(store.getActiveWalletMethod()).toBe('pin');
    expect(store.getWalletCredential('cipher')!.hash).toBe(cipherHash);
    expect(store.state.wallet.protectionVersion).toBe(2);
    expect(store.readPersistedWalletSecrets()?.credentials?.cipher?.hash).toBe(cipherHash);
    expect((await decryptMnemonic(store.getWalletCredential('pin')!.encryptedMnemonic, '13579246')).decrypted).toBe(PHRASE);
    expect((await decryptMnemonic(store.getWalletCredential('cipher')!.encryptedMnemonic, 'riverstone19')).decrypted).toBe(PHRASE);

    expect(post).toHaveBeenLastCalledWith('/api/wallet/pin/rotate', expect.objectContaining({
      currentSecret: 'riverstone19',
      currentMethod: 'cipher',
      newMethod: 'pin',
      expectedVersion: 1,
    }));
  });

  it('activates an already-enrolled method without deriving a new secret', async () => {
    expect(await saveWalletCredential(PHRASE, 'riverstone19')).toEqual({ ok: true });
    const cipherHash = store.getWalletCredential('cipher')!.hash;
    const cipherCiphertext = store.getWalletCredential('cipher')!.encryptedMnemonic;
    expect(await saveWalletCredential(PHRASE, '13579246', { method: 'pin', currentSecret: 'riverstone19', currentMethod: 'cipher' })).toEqual({ ok: true });
    expect(store.getActiveWalletMethod()).toBe('pin');

    // Prove the active PIN, then make the already-enrolled cipher active with its
    // EXISTING hash — no fresh cipher is carved and nothing is re-encrypted.
    const activated = await saveWalletCredential(PHRASE, '13579246', {
      method: 'cipher',
      currentSecret: '13579246',
      currentMethod: 'pin',
      activateExisting: true,
    });
    expect(activated).toEqual({ ok: true });
    expect(store.getActiveWalletMethod()).toBe('cipher');
    expect(store.getEnrolledWalletMethods()).toEqual(['pin', 'cipher']);
    expect(store.getWalletCredential('cipher')!.hash).toBe(cipherHash);
    expect(store.getWalletCredential('cipher')!.encryptedMnemonic).toBe(cipherCiphertext);
    expect(post).toHaveBeenLastCalledWith('/api/wallet/pin/rotate', expect.objectContaining({
      currentSecret: '13579246',
      currentMethod: 'pin',
      newMethod: 'cipher',
      newPinHash: cipherHash,
    }));
  });

  it('refuses to activate a method this device has not enrolled', async () => {
    expect(await saveWalletCredential(PHRASE, 'riverstone19')).toEqual({ ok: true });
    const before = walletFields();
    const result = await saveWalletCredential(PHRASE, 'riverstone19', {
      method: 'pin',
      currentSecret: 'riverstone19',
      currentMethod: 'cipher',
      activateExisting: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe('proof');
    expect(walletFields()).toEqual(before);
  });

  it('rolls back a server-rejected rotation without losing the existing credential', async () => {
    expect(await saveWalletCredential(PHRASE, 'riverstone19')).toEqual({ ok: true });
    const before = walletFields();
    post.mockResolvedValueOnce({ ok: false, code: 409, serverCode: 'version_conflict', error: 'stale version' });

    const saved = await saveWalletCredential(PHRASE, '13579246', {
      currentSecret: 'riverstone19',
      currentMethod: 'cipher',
    });
    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.serverCode).toBe('version_conflict');
    expect(walletFields()).toEqual(before);
    expect(store.getEnrolledWalletMethods()).toEqual(['cipher']);
  });

  it('normalizes a legacy local credential and rotates it through the proofed endpoint', async () => {
    const hash = await hashPin('riverstone19');
    const encrypted = await encryptMnemonic(PHRASE, 'riverstone19');
    const w = store.state.wallet;
    w.mnemonic = PHRASE;
    w.pinHash = hash.hash!;
    w.pinEncryptedMnemonic = encrypted.encrypted!;
    w.secretMode = 'cipher';
    store.commit();

    const saved = await saveWalletCredential(PHRASE, '13579246', {
      currentSecret: 'riverstone19',
      currentMethod: 'cipher',
    });
    expect(saved).toEqual({ ok: true });
    expect(store.getEnrolledWalletMethods()).toEqual(['pin', 'cipher']);
    expect(store.getWalletCredential('cipher')!.hash).toBe(hash.hash);
    expect(post).toHaveBeenCalledWith('/api/wallet/pin/rotate', expect.objectContaining({
      currentMethod: 'cipher',
      newMethod: 'pin',
      expectedVersion: 0,
    }));
  });

  it('retries an uncertain network result with the identical hash, ciphertext, and operation key', async () => {
    post.mockResolvedValueOnce({ ok: false, code: undefined, error: 'Network request failed' });
    const first = await saveWalletCredential(PHRASE, 'riverstone19');
    expect(first.ok).toBe(false);
    if (first.ok) throw new Error('expected a retryable failure');
    expect(first.retryable).toBe(true);
    expect(first.idempotencyKey).toBeTruthy();
    const firstBody = post.mock.calls[0][1] as Record<string, unknown>;

    const second = await saveWalletCredential(PHRASE, 'riverstone19', { idempotencyKey: first.idempotencyKey });
    expect(second).toEqual({ ok: true });
    const secondBody = post.mock.calls[1][1] as Record<string, unknown>;
    expect(secondBody).toEqual(firstBody);
    expect(secondBody.pinHash).toBe(firstBody.pinHash);
    expect(store.state.wallet.protectionVersion).toBe(1);
  });

  it('reconciles a lost success response even though the prepared local version is already present', async () => {
    let calls = 0;
    post.mockImplementation(async (path, body) => {
      calls += 1;
      const request = body as Record<string, unknown>;
      if (calls === 1) {
        // The server accepted the enrollment, but the client could not verify
        // the response shape. Local state remains at version 1.
        return { ok: true, data: { ok: true } };
      }
      return { ok: true, data: protectionState([request.method as WalletProtectionMethod], request.method as WalletProtectionMethod, 1) };
    });

    const first = await saveWalletCredential(PHRASE, 'riverstone19');
    expect(first.ok).toBe(false);
    if (first.ok) throw new Error('expected an uncertain response');
    expect(first.retryable).toBe(true);
    expect(store.state.wallet.protectionVersion).toBe(1);
    expect(store.getEnrolledWalletMethods()).toEqual(['cipher']);

    const second = await saveWalletCredential(PHRASE, 'riverstone19', { idempotencyKey: first.idempotencyKey });
    expect(second).toEqual({ ok: true });
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
  });

  it('rejects reuse of a retry key with a different secret', async () => {
    post.mockResolvedValueOnce({ ok: false, code: undefined, error: 'Network request failed' });
    const first = await saveWalletCredential(PHRASE, 'riverstone19');
    if (first.ok) throw new Error('expected a retryable failure');

    const second = await saveWalletCredential(PHRASE, 'northglass7', { idempotencyKey: first.idempotencyKey });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.stage).toBe('unlock');
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('backfillWalletProtection', () => {
  beforeEach(() => {
    localStorage.clear();
    store.reset();
    post.mockReset();
    get.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('enrolls a legacy hash before adding the second local method', async () => {
    const pinHash = await hashPin('riverstone19');
    const cipherHash = await hashPin('13579246');
    const pinEncrypted = await encryptMnemonic(PHRASE, 'riverstone19');
    const cipherEncrypted = await encryptMnemonic(PHRASE, '13579246');
    const w = store.state.wallet;
    w.credentials = {
      cipher: { hash: pinHash.hash!, encryptedMnemonic: pinEncrypted.encrypted! },
      pin: { hash: cipherHash.hash!, encryptedMnemonic: cipherEncrypted.encrypted! },
    };
    w.pinHash = pinHash.hash!;
    w.pinEncryptedMnemonic = pinEncrypted.encrypted!;
    w.secretMode = 'cipher';
    w.activeProtectionMethod = 'cipher';
    store.commit();

    get.mockResolvedValue({ ok: true, data: { hasSecretSet: false, methods: [], protectionVersion: 0 } });
    post
      .mockResolvedValueOnce({ ok: true, data: protectionState(['cipher'], 'cipher', 1) })
      .mockResolvedValueOnce({ ok: true, data: protectionState(['cipher', 'pin'], 'pin', 2) });

    await backfillWalletProtection('riverstone19', 'cipher');

    expect(post.mock.calls[0][0]).toBe('/api/wallet/pin/set-pin');
    expect(post.mock.calls[0][1]).toEqual(expect.objectContaining({ method: 'cipher', pinHash: pinHash.hash, expectedVersion: 0 }));
    expect(post.mock.calls[1][0]).toBe('/api/wallet/pin/rotate');
    expect(post.mock.calls[1][1]).toEqual(expect.objectContaining({ currentMethod: 'cipher', newMethod: 'pin', newPinHash: cipherHash.hash, expectedVersion: 1 }));
    expect(store.state.wallet.protectionVersion).toBe(2);
  });
});
