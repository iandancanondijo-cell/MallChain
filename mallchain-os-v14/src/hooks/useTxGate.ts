/**
 * The verification gate for a money-moving action, as component state.
 *
 * `blocked` is what a surface renders its notice on; `refresh` is that notice's
 * Retry. The gate never claims a verdict it does not have: it starts as
 * `checking`, and a notice is only asserted once the read has answered — so a
 * verified account sees nothing, and an unverified one learns why before it spends
 * a cipher attempt rather than after.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  decideTxGate,
  invalidateTxGate,
  txGateBlockListeners,
  TX_GATE_CHECKING,
  type TxGate,
} from '../services/txGate';
import { store } from '../store/store';

export function useTxGate(): { gate: TxGate; refresh: () => void } {
  const [gate, setGate] = useState<TxGate>(TX_GATE_CHECKING);
  const accountId = store.state.user.id;

  const refresh = useCallback(() => {
    invalidateTxGate();
    decideTxGate(true).then(setGate);
  }, []);

  useEffect(() => {
    let cancelled = false;
    refresh();
    // Coming back from the /kyc wizard can change the answer without a reload,
    // and hashchange is how this app moves between routes.
    const onHash = () => refresh();
    const onBlock = (next: TxGate) => { if (!cancelled) setGate(next); };
    window.addEventListener('hashchange', onHash);
    txGateBlockListeners.add(onBlock);
    return () => {
      cancelled = true;
      window.removeEventListener('hashchange', onHash);
      txGateBlockListeners.delete(onBlock);
    };
  }, [refresh, accountId]);

  return { gate, refresh };
}
