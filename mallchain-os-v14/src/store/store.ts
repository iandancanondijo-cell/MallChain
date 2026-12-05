/**
 * Mallchain Mission Control v14 — shared reactive store.
 *
 * Mirrors the dashboard's `mallchain_os_v1` localStorage concept:
 *  - single source of truth, persisted to localStorage
 *  - pub/sub: subscribe(listener) fires on every mutation
 *  - applyTx: the ONE mutation path — validate → mutate balances →
 *    record transaction → notification → activity → notify subscribers
 *  - store starts empty; every module reads real data from the backend.
 */
import { config } from '../services/config';
import { detectDefaultCurrency } from '../services/locale';
import { ADDRESS_BOOK_STORAGE_KEY } from '../services/addressBookStore';
import { clearSessionDraft } from '../services/sessionDraft';
// Type-only: the runtime modules stay behind the dynamic import in
// pushNotification, so this never joins the api → auth → store cycle.
import type { NotifCategory, NotifKind } from '../services/notificationsApi';
import type { LocalOrder } from '../services/marketplaceOrders';
import { getSecureWalletBootstrap, isSecureWalletMode } from '../services/secureWalletBootstrap';
import { clearSecureWalletEnvelope, saveSecureWalletEnvelope } from '../services/secureWalletRepository';
import { clearColdSession, isColdSessionAttachedFor } from '../services/coldSession';

export const OS_KEY = 'mallchain_os_v1_v14';
export const WALLET_VAULT_STORAGE_KEY = 'mallchain_vault';
/**
 * Account-scoped tombstone for a deliberate device-local disconnect. It is
 * written before OS_KEY so another tab cannot repersist an older connected
 * wallet over the disconnect, and it survives a reload even if that tab has not
 * processed the whole-state storage event yet. The value is the account id (or
 * "device" for a signed-out wallet), never key material.
 */
export const WALLET_DISCONNECT_STORAGE_KEY = 'mallchain_wallet_disconnected';

/**
 * Security model for wallet secrets:
 *
 *   st.wallet.pinEncryptedMnemonic — the recovery phrase encrypted with
 *     the user's wallet secret via AES-256-GCM (PBKDF2-SHA256, 250k
 *     iterations, fresh random salt + IV per encryption —
 *     services/security.ts). Since the Crypt Cipher Wall replaced numeric
 *     PINs the secret is the ordered glyph sequence the user engraved
 *     (st.wallet.secretMode === 'cipher'); wallets enrolled before that
 *     switch keep working with their digits (secretMode === '').
 *     PERSISTED to localStorage alongside the rest of the store so the
 *     wallet survives a browser refresh; without this the user is locked
 *     out of every signing operation the moment they reload, and the
 *     modal misreports it as a never-ending "wrong cipher".
 *
 *   st.wallet.pinHash — bcrypt(10) hash of the same secret. PERSISTED too
 *     — it's what the local verifyPin() fallback checks before the modal
 *     attempts the expensive PBKDF2/AES-GCM decrypt, and what the server
 *     mirrors for rate-limited verification. Both fields are useless
 *     without the secret itself: PBKDF2 × 250k makes guessing offline
 *     infeasible, and AES-GCM's auth tag rejects tampered ciphertext
 *     before any plaintext is exposed. The 24-word phrase backup (held by
 *     the user, never written anywhere we can read) remains the recovery
 *     path if the cipher itself is lost.
 *
 *   Plaintext mnemonic (st.wallet.mnemonic) is still stripped from
 *     localStorage — it's only ever populated by legacy wallets awaiting
 *     encryption migration, and features/wallet/credentialSave.ts wipes it the
 *     moment a cipher has been proven to open the encrypted copy.
 *
 *   The in-memory `memoryWalletSecrets` mirror below is kept for fast
 *   reads only; localStorage remains the source of truth, written through
 *   persistMainStore() on every commit and rehydrated by Store.load() on
 *   the next page load. Cross-tab snapshots never borrow secrets from the
 *   old mirror — doing so could resurrect a wallet after a disconnect.
 */
export type WalletProtectionMethod = 'pin' | 'cipher';

export interface StoredWalletCredential {
  hash: string;
  encryptedMnemonic: string;
}

/**
 * Where a device-backed cold wallet lives. The phrase itself is NOT here — the
 * drive file holds it (encrypted) and the tab holds it in memory only after an
 * attach. These fields are just enough to recognise the drive again.
 */
export interface ColdWalletBinding {
  fileName: string;
  deviceLabel: string;
  address: string;
  publicKey: string;
  derivationPath: string;
  /** When the signed manifest was written to the drive. */
  signedAt: number;
}

export interface WalletSecrets {
  pinEncryptedMnemonic: string;
  pinHash: string;
  secretMode: '' | 'cipher';
  credentials?: Partial<Record<WalletProtectionMethod, StoredWalletCredential>>;
  protectionVersion?: number;
  activeProtectionMethod?: WalletProtectionMethod | '';
}
let memoryWalletSecrets: WalletSecrets | null = null;

/* ---------------- types ---------------- */

export interface Balance {
  MALL: number;
  MLPTS: number;
  USD_M: number;
  KES: number;
  EUR: number;
  GBP: number;
}

export interface Tx {
  id: string;
  type: string; // send | receive | swap | stake | unstake | reward | penalty | claim | escrow | ...
  amount: number;
  asset: string;
  status: 'pending' | 'confirmed' | 'failed';
  to?: string;
  from?: string;
  fee?: number;
  ts: number;
  note?: string;
}

export interface Activity {
  id: string;
  text: string;
  icon?: string;
  ts: number;
}

export interface AppState {
  version: number;
  user: {
    id: string;
    authed: boolean;
    name: string;
    email: string;
    phone: string;
    avatarInitial: string;
    avatarUrl: string | null;
    bio: string;
    frozen: boolean;
    frozenReason: string | null;
    kycLevel: number;
    role: 'user' | 'admin' | 'superadmin';
    hasBadge: boolean;
    /**
     * The wallet address attached to the authenticated account on the server.
     * This is account state, not proof that this browser holds its signing
     * keys. Keep it separate from wallet.address so a second device can show
     * the real balance without claiming it can sign.
     */
    walletAddress?: string | null;
    // Set on login when role==='admin'. null for superadmin/users. Used by
    // AdminApp to land category admins directly in their category window
    // and gate the Reports UI on its own category.
    adminCategory: 'users' | 'blockchain' | 'validator' | 'kyc' | 'mining' | 'treasury' | 'marketplace' | 'mlpts' | 'reports' | null;
  };
  balances: Balance;
  txs: Tx[];
  activity: Activity[];
  prefs: {
    accent: 'gold' | 'cyan' | 'purple' | 'emerald';
    /** Any real ISO 4217 code — see services/locale.ts for auto-detection and services/currency.ts for conversion. */
    currency: string;
    lang: 'EN' | 'FR' | 'ES' | 'SW';
  };
  settings: {
    theme: 'dark';
    network: string;
  };
  wallet: {
    address: string;
    accountId: string;
    /**
     * The account (User._id) this device's key material belongs to. Stamped
     * when the wallet is saved while signed in, and kept across sign-out so a
     * session ending does not cost the user their encrypted wallet. A different
     * account signing in on this browser drops it instead of inheriting it —
     * see store.adoptAccount(). Empty only for legacy snapshots, which adopt
     * the first account that signs in.
     */
    ownerId: string;
    chainId: string;
    /**
     * Legacy field — new wallets never write a plaintext mnemonic here at
     * all (see features/wallet/credentialSave.ts and
     * services/mnemonicAccess.ts). Only ever non-empty for an account
     * created before PIN-gating existed; CipherChallenge.tsx detects that
     * on the next request for the key and migrates it into
     * pinEncryptedMnemonic (with Security Settings offering the same flow on
     * demand), then clears this field. Never read this directly for signing —
     * use requestMnemonic() instead.
     */
    mnemonic: string;
    createdAt: number;
    requests: Array<{ id: string; amount: number; note: string; status: 'pending' | 'paid'; ts: number }>;
    /** bcrypt hash of the wallet PIN; empty string if no PIN has been set yet (only possible pre-migration). */
    pinHash: string;
    /** The real, canonical mnemonic storage — PIN-encrypted (services/security.ts encryptMnemonic). Decrypted on demand via requestMnemonic(), never held in plaintext in the store. */
    pinEncryptedMnemonic: string;
    /**
     * Which secret protects the key material above:
     *   'cipher' — a Crypt Cipher Wall glyph sequence (services/security.ts
     *              validateSecretFormat); pinEncryptedMnemonic/pinHash are
     *              derived from that string.
     *   ''       — legacy 4-8 digit PIN (pre-Cipher-Wall wallets, or not yet
     *              set). Digits still verify everywhere; Security Settings
     *              offers the one-time migration to a cipher.
     * Not itself secret — safe to keep in the plain localStorage copy.
     */
    secretMode: '' | 'cipher';
    /**
     * Method-specific credential copies. PIN and cipher may both be enrolled;
     * each encrypts the same recovery phrase independently. The legacy fields
     * above mirror whichever method is active so older consumers keep working.
     */
    credentials?: Partial<Record<WalletProtectionMethod, StoredWalletCredential>>;
    protectionVersion?: number;
    activeProtectionMethod?: WalletProtectionMethod | '';
    /**
     * When the person confirmed they keep this wallet's recovery phrase in
     * cold storage — written on paper or a hardware device kept offline.
     * This is an attestation about the *offline master copy*: the encrypted
     * copy on this device still exists so everyday signing keeps working.
     * 0 means never confirmed.
     */
    coldStorageConfirmedAt: number;
    /**
     * Present only for a wallet whose signing keys live on a removable drive.
     * When set, this device keeps no ciphertext for the phrase: after a reload
     * or an explicit detach the wallet is watch-only until the drive is
     * reconnected and its signed manifest verified.
     */
    coldWallet: ColdWalletBinding | null;
    /**
     * True only when the backend has CONFIRMED that this exact local wallet
     * address is linked to the signed-in account (User.walletAddress) —
     * seeded from GET /api/auth/me at boot and set by a successful
     * POST /api/auth/link-wallet (services/auth.ts linkWallet). A locally
     * present address is NOT enough: /api/send/* rejects broadcasts with
     * 403 wallet_not_linked unless the server link exists, so the "Connected"
     * badges key off this flag, not just st.wallet.address.
     */
    linkedOnServer: boolean;
    /**
     * True after this browser deliberately dropped the wallet. The account
     * session remains valid, but server-link hydration and cross-tab snapshots
     * must not reseed an address or old credentials until the person explicitly
     * starts a new connection.
     */
    deviceDisconnected: boolean;
  };
  marketplace: {
    cart: Array<{ id: string; qty: number }>;
    wishlist: string[];
    // LocalOrder is the storefront's row: a purchase as this browser knows it,
    // which may be the server's receipt (recorded: true, id MLC-YYMMDD-…) or a
    // device-local one (id ord-…) when the account record could not be saved.
    // Fund custody is never in here — it is the x/marketplace escrow named by
    // escrowId (services/marketplaceTx.ts).
    orders: LocalOrder[];
  };
  staking: {
    delegated: number;
    apy: number;
    pendingUnstake: number;
    cooldownEnds: number | null;
    history: Array<{ id: string; type: string; amount: number; ts: number }>;
  };
  governance: {
    proposals: Array<{
      id: string;
      title: string;
      body: string;
      options: string[];
      votes: number[];
      quorum: number;
      status: 'active' | 'pending' | 'passed' | 'defeated';
      comments: Array<{ author: string; text: string; ts: number }>;
      createdByMe: boolean;
      ts: number;
    }>;
  };
  mines: {
    campaigns: Campaign[];
    participations: Participation[];
    submissions: Submission[];
    earnings: Array<{ day: string; v: number }>;
    hist: Array<{ d: string; ev: Array<{ ico: string; t: string; s: string; a: number; pos: boolean }> }>;
    created: Array<{ id: string; name: string; budget: number; spent: number; status: string }>;
    campAnalytics: Record<string, { views: number; clicks: number; trend: number[] }>;
    pendCount: number;
  };
  validators: ValidatorsSlice;
  explorer: {
    blocks: Array<{ h: number; txs: number; ts: number; hash: string }>;
    txs: Array<{ hash: string; from: string; to: string; val: number; ts: number }>;
  };
  messaging: {
    conversations: Array<{
      id: string;
      name: string;
      messages: Array<{ from: 'me' | 'them'; text: string; ts: number; typing?: boolean }>;
      unread: number;
      typing: boolean;
    }>;
  };
  referrals: {
    code: string;
    earned: number;
    count: number;
    claimed: number;
  };
  contracts: Array<{ id: string; name: string; addr: string; type: string; txs: number }>;
  learning: boolean[];
  socialTasks: boolean[];
  /** Durable-tier in-progress wizard/flow state, keyed by flow id. See hooks/useWizard.ts. */
  flows: Record<string, { step: string; data: Record<string, unknown>; updatedAt: number }>;
}

export interface Campaign {
  id: string;
  name: string;
  creator: string;
  reward: number;
  platform: string;
  participants: number;
  max: number;
  remaining: number;
  diff: 'Easy' | 'Medium' | 'Hard';
  eta: string;
  validators: number;
  verified: boolean;
  desc: string;
  conf: number;
  completion: number;
  avgApprove: string;
  rpm: number;
  reputation: number;
  trust: number;
  country: string;
  budget?: number;
  spent?: number;
}

export interface Participation {
  id: string;
  campaign: string;
  status: 'inprogress' | 'pending' | 'approved' | 'rejected';
  steps: number;
  ts: string;
  reward: number;
  appealAvailable?: boolean;
  rejectReason?: string;
}

export interface Submission {
  id: string;
  pid: string;
  campaign: string;
  wallet: string;
  ai: number;
  human: number;
  need: number;
  status: 'voting' | 'approved' | 'rejected';
  reason: string | null;
  reward: number;
  plat: string;
  appealOf?: string;
}

export interface ValidatorsSlice {
  application: Record<string, unknown> | null;
  eligibility: { checks: Array<{ ok: boolean; label: string }>; eligible: boolean; ts: string } | null;
  stakeLocked: number;
  stakeTx: string | null;
  training: { score: number; passed: boolean; attempts: number; ts: string } | null;
  /** In-progress quiz position, separate from `training` (which only holds a completed attempt's result). */
  trainingInProgress: { idx: number; score: number } | null;
  approval: { start: string; ends: string; approved: boolean } | null;
  daily: {
    reviewed: number;
    approved: number;
    rejected: number;
    matched: number;
    incorrect: number;
    reward: number;
  };
  reputation: { accuracy: number; votes: number; correct: number; incorrect: number; fraud: number; speed: number; trust: number; rank: string };
  strikes: number;
  weekly: Array<{ w: string; reviewed: number; approved: number; matched: number; reward: number; acc: number }>;
  reviews: Array<Record<string, unknown>>;
  assignments: Array<Record<string, unknown>>;
  calculator: {
    mode: 'projection' | 'breakeven';
    inputs: { reviews: number; days: number; acc: number; penalty: boolean; strike: boolean; cons: number };
    stake: number;
    result: { gross: number; net: number; mult: number; tier: number; repEnd: number; effective: number };
  };
  rewardsLeaderboard: { validators: Array<Record<string, unknown>>; ts: number };
}

/* ---------------- base state ---------------- */

function emptyWallet(deviceDisconnected = false): AppState['wallet'] {
  return {
    address: '',
    accountId: '',
    ownerId: '',
    chainId: '',
    mnemonic: '',
    createdAt: 0,
    requests: [],
    pinHash: '',
    pinEncryptedMnemonic: '',
    secretMode: '',
    credentials: {},
    protectionVersion: 0,
    activeProtectionMethod: '',
    coldStorageConfirmedAt: 0,
    coldWallet: null,
    linkedOnServer: false,
    deviceDisconnected,
  };
}

/** Restore the method-specific shape from a pre-dual-credential save. */
function normalizeWalletCredentials(wallet: AppState['wallet']): void {
  const credentials: Partial<Record<WalletProtectionMethod, StoredWalletCredential>> = {
    ...(wallet.credentials || {}),
  };
  if (wallet.pinEncryptedMnemonic && wallet.pinHash) {
    const legacyMethod: WalletProtectionMethod = wallet.secretMode === 'cipher' ? 'cipher' : 'pin';
    if (!credentials[legacyMethod]) {
      credentials[legacyMethod] = {
        hash: wallet.pinHash,
        encryptedMnemonic: wallet.pinEncryptedMnemonic,
      };
    }
  }
  wallet.credentials = credentials;
  const requested = wallet.activeProtectionMethod;
  const legacyMethod = legacyMethodFromWallet(wallet);
  const active = requested && credentials[requested]
    ? requested
    : legacyMethod && credentials[legacyMethod]
      ? legacyMethod
      : credentials.pin
        ? 'pin'
        : credentials.cipher
          ? 'cipher'
          : '';
  wallet.activeProtectionMethod = active;
  const credential = active ? credentials[active] : undefined;
  if (credential) {
    wallet.pinHash = credential.hash;
    wallet.pinEncryptedMnemonic = credential.encryptedMnemonic;
    wallet.secretMode = active === 'cipher' ? 'cipher' : '';
  }
}

function legacyMethodFromWallet(wallet: AppState['wallet']): WalletProtectionMethod | '' {
  return wallet.secretMode === 'cipher' ? 'cipher' : wallet.pinHash ? 'pin' : '';
}

function snapshotWalletSecrets(wallet: AppState['wallet']): WalletSecrets | null {
  const credentials: Partial<Record<WalletProtectionMethod, StoredWalletCredential>> = {
    ...(wallet.credentials || {}),
  };
  if (wallet.pinEncryptedMnemonic && wallet.pinHash) {
    const method = legacyMethodFromWallet(wallet);
    if (method && !credentials[method]) {
      credentials[method] = { hash: wallet.pinHash, encryptedMnemonic: wallet.pinEncryptedMnemonic };
    }
  }
  if (!credentials.pin && !credentials.cipher) return null;
  return {
    pinEncryptedMnemonic: wallet.pinEncryptedMnemonic,
    pinHash: wallet.pinHash,
    secretMode: wallet.secretMode === 'cipher' ? 'cipher' : '',
    credentials,
    protectionVersion: wallet.protectionVersion || 0,
    activeProtectionMethod: wallet.activeProtectionMethod || '',
  };
}

function applyWalletSecrets(wallet: AppState['wallet'], secrets: WalletSecrets): void {
  wallet.credentials = { ...(secrets.credentials || {}) };
  wallet.protectionVersion = secrets.protectionVersion || 0;
  wallet.activeProtectionMethod = secrets.activeProtectionMethod || '';
  wallet.pinHash = secrets.pinHash || '';
  wallet.pinEncryptedMnemonic = secrets.pinEncryptedMnemonic || '';
  wallet.secretMode = secrets.secretMode === 'cipher' ? 'cipher' : '';
  normalizeWalletCredentials(wallet);
}

/** Remove every credential-bearing field without touching wallet metadata. */
function clearWalletSecrets(wallet: AppState['wallet']): void {
  wallet.pinHash = '';
  wallet.pinEncryptedMnemonic = '';
  wallet.secretMode = '';
  wallet.credentials = {};
  wallet.protectionVersion = 0;
  wallet.activeProtectionMethod = '';
}

/** The localStorage copy must never contain native secure-store credentials. */
function withoutWalletSecrets(wallet: AppState['wallet']): AppState['wallet'] {
  const copy = { ...wallet, credentials: { ...(wallet.credentials || {}) } };
  clearWalletSecrets(copy);
  return copy;
}

/** True when the wallet holds something that can sign (or can still be unlocked into a signer). */
function walletHasKeyMaterial(wallet: AppState['wallet']): boolean {
  return !!wallet.address && !!(
    wallet.pinEncryptedMnemonic
    || wallet.mnemonic
    || wallet.credentials?.pin
    || wallet.credentials?.cipher
    // A drive-bound wallet still counts as "the device's wallet": the binding
    // keeps it owned by one account and lets the drive re-open it. The phrase
    // itself is not here.
    || wallet.coldWallet
  );
}

function secureWalletFingerprint(address: string, accountId: string, secrets: WalletSecrets | null): string {
  return JSON.stringify({ address, accountId, secrets });
}

function emptyState(): AppState {
  return {
    version: 14,
    user: {
      id: '',
      authed: false,
      name: '',
      email: '',
      phone: '',
      avatarInitial: 'C',
      avatarUrl: null,
      bio: '',
      frozen: false,
      frozenReason: null,
      kycLevel: 1,
      role: 'user',
      hasBadge: false,
      walletAddress: null,
      // 'adminCategory' is set on login when role==='admin'. null for
      // superadmin/users. AdminApp uses this to land them directly in their
      // category window — category admins cannot navigate to other
      // categories, the route simply doesn't exist for them.
      adminCategory: null,
    },
    balances: { MALL: 0, MLPTS: 0, USD_M: 0, KES: 0, EUR: 0, GBP: 0 },
    txs: [],
    activity: [],
    prefs: { accent: 'gold', currency: detectDefaultCurrency(), lang: 'EN' },
    settings: { theme: 'dark', network: config.network },
    wallet: emptyWallet(),
    marketplace: { cart: [], wishlist: [], orders: [] },
    staking: { delegated: 0, apy: 0, pendingUnstake: 0, cooldownEnds: null, history: [] },
    governance: { proposals: [] },
    mines: {
      campaigns: [],
      participations: [],
      submissions: [],
      earnings: [],
      hist: [],
      created: [],
      campAnalytics: {},
      pendCount: 0,
    },
    validators: emptyValidators(),
    explorer: { blocks: [], txs: [] },
    messaging: { conversations: [] },
    referrals: { code: '', earned: 0, count: 0, claimed: 0 },
    contracts: [],
    learning: [false, false, false, false],
    socialTasks: [false, false, false, false],
    flows: {},
  };
}

function emptyValidators(): ValidatorsSlice {
  return {
    application: null,
    eligibility: null,
    stakeLocked: 0,
    stakeTx: null,
    training: null,
    trainingInProgress: null,
    approval: null,
    daily: { reviewed: 0, approved: 0, rejected: 0, matched: 0, incorrect: 0, reward: 0 },
    reputation: { accuracy: 0, votes: 0, correct: 0, incorrect: 0, fraud: 0, speed: 0, trust: 0, rank: 'Unranked' },
    strikes: 0,
    weekly: [],
    reviews: [],
    assignments: [],
    calculator: {
      mode: 'projection',
      inputs: { reviews: 20, days: 26, acc: 92, penalty: true, strike: true, cons: 85 },
      stake: 500,
      result: { gross: 0, net: 0, mult: 1, tier: 0, repEnd: 92, effective: 100 },
    },
    rewardsLeaderboard: { validators: [], ts: 0 },
  };
}

/* ---------------- store ---------------- */

class Store {
  state: AppState;
  private listeners = new Set<() => void>();
  /**
   * Why the last localStorage read or write failed, or null when storage is
   * healthy. Screens consult this before claiming anything was saved: the
   * in-memory state is always whatever was just assigned, so it cannot
   * answer whether the browser kept it.
   */
  storageError: string | null = null;

  /** Serialized OS-keychain writes. Metadata commits stay synchronous. */
  private secureWriteChain: Promise<boolean> = Promise.resolve(true);
  private secureSnapshotFingerprint: string | null = null;
  private securePersistedSecrets: WalletSecrets | null = null;
  private securePersistedAddress = '';
  private securePersistedAccountId = '';

  constructor() {
    this.state = this.load();
  }

  private readDisconnectAccount(): string | null {
    try {
      return localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY);
    } catch {
      return null;
    }
  }

  private disconnectMarkerApplies(accountId: string): boolean {
    const marked = this.readDisconnectAccount();
    return marked === 'device' || (!!marked && marked === accountId);
  }

  private writeDisconnectMarker(accountId: string): boolean {
    try {
      // This write deliberately happens before OS_KEY. If another tab commits
      // an older connected snapshot in between, its persist path sees the
      // tombstone and strips the wallet instead of bringing the keys back.
      localStorage.setItem(WALLET_DISCONNECT_STORAGE_KEY, accountId || 'device');
      return true;
    } catch (error) {
      this.storageError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return false;
    }
  }

  /** Remove device-local key copies and the mnemonic-bearing setup draft. */
  private clearWalletArtifacts(): boolean {
    let removed = true;
    let failure: string | null = null;
    try {
      localStorage.removeItem(WALLET_VAULT_STORAGE_KEY);
    } catch (error) {
      removed = false;
      failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    if (!clearSessionDraft('walletCreate')) {
      removed = false;
      failure ??= 'sessionStorage: the wallet setup draft could not be removed';
    }
    if (failure) this.storageError = failure;
    return removed;
  }

  /**
   * Fail closed whenever either the durable tombstone or the in-memory flag
   * says this device disconnected. Called before every persist so a stale tab
   * cannot write its old address/ciphertext back over that decision.
   */
  private enforceWalletDisconnect(): boolean {
    if (!this.state.wallet.deviceDisconnected && !this.disconnectMarkerApplies(this.state.user.id)) {
      return false;
    }
    this.state.wallet = emptyWallet(true);
    memoryWalletSecrets = null;
    this.clearWalletArtifacts();
    return true;
  }

  private load(): AppState {
    let parsed: AppState | null = null;
    try {
      const raw = localStorage.getItem(OS_KEY);
      if (raw) {
        const p = JSON.parse(raw) as AppState;
        if (p && p.version === 14) {
          parsed = p;
        }
      }
    } catch (error) {
      // Corrupt or unreadable copy. Starting fresh is still the right
      // recovery, but it is not silent any more: a wallet that "forgets" its
      // cipher after this branch used to be indistinguishable from a wrong
      // secret, and the user got blamed for it.
      this.storageError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error('[store] saved state unreadable, starting from defaults:', this.storageError);
    }
    const base = parsed ? this.merge(parsed) : emptyState();

    // A disconnect is authoritative even when an older tab raced this load and
    // left a connected OS_KEY snapshot on disk. Never rehydrate key material
    // before checking both the account-scoped tombstone and the snapshot flag.
    const disconnected = base.wallet.deviceDisconnected || this.disconnectMarkerApplies(base.user.id);
    let disconnectError: string | null = null;
    if (disconnected) {
      const marked = this.readDisconnectAccount();
      if (!marked || !this.disconnectMarkerApplies(base.user.id)) {
        if (!this.writeDisconnectMarker(base.user.id)) disconnectError = this.storageError;
      }
      base.wallet = emptyWallet(true);
      memoryWalletSecrets = null;
      if (!this.clearWalletArtifacts()) disconnectError ??= this.storageError;
    }

    // Native shells restore credential material from the OS keychain before
    // this module is evaluated. localStorage is never a fallback in that mode:
    // a stale or attacker-written ciphertext there must not become the wallet.
    const secureBootstrap = getSecureWalletBootstrap();
    if (!base.wallet.deviceDisconnected && secureBootstrap?.mode === 'secure') {
      const envelope = secureBootstrap.envelope;
      const accountId = base.user.id || '';
      // Native localStorage is never a credential source. The keychain copy is
      // restored only for the exact account that owns it; until /me establishes
      // that identity it stays staged without being deleted or trusted.
      clearWalletSecrets(base.wallet);
      memoryWalletSecrets = null;
      if (envelope && accountId && envelope.accountId === accountId) {
        const addressMatches = !base.wallet.address || envelope.address === base.wallet.address;
        if (addressMatches) {
          if (!base.wallet.address) base.wallet.address = envelope.address;
          if (!base.wallet.accountId) base.wallet.accountId = envelope.accountId;
          memoryWalletSecrets = envelope.secrets;
          applyWalletSecrets(base.wallet, envelope.secrets);
          this.securePersistedSecrets = envelope.secrets;
          this.securePersistedAddress = envelope.address;
          this.securePersistedAccountId = envelope.accountId;
          this.secureSnapshotFingerprint = secureWalletFingerprint(envelope.address, envelope.accountId, envelope.secrets);
        }
      }
    } else if (!base.wallet.deviceDisconnected && memoryWalletSecrets) {
      // Web/PWA keeps the existing encrypted local credential envelope.
      applyWalletSecrets(base.wallet, memoryWalletSecrets);
    } else if (!base.wallet.deviceDisconnected && parsed?.wallet) {
      const restored = snapshotWalletSecrets(parsed.wallet);
      if (restored) {
        memoryWalletSecrets = restored;
        applyWalletSecrets(base.wallet, restored);
      }
    }
    if (!base.wallet.deviceDisconnected) normalizeWalletCredentials(base.wallet);

    // Legacy snapshots predate ownerId. The persisted account is the device
    // wallet's owner until someone else signs in; without this stamp, signing
    // out (which now keeps the encrypted wallet) could hand it to another user.
    if (base.user.authed && base.user.id && !base.wallet.ownerId && walletHasKeyMaterial(base.wallet)) {
      base.wallet.ownerId = base.user.id;
    }

    // Task 4.8: Sync auth state with the session marker on initial load.
    // The JWT itself lives in an httpOnly cookie this code can't read — this
    // is just a same-origin hint (services/auth.ts's non-secret
    // `{authedUntil}` marker, SESSION_KEY = 'session') so the UI doesn't
    // flash "logged out" before App.tsx's GET /api/auth/me hydration call
    // resolves — that call is the actual source of truth and will correct
    // this if it's wrong. Reads the marker directly rather than importing
    // authService: auth.ts imports `store` from this file, so a top-level
    // import the other way would be circular, and this constructor runs
    // as part of module evaluation, before a circularly-imported auth.ts's
    // own exports would be initialized.
    try {
      const raw = localStorage.getItem('session');
      const authedUntil = raw ? (JSON.parse(raw) as { authedUntil?: number }).authedUntil : undefined;
      base.user.authed = typeof authedUntil === 'number' && authedUntil > Math.floor(Date.now() / 1000);
    } catch {
      base.user.authed = false;
    }

    // Older builds copied User.walletAddress into wallet.address during /me
    // hydration. An address without local key material is not a device wallet:
    // preserve it only as account-link context, then clear the false local
    // capability so Send/Withdraw cannot present a keyless wallet as connected.
    if (
      !base.wallet.deviceDisconnected
      && base.wallet.address
      && !base.wallet.pinEncryptedMnemonic
      && !base.wallet.mnemonic
    ) {
      if (base.user.authed && base.wallet.linkedOnServer && !base.user.walletAddress) {
        base.user.walletAddress = base.wallet.address;
      }
      base.wallet = emptyWallet();
      memoryWalletSecrets = null;
    }

    this.persistMainStore(base);
    if (disconnectError) this.storageError = disconnectError;
    this.writeWalletSecrets(base.wallet, base.user.id);
    return base;
  }

  private merge(saved: AppState): AppState {
    const base = emptyState();
    const savedCurrency = (saved.prefs as unknown as { currency?: string })?.currency;
    const currency = savedCurrency && /^[A-Z]{3}$/.test(savedCurrency) ? savedCurrency : detectDefaultCurrency();
    const out: AppState = {
      ...base,
      ...saved,
      user: { ...base.user, ...saved.user },
      balances: { ...base.balances, ...saved.balances },
      prefs: { ...base.prefs, ...saved.prefs, currency },
      settings: { ...base.settings, ...saved.settings },
      wallet: { ...base.wallet, ...saved.wallet },
      marketplace: { ...base.marketplace, ...saved.marketplace },
      staking: { ...base.staking, ...saved.staking },
      governance: { ...base.governance, ...saved.governance },
      mines: { ...base.mines, ...saved.mines },
      validators: { ...base.validators, ...saved.validators },
      explorer: { ...base.explorer, ...saved.explorer },
      messaging: { ...base.messaging, ...saved.messaging },
      referrals: { ...base.referrals, ...saved.referrals },
      flows: { ...base.flows, ...saved.flows },
    };
    // Careers used to be a seeded local list, and DevHub a local list of API
    // keys. `...saved` would resurrect both for every returning browser, so the
    // old slices are dropped on read: the board and the keys are whatever the
    // server has, and nothing else.
    delete (out as unknown as Record<string, unknown>).careers;
    delete (out as unknown as Record<string, unknown>).devhub;
    return out;
  }

  /** Persist, and report whether the browser actually kept it. */
  persist(): boolean {
    this.storageError = null;
    this.hydrateSecureWalletForAccount();
    // Bind the device wallet to the signed-in account the first time it is
    // saved. adoptAccount() handles the case where it already names someone else.
    if (this.state.user.id && !this.state.wallet.ownerId && walletHasKeyMaterial(this.state.wallet)) {
      this.state.wallet.ownerId = this.state.user.id;
    }
    const enforcingDisconnect = this.enforceWalletDisconnect();
    const cleanupError = enforcingDisconnect ? this.storageError : null;
    const ok = this.persistMainStore(this.state);
    this.writeWalletSecrets(this.state.wallet, this.state.user.id);
    if (cleanupError) {
      this.storageError = cleanupError;
      return false;
    }
    return ok;
  }

  /**
   * /me and login establish the account after the native bootstrap has already
   * read the keychain. Hydrate only that exact account's staged envelope; a
   * signed-out or different-account launch must never inherit it.
   */
  private hydrateSecureWalletForAccount(): void {
    if (!isSecureWalletMode()
        || this.state.wallet.deviceDisconnected
        || !this.state.user.id
        || this.state.wallet.pinEncryptedMnemonic) return;
    const envelope = getSecureWalletBootstrap()?.envelope;
    if (!envelope || envelope.accountId !== this.state.user.id) return;
    if (this.state.wallet.address && this.state.wallet.address !== envelope.address) return;
    this.state.wallet.address ||= envelope.address;
    this.state.wallet.accountId ||= envelope.accountId;
    memoryWalletSecrets = envelope.secrets;
    applyWalletSecrets(this.state.wallet, envelope.secrets);
    this.securePersistedSecrets = envelope.secrets;
    this.securePersistedAddress = envelope.address;
    this.securePersistedAccountId = envelope.accountId;
    this.secureSnapshotFingerprint = secureWalletFingerprint(envelope.address, envelope.accountId, envelope.secrets);
  }

  /**
   * What survives a refresh — read straight off disk, not from the in-memory
   * mirror. `state.wallet` cannot answer that: it holds whatever was just
   * assigned even if the `localStorage.setItem` underneath it failed, which is
   * how a saved-but-never-stored credential came back later as "wrong cipher".
   */
  readPersistedWalletSecrets(): WalletSecrets | null {
    if (this.state.wallet.deviceDisconnected || this.disconnectMarkerApplies(this.state.user.id)) return null;
    if (isSecureWalletMode()) {
      const accountId = this.state.user.id || '';
      if (!accountId
          || this.securePersistedAddress !== this.state.wallet.address
          || this.securePersistedAccountId !== accountId
          || !this.securePersistedSecrets) return null;
      return this.securePersistedSecrets;
    }
    try {
      const raw = localStorage.getItem(OS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as AppState;
      const wallet = parsed?.wallet;
      if (!wallet || wallet.deviceDisconnected) return null;
      normalizeWalletCredentials(wallet);
      const secrets = snapshotWalletSecrets(wallet);
      if (!secrets || !secrets.pinEncryptedMnemonic) return null;
      return secrets;
    } catch {
      return null;
    }
  }

  private writeWalletSecrets(wallet: AppState['wallet'], accountId = ''): void {
    memoryWalletSecrets = snapshotWalletSecrets(wallet);
    // Before /me identifies the account, a native launch must neither trust nor
    // erase the staged keychain envelope. Never write an envelope without an
    // owner either: resetSession() signs the account out but deliberately keeps
    // the account-scoped keychain copy, and a later signed-out commit must not
    // rebind it to ''.
    if (isSecureWalletMode() && !accountId) return;
    this.queueSecureWalletWrite(wallet, accountId);
  }

  private queueSecureWalletWrite(wallet: AppState['wallet'], accountId: string): void {
    if (!isSecureWalletMode()) return;
    const address = wallet.deviceDisconnected ? '' : wallet.address;
    const secrets = wallet.deviceDisconnected ? null : snapshotWalletSecrets(wallet);
    const fingerprint = secureWalletFingerprint(address, accountId, secrets);
    if (fingerprint === this.secureSnapshotFingerprint) return;
    this.secureSnapshotFingerprint = fingerprint;

    this.secureWriteChain = this.secureWriteChain.then(async () => {
      if (!address || !secrets) {
        await clearSecureWalletEnvelope();
        this.securePersistedSecrets = null;
        this.securePersistedAddress = '';
        this.securePersistedAccountId = '';
        return true;
      }
      await saveSecureWalletEnvelope(address, accountId, secrets);
      this.securePersistedSecrets = secrets;
      this.securePersistedAddress = address;
      this.securePersistedAccountId = accountId;
      return true;
    }).catch((error: unknown) => {
      this.secureSnapshotFingerprint = null;
      this.storageError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error('[store] OS secure wallet storage failed:', this.storageError);
      window.dispatchEvent(new CustomEvent('mallchain:secure-storage-error', {
        detail: { message: 'The device could not confirm the wallet credential save. Keep the recovery phrase safe and try again.' },
      }));
      return false;
    });
  }

  private queueSecureWalletClear(): void {
    if (!isSecureWalletMode()) return;
    const fingerprint = secureWalletFingerprint('', '', null);
    if (fingerprint === this.secureSnapshotFingerprint) return;
    this.secureSnapshotFingerprint = fingerprint;
    this.secureWriteChain = this.secureWriteChain.then(async () => {
      await clearSecureWalletEnvelope();
      this.securePersistedSecrets = null;
      this.securePersistedAddress = '';
      this.securePersistedAccountId = '';
      return true;
    }).catch((error: unknown) => {
      this.secureSnapshotFingerprint = null;
      this.storageError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error('[store] OS secure wallet removal failed:', this.storageError);
      window.dispatchEvent(new CustomEvent('mallchain:secure-storage-error', {
        detail: { message: 'The wallet was locked in this app, but the device secure store could not confirm removal.' },
      }));
      return false;
    });
  }

  /** Await the OS keychain when a security-sensitive mutation must be proven durable. */
  async commitAsync(): Promise<boolean> {
    this.storageError = null;
    const persisted = this.persist();
    this.notifyListeners();
    const securePersisted = await this.secureWriteChain;
    return persisted && securePersisted;
  }

  async flushSecureStorage(): Promise<boolean> {
    return this.secureWriteChain;
  }

  private persistMainStore(state: AppState): boolean {
    try {
      const toPersist = { ...state };
      if (toPersist.wallet) {
        if (toPersist.wallet.deviceDisconnected) {
          // A disconnected wallet is a tombstone, not a place to keep a stale
          // address or ciphertext "just in case".
          toPersist.wallet = emptyWallet(true);
        } else if (isSecureWalletMode()) {
          // Native credential material belongs only in the OS keychain. This
          // write also overwrites any pre-native mirror left in localStorage.
          toPersist.wallet = withoutWalletSecrets(toPersist.wallet);
        } else {
          // Only strip the legacy plaintext mnemonic field — the
          // PIN-encrypted blob and PIN hash MUST round-trip through
          // localStorage for the PWA, otherwise the wallet is dead after a
          // refresh.
          const { mnemonic: _m, ...safeWallet } = toPersist.wallet as typeof toPersist.wallet & { mnemonic?: string };
          toPersist.wallet = { ...safeWallet, mnemonic: '' } as typeof toPersist.wallet;
        }
      }
      localStorage.setItem(OS_KEY, JSON.stringify(toPersist));
      this.storageError = null;
      return true;
    } catch (error) {
      // Quota, private mode, or a policy-locked browser. This used to be an
      // empty catch, which is how "saved your cipher" and "nothing was ever
      // written" became the same message on screen.
      this.storageError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error('[store] state could not be persisted to localStorage:', this.storageError);
      return false;
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notifyListeners(): void {
    this.listeners.forEach((fn) => {
      try {
        fn();
      } catch {
        /* listener error must not break the store */
      }
    });
  }

  /** Internal: notify subscribers + persist. All mutations go through this. */
  commit(): boolean {
    const persisted = this.persist();
    this.notifyListeners();
    return persisted;
  }

  /** The one mutation path: validate → mutate → tx → notification → activity → commit. */
  applyTx(opts: {
    type: string;
    amount: number;
    asset: keyof Balance;
    kind: 'credit' | 'debit';
    to?: string;
    from?: string;
    fee?: number;
    note?: string;
    notifTitle?: string;
    notifKind?: NotifKind;
    notifCategory?: NotifCategory;
    activityText?: string;
    status?: Tx['status'];
  }): { ok: boolean; error?: string; tx?: Tx } {
    const b = this.state.balances;
    if (opts.kind === 'debit' && b[opts.asset] < opts.amount) {
      return { ok: false, error: `Insufficient ${opts.asset} balance` };
    }
    const prev = b[opts.asset];
    b[opts.asset] = opts.kind === 'credit' ? prev + opts.amount : prev - opts.amount;
    const tx: Tx = {
      id: 'tx' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36),
      type: opts.type,
      amount: opts.amount,
      asset: opts.asset,
      status: opts.status || 'confirmed',
      to: opts.to,
      from: opts.from,
      fee: opts.fee,
      note: opts.note,
      ts: Date.now(),
    };
    this.state.txs.unshift(tx);
    if (this.state.txs.length > 200) this.state.txs.length = 200;
    
    // Raise it on the live feed. `applyTx` is a synchronous store mutation and
    // the feed needs the notifications service, so the reference arrives
    // through the deferred call below — that keeps the api.ts → auth.ts →
    // store.ts cycle out of module initialization (the setTimeout is what this
    // file has always used for that reason, not an arbitrary delay).
    if (opts.notifTitle) {
      this.pushNotification(opts.notifTitle, opts.note || '', opts.notifKind || 'transaction', opts.notifCategory || 'transactions', { txId: tx.id });
    }
    
    if (opts.activityText) {
      this.state.activity.unshift({ id: 'act' + Date.now().toString(36), text: opts.activityText, ts: Date.now() });
      if (this.state.activity.length > 60) this.state.activity.length = 60;
    }
    this.commit();
    return { ok: true, tx };
  }

  credit(asset: keyof Balance, amount: number, type = 'credit', note?: string) {
    return this.applyTx({ type, amount, asset, kind: 'credit', note });
  }

  debit(asset: keyof Balance, amount: number, type = 'debit', note?: string) {
    return this.applyTx({ type, amount, asset, kind: 'debit', note });
  }

  /**
   * Raise an event the app just caused, in the user's notification feed.
   *
   * This used to push onto `state.notifications`, an array no component ever
   * read: an order placed, a vote cast or a wallet disconnected after three
   * failed verifications was "notified" to a page of localStorage while the
   * bell and the notifications page showed only server rows. Producers were
   * silent successes. It now goes to services/notificationFeed.ts, which both
   * surfaces render, and the feed is what decides whether the row became real
   * on the server or is honestly labelled device-only.
   */
  pushNotification(
    title: string,
    body = '',
    kind: NotifKind = 'system',
    category: NotifCategory = 'security',
    metadata?: Record<string, unknown>,
  ) {
    if (!this.state.user.authed) return;
    // Deferred for the circular-import reason noted in applyTx; the feed's own
    // module never imports the store.
    setTimeout(() => {
      import('../services/notificationFeed')
        .then(({ notificationFeed }) => {
          notificationFeed.pushDevice({ kind, title, body, category, metadata });
        })
        .catch((err: unknown) => {
          console.error('Failed to raise notification:', err);
        });
    }, 0);
  }

  /** Durable-tier wizard/flow progress — see hooks/useWizard.ts. */
  setFlow(key: string, patch: { step?: string; data?: Record<string, unknown> }) {
    const cur = this.state.flows[key] ?? { step: '', data: {}, updatedAt: 0 };
    this.state.flows[key] = {
      step: patch.step ?? cur.step,
      data: patch.data ? { ...cur.data, ...patch.data } : cur.data,
      updatedAt: Date.now(),
    };
    this.commit();
  }

  getFlow(key: string) {
    return this.state.flows[key];
  }

  clearFlow(key: string) {
    delete this.state.flows[key];
    this.commit();
  }

  /** Live policy check, including a tombstone written by another tab. */
  isWalletDisconnected(): boolean {
    return this.state.wallet.deviceDisconnected || this.disconnectMarkerApplies(this.state.user.id);
  }

  /**
   * True only when this device actually holds wallet key material. A server
   * account link or a cached address alone must never enable signing actions.
   */
  hasLocalWalletKeys(): boolean {
    if (this.isWalletDisconnected() || !this.state.wallet.address) return false;
    if (this.state.wallet.pinEncryptedMnemonic || this.state.wallet.mnemonic) return true;
    // A cold wallet keeps no ciphertext here by design. Its signing key is
    // usable only while the drive has been attached and verified this session;
    // after a reload or detach this is false again and the wallet is watch-only.
    return isColdSessionAttachedFor(this.state.wallet.address);
  }

  /** Method-specific local credential, never a server-linked address. */
  getWalletCredential(method: WalletProtectionMethod): StoredWalletCredential | null {
    if (this.isWalletDisconnected()) return null;
    normalizeWalletCredentials(this.state.wallet);
    return this.state.wallet.credentials?.[method] || null;
  }

  getEnrolledWalletMethods(): WalletProtectionMethod[] {
    if (this.isWalletDisconnected()) return [];
    normalizeWalletCredentials(this.state.wallet);
    const credentials = this.state.wallet.credentials || {};
    return (['pin', 'cipher'] as WalletProtectionMethod[]).filter((method) => !!credentials[method]);
  }

  getActiveWalletMethod(): WalletProtectionMethod | '' {
    if (this.isWalletDisconnected()) return '';
    normalizeWalletCredentials(this.state.wallet);
    return this.state.wallet.activeProtectionMethod || '';
  }

  /** Timestamp of the last cold-storage confirmation, or 0 when never declared. */
  getColdStorageConfirmedAt(): number {
    return this.state.wallet.coldStorageConfirmedAt || 0;
  }

  /**
   * Record that the recovery phrase is also kept offline — on paper or a
   * hardware device. The encrypted copy on this device is deliberately left
   * in place: this marks the offline master copy, it does not turn the wallet
   * watch-only. Persisted so Wallet Settings can show and later withdraw it.
   */
  async markColdStorageConfirmed(confirmedAt = Date.now()): Promise<boolean> {
    if (this.isWalletDisconnected() || !this.state.wallet.address) return false;
    this.state.wallet.coldStorageConfirmedAt = confirmedAt;
    return this.commitAsync();
  }

  /** Withdraw a cold-storage declaration that is no longer true. */
  async clearColdStorageConfirmed(): Promise<boolean> {
    if (!this.state.wallet.coldStorageConfirmedAt) return true;
    this.state.wallet.coldStorageConfirmedAt = 0;
    return this.commitAsync();
  }

  /** Metadata for the removable drive this wallet's keys live on, if any. */
  getColdWalletBinding(): ColdWalletBinding | null {
    return this.state.wallet.coldWallet ? { ...this.state.wallet.coldWallet } : null;
  }

  isColdWallet(): boolean {
    return !this.isWalletDisconnected()
      && !!this.state.wallet.address
      && !!this.state.wallet.coldWallet;
  }

  /** True only while the drive was attached and verified in this tab session. */
  isColdWalletAttached(): boolean {
    const binding = this.state.wallet.coldWallet;
    return !!binding && !this.isWalletDisconnected() && isColdSessionAttachedFor(binding.address);
  }

  /**
   * Point this wallet at a drive whose signed manifest names the same address.
   * The phrase is already encrypted in the drive file; nothing secret is stored
   * here.
   */
  async bindColdWallet(binding: ColdWalletBinding): Promise<boolean> {
    if (this.isWalletDisconnected() || !this.state.wallet.address) return false;
    if (binding.address !== this.state.wallet.address) return false;
    this.state.wallet.coldWallet = { ...binding };
    this.state.wallet.coldStorageConfirmedAt = binding.signedAt || Date.now();
    return this.commitAsync();
  }

  /** Stop treating this wallet as drive-backed and forget its in-memory key. */
  async unbindColdWallet(): Promise<boolean> {
    clearColdSession();
    if (!this.state.wallet.coldWallet && !this.state.wallet.coldStorageConfirmedAt) return true;
    this.state.wallet.coldWallet = null;
    this.state.wallet.coldStorageConfirmedAt = 0;
    return this.commitAsync();
  }

  /**
   * Drop everything on this machine that could sign for the wallet, keeping the
   * address/account metadata. Runs only after the drive copy has been written
   * and verified, so the phrase still exists — encrypted, on the drive, and in
   * the person's written backup.
   */
  async removeLocalKeyMaterialForColdStorage(): Promise<boolean> {
    if (this.isWalletDisconnected() || !this.state.wallet.address) return false;
    const address = this.state.wallet.address;
    clearWalletSecrets(this.state.wallet);
    this.state.wallet.mnemonic = '';
    memoryWalletSecrets = null;
    const vaultRemoved = this.removeVaultEntryFor(address);
    this.queueSecureWalletClear();
    const persisted = await this.commitAsync();
    return persisted && vaultRemoved;
  }

  /** Remove only this address's row from the encrypted vault, not other wallets. */
  private removeVaultEntryFor(address: string): boolean {
    try {
      const raw = localStorage.getItem(WALLET_VAULT_STORAGE_KEY);
      if (!raw) return true;
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows)) return true;
      const next = rows.filter((row) => !row || row.address !== address);
      localStorage.setItem(WALLET_VAULT_STORAGE_KEY, JSON.stringify(next));
      return true;
    } catch (error) {
      this.storageError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      return false;
    }
  }

  /**
   * Record the method whose secret just opened this device, persisting it as
   * active. `trueMethod` is the secret's real shape (a cipher is never digits),
   * while a legacy record may hold that cipher in the pin-labelled slot — so the
   * proven material is moved to the slot its shape names, and the mislabelled
   * duplicate is dropped. This is what makes "active" reflect real usage instead
   * of a pin-first fallback.
   */
  async recordUnlockedWalletMethod(
    trueMethod: WalletProtectionMethod,
    proven: { hash: string; encryptedMnemonic: string },
  ): Promise<boolean> {
    if (this.isWalletDisconnected()) return false;
    if (!proven?.hash || !proven?.encryptedMnemonic) return false;
    normalizeWalletCredentials(this.state.wallet);
    const credentials = { ...(this.state.wallet.credentials || {}) };
    const existing = credentials[trueMethod];
    // Only take over the true slot when it is empty or already holds this exact
    // secret; a different credential there is a distinct method and is kept.
    if (!existing
        || (existing.hash === proven.hash && existing.encryptedMnemonic === proven.encryptedMnemonic)) {
      credentials[trueMethod] = { hash: proven.hash, encryptedMnemonic: proven.encryptedMnemonic };
      for (const method of ['pin', 'cipher'] as WalletProtectionMethod[]) {
        if (method !== trueMethod
            && credentials[method]?.hash === proven.hash
            && credentials[method]?.encryptedMnemonic === proven.encryptedMnemonic) {
          delete credentials[method];
        }
      }
    }
    this.state.wallet.credentials = credentials;
    this.state.wallet.activeProtectionMethod = trueMethod;
    // Drop the stale legacy mirror first: normalize would otherwise rebuild a
    // pin credential from it and re-introduce the very duplicate we just moved.
    this.state.wallet.pinHash = '';
    this.state.wallet.pinEncryptedMnemonic = '';
    this.state.wallet.secretMode = '';
    // Align the legacy mirror fields with the credential now in use.
    normalizeWalletCredentials(this.state.wallet);
    return this.commitAsync();
  }

  /** Authoritative account-linked address, independent of device keys. */
  getServerLinkedAddress(): string {
    return this.state.user.authed ? (this.state.user.walletAddress || '') : '';
  }

  /**
   * Address safe for read-only balance/history display. Prefer the local wallet
   * when keys exist; otherwise show the account-linked wallet as read-only.
   */
  getDisplayWalletAddress(): string {
    return this.hasLocalWalletKeys()
      ? this.state.wallet.address
      : this.getServerLinkedAddress();
  }

  /** True when the local key-bearing wallet is the account's linked wallet. */
  isLocalWalletLinked(): boolean {
    return this.hasLocalWalletKeys()
      && !!this.getServerLinkedAddress()
      && this.state.wallet.address === this.getServerLinkedAddress();
  }

  /**
   * A create/import action is the only thing that may lift a disconnect. The
   * caller must finish its credential save-and-prove step before reporting a
   * connection; if that proof fails it calls disconnectWallet() again.
   */
  beginWalletConnection(): boolean {
    const marked = this.readDisconnectAccount();
    if (marked === 'device' || (!!marked && marked === this.state.user.id)) {
      try {
        localStorage.removeItem(WALLET_DISCONNECT_STORAGE_KEY);
      } catch (error) {
        this.storageError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        return false;
      }
    }
    this.state.wallet.deviceDisconnected = false;
    return true;
  }

  /**
   * Another tab wrote the disconnect tombstone. Drop this tab's keys immediately
   * rather than waiting for the OS_KEY event, which may still carry an older
   * connected snapshot. A removal event is deliberately ignored: only a fresh,
   * explicitly connected snapshot may lift the in-memory flag.
   */
  syncWalletDisconnectPolicy(markedAccount: string | null = this.readDisconnectAccount()): boolean {
    if (!markedAccount || (markedAccount !== 'device' && markedAccount !== this.state.user.id)) return false;
    this.state.wallet = emptyWallet(true);
    memoryWalletSecrets = null;
    clearColdSession();
    this.clearWalletArtifacts();
    this.queueSecureWalletClear();
    this.notifyListeners();
    return true;
  }

  /** Remove this device's wallet while preserving the signed-in account. */
  disconnectWallet(): boolean {
    return this.dropWallet();
  }

  /** Native callers await keychain removal before claiming a durable disconnect. */
  async disconnectWalletAsync(): Promise<boolean> {
    const localPersisted = this.dropWallet();
    const securePersisted = await this.secureWriteChain;
    return localPersisted && securePersisted;
  }

  private dropWallet(): boolean {
    const accountId = this.state.user.id || 'device';
    this.storageError = null;
    // Memory is cleared first. A storage failure must never leave a usable key
    // in this tab while the UI decides what to tell the person.
    this.state.wallet = emptyWallet(true);
    memoryWalletSecrets = null;
    clearColdSession();

    let failure: string | null = null;
    if (!this.clearWalletArtifacts()) failure = this.storageError;
    if (!this.writeDisconnectMarker(accountId)) failure ??= this.storageError;
    if (!this.persistMainStore(this.state)) failure ??= this.storageError;
    this.queueSecureWalletClear();

    this.storageError = failure;
    this.notifyListeners();
    return failure === null;
  }

  /**
   * Apply a full snapshot already persisted by another tab (via a `storage` event).
   * Unlike every other mutation path this does NOT re-persist OS_KEY — the
   * snapshot is already on disk. Ordinary state still merges, but a disconnect
   * tombstone (or an incoming disconnected snapshot) always strips the wallet.
   * Secrets are never borrowed from this tab's old memory mirror.
   */
  applyExternalState(newState: AppState) {
    const localAccountId = this.state.user.id;
    const wasDisconnected = this.state.wallet.deviceDisconnected;
    const previousWallet = this.state.wallet;
    const previousSecrets = memoryWalletSecrets;
    const incomingWallet = newState.wallet;
    const incomingDisconnected = !!incomingWallet?.deviceDisconnected;
    const carriesDisconnectPolicy = !!incomingWallet
      && Object.prototype.hasOwnProperty.call(incomingWallet, 'deviceDisconnected');
    const incomingSignedOut = !newState.user?.authed && !newState.user?.id;

    if (incomingDisconnected) {
      const accountId = newState.user?.id || (incomingSignedOut ? localAccountId : '') || 'device';
      this.writeDisconnectMarker(accountId);
    }

    this.state = this.merge(newState);
    // A snapshot from another tab can only safely contribute the wallet of the
    // account signed in here. Foreign key material is dropped before the
    // branches below re-publish it to storage.
    const accountId = this.state.user.authed ? this.state.user.id : '';
    if (accountId && this.state.wallet.ownerId && this.state.wallet.ownerId !== accountId
        && walletHasKeyMaterial(this.state.wallet)) {
      this.state.wallet = emptyWallet(this.state.wallet.deviceDisconnected);
    }
    const signedOutTombstoneApplies = incomingSignedOut
      && !!localAccountId
      && this.disconnectMarkerApplies(localAccountId);
    if (
      incomingDisconnected
      || this.disconnectMarkerApplies(this.state.user.id)
      || signedOutTombstoneApplies
      // A pre-tombstone tab may still publish a snapshot with no policy field.
      // It is not proof of a deliberate reconnect and must not resurrect keys.
      || (wasDisconnected && !carriesDisconnectPolicy)
    ) {
      this.state.wallet = emptyWallet(true);
      memoryWalletSecrets = null;
      this.clearWalletArtifacts();
      this.queueSecureWalletClear();
    } else if (isSecureWalletMode()) {
      // Native localStorage snapshots intentionally contain no credentials.
      // Ignore any secret fields an external writer injected and retain only
      // this account's already-proven keychain copy for the same address.
      clearWalletSecrets(this.state.wallet);
      const sameAccount = !this.state.user.id || this.state.user.id === localAccountId;
      if (!incomingSignedOut && sameAccount && previousSecrets) {
        if (!this.state.wallet.address) this.state.wallet.address = previousWallet.address;
        if (this.state.wallet.address === previousWallet.address) {
          applyWalletSecrets(this.state.wallet, previousSecrets);
          memoryWalletSecrets = previousSecrets;
        }
      }
      this.writeWalletSecrets(this.state.wallet, this.state.user.id);
    } else {
      this.writeWalletSecrets(this.state.wallet, this.state.user.id);
    }
    this.notifyListeners();
  }

  /**
   * Three failed verifications: this device stops holding the wallet.
   *
   * Deliberately destructive, and deliberately not a countdown. The point is
   * that a person who has typed the wrong secret three times — a borrowed
   * laptop, someone off the street with an unlocked phone — cannot keep
   * trying, and cannot leave the key material sitting there for the next
   * attempt. What is NOT lost: the funds live on-chain under the recovery
   * phrase, and the phrase itself lives with the user. Re-connecting through
   * "Connect existing wallet" re-imports it and sets fresh credentials.
   * There is no "forgot cipher" route, because a recovery path for a secret
   * the app never stored would be a backdoor into every wallet it protects.
   */
  disconnectWalletAfterFailedVerifications(): boolean {
    const disconnected = this.dropWallet();
    this.notifyFailedVerificationDisconnect(disconnected);
    return disconnected;
  }

  /** Native callers await OS-keychain removal before reporting the outcome. */
  async disconnectWalletAfterFailedVerificationsAsync(): Promise<boolean> {
    const disconnected = await this.disconnectWalletAsync();
    this.notifyFailedVerificationDisconnect(disconnected);
    return disconnected;
  }

  private notifyFailedVerificationDisconnect(disconnected: boolean): void {
    if (disconnected) {
      this.pushNotification(
        'Wallet disconnected after 3 failed verifications',
        'Too many incorrect ciphers, so this device dropped the wallet keys. Your funds are safe on-chain. To use the wallet again, reconnect with your 24-word recovery phrase — access resets with fresh credentials.',
        'system',
        'security',
      );
    } else {
      this.pushNotification(
        'Wallet cleanup incomplete after 3 failed verifications',
        'This device locked the wallet in memory, but device storage would not confirm that every local key copy was removed. Do not keep trying the cipher; use a private browser window or clear this app’s storage before reconnecting.',
        'system',
        'security',
      );
    }
  }

  /**
   * End the account session but keep this device's encrypted wallet and its
   * vault copy. Signing out — or the 30-minute session expiring under
   * handle401Error() — says nothing about whether the person still owns the
   * keys they set up here; deleting them meant every lapse was followed by a
   * read-only wallet the user had to re-import from their 24 words.
   *
   * The wallet stays bound to `ownerId`. adoptAccount() drops it when a
   * different account signs in on this browser, so a shared device does not
   * inherit the previous user's key material.
   */
  resetSession(): void {
    const previous = this.state.wallet;
    const keepWallet = !previous.deviceDisconnected
      && !this.disconnectMarkerApplies(this.state.user.id)
      && walletHasKeyMaterial(previous);
    const wallet = { ...previous };
    if (keepWallet && this.state.user.id) wallet.ownerId = this.state.user.id;

    const preferences = this.state.prefs;
    this.state = emptyState();
    // Currency, language and accent are device preferences, not account data.
    this.state.prefs = preferences;
    // The address book is account-scoped data with no owner tag, so it cannot
    // be handed to whoever signs in next. The wallet is the one exception: it
    // carries its ownerId and is dropped by adoptAccount() if the next
    // account is someone else.
    try {
      localStorage.removeItem(ADDRESS_BOOK_STORAGE_KEY);
    } catch (error) {
      this.storageError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    if (keepWallet) {
      this.state.wallet = wallet;
      memoryWalletSecrets = snapshotWalletSecrets(wallet);
    } else {
      memoryWalletSecrets = null;
    }
    this.persistMainStore(this.state);
    this.notifyListeners();
  }

  /**
   * Bind the device wallet to the account that just signed in. A wallet whose
   * ownerId names another account is dropped here — it must not become this
   * account's wallet just because the browser still had it. Call after the
   * account id is known (boot /me, login) and before deriving linked state.
   */
  adoptAccount(userId: string): void {
    if (!userId) return;
    const wallet = this.state.wallet;
    if (!walletHasKeyMaterial(wallet)) {
      if (wallet.address) wallet.ownerId = userId;
      return;
    }
    if (wallet.ownerId && wallet.ownerId !== userId) {
      this.state.wallet = emptyWallet();
      memoryWalletSecrets = null;
      clearColdSession();
      this.clearWalletArtifacts();
      this.queueSecureWalletClear();
      this.notifyListeners();
      return;
    }
    wallet.ownerId = userId;
  }

  /**
   * Full device wipe: a brand-new signup or a switch to a different account.
   * This deletes the encrypted wallet and vault on purpose — use
   * {@link resetSession} for an ordinary sign-out.
   */
  reset() {
    localStorage.removeItem(OS_KEY);
    // The vault, disconnect tombstone and address book are account-scoped data
    // kept outside OS_KEY; a full wipe removes every one of them.
    localStorage.removeItem(WALLET_VAULT_STORAGE_KEY);
    localStorage.removeItem(WALLET_DISCONNECT_STORAGE_KEY);
    localStorage.removeItem(ADDRESS_BOOK_STORAGE_KEY);
    clearSessionDraft('walletCreate');
    memoryWalletSecrets = null;
    clearColdSession();
    this.state = emptyState();
    this.queueSecureWalletClear();
    this.commit();
  }
}

export const store = new Store();
export type { Balance as BalanceShape };
export const balanceKeys: (keyof Balance)[] = ['MALL', 'MLPTS', 'USD_M', 'KES', 'EUR', 'GBP'];