import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Sidebar from './Sidebar';
import { store } from '../store/store';

const mediaListeners = new Set<(event: MediaQueryListEvent) => void>();
let restoreRects: (() => void) | undefined;

function installMatchMedia(): void {
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query.includes('min-width: 768px'),
    media: query,
    onchange: null,
    addEventListener: (_name: string, listener: (event: MediaQueryListEvent) => void) => mediaListeners.add(listener),
    removeEventListener: (_name: string, listener: (event: MediaQueryListEvent) => void) => mediaListeners.delete(listener),
    addListener: (listener: (event: MediaQueryListEvent) => void) => mediaListeners.add(listener),
    removeListener: (listener: (event: MediaQueryListEvent) => void) => mediaListeners.delete(listener),
    dispatchEvent: () => true,
  })));
}

describe('Sidebar mobile drawer', () => {
  beforeEach(() => {
    localStorage.clear();
    store.reset();
    mediaListeners.clear();
    installMatchMedia();
    // happy-dom has no layout. Supply the visibility signal the focus trap uses.
    const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function () {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    });
    restoreRects = () => rects.mockRestore();
  });

  afterEach(() => {
    cleanup();
    restoreRects?.();
    restoreRects = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
    store.reset();
  });

  it('is a labelled modal while open, moves focus inside, and restores it on close', async () => {
    const onClose = vi.fn();
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    render(<Sidebar path="/wallet" mobileOpen onClose={onClose} />);
    const drawer = screen.getByRole('dialog', { name: 'Mallchain navigation' });
    const close = within(drawer).getByRole('button', { name: 'Close navigation menu' });

    expect(drawer).toHaveAttribute('aria-modal', 'true');
    expect(drawer).toHaveAttribute('id', 'mobile-navigation-drawer');
    expect(document.body.style.overflow).toBe('hidden');
    await waitFor(() => expect(close).toHaveFocus());

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    cleanup();
    expect(document.body.style.overflow).toBe('');
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it('traps Tab and Shift+Tab inside the open drawer', async () => {
    const onClose = vi.fn();
    render(<Sidebar path="/wallet" mobileOpen onClose={onClose} />);
    const drawer = screen.getByRole('dialog', { name: 'Mallchain navigation' });
    const close = within(drawer).getByRole('button', { name: 'Close navigation menu' });
    const links = within(drawer).getAllByRole('link');
    const last = links[links.length - 1];

    await waitFor(() => expect(close).toHaveFocus());
    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(close).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes when the viewport changes to the desktop breakpoint', () => {
    const onClose = vi.fn();
    render(<Sidebar path="/" mobileOpen onClose={onClose} />);

    for (const listener of mediaListeners) {
      listener({ matches: true } as MediaQueryListEvent);
    }

    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not expose modal semantics before the drawer is opened', () => {
    render(<Sidebar path="/" mobileOpen={false} onClose={() => {}} />);

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('complementary', { name: 'Mallchain navigation' })).not.toHaveAttribute('aria-modal');
  });
});
