import { useEffect } from 'react';
import css from './admin.css?inline';
import { mountConsole } from './console';

declare global {
  interface Window {
    MALLCHAIN_CONFIG?: { rpc?: string; rest?: string; api?: string; live?: boolean };
  }
}

// Wiring to your node and backend. Set these in .env (Vite) or leave them empty and
// enter the URLs on the console's "Node and backend connection" page instead.
const env = ((import.meta as any).env ?? {}) as Record<string, string | undefined>;

/**
 * The admin endpoint. Mount it on a route of your app:
 *
 *   <Route path="/admin" element={<AdminApp />} />
 *
 * Without VITE_ADMIN_API_URL it runs in demo mode with sample data.
 * With it, sign-in, 2FA, every table, approvals, evidence and the system lock go through your backend.
 */
export default function AdminApp() {
  useEffect(() => {
    const cfg: NonNullable<Window['MALLCHAIN_CONFIG']> = {};
    if (env.VITE_NODE_RPC_URL) cfg.rpc = env.VITE_NODE_RPC_URL;
    if (env.VITE_NODE_REST_URL) cfg.rest = env.VITE_NODE_REST_URL;
    if (env.VITE_ADMIN_API_URL) { cfg.api = env.VITE_ADMIN_API_URL; cfg.live = true; }
    if (Object.keys(cfg).length) window.MALLCHAIN_CONFIG = cfg;
    // The console's stylesheet is page-wide (it styles body and the root), so it is added only while
    // this route is open and removed when you leave. The rest of your app is never restyled.
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    const unmount = mountConsole();
    return () => { unmount(); style.remove(); };
  }, []);

  return (
    <>
      <div className="app">
        <nav id="side" aria-label="Control centers" />
        <main>
          <div className="top">
            <h1 id="title" />
            <div className="who">
              <span id="me" />
              <span id="demo">
                <label htmlFor="role">Demo: act as</label> <select id="role" />{' '}
                <button className="b" id="reset">Reset demo data</button>
              </span>
              <button className="b" id="pwbtn">Change password</button>{' '}
              <button className="b" id="out">Sign out</button>
            </div>
          </div>
          <div id="view" />
        </main>
      </div>
      <div id="login" />
      <div id="modal" />
      <div id="toast" role="status" />
    </>
  );
}
