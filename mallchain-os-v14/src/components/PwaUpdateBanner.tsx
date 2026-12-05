import { useState } from 'react';
import { usePwaState } from '../hooks/usePwa';
import { applyUpdate } from '../services/pwa';

/**
 * Shown when a new build is installed and waiting. The app stays usable until
 * the person reloads, so nothing here interrupts a send, a KYC upload or a
 * form — the upgrade waits for a deliberate click.
 */
export function PwaUpdateBanner() {
  const { updateReady } = usePwaState();
  const [dismissed, setDismissed] = useState(false);

  if (!updateReady || dismissed) return null;

  return (
    <div className="global-banner pwa-update" role="status" aria-live="polite">
      <div>
        <span aria-hidden="true">⟳</span>
        A new version of Mallchain is ready. Your session and wallet stay as they are.
      </div>
      <button type="button" className="btn btn-primary btn-sm" onClick={applyUpdate}>
        Reload
      </button>
      <button type="button" className="close" aria-label="Update later" onClick={() => setDismissed(true)}>
        Later
      </button>
    </div>
  );
}
