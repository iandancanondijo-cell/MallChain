import { useState, type ReactNode } from 'react';
import { InfoRow } from './Shell';
import { AppUpdateRow } from './AppUpdateRow';
import { usePwaState } from '../../../hooks/usePwa';
import { applyUpdate, checkShellUpdate, promptInstall } from '../../../services/pwa';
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
  const [shellCheck, setShellCheck] = useState<boolean | null>(null);
  const nativeLabel = NATIVE_LABEL[platform.kind];
  // The banner can be dismissed and a manual check can find a build the banner never
  // announced, so the row watches both readings, not only the pushed one.
  const updateWaiting = pwa.updateReady || shellCheck === true;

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
      {/*
        A newer build is normally announced by the banner, which a person can put
        off. Without this row a dismissed banner leaves no way to take the update
        until the app is closed and reopened, and no way at all to ask whether one
        exists. Native shells have no worker of their own, so there is nothing here
        to reload — AppUpdateRow is the row that means something to them.
      */}
      {!platform.native && (
        <InfoRow
          label="Web build"
          note={
            updateWaiting
              ? 'a newer version is already downloaded and waiting. Reloading applies it; your sign-in, wallet and settings are stored apart from the app files and stay as they are.'
              : shellCheck === false
                ? 'checked just now: this is the version this site is serving.'
                : 'the app looks for a newer version about every half hour; a build published while the window is closed is applied at the next launch without asking.'
          }
          value={
            updateWaiting
              ? (
                <button type="button" className="btn btn-primary btn-sm" onClick={applyUpdate}>
                  Reload to update
                </button>
              )
              : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setShellCheck(await checkShellUpdate());
                    setBusy(false);
                  }}
                >
                  {busy ? 'Checking…' : 'Check for update'}
                </button>
              )
          }
          tone={updateWaiting ? 'warn' : 'muted'}
        />
      )}
      <AppUpdateRow />
    </>
  );
}
