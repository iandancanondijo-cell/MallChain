import { authService } from '../../services/auth';
import { api } from '../../services/api';
import { store } from '../../store/store';
import { isRateLimited, getRateLimitErrorMessage, resetRateLimit } from '../../services/rateLimit';
import { config } from '../../services/config';
import { peekAppIntent } from '../../services/appLinks';
import { signInWithPasskey as passkeyCeremony } from '../../services/webauthnApi';

export type Result = { ok: boolean; message?: string; /** False when registration succeeded but the verification email could not be sent. */ verificationSent?: boolean; /** Set on a 423 login_cooldown response — seconds until sign-in is allowed again. */ cooldownSeconds?: number; /** Set when the password was accepted but a second factor is still required. */ requires2fa?: boolean };
export type SignInData = { email: string; password: string; remember: boolean; /** 6-digit authenticator code or a single-use backup code. */ otp?: string };
export type SignUpData = { email: string; password: string; referral: string };

const API_BASE = `${config.apiBaseUrl}/api`;

/**
 * Turn a failed auth response body into a message a human can act on, instead
 * of surfacing the raw machine code. The backend returns:
 *   - { error: 'validation_failed', details: [{ field, message }] }  → 400
 *   - { error: 'rate_limit_exceeded', message: '…' }                 → 429
 * The previous `error.error || 'Registration failed'` showed the literal code
 * ("validation_failed"), which read like a generic failure and hid *why*
 * (e.g. "Invalid email format"). Fall back to the code only when nothing
 * friendlier is available.
 */
function describeAuthError(error: any, fallback: string): string {
  if (!error || typeof error !== 'object') return fallback;
  if (error.error === 'validation_failed' && Array.isArray(error.details) && error.details.length) {
    const msgs = error.details
      .map((d: any) => (typeof d?.message === 'string' ? d.message.replace(/^[a-zA-Z]+: /, '') : ''))
      .filter(Boolean);
    if (msgs.length) return msgs.join('. ');
  }
  // For rate limits and other structured errors, prefer the human 'message'
  // field over the 'error' code.
  if (typeof error.message === 'string' && error.message.trim()) return error.message;
  if (typeof error.error === 'string' && error.error !== 'validation_failed' && error.error !== 'rate_limit_exceeded') {
    return error.error;
  }
  return fallback;
}

type AuthUser = {
  id?: string;
  email?: string | null;
  name?: string | null;
  username?: string | null;
  avatarUrl?: string | null;
  role?: 'user' | 'admin' | 'superadmin';
  banned?: boolean;
  banReason?: string | null;
  kycLevel?: number;
  // The address the account already holds on the server (User.walletAddress).
  // Mapped into the store on sign-in so the dashboard/wallet/economy doors see
  // the linked wallet immediately instead of only after the next full reload.
  walletAddress?: string | null;
  // Set on the /api/auth/login + /api/auth/me responses when the user is a
  // category admin. null for superadmin/users. AdminApp uses it to land
  // the user directly in their category window.
  adminCategory?: 'users' | 'blockchain' | 'validator' | 'kyc' | 'mining' | 'treasury' | 'marketplace' | 'mlpts' | 'reports' | null;
};

// signIn/signUp navigate via hash change, so App's initializeAuth /me sync
// never re-runs — without this the previous session's persisted identity
// (or "Guest") stays in the TopBar until the next full page reload.
function applyAuthUser(u?: AuthUser | null) {
  if (!u) return;
  const name = u.name || u.username || u.email?.split('@')[0] || '';
  store.state.user.authed = true;
  store.state.user.id = u.id || '';
  store.state.user.email = u.email || '';
  store.state.user.name = name;
  store.state.user.username = u.username || null;
  store.state.user.avatarInitial = name[0]?.toUpperCase() || 'C';
  store.state.user.avatarUrl = u.avatarUrl || null;
  store.state.user.role = u.role || 'user';
  store.state.user.kycLevel = u.kycLevel ?? 1;
  // Only overwrite when the payload carries the field: adoptAccount() may have
  // already restored an address, and a payload without the key must not wipe it.
  if (u.walletAddress !== undefined) store.state.user.walletAddress = u.walletAddress || null;
  store.state.user.frozen = !!u.banned;
  store.state.user.frozenReason = u.banned ? (u.banReason || null) : null;
  // adminCategory is null for superadmin (sees all) and for non-admins.
  // Category admins get their category set here so AdminApp can land them
  // in the correct window on first paint.
  store.state.user.adminCategory = u.role === 'admin' ? (u.adminCategory || null) : null;
  store.commit();
}

/**
 * A session this browser cannot hold is not a signed-in user, whatever the
 * login response said. Reporting it is the difference between a fixable
 * message and the reported bug: with no `{authedUntil}` marker the router's
 * guard reads the app as never signed in, so the sign-in succeeds, the screen
 * changes, and a moment later the user is back on the public landing page with
 * no explanation.
 */
const SESSION_DID_NOT_STICK =
  'Your credentials worked, but this browser would not keep the session, so you are not signed in. '
  + 'Use a normal tab (not private/incognito) and allow cookies for this site, then sign in again.';

/** Says so, and leaves the person on the sign-in screen instead of bouncing them. */
function refuseSessionlessSignIn(): Result {
  authService.clearSession();
  return { ok: false, message: SESSION_DID_NOT_STICK };
}

/**
 * Where a finished sign-in goes.
 *
 * A scanned payment QR points at a guarded route, so this tab may have bounced
 * off it on the way here; that destination outranks the role's home page.
 * Otherwise an admin panel or a dashboard is the answer.
 */
function postAuthDestination(role: string): string {
  const intent = peekAppIntent();
  if (intent) return intent;
  return role === 'admin' || role === 'superadmin' ? '/admin' : '/';
}

/**
 * Shared tail of every successful sign-in (password or passkey): adopt the
 * returned identity, drop another account's device state, remember the session
 * lifetime, then route by role — after one /me check so KYC level is fresh.
 */
async function completeSignIn(loginBody: { user?: AuthUser; expiresAt?: number }): Promise<Result> {
  // Signing in over an account that is still live in this browser must not
  // inherit its wallet, vault or address book. Same-account re-login keeps
  // them, so a personal device doesn't lose its encrypted phrase.
  const incomingId = loginBody?.user?.id;
  if (incomingId && store.state.user.id && store.state.user.id !== incomingId) {
    store.reset();
  }
  // The wallet kept across the last sign-out belongs to exactly one account.
  // Re-adopting it here keeps a session lapse from costing the user their
  // encrypted phrase, while a different account signing in drops it instead of
  // inheriting it. Runs before applyAuthUser() so its commit persists the
  // resolved owner.
  if (incomingId) store.adoptAccount(incomingId);
  if (typeof loginBody?.expiresAt === 'number') {
    authService.setSession(loginBody.expiresAt);
  }
  applyAuthUser(loginBody?.user);

  // One destination, decided after the role is known: the role's own home page,
  // or the screen a scanned code was pointing at before sign-in got in the way.
  const role = store.state.user.role;
  const landing = postAuthDestination(role);

  // Check KYC status after login
  const meRes = await fetch(`${API_BASE}/auth/me`, { credentials: "include" });
  if (meRes.ok) {
    const meBody = await meRes.json();
    if (typeof meBody?.expiresAt === 'number') {
      authService.setSession(meBody.expiresAt);
    }
    // /me is authoritative for the linked address; adopt it here so a fresh
    // sign-in hydrates the wallet state the same way a full page load does.
    if (meBody?.user && meBody.user.walletAddress !== undefined) {
      store.state.user.walletAddress = meBody.user.walletAddress || null;
      store.commit();
    }
    // Both sources of `expiresAt` are exhausted here: the login body and /me.
    // If neither produced a marker this browser kept, every authenticated door
    // from here on will 401.
    if (!authService.isAuthenticated()) return refuseSessionlessSignIn();
    if (meBody.user?.kycLevel === 1 && role === 'user' && landing === '/') {
      // KYC not completed for regular user — dashboard shows the KYC gate modal
      window.location.hash = "#/";
      return { ok: true };
    }
    // KYC completed or admin/superadmin (they bypass KYC gate), go to the destination
    window.location.hash = '#' + landing;
  } else {
    // /me failed but login succeeded — still redirect
    if (!authService.isAuthenticated()) return refuseSessionlessSignIn();
    window.location.hash = '#' + landing;
  }
  return { ok: true };
}

export const authApi = {
  async signIn(data: SignInData): Promise<Result> {
    // Rate limit: max 3 attempts per minute per email
    const rateLimitKey = `signin_${data.email}`;
    if (isRateLimited(rateLimitKey, 3, 60000)) {
      return { ok: false, message: getRateLimitErrorMessage(rateLimitKey) };
    }

    try {
      const res = await fetch(`${API_BASE}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The backend verifies the password first and only then the second
        // factor, so a 2FA account sends the same request twice: once with no
        // otp (answered 200 { requires2fa: true }) and once with the code.
        body: JSON.stringify({ ...data, otp: data.otp?.trim() || undefined }),
        credentials: "include",
      });

      if (res.ok) {
        const loginBody = await res.json();
        if (loginBody?.requires2fa) {
          // The password was accepted; only the second factor is missing.
          // Reset the client's per-email attempt budget so correcting a
          // typo in the code is not counted as "3 attempts per minute".
          resetRateLimit(rateLimitKey);
          return { ok: false, requires2fa: true };
        }
        // Reset rate limit on success
        resetRateLimit(rateLimitKey);
        // Cooldown is over as far as the server is concerned — drop any
        // stale client-side countdown so AuthPage never shows it again after
        // a successful sign-in.
        authService.clearCooldown();

        return completeSignIn(loginBody);
      }

      const error = await res.json();
      // Session-expiry cooldown (backend middleware/sessionCooldown.js):
      // structured 423 — arm the client countdown from the server's own
      // remaining seconds and let AuthPage render the lockout card.
      if (res.status === 423 && error?.error === 'login_cooldown' && typeof error.retryAfterSeconds === 'number') {
        authService.setCooldownUntil(Date.now() + error.retryAfterSeconds * 1000);
        return { ok: false, message: error.error, cooldownSeconds: error.retryAfterSeconds };
      }
      return { ok: false, message: describeAuthError(error, "Login failed") };
    } catch (err) {
      return { ok: false, message: "Network error. Please try again." };
    }
  },

  /**
   * Sign in with a passkey. The ceremony (browser prompt → server verify) is in
   * services/webauthnApi; once a session cookie is set this runs the exact same
   * post-login steps as a password sign-in, so the redirected destination,
   * KYC gate and store reset are identical either way.
   */
  async signInWithPasskey(): Promise<Result> {
    const res = await passkeyCeremony();
    if (!res.ok) return { ok: false, message: res.message };
    authService.clearCooldown();
    return completeSignIn({ user: res.user, expiresAt: res.expiresAt });
  },

  async signUp(data: SignUpData): Promise<Result> {
    // Rate limit: max 3 attempts per minute per email
    const rateLimitKey = `signup_${data.email}`;
    if (isRateLimited(rateLimitKey, 3, 60000)) {
      return { ok: false, message: getRateLimitErrorMessage(rateLimitKey) };
    }

    try {
      const res = await fetch(`${API_BASE}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The form field is called `referral` but the backend register
        // controller reads `referralCode` (authController.recordReferral-
        // Attribution); sending `referral` left it undefined so the invite was
        // never attributed. It only records who referred this account — the
        // code and the commission arrive when the wallet connects.
        // An empty referral must be OMITTED, not sent as "" — the backend
        // schema rejected "" with "referral code is not allowed to be empty",
        // failing every signup without an invite code (live bug 2026-11-02).
        body: JSON.stringify({ email: data.email, password: data.password, referralCode: data.referral.trim() || undefined }),
        credentials: "include",
      });

      if (res.ok) {
        // Reset rate limit on success
        resetRateLimit(rateLimitKey);

        const body = await res.json();
        // A fresh account must not inherit the previous device user's store:
        // without this the dashboard mounts with the old wallet address and the
        // cipher wall offers to decrypt a mnemonic that was never theirs.
        store.reset();
        if (typeof body?.expiresAt === 'number') {
          authService.setSession(body.expiresAt);
        }
        applyAuthUser(body?.user);
        // Checked before anything else that needs the session: the verification
        // retry below is a mutating authenticated POST, so on a browser that
        // dropped the cookie it would answer 401 and the global handler would
        // log out and redirect — the account would be created, the code never
        // sent, and the person thrown back to the landing page.
        if (!authService.isAuthenticated()) return refuseSessionlessSignIn();
        // The backend now emails the signup code from register itself; this
        // call retries if that delivery failed, and the server answers
        // alreadySent inside its window so no duplicate email is produced.
        // Uses the shared client because the endpoint requires the CSRF
        // header on cookie-authenticated POSTs.
        let verificationSent = true;
        try {
          const codeRes = await api.post('/api/email-management/send-signup-code', {});
          verificationSent = codeRes.ok;
        } catch {
          verificationSent = false;
        }
        // After successful signup, go to the same place a sign-in would go: the
        // page a scanned code arrived for, else the dashboard (whose KYC gate
        // modal handles verification).
        window.location.hash = '#' + postAuthDestination(store.state.user.role);
        return { ok: true, verificationSent };
      }

      const error = await res.json();
      return { ok: false, message: describeAuthError(error, "Registration failed") };
    } catch (err) {
      return { ok: false, message: "Network error. Please try again." };
    }
  },

  async google(): Promise<Result> {
    // Start Google OAuth flow - backend will handle the redirect
    try {
      // Get any referral code from URL
      const ref = new URLSearchParams(window.location.hash.split("?")[1] || "").get("ref");
      const googleUrl = `${API_BASE}/auth/google${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`;
      
      // Redirect to Google OAuth endpoint
      window.location.href = googleUrl;
      return { ok: true };
    } catch (err) {
      return { ok: false, message: "Could not start Google login" };
    }
  },

  /**
   * Start a password reset. The backend answers with the same generic message
   * whether or not the address has an account (no account-enumeration oracle),
   * so a successful-looking response means "check your inbox", not "we found
   * you".
   */
  async requestPasswordReset(email: string): Promise<Result> {
    try {
      const res = await fetch(`${API_BASE}/auth/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
        credentials: "include",
      });
      if (res.ok) {
        return { ok: true, message: "If an account exists for that address, a reset code is on its way." };
      }
      const error = await res.json().catch(() => null);
      return { ok: false, message: describeAuthError(error, "We could not start the reset. Please try again.") };
    } catch (err) {
      return { ok: false, message: "Network error. Please try again." };
    }
  },

  /**
   * Complete a password reset with the emailed code. A wrong/expired code is a
   * 400 from the backend (never 401), so it surfaces here as a plain failure
   * and does not trip the global session-expiry handler.
   */
  async resetPassword(data: { email: string; code: string; newPassword: string }): Promise<Result> {
    try {
      const res = await fetch(`${API_BASE}/auth/reset-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: data.email.trim(),
          code: data.code.trim(),
          newPassword: data.newPassword,
        }),
        credentials: "include",
      });
      if (res.ok) {
        return { ok: true, message: "Your password has been reset. Sign in with your new password." };
      }
      const error = await res.json().catch(() => null);
      const details = error?.details;
      if (details?.code === "invalid_reset" && typeof details.attemptsRemaining === "number") {
        return {
          ok: false,
          message: `${error?.error || "That code is not correct."} ${details.attemptsRemaining} attempt${
            details.attemptsRemaining === 1 ? "" : "s"
          } left.`,
        };
      }
      return { ok: false, message: describeAuthError(error, "We could not reset your password. Please try again.") };
    } catch (err) {
      return { ok: false, message: "Network error. Please try again." };
    }
  },
};
