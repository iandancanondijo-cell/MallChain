/**
 * Mallchain Mission Control v14 — configuration.
 *
 * Task 1.5: Frontend config module with validation
 *
 * Reads environment variables set at build time (VITE_* env vars):
 * - VITE_API_BASE_URL: Backend API URL (e.g., http://localhost:3000) — required
 * - VITE_NETWORK: Target network (mainnet or testnet)
 * - VITE_SESSION_TTL: Session timeout in minutes
 *
 * Mirrors the v14 dashboard's `window.MALLCHAIN_CONFIG` contract so the
 * exact same config object drives the HTML preview and the Vite app.
 *
 * Validation:
 * - Task 1.5: VITE_API_BASE_URL must be valid HTTP(S) URL without trailing slash
 * - Throws error at module load time if validation fails or missing (fail-fast) —
 *   this app always talks to a real backend; there is no local-simulation mode.
 */

export interface MallchainConfig {
  apiBaseUrl: string;
  network: 'mainnet' | 'testnet';
  sessionTtlMin: number;
  /**
   * Absolute origin of the marketplace main website — the storefront half of
   * TMP, where shops are created and managed. Shops are never created in this
   * app: the shop CTA redirects there, and both sites read the same backend
   * catalog, so a shop or listing added on either side shows up on both.
   * Empty when this deployment was not given the address (the CTA then says
   * so instead of opening a page that does not exist).
   */
  marketplaceSiteUrl: string;
}

/**
 * Task 1.5: Validates VITE_API_BASE_URL if set.
 * 
 * Requirements:
 * - Must be a valid HTTP(S) URL (ensures secure connections)
 * - Must not have a trailing slash (prevents URL construction errors)
 * 
 * Examples:
 * ✓ http://localhost:3000
 * ✓ https://api.example.com
 * ✓ https://api.example.com:8080
 * ✗ http://localhost:3000/ (trailing slash)
 * ✗ localhost:3000 (missing http://)
 * ✗ ftp://example.com (invalid protocol)
 * 
 * Throws error immediately if invalid (fail-fast principle)
 * Errors caught at module load time, not runtime
 */
function validateApiUrl(url: string): string {
  if (!url) {
    // Only enforced for production builds: dev/test runs (no VITE_API_BASE_URL
    // set) still need to load without a backend configured. A production
    // build silently falling back to relative fetches against the app's own
    // static-hosting origin is a misconfiguration that should fail loudly
    // instead of shipping a broken build.
    if (import.meta.env.PROD) {
      throw new Error(
        'VITE_API_BASE_URL is required for production builds — set it before running `npm run build` (see .env.example).'
      );
    }
    return '';
  }

  // Must be HTTP or HTTPS (not FTP, etc.)
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    throw new Error(`VITE_API_BASE_URL must start with http:// or https://, got: ${url}`);
  }
  
  // Must not have trailing slash (would cause issues when constructing URLs)
  // Example: base + /path → "http://example.com/" + "/path" = "http://example.com//path"
  if (url.endsWith('/')) {
    throw new Error(`VITE_API_BASE_URL must not have a trailing slash, got: ${url}`);
  }
  
  // Basic URL validation: try to parse as URL object
  // Catches invalid URLs like "http://invalid..url" (double dots)
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`VITE_API_BASE_URL is not a valid URL: ${url}`);
  }

  // A production bundle bakes this origin into every request, so building it
  // against the loopback address silently produces a site that only works on
  // the machine serving the backend — the classic static-hosting mistake.
  // This runs at module load, so such a build fails loudly on first page load
  // instead of shipping users' requests to a localhost that isn't there.
  // VITE_ALLOW_LOCAL_API=1 is the opt-out for a deliberate local build
  // (vite preview smoke tests, offline demos).
  if (
    import.meta.env.PROD &&
    /^(localhost|127\.|0\.0\.0\.0|::1)/.test(parsed.hostname) &&
    import.meta.env.VITE_ALLOW_LOCAL_API !== '1'
  ) {
    throw new Error(
      `VITE_API_BASE_URL points at a loopback address (${url}) in a production build. ` +
      'Set it to the API origin your deployed users can reach, or pass VITE_ALLOW_LOCAL_API=1 for a deliberate local build.'
    );
  }

  return url;
}

/**
 * Optional absolute http(s) URL — same rules as the API URL (no trailing
 * slash, must parse) but unset is legal and yields ''. Used for origins this
 * app links out to, where a deployment without the link must still boot.
 */
function validateOptionalUrl(raw: string | undefined, name: string): string {
  const url = (raw || '').trim();
  if (!url) return '';
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    throw new Error(`${name} must start with http:// or https://, got: ${url}`);
  }
  if (url.endsWith('/')) {
    throw new Error(`${name} must not have a trailing slash, got: ${url}`);
  }
  try {
    new URL(url);
  } catch {
    throw new Error(`${name} is not a valid URL: ${url}`);
  }
  return url;
}

// Read and validate API base URL from environment
// Throws at module load if VITE_API_BASE_URL is present but invalid
const rawApiUrl = (import.meta.env.VITE_API_BASE_URL as string) || '';
const validatedApiUrl = validateApiUrl(rawApiUrl);

/**
 * Global configuration object
 *
 * Used throughout frontend:
 * - API service uses apiBaseUrl to make requests
 * - Socket manager uses apiBaseUrl to connect
 * - Session timeout used for auto-logout
 */
export const config: MallchainConfig = {
  // Backend API base URL (e.g., http://localhost:3000)
  apiBaseUrl: validatedApiUrl,

  // Network: mainnet (production) or testnet (development)
  //
  // This describes how the bundle was compiled, not which chain is producing
  // blocks. Anything that shows a network to a user reads the node's own
  // chainId through services/networkIdentity.ts instead; this value is only
  // the fallback label used when the node has never answered, and the default
  // for anything that keys behaviour off a build target.
  network: ((import.meta.env.VITE_NETWORK as string) || 'testnet') === 'mainnet' ? 'mainnet' : 'testnet',

  // Session timeout in minutes.
  //
  // Not consulted at runtime: the backend signs the JWT with its own
  // SESSION_TTL_MIN and returns that expiry (`expiresAt` on login/me/refresh),
  // which authService.setSession records and the session countdown reads.
  // Kept because it is part of the published MALLCHAIN_CONFIG contract and the
  // tests assert its shape — changing it here changes nothing about when a
  // session actually ends.
  sessionTtlMin: parseInt(import.meta.env.VITE_SESSION_TTL as string, 10) || 120,

  // Marketplace main website (VITE_MARKETPLACE_SITE_URL): shops are created
  // and managed there, not in this app. Empty here means the CTA that used to
  // open a shop form explains where shops live instead of redirecting into
  // the void.
  marketplaceSiteUrl: validateOptionalUrl(
    import.meta.env.VITE_MARKETPLACE_SITE_URL as string | undefined,
    'VITE_MARKETPLACE_SITE_URL'
  ),
};

/**
 * Chain parameters needed for client-side transaction signing (mallcoinTx.ts).
 * Defaults mirror the backend's (backend/src/config/index.js) so a real wallet
 * signs transactions the chain will actually accept.
 */
export const chain = {
  chainId: (import.meta.env.VITE_CHAIN_ID as string) || 'mallchain-1',
  addressPrefix: (import.meta.env.VITE_CHAIN_PREFIX as string) || 'mall',
  gasPrice: (import.meta.env.VITE_GAS_PRICE as string) || '0.01stake',
};

/** Expose the same global contract as the HTML preview. */
declare global {
  interface Window {
    MALLCHAIN_CONFIG?: Partial<MallchainConfig> & { rpc?: string; rest?: string; api?: string; live?: boolean };
    __mallOS?: unknown;
  }
}
