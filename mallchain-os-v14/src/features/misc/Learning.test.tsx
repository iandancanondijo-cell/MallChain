import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Learning } from './MiscViews';
import { store } from '../../store/store';
import { settingsApi } from '../../services/settingsApi';

vi.mock('../../services/settingsApi', () => ({
  settingsApi: { get: vi.fn(), update: vi.fn() },
}));
vi.mock('../../services/notificationsApi', () => ({
  NOTIF_KINDS: [],
  NOTIF_KIND_LABEL: {},
}));

const get = vi.mocked(settingsApi.get);
const update = vi.mocked(settingsApi.update);

beforeEach(() => {
  store.reset();
  get.mockReset();
  update.mockReset();
  get.mockResolvedValue({ ok: true, data: { learning: { completed: [] } } } as never);
  update.mockResolvedValue({ ok: true, data: { learning: { completed: [] } } } as never);
});

afterEach(() => {
  cleanup();
});

describe('Learning progress sync', () => {
  test('signed-out progress stays on this device and does not call the API', () => {
    render(<Learning />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Mark complete' })[0]);

    expect(store.state.learning[0]).toBe(true);
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByText(/Sign in to sync progress/)).toBeTruthy();
  });

  test('signed-in progress loads from the account and saves the completed indexes', async () => {
    store.state.user.authed = true;
    store.state.user.id = 'user-1';
    get.mockResolvedValueOnce({ ok: true, data: { learning: { completed: [0, 2] } } } as never);

    render(<Learning />);

    await waitFor(() => expect(screen.getAllByRole('button', { name: '✓ Completed' })).toHaveLength(2));
    expect(screen.getByText(/synced to your account/)).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'Mark complete' })[0]);

    await waitFor(() => expect(update).toHaveBeenCalledWith({ learning: { completed: [0, 1, 2] } }));
  });
});
