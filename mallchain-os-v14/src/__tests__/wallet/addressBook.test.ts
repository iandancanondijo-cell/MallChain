import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toBech32 } from '@cosmjs/encoding';
import { api } from '../../services/api';
import {
  ADDRESS_BOOK_STORAGE_KEY, createAddressBookEntry, deleteAddressBookEntry,
  loadAddressBook, updateAddressBookEntry, type AddressEntry,
} from '../../services/addressBookStore';
import { isValidMallAddress } from '../../services/wallet';

vi.mock('../../services/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
}));

function address(byte: number): string {
  return toBech32('mall', new Uint8Array(20).fill(byte));
}

const ALICE = address(1);
const BOB = address(2);
const envelope = (data: unknown) => ({ ok: true, data: { ok: true, data } });

describe('address book service', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
  });

  it('validates real mall bech32 checksums rather than a prefix regex', () => {
    expect(isValidMallAddress(ALICE)).toBe(true);
    expect(isValidMallAddress(`${ALICE.slice(0, -1)}${ALICE.endsWith('q') ? 'p' : 'q'}`)).toBe(false);
    expect(isValidMallAddress(ALICE.replace('mall1', 'osmo1'))).toBe(false);
  });

  it('loads server contacts without keeping a browser copy', async () => {
    const entries = [{ id: '1', label: 'Alice', address: ALICE, network: 'mainnet', createdAt: 1 }];
    vi.mocked(api.get).mockResolvedValue(envelope(entries));
    await expect(loadAddressBook()).resolves.toEqual(entries);
    expect(localStorage.getItem(ADDRESS_BOOK_STORAGE_KEY)).toBeNull();
  });

  it('migrates legacy entries once and clears the backup only after success', async () => {
    localStorage.setItem(ADDRESS_BOOK_STORAGE_KEY, JSON.stringify([{ id: 'old', label: 'Alice', address: ALICE, network: 'mainnet', createdAt: 1 }]));
    vi.mocked(api.get).mockResolvedValue(envelope([]));
    vi.mocked(api.post).mockResolvedValue(envelope([{ id: '2', label: 'Alice', address: ALICE, network: 'mainnet', createdAt: 1 }]));
    await loadAddressBook();
    expect(api.post).toHaveBeenCalledWith('/api/contacts/import', { contacts: [{ label: 'Alice', address: ALICE, network: 'mainnet' }] });
    expect(localStorage.getItem(ADDRESS_BOOK_STORAGE_KEY)).toBeNull();
  });

  it('keeps the legacy backup if migration fails', async () => {
    localStorage.setItem(ADDRESS_BOOK_STORAGE_KEY, JSON.stringify([{ label: 'Alice', address: ALICE }]));
    vi.mocked(api.get).mockResolvedValue(envelope([]));
    vi.mocked(api.post).mockResolvedValue({ ok: false, error: 'offline' });
    await expect(loadAddressBook()).rejects.toThrow();
    expect(localStorage.getItem(ADDRESS_BOOK_STORAGE_KEY)).not.toBeNull();
  });

  it('performs CRUD through the authenticated API', async () => {
    const entry: AddressEntry = { id: '1', label: 'Alice', address: ALICE, network: 'mainnet', createdAt: 1 };
    vi.mocked(api.post).mockResolvedValue(envelope(entry));
    vi.mocked(api.put).mockResolvedValue(envelope({ ...entry, label: 'Alice W.' }));
    vi.mocked(api.del).mockResolvedValue(envelope({ removed: true }));
    await expect(createAddressBookEntry(entry)).resolves.toEqual(entry);
    await expect(updateAddressBookEntry('1', entry)).resolves.toMatchObject({ label: 'Alice W.' });
    await expect(deleteAddressBookEntry('1')).resolves.toBeUndefined();
    expect(api.put).toHaveBeenCalledWith('/api/contacts/1', entry);
    expect(api.del).toHaveBeenCalledWith('/api/contacts/1');
  });
});
