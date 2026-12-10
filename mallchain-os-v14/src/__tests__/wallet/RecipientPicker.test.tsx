import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toBech32 } from '@cosmjs/encoding';
import { RecipientPicker } from '../../components/RecipientPicker';
import type { AddressEntry } from '../../services/addressBookStore';

const contacts: AddressEntry[] = [
  { id: '1', label: 'Grace', address: toBech32('mall', new Uint8Array(20).fill(1)), network: 'mainnet', createdAt: 1 },
  { id: '2', label: 'Treasury', address: toBech32('mall', new Uint8Array(20).fill(2)), network: 'mainnet', createdAt: 2 },
];

describe('RecipientPicker', () => {
  it('filters by name and selects the full validated address', async () => {
    const onChange = vi.fn();
    const { container } = render(<RecipientPicker contacts={contacts} value="" onChange={onChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Choose from contacts' }));
    expect(container.contains(screen.getByRole('dialog'))).toBe(false);
    await userEvent.type(screen.getByLabelText('Search contacts'), 'treas');
    expect(screen.queryByRole('listitem', { name: /Grace/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Treasury/ }));
    expect(onChange).toHaveBeenCalledWith(contacts[1].address);
  });

  it('is disabled when the book is empty', () => {
    render(<RecipientPicker contacts={[]} value="" onChange={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Choose from contacts' })).toBeDisabled();
  });
});
