import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import Particles from "./Particles";
import Ring from "./Ring";
import { authApi } from "./authApi";
import { authService } from "../../services/auth";
import { passkeysSupported } from "../../services/webauthnApi";
import { ThemeToggle } from "../../components/ThemeToggle";
import "./auth.css";

type Mode = "login" | "register";
type Errors = Record<string, string>;
type Status = { text: string; bad: boolean } | null;
type PwStrength = "weak" | "medium" | "strong";

const emailRe = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;

/**
 * Google sign-in stays hidden unless the deployment is wired end to end:
 * backend GOOGLE_CLIENT_ID/SECRET *and* the exact callback URI registered in
 * the Google Cloud console for this origin. Checked on 2026-11-30 — both
 * http://localhost:4000 and https://api.mallchain.network returned
 * redirect_uri_mismatch — so the button is off by default rather than sending
 * every visitor to a dead end. After registering the callbacks, build with
 * VITE_ENABLE_GOOGLE_SIGNIN=true.
 */
const GOOGLE_SIGNIN_ENABLED = (import.meta.env.VITE_ENABLE_GOOGLE_SIGNIN ?? "") === "true";

/**
 * Mirror of the server's register schema (backend inputValidation.js
 * schemas.auth.register): min 8 chars, at least one uppercase, one
 * lowercase and one digit. Without this the client happily submitted
 * e.g. "abcdefggh" and the user got a bare 400 "validation_failed" —
 * the exact confusing error reported on the live site 2026-11-02.
 * Returning the specific unmet rule lets the form say what to fix
 * before any request (and any rate-limit budget) is spent.
 */
function registerPasswordError(pw: string): string | null {
  if (!pw) return "Enter a password.";
  if (pw.length < 8) return "Use at least 8 characters.";
  if (pw.length > 128) return "Password is too long (max 128 characters).";
  if (!/[A-Z]/.test(pw)) return "Add at least one uppercase letter (A–Z).";
  if (!/[a-z]/.test(pw)) return "Add at least one lowercase letter (a–z).";
  if (!/\d/.test(pw)) return "Add at least one number (0–9).";
  return null;
}

function readQuery(): URLSearchParams {
  return new URLSearchParams(window.location.hash.split("?")[1] ?? "");
}

function readMode(): Mode {
  const q = readQuery();
  // A referral invite link should land the visitor on the signup tab.
  if (q.get("ref")) return "register";
  return q.get("mode") === "register" ? "register" : "login";
}

function readRef(): string {
  return readQuery().get("ref") ?? "";
}

/** Seconds remaining on the sign-in cooldown, from the persisted marker; null when not locked out. */
function readCooldownSeconds(): number | null {
  const until = authService.getCooldownUntil();
  if (until === null) return null;
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

/** mm:ss rendering for the cooldown countdown. */
function formatCountdown(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Cooldown carried in the URL by the Google OAuth redirect
 * (`#/auth?mode=login&cooldown=SECONDS`, see authController.googleCallback).
 * Persisted to the marker so a reload keeps counting down from the server's
 * value; corrected again by any 423 login_cooldown response.
 */
function adoptCooldownFromQuery(): void {
  const raw = readQuery().get("cooldown");
  if (!raw) return;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    authService.setCooldownUntil(Date.now() + Math.floor(seconds) * 1000);
  }
}

function calcPwStrength(pw: string): PwStrength | null {
  if (!pw) return null;
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) score++;
  if (/\d/.test(pw)) score++;
  if (/[^A-Za-z0-9]/.test(pw)) score++;
  if (score <= 2) return "weak";
  if (score <= 3) return "medium";
  return "strong";
}

const pwLabels: Record<PwStrength, string> = { weak: "Weak", medium: "Fair", strong: "Strong" };

/* ---------- icons ---------- */
function EmailIcon() {
  return (
    <svg className="field-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="4" width="20" height="16" rx="3" />
      <path d="M22 7l-10 6L2 7" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg className="field-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="11" width="18" height="11" rx="3" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  );
}

function TagIcon() {
  return (
    <svg className="field-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
      <circle cx="7" cy="7" r="1.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

/* ---------- small field component ---------- */
type FieldProps = {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: "text" | "email" | "password";
  placeholder?: string;
  autoComplete?: string;
  error?: string;
  icon?: ReactNode;
  footer?: ReactNode;
};

function Field({ label, value, onChange, type = "text", placeholder, autoComplete, error, icon, footer }: FieldProps) {
  const id = useId();
  const [show, setShow] = useState(false);
  const isPass = type === "password";

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="box">
        {icon}
        <input
          id={id}
          className={icon ? "with-icon" : undefined}
          type={isPass && show ? "text" : type}
          value={value}
          placeholder={placeholder}
          autoComplete={autoComplete}
          aria-invalid={!!error}
          onChange={(e) => onChange(e.target.value)}
        />
        {isPass && (
          <button
            type="button"
            className="eye"
            aria-label={show ? "Hide password" : "Show password"}
            onClick={() => setShow((s) => !s)}
          >
            <EyeIcon off={show} />
          </button>
        )}
      </div>
      {footer}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {off ? (
        <path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 4.2-1M9.9 9.9a3 3 0 0 0 4.2 4.2" />
      ) : (
        <>
          <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" />
          <circle cx="12" cy="12" r="3" />
        </>
      )}
    </svg>
  );
}

function GoogleButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="google" onClick={onClick}>
      <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.3-2.1 3.5-5.2 3.5-8.8z" />
        <path fill="#34A853" d="M12 24c3.2 0 6-1.1 7.9-2.9l-3.9-3c-1.1.7-2.5 1.2-4 1.2-3.1 0-5.7-2.1-6.6-4.9H1.4v3.1A12 12 0 0 0 12 24z" />
        <path fill="#FBBC05" d="M5.4 14.4a7.2 7.2 0 0 1 0-4.8V6.5H1.4a12 12 0 0 0 0 11z" />
        <path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.4 6.5l4 3.1C6.3 6.9 8.9 4.8 12 4.8z" />
      </svg>
      Continue with Google
    </button>
  );
}

/* ---------- page ---------- */
export default function AuthPage() {
  const [mode, setModeState] = useState<Mode>(readMode);
  const [status, setStatus] = useState<Status>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  // Password reset replaces the forms with a small two-step flow (request a
  // code, then enter code + new password) rather than routing elsewhere: the
  // reset endpoints are public, and this keeps the visitor on one page.
  const [resetOpen, setResetOpen] = useState(false);

  // Session policy (2026-11): after a 30-minute session ends the account is
  // locked out for a 15-minute cooldown. While the countdown runs, the login
  // form is replaced by a lockout card showing the REMAINING time live.
  const [cooldownSeconds, setCooldownSeconds] = useState<number | null>(() => {
    adoptCooldownFromQuery();
    return readCooldownSeconds();
  });

  useEffect(() => {
    const tick = () => setCooldownSeconds(readCooldownSeconds());
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, []);

  // sign in
  const [inEmail, setInEmail] = useState("");
  const [inPass, setInPass] = useState("");
  const [remember, setRemember] = useState(true);
  // Set when the backend accepts the password but asks for a second factor.
  // The field must take BOTH a 6-digit authenticator code and a single-use
  // backup code: a PC without a biometric sensor may hold no passkey at all,
  // and the backup codes are the only way back in from paper.
  const [requires2fa, setRequires2fa] = useState(false);
  const [otp, setOtp] = useState("");
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const supportsPasskeys = useMemo(() => passkeysSupported(), []);

  // sign up
  const [upEmail, setUpEmail] = useState("");
  const [upPass, setUpPass] = useState("");
  const [upPass2, setUpPass2] = useState("");
  const [referral, setReferral] = useState(readRef);
  const [age, setAge] = useState(false);
  const [terms, setTerms] = useState(false);

  useEffect(() => {
    const onHash = () => {
      setModeState(readMode());
      setResetOpen(false);
      const ref = readRef();
      if (ref) setReferral(ref);
      setErrors({});
      setStatus(null);
      setRequires2fa(false);
      setOtp("");
      // Google OAuth lockout redirect (#/auth?mode=login&cooldown=...) can
      // land here while the page is already mounted — adopt it.
      adoptCooldownFromQuery();
      setCooldownSeconds(readCooldownSeconds());
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const go = (m: Mode) => {
    setResetOpen(false);
    window.location.hash = `/auth?mode=${m}`;
  };

  const fail = (text: string) => setStatus({ text, bad: true });
  const done = (text: string) => setStatus({ text, bad: false });

  async function onSignIn(e: FormEvent) {
    e.preventDefault();
    setStatus(null);

    const next: Errors = {};
    if (!emailRe.test(inEmail.trim())) next.email = "Enter a valid email address.";
    if (!inPass) next.password = "Enter your password.";
    if (requires2fa && !otp.trim()) next.otp = "Enter an authenticator code or a backup code.";
    setErrors(next);
    if (Object.keys(next).length) return;

    setBusy(true);
    try {
      const r = await authApi.signIn({
        email: inEmail.trim(),
        password: inPass,
        remember,
        otp: requires2fa ? otp.trim() : undefined,
      });
      if (r.requires2fa) {
        // Password accepted; the account has 2FA enabled. Reveal the code
        // field and send the next submit with the second factor attached.
        setRequires2fa(true);
        setOtp("");
        setStatus({ text: "One more step: enter your authenticator code or a backup code.", bad: false });
      } else if (r.cooldownSeconds && r.cooldownSeconds > 0) {
        // Structured 423 login_cooldown — the countdown card takes over from
        // the generic error line, showing the server's remaining time.
        setCooldownSeconds(Math.ceil(r.cooldownSeconds));
      } else if (!r.ok) {
        fail(r.message ?? "Email or password is incorrect. Check them and try again.");
      } else {
        done("Signed in. Welcome back.");
      }
    } catch {
      fail("We could not reach the network. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function onPasskeySignIn() {
    setStatus(null);
    setPasskeyBusy(true);
    try {
      const r = await authApi.signInWithPasskey();
      if (!r.ok) {
        fail(r.message ?? "That passkey could not be used. Try your password instead.");
      } else {
        done("Signed in. Welcome back.");
      }
    } catch {
      fail("We could not complete passkey sign-in. Try again or use your password.");
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function onSignUp(e: FormEvent) {
    e.preventDefault();
    setStatus(null);

    const next: Errors = {};
    if (!emailRe.test(upEmail.trim())) next.email = "Enter a valid email address (e.g. you@example.com).";
    const pwErr = registerPasswordError(upPass);
    if (pwErr) next.password = pwErr;
    if (!upPass2 || upPass !== upPass2) next.confirm = "The passwords do not match.";
    if (!age || !terms) next.checks = "Confirm your age and accept the Terms and Privacy Policy to continue.";
    setErrors(next);
    if (Object.keys(next).length) return;

    setBusy(true);
    try {
      const r = await authApi.signUp({ email: upEmail.trim(), password: upPass, referral: referral.trim() });
      if (!r.ok) {
        fail(r.message ?? "We could not create the account. Try again.");
      } else if (r.verificationSent === false) {
        fail("Account created, but we could not send the verification email. Open Settings → Email to resend it.");
      } else {
        done("Account created. Check your email for the verification code, then continue to identity verification.");
      }
    } catch {
      fail("We could not reach the network. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  const isLogin = mode === "login";
  const pwStrength = useMemo(() => calcPwStrength(upPass), [upPass]);

  return (
    <div className="auth-root">
      <div className="auth-ambient" aria-hidden="true">
        <div className="blob a" />
        <div className="blob b" />
      </div>
      <Particles />
      <Ring />
      <div className="vignette" />

      <div className="auth-brand">
        <a className="logo" href="#/landing">
          <img src="/mallchain.svg" alt="" width={28} height={28} />
          Mallchain
        </a>
        <ThemeToggle />
      </div>

      <div className="tag">
        <p>An open network you can use, create on, and learn from.</p>
        <div className="pills">
          <span>
            <b style={{ background: "#FFC83D" }} />
            Buy it
          </span>
          <span>
            <b style={{ background: "#FF4A3D" }} />
            Sell it
          </span>
          <span>
            <b style={{ background: "#7d95ff" }} />
            Build it
          </span>
          <span>
            <b style={{ background: "#5CF2C0" }} />
            Study it
          </span>
        </div>
      </div>

      <main className="card">
        {resetOpen ? (
          <ResetPassword initialEmail={inEmail} onClose={() => setResetOpen(false)} />
        ) : (
          <>
        <div className="switch" role="tablist" aria-label="Account">
          <button
            type="button"
            role="tab"
            aria-selected={isLogin}
            className={`switch-icon switch-login ${isLogin ? 'active' : ''}`}
            onClick={() => go("login")}
            aria-label="Sign in"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/>
              <polyline points="10 17 15 12 10 7"/>
              <line x1="15" y1="12" x2="3" y2="12"/>
            </svg>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!isLogin}
            className={`switch-icon switch-signup ${!isLogin ? 'active' : ''}`}
            onClick={() => go("register")}
            aria-label="Create account"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
              <circle cx="8.5" cy="7" r="4"/>
              <line x1="20" y1="8" x2="20" y2="14"/>
              <line x1="23" y1="11" x2="17" y2="11"/>
            </svg>
          </button>
        </div>

        {isLogin && cooldownSeconds !== null ? (
          <CooldownCard seconds={cooldownSeconds} />
        ) : isLogin ? (
          <form onSubmit={onSignIn} noValidate>
            <Heading a="Welcome" b="back." sub="Sign in to your commerce hub." />

            <Field
              label="Email address"
              type="email"
              value={inEmail}
              onChange={(v) => {
                setInEmail(v);
                // A different account means a different second factor.
                if (requires2fa) { setRequires2fa(false); setOtp(""); }
              }}
              placeholder="you@example.com"
              autoComplete="email"
              error={errors.email}
              icon={<EmailIcon />}
            />

            <Field
              label="Password"
              type="password"
              value={inPass}
              onChange={(v) => {
                setInPass(v);
                if (requires2fa) { setRequires2fa(false); setOtp(""); }
              }}
              placeholder="Your password"
              autoComplete="current-password"
              error={errors.password}
              icon={<LockIcon />}
            />

            {requires2fa && (
              <>
                <Field
                  label="Two-factor code"
                  value={otp}
                  onChange={setOtp}
                  placeholder="123456 or a backup code"
                  autoComplete="one-time-code"
                  error={errors.otp}
                />
                <p className="hint">
                  Enter the 6-digit code from your authenticator app, or one of your backup codes
                  (lower-case letters and numbers) if this device has no authenticator or passkey.
                </p>
              </>
            )}

            <div className="row">
              <label className="chk">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                Keep me signed in on this device until the 30-minute session ends
              </label>
              <a
                href="#/auth?mode=login"
                onClick={(e) => {
                  e.preventDefault();
                  setStatus(null);
                  setResetOpen(true);
                }}
              >
                Forgot password?
              </a>
            </div>

            <button className="go" type="submit" disabled={busy}>
              {busy ? "Please wait" : requires2fa ? "Verify and sign in" : "Sign in"}
            </button>

            {supportsPasskeys && (
              <button type="button" className="google" onClick={onPasskeySignIn} disabled={passkeyBusy || busy}>
                {passkeyBusy ? "Waiting for your device…" : "Sign in with a passkey"}
              </button>
            )}

            {GOOGLE_SIGNIN_ENABLED && <GoogleButton onClick={() => authApi.google()} />}

            <p className="alt">
              New to Mallchain? <a href="#/auth?mode=register">Create an account</a>
            </p>          </form>
        ) : (
          <form className="up" onSubmit={onSignUp} noValidate>
            <Heading a="Create your" b="account." sub="Start your journey on the decentralized web." />

            <div className="steps" aria-hidden="true">
              {Array.from({ length: 7 }, (_, i) => (
                <i key={i} />
              ))}
            </div>

            <p className="hint">
              Step 1 of 7. Verifying your identity takes about five minutes. You will need a valid government ID and a camera or photo of yourself.
            </p>

            <Field
              label="Email address"
              type="email"
              value={upEmail}
              onChange={setUpEmail}
              placeholder="you@example.com"
              autoComplete="email"
              error={errors.email}
              icon={<EmailIcon />}
            />

            <Field
              label="Password"
              type="password"
              value={upPass}
              onChange={setUpPass}
              placeholder="Min 8 chars: A-Z, a-z, 0-9"
              autoComplete="new-password"
              error={errors.password}
              icon={<LockIcon />}
              footer={pwStrength && (
                <>
                  <div className="pw-strength">
                    <div className={`pw-bar ${pwStrength}`} />
                    <div className={`pw-bar ${pwStrength === "medium" || pwStrength === "strong" ? pwStrength : ""}`} />
                    <div className={`pw-bar ${pwStrength}`} />
                  </div>
                  <div className={`pw-label ${pwStrength}`}>{pwLabels[pwStrength]}</div>
                </>
              )}
            />

            <Field
              label="Confirm password"
              type="password"
              value={upPass2}
              onChange={setUpPass2}
              placeholder="Repeat your password"
              autoComplete="new-password"
              error={errors.confirm}
              icon={<LockIcon />}
            />

            <Field
              label="Referral code (optional)"
              value={referral}
              onChange={setReferral}
              placeholder="MALL-XXXXXXXX"
              autoComplete="off"
              icon={<TagIcon />}
            />

            <div className="field">
              <label className="chk chkcard">
                <input type="checkbox" checked={age} onChange={(e) => setAge(e.target.checked)} />I confirm I am at least 18 years old
              </label>
              <label className="chk chkcard">
                <input type="checkbox" checked={terms} onChange={(e) => setTerms(e.target.checked)} />I agree to the Terms of Service and Privacy Policy
              </label>
              {errors.checks && (
                <p className="err" role="alert">
                  {errors.checks}
                </p>
              )}
            </div>

            <button className="go" type="submit" disabled={busy}>
              {busy ? "Please wait" : "Continue"}
            </button>

            {GOOGLE_SIGNIN_ENABLED && <GoogleButton onClick={() => authApi.google()} />}

            <p className="alt">
              Already have an account? <a href="#/auth?mode=login">Sign in</a>
            </p>
          </form>
        )}

        {status && (
          <p className={`status${status.bad ? " bad" : ""}`} role="status">
            {status.text}
          </p>
        )}
          </>
        )}
      </main>
    </div>
  );
}

function Heading({ a, b, sub }: { a: string; b: ReactNode; sub: string }) {
  return (
    <div>
      <h1>
        {a} <em>{b}</em>
      </h1>
      <p className="sub">{sub}</p>
    </div>
  );
}

/**
 * Post-expiry lockout card (session policy: 30-minute session → 15-minute
 * sign-in cooldown). Re-renders every second from AuthPage's countdown timer
 * so the user always sees the REMAINING time; the sign-in form returns
 * automatically when it reaches zero.
 */
function CooldownCard({ seconds }: { seconds: number }) {
  return (
    <div className="cooldown-card" role="alert" aria-live="polite" style={{ textAlign: "center", padding: "2.5rem 0.5rem" }}>
      <Heading a="Security" b="cooldown." sub="For platform security your session ended. You can sign in again in" />
      <p style={{ fontSize: "2rem", fontWeight: 700, margin: "1rem 0", fontVariantNumeric: "tabular-nums" }}>
        {formatCountdown(seconds)}
      </p>
      <p className="hint">Signing in resumes automatically when the countdown reaches zero. New account creation is unaffected.</p>
    </div>
  );
}

/**
 * Two-step password reset, in place of the sign-in/up forms.
 *
 * Step 1 asks only for the email, and the server answers with a generic
 * "if an account exists…" message, so this screen cannot be used to find out
 * which addresses are registered. Step 2 collects the 6-digit code plus the
 * new password; the code expires after 15 minutes and allows 5 attempts.
 */
function ResetPassword({ initialEmail, onClose }: { initialEmail: string; onClose: () => void }) {
  const [stage, setStage] = useState<"request" | "code">("request");
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<Status>(null);
  const [busy, setBusy] = useState(false);
  const pwStrength = useMemo(() => calcPwStrength(pw), [pw]);

  async function onRequest(e: FormEvent) {
    e.preventDefault();
    setStatus(null);
    const next: Record<string, string> = {};
    if (!emailRe.test(email.trim())) next.email = "Enter a valid email address.";
    setErrors(next);
    if (Object.keys(next).length) return;

    setBusy(true);
    try {
      const r = await authApi.requestPasswordReset(email.trim());
      if (!r.ok) {
        setStatus({ text: r.message ?? "We could not start the reset. Please try again.", bad: true });
      } else {
        setStage("code");
        setStatus({ text: "Check your email for a 6-digit reset code. It expires in 15 minutes.", bad: false });
      }
    } catch {
      setStatus({ text: "We could not reach the network. Check your connection and try again.", bad: true });
    } finally {
      setBusy(false);
    }
  }

  async function onReset(e: FormEvent) {
    e.preventDefault();
    setStatus(null);
    const next: Record<string, string> = {};
    if (!/^\d{6}$/.test(code.trim())) next.code = "Enter the 6-digit code from your email.";
    const pwErr = registerPasswordError(pw);
    if (pwErr) next.password = pwErr;
    if (!pw2 || pw !== pw2) next.confirm = "The passwords do not match.";
    setErrors(next);
    if (Object.keys(next).length) return;

    setBusy(true);
    try {
      const r = await authApi.resetPassword({ email: email.trim(), code: code.trim(), newPassword: pw });
      if (!r.ok) {
        setStatus({ text: r.message ?? "That code was not accepted.", bad: true });
      } else {
        setStatus({ text: "Your password has been reset. Sign in with your new password.", bad: false });
        window.setTimeout(() => {
          onClose();
          window.location.hash = "/auth?mode=login";
        }, 1400);
      }
    } catch {
      setStatus({ text: "We could not reach the network. Check your connection and try again.", bad: true });
    } finally {
      setBusy(false);
    }
  }

  if (stage === "request") {
    return (
      <>
        <Heading a="Reset your" b="password." sub="Enter the email on your account and we will send a 6-digit reset code." />
        <form onSubmit={onRequest} noValidate>
          <Field
            label="Email address"
            type="email"
            value={email}
            onChange={setEmail}
            placeholder="you@example.com"
            autoComplete="email"
            error={errors.email}
            icon={<EmailIcon />}
          />
          <button className="go" type="submit" disabled={busy}>
            {busy ? "Sending…" : "Send reset code"}
          </button>
          <p className="alt">
            <a
              href="#/auth?mode=login"
              onClick={(e) => {
                e.preventDefault();
                onClose();
              }}
            >
              Back to sign in
            </a>
          </p>
        </form>
        {status && (
          <p className={`status${status.bad ? " bad" : ""}`} role="status">
            {status.text}
          </p>
        )}
      </>
    );
  }

  return (
    <>
      <Heading a="Choose a" b="new password." sub="Enter the code we emailed you and pick a new password." />
      <form onSubmit={onReset} noValidate>
        <Field
          label="6-digit code"
          value={code}
          onChange={setCode}
          placeholder="123456"
          autoComplete="one-time-code"
          error={errors.code}
        />
        <Field
          label="New password"
          type="password"
          value={pw}
          onChange={setPw}
          placeholder="Min 8 chars: A-Z, a-z, 0-9"
          autoComplete="new-password"
          error={errors.password}
          icon={<LockIcon />}
          footer={
            pwStrength && (
              <>
                <div className="pw-strength">
                  <div className={`pw-bar ${pwStrength}`} />
                  <div className={`pw-bar ${pwStrength === "medium" || pwStrength === "strong" ? pwStrength : ""}`} />
                  <div className={`pw-bar ${pwStrength}`} />
                </div>
                <div className={`pw-label ${pwStrength}`}>{pwLabels[pwStrength]}</div>
              </>
            )
          }
        />
        <Field
          label="Confirm new password"
          type="password"
          value={pw2}
          onChange={setPw2}
          placeholder="Repeat your new password"
          autoComplete="new-password"
          error={errors.confirm}
          icon={<LockIcon />}
        />
        <button className="go" type="submit" disabled={busy}>
          {busy ? "Resetting…" : "Reset password"}
        </button>
        <button
          type="button"
          className="google"
          onClick={() => {
            setStage("request");
            setStatus(null);
            setCode("");
          }}
          disabled={busy}
        >
          Send a new code
        </button>
        <p className="alt">
          <a
            href="#/auth?mode=login"
            onClick={(e) => {
              e.preventDefault();
              onClose();
            }}
          >
            Back to sign in
          </a>
        </p>
      </form>
      {status && (
        <p className={`status${status.bad ? " bad" : ""}`} role="status">
          {status.text}
        </p>
      )}
    </>
  );
}
