import { api, type ApiResult } from './api';

/**
 * Mirrors backend/src/routes/sessions.js. Every field is what the server
 * actually recorded for that session; null means it was never stated by the
 * request (there is no GeoIP lookup wired up, and the token does not carry a
 * login method), NOT "unknown place" or "unknown device".
 */
export interface Session {
  id: string;
  device: 'desktop' | 'mobile' | 'tablet' | 'unknown';
  browser: string | null;
  os: string | null;
  automatedClient: boolean;
  loginMethod: string | null;
  mfaUsed: boolean;
  location: { country: string | null; city: string | null };
  ipAddress: string | null;
  startedAt: string;
  lastActivityAt: string;
  expiresAt: string;
  isCurrent: boolean;
}

/** One issued JWT inside a device group. `id` is what a per-session route acts on. */
export interface SessionSignIn {
  id: string;
  startedAt: string | null;
  lastActivityAt: string | null;
  expiresAt: string | null;
  loginMethod: string | null;
  mfaUsed: boolean;
  ipAddress: string | null;
  country: string | null;
  isCurrent: boolean;
}

/**
 * One physical browser, however many times its token has rotated. `deviceKey`
 * is the SHA-256 digest the server issued in its device cookie — an opaque
 * label, not a credential. `null` for a session that predates that cookie,
 * which is shown on its own rather than merged on a guess.
 */
export interface SessionDevice {
  groupKey: string;
  deviceKey: string | null;
  tracked: boolean;
  device: Session['device'];
  browser: string | null;
  os: string | null;
  automatedClient: boolean;
  location: { country: string | null; city: string | null };
  ipAddress: string | null;
  firstSeenAt: string | null;
  lastActivityAt: string | null;
  expiresAt: string | null;
  sessionCount: number;
  isCurrent: boolean;
  currentSessionId: string | null;
  authentication: {
    signIns: number;
    passwordSignIns: number;
    googleSignIns: number;
    refreshRotations: number;
    twoFactorSignIns: number;
    usedTwoFactor: boolean;
  };
  sessions: SessionSignIn[];
}

export interface SessionPolicy {
  /** Minutes a session lasts from sign-in — read from the server, never hardcoded here. */
  ttlMinutes: number;
  /** Sessions end at a fixed time; being active does not push it back. */
  renewsOnActivity: boolean;
  endsAt: string | null;
}

export interface SessionListResponse {
  /** One row per device — what the panel renders. */
  devices: SessionDevice[];
  /** Raw per-JWT rows, kept for callers that act on a single session. */
  sessions: Session[];
  deviceCount: number;
  totalSessions: number;
  policy: SessionPolicy;
  /** False when this token predates session tracking and so has no row. */
  currentSessionTracked: boolean;
}

export interface SessionVerification {
  ok: boolean;
  active: boolean;
  tracked: boolean;
  expiresAt: string | null;
  reason?: string;
}

export type ErrorCode = 'session_not_found' | 'device_not_found' | 'current_session_not_terminable' | 'current_session_untracked' | string;

/** The stable `details.code` a failed sessions call came back with. */
export function sessionErrorCode(res: ApiResult): string | null {
  const details = res.details as { code?: string } | undefined;
  return details?.code ?? null;
}

export const sessionApi = {
  /** Every device the server still considers live for this account, one row each. */
  async listSessions() {
    return api.get<SessionListResponse>('/api/sessions');
  },

  /**
   * End one session by its id. The backend also revokes that session's token
   * (Redis denylist), so the other device is signed out rather than merely
   * removed from this list.
   */
  async logoutSession(sessionId: string) {
    return api.post<{ ok: boolean; terminated: boolean; id: string }>(
      `/api/sessions/${sessionId}/logout`
    );
  },

  /**
   * End every token that belongs to one device. Preferred over logoutSession
   * for a grouped row: a device that rotated once holds more than one token,
   * and revoking only the newest would leave the older one usable.
   */
  async logoutDevice(deviceKey: string) {
    return api.post<{ ok: boolean; terminated: boolean; sessionsClosed: number }>(
      `/api/sessions/devices/${encodeURIComponent(deviceKey)}/logout`
    );
  },

  /** End every session except the one making this request. */
  async logoutAllOthers() {
    return api.post<{ ok: boolean; loggedOut: number }>('/api/sessions/logout-all-others');
  },

  /**
   * Ask the server whether THIS session is still live and when it ends.
   * Replaces verifySession(sessionId), which let any caller stamp any other
   * user's session as active.
   */
  async verifyCurrentSession() {
    return api.post<SessionVerification>('/api/sessions/verify-current');
  },
};
