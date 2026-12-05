/**
 * GET /api/sessions and POST /api/sessions/devices/:deviceKey/logout — the
 * contract the Active Sessions panel depends on.
 *
 * The panel shows one row per device; this file pins that the route serves a
 * grouped `devices` array alongside the raw per-JWT rows, and that the
 * per-device sign-out closes a whole group while still refusing the device
 * making the request (which would cut off the request that asked).
 */
const express = require('express');
const request = require('supertest');

jest.mock('../middleware/requireAuth', () => () => (req, _res, next) => {
  req.user = { _id: 'user-1' };
  req.tokenPayload = { jti: 'j-current', exp: Math.floor(Date.now() / 1000) + 1800 };
  next();
});
jest.mock('../models/session', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../services/sessionRegistry', () => ({
  recordIssuedSession: jest.fn().mockResolvedValue(null),
  endSessionByJti: jest.fn().mockResolvedValue(1),
  endDeviceSessions: jest.fn().mockResolvedValue({ closed: 1, rows: [] }),
  endOtherSessions: jest.fn().mockResolvedValue({ closed: 0, rows: [] }),
}));
jest.mock('../utils/sessionPolicy', () => ({
  effectiveSessionTtlMinutes: jest.fn().mockResolvedValue({ ttlMinutes: 30, fromUserSetting: false }),
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const Session = require('../models/session');
const { endDeviceSessions } = require('../services/sessionRegistry');

function row(overrides = {}) {
  return {
    _id: overrides._id || `db-${Math.random().toString(16).slice(2)}`,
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

function chain(rows) {
  const c = { sort: () => c, lean: () => Promise.resolve(rows) };
  return c;
}

function app() {
  const e = express();
  e.use(express.json());
  e.use('/api/sessions', require('../routes/sessions'));
  return e;
}

beforeEach(() => {
  jest.clearAllMocks();
  Session.findOne.mockReturnValue({
    lean: () => Promise.resolve(row({ _id: 'db-current', jti: 'j-current' })),
  });
});

describe('GET /api/sessions', () => {
  test('returns one grouped device for several tokens of the same browser', async () => {
    const rows = [
      row({ _id: 'db-1', jti: 'j-1', deviceKey: 'b'.repeat(64), lastActivityAt: new Date('2026-11-30T08:05:00Z') }),
      row({ _id: 'db-2', jti: 'j-current', deviceKey: 'b'.repeat(64), createdAt: new Date('2026-11-30T08:10:00Z'), lastActivityAt: new Date('2026-11-30T08:20:00Z') }),
    ];
    Session.find.mockReturnValue(chain(rows));

    const res = await request(app()).get('/api/sessions');

    expect(res.status).toBe(200);
    expect(res.body.deviceCount).toBe(1);
    expect(res.body.totalSessions).toBe(2);
    expect(res.body.devices).toHaveLength(1);
    expect(res.body.devices[0].sessionCount).toBe(2);
    expect(res.body.devices[0].isCurrent).toBe(true);
    expect(res.body.devices[0].currentSessionId).toBe('db-2');
    expect(res.body.devices[0].authentication.passwordSignIns).toBe(2);
    expect(res.body.policy.ttlMinutes).toBe(30);
    // The raw per-JWT list is still present for callers that act on one row.
    expect(res.body.sessions).toHaveLength(2);
    expect(res.body.currentSessionTracked).toBe(true);
  });
});

describe('POST /api/sessions/devices/:deviceKey/logout', () => {
  test('refuses the device making the request', async () => {
    Session.find.mockReturnValue(chain([row({ jti: 'j-current', deviceKey: 'b'.repeat(64) })]));

    const res = await request(app())
      .post(`/api/sessions/devices/${'b'.repeat(64)}/logout`);

    expect(res.status).toBe(409);
    expect(res.body.details.code).toBe('current_session_not_terminable');
    expect(endDeviceSessions).not.toHaveBeenCalled();
  });

  test('closes every session in another device group', async () => {
    Session.find.mockReturnValue(chain([
      row({ _id: 'db-x', jti: 'j-x', deviceKey: 'b'.repeat(64) }),
      row({ _id: 'db-y', jti: 'j-y', deviceKey: 'b'.repeat(64) }),
    ]));
    endDeviceSessions.mockResolvedValue({ closed: 2, rows: [] });

    const res = await request(app())
      .post(`/api/sessions/devices/${'b'.repeat(64)}/logout`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, terminated: true, sessionsClosed: 2 });
    expect(endDeviceSessions).toHaveBeenCalledWith({
      userId: 'user-1',
      deviceKey: 'b'.repeat(64),
      exceptJti: 'j-current',
    });
  });

  test('a malformed device key is a 404, not a database query', async () => {
    const res = await request(app()).post('/api/sessions/devices/not-a-key/logout');

    expect(res.status).toBe(404);
    expect(res.body.details.code).toBe('device_not_found');
    expect(Session.find).not.toHaveBeenCalled();
  });
});
