/**
 * Global Cipher-Wall challenge modal — the UI half of services/mnemonicAccess.ts,
 * and the successor of the old PinChallenge. Mount once (App.tsx).
 *
 * Listens for requestMnemonic() calls and answers them with the Crypt Cipher
 * Wall instead of a numeric keypad: the user taps the glyph sequence they
 * engraved for this wallet, the server bcrypt-verifies it (same rate-limited
 * /api/wallet/pin/verify-pin endpoint and PinAttempt lockout as before —
 * digits-only legacy PINs still verify, so nothing breaks mid-migration),
 * and the moment it passes the mnemonic is decrypted locally and resolved
 * back to the caller, which proceeds instantly (a Send, stake, vote… fires
 * the moment the cipher is right).
 *
 * Three states beyond the wall itself:
 *  - No key material on this device (fresh browser / post-logout) → an
 *    actionable "connect wallet" card instead of the old misleading
 *    "Incorrect PIN" cascade. An account-linked address is display context,
 *    not a device wallet: only local encrypted key material can sign. The
 *    challenge therefore fails closed and explains how to connect this device.
 *  - Legacy numeric-PIN wallet that wants to add a cipher: "unlock with your
 *    old PIN and engrave a cipher" migration (verify PIN → decrypt → CipherSetup
 *    → re-encrypt under the cipher → proofed server rotation). The PIN remains
 *    enrolled, so either method can unlock in one challenge.
 *  - Pre-secret-gating wallet whose phrase is still plaintext on this device:
 *    straight to CipherSetup — there is no old secret to verify — and the
 *    plaintext is destroyed only once the new cipher provably opens the copy
 *    on disk. This is the whole migration surface; the app does not interrupt
 *    navigation over it, because the cipher guards the wallet, not the UI.
 *  - Server says "no PIN hash stored" for an account whose local secret
 *    exists → local bcrypt fallback + one-time backfill (self-heals per
 *    device, same as PinChallenge did).
 */
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Wallet } from 'lucide-react';
import { store, type WalletProtectionMethod } from '../store/store';
import { decryptMnemonic, verifyPin } from '../services/security';
import { api, getPinChallengeLock } from '../services/api';
import { config } from '../services/config';
import { authService } from '../services/auth';
import { mnemonicRequestBus, type MnemonicRequest } from '../services/mnemonicAccess';
import { Modal, toast } from './ui';
import PINInput from './PINInput';
import { CipherWall, CipherSetup } from './CipherWall';
import { backfillWalletProtection, saveWalletCredential } from '../features/wallet/credentialSave';

/** Verifications a session may mis-type before the wallet comes off this device. */
const MAX_ATTEMPTS = 3;

type Phase = 'wall' | 'pin' | 'setup' | 'no_wallet' | 'cold_locked';

export function CipherChallengeHost() {
  const [pending, setPending] = useState<MnemonicRequest | null>(null);
  const [phase, setPhase] = useState<Phase>('wall');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [attempts, setAttempts] = useState(0);
  const [busy, setBusy] = useState(false);
  const [lockedUntil, setLockedUntil] = useState<number | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const timerRef = useRef<number | null>(null);
  // Held only between the PIN unlock and the cipher enrollment;
  // dropped the moment the request resolves.
  const migrationMnemonicRef = useRef<string | null>(null);
  const migrationProofRef = useRef<{ secret: string; method: WalletProtectionMethod } | null>(null);
  const migrationAttemptRef = useRef<{ secret: string; key: string } | null>(null);
  // Snapshot of what this device holds, taken when the modal opens.
  const deviceStateRef = useRef<{
    hasCiphertext: boolean; isCipher: boolean; hasPin: boolean; preferPin: boolean;
    methods: WalletProtectionMethod[];
  }>({
    hasCiphertext: false,
    isCipher: false,
    hasPin: false,
    preferPin: false,
    methods: [],
  });

  useEffect(() => {
    const fn = (req: MnemonicRequest) => {
      // Rate-limit gate (see services/api.ts markPinChallengeLocked): while a
      // recent 429 cool-down is running, the cipher UI must NOT open — the
      // request is rejected without touching this component's local state.
      if (getPinChallengeLock().locked) {
        req.resolve(null);
        return;
      }
      const st = store.state.wallet;
      const methods = store.getEnrolledWalletMethods();
      const hasCipher = methods.includes('cipher');
      const hasPin = methods.includes('pin');
      // Ask for the secret this device can actually produce. A wallet enrolled
      // only with a numeric PIN must not be met by a glyph wall it cannot
      // answer. Where both exist the wall opens first — the cipher is what the
      // person engraved for this wallet — but its footer offers the PIN, and a
      // correct PIN there unlocks on its own.
      const preferPin = hasPin && !hasCipher;
      deviceStateRef.current = {
        hasCiphertext: methods.length > 0,
        isCipher: hasCipher,
        hasPin,
        preferPin,
        methods,
      };
      // Accounts predating secret-gating hold the phrase in plaintext with
      // nothing to unlock. Rather than send them through the connect flow to
      // re-type a phrase this browser already has, go straight to cipher
      // enrollment: `saveWalletCredential` encrypts under the new cipher,
      // proves the copy on disk opens with it, and only then wipes the
      // plaintext field.
      const legacyPlaintext = methods.length === 0 && st.mnemonic
        ? st.mnemonic
        : null;
      const coldLocked = store.isColdWallet() && !store.isColdWalletAttached();
      const opening: Phase = legacyPlaintext
        ? 'setup'
        : methods.length === 0
          ? coldLocked ? 'cold_locked' : 'no_wallet'
          : preferPin ? 'pin' : 'wall';
      setPhase(opening);
      setPending(req);
      setPin('');
      setError(null);
      setAttempts(0);
      setBusy(false);
      setLockedUntil(null);
      setRemainingSeconds(0);
      migrationMnemonicRef.current = legacyPlaintext;
      migrationProofRef.current = null;
      migrationAttemptRef.current = null;
    };
    mnemonicRequestBus.listeners.add(fn);
    return () => { mnemonicRequestBus.listeners.delete(fn); };
  }, []);

  useEffect(() => {
    if (lockedUntil) {
      const tick = () => {
        const remaining = Math.max(0, Math.ceil((lockedUntil - Date.now()) / 1000));
        setRemainingSeconds(remaining);
        if (remaining === 0) {
          setLockedUntil(null);
          // Attempts are NOT reset here. This timer is the server's
          // brute-force cool-down, not a fresh set of guesses: a session that
          // has already mis-typed the secret still has only the strikes it has
          // left, so a slow verification service cannot buy an attacker more
          // tries. The counter resets when the modal opens for a new request.
          setError(null);
          if (timerRef.current) {
            clearInterval(timerRef.current);
            timerRef.current = null;
          }
        }
      };
      tick();
      timerRef.current = window.setInterval(tick, 1000);
      return () => {
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
      };
    }
  }, [lockedUntil]);

  if (!pending) return null;

  const cancel = () => {
    pending.resolve(null);
    setPending(null);
    migrationMnemonicRef.current = null;
    migrationProofRef.current = null;
    migrationAttemptRef.current = null;
  };

  /**
   * One failed verification. A wrong secret is the only thing that can burn a
   * strike — unreachable services and CSRF rotations return before this.
   *
   * On the third one the wallet comes off this device instead of waiting out a
   * timer: see store.disconnectWalletAfterFailedVerifications(). No countdown
   * here means nobody can sit at a locked screen and trickle guesses in, and
   * nobody inherits your key material.
   */
  const burnAttempt = async (serverRemaining?: number) => {
    const nextAttempts = attempts + 1;
    setAttempts(nextAttempts);
    // The server's count and this device's bound different things: /verify-pin
    // rate-limits the account, while these strikes decide how long this browser
    // keeps offering someone's key material to guesses. The stricter number
    // wins, so a lenient (or default-configured) server can never buy extra
    // attempts on this device, and an earlier server lockout is still honoured.
    const localLeft = MAX_ATTEMPTS - nextAttempts;
    const left = typeof serverRemaining === 'number' ? Math.min(serverRemaining, localLeft) : localLeft;
    if (left > 0) {
      setError(`Wrong cipher — ${left} attempt${left === 1 ? '' : 's'} left before this device disconnects the wallet`);
      return;
    }
    setBusy(false);
    pending.resolve(null);
    setPending(null);
    migrationMnemonicRef.current = null;
    migrationProofRef.current = null;
    migrationAttemptRef.current = null;
    const disconnected = await store.disconnectWalletAfterFailedVerificationsAsync();
    toast(
      disconnected
        ? 'Wallet disconnected after 3 failed verifications — reconnect with your recovery phrase'
        : `Wallet locked in this tab, but local cleanup could not be confirmed (${store.storageError || 'storage unavailable'}). Do not keep trying the cipher; clear this site’s storage or use a private window before reconnecting.`,
      disconnected,
    );
    window.location.hash = '#/wallet/connect';
  };

  /**
   * Open this device's wallet with the entered secret, without asking the server.
   *
   * The mnemonic is only behind AES-GCM on disk, so a returned phrase is proof
   * the secret is the right one — no strike is burned for a guess that fails,
   * because a wrong guess simply does not decrypt. Used when the account has no
   * server hash (backfill path) and, more importantly, when the server REJECTS a
   * secret this browser can still open: a legacy record's bcrypt mirror can be
   * stale relative to the key material on disk, and disconnecting the wallet on
   * the third try over that mismatch would punish the person for a server bug.
   */
  // `trueMethod` is the secret's real shape — what the person actually set —
  // and is what "active" must show.
  const tryLocalUnlock = async (secret: string): Promise<{
    phrase: string;
    trueMethod: WalletProtectionMethod;
    hash: string;
    encryptedMnemonic: string;
  } | null> => {
    const methods = store.getEnrolledWalletMethods();
    const ordered: WalletProtectionMethod[] = [];
    const trueMethod: WalletProtectionMethod = /^\d+$/.test(secret) ? 'pin' : 'cipher';
    if (methods.includes(trueMethod)) ordered.push(trueMethod);
    for (const method of methods) if (!ordered.includes(method)) ordered.push(method);
    for (const method of ordered) {
      const credential = store.getWalletCredential(method);
      if (!credential?.hash || !credential.encryptedMnemonic) continue;
      const proof = await verifyPin(secret, credential.hash);
      if (!proof.success || !proof.valid) continue;
      const decrypted = await decryptMnemonic(credential.encryptedMnemonic, secret);
      if (decrypted.success && decrypted.decrypted) {
        return {
          phrase: decrypted.decrypted,
          trueMethod,
          hash: credential.hash,
          encryptedMnemonic: credential.encryptedMnemonic,
        };
      }
    }
    return null;
  };

  /**
   * Verify a secret (cipher glyph-string or legacy digit PIN — the backend
   * now accepts both) against the server, then decrypt locally. Shared by
   * the wall submit, the legacy PIN path and the no_pin_set fallback.
   */
  const verifyAndUnlock = async (secret: string): Promise<boolean> => {
    const base = config.apiBaseUrl.replace(/\/$/, '');
    const postVerify = async (csrf: string | null) => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (csrf) headers['X-CSRF-Token'] = csrf;
      return fetch(`${base}/api/wallet/pin/verify-pin`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ pin: secret }),
        credentials: 'include',
      });
    };
    let verifyResponse = await postVerify(await authService.getCsrfToken());
    if (verifyResponse.status === 403) {
      // The CSRF secret cookie may have rotated mid-session — refresh the
      // token and retry once (same recovery api.ts's performRequest does),
      // otherwise this device would report every cipher as wrong.
      authService.invalidateCsrfToken();
      verifyResponse = await postVerify(await authService.getCsrfToken());
      if (verifyResponse.status === 403) {
        setBusy(false);
        setError('Security check failed — please reload the page and try again.');
        return false;
      }
    }

    let verifyData: {
      ok?: boolean; code?: string; valid?: boolean; locked?: boolean;
      remainingTime?: number; attemptsRemaining?: number; error?: string;
      method?: WalletProtectionMethod;
      protectionVersion?: number;
    } = {};
    try { verifyData = await verifyResponse.json(); } catch { /* non-JSON body — handled below */ }

    if (!verifyResponse.ok && ![400, 401, 429].includes(verifyResponse.status)) {
      // 404/5xx/HTML error page etc — the service is unreachable, which is
      // NOT the user's cipher being wrong, so don't burn an attempt over it.
      setBusy(false);
      setError('Verification service is unreachable — please try again.');
      return false;
    }

    if (!verifyResponse.ok) {
      // Branch on the server's `code`, which is the contract: routes/walletPin.js
      // advertises invalid_secret / no_pin_set / secret_locked / invalid_secret_format
      // and middleware/requireAuth.js answers an expired session with
      // session_expired. Only invalid_secret means the secret was compared and
      // rejected, so it is the only server response that may burn a strike.
      const code = verifyData.code;

      if (code === 'session_expired') {
        setBusy(false);
        setError('Your session ran out before the wallet could be checked — sign in again, then unlock. This was not counted against your cipher.');
        return false;
      }

      // The cool-down is checked before anything else, because in it nothing
      // was compared: 429 + `secret_locked` is a previous streak's timer, so
      // it neither burns a strike nor belongs in the generic "the service did
      // not check your cipher" reply — that one drops the countdown, which is
      // the only thing telling the person how long to wait. A `locked` flag
      // arriving with 429 means the same thing on a server that predates the
      // code.
      //
      // The opposite case — 401 carrying BOTH `locked: true` and
      // `code: 'invalid_secret'` (the backend's third failure) — is a strike,
      // because that secret *was* evaluated; it reaches the tail of this block.
      if (code === 'secret_locked' || (verifyData.locked && verifyResponse.status === 429)) {
        setLockedUntil(Date.now() + (verifyData.remainingTime || 300) * 1000);
        setError(`Account locked for ${verifyData.remainingTime || 300} seconds. Too many failed attempts.`);
        setBusy(false);
        return false;
      }

      const wasCompared = code === 'invalid_secret' || code === 'no_pin_set';
      if (!wasCompared) {
        setBusy(false);
        setError(`The wallet service did not check your cipher (${verifyData.error || verifyData.code || `HTTP ${verifyResponse.status}`}) — this was not counted against it.`);
        return false;
      }

      if (verifyData.code === 'no_pin_set') {
        // The local credential may sit in either slot: older wallets labelled a
        // cipher blob as a PIN, and a PIN blob can be mirrored under `cipher`.
        // Prove against every credential this device actually holds instead of
        // rejecting a valid PIN because its inferred slot is empty.
        const local = await tryLocalUnlock(secret);
        setBusy(false);
        if (!local) {
          await burnAttempt();
          return false;
        }
        migrationMnemonicRef.current = local.phrase;
        await store.recordUnlockedWalletMethod(local.trueMethod, {
          hash: local.hash,
          encryptedMnemonic: local.encryptedMnemonic,
        });
        // Local unlock remains usable if this best-effort repair fails; the
        // next unlock will try the backfill again.
        await backfillWalletProtection(secret, local.trueMethod).catch((error) => {
          console.warn('[CipherChallenge] secret-hash backfill failed:', error);
        });
        return true;
      }

      // 401 invalid_secret: the server compared and rejected. Before spending
      // a strike — and, on the third, disconnecting the wallet — check whether
      // this device can still open it. A legacy server hash can be stale
      // against the key material on disk, and a correct cipher that the mirror
      // no longer recognises must not be treated as a wrong guess.
      const local = await tryLocalUnlock(secret);
      if (local) {
        migrationMnemonicRef.current = local.phrase;
        setBusy(false);
        // Record the credential that actually opened this device as the active
        // method, so Security settings reports what the user really unlocks with.
        await store.recordUnlockedWalletMethod(local.trueMethod, {
          hash: local.hash,
          encryptedMnemonic: local.encryptedMnemonic,
        });
        // Best-effort: rewrite the stale mirror with the hash that matches the
        // key material that just unlocked (v0 records are replaceable now). A
        // failed repair does not block the unlock; the next one retries it.
        await backfillWalletProtection(secret, local.trueMethod).catch((error) => {
          console.warn('[CipherChallenge] stale-mirror repair failed:', error);
        });
        return true;
      }

      // Wrong secret (401) — server tells us how many attempts are left.
      setBusy(false);
      await burnAttempt(typeof verifyData.attemptsRemaining === 'number' ? verifyData.attemptsRemaining : undefined);
      return false;
    }

    if (typeof verifyData.protectionVersion === 'number') {
      store.state.wallet.protectionVersion = verifyData.protectionVersion;
    }

    // The server confirmed the secret. Open the ciphertext that the same secret
    // actually decrypts rather than trusting verifyData.method: on a legacy
    // record that label names the field the hash sat in, not the method the
    // blob was saved as, so following it would send the user to a credential
    // this device does not hold.
    const local = await tryLocalUnlock(secret);
    setBusy(false);
    if (local) {
      migrationMnemonicRef.current = local.phrase;
      // Record the credential that actually opened this device as the active
      // method, so Security settings reports what the user really unlocks with.
      await store.recordUnlockedWalletMethod(local.trueMethod, {
        hash: local.hash,
        encryptedMnemonic: local.encryptedMnemonic,
      });
      return true;
    }
    const holdsAny = store.getEnrolledWalletMethods().length > 0 || !!store.state.wallet.pinEncryptedMnemonic;
    setError(holdsAny
      ? "This device's wallet data doesn't match your account's secret. Use \"Connect existing wallet\" to re-import your recovery phrase here."
      : 'This device does not hold the credential that matched your account. Reconnect this wallet before unlocking.');
    return false;
  };

  const onWallSubmit = async (cipher: string) => {
    const rateLock = getPinChallengeLock();
    if (rateLock.locked) {
      setError(`Wallet unlock locked — ${rateLock.reason || 'too many recent operations'} (retry in ${rateLock.retryAfterSeconds}s)`);
      return;
    }
    if (lockedUntil) {
      setError(`Too many failed attempts. Try again in ${remainingSeconds}s.`);
      return;
    }
    setBusy(true);
    setError(null);
    const ok = await verifyAndUnlock(cipher);
    if (!ok) return;
    // Straight unlock — hand the mnemonic back and let the caller proceed
    // instantly (this is what makes "tap the right glyphs → MALLCNS fly").
    // A legacy PIN keyed in as digits on the wall unlocks the same way;
    // migrating it to a cipher is the optional "Unlock with your old PIN"
    // path below the wall, never forced mid-action.
    const mnemonic = migrationMnemonicRef.current;
    migrationMnemonicRef.current = null;
    migrationProofRef.current = null;
    migrationAttemptRef.current = null;
    pending.resolve(mnemonic);
    setPending(null);
  };

  /**
   * A PIN keyed in at the challenge. Verifying it IS the unlock — the caller
   * gets the phrase back and the pending action proceeds, exactly as a correct
   * cipher does. Engraving a cipher on top is the separate, opt-in step
   * (`migrateToCipher`), never something the PIN path imposes.
   */
  const onPinSubmit = async (migrateToCipher: boolean) => {
    if (pin.length < 4 || pin.length > 8 || !/^\d+$/.test(pin)) {
      setError('PIN must be 4-8 digits');
      return;
    }
    setBusy(true);
    setError(null);
    const ok = await verifyAndUnlock(pin);
    if (!ok) return;
    if (!migrateToCipher) {
      const mnemonic = migrationMnemonicRef.current;
      migrationMnemonicRef.current = null;
      migrationProofRef.current = null;
      migrationAttemptRef.current = null;
      pending.resolve(mnemonic);
      setPending(null);
      return;
    }
    migrationProofRef.current = { secret: pin, method: 'pin' };
    setPhase('setup');
  };

  const onCipherEnrolled = async (cipher: string) => {
    const mnemonic = migrationMnemonicRef.current;
    if (!mnemonic) {
      setError('Migration session expired — try again.');
      setPhase('wall');
      return;
    }
    setBusy(true);
    try {
      // Save-and-prove (features/wallet/credentialSave.ts): the cipher is only
      // accepted once the copy on disk unlocks with it and the proofed server
      // rotation succeeds. A legacy PIN unlock supplies the current-secret
      // proof; a plaintext legacy wallet has no current secret to prove.
      const priorAttempt = migrationAttemptRef.current;
      const saved = await saveWalletCredential(mnemonic, cipher, {
        method: 'cipher',
        ...(migrationProofRef.current || {}),
        ...(priorAttempt?.secret === cipher ? { idempotencyKey: priorAttempt.key } : {}),
      });
      if (!saved.ok) {
        if (saved.retryable && saved.idempotencyKey) {
          migrationAttemptRef.current = { secret: cipher, key: saved.idempotencyKey };
        } else {
          migrationAttemptRef.current = null;
        }
        setError(saved.error);
        setBusy(false);
        return;
      }
      migrationMnemonicRef.current = null;
      migrationProofRef.current = null;
      migrationAttemptRef.current = null;
      pending.resolve(mnemonic);
      setPending(null);
    } catch (error) {
      setError(`Could not secure the wallet with the new cipher: ${error instanceof Error ? error.message : 'unexpected error'}`);
      setBusy(false);
    }
  };

  const gotoConnect = () => {
    pending.resolve(null);
    setPending(null);
    migrationMnemonicRef.current = null;
    migrationProofRef.current = null;
    migrationAttemptRef.current = null;
    window.location.hash = '#/wallet/connect';
  };

  // ── render ────────────────────────────────────────────────────────────────

  if (phase === 'cold_locked') {
    const binding = store.getColdWalletBinding();
    return (
      <Modal title="Connect your cold-storage drive" onClose={cancel}>
        <div style={{ padding: '4px 4px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--txt-2)', fontSize: 13 }}>
            <Wallet size={18} style={{ color: 'var(--gold)', flexShrink: 0 }} />
            <p style={{ margin: 0 }}>
              This wallet's signing key lives on a removable drive
              {binding ? ` (${binding.deviceLabel})` : ''}, not in this browser. Plug the drive in,
              then connect it and enter your cipher — the app verifies the wallet signature on the
              drive before it will unlock.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn btn-ghost" style={{ flex: 1 }} onClick={cancel}>Cancel</button>
            <button className="btn btn-primary" style={{ flex: 1 }} onClick={() => { window.location.hash = '#/wallet/settings'; }}>Open wallet settings</button>
          </div>
        </div>
      </Modal>
    );
  }

  if (phase === 'no_wallet') {
    return (
      <Modal title="No wallet keys on this device" onClose={cancel}>
        <div style={{ padding: '4px 4px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--txt-2)', fontSize: 13 }}>
            <Wallet size={18} style={{ color: 'var(--gold)', flexShrink: 0 }} />
            <p style={{ margin: 0 }}>
              You're signed in{store.state.user.walletAddress ? `, and your account wallet (${store.state.user.walletAddress.slice(0, 10)}…) is linked` : ''},
              but a wallet's signing keys live <strong>only on the device that created it</strong> — this browser doesn't hold them
              (a logout, or a fresh device, clears them by design).
            </p>
          </div>
          {/* Was a single "Import your 24-word recovery phrase" line, which
              assumed this account has a phrase to import. An account that has
              not created a wallet yet — possible on any device, since KYC
              gates creation — has nothing to import, and the screen this
              button leads to offers both paths. */}
          <p style={{ margin: 0, fontSize: 13, color: 'var(--txt-3)' }}>
            If this wallet already exists, import its 24-word recovery phrase here — no network call, no risk of
            losing funds — and sending unlocks immediately. If you have not created a wallet yet, you can create
            one on the next screen.
          </p>
          {error && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--red)', fontSize: 13 }}>
              <AlertTriangle size={15} />{error}
            </div>
          )}
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn btn-ghost" style={{ flex: 1 }} onClick={cancel}>Cancel</button>
            <button className="btn btn-primary" style={{ flex: 1 }} onClick={gotoConnect}>Create or connect wallet</button>
          </div>
        </div>
      </Modal>
    );
  }

  if (phase === 'pin') {
    return (
      <Modal title="Unlock with your PIN" onClose={cancel}>
        <div style={{ padding: '4px 4px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <p style={{ fontSize: 13, color: 'var(--txt-3)', margin: 0 }}>
            Enter the 4-8 digit PIN for this wallet. It opens the wallet on its own — taking a cipher afterwards
            is optional, and your PIN stays enrolled either way.
          </p>
          <PINInput value={pin} onChange={setPin} error={!!error} autoFocus={true} />
          {error && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--red)', fontSize: 13 }}>
              <AlertTriangle size={15} />{error}
            </div>
          )}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {deviceStateRef.current.isCipher && (
              <button className="btn btn-ghost" onClick={() => { setPhase('wall'); setError(null); }} disabled={busy}>
                Use my cipher
              </button>
            )}
            <button
              className="btn btn-ghost"
              style={{ flex: 1 }}
              onClick={() => onPinSubmit(true)}
              disabled={busy || !!lockedUntil || pin.length < 4}
            >
              Unlock and choose a cipher
            </button>
            <button
              className="btn btn-primary"
              style={{ flex: 1 }}
              onClick={() => onPinSubmit(false)}
              disabled={busy || !!lockedUntil || pin.length < 4}
            >
              {busy ? 'Verifying…' : lockedUntil ? `Locked (${remainingSeconds}s)` : 'Unlock'}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  if (phase === 'setup') {
    // The legacy path reaches this without ever unlocking anything: the
    // phrase was already readable on this device, so there is no secret to
    // verify first — only a cipher to engrave over it.
    const isLegacySweep = deviceStateRef.current.methods.length === 0;
    return (
      <Modal title="Choose your cipher" onClose={cancel} wide>
        <div style={{ padding: '4px 4px 8px' }}>
          {isLegacySweep && (
            <p style={{ fontSize: 13, color: 'var(--txt-3)', margin: '0 0 12px' }}>
              This wallet's recovery phrase is still sitting unencrypted in this browser. Choose a cipher — the phrase gets sealed under it and the plaintext copy is destroyed. Nothing is saved until a test unlock with the new cipher actually opens it.
            </p>
          )}
          <CipherSetup onSubmit={onCipherEnrolled} busy={busy} error={error} />
        </div>
      </Modal>
    );
  }

  // phase === 'wall'
  return (
    <Modal title="Unlock your wallet at the cipher wall" onClose={cancel} wide>
      <div style={{ padding: '4px 4px 8px' }}>
        <CipherWall
          actionLabel="Unlock"
          subtitle={busy ? undefined : 'Tap the glyphs of the cipher you engraved for this wallet, in order. When it matches, the action goes through instantly.'}
          onSubmit={onWallSubmit}
          busy={busy}
          locked={!!lockedUntil}
          error={error || (lockedUntil ? `Locked — retry in ${remainingSeconds}s` : null)}
          footer={
            deviceStateRef.current.hasPin ? (
              <div style={{ fontSize: 12, color: 'var(--txt-3)', textAlign: 'center' }}>
                Rather use your numeric PIN?{' '}
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ padding: '2px 8px', fontSize: 12 }}
                  onClick={() => { setPhase('pin'); setError(null); }}
                  disabled={busy || !!lockedUntil}
                >
                  Unlock with your PIN
                </button>
                {' '}It unlocks on its own — no cipher required.
              </div>
            ) : undefined
          }
        />
      </div>
    </Modal>
  );
}

export default CipherChallengeHost;
