import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toBech32 } from '@cosmjs/encoding';
import { AddressBook } from '../../pages/AddressBook';
import { useAddressBook } from '../../hooks/useAddressBook';
import { createAddressBookEntry, updateAddressBookEntry, deleteAddressBookEntry } from '../../services/addressBookStore';
import { toast } from '../../components/ui';

vi.mock('../../hooks/useAddressBook', () => ({ useAddressBook: vi.fn() }));
vi.mock('../../services/addressBookStore', () => ({
  createAddressBookEntry: vi.fn(),
  updateAddressBookEntry: vi.fn(),
  deleteAddressBookEntry: vi.fn(),
}));
vi.mock('../../components/ui', async (importActual) => ({
  ...await importActual<typeof import('../../components/ui')>(),
  toast: vi.fn(),
}));

const ADDRESS = toBech32('mall', new Uint8Array(20).fill(7));
const contact = { id: 'contact-1', label: 'Grace', address: ADDRESS, network: 'mainnet' as const, createdAt: 1 };

function mockBook(contacts = [contact]) {
  vi.mocked(useAddressBook).mockReturnValue({ contacts, loading: false, error: '', reload: vi.fn() });
}

describe('Contacts page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBook();
    vi.mocked(createAddressBookEntry).mockResolvedValue(contact);
    vi.mocked(updateAddressBookEntry).mockResolvedValue(contact);
    vi.mocked(deleteAddressBookEntry).mockResolvedValue(undefined);
  });

  it('searches saved contacts and edits through the server service', async () => {
    render(<AddressBook />);
    expect(screen.getByText('Grace')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search contacts'), { target: { value: 'no match' } });
    expect(screen.queryByText('Grace')).toBeNull();
    fireEvent.change(screen.getByLabelText('Search contacts'), { target: { value: 'grace' } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Grace W.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }));
    await waitFor(() => expect(updateAddressBookEntry).toHaveBeenCalledWith('contact-1', {
      label: 'Grace W.', address: ADDRESS, network: 'mainnet',
    }));
    expect(toast).toHaveBeenCalledWith('Contact updated');
  });

  it('validates an address before creating a contact', async () => {
    render(<AddressBook />);
    fireEvent.click(screen.getByRole('button', { name: 'Add contact' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Bob' } });
    fireEvent.change(screen.getByLabelText('Wallet address'), { target: { value: 'mall1invalid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }));
    expect(createAddressBookEntry).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('Enter a valid mall1 wallet address', false);
  });

  it('requires confirmation before deleting and reports a failed deletion', async () => {
    vi.mocked(deleteAddressBookEntry).mockRejectedValue(new Error('Could not delete contact'));
    render(<AddressBook />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(deleteAddressBookEntry).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete contact' }));
    await waitFor(() => expect(deleteAddressBookEntry).toHaveBeenCalledWith('contact-1'));
    expect(toast).toHaveBeenCalledWith('Could not delete contact', false);
    expect(screen.getByRole('dialog', { name: 'Delete contact?' })).toBeInTheDocument();
    expect(screen.getByText('Grace', { selector: '.label-badge' })).toBeInTheDocument();
  });
});
