import { useState, type ReactNode } from 'react';
import { InfoRow } from './Shell';
import { usePwaState } from '../../../hooks/usePwa';
import { promptInstall } from '../../../services/pwa';
import { platform, type PlatformKind } from '../../../services/platform';

const NATIVE_LABEL: Partial<Record<PlatformKind, string>> = {
  'capacitor-ios': 'iOS app',
  'capacitor-android': 'Android app',
  'tauri-macos': 'macOS app',
  'tauri-windows': 'Windows app',
  'tauri-linux': 'Linux app',
  'tauri-unknown': 'Desktop app',
};

/**
 * Install and offline rows for the "This device" card.
 *
 * The browser case is stated in the browser's own terms: only Chromium-based
 * browsers expose an install prompt, Safari on iPhone/iPad installs through
 * Share, and Firefox offers neither — so an unavailable button is explained
 * rather than shown greyed out with no reason.
 */
export function AppInstallRows() {
  const pwa = usePwaState();
  const [busy, setBusy] = useState(false);
  const nativeLabel = NATIVE_LABEL[platform.kind];

  let installValue: ReactNode;
  let installNote: string;
  let installTone: 'default' | 'ok' | 'warn' | 'bad' | 'muted' = 'default';

  if (platform.native) {
    installValue = nativeLabel ?? 'Native app';
    installNote = 'installed from the Mallchain build for this system; it opens the same secure origin as the website';
    installTone = 'ok';
  } else if (platform.standalone) {
    installValue = 'Installed';
    installNote = 'this window is the installed app, not a browser tab';
    installTone = 'ok';
  } else if (pwa.canInstall) {
    installValue = (
      <button
        className="btn btn-primary btn-sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await promptInstall();
          setBusy(false);
        }}
      >
        {busy ? 'Opening…' : 'Install Mallchain'}
      </button>
    );
    installNote = 'adds Mallchain to your home screen or dock as its own window. Your sign-in, wallet and settings carry over — nothing is re-downloaded from a store.';
  } else if (platform.os === 'ios') {
    installValue = 'Share → Add to Home Screen';
    installNote = 'iPhone and iPad install from Safari’s Share menu; no page can open that sheet for you.';
    installTone = 'muted';
  } else if (!pwa.supported) {
    installValue = 'Not supported in this browser';
    installNote = 'Chrome, Edge, Brave or Samsung Internet can install Mallchain. On iPhone/iPad, use Safari’s Share → Add to Home Screen.';
    installTone = 'muted';
  } else {
    installValue = 'Use the browser’s install option';
    installNote = 'this browser does not offer an in-page install button. In Chrome or Edge, choose Install Mallchain from the address bar.';
    installTone = 'muted';
  }

  return (
    <>
      <InfoRow label="Install" note={installNote} value={installValue} tone={installTone} />
      <InfoRow
        label="Offline shell"
        note={
          pwa.offlineReady
            ? 'pages you have already opened stay readable without a connection. Balances, sends and uploads always need the network — nothing is queued or replayed.'
            : pwa.supported
              ? 'cached after the first visit, so a dropped connection does not blank the app'
              : 'this browser does not support offline caching'
        }
        value={pwa.offlineReady ? 'Ready' : pwa.supported ? 'Preparing' : 'Not available'}
        tone={pwa.offlineReady ? 'ok' : 'muted'}
      />
    </>
  );
}
