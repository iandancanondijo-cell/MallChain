/**
 * Mallchain Mission Control v14 — API service layer.
 *
 * Contract: api.get(path, params) / api.post(path, body) / api.mutate(tx) all
 * return Promises and always perform real fetch() calls (JSON in/out) against
 * config.apiBaseUrl.
 *
 * Features:
 * - Session auth: the JWT lives in an httpOnly cookie set by the backend, so
 *   every request goes out with `credentials: 'include'` and no
 *   Authorization header — the browser attaches the cookie automatically.
 * - CSRF protection: mutating requests (POST/PUT/PATCH/DELETE) attach an
 *   `X-CSRF-Token` header, fetched/cached via authService.getCsrfToken() —
 *   required because cookie auth (unlike a manually-attached bearer header)
 *   is forgeable cross-site without it.
 * - Task 2.4: Network vs HTTP error distinction: Network errors return {ok: false, error: ...}, HTTP errors include status code
 * - Task 2.3: 401 interceptor: Clears session and redirects to login on 401 Unauthorized
 * - Task 2.5: Request deduplication: Prevents duplicate concurrent requests to same endpoint
 * - Task 6.1: Network error display with user-friendly messages and console logging
 * - Task 6.2-6.3: Error handling with user notifications (429, network errors, etc.)
 *
 * Error handling flow:
 * 1. Network error (fetch fails): handleNetworkError() shows toast to user
 * 2. 401 (Unauthorized): handle401Error() clears session, shows message, redirects to login
 * 3. 403 with an invalid/missing CSRF token: transparently refreshes the token and retries once
 * 4. Other HTTP errors (4xx, 5xx): Returns error code and message, caller decides if toast needed
 * 5. Success (2xx): Returns {ok: true, data: parsed JSON response}
 */
import { config } from './config';
import { handleNetworkError, handle401Error } from './errorHandler';
import { authService } from './auth';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Not every 401 means the session is gone.
 *
 * requireAuth answers 401 with one of `SESSION_401_CODES` when the token is
 * missing, invalid, revoked, unknown or expired — that ends the session. But a
 * number of *domain* handlers also answer 401 while the session is perfectly
 * healthy, because 401 is the natural status for "the proof you supplied is
 * wrong": a mistyped email verification code (`invalid_code`), a rejected
 * wallet secret (`invalid_secret`, handled separately below), a wrong current
 * password on Settings/GDPR, or a bad/expired/replayed wallet signature on the
 * link-wallet, Mallpoints-convert and payment routes.
 *
 * Before this list existed, api.ts ran handle401Error() for every 401 that was
 * not a wallet `invalid_secret`. Typing one wrong digit in an email change code
 * therefore cleared the session and redirected the user to /auth mid-flow with
 * "Your session has expired" — the reported bug. A domain refusal must be
 * handed back to its caller verbatim; only a real token failure may log out.
 */
const SESSION_401_CODES = new Set([
  'session_expired',
  'missing_token',
  'invalid_token',
  'token_revoked',
  'unknown_user',
  'malformed_auth_header',
]);

/** 401 codes emitted by domain handlers whose session is not in question. */
const DOMAIN_401_CODES = new Set(['invalid_code', 'invalid_secret']);

/**
 * Older domain handlers answer with prose only (no `code` field). These are
 * the exact messages those routes send; matching is case-insensitive and on
 * the trimmed string. Anything NOT listed here is still treated as a session
 * failure, so a future requireAuth prose change keeps logging people out
 * rather than silently stranding them.
 */
const DOMAIN_401_PROSE = new Set([
  'incorrect password',
  'current password is incorrect',
  'a wallet signature is required to link this address',
  'signature expired — please try again',
  'signature already used — please sign a fresh message',
  'invalid signature — unable to verify you control this wallet',
  'a wallet signature is required to convert mallpoints for this address',
  'invalid signature',
]);

/**
 * True when a 401 is a refusal of the request's own proof rather than of the
 * session. A code may arrive top-level (requireAuth, wallet pin) or inside
 * `details.code` (emailManagement's `refuse()` helper). Legacy prose-only
 * handlers are judged by exact message.
 */
function isDomain401(body: { code?: string; error?: string; details?: unknown } | null): boolean {
  const details = body?.details as { code?: string } | undefined;
  const code = body?.code || details?.code;
  if (code) return DOMAIN_401_CODES.has(code) && !SESSION_401_CODES.has(code);
  if (!body?.error) return false;
  return DOMAIN_401_PROSE.has(body.error.trim().toLowerCase());
}

export interface ApiResult<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  code?: number;
  /** Structured extra context on an error response (e.g. rule-specific fields on a 4xx) — see performRequest's errorResult below. */
  details?: unknown;
  /** Machine-readable backend error code, kept separate from the HTTP status in `code`. */
  serverCode?: string;
  /** Human-readable prose for routes that answer with a machine code in `error` plus a display message (e.g. the receive-code refusals). */
  serverMessage?: string;
  /** Present when the server answered 429 — the parsed Retry-After header (seconds) plus the failure message, so callers can surface a real countdown instead of a generic error. Requires the backend CORS `exposedHeaders` to include Retry-After. */
  rateLimit?: RateLimitInfo;
  /**
   * Present when the server answered 403 `kyc_verification_required` — the
   * account's published verdict and where the client should send it next. Both
   * shapes the backend uses are normalised here: the route middleware answers with
   * `verdict`/`kycStatus`/`message`/`next` at the top level
   * (backend/src/middleware/requireKyc.js requireVerifiedKyc), while
   * requireVerifiedWalletOwner throws them inside `details`. Reading them off the
   * response instead of re-deriving them is what keeps a refusal and the
   * dashboard banner telling one account the same story.
   */
  kyc?: KycRejection;
}

export interface KycRejection {
  verdict?: string;
  kycStatus?: string;
  message?: string;
  next?: string;
}

export interface RateLimitInfo {
  kind: 'rate_limited';
  retryAfterSeconds: number;
  message: string;
}

/**
 * Thrown (instead of a generic Error) by the send/broadcast services when the
 * backend rate limiter answers 429, so UI can distinguish "slow down, here is
 * the exact cool-down window" from a real failure.
 */
export class RateLimitError extends Error {
  kind = 'rate_limited' as const;
  retryAfterSeconds: number;
  constructor(message: string, retryAfterSeconds: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Global "cipher entry locked" gate. WalletSend sets it when a route answers 429
 * (see `limiters.financial` in backend/src/middleware/rateLimiter.js);
 * <CipherChallengeHost/> consults it so the cipher
 * UI neither opens nor accepts input while the cool-down runs — the user's
 * explicit requirement — and a mistyped-PIN attempt can't be burned against
 * the 3-attempt budget while the real problem is rate limiting.
 */
let pinLockUntilMs = 0;
let pinLockReason = '';

export function markPinChallengeLocked(untilMs: number, reason = ''): void {
  pinLockUntilMs = untilMs;
  pinLockReason = reason;
}

export function getPinChallengeLock(): { locked: boolean; retryAfterSeconds: number; reason: string } {
  const remainingMs = pinLockUntilMs - Date.now();
  if (remainingMs <= 0) return { locked: false, retryAfterSeconds: 0, reason: '' };
  return { locked: true, retryAfterSeconds: Math.ceil(remainingMs / 1000), reason: pinLockReason };
}

class Api {
  /**
   * Task 2.5: Request deduplication cache
   * 
   * Problem: User clicks "Send" button twice → two identical requests sent
   * Solution: Track pending requests by cache key
   * 
   * Maps method + path + JSON body identity to pending promise.
   * When a duplicate request comes in, returns the same promise.
   * Non-JSON uploads are excluded because their body cannot be compared safely.
   * 
   * Example:
   * - User clicks "Get Balance" at t=0ms
   * - GET /api/wallets request starts, stored in pendingRequests
   * - User clicks "Get Balance" again at t=100ms
   * - Cache key matches, returns same promise
   * - When response arrives at t=500ms, both callers get same data
   */
  private pendingRequests = new Map<string, Promise<ApiResult<unknown>>>();

  /**
   * Generate cache key from path and request init (for deduplication)
   * 
   * Format: "METHOD:path[:JSON-body]"
   * Examples: "GET:/api/wallets", "POST:/api/tx:{...}"
   */
  private getCacheKey(path: string, init?: RequestInit): string {
    const method = (init?.method || 'GET').toUpperCase();
    // GET identity is METHOD:path. For JSON writes the body is part of the
    // operation identity too: two credential rotations to the same endpoint
    // are not interchangeable merely because both are POST /rotate.
    const bodyIdentity = typeof init?.body === 'string' ? init.body : '';
    return `${method}:${path}:${bodyIdentity}`;
  }

  /**
   * Task 2.3: Handle 401 Unauthorized by clearing token and redirecting to login
   * Task 2.4: Distinguish network errors from HTTP errors
   * Task 2.5: Check for duplicate requests and prevent concurrent duplicates
   * 
   * Returns Promise that resolves to ApiResult
   * Handles:
   * - Network errors (no connection, DNS failed, etc.)
   * - 401 Unauthorized (token invalid/expired)
   * - Other HTTP errors (4xx, 5xx)
   * - Success responses (2xx)
   */
  private async request<T>(path: string, init?: RequestInit): Promise<ApiResult<T>> {
    // Task 2.5: Check if this request is already in flight (deduplication)
    //
    // FormData bodies are excluded from this, and they must be. The key is
    // METHOD:path, which is a fine identity for a JSON read but a wrong one for
    // an upload: two different files posted to the same endpoint — a user
    // replacing their picture again while the first attempt is still in flight,
    // or an admin picking a second proof shot — are two different requests.
    // Collapsing them hands the second caller the *first* file's result, so the
    // UI confirms and displays a picture it never sent.
    const isUpload = init?.body instanceof FormData;
    const cacheKey = this.getCacheKey(path, init);
    const pending = isUpload ? undefined : (this.pendingRequests.get(cacheKey) as Promise<ApiResult<T>> | undefined);
    if (pending) {
      // Return existing promise instead of making duplicate request
      return pending;
    }

    const base = config.apiBaseUrl.replace(/\/$/, '');
    
    // Create the promise and store it before awaiting
    // This ensures the promise is in the map before it resolves
    const promise = this.performRequest<T>(path, base, init);
    if (!isUpload) this.pendingRequests.set(cacheKey, promise);

    // Remove from cache when done (success or error)
    // This allows new requests after this one completes
    promise.finally(() => {
      this.pendingRequests.delete(cacheKey);
    });

    return promise;
  }

  /**
   * Perform the actual HTTP request with comprehensive error handling
   *
   * Request flow:
   * 1. Attach X-CSRF-Token for mutating methods; send cookies via credentials: 'include'
   * 2. Perform fetch() call
   * 3. Handle network errors (fetch itself fails)
   * 4. Parse response JSON
   * 5. Handle 401 by clearing session and redirecting
   * 6. Handle a CSRF-rejected 403 by refreshing the token and retrying once
   * 7. Handle other HTTP errors (4xx, 5xx)
   * 8. Return success with parsed data
   */
  private async performRequest<T>(path: string, base: string, init?: RequestInit, isCsrfRetry = false): Promise<ApiResult<T>> {
    try {
      const method = (init?.method || 'GET').toUpperCase();
      const isFormData = init?.body instanceof FormData;
      const headers: Record<string, string> = {
        ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
        ...(init?.headers ? Object.fromEntries(Object.entries(init.headers)) : {}),
      };

      // Cookie auth is auto-attached by the browser regardless of which
      // site triggered the request — unlike a manually-set Authorization
      // header, that reintroduces CSRF risk, so every mutating request
      // must carry a token the backend can check against its secret
      // cookie (middleware/requireAuth.js's checkCsrf).
      if (MUTATING_METHODS.has(method)) {
        const csrfToken = await authService.getCsrfToken();
        if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
      }

      // Perform the fetch request
      // fetch throws if network request fails (connection refused, DNS failed, etc.)
      let res: Response;
      try {
        // `headers` must come AFTER `...init`, not before — the merged
        // `headers` above already folds in whatever `init.headers` had.
        // Spread order the other way round meant that any init object
        // carrying a `headers` key at all — even explicitly `undefined`,
        // which post()'s optional third argument now does on every call
        // that doesn't pass one — clobbered the real, merged headers with
        // `undefined`, stripping Content-Type and CSRF headers from every
        // such request. Caught by the frontend's own test suite the moment
        // it ran, not by anything downstream.
        //
        // credentials: 'include' is what makes the browser send the
        // httpOnly auth_token cookie (and the CSRF secret cookie) at all —
        // without it, cross-origin requests (frontend on :5173, backend on
        // :4000) go out cookie-less regardless of what's stored client-side.
        res = await fetch(base + path, {
          ...init,
          headers,
          credentials: 'include',
        });
      } catch (fetchError) {
        // Task 2.4: Network error (fetch failed)
        // Examples: backend unreachable, DNS failed, connection refused, timeout
        // This is different from HTTP errors (which have a Response object)
        
        // Task 6.1: Display user-friendly error and log for debugging
        // Shows toast: "Failed to fetch. Trying: GET request to /api/wallets"
        const errorMessage = fetchError instanceof Error ? fetchError.message : 'Failed to fetch';
        
        // Show user-friendly error toast with context
        handleNetworkError(errorMessage, {
          action: `${init?.method || 'GET'} request to ${path}`,
          endpoint: path,
          originalError: fetchError instanceof Error ? fetchError : new Error(String(fetchError)),
        });
        
        return { ok: false, error: errorMessage };
      }

      // Parse response JSON (may be null if not valid JSON)
      // Use .catch(() => null) to handle non-JSON responses gracefully
      const json = (await res.json().catch(() => null)) as T | null;

      // Task 2.3: Handle 401 — handle401Error() clears the token, fully resets
      // the store, and navigates via the app's hash router (see errorHandler.ts).
      if (res.status === 401) {
        // The body separates the kinds of 401 by its `code` field — the
        // machine-readable half of the contract added in
        // backend/src/middleware/requireAuth.js (handoff §4):
        // 'session_expired' means requireAuth just armed this account's
        // 15-minute sign-in cooldown, every other code (invalid_token,
        // token_revoked, unknown_user, missing_token) means no cooldown
        // exists. handle401Error mirrors the countdown only for the former.
        //
        // The legacy `error === 'session_expired'` string is accepted as well,
        // and the two are the same answer because requireAuth emits both
        // fields in that one response. Code is what a client should read — a
        // reworded message must not silently turn cooldown mirroring off — but
        // matching on code alone would make this bundle depend on a backend
        // redeploy: the live API can still be the build that answers with
        // prose only, and a user past their 30-minute session would get a
        // login form that a too-early attempt then 423s. Prefer the code, fall
        // back to the message, never invent a countdown.
        const body = json as unknown as { code?: string; error?: string; cooldownMinutes?: number; details?: unknown } | null;
        const expired = body?.code === 'session_expired'
          || (body?.code === undefined && body?.error === 'session_expired');
        // A wrong wallet secret, a mistyped email code, a bad password or a
        // replayed signature is a valid 401 from a domain handler, not an
        // expired login. Hand it back to the caller so the flow can consume its
        // strike and show the specific error; clearing the session here would
        // punish the user twice — and log them out mid-flow.
        const domainRefusal = isDomain401(body);
        if (!domainRefusal) {
          handle401Error({
            action: `accessing ${path}`,
            endpoint: path,
            sessionExpired: expired,
            cooldownMinutes: body?.cooldownMinutes,
          });
        }

        const serverCode = body?.code
          || (body?.details as { code?: string } | undefined)?.code;
        return {
          ok: false,
          code: 401,
          // Session failures keep the friendly generic text (the user is being
          // sent back to sign in anyway); a domain refusal keeps the server's
          // own sentence, which is the one the user can act on.
          error: domainRefusal
            ? (body?.error || 'This request was refused.')
            : 'Session expired. Please log in again.',
          ...(serverCode ? { serverCode } : {}),
          ...(body?.details !== undefined ? { details: body.details } : {}),
        };
      }

      // A 403 specifically caused by a stale/missing CSRF token (rather than
      // a genuine authorization failure) is transient — the secret cookie
      // backing it can rotate or not have existed yet on the very first
      // mutating request of a session. Refresh the token once and retry
      // before surfacing this as an error to the caller.
      if (res.status === 403 && !isCsrfRetry && MUTATING_METHODS.has(method)) {
        const rawError = (json as { error?: string } | null)?.error;
        if (rawError === 'invalid or missing CSRF token') {
          authService.invalidateCsrfToken();
          return this.performRequest<T>(path, base, init, true);
        }
      }

      // Task 2.4: HTTP error (status >= 400)
      // Examples: 400 Bad Request, 403 Forbidden, 404 Not Found, 500 Server Error
      // Task 6.1: Display error with context (caller decides if toast needed)
      if (!res.ok) {
        // Two real error shapes exist across the backend: a flat string
        // (`{error: "message"}`, most routes) and AppError's nested object
        // (`{error: {code, message, statusCode, ...}}`, errorHandler.js's
        // asyncHandler-wrapped routes — this is what sendController.js's
        // broadcast failures use). Extracting the raw field without
        // checking its type passed the object straight through, which
        // `new Error(...)`/string interpolation downstream coerced to the
        // literal text "[object Object]" instead of the real message —
        // confirmed live on a Send broadcast failure.
        const rawError = (json as { error?: string | { message?: string } } | null)?.error;
        const errorMessage = typeof rawError === 'string' ? rawError : rawError?.message;
        // 429: parse Retry-After (seconds form) so callers get the real
        // cool-down window instead of a failure-flavoured blob. The backend's
        // CORS config exposes the header (index.js exposedHeaders); when a
        // proxy strips it anyway, fall back to a conservative 60s.
        let rateLimit: RateLimitInfo | undefined;
        if (res.status === 429) {
          const retryAfterRaw = res.headers?.get?.('retry-after');
          const retryAfterParsed = retryAfterRaw ? Number(retryAfterRaw) : NaN;
          const retryAfterSeconds =
            Number.isFinite(retryAfterParsed) && retryAfterParsed > 0
              ? Math.ceil(retryAfterParsed)
              : 60;
          rateLimit = {
            kind: 'rate_limited',
            retryAfterSeconds,
            message: errorMessage || 'Too many requests. Please try again later.',
          };
        }
        // 403 kyc_verification_required: carry the verdict through. A refusal that
        // arrives mid-flow (the account was approved, then revoked, and this tab
        // cached the approval) has to render the server's own sentence, not the
        // generic "transaction failed" one.
        const rawKyc = (json as {
          verdict?: unknown; kycStatus?: unknown; message?: unknown; next?: unknown;
          details?: { verdict?: unknown; kycStatus?: unknown; requiresVerification?: boolean };
        } | null);
        const kyc: KycRejection | undefined = rawKyc && (
          errorMessage === 'kyc_verification_required' || rawKyc.details?.requiresVerification === true
        )
          ? {
            verdict: typeof rawKyc.verdict === 'string'
              ? rawKyc.verdict
              : typeof rawKyc.details?.verdict === 'string' ? rawKyc.details.verdict : undefined,
            kycStatus: typeof rawKyc.kycStatus === 'string'
              ? rawKyc.kycStatus
              : typeof rawKyc.details?.kycStatus === 'string' ? rawKyc.details.kycStatus : undefined,
            ...(typeof rawKyc.message === 'string' ? { message: rawKyc.message } : {}),
            ...(typeof rawKyc.next === 'string' ? { next: rawKyc.next } : {}),
          }
          : undefined;
        const errorResult = {
          ok: false,
          code: res.status,
          error: errorMessage || `HTTP ${res.status}`,
          details: (json as { details?: unknown } | null)?.details,
          ...(typeof (json as { message?: unknown } | null)?.message === 'string'
            ? { serverMessage: (json as { message: string }).message }
            : {}),
          ...((json as { code?: unknown } | null)?.code && typeof (json as { code?: unknown }).code === 'string'
            ? { serverCode: (json as { code: string }).code }
            : {}),
          ...(rateLimit ? { rateLimit } : {}),
          ...(kyc ? { kyc } : {}),
        };
        
        // Log error for debugging (don't show toast for all errors - let caller decide)
        console.warn(`[API Error] ${init?.method || 'GET'} ${path}`, {
          status: res.status,
          error: errorResult.error,
          details: errorResult.details,
        });
        
        return errorResult;
      }

      // Success response (status 2xx)
      // Return data to caller (or undefined if response body was empty)
      return { ok: true, data: json ?? undefined };
    } catch (e) {
      // Unexpected error (should be rare - most errors handled above)
      // Examples: JSON parsing error, unknown exception
      
      // Task 6.1: Log unexpected errors
      console.error('[API Unexpected Error]', { path, error: (e as Error).message });
      return { ok: false, error: (e as Error).message };
    }
  }

  /**
   * GET request helper
   *
   * Example: api.get('/api/wallets', { limit: 10 })
   * → GET /api/wallets?limit=10
   */
  get<T = unknown>(path: string, params?: Record<string, string | number>): Promise<ApiResult<T>> {
    const qs = params ? '?' + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString() : '';
    return this.request<T>(path + qs);
  }

  /**
   * POST request helper
   *
   * Example: api.post('/api/wallets', { name: 'My Wallet' })
   * → POST /api/wallets with JSON body
   */
  post<T = unknown>(path: string, body?: unknown, headers?: Record<string, string>): Promise<ApiResult<T>> {
    return this.request<T>(path, { method: 'POST', body: JSON.stringify(body ?? {}), headers });
  }

  upload<T = unknown>(path: string, formData: FormData): Promise<ApiResult<T>> {
    return this.request<T>(path, { method: 'POST', body: formData });
  }

  /** PUT request helper — same contract as post(), for REST endpoints that expect PUT (e.g. admin user/role updates). */
  put<T = unknown>(path: string, body?: unknown): Promise<ApiResult<T>> {
    return this.request<T>(path, { method: 'PUT', body: JSON.stringify(body ?? {}) });
  }

  /** PATCH request helper — same contract as post(), for REST endpoints that expect PATCH (e.g. KYC draft saves). */
  patch<T = unknown>(path: string, body?: unknown): Promise<ApiResult<T>> {
    return this.request<T>(path, { method: 'PATCH', body: JSON.stringify(body ?? {}) });
  }

  /**
   * DELETE request helper — same contract as post(), for REST endpoints that
   * expect DELETE. `body` is optional and only sent when given: express.json()
   * parses a DELETE body fine, for endpoints that carry a reason or note there
   * because it has nowhere else to go.
   */
  del<T = unknown>(path: string, body?: unknown): Promise<ApiResult<T>> {
    return this.request<T>(path, { method: 'DELETE', body: body === undefined ? undefined : JSON.stringify(body) });
  }

  /** DELETE alias — some callers prefer the full name; delegates to del(). */
  delete<T = unknown>(path: string, body?: unknown): Promise<ApiResult<T>> {
    return this.del<T>(path, body);
  }

  /**
   * Task 2.6: Mutate (transaction) helper
   *
   * POSTs to /api/tx — backend validates, signs, and broadcasts the
   * transaction to the blockchain.
   * Example: api.mutate({ type: 'send', amount: 100, asset: 'mallcoin', kind: 'debit' })
   */
  mutate<T = unknown>(tx: { type: string; amount: number; asset: string; kind: 'credit' | 'debit'; note?: string }): Promise<ApiResult<T>> {
    return this.request<T>('/api/tx', { method: 'POST', body: JSON.stringify(tx) });
  }
}

export const api = new Api();
