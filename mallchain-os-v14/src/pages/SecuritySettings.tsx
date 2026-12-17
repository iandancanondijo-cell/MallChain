/**
 * Security Settings Page
 * Phase 3 Section 11: Security Settings Page - Tasks 11.1-11.10
 *
 * Features:
 * - Enroll, add, or rotate a PIN and/or Cipher Wall credential
 * - Biometric settings enable/disable
 * - Two-factor authentication enrollment, backup codes and disable
 * - Session timeout configuration
 * - Recent activity log
 * - Sign out everywhere button
 * - Self-service data export and account erasure
 */

import React, { useState, useRef } from 'react';
import QRCode from 'qrcode';
import { store, type Activity, type WalletProtectionMethod } from '../store/store';
import { useStoreVersion, toast } from '../components/ui';
import { verifyPin, decryptMnemonic, validatePinFormat } from '../services/security';
import { saveWalletCredential, type WalletCredentialSaveOptions } from '../features/wallet/credentialSave';
import { authService } from '../services/auth';
import { settingsApi, type UserSettingsData } from '../services/settingsApi';
import { gdprApi } from '../services/gdprApi';
import { requestMnemonic } from '../services/mnemonicAccess';
import { getStatus, setupKeyRecovery, confirmKeyRecovery, testRecovery, disableKeyRecovery } from '../services/vaultRecovery';
import { webauthnApi, passkeysSupported, type PasskeySummary } from '../services/webauthnApi';
import PrivateKeyExport from '../components/PrivateKeyExport';
import PINInput from '../components/PINInput';
import { CipherWall, CipherSetup } from '../components/CipherWall';
import '../styles/security-settings.css';

interface SecuritySettingsState {
  showChangePinModal: boolean;
  showActivityLog: boolean;
  showSignOutModal: boolean;
  showPrivateKeyExport: boolean;

  // null = no preference saved, so the deployment's SESSION_TTL_MIN decides
  // (backend/src/utils/sessionPolicy.js). Deliberately not a number: a fake
  // default here is what let this control claim 15 minutes for an account
  // whose sessions actually last 30.
  sessionTimeout: number | null;
}

interface WalletProtectionProof {
  secret: string;
  method: WalletProtectionMethod;
}

type SaveWalletProtection = (
  method: WalletProtectionMethod,
  secret: string,
  mnemonic: string,
  proof: WalletProtectionProof | null,
  idempotencyKey?: string,
) => ReturnType<typeof saveWalletCredential>;

/** Make an already-enrolled method active without changing its secret. */
type ActivateWalletProtection = (
  method: WalletProtectionMethod,
  mnemonic: string,
  proof: WalletProtectionProof | null,
  idempotencyKey?: string,
) => ReturnType<typeof saveWalletCredential>;

/** Writes the one-time 2FA backup codes to a text download. */
function downloadBackupCodes(codes: string[]) {
  const now = new Date();
  const stamp = now.toISOString().replace('T', ' ').slice(0, 19);
  const lines = [
    'Mallchain account — two-factor backup codes',
    `Generated: ${stamp} UTC`,
    '',
    `This document contains ${codes.length} single-use backup codes.`,
    'Each code works exactly once. Store this file somewhere safe and offline.',
    '',
    ...codes.map((code, index) => `${String(index + 1).padStart(2, ' ')}. ${code}`),
    '',
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `mallchain-backup-codes-${now.toISOString().slice(0, 10)}.txt`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function SecuritySettings() {
  useStoreVersion();
  const st = store.state;
  const enrolledMethods = store.getEnrolledWalletMethods();
  const activeMethod = store.getActiveWalletMethod();
  const hasSecretSet = enrolledMethods.length > 0;
  const hasLocalKeys = store.hasLocalWalletKeys();
  const [state, setState] = useState<SecuritySettingsState>({
    showChangePinModal: false,
    showActivityLog: false,
    showSignOutModal: false,
    showPrivateKeyExport: false,

    sessionTimeout: null,
  });

  const [settings, setSettings] = useState<UserSettingsData | null>(null);

  // Load real settings on mount (session timeout lives here — backend/src/routes/settings.js).
  React.useEffect(() => {
    settingsApi.get().then((res) => {
      if (res.ok && res.data) {
        setSettings(res.data);
        // Whatever the account has saved, including null. The route accepts
        // only 5/15/30/null, so there is nothing here to second-guess.
        setState((prev) => ({ ...prev, sessionTimeout: res.data!.security.sessionTimeout }));
      } else {
        // Without this the selector below shows its hardcoded 15 as if it were
        // the account's saved value, and pressing a button silently does
        // nothing (handleSessionTimeoutChange has no settings document to
        // merge into).
        toast(res.error || 'Could not load your security settings', false);
      }
    });
  }, []);

  // Encrypted Key Backup (x/vault): password+TOTP-gated on-chain recovery
  // of a dedicated ed25519 key, separate from the login 2FA managed on the
  // Profile page. See services/vaultRecovery.ts.
  type VaultStatus = 'loading' | 'none' | 'pending' | 'active';
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>('loading');
  const [vaultModal, setVaultModal] = useState<null | 'setup' | 'confirm' | 'test' | 'disable'>(null);
  const [vaultPassword, setVaultPassword] = useState('');
  const [vaultCode, setVaultCode] = useState('');
  const [vaultQr, setVaultQr] = useState<{ secret: string; dataUrl: string } | null>(null);
  const [vaultBusy, setVaultBusy] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [vaultTestResult, setVaultTestResult] = useState<string | null>(null);

  const refreshVaultStatus = React.useCallback(async () => {
    if (!st.wallet.address) {
      setVaultStatus('none');
      return;
    }
    try {
      const blob = await getStatus(st.wallet.address);
      setVaultStatus(!blob.found ? 'none' : blob.ciphertext ? 'active' : 'pending');
    } catch {
      setVaultStatus('none');
    }
  }, [st.wallet.address]);

  React.useEffect(() => {
    refreshVaultStatus();
  }, [refreshVaultStatus]);

  // Passkeys (WebAuthn). The server stores a credential id, a public key and a
  // counter; the biometric template stays in this device's secure element and
  // is never uploaded. `null` means "not loaded yet", [] means "none enrolled".
  const supportsPasskeys = React.useMemo(() => passkeysSupported(), []);
  const [passkeys, setPasskeys] = useState<PasskeySummary[] | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);

  const refreshPasskeys = React.useCallback(async () => {
    const res = await webauthnApi.listPasskeys();
    if (res.ok && res.data) {
      setPasskeys(res.data);
      setPasskeyError(null);
    } else {
      setPasskeys([]);
      setPasskeyError(res.error || 'Could not load your passkeys.');
    }
  }, []);

  React.useEffect(() => {
    refreshPasskeys();
  }, [refreshPasskeys]);

  const addPasskey = async () => {
    setPasskeyBusy(true);
    setPasskeyError(null);
    const res = await webauthnApi.registerPasskey();
    setPasskeyBusy(false);
    if (!res.ok) {
      setPasskeyError(res.error || 'Could not add a passkey.');
      return;
    }
    await refreshPasskeys();
    toast('Passkey added on this device');
  };

  const removePasskey = async (id: string) => {
    setPasskeyBusy(true);
    setPasskeyError(null);
    const res = await webauthnApi.deletePasskey(id);
    setPasskeyBusy(false);
    if (!res.ok) {
      setPasskeyError(res.error || 'Could not remove that passkey.');
      return;
    }
    await refreshPasskeys();
    toast('Passkey removed');
  };

  const openVaultModal = (modal: 'setup' | 'confirm' | 'test' | 'disable') => {
    setVaultPassword('');
    setVaultCode('');
    setVaultError(null);
    setVaultTestResult(null);
    if (modal === 'setup') setVaultQr(null);
    setVaultModal(modal);
  };

  const submitVaultSetup = async () => {
    setVaultBusy(true);
    setVaultError(null);
    try {
      const mnemonic = await requestMnemonic();
      if (!mnemonic) {
        setVaultBusy(false);
        return;
      }
      const { uri, secret } = await setupKeyRecovery({
        mnemonic,
        address: st.wallet.address,
        password: vaultPassword,
        accountName: st.wallet.address,
        issuer: 'Mallchain',
      });
      const dataUrl = await QRCode.toDataURL(uri, { width: 220, margin: 1 });
      setVaultQr({ secret, dataUrl });
      toast('Vault registered on-chain — scan the code, then confirm below', true);
    } catch (e) {
      setVaultError(e instanceof Error ? e.message : 'Setup failed');
    } finally {
      setVaultBusy(false);
    }
  };

  const submitVaultConfirm = async () => {
    setVaultBusy(true);
    setVaultError(null);
    try {
      const mnemonic = await requestMnemonic();
      if (!mnemonic) {
        setVaultBusy(false);
        return;
      }
      await confirmKeyRecovery({ mnemonic, address: st.wallet.address, password: vaultPassword, code: vaultCode });
      toast('Encrypted key backup confirmed', true);
      setVaultModal(null);
      refreshVaultStatus();
    } catch (e) {
      setVaultError(e instanceof Error ? e.message : 'Confirmation failed');
    } finally {
      setVaultBusy(false);
    }
  };

  const submitVaultTest = async () => {
    setVaultBusy(true);
    setVaultError(null);
    setVaultTestResult(null);
    try {
      const result = await testRecovery({ address: st.wallet.address, password: vaultPassword, code: vaultCode });
      setVaultTestResult(result.ok ? 'Recovery works — this password and code correctly recover your backed-up key.' : result.reason);
    } catch (e) {
      setVaultError(e instanceof Error ? e.message : 'Test failed');
    } finally {
      setVaultBusy(false);
    }
  };

  const submitVaultDisable = async () => {
    setVaultBusy(true);
    setVaultError(null);
    try {
      const mnemonic = await requestMnemonic();
      if (!mnemonic) {
        setVaultBusy(false);
        return;
      }
      await disableKeyRecovery({ mnemonic, address: st.wallet.address });
      toast('Encrypted key backup disabled', true);
      setVaultModal(null);
      refreshVaultStatus();
    } catch (e) {
      setVaultError(e instanceof Error ? e.message : 'Disable failed');
    } finally {
      setVaultBusy(false);
    }
  };

  // Wallet protection is method-specific: PIN and cipher each encrypt the same
  // phrase independently, either enrolled method can unlock, and the newly
  // saved method becomes the single active method. The save path proves the
  // local ciphertext and performs proofed server enrollment/rotation.
  const saveWalletProtection: SaveWalletProtection = (
    method,
    secret,
    mnemonic,
    proof,
    idempotencyKey,
  ) => saveWalletCredential(mnemonic, secret, {
    method,
    currentSecret: proof?.secret,
    currentMethod: proof?.method,
    idempotencyKey,
  } satisfies WalletCredentialSaveOptions);

  // Switch the active method to one that is already enrolled, reusing its stored
  // credential. The proof secret authorizes the rotation; no new cipher is carved
  // and no new hash is derived, so PIN<->cipher switching is a single action.
  const activateWalletProtection: ActivateWalletProtection = (
    method,
    mnemonic,
    proof,
    idempotencyKey,
  ) => saveWalletCredential(mnemonic, proof?.secret ?? '', {
    method,
    currentSecret: proof?.secret,
    currentMethod: proof?.method,
    activateExisting: true,
    idempotencyKey,
  } satisfies WalletCredentialSaveOptions);

  // Task 11.8: Session timeout — persisted via the real settings API
  // (backend/src/routes/settings.js), same pattern features/settings/Settings.tsx
  // already uses for other preference fields.
  const handleSessionTimeoutChange = async (timeout: number | null) => {
    if (!settings) {
      // Do not leave a choice highlighted on screen that the server never
      // accepted: with no settings document there is nothing to merge into.
      toast('Your settings are still loading — try again in a moment', false);
      return;
    }
    const previousTimeout = state.sessionTimeout;
    const previousSettings = settings;
    setState(prev => ({ ...prev, sessionTimeout: timeout }));
    const updatedSecurity = { ...settings.security, sessionTimeout: timeout };
    setSettings({ ...settings, security: updatedSecurity });
    const res = await settingsApi.update({ security: updatedSecurity });
    if (!res.ok) {
      // The highlighted button is a claim about when this session ends, so a
      // write the server refused must not leave the new choice highlighted.
      setState(prev => ({ ...prev, sessionTimeout: previousTimeout }));
      setSettings(previousSettings);
      toast(res.error || 'Failed to save session timeout', false);
      return;
    }
    // The route answers with the merged document, so the answer is what gets
    // shown; only when it carries nothing does the clicked value stand.
    const stored = res.data?.security.sessionTimeout ?? timeout;
    if (res.data) setSettings(res.data);
    setState(prev => ({ ...prev, sessionTimeout: stored }));
    toast(stored === null ? 'Next sign-in uses the service default' : `Next sign-in ends after ${stored} minutes`, true);
  };

  // Task 11.10: Sign out everywhere — revokes every token issued to this
  // account (middleware/tokenDenylist.js), then does the same local logout
  // (token clear + store reset) as a regular sign-out. Previously this only
  // ever did the local half despite its name — any other device holding a
  // token for this account stayed fully signed in.
  const handleSignOutEverywhere = async () => {
    setState(prev => ({ ...prev, showSignOutModal: false }));
    const ok = await authService.logoutEverywhere();
    toast(ok ? 'Signed out from all devices' : 'Signed out here, but revoking other devices failed — try again if you suspect unauthorized access', ok);
  };

  // ── Two-factor authentication (TOTP) ──
  const [twoFaSetup, setTwoFaSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [twoFaView, setTwoFaView] = useState<'qr' | 'manual'>('qr');
  const [twoFaQr, setTwoFaQr] = useState<string | null>(null);
  const [twoFaQrError, setTwoFaQrError] = useState(false);
  const [twoFaCode, setTwoFaCode] = useState('');
  const [twoFaBusy, setTwoFaBusy] = useState(false);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [twoFaDisableOpen, setTwoFaDisableOpen] = useState(false);
  const [twoFaDisableCode, setTwoFaDisableCode] = useState('');

  React.useEffect(() => {
    if (!twoFaSetup) {
      setTwoFaQr(null);
      setTwoFaQrError(false);
      return;
    }
    let cancelled = false;
    setTwoFaQr(null);
    setTwoFaQrError(false);
    QRCode.toDataURL(twoFaSetup.otpauthUrl, { width: 220, margin: 1 })
      .then((url) => { if (!cancelled) setTwoFaQr(url); })
      .catch(() => {
        if (cancelled) return;
        setTwoFaQrError(true);
        setTwoFaView('manual');
      });
    return () => { cancelled = true; };
  }, [twoFaSetup]);

  const reloadSettings = async () => {
    const res = await settingsApi.get();
    if (res.ok && res.data) setSettings(res.data);
  };

  const startTwoFa = async () => {
    setTwoFaBusy(true);
    const res = await settingsApi.setup2fa();
    setTwoFaBusy(false);
    if (res.ok && res.data) {
      setTwoFaSetup(res.data);
      setTwoFaView('qr');
      setTwoFaCode('');
      return;
    }
    toast(res.error || 'Could not start 2FA setup', false);
  };

  const confirmEnableTwoFa = async () => {
    if (!twoFaCode) return;
    setTwoFaBusy(true);
    const res = await settingsApi.enable2fa(twoFaCode);
    setTwoFaBusy(false);
    if (!res.ok || !res.data) {
      toast(res.error || 'Invalid code', false);
      return;
    }
    setTwoFaSetup(null);
    setBackupCodes(res.data.backupCodes);
    setSettings(prev => prev
      ? { ...prev, security: { ...prev.security, twoFactorEnabled: true } }
      : prev);
    await reloadSettings();
    toast('2FA enabled');
  };

  const confirmDisableTwoFa = async () => {
    if (!twoFaDisableCode) return;
    setTwoFaBusy(true);
    const res = await settingsApi.disable2fa(twoFaDisableCode);
    setTwoFaBusy(false);
    if (!res.ok) {
      toast(res.error || 'Failed to disable 2FA', false);
      return;
    }
    setTwoFaDisableOpen(false);
    setTwoFaDisableCode('');
    setSettings(prev => prev
      ? { ...prev, security: { ...prev.security, twoFactorEnabled: false } }
      : prev);
    await reloadSettings();
    toast('2FA disabled');
  };

  // ── Data rights (GDPR export & erasure) ──
  const [dataExportBusy, setDataExportBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const downloadData = async () => {
    setDataExportBusy(true);
    const res = await gdprApi.exportData();
    setDataExportBusy(false);
    if (!res.ok || !res.data) {
      toast(res.error || 'Could not export your data', false);
      return;
    }
    try {
      const blob = new Blob([JSON.stringify(res.data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `mallchain-data-export-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast('Your data export has been downloaded');
    } catch {
      toast('Could not save the export file in this browser', false);
    }
  };

  const confirmDeleteAccount = async () => {
    if (deleteConfirm.trim() !== 'DELETE') {
      setDeleteError('Type DELETE to confirm.');
      return;
    }
    setDeleteBusy(true);
    setDeleteError(null);
    const res = await gdprApi.deleteAccount(deletePassword || undefined);
    setDeleteBusy(false);
    if (!res.ok) {
      setDeleteError(res.error || 'Could not delete your account');
      return;
    }
    setDeleteOpen(false);
    toast('Your account and personal data have been erased');
    authService.clearSession();
    store.resetSession();
    window.location.hash = '#/landing';
  };

  return (
    <div className="security-settings">
      <div className="page-header">
        <h1 className="text-gradient">Security Settings</h1>
        <p>Manage your account security and authentication methods</p>
      </div>

      {/* Section 1: Wallet Protection */}
      <section className="settings-section">
        <div className="section-header">
          <h2>Wallet Protection</h2>
          <span className={`section-status${hasSecretSet ? ' available' : ''}`}>
            {hasSecretSet ? (activeMethod === 'pin' ? 'PIN active' : 'Cipher active') : 'Not set'}
          </span>
        </div>

        <div className="settings-card card-glow bg-gradient-card">
          <div className="setting-item">
            <div className="setting-info">
              <h3>PIN and Cipher Wall</h3>
              <p>
                Enroll one method or keep both. Only the selected method is active,
                and either enrolled method unlocks the wallet in one challenge — never PIN first and cipher second.
              </p>
            </div>
            <button
              className="btn btn-secondary"
              onClick={() => setState(prev => ({ ...prev, showChangePinModal: true }))}
              disabled={!hasLocalKeys}
              title={hasLocalKeys ? 'Manage wallet unlock methods' : 'Connect or import this wallet before managing protection'}
            >
              {hasSecretSet ? 'Manage methods' : 'Set protection'}
            </button>
          </div>

          <div className="setting-divider" />

          <div className="protection-methods" aria-label="Enrolled wallet protection methods">
            {(['pin', 'cipher'] as WalletProtectionMethod[]).map((method) => {
              const enrolled = enrolledMethods.includes(method);
              const active = activeMethod === method;
              return (
                <div key={method} className={`protection-method${active ? ' active' : ''}`}>
                  <span>{method === 'pin' ? 'PIN' : 'Cipher Wall'}</span>
                  <small>{active ? 'Active' : enrolled ? 'Enrolled · inactive' : 'Not enrolled'}</small>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* Section 1.5: Private Key Export (Phase 3 Section 12) */}
      <section className="settings-section">
        <div className="section-header">
          <h2>Private Key & Backup</h2>
          <span className="section-status">⚠️ Advanced</span>
        </div>

        <div className="settings-card card-glow bg-gradient-card">
          <div className="setting-item">
            <div className="setting-info">
              <h3>Export Private Key</h3>
              <p>{hasLocalKeys && hasSecretSet ? 'View and backup your private key after unlocking with either enrolled method' : hasLocalKeys ? 'Set wallet protection above first — export is unlock-protected' : 'Connect this wallet on the device before exporting its private key'}</p>
            </div>
            <button
              className="btn btn-danger btn-sm"
              onClick={() => setState(prev => ({ ...prev, showPrivateKeyExport: true }))}
              disabled={!hasLocalKeys || !hasSecretSet}
              title={hasLocalKeys && hasSecretSet ? 'Exports private key after wallet unlock' : 'Local wallet keys and an enrolled unlock method are required'}
            >
              Export Key
            </button>
          </div>
        </div>
      </section>

      {/* Section 2: Biometric sign-in (passkeys / WebAuthn) */}
      <section className="settings-section">
        <div className="section-header">
          <h2>Biometric Sign-In</h2>
          <span className={`section-status ${passkeys && passkeys.length > 0 ? 'available' : supportsPasskeys ? '' : 'coming-soon'}`}>
            {!supportsPasskeys
              ? 'Not supported on this browser'
              : passkeys === null
                ? 'Checking…'
                : passkeys.length > 0
                  ? `✓ ${passkeys.length} passkey${passkeys.length === 1 ? '' : 's'}`
                  : 'Not set up'}
          </span>
        </div>

        <div className="settings-card card-glow bg-gradient-card">
          <div className="setting-item">
            <div className="setting-info">
              <h3>Sign in with Face ID, Touch ID or Windows Hello</h3>
              <p>
                A passkey lets you sign in with this device's own biometric check instead of
                typing a password. Only a public key is stored on our side — your fingerprint
                or face never leaves the device and no biometric template is ever sent to us.
              </p>
            </div>
            <button
              className="btn btn-primary btn-sm"
              onClick={addPasskey}
              disabled={!supportsPasskeys || passkeyBusy}
              title={supportsPasskeys ? 'Set up a passkey on this device' : 'This browser has no WebAuthn support'}
            >
              {passkeyBusy && <span className="spin" />} {passkeys && passkeys.length > 0 ? 'Add another device' : 'Set up a passkey'}
            </button>
          </div>

          {passkeyError && (
            <p className="placeholder-text" role="alert" style={{ color: 'var(--red, #d9534f)' }}>{passkeyError}</p>
          )}

          {passkeys && passkeys.length > 0 && (
            <div className="passkey-list" aria-label="Passkeys on your account">
              {passkeys.map((pk) => (
                <div key={pk.id} className="setting-item">
                  <div className="setting-info">
                    <h3>{pk.label || 'Passkey'}</h3>
                    <p>
                      Added {new Date(pk.createdAt).toLocaleDateString()}
                      {pk.lastUsedAt ? ` · last used ${new Date(pk.lastUsedAt).toLocaleDateString()}` : ' · not used yet'}
                      {pk.backedUp ? ' · synced to your account' : ''}
                    </p>
                  </div>
                  <button
                    className="btn btn-danger btn-sm"
                    onClick={() => removePasskey(pk.id)}
                    disabled={passkeyBusy}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          {!supportsPasskeys && (
            <p className="placeholder-text">
              This browser does not support passkeys. Sign in with your password and
              2FA on this device, or open Mallchain in a browser that supports WebAuthn.
            </p>
          )}
        </div>
      </section>

      {/* Section 3: Two-Factor Authentication */}
      <section className="settings-section">
        <div className="section-header">
          <h2>Two-Factor Authentication</h2>
          <span className={`section-status ${settings?.security.twoFactorEnabled ? 'available' : ''}`}>
            {settings?.security.twoFactorEnabled ? '✓ Enabled' : 'Not enabled'}
          </span>
        </div>

        <div className="settings-card card-glow bg-gradient-card">
          <div className="setting-item">
            <div className="setting-info">
              <h3>Authenticator app</h3>
              <p>
                Require a 6-digit code from an authenticator app in addition to your password
                when signing in. Backup codes let you get in if you lose the app.
              </p>
            </div>
            {settings?.security.twoFactorEnabled ? (
              <button
                className="btn btn-danger btn-sm"
                onClick={() => { setTwoFaDisableOpen(true); setTwoFaDisableCode(''); }}
              >
                Turn off 2FA
              </button>
            ) : (
              <button className="btn btn-primary btn-sm" onClick={startTwoFa} disabled={twoFaBusy || !settings}>
                {twoFaBusy && <span className="spin" />} Set up 2FA
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Section 3b: Encrypted Key Backup — on-chain cross-device recovery (x/vault), separate from login 2FA above */}
      <section className="settings-section">
        <div className="section-header">
          <h2>Encrypted Key Backup</h2>
          <span className={`section-status ${vaultStatus === 'active' ? 'available' : ''}`}>
            {vaultStatus === 'loading' ? 'Checking…' : vaultStatus === 'active' ? '✓ Active' : vaultStatus === 'pending' ? 'Setup started' : 'Not set up'}
          </span>
        </div>

        <div className="settings-card card-glow bg-gradient-card">
          <div className="setting-item">
            <div className="setting-info">
              <h3>Recover your wallet from any device</h3>
              <p>
                Backs up an encrypted recovery key on-chain, protected by a password and an
                authenticator app code you choose here. Neither ever leaves this browser — the
                chain only ever stores ciphertext.
              </p>
            </div>
            {vaultStatus === 'none' && (
              <button className="btn btn-primary btn-sm" onClick={() => openVaultModal('setup')}>Set up</button>
            )}
            {vaultStatus === 'pending' && (
              <button className="btn btn-primary btn-sm" onClick={() => openVaultModal('confirm')}>Finish setup</button>
            )}
            {vaultStatus === 'active' && (
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn btn-secondary btn-sm" onClick={() => openVaultModal('test')}>Test recovery</button>
                <button className="btn btn-danger btn-sm" onClick={() => openVaultModal('disable')}>Disable</button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Section 4: Session Settings */}
      <section className="settings-section">
        <div className="section-header">
          <h2>Session Management</h2>
        </div>

        <div className="settings-card card-glow bg-gradient-card">
          <div className="setting-item">
            <div className="setting-info">
              <h3>Session Timeout</h3>
              {/* Was "Automatically log out after inactivity". It is not
                  inactivity: utils/sessionPolicy.js writes this number into
                  the token's exp at sign-in, and activity does not extend it
                  (GET /api/sessions reports renewsOnActivity: false, which
                  Settings > Active Sessions now shows instead of contradicting). */}
              <p>
                Counted from the moment you sign in, not from your last click —
                staying active does not extend it. Applies to your next sign-in.
              </p>
            </div>
            <div className="timeout-selector">
              {[5, 15, 30].map(timeout => (
                <button
                  key={timeout}
                  className={`timeout-btn ${state.sessionTimeout === timeout ? 'active' : ''}`}
                  onClick={() => handleSessionTimeoutChange(timeout)}
                >
                  {timeout}m
                </button>
              ))}
              {/* Without this an account that chose 5m could never go back to
                  whatever the service sets, because the saved value was the
                  only thing the control knew about. */}
              <button
                className={`timeout-btn ${state.sessionTimeout === null ? 'active' : ''}`}
                onClick={() => handleSessionTimeoutChange(null)}
                title="Use the lifetime this service gives every session by default"
              >
                Default
              </button>
            </div>
          </div>

          <div className="setting-divider" />

          <div className="setting-item">
            <div className="setting-info">
              <h3>Recent Activity</h3>
              <p>Your recent account activity on this device</p>
            </div>
            <button
              className="btn btn-secondary btn-sm"
              onClick={() => setState(prev => ({ ...prev, showActivityLog: true }))}
            >
              View Activity
            </button>
          </div>
        </div>
      </section>

      {/* Section 5: Account Security */}
      <section className="settings-section">
        <div className="section-header">
          <h2>Account Security</h2>
        </div>

        <div className="settings-card card-glow bg-gradient-card">
          <div className="setting-item">
            <div className="setting-info">
              <h3>Sign Out Everywhere</h3>
              <p>End all active sessions on other devices</p>
            </div>
            <button
              className="btn btn-danger btn-sm"
              onClick={() => setState(prev => ({ ...prev, showSignOutModal: true }))}
            >
              Sign Out All
            </button>
          </div>
        </div>
      </section>

      {/* Section 6: Your Data (GDPR export & erasure) */}
      <section className="settings-section">
        <div className="section-header">
          <h2>Your Data</h2>
        </div>

        <div className="settings-card card-glow bg-gradient-card">
          <div className="setting-item">
            <div className="setting-info">
              <h3>Export my data</h3>
              <p>
                Download a machine-readable JSON copy of everything linked to your account:
                profile, settings, transaction references and task history.
              </p>
            </div>
            <button className="btn btn-secondary btn-sm" onClick={downloadData} disabled={dataExportBusy}>
              {dataExportBusy && <span className="spin" />} Download export
            </button>
          </div>

          <div className="setting-divider" />

          <div className="setting-item">
            <div className="setting-info">
              <h3>Delete my account</h3>
              <p>
                Permanently anonymizes your account and personal details. Financial records are
                retained only in redacted form for compliance. This cannot be undone.
              </p>
            </div>
            <button
              className="btn btn-danger btn-sm"
              onClick={() => {
                setDeleteOpen(true);
                setDeleteConfirm('');
                setDeletePassword('');
                setDeleteError(null);
              }}
            >
              Delete account
            </button>
          </div>
        </div>
      </section>

      {/* Wallet protection enrollment/rotation modal (state flag keeps its historical name) */}
      {state.showChangePinModal && (
        <ChangeCipherModal
          hasSecretSet={hasSecretSet}
          enrolledMethods={enrolledMethods}
          activeMethod={activeMethod}
          onClose={() => setState(prev => ({ ...prev, showChangePinModal: false }))}
          onSave={saveWalletProtection}
          onActivate={activateWalletProtection}
        />
      )}

      {/* Activity Log Modal — real activity feed (store.state.activity), not fabricated entries */}
      {state.showActivityLog && (
        <ActivityLogModal
          activity={st.activity}
          onClose={() => setState(prev => ({ ...prev, showActivityLog: false }))}
        />
      )}

      {/* Sign Out Everywhere Modal */}
      {state.showSignOutModal && (
        <SignOutModal
          onConfirm={handleSignOutEverywhere}
          onCancel={() => setState(prev => ({ ...prev, showSignOutModal: false }))}
        />
      )}

      {/* Private Key Export Modal (Phase 3 Section 12) */}
      {state.showPrivateKeyExport && (
        <PrivateKeyExport
          encryptedMnemonic={store.getWalletCredential(activeMethod || enrolledMethods[0] || 'pin')?.encryptedMnemonic || st.wallet.pinEncryptedMnemonic}
          walletAddress={st.wallet.address || ''}
          onClose={() => setState(prev => ({ ...prev, showPrivateKeyExport: false }))}
        />
      )}

      {/* Encrypted Key Backup modals (x/vault setup/confirm/test/disable) */}
      {vaultModal && (
        <KeyVaultModal
          mode={vaultModal}
          password={vaultPassword}
          code={vaultCode}
          qr={vaultQr}
          busy={vaultBusy}
          error={vaultError}
          testResult={vaultTestResult}
          onPasswordChange={setVaultPassword}
          onCodeChange={setVaultCode}
          onSetupSubmit={submitVaultSetup}
          onConfirmSubmit={submitVaultConfirm}
          onTestSubmit={submitVaultTest}
          onDisableSubmit={submitVaultDisable}
          onProceedToConfirm={() => openVaultModal('confirm')}
          onClose={() => setVaultModal(null)}
        />
      )}

      {/* Two-factor setup modal */}
      {twoFaSetup && (
        <div className="modal-overlay">
          <div className="modal modal-md">
            <h3>Enable two-factor authentication</h3>
            <p className="tiny mb">
              {twoFaView === 'qr' && !twoFaQrError
                ? 'Scan this code with your authenticator app, then enter the 6-digit code it shows. Until you enter a code, 2FA is not on.'
                : 'Add this key to your authenticator app, then enter the 6-digit code it shows. Until you do, 2FA is not on.'}
            </p>

            {!twoFaQrError && (
              <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                <button
                  type="button"
                  className={`btn btn-sm${twoFaView === 'qr' ? ' btn-primary' : ' btn-secondary'}`}
                  aria-pressed={twoFaView === 'qr'}
                  onClick={() => setTwoFaView('qr')}
                >
                  Scan QR code
                </button>
                <button
                  type="button"
                  className={`btn btn-sm${twoFaView === 'manual' ? ' btn-primary' : ' btn-secondary'}`}
                  aria-pressed={twoFaView === 'manual'}
                  onClick={() => setTwoFaView('manual')}
                >
                  Enter key manually
                </button>
              </div>
            )}

            {twoFaView === 'qr' && !twoFaQrError ? (
              <div style={{ textAlign: 'center', marginBottom: 12 }}>
                {twoFaQr ? (
                  <img
                    src={twoFaQr}
                    alt="Authenticator setup QR code — scan with your phone"
                    width={220}
                    height={220}
                    style={{ background: '#fff', padding: 8, borderRadius: 8 }}
                  />
                ) : (
                  <div className="tiny" role="status">Generating QR code…</div>
                )}
              </div>
            ) : (
              <div className="card" style={{ padding: 12, marginBottom: 12, fontFamily: 'monospace', fontSize: 13, wordBreak: 'break-all' }}>
                {twoFaSetup.secret}
              </div>
            )}

            {twoFaQrError && (
              <p className="tiny mb">A QR code could not be generated on this device. Enter the key above instead.</p>
            )}

            <div className="form-group">
              <label htmlFor="security-2fa-code">6-digit code</label>
              <input
                id="security-2fa-code"
                inputMode="numeric"
                placeholder="123456"
                value={twoFaCode}
                onChange={(e) => setTwoFaCode(e.target.value)}
                autoFocus
              />
            </div>
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={() => setTwoFaSetup(null)} disabled={twoFaBusy}>Cancel</button>
              <button className="btn btn-primary" onClick={confirmEnableTwoFa} disabled={twoFaBusy || !twoFaCode}>
                {twoFaBusy ? 'Verifying…' : 'Verify and enable'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Backup codes modal — shown exactly once after enabling */}
      {backupCodes && (
        <div className="modal-overlay">
          <div className="modal modal-md">
            <h3>Save your backup codes</h3>
            <p className="error-message">
              These are shown once. You get {backupCodes.length} single-use codes. Any one can
              replace a code from your authenticator app, and each stops working the moment it is
              used. Download the document now; it will not be shown again.
            </p>
            <div className="card" style={{ padding: 12, marginBottom: 12, fontFamily: 'monospace', fontSize: 13, display: 'grid', gap: 4 }}>
              {backupCodes.map((c) => <div key={c}>{c}</div>)}
            </div>
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={() => setBackupCodes(null)}>Done</button>
              <button className="btn btn-primary" onClick={() => downloadBackupCodes(backupCodes)}>Download backup codes (.txt)</button>
            </div>
          </div>
        </div>
      )}

      {/* Disable 2FA modal */}
      {twoFaDisableOpen && (
        <div className="modal-overlay">
          <div className="modal modal-md">
            <h3>Turn off two-factor authentication</h3>
            <p className="tiny mb">
              Enter a current code from your authenticator app, or one of your backup codes, to
              prove this is you.
            </p>
            <div className="form-group">
              <label htmlFor="security-2fa-off-code">Code</label>
              <input
                id="security-2fa-off-code"
                placeholder="123456 or backup code"
                value={twoFaDisableCode}
                onChange={(e) => setTwoFaDisableCode(e.target.value)}
                autoFocus
              />
            </div>
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={() => setTwoFaDisableOpen(false)} disabled={twoFaBusy}>Cancel</button>
              <button className="btn btn-danger" onClick={confirmDisableTwoFa} disabled={twoFaBusy || !twoFaDisableCode}>
                {twoFaBusy ? 'Disabling…' : 'Disable 2FA'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete account modal */}
      {deleteOpen && (
        <div className="modal-overlay">
          <div className="modal modal-md">
            <h3>Delete your account</h3>
            <p className="tiny mb">
              This permanently anonymizes your profile and personal details and cannot be undone.
              Export your data first if you want a copy. If your account uses a password, enter it
              to confirm; Google-only accounts can leave it blank. Type DELETE below to confirm.
            </p>
            {deleteError && <div className="error-message" role="alert">{deleteError}</div>}
            <div className="form-group">
              <label htmlFor="delete-account-password">Current password (if you have one)</label>
              <input
                id="delete-account-password"
                type="password"
                value={deletePassword}
                onChange={(e) => setDeletePassword(e.target.value)}
                autoComplete="current-password"
              />
            </div>
            <div className="form-group">
              <label htmlFor="delete-account-confirm">Type DELETE to confirm</label>
              <input
                id="delete-account-confirm"
                value={deleteConfirm}
                onChange={(e) => setDeleteConfirm(e.target.value)}
                autoFocus
              />
            </div>
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={() => setDeleteOpen(false)} disabled={deleteBusy}>Cancel</button>
              <button
                className="btn btn-danger"
                onClick={confirmDeleteAccount}
                disabled={deleteBusy || deleteConfirm.trim() !== 'DELETE'}
              >
                {deleteBusy ? 'Deleting…' : 'Delete account permanently'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Wallet protection enrollment/rotation modal.
 *
 * A current PIN or cipher is entered once. Local hashes for all enrolled methods
 * are checked together, then only the matching credential's ciphertext is
 * opened. The proven secret authorizes one server rotation; it is never sent as
 * a second challenge after the new method has been chosen.
 */
function ChangeCipherModal({ hasSecretSet, enrolledMethods, activeMethod, onClose, onSave, onActivate }: {
  hasSecretSet: boolean;
  enrolledMethods: WalletProtectionMethod[];
  activeMethod: WalletProtectionMethod | '';
  onClose: () => void;
  onSave: SaveWalletProtection;
  onActivate: ActivateWalletProtection;
}) {
  const st = store.state;
  const [phase, setPhase] = useState<'unlock' | 'choose'>(hasSecretSet ? 'unlock' : 'choose');
  const [targetMethod, setTargetMethod] = useState<WalletProtectionMethod>(
    activeMethod || (enrolledMethods.includes('pin') ? 'pin' : 'cipher'),
  );
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // An enrolled-but-inactive method defaults to a one-click "activate"; its
  // new-secret form only appears when the user explicitly chooses to replace it.
  const [replaceOpen, setReplaceOpen] = useState(false);
  const proofRef = useRef<WalletProtectionProof | null>(null);
  const mnemonicRef = useRef<string | null>(null);
  const pendingRef = useRef<{ method: WalletProtectionMethod; secret: string; key: string; activate?: boolean } | null>(null);

  const clearSensitiveState = () => {
    proofRef.current = null;
    mnemonicRef.current = null;
    pendingRef.current = null;
    setPin('');
    setConfirmPin('');
  };

  const cancel = () => {
    if (busy) return;
    clearSensitiveState();
    onClose();
  };

  const unlock = async (secret: string) => {
    setBusy(true);
    setError(null);
    try {
      const methods = store.getEnrolledWalletMethods();
      const matches = await Promise.all(methods.map(async (method) => {
        const credential = store.getWalletCredential(method);
        if (!credential) return null;
        const verification = await verifyPin(secret, credential.hash);
        return verification.success && verification.valid ? { method, credential } : null;
      }));
      const matched = matches.find((entry) => entry !== null);
      if (!matched) {
        setError('Current PIN or cipher does not match this wallet');
        return;
      }

      const decryptResult = await decryptMnemonic(matched.credential.encryptedMnemonic, secret);
      if (!decryptResult.success || !decryptResult.decrypted) {
        setError(decryptResult.error || 'Failed to unlock wallet with the matched method');
        return;
      }

      proofRef.current = { secret, method: matched.method };
      mnemonicRef.current = decryptResult.decrypted;
      setPhase('choose');
    } catch {
      setError('Could not verify the current wallet secret. Nothing was changed.');
    } finally {
      setBusy(false);
    }
  };

  // Shared by "save a new secret" and "activate an enrolled method": both go
  // through saveWalletCredential, so both get the same proof, rollback, retry
  // and idempotency handling.
  const runChange = async (
    kind: 'save' | 'activate',
    method: WalletProtectionMethod,
    secret: string,
    retryKey?: string,
  ) => {
    const mnemonic = mnemonicRef.current ?? st.wallet.mnemonic;
    if (!mnemonic) {
      setError('No wallet keys were found on this device. Reconnect the wallet before changing protection.');
      return;
    }
    if (kind === 'activate' && !proofRef.current) {
      setError('Unlock with your current PIN or cipher before switching the active method.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const result = kind === 'activate'
        ? await onActivate(method, mnemonic, proofRef.current, retryKey)
        : await onSave(method, secret, mnemonic, proofRef.current, retryKey);
      if (result.ok) {
        clearSensitiveState();
        toast(`${method === 'pin' ? 'PIN' : 'Cipher'} is now the active wallet unlock method`, true);
        onClose();
        return;
      }

      if (result.retryable && result.idempotencyKey) {
        pendingRef.current = { method, secret, key: result.idempotencyKey, activate: kind === 'activate' };
      } else {
        pendingRef.current = null;
      }
      setError(result.error);
    } catch {
      pendingRef.current = null;
      setError('The wallet protection change could not be completed. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const attemptSave = (method: WalletProtectionMethod, secret: string, retryKey?: string) => runChange('save', method, secret, retryKey);
  const attemptActivate = (method: WalletProtectionMethod, retryKey?: string) => runChange('activate', method, '', retryKey);

  // One retry button covers both paths; the pending record remembers which kind
  // of operation produced the uncertain result.
  const retryPending = () => {
    const pending = pendingRef.current;
    if (!pending) return;
    if (pending.activate) void attemptActivate(pending.method, pending.key);
    else void attemptSave(pending.method, pending.secret, pending.key);
  };

  const savePin = () => {
    if (!validatePinFormat(pin)) {
      setError('Choose a 4-8 digit PIN that is not a repeated or straight sequential pattern.');
      return;
    }
    if (pin !== confirmPin) {
      setError('The two PIN entries do not match.');
      return;
    }
    void attemptSave('pin', pin);
  };

  const activateTarget = () => void attemptActivate(targetMethod);

  const chooseMethod = (method: WalletProtectionMethod) => {
    if (busy || method === targetMethod) return;
    pendingRef.current = null;
    setTargetMethod(method);
    setPin('');
    setConfirmPin('');
    setReplaceOpen(false);
    setError(null);
  };

  const targetEnrolled = enrolledMethods.includes(targetMethod);
  const targetIsActive = activeMethod === targetMethod;
  // Enrolled but not the current active method → offer the one-tap switch, which
  // is the whole point of keeping both methods enrolled.
  const canActivate = targetEnrolled && !targetIsActive;
  // The new-secret form shows when adding a method, when the chosen method is
  // already active (replace is the only change left), or when the user opened it
  // to replace an inactive method's secret.
  const showSecretForm = !targetEnrolled || targetIsActive || replaceOpen;
  const targetLabel = targetMethod === 'pin' ? 'PIN' : 'Cipher';
  const saveLabel = !hasSecretSet ? `Set ${targetLabel}` : targetEnrolled ? `Replace ${targetLabel}` : `Add ${targetLabel}`;

  return (
    <div className="modal-overlay">
      <div className="modal" style={{ maxWidth: 780, width: '95%', maxHeight: '92vh', overflowY: 'auto' }}>
        <h3>
          {phase === 'unlock'
            ? 'Unlock to manage wallet protection'
            : hasSecretSet ? 'Choose the method to enroll or replace' : 'Choose wallet protection'}
        </h3>
        <p style={{ fontSize: 13, color: 'var(--txt-3)', margin: '6px 0 12px' }}>
          {phase === 'unlock'
            ? 'Enter your current PIN or cipher once. It is checked against either enrolled method, and only the matching copy of your recovery phrase is opened.'
            : 'Keep a PIN, a Cipher Wall sequence, or both. Either enrolled method can unlock the wallet; switch which one is active in a single step, or replace it with a new secret.'}
        </p>

        {phase === 'unlock' ? (
          <CipherWall actionLabel="Unlock" onSubmit={(secret) => { void unlock(secret); }} busy={busy} error={error} />
        ) : (
          <>
            <fieldset className="protection-method-picker" disabled={busy}>
              <legend>Method to use</legend>
              {(['pin', 'cipher'] as WalletProtectionMethod[]).map((method) => {
                const enrolled = enrolledMethods.includes(method);
                const active = activeMethod === method;
                return (
                  <button
                    key={method}
                    type="button"
                    className={`protection-choice${targetMethod === method ? ' active' : ''}`}
                    aria-pressed={targetMethod === method}
                    onClick={() => chooseMethod(method)}
                  >
                    <span>{method === 'pin' ? 'PIN' : 'Cipher Wall'}</span>
                    <small>{active ? 'Active now' : enrolled ? 'Enrolled' : 'Not enrolled · add'}</small>
                  </button>
                );
              })}
            </fieldset>

            {canActivate && (
              <div className="protection-activate">
                <p className="protection-activate-note">
                  {targetLabel} is already enrolled — make it the active unlock method without changing it.
                </p>
                <div className="protection-activate-actions">
                  <button className="btn btn-primary" type="button" onClick={activateTarget} disabled={busy}>
                    {busy ? 'Switching…' : `Use my existing ${targetLabel}`}
                  </button>
                  <button
                    className="btn btn-ghost btn-sm"
                    type="button"
                    onClick={() => setReplaceOpen((open) => !open)}
                    disabled={busy}
                    aria-expanded={replaceOpen}
                  >
                    {replaceOpen ? 'Cancel replace' : `Or replace it with a new ${targetLabel}`}
                  </button>
                </div>
              </div>
            )}

            {showSecretForm && targetMethod === 'pin' && (
              <div className="protection-pin-form">
                <div className="form-group">
                  <label htmlFor="new-wallet-pin">New PIN</label>
                  <PINInput id="new-wallet-pin" value={pin} onChange={setPin} error={!!error} maxLength={8} />
                  <small>4-8 digits. Repeated digits and straight sequences are not accepted.</small>
                </div>
                <div className="form-group">
                  <label htmlFor="confirm-wallet-pin">Confirm new PIN</label>
                  <PINInput id="confirm-wallet-pin" value={confirmPin} onChange={setConfirmPin} error={!!error} maxLength={8} autoFocus={false} />
                </div>
                {error && <div className="error-message" role="alert">{error}</div>}
                <button className="btn btn-primary" type="button" onClick={savePin} disabled={busy || pin.length < 4 || confirmPin.length < 4}>
                  {busy ? 'Saving…' : saveLabel}
                </button>
              </div>
            )}

            {showSecretForm && targetMethod === 'cipher' && (
              <CipherSetup onSubmit={(cipher) => { void attemptSave('cipher', cipher); }} busy={busy} error={error} />
            )}

            {error && !showSecretForm && <div className="error-message" role="alert">{error}</div>}

            {pendingRef.current && (
              <button className="btn btn-secondary retry-protection" type="button" disabled={busy} onClick={retryPending}>
                Retry the same {pendingRef.current.method === 'pin' ? 'PIN' : 'cipher'} save
              </button>
            )}
          </>
        )}

        <div className="modal-buttons">
          <button className="btn btn-secondary" onClick={cancel} disabled={busy}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

/**
 * Activity Log Modal (Task 11.9) — real activity feed, not a fabricated
 * login-history table (no per-user IP audit log exists on the backend).
 */
interface ActivityLogModalProps {
  activity: Activity[];
  onClose: () => void;
}

function ActivityLogModal({ activity, onClose }: ActivityLogModalProps) {
  return (
    <div className="modal-overlay">
      <div className="modal modal-lg">
        <h3>Recent Activity</h3>

        {activity.length === 0 ? (
          <p className="placeholder-text">No recent activity yet.</p>
        ) : (
          <table className="activity-table">
            <thead>
              <tr>
                <th>Activity</th>
                <th>Time</th>
              </tr>
            </thead>
            <tbody>
              {activity.slice(0, 50).map(entry => (
                <tr key={entry.id}>
                  <td>{entry.text}</td>
                  <td>{new Date(entry.ts).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div className="modal-buttons">
          <button className="btn btn-secondary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Sign Out Everywhere Modal (Task 11.10)
 */
interface SignOutModalProps {
  onConfirm: () => void;
  onCancel: () => void;
}

function SignOutModal({ onConfirm, onCancel }: SignOutModalProps) {
  return (
    <div className="modal-overlay">
      <div className="modal modal-md">
        <h3>Sign Out Everywhere?</h3>

        <p className="warning-text">
          This will end all active sessions on all devices. You will be signed out immediately.
        </p>

        <div className="modal-buttons">
          <button className="btn btn-secondary" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn btn-danger" onClick={onConfirm}>
            Sign Out All Devices
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Encrypted Key Backup modal — covers all four x/vault actions (setup,
 * confirm, test recovery, disable) as one component since they share the
 * same password/code inputs and only differ in which step is showing.
 */
interface KeyVaultModalProps {
  mode: 'setup' | 'confirm' | 'test' | 'disable';
  password: string;
  code: string;
  qr: { secret: string; dataUrl: string } | null;
  busy: boolean;
  error: string | null;
  testResult: string | null;
  onPasswordChange: (v: string) => void;
  onCodeChange: (v: string) => void;
  onSetupSubmit: () => void;
  onConfirmSubmit: () => void;
  onTestSubmit: () => void;
  onDisableSubmit: () => void;
  onProceedToConfirm: () => void;
  onClose: () => void;
}

function KeyVaultModal({
  mode,
  password,
  code,
  qr,
  busy,
  error,
  testResult,
  onPasswordChange,
  onCodeChange,
  onSetupSubmit,
  onConfirmSubmit,
  onTestSubmit,
  onDisableSubmit,
  onProceedToConfirm,
  onClose,
}: KeyVaultModalProps) {
  const titles: Record<KeyVaultModalProps['mode'], string> = {
    setup: 'Set up encrypted key backup',
    confirm: 'Finish setting up key backup',
    test: 'Test key recovery',
    disable: 'Disable encrypted key backup',
  };

  return (
    <div className="modal-overlay">
      <div className="modal modal-md">
        <h3>{titles[mode]}</h3>

        {error && <div className="error-message">{error}</div>}

        {mode === 'setup' && !qr && (
          <>
            <p className="tiny mb">
              Choose a password for this backup. Anyone who has both it and your authenticator
              code can recover your key, so pick something strong and unique — it is never sent
              anywhere in plain text.
            </p>
            <div className="form-group">
              <label>Backup password</label>
              <input
                type="password"
                placeholder="At least 8 characters"
                value={password}
                onChange={e => onPasswordChange(e.target.value)}
                disabled={busy}
                autoFocus
              />
            </div>
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
              <button className="btn btn-primary" onClick={onSetupSubmit} disabled={busy || password.length < 8}>
                {busy ? 'Setting up...' : 'Continue'}
              </button>
            </div>
          </>
        )}

        {mode === 'setup' && qr && (
          <>
            <p className="tiny mb">Scan this into an authenticator app (Google Authenticator, Authy, 1Password, etc.):</p>
            <div style={{ textAlign: 'center', marginBottom: 12 }}>
              <img src={qr.dataUrl} alt="Authenticator QR code" width={220} height={220} />
            </div>
            <div className="card" style={{ padding: 12, marginBottom: 12, fontFamily: 'monospace', fontSize: 13, wordBreak: 'break-all' }}>
              {qr.secret}
            </div>
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={onClose}>Close</button>
              <button className="btn btn-primary" onClick={onProceedToConfirm}>I've saved it — continue</button>
            </div>
          </>
        )}

        {mode === 'confirm' && (
          <>
            <p className="tiny mb">Enter your backup password and the current code from your authenticator app.</p>
            <div className="form-group">
              <label>Backup password</label>
              <input type="password" value={password} onChange={e => onPasswordChange(e.target.value)} disabled={busy} autoFocus />
            </div>
            <div className="form-group">
              <label>Authenticator code</label>
              <input inputMode="numeric" placeholder="123456" value={code} onChange={e => onCodeChange(e.target.value)} disabled={busy} />
            </div>
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
              <button className="btn btn-primary" onClick={onConfirmSubmit} disabled={busy || !password || !code}>
                {busy ? 'Confirming...' : 'Confirm'}
              </button>
            </div>
          </>
        )}

        {mode === 'test' && (
          <>
            <p className="tiny mb">
              Checks that this password and code actually recover your backed-up key — the same
              thing a recovery on a new device would do. Nothing is changed on-chain.
            </p>
            <div className="form-group">
              <label>Backup password</label>
              <input type="password" value={password} onChange={e => onPasswordChange(e.target.value)} disabled={busy} autoFocus />
            </div>
            <div className="form-group">
              <label>Authenticator code</label>
              <input inputMode="numeric" placeholder="123456" value={code} onChange={e => onCodeChange(e.target.value)} disabled={busy} />
            </div>
            {testResult && <div className="tiny mb">{testResult}</div>}
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Close</button>
              <button className="btn btn-primary" onClick={onTestSubmit} disabled={busy || !password || !code}>
                {busy ? 'Testing...' : 'Test'}
              </button>
            </div>
          </>
        )}

        {mode === 'disable' && (
          <>
            <p className="warning-text">
              This deletes your on-chain encrypted backup. You will no longer be able to recover
              this key from another device.
            </p>
            <div className="modal-buttons">
              <button className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
              <button className="btn btn-danger" onClick={onDisableSubmit} disabled={busy}>
                {busy ? 'Disabling...' : 'Disable backup'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default SecuritySettings;
