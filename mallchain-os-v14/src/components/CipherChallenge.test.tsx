/**
 * What the wallet gate does with the key it is guarding.
 *
 * Three behaviours that used to be wrong in different directions:
 *
 *  1. A pre-secret-gating account — phrase still plaintext in the store, no
 *     ciphertext — reached the "no wallet keys on this device" card, i.e. the
 *     app told people to re-type a phrase the browser was holding, and the only
 *     working migration was a forced redirect out of whatever page they were on.
 *  2. The third wrong cipher answered `locked: true` from the real backend, and
 *     that flag short-circuited into a 5-minute countdown — so the strike
 *     counter never reached zero and the ciphertext stayed on the device.
 *  3. Any non-OK response was treated as "wrong cipher", including the 401
 *     middleware/requireAuth.js returns for an expired session, which spent a
 *     user's strikes for a failure that was never their secret.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CipherChallengeHost } from './CipherChallenge';
import { requestMnemonic } from '../services/mnemonicAccess';
import { store, WALLET_VAULT_STORAGE_KEY } from '../store/store';
import { decryptMnemonic, encryptMnemonic, hashPin } from '../services/security';
import { notificationFeed } from '../services/notificationFeed';
import { notificationsApi } from '../services/notificationsApi';

const PHRASE = 'not a wallet and not bip39 — an encrypt-decrypt round-trip fixture with no entropy';
const OS_KEY = 'mallchain_os_v1_v14';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function carve(cipher: string) {
  const input = screen.getByLabelText(/Prefer typing/i) as HTMLInputElement;
  fireEvent.change(input, { target: { value: cipher } });
  fireEvent.click(screen.getByRole('button', { name: /Load typed cipher/i }));
}

/** The state a signing surface is called with on a legacy, unmigrated account. */
function seedLegacyWallet() {
  const w = store.state.wallet;
  w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
  w.mnemonic = PHRASE;
  w.pinHash = '';
  w.pinEncryptedMnemonic = '';
  w.secretMode = '';
  w.linkedOnServer = false;
  store.commit();
}

/** A device-raised feed entry by title, newest first, or undefined. */
function deviceEvent(title: RegExp) {
  return notificationFeed.getSnapshot().devices.find((d) => title.test(d.title));
}

describe('CipherChallengeHost', () => {
  beforeEach(() => {
    localStorage.clear();
    // A forced disconnect is durable now. Reset the singleton between cases so
    // the next legacy-wallet fixture is not immediately stripped by the prior
    // test's account tombstone.
    store.reset();
    notificationFeed.reset();
    // Producers only raise feed events for a signed-in account, and the store
    // is a module singleton — so the previous test's "wallet disconnected"
    // trail would otherwise still be sitting in the feed here.
    store.state.user.authed = true;
    store.state.user.id = 'cipher-test-user';
    // requestMnemonic() checks the transaction gate before it offers the wall, so
    // an account this fixture leaves unverified would never reach the UI under
    // test. kycLevel 2 is the value both decideTxGate and the backend's
    // requireKyc.js treat as settled, which keeps the wall on screen.
    store.state.user.kycLevel = 2;
    // The feed's POST is the server's business, not the wall's. Left unstubbed
    // it would race the shared fetch mock below for an unrelated reason.
    vi.spyOn(notificationsApi, 'send').mockResolvedValue({
      ok: false,
      error: 'feed sync is out of scope here',
      data: { ok: false, skipped: true, reason: 'not sent in this test' },
    });
    vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({
      matches: false, media: '', addEventListener: vi.fn(), removeEventListener: vi.fn(),
      addListener: vi.fn(), removeListener: vi.fn(),
    })));
    seedLegacyWallet();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    notificationFeed.reset();
    store.state.user.authed = false;
    store.state.user.id = '';
    localStorage.clear();
  });

  it('migrates a plaintext phrase to a cipher at the wallet gate, not by moving the user', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/api/wallet/pin/set-pin')
        ? jsonResponse(200, { ok: true, methods: ['cipher'], activeMethod: 'cipher', protectionVersion: 1, hasSecretSet: true })
        : jsonResponse(200, { ok: true, csrfToken: 'test-csrf' })
    )));
    render(<CipherChallengeHost />);
    const granted = requestMnemonic();

    // The enrollment wall, not the misleading "no keys here" card.
    await screen.findByText(/still sitting unencrypted/i);
    expect(screen.queryByText(/No wallet keys on this device/i)).toBeNull();

    carve('riverstone');
    fireEvent.click(screen.getByRole('button', { name: 'Engrave cipher' }));
    carve('riverstone');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm cipher' }));

    // The action that asked for the key goes through with the right phrase.
    await expect(granted).resolves.toBe(PHRASE);

    // And the plaintext is gone — from state, and from what a refresh reads.
    expect(store.state.wallet.mnemonic).toBe('');
    const onDisk = store.readPersistedWalletSecrets();
    expect(onDisk?.secretMode).toBe('cipher');
    const unlocked = await decryptMnemonic(onDisk!.pinEncryptedMnemonic, 'riverstone');
    expect(unlocked.decrypted).toBe(PHRASE);
    expect(JSON.parse(localStorage.getItem(OS_KEY)!).wallet.mnemonic).toBe('');
  }, 30000);

  it('unlocks with either enrolled method and opens that method\'s ciphertext', async () => {
    const pinHash = await hashPin('13579246');
    const cipherHash = await hashPin('riverstone19');
    const pinEncrypted = await encryptMnemonic(PHRASE, '13579246');
    const cipherEncrypted = await encryptMnemonic(PHRASE, 'riverstone19');
    const w = store.state.wallet;
    w.mnemonic = '';
    w.credentials = {
      pin: { hash: pinHash.hash!, encryptedMnemonic: pinEncrypted.encrypted! },
      cipher: { hash: cipherHash.hash!, encryptedMnemonic: cipherEncrypted.encrypted! },
    };
    // Legacy mirrors follow the active cipher, but the PIN must remain usable.
    w.pinHash = cipherHash.hash!;
    w.pinEncryptedMnemonic = cipherEncrypted.encrypted!;
    w.secretMode = 'cipher';
    w.activeProtectionMethod = 'cipher';
    w.protectionVersion = 2;
    w.linkedOnServer = true;
    store.commit();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/verify-pin')
        ? jsonResponse(200, {
            ok: true,
            valid: true,
            method: 'pin',
            methods: ['pin', 'cipher'],
            activeMethod: 'cipher',
            protectionVersion: 2,
          })
        : jsonResponse(200, { ok: true, csrfToken: 'test-csrf' })
    )));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();
    await screen.findByText(/Tap the glyphs of the cipher/i);
    carve('13579246');
    fireEvent.click(screen.getByRole('button', { name: /^Unlock$/i }));

    await expect(granted).resolves.toBe(PHRASE);
    expect(store.getEnrolledWalletMethods()).toEqual(['pin', 'cipher']);
  }, 30000);

  it('accepts a valid PIN stored under the legacy cipher slot when the server has no hash', async () => {
    const pinHash = await hashPin('13579246');
    const encrypted = await encryptMnemonic(PHRASE, '13579246');
    const w = store.state.wallet;
    w.mnemonic = '';
    w.credentials = { cipher: { hash: pinHash.hash!, encryptedMnemonic: encrypted.encrypted! } };
    w.activeProtectionMethod = 'cipher';
    w.protectionVersion = 0;
    store.commit();

    let setPinCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/verify-pin')) {
        return jsonResponse(400, { ok: false, code: 'no_pin_set', error: 'No wallet secret is set for this account.' });
      }
      if (url.includes('/pin-status')) {
        return jsonResponse(200, { ok: true, hasSecretSet: false, protectionVersion: 0, methods: [], activeMethod: '' });
      }
      if (url.includes('/set-pin')) {
        setPinCalls += 1;
        return jsonResponse(200, { ok: true, methods: ['pin'], activeMethod: 'pin', protectionVersion: 1, hasSecretSet: true });
      }
      return jsonResponse(200, { ok: true, csrfToken: 'test-csrf' });
    }));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();
    await screen.findByText(/Tap the glyphs of the cipher/i);
    carve('13579246');
    fireEvent.click(screen.getByRole('button', { name: /^Unlock$/i }));

    await expect(granted).resolves.toBe(PHRASE);
    expect(store.state.wallet.address).not.toBe('');
    expect(store.getActiveWalletMethod()).toBe('pin');
    await waitFor(() => expect(setPinCalls).toBe(1));
  }, 30000);

  it('unlocks with a correct cipher the server rejects, without spending a strike', async () => {
    // The stale-mirror case: the device holds a ciphertext this secret opens,
    // but the server's bcrypt mirror is from a legacy record and no longer
    // matches. Burning a strike here — and disconnecting on the third try —
    // would punish the person for the server's stale hash.
    const cipherHash = await hashPin('riverstone');
    const encrypted = await encryptMnemonic(PHRASE, 'riverstone');
    const w = store.state.wallet;
    w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
    w.mnemonic = '';
    w.credentials = { cipher: { hash: cipherHash.hash!, encryptedMnemonic: encrypted.encrypted! } };
    w.pinHash = cipherHash.hash!;
    w.pinEncryptedMnemonic = encrypted.encrypted!;
    w.secretMode = 'cipher';
    w.activeProtectionMethod = 'cipher';
    w.protectionVersion = 0;
    w.linkedOnServer = true;
    store.commit();

    let setPinCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/verify-pin')) {
        return jsonResponse(401, { ok: false, code: 'invalid_secret', valid: false, locked: false, attemptsRemaining: 2, error: 'Incorrect wallet secret' });
      }
      if (url.includes('/pin-status')) {
        return jsonResponse(200, { ok: true, hasSecretSet: true, protectionVersion: 0, methods: [], activeMethod: '' });
      }
      if (url.includes('/set-pin')) {
        setPinCalls += 1;
        return jsonResponse(200, { ok: true, methods: ['cipher'], activeMethod: 'cipher', protectionVersion: 1, hasSecretSet: true });
      }
      return jsonResponse(200, { ok: true, csrfToken: 'test-csrf' });
    }));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();
    await screen.findByText(/Tap the glyphs of the cipher/i);
    carve('riverstone');
    fireEvent.click(screen.getByRole('button', { name: /^Unlock$/i }));

    await expect(granted).resolves.toBe(PHRASE);
    // No strike, no disconnect, and the stale mirror was repaired by replacing
    // the legacy version-0 record with the hash that just unlocked.
    expect(store.state.wallet.address).toBe('mallchain1qlegacylegacylegacylegacylegxk3');
    expect(screen.queryByText(/Wrong cipher/i)).toBeNull();
    await waitFor(() => expect(setPinCalls).toBe(1));
  }, 30000);

  it('repairs a stale server mirror with the PIN method, not its legacy cipher slot', async () => {
    const pinHash = await hashPin('13579246');
    const encrypted = await encryptMnemonic(PHRASE, '13579246');
    const w = store.state.wallet;
    w.mnemonic = '';
    w.credentials = { cipher: { hash: pinHash.hash!, encryptedMnemonic: encrypted.encrypted! } };
    w.activeProtectionMethod = 'cipher';
    w.protectionVersion = 0;
    w.linkedOnServer = true;
    store.commit();

    const enrollments: Array<{ method?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/verify-pin')) {
        return jsonResponse(401, { ok: false, code: 'invalid_secret', valid: false, locked: false, attemptsRemaining: 2, error: 'Incorrect wallet secret' });
      }
      if (url.includes('/pin-status')) {
        return jsonResponse(200, { ok: true, hasSecretSet: true, protectionVersion: 0, methods: [], activeMethod: '' });
      }
      if (url.includes('/set-pin')) {
        enrollments.push(JSON.parse(String(init?.body)));
        return jsonResponse(200, { ok: true, methods: ['pin'], activeMethod: 'pin', protectionVersion: 1, hasSecretSet: true });
      }
      return jsonResponse(200, { ok: true, csrfToken: 'test-csrf' });
    }));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();
    await screen.findByText(/Tap the glyphs of the cipher/i);
    carve('13579246');
    fireEvent.click(screen.getByRole('button', { name: /^Unlock$/i }));

    await expect(granted).resolves.toBe(PHRASE);
    await waitFor(() => expect(enrollments).toHaveLength(1));
    expect(enrollments[0].method).toBe('pin');
    expect(store.getActiveWalletMethod()).toBe('pin');
    expect(screen.queryByText(/Wrong cipher/i)).toBeNull();
  }, 30000);

  it('opens the cipher blob even when the server labels the match as pin', async () => {
    // A legacy record can name a cipher match 'pin' (its hash sat in pinHash),
    // but this device has no pin credential — only the cipher one. Selecting the
    // blob by the server's label would report the device as missing its own keys.
    const cipherHash = await hashPin('riverstone19');
    const encrypted = await encryptMnemonic(PHRASE, 'riverstone19');
    const w = store.state.wallet;
    w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
    w.mnemonic = '';
    w.credentials = { cipher: { hash: cipherHash.hash!, encryptedMnemonic: encrypted.encrypted! } };
    w.pinHash = cipherHash.hash!;
    w.pinEncryptedMnemonic = encrypted.encrypted!;
    w.secretMode = 'cipher';
    w.activeProtectionMethod = 'cipher';
    w.protectionVersion = 2;
    w.linkedOnServer = true;
    store.commit();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/verify-pin')
        ? jsonResponse(200, { ok: true, valid: true, locked: false, method: 'pin', methods: ['pin'], activeMethod: 'pin', protectionVersion: 2 })
        : jsonResponse(200, { ok: true, csrfToken: 'test-csrf' })
    )));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();
    await screen.findByText(/Tap the glyphs of the cipher/i);
    carve('riverstone19');
    fireEvent.click(screen.getByRole('button', { name: /^Unlock$/i }));

    await expect(granted).resolves.toBe(PHRASE);
  }, 30000);

  it('records the method that actually unlocked as active, overriding a pin-first default', async () => {
    // Both methods enrolled, but nothing was ever recorded as active, so the
    // store falls back to "pin" and Security settings reported PIN active even
    // though the user unlocks with the cipher. The unlock itself is the
    // authoritative signal and must persist the cipher as the active method.
    const pinHash = await hashPin('13579246');
    const cipherHash = await hashPin('riverstone19');
    const pinEncrypted = await encryptMnemonic(PHRASE, '13579246');
    const cipherEncrypted = await encryptMnemonic(PHRASE, 'riverstone19');
    const w = store.state.wallet;
    w.mnemonic = '';
    w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
    w.credentials = {
      pin: { hash: pinHash.hash!, encryptedMnemonic: pinEncrypted.encrypted! },
      cipher: { hash: cipherHash.hash!, encryptedMnemonic: cipherEncrypted.encrypted! },
    };
    w.pinHash = pinHash.hash!;
    w.pinEncryptedMnemonic = pinEncrypted.encrypted!;
    w.secretMode = '';
    w.activeProtectionMethod = '';
    w.protectionVersion = 2;
    w.linkedOnServer = true;
    store.commit();
    // The pin-first default is exactly the wrong label this test is fixing.
    expect(store.getActiveWalletMethod()).toBe('pin');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/verify-pin')
        ? jsonResponse(200, { ok: true, valid: true, locked: false, method: 'pin', methods: ['pin', 'cipher'], activeMethod: 'pin', protectionVersion: 2 })
        : jsonResponse(200, { ok: true, csrfToken: 'test-csrf' })
    )));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();
    await screen.findByText(/Tap the glyphs of the cipher/i);
    carve('riverstone19');
    fireEvent.click(screen.getByRole('button', { name: /^Unlock$/i }));

    await expect(granted).resolves.toBe(PHRASE);
    await waitFor(() => expect(store.getActiveWalletMethod()).toBe('cipher'));
    expect(store.readPersistedWalletSecrets()?.activeProtectionMethod).toBe('cipher');
  }, 30000);

  it('unlocks a PIN-only device at the PIN field, without engraving a cipher', async () => {
    // The reported bug had two halves: a wallet secured only with a numeric PIN
    // was met by the glyph wall it could not answer, and the fallback that did
    // verify the PIN then threw the unlock away and demanded a cipher.
    const pinHash = await hashPin('24681357');
    const encrypted = await encryptMnemonic(PHRASE, '24681357');
    const w = store.state.wallet;
    w.mnemonic = '';
    w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
    w.credentials = { pin: { hash: pinHash.hash!, encryptedMnemonic: encrypted.encrypted! } };
    w.pinHash = pinHash.hash!;
    w.pinEncryptedMnemonic = encrypted.encrypted!;
    w.secretMode = '';
    w.activeProtectionMethod = 'pin';
    w.protectionVersion = 2;
    w.linkedOnServer = true;
    store.commit();

    const enrollments: Array<{ method?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/verify-pin')) {
        return jsonResponse(200, { ok: true, valid: true, locked: false, method: 'pin', methods: ['pin'], activeMethod: 'pin', protectionVersion: 2 });
      }
      if (url.includes('/pin/set-pin') || url.includes('/rotate')) {
        enrollments.push(JSON.parse(String(init?.body)));
        return jsonResponse(200, { ok: true, methods: ['pin'], activeMethod: 'pin', protectionVersion: 3, hasSecretSet: true });
      }
      return jsonResponse(200, { ok: true, csrfToken: 'test-csrf' });
    }));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();

    await screen.findByText(/Enter the 4-8 digit PIN for this wallet/i);
    expect(screen.queryByText(/Tap the glyphs of the cipher/i)).toBeNull();

    fireEvent.change(screen.getByLabelText(/PIN entry/i), { target: { value: '24681357' } });
    fireEvent.click(screen.getByRole('button', { name: /^Unlock$/i }));

    // Unlocking is not enrolling: the action proceeds with the phrase and no
    // second secret is imposed on a person who never asked for one.
    await expect(granted).resolves.toBe(PHRASE);
    expect(screen.queryByText(/Choose your cipher/i)).toBeNull();
    expect(enrollments.filter((e) => e.method === 'cipher')).toHaveLength(0);
    expect(store.getActiveWalletMethod()).toBe('pin');
  }, 30000);

  it('offers the PIN as an equal way through the cipher wall', async () => {
    const pinHash = await hashPin('13579246');
    const cipherHash = await hashPin('riverstone19');
    const pinEncrypted = await encryptMnemonic(PHRASE, '13579246');
    const cipherEncrypted = await encryptMnemonic(PHRASE, 'riverstone19');
    const w = store.state.wallet;
    w.mnemonic = '';
    w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
    w.credentials = {
      pin: { hash: pinHash.hash!, encryptedMnemonic: pinEncrypted.encrypted! },
      cipher: { hash: cipherHash.hash!, encryptedMnemonic: cipherEncrypted.encrypted! },
    };
    w.pinHash = pinHash.hash!;
    w.pinEncryptedMnemonic = pinEncrypted.encrypted!;
    w.secretMode = '';
    w.activeProtectionMethod = 'cipher';
    w.protectionVersion = 2;
    w.linkedOnServer = true;
    store.commit();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/verify-pin')
        ? jsonResponse(200, { ok: true, valid: true, locked: false, method: 'pin', methods: ['pin', 'cipher'], activeMethod: 'cipher', protectionVersion: 2 })
        : jsonResponse(200, { ok: true, csrfToken: 'test-csrf' })
    )));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();
    await screen.findByText(/Tap the glyphs of the cipher/i);

    // The wall's PIN escape used to be hidden whenever a cipher was enrolled —
    // which is every wallet that ever took one — so both secrets meant only one
    // of them was actually usable here.
    fireEvent.click(screen.getByRole('button', { name: /Unlock with your PIN/i }));
    await screen.findByText(/Enter the 4-8 digit PIN for this wallet/i);

    fireEvent.change(screen.getByLabelText(/PIN entry/i), { target: { value: '13579246' } });
    fireEvent.click(screen.getByRole('button', { name: /^Unlock$/i }));

    await expect(granted).resolves.toBe(PHRASE);
    expect(store.getActiveWalletMethod()).toBe('pin');
  }, 30000);

  it('offers create-or-connect rather than an import for a device that holds no keys', async () => {
    // The other half of the case above: an account that has passed KYC but has
    // not created a wallet yet. There is no phrase on this device to migrate
    // and none to unlock, so the only honest answer is the connect flow — which
    // offers both creating a wallet and importing an existing phrase.
    const w = store.state.wallet;
    w.address = '';
    w.mnemonic = '';
    w.pinEncryptedMnemonic = '';
    w.secretMode = '';
    store.commit();

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();

    await screen.findByText(/No wallet keys on this device/i);
    // Not the enrollment wall, and not a silent failure either.
    expect(screen.queryByRole('button', { name: /Engrave cipher/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Create or connect wallet/i }));

    await expect(granted).resolves.toBeNull();
    expect(window.location.hash).toBe('#/wallet/connect');
  });

  it('takes the wallet off the device on the third wrong cipher, as the real backend answers', async () => {
    // 401 + attemptsRemaining 2, then 1, then the third failure carries
    // `locked: true` AND `attemptsRemaining: 0`.
    let seen = 0;
    const { granted } = await driveWall(() => {
      seen += 1;
      return seen < 3
        ? jsonResponse(401, { ok: false, error: 'Incorrect PIN', code: 'invalid_secret', valid: false, locked: false, attemptsRemaining: 3 - seen })
        : jsonResponse(401, { ok: false, error: 'Too many failed attempts. Account locked for 5 minutes.', code: 'invalid_secret', valid: false, locked: true, remainingTime: 300, attemptsRemaining: 0 });
    }, (n) => screen.findByText(new RegExp(`${3 - n} attempt`)));

    await expectDisconnected(granted);
  }, 30000);

  it('disconnects even when the server reports attempts it does not own', async () => {
    // An unhardened (or differently configured) /verify-pin that keeps saying
    // "plenty left" must not become permission to keep guessing here.
    const { granted } = await driveWall(
      () => jsonResponse(401, { ok: false, valid: false, code: 'invalid_secret', attemptsRemaining: 99 }),
      (n) => screen.findByText(new RegExp(`${3 - n} attempt`)),
    );

    await expectDisconnected(granted);
  }, 30000);

  it('does not spend a strike on a session that ran out mid-unlock', async () => {
    let seen = 0;
    const { granted } = await driveWall(() => {
      seen += 1;
      // middleware/requireAuth.js answers an expired session with code
      // 'session_expired' and no attempt count at all — see handoff §4.
      return seen === 2
        ? jsonResponse(401, { error: 'session_expired', code: 'session_expired', cooldownMinutes: 15 })
        : jsonResponse(401, { ok: false, valid: false, code: 'invalid_secret', attemptsRemaining: 99 });
    }, undefined, 2);

    expect(await screen.findByText(/session ran out/i)).toBeTruthy();
    // One wrong cipher counted; the session failure did not, so the wallet is
    // still here with two strikes in reserve.
    expect(store.state.wallet.pinEncryptedMnemonic).not.toBe('');
    expect(store.state.wallet.address).not.toBe('');
    expect(deviceEvent(/disconnected/i)).toBeUndefined();

    // Closing the wall is a cancel, not a verdict — nothing was ever burned.
    fireEvent.click(screen.getByRole('button', { name: /×|close/i }));
    await expect(granted).resolves.toBeNull();
  }, 30000);

  /** Type wrong ciphers at the wall, awaiting `afterStrike` between them. */
  async function driveWall(onVerify: () => Response, afterStrike?: (n: number) => Promise<unknown>, strikes = 3) {
    const encrypted = await encryptMnemonic(PHRASE, 'riverstone');
    const w = store.state.wallet;
    w.mnemonic = '';
    w.pinEncryptedMnemonic = encrypted.encrypted!;
    w.pinHash = '$2b$10$localhashplaceholderlocalhashplaceholderlocalhashplac';
    w.secretMode = 'cipher';
    w.address = 'mallchain1qlegacylegacylegacylegacylegxk3';
    w.linkedOnServer = true;
    store.commit();

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
      String(input).includes('/verify-pin')
        ? onVerify()
        : jsonResponse(200, { ok: true, csrfToken: 'test-csrf' })
    )));

    render(<CipherChallengeHost />);
    const granted = requestMnemonic();
    await screen.findByText(/Tap the glyphs of the cipher/i);

    for (let i = 1; i <= strikes; i += 1) {
      carve(`zzzz${i}`);
      fireEvent.click(screen.getByRole('button', { name: /Unlock/i }));
      if (i < strikes && afterStrike) await afterStrike(i);
      // Wait for the wall to become actionable again before the next carve. A
      // wrong secret now runs a local bcrypt/AES check before it burns a strike,
      // so the button reads "Verifying…" for a beat longer than one tick.
      else if (i < strikes) await waitFor(() => expect(screen.getByRole('button', { name: /Unlock/i })).toBeTruthy());
    }
    // Wrapped, so `await driveWall(...)` cannot resolve the wallet promise for
    // the caller — the test has to decide when to look at it.
    return { granted };
  }

  async function expectDisconnected(granted: Promise<string | null>) {
    await expect(granted).resolves.toBeNull();
    await waitFor(() => expect(store.state.wallet.pinEncryptedMnemonic).toBe(''));
    expect(store.state.wallet.pinHash).toBe('');
    expect(store.state.wallet.address).toBe('');
    expect(store.state.wallet.secretMode).toBe('');
    expect(store.state.wallet.linkedOnServer).toBe(false);
    // Nothing is left behind to unlock a second time, and no countdown to sit
    // out waiting for another guess.
    expect(store.readPersistedWalletSecrets()).toBeNull();
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
    expect(screen.queryByText(/Account locked for/i)).toBeNull();
    // The disconnect is announced on the live feed, not to a private array in
    // the store. Deferred for the circular-import reason in store.ts, so wait
    // for the feed module to arrive rather than assert on a tick.
    await waitFor(() => expect(deviceEvent(/disconnected after 3 failed verifications/i)).toBeTruthy());
    expect(deviceEvent(/disconnected/i)!.kind).toBe('system');
  }
});
