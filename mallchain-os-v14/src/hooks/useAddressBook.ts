import { useCallback, useEffect, useRef, useState } from 'react';
import { loadAddressBook, subscribeAddressBook, type AddressEntry } from '../services/addressBookStore';

export function useAddressBook(enabled = true) {
  const [contacts, setContacts] = useState<AddressEntry[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState('');
  const requestVersion = useRef(0);

  const reload = useCallback(async () => {
    const version = ++requestVersion.current;
    if (!enabled) { setContacts([]); setLoading(false); setError(''); return; }
    setLoading(true);
    setError('');
    try {
      const next = await loadAddressBook();
      if (version === requestVersion.current) setContacts(next);
    } catch (e) {
      if (version !== requestVersion.current) return;
      setContacts([]);
      setError(e instanceof Error ? e.message : 'Could not load contacts');
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    void reload();
    if (!enabled) return;
    return subscribeAddressBook(() => { void reload(); });
  }, [enabled, reload]);

  return { contacts, loading, error, reload };
}
