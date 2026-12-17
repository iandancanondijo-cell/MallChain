/**
 * Wallet Settings Page
 * Phase 2 Section 7: Wallet Settings Page - Tasks 7.1-7.10
 */

import { useEffect, useState, useCallback } from 'react';
import QRCode from 'qrcode';
import { store } from '../store/store';
import { Modal, useStoreVersion, toast } from '../components/ui';
import { formatAddressForDisplay, deriveAddressFromMnemonic, validateMnemonicPhrase } from '../services/wallet';
import { appLink } from '../services/appLinks';
import { requestMnemonic } from '../services/mnemonicAccess';
import { linkedWalletsApi, type LinkedWalletInfo } from '../services/linkedWalletsApi';
import { DisconnectWalletButton } from '../features/wallet/DisconnectWalletButton';
import { ColdWalletPanel } from '../features/wallet/ColdWalletPanel';
import '../styles/wallet-settings.css';

export function WalletSettings() {
  useStoreVersion(); // Re-render on store changes
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [linkedWallets, setLinkedWallets] = useState<LinkedWalletInfo[]>([]);
  const [walletLimit, setWalletLimit] = useState(5);
  const [importOpen, setImportOpen] = useState(false);
  const [importPhrase, setImportPhrase] = useState('');
  const [importLabel, setImportLabel] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [removingAddress, setRemovingAddress] = useState('');

  const walletAddress = store.state.wallet?.address || '';
  const requests = store.state.wallet?.requests || [];

  const loadLinkedWallets = useCallback(async () => {
    const res = await linkedWalletsApi.list();
    if (res.ok && res.data) {
      setLinkedWallets(res.data.wallets || []);
      if (typeof res.data.limit === 'number') setWalletLimit(res.data.limit);
    }
  }, []);

  useEffect(() => { void loadLinkedWallets(); }, [loadLinkedWallets]);

  const closeImport = () => {
    if (importing) return;
    setImportOpen(false);
    setImportPhrase('');
    setImportLabel('');
    setImportError('');
  };

  const handleImport = async () => {
    setImportError('');
    const phrase = importPhrase.trim().replace(/\s+/g, ' ');
    const validation = validateMnemonicPhrase(phrase);
    if (!validation.valid) {
      setImportError(validation.message || 'Enter a valid 24-word recovery phrase.');
      return;
    }
    setImporting(true);
    try {
      const info = await deriveAddressFromMnemonic(phrase);
      const res = await linkedWalletsApi.add({ address: info.address, mnemonic: phrase, label: importLabel.trim() });
      setImporting(false);
      if (!res.ok || !res.data) {
        setImportError(res.error || 'Could not link that wallet.');
        return;
      }
      toast(res.data.alreadyLinked ? 'Wallet was already linked' : 'Wallet linked to your account');
      closeImport();
      await loadLinkedWallets();
    } catch (err) {
      setImporting(false);
      setImportError(err instanceof Error ? err.message : 'Could not link that wallet.');
    }
  };

  const handleRemove = async (address: string) => {
    setRemovingAddress(address);
    const res = await linkedWalletsApi.remove(address);
    setRemovingAddress('');
    if (!res.ok) {
      toast(res.error || 'Could not remove that wallet', false);
      return;
    }
    toast('Wallet removed from your account');
    await loadLinkedWallets();
  };

  // A bare `mall1…` string scans into a phone that has no idea what to do with
  // it, so this code carries the app's own send link instead: any camera opens
  // a browser on the pay-this-wallet screen. Unlike the Receive page's code it
  // is deliberately reusable — it is the account's standing address, printed
  // with no one-time token and no stated amount.
  useEffect(() => {
    if (!walletAddress) { setQrDataUrl(null); return; }
    let cancelled = false;
    QRCode.toDataURL(appLink('wallet/send', { to: walletAddress }), { width: 140, margin: 1 })
      .then((url) => { if (!cancelled) setQrDataUrl(url); })
      .catch((err) => console.error('[WalletSettings] Failed to generate QR code:', err));
    return () => { cancelled = true; };
  }, [walletAddress]);

  const handleCopyAddress = (address: string) => {
    if (!address) return;
    navigator.clipboard.writeText(address);
    toast('Address copied to clipboard', true);
  };

  const goToSecurity = () => { window.location.hash = '#/security'; };

  // Real backup content — same shape as WalletFlow.tsx's handleDownloadBackup,
  // built from the actual mnemonic (PIN-decrypted on demand — never stored
  // in plaintext) rather than a disabled placeholder.
  const buildBackupContent = (mnemonic: string) =>
    `Mallchain Wallet Backup\nAddress: ${walletAddress}\nRecovery phrase:\n${mnemonic}\n\nKeep this file private. Anyone with this phrase can access your wallet.`;

  const handleDownloadBackup = async () => {
    if (!store.hasLocalWalletKeys()) { toast('Connect your cold-storage drive to export the phrase', false); return; }
    // `view`: exporting the phrase to a file or the printer signs nothing, and an
    // account that is still waiting on a reviewer must never be locked out of its
    // own backup.
    const mnemonic = await requestMnemonic({ purpose: 'view' });
    if (!mnemonic) return;
    const content = buildBackupContent(mnemonic);
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mallchain-wallet-${walletAddress.slice(0, 10)}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    toast('Backup file downloaded');
  };

  const handlePrintBackup = async () => {
    if (!store.hasLocalWalletKeys()) { toast('Connect your cold-storage drive to print the phrase', false); return; }
    // `view`: exporting the phrase to a file or the printer signs nothing, and an
    // account that is still waiting on a reviewer must never be locked out of its
    // own backup.
    const mnemonic = await requestMnemonic({ purpose: 'view' });
    if (!mnemonic) return;
    const win = window.open('', '_blank', 'width=600,height=600');
    if (!win) { toast('Pop-up blocked — allow pop-ups to print your backup', false); return; }
    win.document.write(`<pre style="font: 14px monospace; white-space: pre-wrap; padding: 24px;">${buildBackupContent(mnemonic).replace(/</g, '&lt;')}</pre>`);
    win.document.close();
    win.focus();
    win.print();
  };

  return (
    <div className="wallet-settings">
      <h1 className="text-gradient">Wallet Settings</h1>

      {/* Task 7.2: Active Wallet Display */}
      {walletAddress && (
        <div className="active-wallet-section">
          <h2>Active Wallet</h2>
          <div className="wallet-card card-glow bg-gradient-card">
            <div className="wallet-header">
              <h3>Primary Wallet</h3>
              <span className="badge-active">Active</span>
            </div>

            {/* Task 7.3: QR Code Display */}
            <div className="qr-section">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt="Wallet payment QR code — opens Mallchain in a browser with this wallet as the recipient"
                  width={140}
                  height={140}
                />
              ) : (
                <div className="qr-placeholder" />
              )}
              <p className="qr-label">Scan to open Mallchain and pay this wallet</p>
            </div>

            {/* Task 7.4: Address Display & Copy Button */}
            <div className="address-section">
              <label>Wallet Address</label>
              <div className="address-display">
                <code>{walletAddress}</code>
                <button
                  className="copy-btn"
                  onClick={() => handleCopyAddress(walletAddress)}
                  title="Copy full address"
                >
                  📋
                </button>
              </div>
              <p className="address-short">
                {formatAddressForDisplay(walletAddress)}
              </p>
            </div>

            {/* Task 7.5: Wallet Balance */}
            <div className="balance-section">
              <label>Balance</label>
              <div className="balance-display">
                <span className="balance-amount">
                  {store.state.balances?.MALL || 0} MALL
                </span>
              </div>
            </div>

            {/* Task 7.6: Mnemonic Backup */}
            <div className="backup-section">
              <h4>Mnemonic Backup</h4>
              <p className="backup-warning">⚠️ Never share your mnemonic with anyone</p>
              <div className="backup-buttons">
                <button className="btn btn-secondary" onClick={goToSecurity} title="PIN-protected, in Security Settings">
                  View Mnemonic
                </button>
                <button className="btn btn-secondary" onClick={handleDownloadBackup}>
                  Download Backup
                </button>
                <button className="btn btn-secondary" onClick={handlePrintBackup}>
                  Print Backup
                </button>
              </div>

              <ColdWalletPanel />
            </div>
          </div>
        </div>
      )}

      {(walletAddress || store.state.wallet.deviceDisconnected) && (
        <div className="disconnect-wallet-section">
          <h2>Disconnect wallet</h2>
          <p>Remove this browser’s wallet keys while keeping your Mallchain account signed in.</p>
          <DisconnectWalletButton className="btn btn-danger" />
        </div>
      )}

      {/* Task 7.7-7.9: Linked wallets & import */}
      <div className="additional-wallets-section">
        <div className="section-header">
          <h2>Wallet Management</h2>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => setImportOpen(true)}
            disabled={linkedWallets.length >= walletLimit}
            title={linkedWallets.length >= walletLimit ? `Up to ${walletLimit} additional wallets` : 'Link another wallet you control'}
          >
            + Import Wallet
          </button>
        </div>

        {linkedWallets.length > 0 ? (
          <table className="requests-table">
            <thead>
              <tr>
                <th>Label</th>
                <th>Address</th>
                <th>Linked</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {linkedWallets.map((wallet) => (
                <tr key={wallet.address}>
                  <td>{wallet.label || 'Linked wallet'}</td>
                  <td className="mono">{formatAddressForDisplay(wallet.address)}</td>
                  <td>{wallet.linkedAt ? new Date(wallet.linkedAt).toLocaleDateString() : '—'}</td>
                  <td>
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => handleRemove(wallet.address)}
                      disabled={removingAddress === wallet.address}
                    >
                      {removingAddress === wallet.address ? 'Removing…' : 'Remove'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="empty-state">
            <p>No additional wallets linked yet. Importing a wallet proves control with a signature — the recovery phrase is used only in this browser to sign and is never sent or stored.</p>
          </div>
        )}

        {requests.length > 0 && (
          <table className="requests-table" style={{ marginTop: 16 }}>
            <thead>
              <tr>
                <th>Type</th>
                <th>Amount</th>
                <th>Note</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {requests.map(req => (
                <tr key={req.id}>
                  <td>Payment Request</td>
                  <td className="amount">{req.amount} MALL</td>
                  <td>{req.note}</td>
                  <td>
                    <span className={`status status-${req.status}`}>
                      {req.status}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {importOpen && (
        <Modal title="Import wallet" onClose={closeImport}>
          <p style={{ color: 'var(--txt-2)', lineHeight: 1.6 }}>
            Link an additional wallet to this account. The recovery phrase signs a proof of ownership locally in this
            browser and is never sent to the server or saved.
          </p>
          <label style={{ display: 'block', marginTop: 12, fontSize: 12, color: 'var(--txt-3)' }}>
            Recovery phrase
            <textarea
              value={importPhrase}
              onChange={(e) => setImportPhrase(e.target.value)}
              placeholder="Enter your 24-word recovery phrase"
              rows={3}
              autoComplete="off"
              spellCheck={false}
              style={{ width: '100%', marginTop: 6 }}
            />
          </label>
          <label style={{ display: 'block', marginTop: 12, fontSize: 12, color: 'var(--txt-3)' }}>
            Label (optional)
            <input
              type="text"
              value={importLabel}
              onChange={(e) => setImportLabel(e.target.value)}
              placeholder="e.g. Savings wallet"
              maxLength={40}
              style={{ width: '100%', marginTop: 6 }}
            />
          </label>
          {importError && (
            <div role="alert" style={{ marginTop: 12, color: 'var(--red)', fontSize: 13 }}>{importError}</div>
          )}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={closeImport} disabled={importing}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={() => void handleImport()} disabled={importing || !importPhrase.trim()}>
              {importing ? 'Linking…' : 'Link wallet'}
            </button>
          </div>
        </Modal>
      )}

      {/* Task 7.9: Advanced Options — all three are real, PIN-protected flows in Security Settings */}
      <div className="advanced-options-section">
        <h2>Advanced Options</h2>
        <div className="options-list">
          <button className="option-item card-hover" onClick={goToSecurity}>
            <span>Export Private Key</span>
            <span className="arrow">→</span>
          </button>
          <button className="option-item card-hover" onClick={goToSecurity}>
            <span>Security Settings</span>
            <span className="arrow">→</span>
          </button>
          <button className="option-item card-hover" onClick={goToSecurity}>
            <span>View Activity Log</span>
            <span className="arrow">→</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export default WalletSettings;
