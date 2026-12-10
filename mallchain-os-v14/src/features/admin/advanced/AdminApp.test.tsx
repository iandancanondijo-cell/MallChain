import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import AdminApp from './AdminApp';
import { store } from '../../../store/store';

vi.mock('../../../store/store', () => ({
  store: {
    state: {
      user: {
        role: 'superadmin',
        adminCategory: null,
        name: 'Ada',
        email: 'ada@example.com',
      },
    },
    subscribe: vi.fn(() => () => {}),
  },
}));

vi.mock('../../../components/ui', () => ({ useStoreVersion: vi.fn() }));
vi.mock('../categories/CategoryPage', () => ({ default: () => <div>Category content</div> }));
vi.mock('../categories/ReportsAdmin', () => ({ default: () => <div>Reports content</div> }));
vi.mock('../categories/PlatformAdmin', () => ({ default: () => <div>Platform content</div> }));

beforeEach(() => {
  window.location.hash = '#/admin?cat=reports';
});

afterEach(() => cleanup());

describe('AdminApp shell accessibility', () => {
  test('uses the application main landmark rather than nesting another main', () => {
    const { container } = render(<AdminApp />);
    expect(container.querySelector('main')).toBeNull();
    expect(screen.getByText('Reports content')).toBeTruthy();
    expect(screen.queryByText('Skip to admin content')).toBeNull();
  });

  test('mobile navigation is a focus-trapped dialog and restores focus on close', () => {
    render(<AdminApp />);
    const opener = screen.getByLabelText('Open admin navigation');
    fireEvent.click(opener);

    const dialog = screen.getByRole('dialog', { name: 'Admin navigation' });
    const close = screen.getByRole('button', { name: 'Close admin navigation' });
    expect(close).toHaveFocus();
    expect(document.querySelector('.admin-frame')).toHaveAttribute('inert');
    expect(document.querySelector('.admin-rail:not(.admin-rail--mobile)')).toHaveAttribute('inert');

    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(within(dialog).getByRole('link', { name: 'Exit admin' })).toHaveFocus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(close).toHaveFocus();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Admin navigation' })).toBeNull();
    expect(opener).toHaveFocus();
    expect(document.querySelector('.admin-frame')).not.toHaveAttribute('inert');
  });
});
