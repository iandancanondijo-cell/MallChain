import { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { store, WALLET_VAULT_STORAGE_KEY } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import { handleApiError } from '../../services/errorHandler';
import { useWizard } from '../../hooks/useWizard';
import { validateMnemonicPhrase, generateNewMnemonic, deriveAddressFromMnemonic } from '../../services/wallet';
import { chain } from '../../services/config';
import { captureWalletCredentialRollback, saveWalletCredential } from './credentialSave';
import { CipherSetup } from '../../components/CipherWall';
import { Shield, Check, AlertTriangle, Key, Wallet, ArrowLeft, ChevronRight } from 'lucide-react';
import { encryptMnemonic, decryptMnemonic, type VaultEntry } from './walletCrypto';
import {
  ColdPickerCancelled,
  createColdWalletOnDrive,
  isColdWalletDriveSupported,
  pickColdWalletDirectory,
  removeColdWalletFile,
  type ColdDirectoryHandle,
  type ColdWalletFile,
} from './coldWalletDrive';
import { setColdSession } from '../../services/coldSession';
import { CreatePasswordStep, CreateSeedStep, CreateConfirmStep, CreateSecureStep } from './WalletCreateSteps';
import { ConnectMethodStep, ConnectRetrieveStep, ConnectImportStep } from './WalletImportSteps';
import { useWalletGate, invalidateWalletGate } from './walletGate';
import WalletGateNotice from './WalletGateNotice';
import { clearSessionDraft } from '../../services/sessionDraft';
import { authService, type WalletOwnerIdentity } from '../../services/auth';
import PINInput from '../../components/PINInput';
import { validateWalletSecret, validatePinFormat } from '../../services/security';

const FLOW_STEPS = [
  'landing', 'create-password', 'create-seed', 'create-confirm', 'create-secure',
  'owner-authorize', 'security-method', 'set-cipher', 'set-pin',
  'connect-method', 'connect-retrieve', 'connect-import', 'success',
] as const;
type FlowStep = typeof FLOW_STEPS[number];
type WalletMode = 'create' | 'import';

type WalletFlowData = {
  mode: WalletMode;
  password: string;
  seedWords: string[];
  seedSaved: boolean;
  walletAddress: string;
};

const INITIAL_DATA: WalletFlowData = { mode: 'create', password: '', seedWords: [], seedSaved: false, walletAddress: '' };

const WALLET_BUILD_STEPS: FlowStep[] = [
  'create-password', 'create-seed', 'create-confirm', 'create-secure', 'owner-authorize',
  'security-method', 'set-cipher', 'set-pin',
  'connect-method', 'connect-retrieve', 'connect-import',
];

export default function WalletFlow({ navigate, onBack }: { navigate: (p: string) => void; onBack?: () => void }) {
  useStoreVersion();
  const st = store.state;
  const { gate, refresh: refreshGate } = useWalletGate();

  const wizard = useWizard<FlowStep, WalletFlowData>({ key: 'walletCreate', tier: 'session', steps: FLOW_STEPS, initialData: INITIAL_DATA });
  const step = wizard.step;
  const mode = wizard.data.mode;
  const setMode = (m: WalletMode) => wizard.setData({ mode: m });
  const password = wizard.data.password;
  const setPassword = (p: string) => wizard.setData({ password: p });
  const seedWords = wizard.data.seedWords;
  const setSeedWords = (w: string[]) => wizard.setData({ seedWords: w });
  const seedSaved = wizard.data.seedSaved;
  const setSeedSaved = (v: boolean) => wizard.setData({ seedSaved: v });
  const walletAddress = wizard.data.walletAddress;
  const setWalletAddress = (a: string) => wizard.setData({ walletAddress: a });

  const [seedRevealed, setSeedRevealed] = useState(false);
  const [confirmPicked, setConfirmPicked] = useState<string[]>([]);
  const [confirmError, setConfirmError] = useState(false);
  const [securedMethod, setSecuredMethod] = useState({ stored: false, downloaded: false, cold: false });
  const [passwordResetMode, setPasswordResetMode] = useState(false);
  const [pendingWallet, setPendingWallet] = useState<{ mnemonic: string; address: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [vault, setVault] = useState<VaultEntry[]>([]);
  const [ownerChallenge, setOwnerChallenge] = useState<{ challengeId: string; owner: WalletOwnerIdentity; expiresAt: string } | null>(null);
  const [ownerIdentity, setOwnerIdentity] = useState<WalletOwnerIdentity | null>(null);
  const [ownerApproval, setOwnerApproval] = useState<{ challengeId: string; approvalToken: string } | null>(null);
  const [ownerCode, setOwnerCode] = useState('');
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [pendingImportPassword, setPendingImportPassword] = useState('');
  const [linkFailed, setLinkFailed] = useState(false);

  useEffect(() => {
    try {
      const stored = localStorage.getItem(WALLET_VAULT_STORAGE_KEY);
      if (stored) setVault(JSON.parse(stored));
    } catch (err) { console.error('Failed to load vault:', err); }
  }, []);

  useEffect(() => {
    if (step === 'landing' || step === 'success') return;
    if (gate.blocked) wizard.goTo('landing');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gate.blocked]);

  useEffect(() => {
    if (step === 'create-seed' && seedWords.length === 0) generateMnemonic();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, seedWords.length]);

  const generateMnemonic = async () => {
    setLoading(true);
    try {
      const mnemonic = generateNewMnemonic(24);
      const words = mnemonic.split(' ');
      setSeedWords(words);
      const info = await deriveAddressFromMnemonic(words.join(' '));
      setWalletAddress(info.address);
    } catch (error) {
      setError(`This browser could not generate a recovery phrase: ${error instanceof Error ? error.message : 'unexpected error'}`);
    }
    setLoading(false);
  };

  const goTo = (newStep: FlowStep) => {
    if (WALLET_BUILD_STEPS.includes(newStep) && !gate.allowed) {
      // Every door into key generation goes through here, so the rule is
      // enforced once rather than per-button — and the landing it falls back
      // to is where WalletGateNotice explains the reason.
      wizard.goTo('landing');
      setError('');
      return;
    }
    wizard.goTo(newStep);

    setError('');
    if (newStep === 'create-seed' && seedWords.length === 0) generateMnemonic();
    if (newStep === 'create-confirm') { setConfirmPicked([]); setConfirmError(false); }
    if (newStep === 'create-secure') setSecuredMethod({ stored: false, downloaded: false, cold: false });
    if (newStep === 'set-pin') { setPin(''); setConfirmPin(''); }
  };

  const handleStoreEncrypted = async () => {
    // The vault copy is keyed off the wallet password, so an unset password
    // would encrypt under an empty key — "stored" on screen, unreadable ever
    // after, with nothing left to blame but the user.
    if (!password || password.length < 8) {
      setError('Set a wallet password of at least 8 characters before storing the phrase here.');
      return;
    }
    try {
      const enc = await encryptMnemonic(seedWords.join(' '), password);
      const entry: VaultEntry = { address: walletAddress, ...enc, savedAt: Date.now() };
      const newVault = [...vault.filter(v => v.address !== walletAddress), entry];
      try {
        localStorage.setItem(WALLET_VAULT_STORAGE_KEY, JSON.stringify(newVault));
      } catch (storageError) {
        // Don't claim a copy the browser refused to keep.
        setError(`This browser would not keep the encrypted phrase (${storageError instanceof Error ? storageError.name : 'storage unavailable'}). Use the downloaded backup or the cold-storage option instead.`);
        return;
      }
      setVault(newVault);
      setSecuredMethod(prev => ({ ...prev, stored: true }));
      toast('Phrase encrypted and stored');
    } catch (error) {
      setError(`Could not encrypt the phrase on this device: ${error instanceof Error ? error.message : 'the crypto operation failed'}`);
    }
  };

  const handleDownloadBackup = () => {
    const content = `Mallchain Wallet Backup\nAddress: ${walletAddress}\nRecovery phrase (24 words):\n${seedWords.join(' ')}\n\nKeep this file private. Anyone with this phrase can access your wallet.`;
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mallchain-wallet-${walletAddress.slice(0, 10)}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setSecuredMethod(prev => ({ ...prev, downloaded: true }));
    toast('Backup file downloaded');
  };

  // Takes the wallet explicitly: setPendingWallet() is not visible to a
  // closure called in the same tick, so reading state here silently no-op'd
  // the whole create/import completion.
  const finishWalletPreparation = async (wallet: { mnemonic: string; address: string }) => {
    if (mode === 'import' && pendingImportPassword) {
      const enc = await encryptMnemonic(wallet.mnemonic, pendingImportPassword);
      const entry: VaultEntry = { address: wallet.address, ...enc, savedAt: Date.now() };
      const newVault = [...vault.filter(v => v.address !== wallet.address), entry];
      try {
        localStorage.setItem(WALLET_VAULT_STORAGE_KEY, JSON.stringify(newVault));
      } catch (storageError) {
        setError(`This browser would not keep the encrypted phrase (${storageError instanceof Error ? storageError.name : 'storage unavailable'}), so the wallet was not imported. Free up storage and try again — your recovery phrase is unchanged.`);
        return;
      }
      setVault(newVault);
      if (passwordResetMode) { toast('Password reset — this stored copy now unlocks with your new password.'); setPasswordResetMode(false); }
    }
    setWalletAddress(wallet.address);
    goTo('security-method');
  };

  const prepareWallet = async (mnemonic: string, address: string, authorizeExisting: boolean) => {
    const wallet = { mnemonic, address };
    setLinkFailed(false);
    setPendingWallet(wallet);
    setOwnerChallenge(null);
    setOwnerIdentity(null);
    setOwnerApproval(null);
    setOwnerCode('');
    if (authorizeExisting) {
      const authorization = await authService.requestWalletLinkAuthorization(address, mnemonic);
      if (!authorization.ok) {
        setOwnerIdentity(authorization.owner || null);
        setError(authorization.owner
          ? `This wallet belongs to ${authorization.owner.firstName} ${authorization.owner.lastName} (${authorization.owner.email}). Both that account and this account must be verified before it can be connected here.`
          : authorization.reason);
        wizard.goTo('owner-authorize');
        return;
      }
      if (authorization.authorizationRequired) {
        setOwnerChallenge({ challengeId: authorization.challengeId, owner: authorization.owner, expiresAt: authorization.expiresAt });
        setError(`Enter the 8-character code emailed to ${authorization.owner.email}.`);
        wizard.goTo('owner-authorize');
        return;
      }
    }
    await finishWalletPreparation(wallet);
  };

  const handleCreateWallet = async () => {
    if (!securedMethod.stored && !securedMethod.downloaded && !securedMethod.cold) {
      setError('Please choose at least one security method'); return;
    }
    setLoading(true);
    try {
      const info = await deriveAddressFromMnemonic(seedWords.join(' '));
      await prepareWallet(seedWords.join(' '), info.address, false);
    } catch (error) {
      setError(`Could not finish creating the wallet: ${error instanceof Error ? error.message : 'unexpected error'}`);
      handleApiError({ ok: false, error: 'Wallet creation failed', code: 500 } as any, { action: 'creating wallet', endpoint: 'client-side derivation' }, false);
    }
    setLoading(false);
  };

  const handleImportPhrase = async (phrase: string, importPassword: string) => {
    const validation = validateMnemonicPhrase(phrase);
    if (!validation.valid) { setError(validation.message || 'Invalid recovery phrase'); return; }
    if (importPassword.length < 8) { setError('Password must be at least 8 characters'); return; }
    const words = phrase.trim().toLowerCase().split(/\s+/).filter(Boolean);
    setLoading(true);
    try {
      const info = await deriveAddressFromMnemonic(words.join(' '));
      setPendingImportPassword(importPassword);
      await prepareWallet(words.join(' '), info.address, true);
    } catch (error) {
      setError(`Could not import this phrase: ${error instanceof Error ? error.message : 'unexpected error'}`);
    }
    setLoading(false);
  };

  const handleRetrieveUnlock = async (index: number, pwd: string): Promise<string | null> => {
    const entry = vault[index];
    if (!entry) return null;
    if (!entry.saltB64 || !entry.ivB64 || !entry.cipherB64) {
      // A truncated localStorage row is not a mistyped password, and saying it
      // was is how a browser that evicted storage came to look like the user
      // had forgotten their own secret.
      setError('This stored copy is incomplete — it was never fully saved here, so no password will open it. Use your downloaded backup or your recovery phrase.');
      return null;
    }
    setLoading(true);
    try {
      const phrase = await decryptMnemonic(entry, pwd);
      toast('Phrase unlocked successfully');
      setLoading(false);
      return phrase;
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      setLoading(false);
      // WebCrypto reports a bad key and a corrupt payload the same way
      // (OperationError), so the honest answer covers both.
      setError(name === 'NotSupportedError'
        ? `This browser could not run the unlock: ${error instanceof Error ? error.message : 'unsupported crypto operation'}`
        : 'That password does not open this stored copy — or the copy this browser kept is not the one that was saved. Try the other password, or use your recovery phrase directly.');
      return null;
    }
  };

  const handleRetrieveContinue = async (seedWords: string[]) => {
    setLoading(true);
    try {
      const info = await deriveAddressFromMnemonic(seedWords.join(' '));
      setPendingImportPassword('');
      await prepareWallet(seedWords.join(' '), info.address, true);
    } catch (error) { setError(`Could not restore this wallet from the unlocked phrase: ${error instanceof Error ? error.message : 'unexpected error'}`); }
    setLoading(false);
  };

  const handleOwnerCode = async () => {
    if (!pendingWallet || !ownerChallenge) return;
    if (!/^[A-Z0-9]{8}$/.test(ownerCode)) { setError('Enter the 8-character code from the owner email using capital letters and numbers.'); return; }
    setLoading(true);
    setError('');
    try {
      const verified = await authService.verifyWalletLinkAuthorization(ownerChallenge.challengeId, ownerCode);
      if (!verified.ok) { setError(verified.reason); return; }
      setOwnerApproval({ challengeId: ownerChallenge.challengeId, approvalToken: verified.approvalToken });
      await finishWalletPreparation(pendingWallet);
    } finally {
      setLoading(false);
    }
  };

  const resendOwnerCode = async () => {
    if (!pendingWallet) return;
    setLoading(true);
    setError('');
    try {
      const authorization = await authService.requestWalletLinkAuthorization(pendingWallet.address, pendingWallet.mnemonic);
      if (!authorization.ok) { setError(authorization.reason); return; }
      if (!authorization.authorizationRequired) {
        setOwnerChallenge(null);
        await finishWalletPreparation(pendingWallet);
        return;
      }
      setOwnerChallenge({ challengeId: authorization.challengeId, owner: authorization.owner, expiresAt: authorization.expiresAt });
      setOwnerCode('');
    } finally {
      setLoading(false);
    }
  };

  const handleSetPin = async (pin: string, confirmation: string) => {
    if (pin !== confirmation) { setError('The two PIN entries do not match.'); return; }
    if (!validatePinFormat(pin)) { setError('Choose a 4-8 digit PIN that is not a repeated or straight sequential pattern.'); return; }
    await handleSetSecret(pin);
  };

  const handleSetSecret = async (secret: string) => {
    if (!pendingWallet) return;
    if (!validateWalletSecret(secret)) {
      setError('Choose a 4-8 digit PIN or a 4-12 glyph cipher.');
      return;
    }
    if (!gate.allowed) {
      setPendingWallet(null);
      wizard.goTo('landing');
      invalidateWalletGate();
      setError('');
      return;
    }
    // Cold storage needs its drive chosen NOW: showDirectoryPicker() only opens
    // while this submit still counts as user activation, and every step below
    // is async. A cancelled picker creates nothing at all.
    let coldDir: ColdDirectoryHandle | null = null;
    if (securedMethod.cold) {
      if (!isColdWalletDriveSupported()) {
        setError('Cold storage needs a Chromium desktop browser (Chrome or Edge) with a removable drive attached. Choose another method, or use a supported browser.');
        return;
      }
      try {
        coldDir = await pickColdWalletDirectory();
      } catch (err) {
        setError(err instanceof ColdPickerCancelled
          ? 'No drive was selected, so nothing was created. Plug in a drive and try again.'
          : `The drive could not be opened: ${err instanceof Error ? err.message : 'unknown error'}`);
        return;
      }
    }

    const reconnecting = store.isWalletDisconnected();
    if (!store.beginWalletConnection()) {
      setError(`This browser could not lift the previous disconnect (${store.storageError || 'storage unavailable'}), so no wallet was connected. Free up browser storage and try again.`);
      return;
    }
    setLoading(true);
    const rollbackCredential = captureWalletCredentialRollback();
    let coldWritten: { dir: ColdDirectoryHandle; fileName: string; file: ColdWalletFile } | null = null;
    try {
      // Write and verify the signed drive copy BEFORE anything is enrolled.
      // If the drive step fails, no wallet exists locally or on the server yet,
      // so the person is left exactly where they were.
      if (coldDir) {
        const created = await createColdWalletOnDrive(coldDir, {
          mnemonic: pendingWallet.mnemonic,
          cipher: secret,
          address: pendingWallet.address,
          deviceLabel: coldDir.name,
        });
        if (!created.ok) {
          setError(created.error);
          if (reconnecting) await store.disconnectWalletAsync();
          return;
        }
        coldWritten = { dir: coldDir, fileName: created.fileName, file: created.file };
      }

      // Hash, encrypt, save AND prove — see credentialSave.ts. This screen
      // used to toast success off the in-memory assignment, so a browser that
      // refused the write handed the user a cipher that could never unlock
      // anything, and the next visit blamed them for typing it wrong.
      const saved = await saveWalletCredential(pendingWallet.mnemonic, secret, {
        method: /^\d+$/.test(secret) ? 'pin' : 'cipher',
      });
      if (!saved.ok) {
        if (coldWritten) await removeColdWalletFile(coldWritten.dir, coldWritten.fileName);
        if (reconnecting) {
          // The tombstone was lifted for this attempt. A failed proof must put
          // it back, including the vault copy and mnemonic-bearing wizard draft;
          // an address without a usable credential is not a connection.
          const cleaned = await store.disconnectWalletAsync();
          setPendingWallet(null);
          wizard.goTo('landing');
          setError(saved.error + (!cleaned ? ` The browser also could not confirm cleanup (${store.storageError || 'storage unavailable'}).` : ''));
        } else {
          setError(saved.error);
        }
        return;
      }
      if (store.isWalletDisconnected()) {
        // Another tab disconnected while the crypto round trip was running.
        if (coldWritten) await removeColdWalletFile(coldWritten.dir, coldWritten.fileName);
        const cleaned = await store.disconnectWalletAsync();
        setPendingWallet(null);
        wizard.goTo('landing');
        setError('The wallet was disconnected in another tab, so this connection was cancelled.' + (!cleaned ? ` Cleanup still needs attention (${store.storageError || 'storage unavailable'}).` : ''));
        return;
      }
      const linked = await authService.linkWallet(pendingWallet.address, {
        mnemonic: pendingWallet.mnemonic,
        challengeId: ownerApproval?.challengeId,
        approvalToken: ownerApproval?.approvalToken,
      });
      if (!linked.ok) {
        if (coldWritten) await removeColdWalletFile(coldWritten.dir, coldWritten.fileName);
        if (reconnecting) await store.disconnectWalletAsync();
        else await rollbackCredential();
        setOwnerIdentity(linked.owner || ownerIdentity);
        setLinkFailed(true);
        goTo('security-method');
        setError(`The wallet could not be linked to this account: ${linked.reason}. The unfinished local credential was removed. Retry the connection to request fresh owner approval.`);
        return;
      }
      const wallet = store.state.wallet;
      wallet.address = pendingWallet.address;
      wallet.accountId = pendingWallet.address;
      wallet.chainId = chain.chainId;
      wallet.createdAt = Date.now();
      // linkWallet returned ok, so the server link exists. These fields must
      // reach disk here: nothing after this point commits, so a reload or
      // sign-out right after creation used to leave the device wallet without
      // its address (and a sign-in then had nothing to re-link).
      wallet.linkedOnServer = true;
      await store.commitAsync();
      if (coldWritten) {
        // The drive now holds the signed manifest and the encrypted phrase.
        // Remove this machine's signing copy, remember which drive owns it, and
        // keep the phrase in memory only for this session — that is what makes
        // "unplug the drive and the wallet goes with it" true.
        const manifest = coldWritten.file.manifest;
        const stripped = await store.removeLocalKeyMaterialForColdStorage();
        const bound = await store.bindColdWallet({
          fileName: coldWritten.fileName,
          deviceLabel: manifest.deviceLabel,
          address: manifest.address,
          publicKey: manifest.publicKey,
          derivationPath: manifest.derivationPath,
          signedAt: manifest.createdAt,
        });
        if (bound) setColdSession(manifest.address, pendingWallet.mnemonic);
        if (!stripped || !bound) {
          toast('Saved to the drive, but this browser could not finish removing its local copy. Re-check before relying on cold storage.', false);
        } else {
          toast(`Cold-storage wallet saved to ${manifest.deviceLabel}`);
        }
      }
      setWalletAddress(pendingWallet.address);
      setPendingWallet(null);
      goTo('success');
      // Success no longer needs a resumable phrase/password draft. Keep the
      // in-memory success screen, but a reload starts clean at the landing.
      clearSessionDraft('walletCreate');
    } catch (error) {
      if (coldWritten) await removeColdWalletFile(coldWritten.dir, coldWritten.fileName);
      if (reconnecting) {
        const cleaned = await store.disconnectWalletAsync();
        setPendingWallet(null);
        wizard.goTo('landing');
        setError(`Could not secure the wallet: ${error instanceof Error ? error.message : 'unexpected error'}` + (!cleaned ? ` Cleanup also failed (${store.storageError || 'storage unavailable'}).` : ''));
      } else {
        setError(`Could not secure the wallet: ${error instanceof Error ? error.message : 'unexpected error'}`);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleCopyAddress = () => { navigator.clipboard.writeText(walletAddress); toast('Address copied to clipboard'); };
  const handleCopySeed = () => { navigator.clipboard.writeText(seedWords.join(' ')); toast('Recovery phrase copied'); };
  const handlePaste = async (): Promise<string> => { try { return (await navigator.clipboard.readText()).trim(); } catch { setError('Clipboard access denied'); return ''; } };

  // ─── Inline renders for small steps ────────────────────────────────────────

  const renderLanding = () => (
    <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -20 }}>
      <div style={{ textAlign: 'center', marginBottom: 32 }}>
        <Wallet size={48} style={{ color: 'var(--gold)', marginBottom: 16 }} />
        <h1 className="text-gradient" style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Wallet Setup</h1>
        <p style={{ color: 'var(--txt-3)', fontSize: 14 }}>
          Create a new wallet or connect an existing one. Verification is optional until you withdraw to M-Pesa.
        </p>
      </div>
      {error && (
        <div style={{ color: 'var(--red)', fontSize: 13, padding: 12, background: 'var(--red-dim)', borderRadius: 8, display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 16 }}>
          <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />{error}
        </div>
      )}
      {gate.allowed ? (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <button onClick={() => { setMode('create'); goTo('create-password'); }} style={{ width: '100%', padding: 20, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 16, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 16, transition: 'all 0.2s' }}
          onMouseEnter={(e) => e.currentTarget.style.borderColor = 'var(--gold)'} onMouseLeave={(e) => e.currentTarget.style.borderColor = 'var(--border)'}>
          <div style={{ width: 48, height: 48, borderRadius: 12, background: 'var(--gold-dim)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Shield size={24} style={{ color: 'var(--gold)' }} />
          </div>
          <div style={{ flex: 1, textAlign: 'left' }}>
            <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 4 }}>Create a new wallet</div>
            <div style={{ fontSize: 13, color: 'var(--txt-3)' }}>Generate a fresh wallet with 24-word recovery phrase</div>
          </div>
          <ChevronRight size={20} style={{ color: 'var(--txt-3)' }} />
        </button>
        <button onClick={() => { setMode('import'); goTo('connect-method'); }} style={{ width: '100%', padding: 20, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 16, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 16, transition: 'all 0.2s' }}
          onMouseEnter={(e) => e.currentTarget.style.borderColor = 'var(--gold)'} onMouseLeave={(e) => e.currentTarget.style.borderColor = 'var(--border)'}>
          <div style={{ width: 48, height: 48, borderRadius: 12, background: 'var(--green-dim)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Key size={24} style={{ color: 'var(--green)' }} />
          </div>
          <div style={{ flex: 1, textAlign: 'left' }}>
            <div style={{ fontWeight: 700, fontSize: 15, marginBottom: 4 }}>Connect existing wallet</div>
            <div style={{ fontSize: 13, color: 'var(--txt-3)' }}>Import with recovery phrase</div>
          </div>
          <ChevronRight size={20} style={{ color: 'var(--txt-3)' }} />
        </button>
      </div>
      ) : (
        <WalletGateNotice gate={gate} onRetry={refreshGate} />
      )}
      {onBack && (
        <button onClick={onBack} style={{ marginTop: 24, padding: 12, background: 'transparent', border: 'none', color: 'var(--txt-3)', cursor: 'pointer', fontSize: 14, fontWeight: 600 }}>
          <ArrowLeft size={16} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 6 }} />Back
        </button>
      )}
    </motion.div>
  );

  const flowError = () => error && (
    <div role="alert" style={{ color: 'var(--red)', fontSize: 13, padding: 12, background: 'var(--red-dim)', borderRadius: 8, display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 16 }}>
      <AlertTriangle size={16} style={{ flexShrink: 0 }} />{error}
    </div>
  );

  const renderOwnerAuthorize = () => {
    const owner = ownerChallenge?.owner || ownerIdentity;
    return (
      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -20 }}>
        <div style={{ marginBottom: 8, fontSize: 12, fontWeight: 700, color: 'var(--gold)', letterSpacing: 1, textTransform: 'uppercase' }}>Wallet owner approval</div>
        <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>This wallet belongs to another account</h1>
        {owner && (
          <div style={{ padding: 16, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 12, marginBottom: 16, fontSize: 14, lineHeight: 1.7 }}>
            <div><strong>{owner.firstName} {owner.lastName}</strong></div>
            <div style={{ wordBreak: 'break-word' }}>{owner.email}</div>
            <div className="mono" style={{ fontSize: 12, wordBreak: 'break-all', color: 'var(--txt-3)' }}>{pendingWallet?.address}</div>
          </div>
        )}
        <p style={{ color: 'var(--txt-3)', fontSize: 14, marginBottom: 16 }}>
          Both accounts must be verified. Mallchain emailed the owner an 8-character code; enter it here to approve connecting this wallet.
        </p>
        {flowError()}
        {ownerChallenge && !ownerApproval && (
          <>
            <label htmlFor="owner-link-code" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Owner email code</label>
            <input
              id="owner-link-code"
              value={ownerCode}
              onChange={(event) => setOwnerCode(event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8))}
              maxLength={8}
              autoComplete="one-time-code"
              placeholder="8 capital letters/numbers"
              style={{ width: '100%', boxSizing: 'border-box', padding: 14, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 12, color: 'var(--txt)', fontSize: 18, letterSpacing: 3, fontFamily: 'monospace' }}
            />
            <button onClick={handleOwnerCode} disabled={loading || ownerCode.length !== 8} style={{ width: '100%', padding: 14, marginTop: 12, background: 'var(--gold)', border: 'none', borderRadius: 12, color: 'var(--gold-ink)', fontWeight: 700, cursor: loading ? 'not-allowed' : 'pointer', opacity: loading || ownerCode.length !== 8 ? 0.5 : 1 }}>
              {loading ? 'Checking code…' : 'Verify owner code'}
            </button>
            <button onClick={resendOwnerCode} disabled={loading} style={{ width: '100%', padding: 12, marginTop: 8, background: 'transparent', border: 'none', color: 'var(--txt-3)', fontWeight: 600, cursor: loading ? 'not-allowed' : 'pointer' }}>
              Send a new code
            </button>
          </>
        )}
        {(!owner || !owner.verified) && (
          <p style={{ fontSize: 13, color: 'var(--txt-3)', marginTop: 16 }}>
            The wallet owner must <a href="#/kyc" style={{ color: 'var(--gold)' }}>verify their account</a> before approving this connection.
          </p>
        )}
        <button onClick={() => goTo('connect-method')} style={{ marginTop: 20, padding: 12, background: 'transparent', border: 'none', color: 'var(--txt-3)', cursor: 'pointer', fontWeight: 600 }}>
          <ArrowLeft size={16} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 6 }} />Back
        </button>
      </motion.div>
    );
  };

  const renderSecurityMethod = () => (
    <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -20 }}>
      <div style={{ marginBottom: 8, fontSize: 12, fontWeight: 700, color: 'var(--gold)', letterSpacing: 1, textTransform: 'uppercase' }}>Secure this device</div>
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Choose how to unlock your wallet</h1>
      <p style={{ color: 'var(--txt-3)', fontSize: 14, marginBottom: 20 }}>
        Choose a PIN or a cipher. You will use this method to approve wallet actions on this device, and you can change it later in Security settings.
      </p>
      {flowError()}
      {linkFailed && pendingWallet && (
        <button onClick={() => prepareWallet(pendingWallet.mnemonic, pendingWallet.address, true)} disabled={loading} style={{ width: '100%', padding: 14, marginBottom: 12, background: 'var(--gold)', border: 'none', borderRadius: 12, color: 'var(--gold-ink)', fontWeight: 700, cursor: loading ? 'not-allowed' : 'pointer' }}>
          Retry wallet connection
        </button>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <button onClick={() => goTo('set-pin')} style={{ width: '100%', padding: 18, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 14, color: 'var(--txt)', textAlign: 'left', cursor: 'pointer' }}>
          <strong>Use a PIN</strong>
          <div style={{ fontSize: 13, color: 'var(--txt-3)', marginTop: 4 }}>Four to eight digits, easy to enter on any device.</div>
        </button>
        <button onClick={() => goTo('set-cipher')} style={{ width: '100%', padding: 18, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 14, color: 'var(--txt)', textAlign: 'left', cursor: 'pointer' }}>
          <strong>Use a cipher</strong>
          <div style={{ fontSize: 13, color: 'var(--txt-3)', marginTop: 4 }}>An ordered sequence of four to twelve glyphs from the cipher wall.</div>
        </button>
      </div>
    </motion.div>
  );

  const renderSetPin = () => (
    <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -20 }}>
      <div style={{ marginBottom: 8, fontSize: 12, fontWeight: 700, color: 'var(--gold)', letterSpacing: 1, textTransform: 'uppercase' }}>Secure this device</div>
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Choose your PIN</h1>
      <p style={{ color: 'var(--txt-3)', fontSize: 14, marginBottom: 20 }}>Use four to eight digits. Repeated digits and straight sequential patterns are not accepted.</p>
      {flowError()}
      <div style={{ display: 'grid', gap: 16 }}>
        <div>
          <label htmlFor="new-wallet-pin" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>New PIN</label>
          <PINInput id="new-wallet-pin" ariaLabel="New PIN" value={pin} onChange={setPin} error={!!error} />
        </div>
        <div>
          <label htmlFor="confirm-wallet-pin" style={{ display: 'block', fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Confirm PIN</label>
          <PINInput id="confirm-wallet-pin" ariaLabel="Confirm PIN" value={confirmPin} onChange={setConfirmPin} error={!!error} autoFocus={false} />
        </div>
      </div>
      <button onClick={() => handleSetPin(pin, confirmPin)} disabled={loading || pin.length < 4 || confirmPin.length < 4} style={{ width: '100%', padding: 14, marginTop: 20, background: 'var(--gold)', border: 'none', borderRadius: 12, color: 'var(--gold-ink)', fontWeight: 700, cursor: loading ? 'not-allowed' : 'pointer', opacity: loading || pin.length < 4 || confirmPin.length < 4 ? 0.5 : 1 }}>
        {loading ? 'Securing wallet…' : 'Save PIN and connect wallet'}
      </button>
      <button onClick={() => goTo('security-method')} style={{ width: '100%', padding: 12, marginTop: 8, background: 'transparent', border: 'none', color: 'var(--txt-3)', fontWeight: 600, cursor: 'pointer' }}>Choose another method</button>
    </motion.div>
  );

  const renderSetCipher = () => (
    <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -20 }}>
      <div style={{ marginBottom: 8, fontSize: 12, fontWeight: 700, color: 'var(--gold)', letterSpacing: 1, textTransform: 'uppercase' }}>Final step</div>
      <h1 className="text-gradient" style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Choose your cipher</h1>
      <p style={{ color: 'var(--txt-3)', fontSize: 14, marginBottom: 20 }}>
        Secure this device with a <strong>cipher</strong>: an ordered sequence of glyphs from this wall —
        any shapes, symbols, numbers or letters. Four to twelve glyphs, whichever you engrave; that exact sequence
        unlocks wallet actions that need a signature on this device, such as sending, staking, voting or withdrawing.
        You can add a PIN later in Security settings. The cipher is never stored in plain text — forget it and the
        wallet can only be restored from the recovery phrase you saved.
      </p>
      {error && (
        <div style={{ color: 'var(--red)', fontSize: 13, padding: 12, background: 'var(--red-dim)', borderRadius: 8, display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
          <AlertTriangle size={16} />{error}
        </div>
      )}
      <CipherSetup onSubmit={handleSetSecret} busy={loading} error={null} />
      <button onClick={() => goTo('security-method')} style={{ width: '100%', padding: 12, marginTop: 8, background: 'transparent', border: 'none', color: 'var(--txt-3)', fontWeight: 600, cursor: 'pointer' }}>Choose another method</button>
    </motion.div>
  );

  const renderSuccess = () => (
    <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }} style={{ textAlign: 'center' }}>
      <div style={{ width: 64, height: 64, borderRadius: '50%', background: 'var(--green-dim)', border: '2px solid var(--green)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 24px' }}>
        <Check size={32} style={{ color: 'var(--green)' }} />
      </div>
      <h1 className="text-gradient" style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>{mode === 'create' ? 'Wallet created' : 'Wallet connected'}</h1>
      <p style={{ color: 'var(--txt-3)', fontSize: 14, marginBottom: 24 }}>
        {mode === 'create' ? 'Your new Mallchain wallet is ready to use.' : 'Your wallet has been successfully connected.'}
      </p>
      <div style={{ padding: 16, background: 'var(--bg-2)', border: '1px solid var(--border)', borderRadius: 12, marginBottom: 24, display: 'flex', alignItems: 'center', gap: 12 }}>
        <span style={{ fontFamily: 'monospace', fontSize: 13, wordBreak: 'break-all', flex: 1 }}>{walletAddress}</span>
        <button onClick={handleCopyAddress} style={{ padding: '6px 10px', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, color: 'var(--txt-3)', fontSize: 12, fontWeight: 600, cursor: 'pointer', flexShrink: 0 }}>Copy</button>
      </div>
      <button onClick={() => { wizard.reset(); navigate('/'); }} style={{ width: '100%', padding: 14, background: 'var(--gold)', border: 'none', borderRadius: 12, color: 'var(--gold-ink)', fontSize: 14, fontWeight: 700, cursor: 'pointer' }}>
        Go to dashboard
      </button>
    </motion.div>
  );

  return (
    <div style={{ maxWidth: 560, margin: '0 auto', padding: '32px 20px' }}>
      <AnimatePresence mode="wait">
        {step === 'landing' && renderLanding()}
        {step === 'create-password' && (
          <CreatePasswordStep password={password} setPassword={setPassword} error={error} onContinue={() => goTo('create-seed')} onBack={() => goTo('landing')} />
        )}
        {step === 'create-seed' && (
          <CreateSeedStep seedWords={seedWords} seedSaved={seedSaved} setSeedSaved={setSeedSaved} seedRevealed={seedRevealed} setSeedRevealed={setSeedRevealed} error={error} onGenerate={generateMnemonic} onCopySeed={handleCopySeed} onContinue={() => { if (!seedSaved) { setError('Please confirm you have saved your recovery phrase'); return; } goTo('create-confirm'); }} onBack={() => goTo('create-password')} />
        )}
        {step === 'create-confirm' && (
          <CreateConfirmStep seedWords={seedWords} confirmPicked={confirmPicked} setConfirmPicked={setConfirmPicked} confirmError={confirmError} error={error} onContinue={() => { if (confirmPicked.join(' ') === seedWords.join(' ')) goTo('create-secure'); else { setConfirmError(true); setError('Incorrect word order'); } }} onBack={() => goTo('create-seed')} />
        )}
        {step === 'create-secure' && (
          <CreateSecureStep securedMethod={securedMethod} setSecuredMethod={setSecuredMethod} error={error} loading={loading} onStoreEncrypted={handleStoreEncrypted} onDownloadBackup={handleDownloadBackup} onContinue={handleCreateWallet} />
        )}
        {step === 'owner-authorize' && renderOwnerAuthorize()}
        {step === 'security-method' && renderSecurityMethod()}
        {step === 'set-pin' && renderSetPin()}
        {step === 'set-cipher' && renderSetCipher()}
        {step === 'connect-method' && (
          <ConnectMethodStep vaultCount={vault.length} onSelectRetrieve={() => goTo('connect-retrieve')} onSelectImport={() => goTo('connect-import')} onBack={() => goTo('landing')} />
        )}
        {step === 'connect-retrieve' && (
          <ConnectRetrieveStep vault={vault} error={error} loading={loading} onUnlock={handleRetrieveUnlock} onContinueWithSeed={handleRetrieveContinue} onBack={() => goTo('connect-method')} onForgotPassword={() => { setError(''); setPasswordResetMode(true); goTo('connect-import'); }} />
        )}
        {step === 'connect-import' && (
          <ConnectImportStep passwordResetMode={passwordResetMode} error={error} loading={loading} onImport={handleImportPhrase} onPaste={handlePaste} onBack={() => { setPasswordResetMode(false); goTo('connect-method'); }} />
        )}
        {step === 'success' && renderSuccess()}
      </AnimatePresence>
    </div>
  );
}
