export type OverlayKind = 'modal' | 'drawer' | 'panel';

interface OverlayEntry {
  id: number;
  kind: OverlayKind;
  close: () => void;
}

export interface OverlayRegistration {
  id: number;
  remove: () => void;
}

let nextId = 1;
const entries: OverlayEntry[] = [];
const listeners = new Set<() => void>();
let bodyOverflow: string | null = null;

function publish(): void {
  for (const listener of listeners) listener();
}

export function registerOverlay(kind: OverlayKind, close: () => void): OverlayRegistration {
  const id = nextId++;
  entries.push({ id, kind, close });
  if (kind !== 'panel') {
    if (bodyOverflow === null) {
      bodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
  }
  publish();
  let active = true;
  const registration: OverlayRegistration = {
    id,
    remove: () => {
      if (!active) return;
      active = false;
      const index = entries.findIndex((entry) => entry.id === id);
      if (index >= 0) entries.splice(index, 1);
      if (kind !== 'panel' && !entries.some((entry) => entry.kind !== 'panel')) {
        document.body.style.overflow = bodyOverflow ?? '';
        bodyOverflow = null;
      }
      publish();
    },
  };
  return registration;
}

export function handleNativeOverlayBack(): boolean {
  const entry = entries[entries.length - 1];
  if (!entry) return false;
  entry.close();
  return true;
}

export function handleTopOverlayEscape(id?: number): boolean {
  const entry = entries[entries.length - 1];
  if (!entry || (id !== undefined && entry.id !== id)) return false;
  entry.close();
  return true;
}

export function hasModalOrDrawer(): boolean {
  return entries.some((entry) => entry.kind !== 'panel');
}

export function subscribeToOverlays(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
