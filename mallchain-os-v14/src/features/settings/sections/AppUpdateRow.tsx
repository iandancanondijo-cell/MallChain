import { useEffect, useState } from 'react';
import { InfoRow } from './Shell';
import {
  appUpdateCheckApplies,
  checkAppUpdate,
  formatPackageSize,
  getAppUpdateReport,
  openInstallPermission,
  resetAppUpdate,
  updateInstalledApp,
  type AndroidRelease,
  type AppUpdateReport,
} from '../../../services/appUpdate';
import { APP_VERSION } from '../../../services/appVersion';

type UpdatePhase =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'downloading'; percent: number }
  | { kind: 'installing'; versionName: string }
  | { kind: 'permission'; versionName: string }
  | { kind: 'unavailable' }
  | { kind: 'error'; message: string };

/**
 * The Android package row for the "This device" card.
 *
 * An installed shell that carries the native AppUpdater plugin updates in place:
 * the package is downloaded inside the app and Android's installer replaces the
 * app under the same identity, keeping its data and sign-in. A shell built
 * before that plugin existed cannot, so it falls back to the ordinary download
 * link. Either way the row never claims the update finished — Android shows its
 * own confirmation and restarts the app after installing.
 */
export function AppUpdateRow() {
  // One verdict per render, read before the hooks: gating the effect and the
  // output on separate calls would let the two disagree.
  const applies = appUpdateCheckApplies();
  const [report, setReport] = useState<AppUpdateReport | null>(getAppUpdateReport());
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<UpdatePhase>({ kind: 'idle' });

  useEffect(() => {
    if (!applies) return undefined;
    let cancelled = false;
    void checkAppUpdate().then((next) => { if (!cancelled) setReport(next); });
    return () => { cancelled = true; };
  }, [applies]);

  const recheck = async () => {
    setBusy(true);
    setPhase({ kind: 'idle' });
    resetAppUpdate();
    setReport(await checkAppUpdate(true));
    setBusy(false);
  };

  const startUpdate = async (release: AndroidRelease) => {
    setPhase({ kind: 'starting' });
    const outcome = await updateInstalledApp(release, (progress) => {
      setPhase((current) => (
        current.kind === 'starting' || current.kind === 'downloading'
          ? { kind: 'downloading', percent: progress.percent }
          : current
      ));
    });
    switch (outcome.status) {
      case 'installing':
        setPhase({ kind: 'installing', versionName: outcome.versionName });
        break;
      case 'permission_required':
        setPhase({ kind: 'permission', versionName: release.versionName });
        break;
      case 'unavailable':
        setPhase({ kind: 'unavailable' });
        break;
      case 'busy':
        setPhase({ kind: 'error', message: 'An update is already downloading. Wait for it to finish, then try again.' });
        break;
      case 'up_to_date':
        setPhase({ kind: 'error', message: `This phone is already running ${release.versionName}.` });
        break;
      default:
        setPhase({ kind: 'error', message: outcome.message });
    }
  };

  if (!applies) return null;

  if (!report) {
    return <InfoRow label="Android app" note="looking for the package this site publishes" value="Checking…" tone="muted" />;
  }

  const release = report.release;
  const size = release ? formatPackageSize(release.bytes) : null;
  const download = release?.url && report.downloadUrl ? (
    <a className="btn btn-primary btn-sm" href={report.downloadUrl} target="_blank" rel="noopener noreferrer">
      Download {release.versionName}{size ? ` (${size})` : ''}
    </a>
  ) : null;

  switch (report.state) {
    case 'available': {
      if (phase.kind === 'starting') {
        return (
          <InfoRow
            label="Android app update"
            note={`Preparing ${release!.versionName} for this phone. The package is verified before Android installs it.`}
            value="Starting update…"
            tone="warn"
          />
        );
      }
      if (phase.kind === 'downloading') {
        const label = phase.percent >= 0 ? `Downloading ${phase.percent}%` : 'Downloading…';
        return (
          <InfoRow
            label="Android app update"
            note={`Downloading ${release!.versionName}${size ? ` (${size})` : ''} inside the app. Keep Mallchain open until the installer appears; your sign-in and wallet stay as they are.`}
            value={label}
            tone="warn"
          />
        );
      }
      if (phase.kind === 'installing') {
        return (
          <InfoRow
            label="Android app update"
            note={`Android's installer is opening. Confirm the update to replace the installed app with ${phase.versionName} in place; your sign-in and wallet stay as they are, and Mallchain reopens when it finishes.`}
            value="Confirm in Android installer"
            tone="warn"
          />
        );
      }
      if (phase.kind === 'permission') {
        return (
          <InfoRow
            label="Android app update"
            note={`Android needs permission to let Mallchain install its own update. Open the permission screen, turn on Allow from this source, then come back and tap Update to ${phase.versionName}. Your sign-in and wallet stay as they are.`}
            value={(
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void openInstallPermission()}
                >
                  Allow app updates
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void startUpdate(release!)}
                >
                  Try update again
                </button>
              </div>
            )}
            tone="warn"
          />
        );
      }
      if (phase.kind === 'unavailable') {
        return (
          <InfoRow
            label="Android app update"
            note={`This installed build cannot update itself yet. Download and open ${release!.versionName} once; Android updates the app in place and keeps your sign-in and wallet. Later releases update from here without leaving Mallchain.`}
            value={download ?? `Update to ${release!.versionName}`}
            tone="warn"
          />
        );
      }
      if (phase.kind === 'error') {
        return (
          <InfoRow
            label="Android app update"
            note={`${phase.message} Nothing on your phone changed; the app is still ${report.installedVersion ?? 'the installed version'}.`}
            value={(
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void startUpdate(release!)}
              >
                Try update again
              </button>
            )}
            tone="bad"
          />
        );
      }
      return (
        <InfoRow
          label="Android app update"
          note={`This phone is running ${report.installedVersion}; the package published here is ${release!.versionName}${size ? `, ${size}` : ''}. Updating replaces the installed app in place and keeps your sign-in and wallet — Android will ask you to confirm.`}
          value={(
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void startUpdate(release!)}
            >
              Update to {release!.versionName}
            </button>
          )}
          tone="warn"
        />
      );
    }
    case 'current':
      return (
        <InfoRow
          label="Android app"
          note={`This phone is running the package this site publishes (${release!.versionName}). The app screens you are looking at are build ${APP_VERSION}.`}
          value="Up to date"
          tone="ok"
        />
      );
    case 'release':
      return (
        <InfoRow
          label="Android app"
          note={
            report.installedVersion
              ? `This app could not read its own package version, so it cannot say whether it is current. The published package is ${release!.versionName}.`
              : `Mallchain for Android is published here as ${release!.versionName}${size ? `, ${size}` : ''}. Installing it gives Mallchain its own window; your account and wallet carry over.`
          }
          value={download ?? release!.versionName}
          tone="default"
        />
      );
    case 'none':
      return (
        <InfoRow
          label="Android app"
          note="No Android package is published from this site, so the web app and the installed PWA are how Mallchain runs here."
          value="Not published"
          tone="muted"
        />
      );
    case 'unreachable':
      return (
        <InfoRow
          label="Android app"
          note="The published package list could not be read just now. Nothing about your app changed."
          value={(
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void recheck()} disabled={busy}>
              {busy ? 'Checking…' : 'Check again'}
            </button>
          )}
          tone="muted"
        />
      );
    default:
      return <InfoRow label="Android app" note="looking for the package this site publishes" value="Checking…" tone="muted" />;
  }
}
