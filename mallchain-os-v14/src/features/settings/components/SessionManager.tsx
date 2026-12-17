import { useCallback, useEffect, useState } from 'react';
import {
  sessionApi,
  sessionErrorCode,
  type Session,
  type SessionDevice,
  type SessionPolicy,
} from '../../../services/sessionApi';
import { EmptyState, toast, useStoreVersion } from '../../../components/ui';

/**
 * SessionManager — the devices the server says are signed in as you.
 *
 * Everything on screen comes from GET /api/sessions. The server keeps one row
 * per issued JWT (that is the unit revocation works on), but a single browser
 * rotates its token whenever it refreshes, so rendering those rows directly
 * listed one laptop two or three times. The endpoint now groups rows by the
 * server-issued device cookie and this panel renders one row per device, with
 * the session count, the network it is on, when it was first and last seen,
 * and whether the sign-in behind it used a password or a second factor.
 *
 * A device you are using is refused by the per-device sign-out route (it would
 * cut off the request that asked), so the current row offers no button.
 */
export function SessionManager() {
  useStoreVersion();
  // null = never successfully loaded (distinct from [] = loaded, nothing else
  // signed in). The old component collapsed both into "No other active
  // sessions", which made a server error look like a clean account.
  const [devices, setDevices] = useState<SessionDevice[] | null>(null);
  const [policy, setPolicy] = useState<SessionPolicy | null>(null);
  const [totalSessions, setTotalSessions] = useState(0);
  const [tracked, setTracked] = useState(true);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // groupKey of the device being signed out, or 'all' for the bulk action.
  const [terminating, setTerminating] = useState<string | null>(null);
  // Ticks so "ends in 23 min" and "active 2m ago" stay honest without a
  // refetch every half-minute.
  const [now, setNow] = useState(() => Date.now());
  // A shared account can accumulate hundreds of device rows; keep the panel
  // scannable and let long lists expand on demand.
  const [showAllOthers, setShowAllOthers] = useState(false);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await sessionApi.listSessions();
    if (res.ok && res.data) {
      // `devices` is the grouped view. The per-session array is still there for
      // older callers, so a server that has not yet been upgraded (or a cached
      // response from before the deploy) still renders something honest.
      const groups = Array.isArray(res.data.devices) && res.data.devices.length
        ? res.data.devices
        : groupsFromSessions(res.data.sessions || []);
      setDevices(groups);
      setPolicy(res.data.policy ?? null);
      setTracked(res.data.currentSessionTracked !== false);
      setTotalSessions(
        typeof res.data.totalSessions === 'number'
          ? res.data.totalSessions
          : groups.reduce((sum, group) => sum + group.sessionCount, 0)
      );
    } else {
      setDevices(null);
      setLoadError(res.error || 'Could not load your active sessions.');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const endDevice = async (device: SessionDevice) => {
    if (!device.deviceKey) return;
    const label = deviceLine(device);
    const count = device.sessionCount;
    if (!window.confirm(
      `Sign out ${label}? ${count > 1 ? `Its ${count} active sessions` : 'It'} will have to sign in again.`
    )) return;

    setTerminating(device.groupKey);
    const res = await sessionApi.logoutDevice(device.deviceKey);
    setTerminating(null);

    if (res.ok) {
      toast(
        res.data?.sessionsClosed
          ? `${label} is signed out (${res.data.sessionsClosed} session${res.data.sessionsClosed === 1 ? '' : 's'} ended).`
          : `${label} is signed out.`
      );
      loadSessions();
      return;
    }
    if (sessionErrorCode(res) === 'current_session_not_terminable') {
      toast(res.error || 'That is the device you are using now — use Sign out instead.', false);
      loadSessions();
      return;
    }
    toast(res.error || 'Could not sign out that device. Try again in a moment.', false);
  };

  const endAllOthers = async () => {
    const others = (devices || []).filter((d) => !d.isCurrent).length;
    if (!others) return;
    if (!window.confirm(`Sign out all other ${others} device${others === 1 ? '' : 's'}? Each will have to sign in again.`)) return;

    setTerminating('all');
    const res = await sessionApi.logoutAllOthers();
    setTerminating(null);

    if (res.ok) {
      const closed = res.data?.loggedOut ?? 0;
      toast(
        closed
          ? `Signed out ${closed} other session${closed === 1 ? '' : 's'}.`
          : 'No other session was still open — this list was already up to date.'
      );
      loadSessions();
      return;
    }
    toast(res.error || 'Could not sign out your other sessions. Try again in a moment.', false);
  };

  const current = devices?.find((d) => d.isCurrent) || null;
  const others = (devices || [])
    .filter((d) => !d.isCurrent)
    .sort((a, b) => (b.lastActivityAt || '').localeCompare(a.lastActivityAt || ''));
  const OTHER_PREVIEW = 5;
  const visibleOthers = showAllOthers ? others : others.slice(0, OTHER_PREVIEW);
  const hiddenOthers = others.length - visibleOthers.length;
  const deviceCount = devices?.length ?? 0;

  if (loading && devices === null) {
    return (
      <div className="card mb">
        <div className="sec-title">
          <h2>Active sessions</h2>
          <span className="sub">Checking which devices are signed in…</span>
        </div>
        {[0, 1, 2].map((i) => (
          <div key={i} className="shimmer" style={{ height: 58, borderRadius: 10, marginBottom: 10 }} />
        ))}
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="card mb">
        <div className="sec-title">
          <h2>Active sessions</h2>
        </div>
        <EmptyState
          icon="⚠️"
          title="Sessions could not be loaded"
          message={loadError}
          cta={
            <button className="btn btn-ghost btn-sm" onClick={loadSessions} disabled={loading}>
              {loading ? 'Retrying…' : 'Try again'}
            </button>
          }
        />
      </div>
    );
  }

  return (
    <div className="card mb">
      <div className="sec-title">
        <h2>Active sessions</h2>
        <span className="sub">
          {devices === null
            ? 'Not loaded'
            : `${deviceCount} device${deviceCount === 1 ? '' : 's'} · ${totalSessions} active session${totalSessions === 1 ? '' : 's'}${policy ? ` · each lasts ${policy.ttlMinutes} min` : ''}`}
        </span>
        <button
          className="sec-link"
          onClick={loadSessions}
          disabled={loading}
          title="Reload from the server"
        >
          {loading ? <span className="spin" /> : null}
          Refresh
        </button>
      </div>

      {!tracked && (
        <div
          className="tiny"
          style={{
            marginBottom: 14,
            padding: 10,
            borderRadius: 8,
            border: '1px solid var(--gold)',
            color: 'var(--txt-2)',
          }}
        >
          This sign-in predates session tracking, so it cannot be told apart from your other
          devices and per-device controls are disabled for it. Signing out and back in fixes that.
        </div>
      )}

      {current && (
        <div style={{ marginBottom: 16 }}>
          <div className="card-label" style={{ marginBottom: 8 }}>
            This device
          </div>
          <div
            style={{
              padding: 12,
              border: '1px solid var(--outline)',
              borderRadius: 10,
              backgroundColor: 'var(--surface-alt)',
            }}
          >
            <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
              <div style={{ fontSize: 18, lineHeight: '20px' }}>{deviceGlyph(current)}</div>
              <div style={{ flex: 1, minWidth: 160 }}>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{deviceLine(current)}</div>
                <div className="tiny" style={{ marginTop: 2 }}>
                  {networkLine(current)}
                </div>
                <div className="tiny" style={{ marginTop: 2 }}>
                  {sessionsLabel(current)} · {authSummary(current)}
                </div>
                <div className="tiny" style={{ marginTop: 2, color: 'var(--txt-3)' }}>
                  Last active {relativeTime(current.lastActivityAt, now)}
                  {current.firstSeenAt ? ` · first seen ${formatDateTime(current.firstSeenAt)}` : ''}
                </div>
              </div>
              <span className="chip green">In use</span>
            </div>
            {sessionList(current, now)}
            {policy?.endsAt && (() => {
              const remaining = minutesUntil(policy.endsAt, now);
              return (
                <div className="tiny" style={{ marginTop: 10, color: 'var(--txt-2)' }}>
                  Signs out automatically at {clockTime(policy.endsAt)}
                  {remaining !== null ? ` — about ${Math.abs(remaining)} min from now` : ''}
                  {remaining !== null && remaining <= 0 ? ' (this session has ended; sign in again to continue)' : ''}.
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {devices === null ? null : others.length > 0 ? (
        <div>
          <div className="card-label" style={{ marginBottom: 8 }}>
            Other devices ({others.length})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
            {visibleOthers.map((device) => (
              <div
                key={device.groupKey}
                style={{
                  padding: 12,
                  border: '1px solid var(--outline)',
                  borderRadius: 10,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <div className="row" style={{ gap: 10, flex: 1, minWidth: 200, alignItems: 'flex-start' }}>
                  <div style={{ fontSize: 18, lineHeight: '20px' }}>{deviceGlyph(device)}</div>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{deviceLine(device)}</div>
                    <div className="tiny" style={{ marginTop: 2 }}>{networkLine(device)}</div>
                    <div className="tiny" style={{ marginTop: 2 }}>
                      {sessionsLabel(device)} · {authSummary(device)}
                    </div>
                    <div className="tiny" style={{ marginTop: 2, color: 'var(--txt-3)' }}>
                      Last active {relativeTime(device.lastActivityAt, now)}
                      {device.firstSeenAt ? ` · first seen ${formatDateTime(device.firstSeenAt)}` : ''}
                    </div>
                    {device.automatedClient && (
                      <div className="tiny" style={{ marginTop: 2, color: 'var(--gold)' }}>
                        A command-line or scripted client, not a browser.
                      </div>
                    )}
                    {!device.tracked && (
                      <div className="tiny" style={{ marginTop: 2, color: 'var(--gold)' }}>
                        Recorded before device tracking — shown on its own, not grouped.
                      </div>
                    )}
                    {sessionList(device, now)}
                  </div>
                </div>
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => endDevice(device)}
                  disabled={terminating !== null || !device.tracked}
                  title={device.tracked ? 'Sign out every session on this device' : 'This session predates device tracking'}
                  style={{ whiteSpace: 'nowrap' }}
                >
                  {terminating === device.groupKey && <span className="spin" />}
                  {terminating === device.groupKey ? 'Signing out…' : 'Sign out'}
                </button>
              </div>
            ))}
          </div>

          {(hiddenOthers > 0 || (showAllOthers && others.length > OTHER_PREVIEW)) && (
            <button
              className="btn btn-ghost btn-block"
              style={{ marginBottom: 10 }}
              onClick={() => setShowAllOthers((v) => !v)}
            >
              {showAllOthers
                ? 'Show fewer devices'
                : `Show all ${others.length} other device${others.length === 1 ? '' : 's'}`}
            </button>
          )}

          <button
            className="btn btn-ghost btn-block"
            onClick={endAllOthers}
            disabled={terminating !== null || !tracked}
          >
            {terminating === 'all' && <span className="spin" />}
            {terminating === 'all'
              ? 'Signing out…'
              : `Sign out all ${others.length} other device${others.length === 1 ? '' : 's'}`}
          </button>
        </div>
      ) : (
        <div className="tiny" style={{ color: 'var(--txt-3)', textAlign: 'center', padding: '12px 0' }}>
          {devices === null ? 'Not loaded' : 'No other device is signed in to this account.'}
        </div>
      )}

      <div
        className="tiny"
        style={{
          marginTop: 14,
          padding: 10,
          backgroundColor: 'var(--surface-alt)',
          borderRadius: 8,
          color: 'var(--txt-3)',
          lineHeight: 1.5,
        }}
      >
        <strong>How long a session lasts:</strong> {policy ? `${policy.ttlMinutes} minutes from sign-in` : 'a fixed time from sign-in'},
        then it ends on its own and you sign in again.{' '}
        {policy && policy.renewsOnActivity === false
          ? 'Using the app does not extend it.'
          : 'Whether activity extends it is not reported by this server.'}{' '}
        Signing a device out here revokes its token immediately rather than waiting for that
        time — so if you do not recognise a device above, sign it out and change your password.
      </div>
    </div>
  );
}

const DEVICE_GLYPH: Record<Session['device'], string> = {
  desktop: '🖥️',
  mobile: '📱',
  tablet: '📱',
  // 'unknown' means the request stated nothing usable — showing a desktop
  // monitor for it would be a guess presented as a fact.
  unknown: '•',
};

function deviceGlyph(device: Pick<SessionDevice, 'device'>) {
  return DEVICE_GLYPH[device.device] ?? '•';
}

function deviceLine(device: Pick<SessionDevice, 'browser' | 'os'>) {
  const parts = [device.browser, device.os].filter(Boolean);
  return parts.length ? parts.join(' on ') : 'Browser not stated by the device';
}

function placeLabel(device: Pick<SessionDevice, 'location'>) {
  const city = device.location?.city;
  const country = device.location?.country;
  if (city && country) return `${city}, ${country}`;
  return country || city || null;
}

function networkLine(device: Pick<SessionDevice, 'location' | 'ipAddress' | 'automatedClient'>) {
  const bits: string[] = [];
  const place = placeLabel(device);
  bits.push(place ? `📍 ${place}` : '📍 Location not recorded');
  if (device.ipAddress) bits.push(`network ${device.ipAddress}`);
  return bits.join(' · ');
}

function sessionsLabel(device: Pick<SessionDevice, 'sessionCount'>) {
  const n = device.sessionCount;
  return `${n} active session${n === 1 ? '' : 's'}`;
}

function authSummary(device: Pick<SessionDevice, 'authentication'>) {
  const { passwordSignIns, googleSignIns, refreshRotations, twoFactorSignIns, usedTwoFactor } = device.authentication;
  const parts: string[] = [];
  if (passwordSignIns) parts.push(`${passwordSignIns} password sign-in${passwordSignIns === 1 ? '' : 's'}`);
  if (googleSignIns) parts.push(`${googleSignIns} Google sign-in${googleSignIns === 1 ? '' : 's'}`);

  let line = parts.length
    ? parts.join(' + ')
    : refreshRotations
      ? 'renewed without signing in again'
      : 'sign-in method not recorded';

  if (usedTwoFactor) {
    line += twoFactorSignIns
      ? ` · ${twoFactorSignIns} with 2FA`
      : ' · 2FA was used at sign-in';
  } else if (parts.length) {
    line += ' · no second factor';
  }
  return line;
}

function sessionList(device: SessionDevice, now: number) {
  if (device.sessionCount <= 1) return null;
  const shown = device.sessions.slice(0, 4);
  const extra = device.sessions.length - shown.length;
  return (
    <div className="tiny" style={{ marginTop: 6, color: 'var(--txt-3)', lineHeight: 1.6 }}>
      {shown.map((session, index) => (
        <div key={session.id}>
          Session {index + 1}: {session.startedAt ? `signed in ${formatDateTime(session.startedAt)}` : 'start time not recorded'}
          {session.expiresAt ? ` · ends ${clockTime(session.expiresAt)}` : ''}
          {session.lastActivityAt ? ` · active ${relativeTime(session.lastActivityAt, now)}` : ''}
        </div>
      ))}
      {extra > 0 && <div>+{extra} older session{extra === 1 ? '' : 's'}</div>}
    </div>
  );
}

function clockTime(iso: string | null | undefined) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDateTime(iso: string | null | undefined) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

function minutesUntil(iso: string | null | undefined, now: number) {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - now;
  if (Number.isNaN(ms)) return null;
  return Math.round(ms / 60000);
}

function relativeTime(iso: string | null | undefined, now: number) {
  if (!iso) return 'time not recorded';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 'unknown';
  const diffMs = now - then;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

/**
 * Fallback for a server response that predates device grouping. One session
 * per row is exactly what the old panel did; it is only used when `devices`
 * is absent, and every row is marked untracked so the per-device button stays
 * disabled rather than acting on a group that does not exist server-side.
 */
function groupsFromSessions(sessions: Session[]): SessionDevice[] {
  return sessions.map((session) => ({
    groupKey: `session:${session.id}`,
    deviceKey: null,
    tracked: false,
    device: session.device,
    browser: session.browser,
    os: session.os,
    automatedClient: session.automatedClient,
    location: session.location,
    ipAddress: session.ipAddress,
    firstSeenAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
    expiresAt: session.expiresAt,
    sessionCount: 1,
    isCurrent: session.isCurrent,
    currentSessionId: session.isCurrent ? session.id : null,
    authentication: {
      signIns: session.loginMethod === 'refresh' ? 0 : 1,
      passwordSignIns: session.loginMethod === 'password' ? 1 : 0,
      googleSignIns: session.loginMethod === 'google' ? 1 : 0,
      refreshRotations: session.loginMethod === 'refresh' ? 1 : 0,
      twoFactorSignIns: session.mfaUsed ? 1 : 0,
      usedTwoFactor: session.mfaUsed,
    },
    sessions: [{
      id: session.id,
      startedAt: session.startedAt,
      lastActivityAt: session.lastActivityAt,
      expiresAt: session.expiresAt,
      loginMethod: session.loginMethod,
      mfaUsed: session.mfaUsed,
      ipAddress: session.ipAddress,
      country: session.location?.country ?? null,
      isCurrent: session.isCurrent,
    }],
  }));
}
