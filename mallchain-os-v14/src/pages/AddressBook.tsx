/** Private, server-synced address book. */
import React, { useMemo, useState } from 'react';
import { useStoreVersion, toast, Modal } from '../components/ui';
import { formatAddressForDisplay, isValidMallAddress } from '../services/wallet';
import {
  createAddressBookEntry, updateAddressBookEntry, deleteAddressBookEntry,
  type AddressEntry,
} from '../services/addressBookStore';
import { useAddressBook } from '../hooks/useAddressBook';
import '../styles/address-book.css';

type Network = AddressEntry['network'];
const EMPTY_FORM = { label: '', address: '', network: 'mainnet' as Network };

export function AddressBook() {
  useStoreVersion();
  const { contacts, loading, error, reload } = useAddressBook();
  const [query, setQuery] = useState('');
  const [modal, setModal] = useState<'add' | 'edit' | null>(null);
  const [selected, setSelected] = useState<AddressEntry | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<AddressEntry | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return contacts
      .filter((c) => !q || c.label.toLowerCase().includes(q) || c.address.toLowerCase().includes(q))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [contacts, query]);

  const validate = () => {
    if (!form.label.trim()) return 'Please enter a label';
    if (!isValidMallAddress(form.address.trim())) return 'Enter a valid mall1 wallet address';
    if (contacts.some((c) => c.id !== selected?.id && c.address.toLowerCase() === form.address.trim().toLowerCase())) {
      return 'This address already exists in your contacts';
    }
    return null;
  };

  const save = async () => {
    const problem = validate();
    if (problem) { toast(problem, false); return; }
    setBusy(true);
    try {
      const input = { ...form, label: form.label.trim(), address: form.address.trim() };
      if (selected) await updateAddressBookEntry(selected.id, input);
      else await createAddressBookEntry(input);
      toast(selected ? 'Contact updated' : 'Contact added');
      setModal(null);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save contact', false);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await deleteAddressBookEntry(deleting.id);
      toast('Contact deleted');
      setDeleting(null);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not delete contact', false);
    } finally {
      setBusy(false);
    }
  };

  const open = (contact?: AddressEntry) => {
    setSelected(contact || null);
    setForm(contact ? { label: contact.label, address: contact.address, network: contact.network } : EMPTY_FORM);
    setModal(contact ? 'edit' : 'add');
  };

  return (
    <div className="address-book">
      <div className="page-header">
        <h1 className="text-gradient">Contacts</h1>
        <p>Save the people you pay often and choose them by name instead of pasting a wallet address.</p>
      </div>

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => void reload()}>Retry</button>
        </div>
      )}

      <div className="action-bar">
        <button type="button" className="btn btn-primary" onClick={() => open()} disabled={loading}>Add contact</button>
        {contacts.length > 0 && (
          <input aria-label="Search contacts" placeholder="Search name or address" value={query} onChange={(e) => setQuery(e.target.value)} />
        )}
      </div>

      {loading ? (
        <div className="loading-state" role="status"><div className="spinner"></div><p>Loading contacts...</p></div>
      ) : filtered.length > 0 ? (
        <table className="address-table card-glow bg-gradient-card">
          <thead><tr><th>Name</th><th>Wallet address</th><th>Network</th><th>Added</th><th>Actions</th></tr></thead>
          <tbody>
            {filtered.map((contact) => (
              <tr key={contact.id}>
                <td className="label-cell"><span className="label-badge">{contact.label}</span></td>
                <td className="address-cell">
                  <code title={contact.address}>{formatAddressForDisplay(contact.address)}</code>
                  <button type="button" className="copy-btn" aria-label={`Copy ${contact.label}'s address`} title="Copy address" onClick={() => {
                    void navigator.clipboard.writeText(contact.address).then(() => toast('Address copied')).catch(() => toast('Could not copy address', false));
                  }}>📋</button>
                </td>
                <td className="network-cell"><span className={`network-badge network-${contact.network}`}>{contact.network}</span></td>
                <td className="date-cell">{new Date(contact.createdAt).toLocaleDateString()}</td>
                <td className="actions-cell">
                  <button type="button" className="action-btn" onClick={() => open(contact)}>Edit</button>
                  <button type="button" className="action-btn danger" onClick={() => setDeleting(contact)}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : !error && (
        <div className="empty-state">
          <div className="empty-icon">📋</div>
          <h3>{contacts.length ? 'No matching contacts' : 'No contacts yet'}</h3>
          <p>{contacts.length ? 'Try another name or address.' : 'Add a contact to pay them quickly from Send.'}</p>
          {!contacts.length && <button type="button" className="btn btn-primary" onClick={() => open()}>Add first contact</button>}
        </div>
      )}

      {modal && (
        <Modal title={selected ? 'Edit contact' : 'Add contact'} onClose={() => { if (!busy) setModal(null); }}>
          <div className="form-group">
            <label htmlFor="address-book-label">Name</label>
            <input id="address-book-label" maxLength={50} value={form.label} disabled={busy} onChange={(e) => setForm({ ...form, label: e.target.value })} autoComplete="off" />
            <small>{form.label.length}/50</small>
          </div>
          <div className="form-group">
            <label htmlFor="address-book-address">Wallet address</label>
            <input id="address-book-address" value={form.address} disabled={busy} onChange={(e) => setForm({ ...form, address: e.target.value.trim() })} placeholder="mall1…" spellCheck={false} autoCapitalize="off" autoComplete="off" />
            <small>Only public wallet addresses belong here — never private keys or seed phrases.</small>
          </div>
          <div className="form-group">
            <label htmlFor="address-book-network">Network</label>
            <select id="address-book-network" value={form.network} disabled={busy} onChange={(e) => setForm({ ...form, network: e.target.value as Network })}>
              <option value="mainnet">Mainnet</option><option value="devnet">Devnet</option><option value="testnet">Testnet</option>
            </select>
          </div>
          <div className="modal-buttons">
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setModal(null)}>Cancel</button>
            <button type="button" className="btn btn-primary" disabled={busy || !form.label.trim() || !form.address.trim()} onClick={() => void save()}>{busy ? 'Saving...' : 'Save contact'}</button>
          </div>
        </Modal>
      )}

      {deleting && (
        <Modal title="Delete contact?" onClose={() => { if (!busy) setDeleting(null); }}>
          <p>Remove <strong>{deleting.label}</strong> from your contacts? This does not affect the wallet or any funds.</p>
          <div className="modal-buttons">
            <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setDeleting(null)}>Cancel</button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void remove()}>{busy ? 'Deleting...' : 'Delete contact'}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

export default AddressBook;
