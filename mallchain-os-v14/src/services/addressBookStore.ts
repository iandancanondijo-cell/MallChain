import { api } from './api';

export interface AddressEntry {
  id: string;
  label: string;
  address: string;
  network: 'mainnet' | 'devnet' | 'testnet';
  createdAt: number;
}

// Kept only to migrate the old browser-only book. New contacts live on the
// authenticated API; the backup is removed only after a confirmed import.
export const ADDRESS_BOOK_STORAGE_KEY = 'mallchain_address_book';
const CONTACTS_CHANGED = 'mallchain:contacts-changed';

type Envelope<T> = { ok: boolean; data: T };

function unwrap<T>(result: { ok: boolean; data?: Envelope<T>; error?: string }): T {
  if (!result.ok || !result.data?.ok || result.data.data === undefined) {
    const body = result.data as (Envelope<T> & { error?: string }) | undefined;
    throw new Error(body?.error || result.error || 'Contacts are unavailable');
  }
  return result.data.data;
}

export function readLegacyAddressBook(): AddressEntry[] {
  try {
    const saved = localStorage.getItem(ADDRESS_BOOK_STORAGE_KEY);
    const parsed = saved ? JSON.parse(saved) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function fetchAddressBook(): Promise<AddressEntry[]> {
  return unwrap(await api.get<Envelope<AddressEntry[]>>('/api/contacts'));
}

export async function createAddressBookEntry(input: Pick<AddressEntry, 'label' | 'address' | 'network'>): Promise<AddressEntry> {
  const entry = unwrap(await api.post<Envelope<AddressEntry>>('/api/contacts', input));
  window.dispatchEvent(new Event(CONTACTS_CHANGED));
  return entry;
}

export async function updateAddressBookEntry(id: string, input: Pick<AddressEntry, 'label' | 'address' | 'network'>): Promise<AddressEntry> {
  const entry = unwrap(await api.put<Envelope<AddressEntry>>(`/api/contacts/${encodeURIComponent(id)}`, input));
  window.dispatchEvent(new Event(CONTACTS_CHANGED));
  return entry;
}

export async function deleteAddressBookEntry(id: string): Promise<void> {
  unwrap(await api.del<Envelope<{ removed: boolean }>>(`/api/contacts/${encodeURIComponent(id)}`));
  window.dispatchEvent(new Event(CONTACTS_CHANGED));
}

/** Resolve a verified, opt-in phone number to a wallet address for sending. */
export async function resolvePhoneAddress(phone: string): Promise<string> {
  const result = await api.get<Envelope<{ address: string }>>('/api/contacts/resolve', { phone });
  if (!result.ok || !result.data?.ok || !result.data.data?.address) {
    const body = result.data as (Envelope<{ address: string }> & { error?: string }) | undefined;
    throw new Error(body?.error || result.error || 'No account accepts payments at this phone number');
  }
  return result.data.data.address;
}

/** Fetch server contacts and migrate the former localStorage book once. */
export async function loadAddressBook(): Promise<AddressEntry[]> {
  const legacy = readLegacyAddressBook();
  let contacts = await fetchAddressBook();
  if (legacy.length) {
    contacts = unwrap(await api.post<Envelope<AddressEntry[]>>('/api/contacts/import', {
      contacts: legacy.map(({ label, address, network }) => ({ label, address, network })),
    }));
    // Only discard the backup after the server accepted it. If the request
    // fails, leave it intact so a retry can finish the idempotent import.
    localStorage.removeItem(ADDRESS_BOOK_STORAGE_KEY);
  }
  return contacts;
}

export function subscribeAddressBook(listener: () => void): () => void {
  window.addEventListener(CONTACTS_CHANGED, listener);
  return () => window.removeEventListener(CONTACTS_CHANGED, listener);
}
