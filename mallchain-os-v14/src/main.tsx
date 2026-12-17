import './bufferPolyfill';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from './components/ErrorBoundary';
import { bootstrapPlatform } from './services/platformBootstrap';
import { initPwa } from './services/pwa';
import { applyThemeMode, DEFAULT_THEME_MODE, storedThemeMode } from './services/themeMode';
import './styles/global.css';
// Both palettes are loaded up front, not on switch: they are gated on
// <html data-theme>, and a dark-mode visitor must not paint one frame of paper
// before the stylesheet for their chosen mode arrives.
import './styles/theme-dark.css';
import './styles/theme-mode.css';

// Install/update listeners attach before the first render so an early
// `beforeinstallprompt` is not lost; the worker itself is production-only.
initPwa();

// The inline script in index.html already set this from localStorage; this is
// the same read through the one function that owns the write.
applyThemeMode(storedThemeMode() ?? 'light');

// F5: Disable React DevTools in production — prevents state inspection
// via the browser extension. Must run before createRoot so React doesn't
// register with the devtools hook.
if (import.meta.env.PROD) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).__REACT_DEVTOOLS_GLOBAL_HOOK__ = null;
}

const root = createRoot(document.getElementById('root')!);

root.render(
  <StrictMode>
    <div className="platform-boot" role="status" aria-live="polite">
      <img src="/mallchain.svg" alt="" width={44} height={44} />
      <span>Opening Mallchain…</span>
    </div>
  </StrictMode>,
);

async function boot(): Promise<void> {
  // Native credential bootstrap must finish before App (and therefore the
  // store module) is imported. Web boots immediately because it has no
  // OS-keychain read to await.
  await bootstrapPlatform();
  const { default: App } = await import('./App');
  // Editorial light overrides must land after App (and its feature CSS) so they
  // can neutralize the scoped dark palettes in auth/admin/folio. Every rule in
  // the file is gated on html[data-theme='light'], so in dark mode this import
  // only costs the stylesheet, not the repaint.
  await import('./styles/theme-light.css');
  // Shared modern polish layer sits above both palettes and feature sheets.
  await import('./styles/theme-modern.css');
  // Cohesive layer: one accent and one surface treatment across every view.
  await import('./styles/theme-cohesive.css');
  root.render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}

void boot().catch((error) => {
  console.error('[boot] Mallchain could not start:', error);
  root.render(
    <StrictMode>
      <div className="platform-boot platform-boot--error" role="alert">
        <img src="/mallchain.svg" alt="" width={44} height={44} />
        <strong>Mallchain could not start</strong>
        <span>{navigator.onLine ? 'Reload the app to try again. Your funds remain on-chain.' : 'Connect to the internet, then reload. Your funds remain on-chain.'}</span>
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    </StrictMode>,
  );
});
