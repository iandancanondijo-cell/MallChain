import { useEffect, type RefObject } from 'react';

/**
 * Refuse context menu, copy and cut inside a container — the same friction the
 * seed-phrase display applies to wallet secrets, applied to notification
 * content the user asked to keep off screenshots. A page cannot stop the OS
 * screenshot keys, so this raises the cost and says so honestly rather than
 * pretending it is impossible; the visible note in the UI is part of the deal.
 */
export function useContentProtection(ref: RefObject<HTMLElement | null>, active: boolean) {
  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    const block = (e: Event) => e.preventDefault();
    const blockCopy = (e: ClipboardEvent) => {
      e.preventDefault();
      e.clipboardData?.setData('text/plain', '');
    };
    el.addEventListener('contextmenu', block);
    el.addEventListener('copy', blockCopy);
    el.addEventListener('cut', blockCopy);
    return () => {
      el.removeEventListener('contextmenu', block);
      el.removeEventListener('copy', blockCopy);
      el.removeEventListener('cut', blockCopy);
    };
  }, [ref, active]);
}
