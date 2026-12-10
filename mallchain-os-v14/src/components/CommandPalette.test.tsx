import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import CommandPalette from './CommandPalette';
import { store } from '../store/store';

describe('CommandPalette', () => {
  beforeEach(() => {
    store.state.user.role = 'user';
  });

  afterEach(() => {
    cleanup();
  });

  it('offers off-chain contract records without advertising deployment', () => {
    const navigate = vi.fn();
    render(<CommandPalette navigate={navigate} />);
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });

    expect(screen.queryByRole('option', { name: /deploy contract/i })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /contract records/i }));

    expect(navigate).toHaveBeenCalledWith('/contracts');
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull();
  });
});
