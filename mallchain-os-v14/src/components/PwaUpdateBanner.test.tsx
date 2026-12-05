import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PwaUpdateBanner } from './PwaUpdateBanner';

const state = {
  supported: true,
  installed: false,
  canInstall: false,
  updateReady: true,
  offlineReady: true,
};

vi.mock('../hooks/usePwa', () => ({ usePwaState: () => state }));
vi.mock('../services/pwa', () => ({ applyUpdate: vi.fn() }));

import { applyUpdate } from '../services/pwa';

describe('PwaUpdateBanner', () => {
  it('offers a reload and never reloads without a click', () => {
    render(<PwaUpdateBanner />);
    expect(screen.getByRole('status')).toHaveTextContent(/new version/i);
    expect(applyUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(applyUpdate).toHaveBeenCalledTimes(1);
  });

  it('can be dismissed until the next build', () => {
    render(<PwaUpdateBanner />);
    fireEvent.click(screen.getByRole('button', { name: /update later/i }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('renders nothing when there is no waiting build', () => {
    state.updateReady = false;
    render(<PwaUpdateBanner />);
    expect(screen.queryByRole('status')).toBeNull();
    state.updateReady = true;
  });
});
