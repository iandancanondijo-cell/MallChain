import { afterEach, describe, expect, it, vi } from 'vitest';

const navigatorDescriptors = {
  userAgent: Object.getOwnPropertyDescriptor(navigator, 'userAgent'),
  platform: Object.getOwnPropertyDescriptor(navigator, 'platform'),
};

function setNavigator(userAgent: string, platform: string): void {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
  Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
  for (const [key, descriptor] of Object.entries(navigatorDescriptors)) {
    if (descriptor) Object.defineProperty(navigator, key, descriptor);
    else delete (navigator as unknown as Record<string, unknown>)[key];
  }
  delete document.documentElement.dataset.platform;
  delete document.documentElement.dataset.os;
  delete document.documentElement.dataset.formFactor;
  delete document.documentElement.dataset.native;
});

describe('platform detection', () => {
  it('keeps the browser build on web storage capabilities', async () => {
    setNavigator('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Win32');
    const { platform } = await import('./platform');

    expect(platform).toMatchObject({
      kind: 'web',
      os: 'windows',
      native: false,
      standalone: false,
      capabilities: { secureStorage: false, nativeCamera: false },
    });
    expect(document.documentElement.dataset.platform).toBe('web');
    expect(document.documentElement.dataset.native).toBe('false');
  });

  it('recognises the Android shell and enables OS-backed capabilities', async () => {
    setNavigator('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l');
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
    });
    const { platform } = await import('./platform');

    expect(platform).toMatchObject({
      kind: 'capacitor-android',
      os: 'android',
      native: true,
      capabilities: { secureStorage: true, nativeCamera: true, serviceWorker: false, installPrompt: false },
    });
    expect(document.documentElement.dataset.os).toBe('android');
  });

  it('recognises the macOS desktop shell without pretending it is a browser', async () => {
    setNavigator('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', 'MacIntel');
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const { platform } = await import('./platform');

    expect(platform).toMatchObject({
      kind: 'tauri-macos',
      os: 'macos',
      native: true,
      capabilities: { secureStorage: true, serviceWorker: false },
    });
  });
});

describe('browser platform adapters', () => {
  it('reports browser connectivity changes and unsubscribes cleanly', async () => {
    setNavigator('Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64');
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const { subscribeToNetwork } = await import('./platform');
    const handler = vi.fn();

    const stop = await subscribeToNetwork(handler);
    expect(handler).toHaveBeenLastCalledWith({ online: true });
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    expect(handler).toHaveBeenLastCalledWith({ online: false });

    stop();
    handler.mockClear();
    window.dispatchEvent(new Event('online'));
    expect(handler).not.toHaveBeenCalled();
  });

  it('keeps the Android status bar in sync with the selected palette', async () => {
    setNavigator('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l');
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      isPluginAvailable: () => true,
    });
    const setStyle = vi.fn().mockResolvedValue(undefined);
    const setBackgroundColor = vi.fn().mockResolvedValue(undefined);
    const setOverlaysWebView = vi.fn().mockResolvedValue(undefined);
    const setResizeMode = vi.fn().mockResolvedValue(undefined);
    vi.doMock('@capacitor/status-bar', () => ({
      StatusBar: { setStyle, setBackgroundColor, setOverlaysWebView },
      Style: { Dark: 'DARK', Light: 'LIGHT' },
    }));
    vi.doMock('@capacitor/keyboard', () => ({
      Keyboard: { setResizeMode },
      KeyboardResize: { Body: 'BODY' },
    }));
    const theme = await import('./themeMode');
    theme.applyThemeMode('light');
    const { initializePlatformShell } = await import('./platform');

    await initializePlatformShell();
    expect(setStyle).toHaveBeenLastCalledWith({ style: 'DARK' });
    expect(setBackgroundColor).toHaveBeenLastCalledWith({ color: '#f6f3ec' });

    theme.applyThemeMode('dark');
    await vi.waitFor(() => expect(setStyle).toHaveBeenLastCalledWith({ style: 'LIGHT' }));
    expect(setBackgroundColor).toHaveBeenLastCalledWith({ color: '#0b0d12' });
    vi.doUnmock('@capacitor/status-bar');
    vi.doUnmock('@capacitor/keyboard');
  });

  it('keeps haptics best-effort and leaves native back handling to the shell', async () => {
    setNavigator('Mozilla/5.0 (X11; Linux x86_64)', 'Linux x86_64');
    const vibrate = vi.fn();
    Object.defineProperty(navigator, 'vibrate', { configurable: true, value: vibrate });
    const { triggerHaptic, onNativeBackButton } = await import('./platform');

    await triggerHaptic('medium');
    expect(vibrate).toHaveBeenCalledWith(20);
    const handler = vi.fn(() => true);
    const stop = await onNativeBackButton(handler);
    expect(handler).not.toHaveBeenCalled();
    stop();
  });
});
