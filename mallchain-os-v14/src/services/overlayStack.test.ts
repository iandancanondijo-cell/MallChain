import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  handleNativeOverlayBack,
  handleTopOverlayEscape,
  hasModalOrDrawer,
  registerOverlay,
  subscribeToOverlays,
} from './overlayStack';

beforeEach(() => {
  document.body.style.overflow = '';
});

describe('overlayStack', () => {
  it('closes only the top overlay and preserves the underlying scroll lock', () => {
    const drawerClose = vi.fn();
    const modalClose = vi.fn();
    const drawer = registerOverlay('drawer', drawerClose);
    const modal = registerOverlay('modal', modalClose);
    drawerClose.mockImplementation(() => drawer.remove());
    modalClose.mockImplementation(() => modal.remove());

    expect(document.body.style.overflow).toBe('hidden');
    expect(handleTopOverlayEscape(drawer.id)).toBe(false);
    expect(drawerClose).not.toHaveBeenCalled();
    expect(handleNativeOverlayBack()).toBe(true);
    expect(modalClose).toHaveBeenCalledOnce();
    expect(handleTopOverlayEscape(modal.id)).toBe(false);
    expect(drawerClose).not.toHaveBeenCalled();
    expect(document.body.style.overflow).toBe('hidden');

    expect(handleNativeOverlayBack()).toBe(true);
    expect(drawerClose).toHaveBeenCalledOnce();
    expect(document.body.style.overflow).toBe('');
    modal.remove();
    drawer.remove();
  });

  it('notifies suppression listeners without treating dropdown panels as modals', () => {
    const listener = vi.fn();
    const stop = subscribeToOverlays(listener);
    const panel = registerOverlay('panel', vi.fn());
    expect(hasModalOrDrawer()).toBe(false);
    const modal = registerOverlay('modal', vi.fn());
    expect(hasModalOrDrawer()).toBe(true);
    modal.remove();
    expect(hasModalOrDrawer()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(3);
    panel.remove();
    expect(listener).toHaveBeenCalledTimes(4);
    stop();
  });
});
