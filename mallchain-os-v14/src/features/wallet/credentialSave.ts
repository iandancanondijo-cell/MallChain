/**
 * The single path that writes a wallet's key material under a secret.
 *
 * A credential is not considered saved until the ciphertext that landed in
 * this browser has been read back and opened with the new secret. The server
 * hash is then enrolled through the wallet-protection protocol:
 *
 *   - no enrolled method  -> POST /set-pin (initial enrollment only)
 *   - any enrolled method -> POST /rotate with proof of the current secret
 *
 * Rotation is prepared locally first so a server rejection can roll the browser
 * back. Retryable network/5xx failures return the operation's idempotency key;
 * the prepared bcrypt hash and ciphertext are kept in memory so a retry sends
 * the exact same request fingerprint instead of deriving a new bcrypt hash.
 */
import { store, type StoredWalletCredential, type WalletProtectionMethod } from '../../store/store';
import { api } from '../../services/api';
import { decryptMnemonic, encryptMnemonic, hashPin, validateWalletSecret } from '../../services/security';

export type CredentialStage = 'phrase' | 'format' | 'proof' | 'hash' | 'encrypt' | 'persist' | 'unlock' | 'server';
export type CredentialSaveResult =
  | { ok: true }
  | {
      ok: false;
      stage: CredentialStage;
      error: string;
      serverCode?: string;
      /** Present for an uncertain network/5xx outcome. Reuse it with the same secret to retry safely. */
      idempotencyKey?: string;
      retryable?: boolean;
    };

export interface WalletCredentialSaveOptions {
  /** Target method. Inferred from the secret when omitted. Required when activating. */
  method?: WalletProtectionMethod;
  /** Required whenever this device already has an enrolled credential. */
  currentSecret?: string;
  currentMethod?: WalletProtectionMethod;
  /** Returned by a prior retryable failure; never invent a replacement for an unresolved operation. */
  idempotencyKey?: string;
  /**
   * Make a method that is ALREADY enrolled on this device the active one, without
   * changing its secret. The stored hash/ciphertext are reused as-is; only the
   * server's active label is rotated. This is what lets a user switch between an
   * enrolled PIN and an enrolled cipher in one tap instead of re-carving a fresh
   * cipher (and confirming it) merely to change which one opens the wallet.
   * Requires a `currentSecret`/`currentMethod` proof, like any rotation.
   */
  activateExisting?: boolean;
}

interface WalletProtectionState {
  ok?: boolean;
  methods?: string[];
  activeMethod?: WalletProtectionMethod | '';
  protectionVersion?: number;
  hasSecretSet?: boolean;
}

interface PreparedCredential extends StoredWalletCredential {
  method: WalletProtectionMethod;
  baseVersion: number;
  baseMethods: WalletProtectionMethod[];
  baseFingerprint: string;
  attemptedFingerprint?: string;
  /** Secret-bearing fields only; the plaintext mnemonic is never cached. */
  baseWallet: WalletSecretSnapshot;
  /** Reusing an already-enrolled credential (no new secret), so no round-trip decrypt is possible. */
  activate?: boolean;
}

interface WalletSnapshot {
  credentials: Partial<Record<WalletProtectionMethod, StoredWalletCredential>>;
  protectionVersion: number;
  activeProtectionMethod: WalletProtectionMethod | '';
  pinHash: string;
  pinEncryptedMnemonic: string;
  secretMode: '' | 'cipher';
  mnemonic: string;
}

type WalletSecretSnapshot = Omit<WalletSnapshot, 'mnemonic'>;

/** No plaintext secret or mnemonic is retained here — only the prepared bcrypt hash and ciphertext. */
const preparedCredentials = new Map<string, PreparedCredential>();

function newOperationKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const random = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `wallet-protection-${random}`;
}

function methodForSecret(secret: string): WalletProtectionMethod {
  return /^\d+$/.test(secret) ? 'pin' : 'cipher';
}

function cloneCredentials(
  credentials: Partial<Record<WalletProtectionMethod, StoredWalletCredential>> = {},
): Partial<Record<WalletProtectionMethod, StoredWalletCredential>> {
  return {
    ...(credentials.pin ? { pin: { ...credentials.pin } } : {}),
    ...(credentials.cipher ? { cipher: { ...credentials.cipher } } : {}),
  };
}

function snapshotWalletSecrets(st: AppWallet): WalletSecretSnapshot {
  return {
    credentials: cloneCredentials(st.credentials),
    protectionVersion: st.protectionVersion || 0,
    activeProtectionMethod: st.activeProtectionMethod || '',
    pinHash: st.pinHash,
    pinEncryptedMnemonic: st.pinEncryptedMnemonic,
    secretMode: st.secretMode,
  };
}

function snapshotWallet(st: AppWallet): WalletSnapshot {
  return {
    ...snapshotWalletSecrets(st),
    mnemonic: st.mnemonic,
  };
}

type AppWallet = typeof store.state.wallet;

function walletFingerprint(st: AppWallet): string {
  return JSON.stringify({
    credentials: cloneCredentials(st.credentials),
    protectionVersion: st.protectionVersion || 0,
    activeProtectionMethod: st.activeProtectionMethod || '',
    pinHash: st.pinHash,
    pinEncryptedMnemonic: st.pinEncryptedMnemonic,
    secretMode: st.secretMode,
  });
}

async function restoreWallet(st: AppWallet, previous: WalletSnapshot): Promise<void> {
  // A disconnect that landed while crypto/the network was in flight wins. Never
  // resurrect key material from a pre-disconnect snapshot.
  if (store.isWalletDisconnected()) return;
  st.credentials = cloneCredentials(previous.credentials);
  st.protectionVersion = previous.protectionVersion;
  st.activeProtectionMethod = previous.activeProtectionMethod;
  st.pinHash = previous.pinHash;
  st.pinEncryptedMnemonic = previous.pinEncryptedMnemonic;
  st.secretMode = previous.secretMode;
  st.mnemonic = previous.mnemonic;
  await store.commitAsync();
}

function serverFailure(
  result: { error?: string; code?: number; serverCode?: string },
  fallback: string,
): string {
  if (result.serverCode === 'invalid_secret') return 'The current wallet secret was not accepted. Nothing was changed.';
  if (result.serverCode === 'version_conflict') return 'Wallet protection changed on another device. Reload its status before trying again.';
  if (result.serverCode === 'idempotency_conflict') return 'This retry did not match the original wallet-protection request. Reload the page and try the change again.';
  if (result.serverCode === 'operation_in_progress') return 'The previous wallet-protection request is still being processed. Retry the same change shortly.';
  if (result.serverCode === 'secret_locked') return 'Wallet unlock is temporarily locked after too many wrong attempts. Wait for the lockout to expire, then try again.';
  return result.error || fallback;
}

export function captureWalletCredentialRollback(): () => Promise<boolean> {
  const previous = snapshotWallet(store.state.wallet);
  return async () => {
    await restoreWallet(store.state.wallet, previous);
    return true;
  };
}

export async function saveWalletCredential(
  mnemonic: string,
  secret: string,
  options: WalletCredentialSaveOptions = {},
): Promise<CredentialSaveResult> {
  if (!mnemonic || mnemonic.trim().length === 0) {
    return { ok: false, stage: 'phrase', error: 'This device is not holding a recovery phrase to secure, so nothing was changed. Reconnect the wallet first.' };
  }

  const method = options.method || methodForSecret(secret);
  if (method !== 'pin' && method !== 'cipher') {
    return { ok: false, stage: 'format', error: 'Choose either a PIN or a cipher for wallet protection.' };
  }

  // Activating an already-enrolled method makes no new secret, so the secret
  // handed in is the CURRENT one (the rotation proof) — judging its shape
  // against the TARGET method would reject a valid PIN→cipher switch. The
  // target method and the proof are validated instead.
  const activate = options.activateExisting === true;
  if (activate) {
    if (!options.method) {
      return { ok: false, stage: 'format', error: 'Choose which enrolled method to make active.' };
    }
    if (!options.currentSecret || !options.currentMethod) {
      return { ok: false, stage: 'proof', error: 'Unlock with your current PIN or cipher before switching the active method.' };
    }
  } else {
    if (!validateWalletSecret(secret)) {
      return { ok: false, stage: 'format', error: 'That is neither a 4-8 digit PIN nor a 4-12 glyph cipher, so nothing was saved. Pick a secret in one of those shapes.' };
    }
    if ((method === 'pin') !== /^\d+$/.test(secret)) {
      return { ok: false, stage: 'format', error: method === 'pin'
        ? 'A PIN must contain 4-8 digits.'
        : 'A cipher must contain 4-12 glyphs and cannot be digits-only.' };
    }
  }

  const st = store.state.wallet;
  const currentFingerprint = walletFingerprint(st);
  const operationKey = options.idempotencyKey || newOperationKey();
  let prepared = preparedCredentials.get(operationKey);

  if (options.idempotencyKey && !prepared) {
    return {
      ok: false,
      stage: 'server',
      error: 'The retry for this wallet-protection request is no longer available in this tab. Reload the wallet status before making a new change.',
      idempotencyKey: operationKey,
    };
  }

  // A retry is anchored to the state before the original attempt. The browser
  // may currently hold either that rolled-back state or the already-prepared
  // state left behind by an uncertain server response; both are safe to retry.
  const enrolledMethods = prepared ? prepared.baseMethods : store.getEnrolledWalletMethods();
  const expectedVersion = prepared ? prepared.baseVersion : (st.protectionVersion || 0);
  const isRotation = enrolledMethods.length > 0;
  if (activate) {
    if (!isRotation) {
      return { ok: false, stage: 'proof', error: 'There is no enrolled method on this device to activate. Set a PIN or cipher first.' };
    }
    if (!enrolledMethods.includes(method)) {
      return { ok: false, stage: 'proof', error: `That ${method === 'pin' ? 'PIN' : 'cipher'} is not enrolled on this device. Add it first, then it can be made active.` };
    }
  }
  if (isRotation) {
    if (!options.currentSecret || !options.currentMethod) {
      return { ok: false, stage: 'proof', error: 'Unlock with the current PIN or cipher before changing wallet protection.' };
    }
    if (!enrolledMethods.includes(options.currentMethod)) {
      return { ok: false, stage: 'proof', error: 'The current protection method is not enrolled on this device. Reconnect the wallet and try again.' };
    }
    if (!validateWalletSecret(options.currentSecret)) {
      return { ok: false, stage: 'proof', error: 'The current wallet secret has an invalid format. Nothing was changed.' };
    }
  }

  const previous: WalletSnapshot = prepared
    ? {
        ...prepared.baseWallet,
        credentials: cloneCredentials(prepared.baseWallet.credentials),
        mnemonic: st.mnemonic,
      }
    : snapshotWallet(st);

  if (prepared) {
    if (prepared.method !== method
        || (currentFingerprint !== prepared.baseFingerprint
          && currentFingerprint !== prepared.attemptedFingerprint)) {
      return { ok: false, stage: 'proof', error: 'Wallet protection changed after the failed request. Reload its status and start a new change.', idempotencyKey: operationKey };
    }
    // Activation reuses a ciphertext we do not hold the secret for (we proved the
    // OTHER method), so a decrypt round-trip is impossible by design. The stored
    // ciphertext was proven when it was first enrolled; the identity checks above
    // already guarantee the retry targets the same prepared credential.
    if (!prepared.activate) {
      const cachedRoundTrip = await decryptMnemonic(prepared.encryptedMnemonic, secret);
      if (!cachedRoundTrip.success || cachedRoundTrip.decrypted !== mnemonic.trim()) {
        return { ok: false, stage: 'unlock', error: 'This retry does not match the secret from the original request. Start a new wallet-protection change.', idempotencyKey: operationKey };
      }
    }
  } else if (activate) {
    // Make an already-enrolled method active: reuse its stored bcrypt hash and
    // ciphertext verbatim. No new secret is derived and nothing is re-encrypted,
    // so switching PIN<->cipher needs one tap instead of a fresh carve+confirm.
    const existing = st.credentials?.[method];
    if (!existing?.hash || !existing?.encryptedMnemonic) {
      return { ok: false, stage: 'proof', error: `This device does not hold the enrolled ${method === 'pin' ? 'PIN' : 'cipher'} to activate. Reconnect the wallet or add it first.` };
    }
    prepared = {
      method,
      hash: existing.hash,
      encryptedMnemonic: existing.encryptedMnemonic,
      baseVersion: expectedVersion,
      baseMethods: [...enrolledMethods],
      baseFingerprint: currentFingerprint,
      baseWallet: snapshotWalletSecrets(st),
      activate: true,
    };
    preparedCredentials.set(operationKey, prepared);
    while (preparedCredentials.size > 16) {
      const oldest = preparedCredentials.keys().next().value as string | undefined;
      if (!oldest) break;
      preparedCredentials.delete(oldest);
    }
  } else {
    const hashResult = await hashPin(secret);
    if (!hashResult.success || !hashResult.hash) {
      return { ok: false, stage: 'hash', error: `Could not record the secret: ${hashResult.error || 'the hashing step failed'}. Nothing was changed.` };
    }

    const encryptResult = await encryptMnemonic(mnemonic.trim(), secret);
    if (!encryptResult.success || !encryptResult.encrypted) {
      return { ok: false, stage: 'encrypt', error: `Could not encrypt the phrase: ${encryptResult.error || 'this browser denied the crypto operation'}. Nothing was changed.` };
    }

    prepared = {
      method,
      hash: hashResult.hash,
      encryptedMnemonic: encryptResult.encrypted,
      baseVersion: expectedVersion,
      baseMethods: [...enrolledMethods],
      baseFingerprint: currentFingerprint,
      baseWallet: snapshotWalletSecrets(st),
    };
    preparedCredentials.set(operationKey, prepared);
    // Bound this in-memory retry cache. Oldest unresolved operations fall off
    // first; their keys are never silently reused with a different request.
    while (preparedCredentials.size > 16) {
      const oldest = preparedCredentials.keys().next().value as string | undefined;
      if (!oldest) break;
      preparedCredentials.delete(oldest);
    }
  }

  const credentials = cloneCredentials(st.credentials);
  credentials[method] = { hash: prepared.hash, encryptedMnemonic: prepared.encryptedMnemonic };
  st.credentials = credentials;
  st.activeProtectionMethod = method;
  st.protectionVersion = expectedVersion + 1;
  st.pinHash = prepared.hash;
  st.pinEncryptedMnemonic = prepared.encryptedMnemonic;
  st.secretMode = method === 'cipher' ? 'cipher' : '';

  const attemptedFingerprint = walletFingerprint(st);
  prepared.attemptedFingerprint = attemptedFingerprint;
  const persisted = await store.commitAsync();
  if (!persisted) {
    await restoreWallet(st, previous);
    return { ok: false, stage: 'persist', error: `This device refused to store the wallet (${store.storageError || 'storage unavailable'}), so the new secret protects nothing. Export the recovery phrase, free up device storage, then set the secret again.`, idempotencyKey: operationKey };
  }

  const onDisk = store.readPersistedWalletSecrets();
  if (!onDisk
      || onDisk.credentials?.[method]?.hash !== prepared.hash
      || onDisk.credentials?.[method]?.encryptedMnemonic !== prepared.encryptedMnemonic
      || onDisk.protectionVersion !== expectedVersion + 1
      || onDisk.activeProtectionMethod !== method) {
    await restoreWallet(st, previous);
    return { ok: false, stage: 'persist', error: 'What this device saved does not match what was just created — another tab is holding this wallet. Close it and set the secret again.', idempotencyKey: operationKey };
  }

  // Activation keeps the existing ciphertext byte-for-byte; we cannot (and need
  // not) decrypt it with the proof secret we hold for the OTHER method. The
  // structural on-disk checks above already confirm it landed intact.
  if (!activate) {
    const roundTrip = await decryptMnemonic(onDisk.credentials![method]!.encryptedMnemonic, secret);
    if (!roundTrip.success || roundTrip.decrypted !== mnemonic.trim()) {
      await restoreWallet(st, previous);
      return { ok: false, stage: 'unlock', error: roundTrip.error
        ? `The saved copy could not be unlocked: ${roundTrip.error}`
        : 'The saved copy could not be unlocked with the secret you just set, so it was rolled back. Set the secret again.', idempotencyKey: operationKey };
    }
  }

  if (store.isWalletDisconnected()) {
    preparedCredentials.delete(operationKey);
    return { ok: false, stage: 'server', error: 'The wallet was disconnected in another tab, so the protection change was cancelled.' };
  }

  const response = isRotation
    ? await api.post<WalletProtectionState>('/api/wallet/pin/rotate', {
        currentSecret: options.currentSecret,
        currentMethod: options.currentMethod,
        newMethod: method,
        newPinHash: prepared.hash,
        expectedVersion,
        idempotencyKey: operationKey,
      })
    : await api.post<WalletProtectionState>('/api/wallet/pin/set-pin', {
        pinHash: prepared.hash,
        method,
        expectedVersion: 0,
        // No local method to prove means the device re-imported its recovery
        // phrase after losing its keys. Let the server replace a hash it still
        // holds for this account; without this an account is stuck returning
        // 409 protection_already_configured forever.
        recoveryEnrollment: true,
        idempotencyKey: operationKey,
      });

  if (walletFingerprint(st) !== attemptedFingerprint) {
    return {
      ok: false,
      stage: 'server',
      error: 'Wallet protection changed in another tab while this request was running. Reload the wallet status before trying again.',
    };
  }

  if (!response.ok) {
    // Only undo our own write. If another tab has already replaced this state,
    // its newer credential wins over this tab's rollback.
    if (walletFingerprint(st) === attemptedFingerprint) await restoreWallet(st, previous);
    const retryable = response.code === undefined
      || (typeof response.code === 'number' && response.code >= 500)
      || response.serverCode === 'operation_in_progress';
    if (!retryable) preparedCredentials.delete(operationKey);
    return {
      ok: false,
      stage: 'server',
      error: serverFailure(response, 'The wallet service did not accept the protection change. Nothing was changed.'),
      ...(response.serverCode ? { serverCode: response.serverCode } : {}),
      ...(retryable ? { idempotencyKey: operationKey, retryable: true } : {}),
    };
  }

  const state = response.data;
  if (!state
      || state.ok === false
      || !Array.isArray(state.methods)
      || !state.methods.includes(method)
      || state.activeMethod !== method
      || state.protectionVersion !== expectedVersion + 1) {
    // HTTP success with an unrecognised body is an uncertain outcome. Keep the
    // proven local credential and let the caller retry the identical operation.
    return {
      ok: false,
      stage: 'server',
      error: 'The wallet service answered, but its protection state could not be verified. Retry the same change to reconcile it.',
      idempotencyKey: operationKey,
      retryable: true,
    };
  }

  st.protectionVersion = state.protectionVersion;
  // Proven on this device and accepted by the server — now safe to drop the
  // legacy plaintext field. persistMainStore never writes it in any case.
  st.mnemonic = '';
  const finalPersisted = await store.commitAsync();
  if (!finalPersisted) {
    return {
      ok: false,
      stage: 'persist',
      error: `The server accepted the protection change, but this device could not confirm the final local save (${store.storageError || 'storage unavailable'}). Retry the same change to reconcile it.`,
      idempotencyKey: operationKey,
      retryable: true,
    };
  }
  preparedCredentials.delete(operationKey);
  return { ok: true };
}

/**
 * Best-effort repair for a legacy device whose local credential works but whose
 * account has no server hash yet. Uses the existing hash/ciphertext (never a
 * plaintext mnemonic), enrolling the verified method first and then adding any
 * second local method through the normal proofed rotation endpoint.
 */
export async function backfillWalletProtection(
  currentSecret: string,
  currentMethod: WalletProtectionMethod,
): Promise<void> {
  const methods = store.getEnrolledWalletMethods();
  const credential = store.getWalletCredential(currentMethod);
  if (!credential || !methods.includes(currentMethod)) return;

  const status = await api.get<WalletProtectionState>('/api/wallet/pin/pin-status');
  const serverVersion = status.ok ? (status.data?.protectionVersion ?? 0) : 0;
  // A versioned record was written by this protocol and is authoritative — a
  // mismatch there is a genuine disagreement, not a stale legacy mirror this
  // repair may overwrite. Only a version-0 record (the pre-versioning set-pin,
  // which could store a hash that no longer matches anything) is safe to
  // replace by re-enrolling the hash that just opened the local ciphertext.
  if (status.ok && status.data?.hasSecretSet && serverVersion >= 1) {
    if (typeof status.data.protectionVersion === 'number') {
      store.state.wallet.protectionVersion = status.data.protectionVersion;
      store.commit();
    }
    return;
  }

  const enrolled = await api.post<WalletProtectionState>('/api/wallet/pin/set-pin', {
    pinHash: credential.hash,
    method: currentMethod,
    expectedVersion: 0,
    idempotencyKey: newOperationKey(),
  });
  if (!enrolled.ok || !enrolled.data?.protectionVersion) return;

  let version = enrolled.data.protectionVersion;
  const otherMethod = methods.find((entry) => entry !== currentMethod);
  if (otherMethod) {
    const other = store.getWalletCredential(otherMethod);
    if (other) {
      const rotated = await api.post<WalletProtectionState>('/api/wallet/pin/rotate', {
        currentSecret,
        currentMethod,
        newMethod: otherMethod,
        newPinHash: other.hash,
        expectedVersion: version,
        idempotencyKey: newOperationKey(),
      });
      if (rotated.ok && rotated.data?.protectionVersion) version = rotated.data.protectionVersion;
    }
  }

  store.state.wallet.protectionVersion = version;
  store.commit();
}
