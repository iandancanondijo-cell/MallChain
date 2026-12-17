import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

/**
 * The native shells are generated projects (Capacitor) rather than code the
 * test runner can execute, so this pins the parts that would silently break a
 * store build: the canonical origin contract, camera/biometric permission
 * strings, and the presence of the generated platform projects.
 *
 * Paths are resolved from process.cwd() because happy-dom replaces the global
 * URL used by import.meta.url.
 */

const root = process.cwd();
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');

describe('native shells', () => {
  const config = JSON.parse(read('capacitor.config.json'));

  it('points both shells at the canonical HTTPS origin', () => {
    expect(config.appId).toBe('network.mallchain.app');
    expect(config.webDir).toBe('dist');
    expect(config.server.url).toBe('https://mallchain.network');
    expect(config.server.cleartext).toBe(false);
    // API and www must stay inside the same WebView so the cookie session
    // survives; navigating out would drop it.
    expect(config.server.allowNavigation).toEqual(
      expect.arrayContaining(['mallchain.network', 'www.mallchain.network', 'api.mallchain.network']),
    );
  });

  it('ships the Android project with camera permission declared optional', () => {
    const manifest = read('android/app/src/main/AndroidManifest.xml');
    expect(manifest).toContain('android.permission.INTERNET');
    expect(manifest).toContain('android.permission.CAMERA');
    expect(manifest).toContain('android.hardware.camera');
    expect(manifest).toMatch(/android:required="false"/);
  });

  it('declares the in-place Android updater and registers its receiver and plugin', () => {
    const manifest = read('android/app/src/main/AndroidManifest.xml');
    expect(manifest).toContain('android.permission.REQUEST_INSTALL_PACKAGES');
    expect(manifest).toContain('.UpdateInstallReceiver');
    expect(read('android/app/src/main/java/network/mallchain/app/MainActivity.java'))
      .toContain('registerPlugin(AppUpdaterPlugin.class)');
    // The plugin must use the installer session API rather than handing out a file URI.
    const plugin = read('android/app/src/main/java/network/mallchain/app/AppUpdaterPlugin.java');
    expect(plugin).toContain('@CapacitorPlugin(name = "AppUpdater")');
    expect(plugin).toContain('PackageInstallerHelper.installUpdate');
    expect(read('android/app/src/main/java/network/mallchain/app/PackageInstallerHelper.java'))
      .toContain('PackageInstaller.SessionParams');
  });

  it('declares the iOS usage strings WebKit needs to allow capture', () => {
    const plist = read('ios/App/App/Info.plist');
    for (const key of [
      'NSCameraUsageDescription',
      'NSPhotoLibraryUsageDescription',
      'NSPhotoLibraryAddUsageDescription',
      'NSFaceIDUsageDescription',
    ]) {
      expect(plist).toContain(key);
    }
  });

  it('keeps generated brand icons for both stores', () => {
    expect(existsSync(path.join(root, 'android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_foreground.png'))).toBe(true);
    expect(existsSync(path.join(root, 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png'))).toBe(true);
    expect(existsSync(path.join(root, 'ios/App/App/Assets.xcassets/Splash.imageset/Contents.json'))).toBe(true);
  });

  it('opens the desktop shell on the canonical origin without an IPC bridge', () => {
    const tauri = JSON.parse(read('src-tauri/tauri.conf.json'));
    expect(tauri.identifier).toBe('network.mallchain.desktop');
    expect(tauri.app.windows[0].url).toBe('https://mallchain.network');
    expect(tauri.app.security.csp).toBeNull();
    // The remote document must not inherit native permissions: the capability
    // file only lists the local window, and no plugin permissions are granted.
    const capability = JSON.parse(read('src-tauri/capabilities/default.json'));
    expect(capability.permissions).toEqual(['core:default']);
    expect(capability).not.toHaveProperty('remote');
  });
});
