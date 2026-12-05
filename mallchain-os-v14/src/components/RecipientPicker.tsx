import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from './ui';
import { formatAddressForDisplay } from '../services/wallet';
import type { AddressEntry } from '../services/addressBookStore';

interface RecipientPickerProps {
  contacts: AddressEntry[];
  value: string;
  onChange: (address: string) => void;
  disabled?: boolean;
  label?: string;
}

/** Shared contact picker for recipient and escrow-seller address fields. */
export function RecipientPicker({ contacts, value, onChange, disabled, label = 'Choose from contacts' }: RecipientPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const selected = contacts.find((c) => c.address.toLowerCase() === value.trim().toLowerCase());
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return contacts.filter((c) => !q || c.label.toLowerCase().includes(q) || c.address.toLowerCase().includes(q));
  }, [contacts, query]);

  return (
    <>
      <button
        type="button"
        className="btn btn-secondary"
        onClick={() => { setQuery(''); setOpen(true); }}
        disabled={disabled || contacts.length === 0}
        aria-haspopup="dialog"
      >
        {selected ? `Use ${selected.label}` : label}
      </button>
      {open && createPortal(
        <Modal title={label} onClose={() => setOpen(false)}>
          <div className="form-group">
            <label htmlFor="recipient-picker-search">Search contacts</label>
            <input
              id="recipient-picker-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Name or wallet address"
              autoComplete="off"
            />
          </div>
          <div role="group" aria-label="Contacts" style={{ display: 'grid', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
            {filtered.map((contact) => (
              <button
                type="button"
                key={contact.id}
                className="btn btn-secondary"
                style={{ display: 'flex', justifyContent: 'space-between', gap: 12, textAlign: 'left' }}
                onClick={() => { onChange(contact.address); setOpen(false); }}
              >
                <span>{contact.label}</span>
                <span className="mono" style={{ color: 'var(--txt-3)' }}>{formatAddressForDisplay(contact.address)}</span>
              </button>
            ))}
            {filtered.length === 0 && <p role="status">{contacts.length ? 'No contacts match your search.' : 'Add a contact in Address Book first.'}</p>}
          </div>
        </Modal>,
        document.body,
      )}
    </>
  );
}
