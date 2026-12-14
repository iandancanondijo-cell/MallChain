import { beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import TransactionReceipt from './TransactionReceipt';
import { api } from '../services/api';

vi.mock('../services/api', () => ({
  api: { get: vi.fn() },
}));

vi.mock('./TransactionReceipt.css', () => ({}));

const HASH = 'ab'.repeat(32);
const getMock = api.get as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  cleanup();
  getMock.mockReset();
});

describe('transaction receipt page', () => {
  test('renders the memo and the signed transfer from the tx body', async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: {
        success: true,
        status: 'confirmed',
        height: '301250',
        code: 0,
        timestamp: '2026-12-14T09:10:00Z',
        gasUsed: '74210',
        gasWanted: '90000',
        memo: 'rent for December',
        messages: [{
          '@type': '/cosmos.bank.v1beta1.MsgSend',
          from_address: 'mall1sender',
          to_address: 'mall1receiver',
          amount: [{ denom: 'mlcoin', amount: '1250000' }],
        }],
      },
    });

    render(<TransactionReceipt navigate={() => {}} hash={HASH} />);

    expect(await screen.findByText('Confirmed on-chain')).toBeTruthy();
    expect(getMock).toHaveBeenCalledWith(`/api/send/status/${HASH}`);
    expect(screen.getByText('rent for December')).toBeTruthy();
    expect(screen.getByText('MsgSend')).toBeTruthy();
    // 6-decimal denom, shown as whole MALL for a receipt.
    expect(screen.getByText('1,250,000 MALL')).toBeTruthy();
  });

  test('a tx the node has not indexed reads as pending, not as an error', async () => {
    getMock.mockResolvedValue({
      ok: true,
      data: { success: false, status: 'pending', message: 'Transaction not yet on chain' },
    });

    render(<TransactionReceipt navigate={() => {}} hash={HASH} />);

    expect(await screen.findByText('Not on chain yet')).toBeTruthy();
    expect(screen.getByText('Transaction not yet on chain')).toBeTruthy();
  });

  test('rejects a malformed hash without calling the API', async () => {
    render(<TransactionReceipt navigate={() => {}} hash="not-a-hash" />);

    expect(await screen.findByText(/64 hexadecimal characters/)).toBeTruthy();
    expect(getMock).not.toHaveBeenCalled();
  });
});
