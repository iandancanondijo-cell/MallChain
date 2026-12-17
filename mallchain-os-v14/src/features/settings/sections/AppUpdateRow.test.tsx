import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AppUpdateRow } from './AppUpdateRow';
import {
  appUpdateCheckApplies,
  checkAppUpdate,
  openInstallPermission,
  updateInstalledApp,
  type AppUpdateReport,
} from '../../../services/appUpdate';

vi.mock('../../../services/appUpdate', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../services/appUpdate')>();
  return {
    ...real,
    appUpdateCheckApplies: vi.fn(() => true),
    getAppUpdateReport: vi.fn(() => null),
    checkAppUpdate: vi.fn(),
    resetAppUpdate: vi.fn(),
    updateInstalledApp: vi.fn(),
    openInstallPermission: vi.fn(async () => true),
  };
});

vi.mock('../../../services/platform', () => ({
  platform: { kind: 'capacitor-android', os: 'android', native: true, standalone: false, formFactor: 'mobile', capabilities: {} },
}));

function report(patch: Partial<AppUpdateReport>): AppUpdateReport {
  return {
    state: 'checking',
    installedVersion: '14.0.1',
    installedCode: 140001,
    release: null,
    webVersion: '14.0.1',
    manifestWebVersion: '14.0.2',
    updatedAt: '2026-12-12T00:00:00.000Z',
    downloadUrl: 'https://mallchain.network/downloads/app/mallchain-android.apk',
    checkedAt: Date.now(),
    ...patch,
  };
}

const release = {
  versionName: '14.0.2',
  versionCode: 140002,
  file: 'mallchain-android.apk',
  url: '/downloads/app/mallchain-android.apk',
  bytes: 25_165_824,
  sha256: 'b'.repeat(64),
};

beforeEach(() => {
  vi.mocked(checkAppUpdate).mockReset();
  vi.mocked(updateInstalledApp).mockReset();
  vi.mocked(openInstallPermission).mockClear();
  // A default so a stray call resolves instead of blowing up on undefined; the
  // per-test mocks below still win.
  vi.mocked(checkAppUpdate).mockResolvedValue(report({ state: 'checking' }));
  vi.mocked(appUpdateCheckApplies).mockReturnValue(true);
});

describe('Android package row', () => {
  it('updates the installed app in place and reports download progress without claiming it finished', async () => {
    vi.mocked(checkAppUpdate).mockResolvedValue(report({ state: 'available', release, installedVersion: '14.0.1' }));
    vi.mocked(updateInstalledApp).mockImplementation(async (_release, onProgress) => {
      onProgress?.({ percent: 45, received: 11_000_000, total: 25_165_824 });
      return { status: 'installing', versionName: '14.0.2' };
    });
    render(<AppUpdateRow />);

    expect(await screen.findByText('Android app update')).toBeTruthy();
    expect(screen.getByText(/This phone is running 14.0.1/)).toBeTruthy();
    expect(screen.getByText(/replaces the installed app in place and keeps your sign-in and wallet/)).toBeTruthy();
    // No external download is offered while the in-place updater is available.
    expect(screen.queryByRole('link')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Update to 14.0.2' }));

    await waitFor(() => expect(updateInstalledApp).toHaveBeenCalledWith(release, expect.any(Function)));
    expect(await screen.findByText('Confirm in Android installer')).toBeTruthy();
    expect(screen.getByText(/Android's installer is opening/)).toBeTruthy();
    expect(screen.queryByText(/Up to date/)).toBeNull();
  });

  it('explains how to allow app installs when Android requires the permission', async () => {
    vi.mocked(checkAppUpdate).mockResolvedValue(report({ state: 'available', release, installedVersion: '14.0.1' }));
    vi.mocked(updateInstalledApp).mockResolvedValue({ status: 'permission_required' });
    render(<AppUpdateRow />);

    await userEvent.click(await screen.findByRole('button', { name: 'Update to 14.0.2' }));

    const allow = await screen.findByRole('button', { name: 'Allow app updates' });
    expect(screen.getByText(/turn on Allow from this source/)).toBeTruthy();
    await userEvent.click(allow);
    expect(openInstallPermission).toHaveBeenCalledTimes(1);
    // The retry control stays available after the person returns from settings.
    expect(screen.getByRole('button', { name: 'Try update again' })).toBeTruthy();
  });

  it('falls back to the download link when this installed build has no native updater', async () => {
    vi.mocked(checkAppUpdate).mockResolvedValue(report({ state: 'available', release, installedVersion: '14.0.1' }));
    vi.mocked(updateInstalledApp).mockResolvedValue({ status: 'unavailable' });
    render(<AppUpdateRow />);

    await userEvent.click(await screen.findByRole('button', { name: 'Update to 14.0.2' }));

    const link = await screen.findByRole('link', { name: 'Download 14.0.2 (24 MB)' });
    expect(link.getAttribute('href')).toBe('https://mallchain.network/downloads/app/mallchain-android.apk');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.getByText(/cannot update itself yet/)).toBeTruthy();
  });

  it('reports a failed update without pretending anything changed', async () => {
    vi.mocked(checkAppUpdate).mockResolvedValue(report({ state: 'available', release, installedVersion: '14.0.1' }));
    vi.mocked(updateInstalledApp).mockResolvedValue({ status: 'error', message: 'The downloaded package failed its integrity check.' });
    render(<AppUpdateRow />);

    await userEvent.click(await screen.findByRole('button', { name: 'Update to 14.0.2' }));

    expect(await screen.findByText(/failed its integrity check/)).toBeTruthy();
    expect(screen.getByText(/Nothing on your phone changed/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try update again' })).toBeTruthy();
  });

  it('says it is current when the published package is the one running', async () => {
    vi.mocked(checkAppUpdate).mockResolvedValue(report({
      state: 'current',
      release: { ...release, versionName: '14.0.1', versionCode: 140001 },
    }));
    render(<AppUpdateRow />);

    expect(await screen.findByText('Up to date')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: /Update to/ })).toBeNull();
  });

  it('offers the package to a browser on Android without claiming anything about an installed app', async () => {
    vi.mocked(checkAppUpdate).mockResolvedValue(report({ state: 'release', installedVersion: null, installedCode: null, release }));
    render(<AppUpdateRow />);

    expect(await screen.findByRole('link', { name: 'Download 14.0.2 (24 MB)' })).toBeTruthy();
    expect(screen.getByText(/Installing it gives Mallchain its own window/)).toBeTruthy();
    expect(screen.queryByText(/Up to date/)).toBeNull();
  });

  it('states that nothing is published, rather than going blank', async () => {
    vi.mocked(checkAppUpdate).mockResolvedValue(report({ state: 'none', release: null, downloadUrl: null }));
    render(<AppUpdateRow />);
    expect(await screen.findByText('Not published')).toBeTruthy();
  });

  it('offers a retry when the release list could not be read, and re-checks on click', async () => {
    vi.mocked(checkAppUpdate)
      .mockResolvedValueOnce(report({ state: 'unreachable', release: null, downloadUrl: null }))
      .mockResolvedValueOnce(report({ state: 'current', release: { ...release, versionName: '14.0.1', versionCode: 140001 } }));
    render(<AppUpdateRow />);

    const button = await screen.findByRole('button', { name: 'Check again' });
    await userEvent.click(button);
    await waitFor(() => expect(screen.getByText('Up to date')).toBeTruthy());
    expect(checkAppUpdate).toHaveBeenLastCalledWith(true);
  });

  it('is absent where no Android package could ever be installed', async () => {
    // Desktop, iPhone and a plain browser tab have nothing to download, so a row
    // here would be a promise the app cannot keep.
    vi.mocked(appUpdateCheckApplies).mockReturnValue(false);
    render(<AppUpdateRow />);
    await waitFor(() => expect(screen.queryByText(/Android app/)).toBeNull());
    expect(checkAppUpdate).not.toHaveBeenCalled();
  });
});
