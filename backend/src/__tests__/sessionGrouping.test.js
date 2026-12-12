/**
 * GET /api/sessions shows one row per device, but the database keeps one row
 * per issued JWT because that is what revocation acts on. These tests pin the
 * grouping rules that bridge the two: rows from one device cookie collapse,
 * rows without a cookie are never merged on a guess, and the current device
 * comes first with its session marked.
 */
const { groupSessions } = require('../utils/sessionGrouping');

function row(overrides = {}) {
  return {
    _id: overrides._id || `id-${Math.random().toString(16).slice(2)}`,
    jti: overrides.jti || `jti-${Math.random().toString(16).slice(2)}`,
    deviceKey: 'a'.repeat(64),
    device: 'desktop',
    browser: 'Chrome',
    browserVersion: '130.0',
    os: 'Windows',
    automatedClient: false,
    ipAddress: '203.0.113.10',
    country: 'KE',
    city: null,
    loginMethod: 'password',
    mfaUsed: false,
    createdAt: new Date('2026-11-30T08:00:00Z'),
    lastActivityAt: new Date('2026-11-30T08:05:00Z'),
    expiresAt: new Date('2026-11-30T08:30:00Z'),
    isActive: true,
    ...overrides,
  };
}

describe('groupSessions', () => {
  it('collapses successive tokens from one device cookie into one device', () => {
    const deviceKey = 'b'.repeat(64);
    const rows = [
      row({ _id: 's1', jti: 'j1', deviceKey, createdAt: new Date('2026-11-30T08:00:00Z'), lastActivityAt: new Date('2026-11-30T08:05:00Z') }),
      row({ _id: 's2', jti: 'j2', deviceKey, createdAt: new Date('2026-11-30T08:10:00Z'), lastActivityAt: new Date('2026-11-30T08:20:00Z') }),
    ];

    const grouped = groupSessions(rows, { currentJti: 'j2' });

    expect(grouped.deviceCount).toBe(1);
    expect(grouped.totalSessions).toBe(2);
    expect(grouped.devices[0].sessionCount).toBe(2);
    expect(grouped.devices[0].sessions).toHaveLength(2);
    expect(grouped.devices[0].isCurrent).toBe(true);
    expect(grouped.devices[0].currentSessionId).toBe('s2');
    // The newest row describes the device (latest activity wins).
    expect(grouped.devices[0].lastActivityAt).toBe('2026-11-30T08:20:00.000Z');
    // First seen is the oldest row, not the newest.
    expect(grouped.devices[0].firstSeenAt).toBe('2026-11-30T08:00:00.000Z');
  });

  it('does not merge rows that have no device key', () => {
    const rows = [
      row({ _id: 's1', jti: 'j1', deviceKey: null }),
      row({ _id: 's2', jti: 'j2', deviceKey: null }),
    ];

    const grouped = groupSessions(rows, { currentJti: null });

    expect(grouped.deviceCount).toBe(2);
    expect(grouped.devices.every((device) => device.tracked === false)).toBe(true);
    expect(grouped.devices.every((device) => device.deviceKey === null)).toBe(true);
  });

  it('puts the current device first, then the most recently active', () => {
    const rows = [
      row({ _id: 'old', jti: 'j-old', deviceKey: 'c'.repeat(64), lastActivityAt: new Date('2026-11-30T06:00:00Z') }),
      row({ _id: 'new', jti: 'j-new', deviceKey: 'd'.repeat(64), lastActivityAt: new Date('2026-11-30T09:00:00Z') }),
      row({ _id: 'mine', jti: 'j-mine', deviceKey: 'e'.repeat(64), lastActivityAt: new Date('2026-11-30T07:00:00Z') }),
    ];

    const grouped = groupSessions(rows, { currentJti: 'j-mine' });

    expect(grouped.devices.map((device) => device.currentSessionId)).toEqual(['mine', null, null]);
    expect(grouped.devices.map((device) => device.deviceKey)).toEqual(['e'.repeat(64), 'd'.repeat(64), 'c'.repeat(64)]);
  });

  it('reports password vs 2FA evidence, including across a rotation', () => {
    const deviceKey = 'f'.repeat(64);
    const rows = [
      // The original sign-in used a second factor...
      row({ _id: 's1', jti: 'j1', deviceKey, loginMethod: 'password', mfaUsed: true }),
      // ...and the rotation inherited that claim, so the panel can still say
      // 2FA was used after the original row closed.
      row({ _id: 's2', jti: 'j2', deviceKey, loginMethod: 'refresh', mfaUsed: true }),
    ];

    const grouped = groupSessions(rows, { currentJti: 'j2' });
    const auth = grouped.devices[0].authentication;

    expect(auth.passwordSignIns).toBe(1);
    expect(auth.refreshRotations).toBe(1);
    expect(auth.twoFactorSignIns).toBe(1);
    expect(auth.usedTwoFactor).toBe(true);
  });

  it('carries the network and location of the newest session on the device', () => {
    const deviceKey = '1'.repeat(64);
    const rows = [
      row({ _id: 's1', jti: 'j1', deviceKey, ipAddress: '198.51.100.1', country: 'KE', lastActivityAt: new Date('2026-11-30T08:00:00Z') }),
      row({ _id: 's2', jti: 'j2', deviceKey, ipAddress: '198.51.100.9', country: 'UG', lastActivityAt: new Date('2026-11-30T09:00:00Z') }),
    ];

    const grouped = groupSessions(rows, { currentJti: 'j2' });

    expect(grouped.devices[0].ipAddress).toBe('198.51.100.9');
    expect(grouped.devices[0].location.country).toBe('UG');
    expect(grouped.devices[0].browser).toBe('Chrome 130.0');
  });
});
