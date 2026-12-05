import { useEffect, useSyncExternalStore } from 'react';
import { getPwaState, initPwa, subscribePwa, type PwaState } from '../services/pwa';

/**
 * The browser app's install/update state. Reads from services/pwa.ts, which is
 * the only writer, so both the update banner and the Settings card agree.
 */
export function usePwaState(): PwaState {
  useEffect(() => {
    // App.tsx renders after boot; this covers a direct Settings visit in tests
    // or a hot reload where main.tsx's call already ran (initPwa is idempotent).
    initPwa();
  }, []);
  return useSyncExternalStore(subscribePwa, getPwaState, getPwaState);
}
