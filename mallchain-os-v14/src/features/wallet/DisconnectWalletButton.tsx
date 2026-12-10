import { useCallback, useState } from 'react';
import { Unplug } from 'lucide-react';
import { store } from '../../store/store';
import { Modal, toast, useStoreVersion } from '../../components/ui';

/**
 * Confirmed device-local wallet removal. This is deliberately not logout: the
 * account session and server-side account↔wallet link remain intact, while the
 * browser drops every local copy of the key material.
 */
export function DisconnectWalletButton({ className = 'btn btn-danger btn-sm' }: { className?: string }) {
  useStoreVersion();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const walletAddress = store.state.wallet.address;

  const close = useCallback(() => {
    setOpen(false);
    setError('');
  }, []);

  // Keep the component mounted after a failed cleanup attempt even though the
  // in-memory wallet has already been locked, so the modal can explain the
  // failure and offer another attempt instead of silently disappearing.
  if (!walletAddress && !open && !error) return null;

  const disconnect = async () => {
    setBusy(true);
    setError('');
    const removed = await store.disconnectWalletAsync();
    if (!removed) {
      setBusy(false);
      setError(`The wallet was locked in this tab, but this device could not confirm that every local copy was removed (${store.storageError || 'storage unavailable'}). Do not reconnect until you free up device storage or clear this app’s storage, then try again.`);
      return;
    }
    close();
    toast('Wallet disconnected from this device. Your account remains signed in.');
    window.location.hash = '#/wallet/connect';
  };

  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)} disabled={!walletAddress}>
        <Unplug size={14} /> Disconnect wallet
      </button>
      {open && (
        <Modal title="Disconnect wallet from this device?" onClose={close}>
          <p style={{ lineHeight: 1.6, color: 'var(--txt-2)' }}>
            This removes the wallet keys saved in this browser, including the encrypted recovery phrase,
            saved vault copy and unfinished setup draft. Your account stays signed in.
          </p>
          <ul style={{ lineHeight: 1.7, color: 'var(--txt-2)', paddingLeft: 20 }}>
            <li>Your funds remain on-chain under the wallet address.</li>
            <li>You will need the recovery phrase to reconnect this wallet.</li>
            <li>The server-side link between your account and wallet address is not removed.</li>
            <li>Other tabs on this device will also drop their local wallet keys.</li>
          </ul>
          {error && (
            <div role="alert" style={{ marginTop: 14, padding: '10px 12px', borderRadius: 8, background: 'rgba(239, 68, 68, 0.1)', color: 'var(--red)', lineHeight: 1.5 }}>
              {error}
            </div>
          )}
          <div className="modal-actions">
            <button type="button" className="btn btn-ghost" onClick={close}>Keep wallet</button>
            <button type="button" className="btn btn-danger" onClick={() => void disconnect()} disabled={busy}>
              {busy ? 'Disconnecting…' : 'Yes, disconnect wallet'}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

export default DisconnectWalletButton;
