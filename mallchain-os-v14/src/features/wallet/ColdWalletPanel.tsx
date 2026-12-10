/**
 * Wallet Settings panel for a device-backed cold wallet.
 *
 * Three jobs, all driven by the person's own drive selection:
 *   - Back this wallet up to a removable drive: verify the cipher opens the
 *     local copy, write the signed manifest + encrypted phrase, then strip the
 *     signing copy from this browser.
 *   - Connect the drive: re-read the file, verify the wallet signature, decrypt
 *     with the cipher, and hold the phrase in memory for this session only.
 *   - Detach / forget: drop the in-memory key now, or stop treating the wallet
 *     as drive-backed.
 *
 * The panel never sees or stores the phrase outside these handlers.
 */
import { useState } from 'react';
import { AlertTriangle, Check, Shield, Usb } from 'lucide-react';
import { store } from '../../store/store';
import { Modal, toast, useStoreVersion } from '../../components/ui';
import { CipherWall } from '../../components/CipherWall';
import { decryptMnemonic } from '../../services/security';
import { clearColdSession, setColdSession } from '../../services/coldSession';
import { formatAddressForDisplay } from '../../services/wallet';
import {
  ColdPickerCancelled,
  createColdWalletOnDrive,
  decryptColdWalletEnvelope,
  isColdWalletDriveSupported,
  pickColdWalletDirectory,
  readColdWalletFromDrive,
  type ColdDirectoryHandle,
  type ColdWalletEnvelope,
  type ColdWalletManifest,
} from './coldWalletDrive';

type PendingModal =
  | { kind: 'backup'; dir: ColdDirectoryHandle }
  | { kind: 'attach'; dir: ColdDirectoryHandle; manifest: ColdWalletManifest; envelope: ColdWalletEnvelope };

/** Open the local credited copy with the cipher; AES-GCM success is the proof. */
async function unlockLocalPhrase(cipher: string): Promise<string | null> {
  const wallet = store.state.wallet;
  const candidates: Array<{ encryptedMnemonic: string }> = [];
  if (wallet.pinEncryptedMnemonic) candidates.push({ encryptedMnemonic: wallet.pinEncryptedMnemonic });
  for (const credential of Object.values(wallet.credentials || {})) {
    if (credential?.encryptedMnemonic) candidates.push({ encryptedMnemonic: credential.encryptedMnemonic });
  }
  for (const candidate of candidates) {
    const result = await decryptMnemonic(candidate.encryptedMnemonic, cipher);
    if (result.success && result.decrypted) return result.decrypted;
  }
  return null;
}

export function ColdWalletPanel() {
  useStoreVersion();
  const binding = store.getColdWalletBinding();
  const attached = store.isColdWalletAttached();
  const supported = isColdWalletDriveSupported();
  const address = store.state.wallet.address;
  const paperRecordedAt = store.state.wallet.coldStorageConfirmedAt && !binding
    ? store.state.wallet.coldStorageConfirmedAt
    : 0;

  const [modal, setModal] = useState<PendingModal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmForget, setConfirmForget] = useState(false);

  const closeModal = () => {
    if (busy) return;
    setModal(null);
    setError(null);
  };

  const startBackup = async () => {
    setError(null);
    try {
      const dir = await pickColdWalletDirectory('readwrite');
      setModal({ kind: 'backup', dir });
    } catch (err) {
      if (!(err instanceof ColdPickerCancelled)) {
        toast(err instanceof Error ? err.message : 'The drive could not be opened', false);
      }
    }
  };

  const startAttach = async () => {
    if (!binding) return;
    setError(null);
    setBusy(true);
    try {
      const dir = await pickColdWalletDirectory('read');
      const read = await readColdWalletFromDrive(dir, binding.fileName, binding.address);
      setBusy(false);
      if (!read.ok) {
        setError(read.error);
        return;
      }
      setModal({ kind: 'attach', dir, manifest: read.manifest, envelope: read.envelope });
    } catch (err) {
      setBusy(false);
      if (!(err instanceof ColdPickerCancelled)) {
        setError(err instanceof Error ? err.message : 'The drive could not be read');
      }
    }
  };

  const handleCipher = async (cipher: string) => {
    if (!modal) return;
    setBusy(true);
    setError(null);
    try {
      if (modal.kind === 'backup') {
        const phrase = await unlockLocalPhrase(cipher);
        if (!phrase) {
          setError('That cipher does not open this wallet. Nothing was written to the drive.');
          setBusy(false);
          return;
        }
        const created = await createColdWalletOnDrive(modal.dir, {
          mnemonic: phrase,
          cipher,
          address,
          deviceLabel: modal.dir.name,
        });
        if (!created.ok) {
          setError(created.error);
          setBusy(false);
          return;
        }
        const manifest = created.file.manifest;
        const stripped = await store.removeLocalKeyMaterialForColdStorage();
        const bound = await store.bindColdWallet({
          fileName: created.fileName,
          deviceLabel: manifest.deviceLabel,
          address: manifest.address,
          publicKey: manifest.publicKey,
          derivationPath: manifest.derivationPath,
          signedAt: manifest.createdAt,
        });
        if (bound) setColdSession(manifest.address, phrase);
        setBusy(false);
        setModal(null);
        store.commit();
        toast(
          bound && stripped
            ? 'Wallet saved to the drive and removed from this browser'
            : 'Drive written, but this browser could not finish removing its local copy — re-check before relying on cold storage',
          bound && stripped,
        );
        return;
      }

      const decrypted = await decryptColdWalletEnvelope(modal.manifest, modal.envelope, cipher);
      setBusy(false);
      if (!decrypted.ok) {
        setError(decrypted.error);
        return;
      }
      setColdSession(modal.manifest.address, decrypted.mnemonic);
      setModal(null);
      store.commit();
      toast('Cold-storage drive verified — wallet unlocked for this session');
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'The drive operation failed');
    }
  };

  const handleDetach = () => {
    clearColdSession();
    store.commit();
    toast('Drive detached — this wallet is locked until you connect it again');
  };

  const handleForget = async () => {
    setBusy(true);
    const ok = await store.unbindColdWallet();
    setBusy(false);
    setConfirmForget(false);
    toast(ok ? 'This wallet is no longer linked to a drive' : 'Could not update the cold-storage binding', ok);
  };

  const handlePaperConfirm = async () => {
    setBusy(true);
    const saved = await store.markColdStorageConfirmed();
    setBusy(false);
    toast(saved ? 'Offline paper copy recorded' : 'Could not save the offline-copy note', saved);
  };

  const handlePaperRemove = async () => {
    setBusy(true);
    const saved = await store.clearColdStorageConfirmed();
    setBusy(false);
    toast(saved ? 'Offline-copy note removed' : 'Could not update the offline-copy note', saved);
  };

  const title = modal
    ? modal.kind === 'backup'
      ? 'Encrypt this wallet onto the drive'
      : 'Unlock the drive copy'
    : '';

  return (
    <>
      <div className="cold-wallet-panel">
        <div className="cold-wallet-head">
          <Usb size={18} style={{ color: 'var(--purple)' }} />
          <h4>Cold-storage device</h4>
        </div>

        {binding ? (
          <>
            <div className={`cold-device-state ${attached ? 'is-attached' : 'is-detached'}`}>
              {attached ? <Check size={16} /> : <Shield size={16} />}
              <span>
                {attached ? 'Connected this session' : 'Detached — wallet is locked'}
              </span>
            </div>
            <p className="cold-wallet-copy">
              Keys live on <strong>{binding.deviceLabel}</strong> in
              <code> {binding.fileName}</code>. The drive holds a signature made by
              this wallet and the phrase encrypted under your cipher. No signing key is kept in
              this browser: {attached
                ? 'it stays in memory only until you detach, reload, or close the tab.'
                : 'connect the drive to unlock it again.'}
            </p>
            <p className="cold-wallet-address">Address {formatAddressForDisplay(binding.address)}</p>
            <div className="cold-wallet-actions">
              {attached ? (
                <button className="btn btn-secondary btn-sm" onClick={handleDetach} disabled={busy}>Detach drive</button>
              ) : (
                <button className="btn btn-primary btn-sm" onClick={startAttach} disabled={busy || !supported}>
                  {busy ? 'Checking drive…' : 'Connect drive'}
                </button>
              )}
              <button className="btn btn-ghost btn-sm" onClick={() => setConfirmForget(true)} disabled={busy}>
                Forget device
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="cold-wallet-copy">
              Move this wallet's signing key onto a removable drive. We write a signed copy of the
              wallet to the drive, then remove the signing copy from this browser — unplugged, the
              wallet cannot sign. Your 24-word phrase stays your recovery if the drive is lost.
            </p>
            <div className="cold-wallet-actions">
              <button className="btn btn-secondary btn-sm" onClick={startBackup} disabled={busy || !supported || !store.hasLocalWalletKeys()}>
                Save to a drive
              </button>
              {paperRecordedAt ? (
                <button className="btn btn-ghost btn-sm" onClick={handlePaperRemove} disabled={busy}>
                  Remove offline-copy note
                </button>
              ) : (
                <button className="btn btn-ghost btn-sm" onClick={handlePaperConfirm} disabled={busy}>
                  I keep a paper copy
                </button>
              )}
            </div>
            {!supported && (
              <p className="cold-wallet-note">
                This browser cannot open a removable drive. Cold storage needs Chrome or Edge on a desktop.
              </p>
            )}
            {paperRecordedAt > 0 && (
              <p className="cold-wallet-note">
                An offline paper copy was recorded {new Date(paperRecordedAt).toLocaleDateString()}.
              </p>
            )}
          </>
        )}
      </div>

      {modal && (
        <Modal title={title} onClose={closeModal} wide>
          <div style={{ padding: '4px 4px 8px' }}>
            <p style={{ fontSize: 13, color: 'var(--txt-3)', margin: '0 0 12px', lineHeight: 1.55 }}>
              {modal.kind === 'backup'
                ? 'Enter this wallet\'s cipher. It encrypts the phrase inside the drive file; without it the file cannot be opened.'
                : 'Enter this wallet\'s cipher to decrypt the phrase sealed in the signed drive file.'}
            </p>
            <CipherWall
              actionLabel={modal.kind === 'backup' ? 'Encrypt to drive' : 'Unlock drive copy'}
              onSubmit={handleCipher}
              busy={busy}
              error={error}
            />
          </div>
        </Modal>
      )}

      {confirmForget && binding && (
        <Modal title="Forget this drive?" onClose={() => setConfirmForget(false)}>
          <div style={{ padding: '4px 4px 16px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, color: 'var(--txt-2)', fontSize: 13 }}>
              <AlertTriangle size={16} style={{ color: 'var(--gold)', flexShrink: 0, marginTop: 2 }} />
              <p style={{ margin: 0 }}>
                This browser will stop treating the wallet as drive-backed. Nothing is deleted from
                the drive — the signed file stays there — but you will need the drive (or your
                24-word phrase) to unlock again.
              </p>
            </div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button className="btn btn-ghost" style={{ flex: 1 }} onClick={() => setConfirmForget(false)} disabled={busy}>Cancel</button>
              <button className="btn btn-danger" style={{ flex: 1 }} onClick={handleForget} disabled={busy}>
                {busy ? 'Updating…' : 'Forget device'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}

export default ColdWalletPanel;
