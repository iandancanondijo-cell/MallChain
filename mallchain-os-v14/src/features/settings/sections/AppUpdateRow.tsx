import { useEffect, useState } from 'react';
import { InfoRow } from './Shell';
import {
  appUpdateCheckApplies,
  checkAppUpdate,
  formatPackageSize,
  getAppUpdateReport,
  resetAppUpdate,
  type AppUpdateReport,
} from '../../../services/appUpdate';
import { APP_VERSION } from '../../../services/appVersion';

/**
 * The Android package row for the "This device" card.
 *
 * A web build updates itself on the next load; an installed APK does not, and the
 * only way it changes is a person downloading the new file. So this row states the
 * published release and whether the running package is behind it, and hands over a
 * link — it never installs anything, and never implies it did.
 *
 * The link opens in a new window because a WebView cannot display an APK: leaving
 * the app for the browser is the correct outcome, not a failure of the link.
 */
export function AppUpdateRow() {
  // One verdict per render, read before the hooks: gating the effect and the
  // output on separate calls would let the two disagree.
  const applies = appUpdateCheckApplies();
  const [report, setReport] = useState<AppUpdateReport | null>(getAppUpdateReport());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!applies) return undefined;
    let cancelled = false;
    void checkAppUpdate().then((next) => { if (!cancelled) setReport(next); });
    return () => { cancelled = true; };
  }, [applies]);

  const recheck = async () => {
    setBusy(true);
    resetAppUpdate();
    setReport(await checkAppUpdate(true));
    setBusy(false);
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
    case 'available':
      return (
        <InfoRow
          label="Android app update"
          note={`This phone is running ${report.installedVersion}; the package published here is ${release!.versionName}${size ? `, ${size}` : ''}. Downloading and opening it replaces the app and keeps your sign-in and wallet — Android will ask to allow installs from this site.`}
          value={download ?? `Update to ${release!.versionName}`}
          tone="warn"
        />
      );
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
