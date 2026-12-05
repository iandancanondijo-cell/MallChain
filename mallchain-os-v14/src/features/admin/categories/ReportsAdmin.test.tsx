import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ReportsAdmin from './ReportsAdmin';
import { adminApi, type ReportRecord } from '../../../services/adminApi';
import { store } from '../../../store/store';

vi.mock('../../../services/adminApi', () => ({
  adminApi: {
    listReports: vi.fn(),
    getPresence: vi.fn(),
    submitReport: vi.fn(),
    markReportRead: vi.fn(),
    markReportActioned: vi.fn(),
  },
}));

vi.mock('../../../store/store', () => ({
  store: {
    state: {
      user: { role: 'superadmin', adminCategory: null, name: 'Ada', email: 'ada@example.com' },
    },
  },
}));

const REPORT: ReportRecord = {
  _id: 'report-1',
  fromCategory: 'kyc',
  subject: 'Synthetic review queue',
  body: 'This is a synthetic test report.',
  status: 'sent',
  createdAt: new Date().toISOString(),
};

beforeEach(() => {
  vi.clearAllMocks();
  store.state.user.role = 'superadmin';
  vi.mocked(adminApi.getPresence).mockResolvedValue({
    ok: true,
    data: { ok: true, superadminOnline: true, lastSeenAt: new Date().toISOString(), lastSeenEmail: 'ada@example.com' },
  } as never);
});

afterEach(() => cleanup());

describe('ReportsAdmin read states', () => {
  test('a pending read does not flash an empty inbox', async () => {
    let release!: (value: unknown) => void;
    vi.mocked(adminApi.listReports).mockReturnValue(
      new Promise((resolve) => { release = resolve; }) as never,
    );
    render(<ReportsAdmin />);

    expect(screen.getByText('Loading reports…')).toBeTruthy();
    expect(screen.queryByText(/No reports yet/)).toBeNull();

    await act(async () => { release({ ok: false, error: 'reports unavailable' }); });
    expect(await screen.findByText(/reports unavailable/)).toBeTruthy();
    expect(screen.queryByText(/No reports yet/)).toBeNull();
  });

  test('a presence failure is unknown, not an offline claim', async () => {
    vi.mocked(adminApi.listReports).mockResolvedValue({ ok: true, data: { reports: [REPORT] } } as never);
    vi.mocked(adminApi.getPresence).mockResolvedValue({ ok: false, error: 'presence unavailable' } as never);
    render(<ReportsAdmin />);

    expect(await screen.findByText(REPORT.subject)).toBeTruthy();
    expect(screen.getByText('Super admin presence unavailable')).toBeTruthy();
    expect(screen.getByTitle('grey · presence unavailable')).toBeTruthy();
    expect(screen.queryByText('Super admin offline')).toBeNull();
  });

  test('a failed refresh keeps previously loaded reports visible', async () => {
    vi.mocked(adminApi.listReports)
      .mockResolvedValueOnce({ ok: true, data: { reports: [REPORT] } } as never)
      .mockResolvedValueOnce({ ok: false, error: 'refresh failed' } as never);
    render(<ReportsAdmin />);
    expect(await screen.findByText(REPORT.subject)).toBeTruthy();

    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });

    expect(await screen.findByText(/refresh failed/)).toBeTruthy();
    expect(screen.getByText(REPORT.subject)).toBeTruthy();
  });

  test('a category admin does not see an empty sent list after a failed read', async () => {
    store.state.user.role = 'admin';
    vi.mocked(adminApi.listReports).mockResolvedValue({ ok: false, error: 'reports forbidden' } as never);
    render(<ReportsAdmin />);

    expect(await screen.findByText(/reports forbidden/)).toBeTruthy();
    expect(screen.queryByText(/No reports sent yet/)).toBeNull();
  });
});
