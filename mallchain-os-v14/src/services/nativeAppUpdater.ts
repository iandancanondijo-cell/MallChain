import { registerPlugin } from '@capacitor/core';

/**
 * Bridge to the native Android updater (AppUpdaterPlugin.java).
 *
 * The plugin downloads the published APK inside the app, verifies its SHA-256
 * and package identity, and asks Android's package installer to update this
 * package in place. Older installed shells do not register the plugin, so every
 * call site treats a rejection here as "no in-app update path on this build".
 */
export interface AppUpdaterStatus {
  supported: boolean;
  packageName: string;
  /** False until the person grants "install unknown apps" to Mallchain. */
  canInstallPackages: boolean;
  installedVersion?: string;
  installedVersionCode?: number;
  lastStatus?: string;
  lastMessage?: string;
  lastVersion?: string;
}

export interface AppDownloadProgress {
  received: number;
  total: number;
  /** 0–100, or -1 when the server did not state a length. */
  percent: number;
}

export type NativeInstallResult =
  | { status: 'installing'; versionName?: string }
  | { status: 'permission_required' }
  | { status: 'busy' }
  | { status: 'up_to_date' }
  | { status: 'error'; message?: string };

export interface AppUpdaterPlugin {
  getStatus(): Promise<AppUpdaterStatus>;
  openInstallSettings(): Promise<void>;
  downloadAndInstall(options: {
    url: string;
    sha256: string;
    versionCode: number;
    versionName: string;
  }): Promise<NativeInstallResult>;
  addListener(
    eventName: 'downloadProgress',
    listener: (progress: AppDownloadProgress) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

export const AppUpdater = registerPlugin<AppUpdaterPlugin>('AppUpdater');
