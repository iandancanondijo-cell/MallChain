import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SessionManager } from './SessionManager';
import { sessionApi, type SessionDevice, type SessionListResponse } from '../../../services/sessionApi';

vi.mock('../../../services/sessionApi', () => ({
  sessionApi: {
    listSessions: vi.fn(),
    logoutDevice: vi.fn(),
    logoutAllOthers: vi.fn(),
    logoutSession: vi.fn(),
  },
  sessionErrorCode: () => null,
}));

const mockedApi = vi.mocked(sessionApi);

function device(overrides: Partial<SessionDevice> = {}): SessionDevice {
  return {
    groupKey: `device:${'a'.repeat(64)}`,
    deviceKey: 'a'.repeat(64),
    tracked: true,
    device: 'desktop',
    browser: 'Safari 18.0',
    os: 'macOS',
    automatedClient: false,
    location: { country: 'KE', city: null },
    ipAddress: '203.0.113.10',
    firstSeenAt: '2026-11-30T08:00:00.000Z',
    lastActivityAt: '2026-11-30T09:00:00.000Z',
    expiresAt: '2026-11-30T09:30:00.000Z',
    sessionCount: 1,
    isCurrent: false,
    currentSessionId: null,
    authentication: {
      signIns: 1,
      passwordSignIns: 1,
      googleSignIns: 0,
      refreshRotations: 0,
      twoFactorSignIns: 0,
      usedTwoFactor: false,
    },
    sessions: [
      {
        id: 'session-1',
        startedAt: '2026-11-30T08:00:00.000Z',
        lastActivityAt: '2026-11-30T09:00:00.000Z',
        expiresAt: '2026-11-30T09:30:00.000Z',
        loginMethod: 'password',
        mfaUsed: false,
        ipAddress: '203.0.113.10',
        country: 'KE',
        isCurrent: false,
      },
    ],
    ...overrides,
  };
}

function response(overrides: Partial<SessionListResponse> = {}): SessionListResponse {
  const devices = overrides.devices || [];
  return {
    devices,
    sessions: [],
    deviceCount: devices.length,
    totalSessions: devices.reduce((sum, d) => sum + d.sessionCount, 0),
    policy: { ttlMinutes: 30, renewsOnActivity: false, endsAt: '2026-11-30T09:30:00.000Z' },
    currentSessionTracked: true,
    ...overrides,
  };
}

const confirmMock = vi.fn(() => true);

describe('SessionManager (grouped devices)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // This DOM environment does not implement window.confirm; the panel only
    // reads it synchronously, so a plain function stands in.
    (window as unknown as { confirm: typeof confirmMock }).confirm = confirmMock;
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { confirm?: typeof confirmMock }).confirm;
    vi.restoreAllMocks();
  });

  test('shows one row per device with session count and sign-in evidence', async () => {
    mockedApi.listSessions.mockResolvedValue({
      ok: true,
      status: 200,
      data: response({
        devices: [
          device({
            groupKey: 'device:mine',
            deviceKey: 'c'.repeat(64),
            browser: 'Safari 18.0',
            os: 'macOS',
            isCurrent: true,
            currentSessionId: 'current-1',
            sessionCount: 1,
            sessions: [
              {
                id: 'current-1',
                startedAt: '2026-11-30T09:00:00.000Z',
                lastActivityAt: '2026-11-30T09:20:00.000Z',
                expiresAt: '2026-11-30T09:30:00.000Z',
                loginMethod: 'password',
                mfaUsed: true,
                ipAddress: '203.0.113.10',
                country: 'KE',
                isCurrent: true,
              },
            ],
            authentication: {
              signIns: 1,
              passwordSignIns: 1,
              googleSignIns: 0,
              refreshRotations: 0,
              twoFactorSignIns: 1,
              usedTwoFactor: true,
            },
          }),
          device({
            groupKey: 'device:laptop',
            deviceKey: 'b'.repeat(64),
            browser: 'Chrome 130.0',
            os: 'Windows',
            sessionCount: 3,
            authentication: {
              signIns: 2,
              passwordSignIns: 2,
              googleSignIns: 0,
              refreshRotations: 1,
              twoFactorSignIns: 1,
              usedTwoFactor: true,
            },
          }),
        ],
      }),
    } as never);

    render(<SessionManager />);

    // Three tokens on one laptop are one device row, not three rows.
    expect(await screen.findByText(/2 devices · 4 active sessions/)).toBeTruthy();
    expect(screen.getByText('This device')).toBeTruthy();
    expect(screen.getByText('Other devices (1)')).toBeTruthy();
    expect(screen.getByText('Chrome 130.0 on Windows')).toBeTruthy();
    expect(screen.getByText(/3 active sessions · 2 password sign-ins · 1 with 2FA/)).toBeTruthy();
  });

  test('signs a whole device out through the grouped route', async () => {
    mockedApi.listSessions.mockResolvedValue({
      ok: true,
      status: 200,
      data: response({
        devices: [
          device({ deviceKey: 'c'.repeat(64), groupKey: 'device:mine', isCurrent: true, currentSessionId: 'current-1' }),
          device({ deviceKey: 'b'.repeat(64), groupKey: 'device:laptop', sessionCount: 2 }),
        ],
      }),
    } as never);
    mockedApi.logoutDevice.mockResolvedValue({
      ok: true,
      status: 200,
      data: { ok: true, terminated: true, sessionsClosed: 2 },
    } as never);

    render(<SessionManager />);

    const signOut = await screen.findByRole('button', { name: 'Sign out' });
    fireEvent.click(signOut);

    await waitFor(() => expect(mockedApi.logoutDevice).toHaveBeenCalledWith('b'.repeat(64)));
    expect(confirmMock).toHaveBeenCalled();
  });

  test('falls back to ungrouped rows when the server does not group', async () => {
    mockedApi.listSessions.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        ...response(),
        devices: undefined,
        sessions: [
          {
            id: 'legacy-1',
            device: 'desktop',
            browser: 'Chrome',
            os: 'Windows',
            automatedClient: false,
            loginMethod: 'password',
            mfaUsed: false,
            location: { country: null, city: null },
            ipAddress: null,
            startedAt: '2026-11-30T08:00:00.000Z',
            lastActivityAt: '2026-11-30T08:05:00.000Z',
            expiresAt: '2026-11-30T08:30:00.000Z',
            isCurrent: true,
          },
        ],
        totalSessions: 1,
      } as never,
    });

    render(<SessionManager />);

    expect(await screen.findByText('This device')).toBeTruthy();
    // A row that cannot be grouped offers no per-device button rather than
    // acting on a group the server does not have.
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });
});
