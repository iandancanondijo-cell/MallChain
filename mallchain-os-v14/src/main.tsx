import './bufferPolyfill';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from './components/ErrorBoundary';
import { bootstrapPlatform } from './services/platformBootstrap';
import { initPwa } from './services/pwa';
import './styles/global.css';

// Install/update listeners attach before the first render so an early
// `beforeinstallprompt` is not lost; the worker itself is production-only.
initPwa();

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
  // Editorial light theme overrides must land after App (and its feature CSS)
  // so they can neutralize the scoped dark palettes in auth/admin/folio.
  await import('./styles/theme-light.css');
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
        <span>Reload the app to try again. Your funds remain on-chain.</span>
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    </StrictMode>,
  );
});
