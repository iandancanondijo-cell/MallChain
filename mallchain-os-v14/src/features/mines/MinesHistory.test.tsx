import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import MinesHistory from './MinesHistory';
import { minesApi, type MinesSubmission } from '../../services/minesApi';

vi.mock('../../services/minesApi', () => ({
  minesApi: {
    mySubmissions: vi.fn(),
    appealSubmission: vi.fn(),
  },
}));

function submission(over: Partial<MinesSubmission> = {}): MinesSubmission {
  return {
    _id: 'sub-1',
    title: 'Post about Mallchain',
    status: 'rejected',
    assignment_status: 'rejected',
    reward_amount: 0,
    reward_currency: 'MLPTS',
    created_at: '2026-01-01T00:00:00.000Z',
    completed_at: '2026-01-02T00:00:00.000Z',
    rejection_note: 'Proof does not show the task',
    can_appeal: true,
    appeal_deadline: '2026-01-09T00:00:00.000Z',
    appeal: null,
    ...over,
  };
}

beforeEach(() => {
  vi.mocked(minesApi.mySubmissions).mockResolvedValue({ ok: true, data: [submission()] });
  vi.mocked(minesApi.appealSubmission).mockResolvedValue({
    ok: true,
    data: submission({
      status: 'manual_review',
      assignment_status: 'admin_review',
      appeal: { status: 'open', reason: 'The screenshot matches the task link', requestedAt: '2026-01-03T00:00:00.000Z' },
      can_appeal: false,
    }),
  });
});

afterEach(() => {
  cleanup();
});

describe('MinesHistory appeal flow', () => {
  test('submits an appeal reason and shows the reopened review state', async () => {
    render(<MinesHistory />);

    expect(await screen.findByText('Post about Mallchain')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Appeal rejection' }));
    fireEvent.change(screen.getByLabelText('Appeal reason'), {
      target: { value: 'The screenshot matches the task link' },
    });

    vi.mocked(minesApi.mySubmissions).mockResolvedValue({
      ok: true,
      data: [submission({
        status: 'manual_review',
        assignment_status: 'admin_review',
        appeal: { status: 'open', reason: 'The screenshot matches the task link', requestedAt: '2026-01-03T00:00:00.000Z' },
        can_appeal: false,
      })],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Submit appeal' }));

    await waitFor(() =>
      expect(minesApi.appealSubmission).toHaveBeenCalledWith('sub-1', 'The screenshot matches the task link')
    );
    expect(await screen.findByText('Appeal under review by an admin')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Appeal rejection' })).not.toBeInTheDocument();
  });

  test('shows the upheld outcome and hides the appeal button once decided', async () => {
    vi.mocked(minesApi.mySubmissions).mockResolvedValue({
      ok: true,
      data: [submission({
        appeal: {
          status: 'upheld',
          reason: 'The screenshot matches the task link',
          requestedAt: '2026-01-03T00:00:00.000Z',
          decisionNote: 'Proof does not match the task',
        },
        can_appeal: false,
      })],
    });

    render(<MinesHistory />);

    expect(await screen.findByText(/Appeal upheld — Proof does not match the task/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Appeal rejection' })).not.toBeInTheDocument();
  });

  test('hides the appeal button when the server says the window is closed', async () => {
    vi.mocked(minesApi.mySubmissions).mockResolvedValue({
      ok: true,
      data: [submission({ can_appeal: false, appeal_deadline: null })],
    });

    render(<MinesHistory />);

    expect(await screen.findByText('Post about Mallchain')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Appeal rejection' })).not.toBeInTheDocument();
  });
});
