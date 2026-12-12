/**
 * Turns the per-JWT Session rows the server keeps for revocation into
 * per-device groups the Active Sessions panel can actually show.
 *
 * The two views need different granularity for a reason: revocation is a
 * property of a single token (a `jti` in Redis), so one row has to exist per
 * issued JWT or "end this session" cannot name what it is ending. But a user
 * thinks in devices, and a rotation (refresh) replaces one token with another
 * on the same machine. Listing rows directly is what made one laptop appear
 * three times. Grouping is therefore display-only — every `sessions[]` entry
 * still carries the id that the per-session logout route acts on, and the
 * device-level action closes them all.
 *
 * Grouping key is the server-issued device cookie digest (`deviceKey`, see
 * utils/deviceCookie.js). Rows written before that cookie existed have no
 * key; they cannot be proven to be the same device as anything else, so each
 * stays its own group rather than being merged on a guess (User-Agent and IP
 * are shared by unrelated machines and would merge strangers).
 */
const { browserLabel } = require('./deviceInfo');

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function timeOf(value) {
  if (!value) return 0;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function groupKeyOf(row) {
  // A device key is a shared identity; without one the jti is the only thing
  // that is certainly unique per row.
  return row.deviceKey ? `device:${row.deviceKey}` : `session:${row.jti}`;
}

function isSignIn(row) {
  return row.loginMethod === 'password' || row.loginMethod === 'google';
}

function buildGroup(key, rows, currentJti) {
  // Newest activity describes the device best; keep the whole set for the
  // session list and the counts.
  const ordered = [...rows].sort((a, b) => timeOf(b.lastActivityAt) - timeOf(a.lastActivityAt));
  const newest = ordered[0];
  const first = [...rows].sort((a, b) => timeOf(a.createdAt) - timeOf(b.createdAt))[0];
  const latestExpiry = [...rows].sort((a, b) => timeOf(b.expiresAt) - timeOf(a.expiresAt))[0];
  const currentRow = rows.find((row) => row.jti && row.jti === currentJti) || null;

  const passwordSignIns = rows.filter((row) => row.loginMethod === 'password').length;
  const googleSignIns = rows.filter((row) => row.loginMethod === 'google').length;
  const refreshRotations = rows.filter((row) => row.loginMethod === 'refresh').length;
  const twoFactorSignIns = rows.filter((row) => isSignIn(row) && row.mfaUsed).length;
  // A refresh row inherits the sign-in's second-factor evidence (see
  // authController.signToken), so after a rotation the only remaining row may
  // be a 'refresh' one. The flag therefore looks at every row, while the
  // count stays limited to actual sign-ins and cannot double-count.
  const usedTwoFactor = rows.some((row) => Boolean(row.mfaUsed));

  return {
    groupKey: key,
    deviceKey: newest.deviceKey || null,
    // False for a session issued before the device cookie existed: it cannot
    // be grouped with anything, and the panel says so instead of pretending
    // it is a whole device it knows about.
    tracked: Boolean(newest.deviceKey),
    device: newest.device || 'unknown',
    browser: browserLabel(newest.browser, newest.browserVersion),
    os: newest.os || null,
    automatedClient: Boolean(newest.automatedClient),
    location: { country: newest.country || null, city: newest.city || null },
    ipAddress: newest.ipAddress || null,
    firstSeenAt: iso(first.createdAt),
    lastActivityAt: iso(newest.lastActivityAt),
    expiresAt: iso(latestExpiry.expiresAt),
    sessionCount: rows.length,
    isCurrent: Boolean(currentRow),
    currentSessionId: currentRow ? String(currentRow._id) : null,
    authentication: {
      signIns: passwordSignIns + googleSignIns,
      passwordSignIns,
      googleSignIns,
      refreshRotations,
      twoFactorSignIns,
      usedTwoFactor,
    },
    sessions: ordered.map((row) => ({
      id: String(row._id),
      startedAt: iso(row.createdAt),
      lastActivityAt: iso(row.lastActivityAt),
      expiresAt: iso(row.expiresAt),
      loginMethod: row.loginMethod || null,
      mfaUsed: Boolean(row.mfaUsed),
      ipAddress: row.ipAddress || null,
      country: row.country || null,
      isCurrent: Boolean(currentJti) && row.jti === currentJti,
    })),
  };
}

function groupSessions(rows, { currentJti = null } = {}) {
  const groups = new Map();
  for (const row of rows || []) {
    const key = groupKeyOf(row);
    const bucket = groups.get(key);
    if (bucket) bucket.push(row);
    else groups.set(key, [row]);
  }

  const devices = [...groups.entries()]
    .map(([key, bucket]) => buildGroup(key, bucket, currentJti))
    .sort((a, b) => {
      // The device in your hand comes first, then the most recently active;
      // a fixed order keeps the panel from reshuffling on every refresh.
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return timeOf(b.lastActivityAt) - timeOf(a.lastActivityAt);
    });

  return {
    devices,
    deviceCount: devices.length,
    totalSessions: (rows || []).length,
  };
}

module.exports = { groupSessions };
