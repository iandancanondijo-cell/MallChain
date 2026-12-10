/**
 * Runtime platform facts for the one Mallchain product surface.
 *
 * Web, Capacitor and Tauri all run the same React application. Native shells
 * deliberately load the approved HTTPS origin rather than a custom-scheme copy
 * of the bundle: cookies, CSRF, WebAuthn, Socket.IO and camera secure-context
 * rules therefore keep the same origin contract as the installed PWA.
 */

import { currentThemeMode, onThemeModeChange, THEME_COLOR } from './themeMode';

export type PlatformKind =
  | 'web'
  | 'capacitor-ios'
  | 'capacitor-android'
  | 'tauri-macos'
  | 'tauri-windows'
  | 'tauri-linux'
  | 'tauri-unknown';

export type DeviceOS = 'ios' | 'android' | 'macos' | 'windows' | 'linux' | 'unknown';
export type FormFactor = 'mobile' | 'tablet' | 'desktop';

export interface PlatformCapabilities {
  /** OS keychain/Keystore/Credential Manager backing, never plain WebView storage. */
  secureStorage: boolean;
  nativeShare: boolean;
  haptics: boolean;
  nativeCamera: boolean;
  networkEvents: boolean;
  appLifecycle: boolean;
  serviceWorker: boolean;
  installPrompt: boolean;
  notifications: boolean;
}

export interface PlatformInfo {
  kind: PlatformKind;
  os: DeviceOS;
  formFactor: FormFactor;
  native: boolean;
  standalone: boolean;
  capabilities: PlatformCapabilities;
}

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
}

function capacitorGlobal(): CapacitorGlobal | null {
  return (globalThis as typeof globalThis & { Capacitor?: CapacitorGlobal }).Capacitor || null;
}

function isTauriRuntime(): boolean {
  return typeof globalThis !== 'undefined' && '__TAURI_INTERNALS__' in globalThis;
}

function detectOS(): DeviceOS {
  const capacitor = capacitorGlobal();
  const capacitorPlatform = capacitor?.getPlatform?.();
  if (capacitorPlatform === 'ios') return 'ios';
  if (capacitorPlatform === 'android') return 'android';

  if (typeof navigator !== 'undefined') {
    const source = `${navigator.userAgent} ${navigator.platform || ''}`;
    if (/iPhone|iPad|iPod/i.test(source)) return 'ios';
    if (/Android/i.test(source)) return 'android';
    if (/Mac/i.test(source)) return 'macos';
    if (/Win/i.test(source)) return 'windows';
    if (/Linux/i.test(source)) return 'linux';
  }
  return 'unknown';
}

function detectFormFactor(os: DeviceOS): FormFactor {
  if (os === 'ios' || os === 'android') {
    const shortSide = typeof screen !== 'undefined' ? Math.min(screen.width, screen.height) : 0;
    return shortSide >= 600 ? 'tablet' : 'mobile';
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches) return 'tablet';
  }
  return 'desktop';
}

function detectPlatform(): PlatformInfo {
  const os = detectOS();
  const capacitor = capacitorGlobal();
  const capacitorNative = capacitor?.isNativePlatform?.() === true;
  const tauri = isTauriRuntime();
  const native = capacitorNative || tauri;
  const formFactor = detectFormFactor(os);
  const standalone = typeof window !== 'undefined' && (
    window.matchMedia?.('(display-mode: standalone)').matches === true
    || (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
  const serviceWorker = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;

  let kind: PlatformKind = 'web';
  if (capacitorNative && os === 'ios') kind = 'capacitor-ios';
  else if (capacitorNative && os === 'android') kind = 'capacitor-android';
  else if (tauri && os === 'macos') kind = 'tauri-macos';
  else if (tauri && os === 'windows') kind = 'tauri-windows';
  else if (tauri && os === 'linux') kind = 'tauri-linux';
  else if (tauri) kind = 'tauri-unknown';

  return {
    kind,
    os,
    formFactor,
    native,
    standalone,
    capabilities: {
      secureStorage: native,
      nativeShare: capacitorNative || (typeof navigator !== 'undefined' && typeof navigator.share === 'function'),
      haptics: capacitorNative || (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'),
      nativeCamera: capacitorNative,
      networkEvents: true,
      appLifecycle: capacitorNative,
      serviceWorker: !native && serviceWorker,
      installPrompt: !native && serviceWorker,
      notifications: typeof window !== 'undefined' && 'Notification' in window,
    },
  };
}

export const platform = detectPlatform();

if (typeof document !== 'undefined') {
  document.documentElement.dataset.platform = platform.kind;
  document.documentElement.dataset.os = platform.os;
  document.documentElement.dataset.formFactor = platform.formFactor;
  document.documentElement.dataset.native = String(platform.native);
}

/** Native chrome setup is best-effort and never blocks application boot. */
export async function initializePlatformShell(): Promise<void> {
  if (platform.kind === 'capacitor-ios' || platform.kind === 'capacitor-android') {
    try {
      const [{ StatusBar, Style }, keyboard] = await Promise.all([
        import('@capacitor/status-bar'),
        import('@capacitor/keyboard'),
      ]);
      const syncTheme = (mode: ReturnType<typeof currentThemeMode>) => Promise.allSettled([
        StatusBar.setStyle({ style: mode === 'light' ? Style.Dark : Style.Light }),
        StatusBar.setBackgroundColor({ color: THEME_COLOR[mode] }),
      ]);
      await Promise.allSettled([
        syncTheme(currentThemeMode()),
        StatusBar.setOverlaysWebView({ overlay: true }),
        keyboard.Keyboard.setResizeMode({ mode: keyboard.KeyboardResize.Body }),
      ]);
      onThemeModeChange((mode) => { void syncTheme(mode); });
    } catch (error) {
      console.warn('[platform] Native shell chrome setup was unavailable:', error);
    }
  }
}

/** Android hardware back button. The callback returns true when it handled the action. */
export async function onNativeBackButton(handler: () => boolean | Promise<boolean>): Promise<() => void> {
  if (platform.kind !== 'capacitor-android') return () => {};
  const { App } = await import('@capacitor/app');
  const handle = await App.addListener('backButton', () => { void handler(); });
  return () => { void handle.remove(); };
}

export interface NetworkSnapshot {
  online: boolean;
  connectionType?: string;
}

/** One network subscription contract for browser and native shells. */
export async function subscribeToNetwork(handler: (snapshot: NetworkSnapshot) => void): Promise<() => void> {
  if (platform.kind === 'capacitor-ios' || platform.kind === 'capacitor-android') {
    const { Network } = await import('@capacitor/network');
    const handle = await Network.addListener('networkStatusChange', (status) => {
      handler({ online: status.connected, connectionType: status.connectionType });
    });
    const current = await Network.getStatus();
    handler({ online: current.connected, connectionType: current.connectionType });
    return () => { void handle.remove(); };
  }

  const update = () => handler({ online: navigator.onLine });
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  update();
  return () => {
    window.removeEventListener('online', update);
    window.removeEventListener('offline', update);
  };
}

export async function triggerHaptic(style: 'light' | 'medium' | 'heavy' = 'light'): Promise<void> {
  if (platform.kind === 'capacitor-ios' || platform.kind === 'capacitor-android') {
    const { Haptics, ImpactStyle } = await import('@capacitor/haptics');
    const impactStyle = style === 'heavy' ? ImpactStyle.Heavy : style === 'medium' ? ImpactStyle.Medium : ImpactStyle.Light;
    await Haptics.impact({ style: impactStyle }).catch(() => {});
    return;
  }
  if (platform.capabilities.haptics && typeof navigator !== 'undefined') {
    navigator.vibrate?.(style === 'heavy' ? 30 : style === 'medium' ? 20 : 10);
  }
}

export async function shareContent(content: { title?: string; text?: string; url?: string }): Promise<boolean> {
  if (platform.kind === 'capacitor-ios' || platform.kind === 'capacitor-android') {
    const { Share } = await import('@capacitor/share');
    await Share.share(content);
    return true;
  }
  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    await navigator.share(content);
    return true;
  }
  return false;
}
