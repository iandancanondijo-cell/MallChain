import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import Interchain from './Interchain';
import { getIbcOverview, type IbcOverview } from '../../services/explorerApi';

vi.mock('../../services/explorerApi', () => ({
  getIbcOverview: vi.fn(),
}));

const getIbc = vi.mocked(getIbcOverview);

function overview(patch: Partial<IbcOverview> = {}): IbcOverview {
  return {
    chainId: 'mallchain-1',
    height: 1234,
    fetchedAt: '2026-12-14T17:00:00.000Z',
    connections: [],
    channels: [],
    counts: { connections: 0, openConnections: 0, channels: 0, openChannels: 0 },
    errors: { connections: null, channels: null },
    ...patch,
  };
}

describe('Interchain page', () => {
  beforeEach(() => {
    getIbc.mockReset();
  });

  test('shows empty states when no IBC connections or channels exist', async () => {
    getIbc.mockResolvedValue(overview());

    render(<Interchain />);

    expect(await screen.findByText('No IBC connections')).toBeInTheDocument();
    expect(screen.getByText('No IBC channels')).toBeInTheDocument();
    expect(screen.getByText(/0 open channels/)).toBeInTheDocument();
    expect(screen.getByText(/mallchain-1 · height 1234/)).toBeInTheDocument();
  });

  test('renders connection and channel details from the API', async () => {
    getIbc.mockResolvedValue(overview({
      connections: [{
        id: 'connection-0',
        clientId: '07-tendermint-0',
        state: 'STATE_OPEN',
        versions: ['1'],
        delayPeriod: '0',
        counterparty: { clientId: '07-tendermint-12', connectionId: 'connection-321' },
      }],
      channels: [{
        portId: 'transfer',
        channelId: 'channel-0',
        state: 'STATE_OPEN',
        ordering: 'ORDER_UNORDERED',
        version: 'ics20-1',
        connectionHops: ['connection-0'],
        counterparty: { portId: 'transfer', channelId: 'channel-42' },
      }],
      counts: { connections: 1, openConnections: 1, channels: 1, openChannels: 1 },
    }));

    render(<Interchain />);

    expect((await screen.findAllByText('connection-0')).length).toBeGreaterThan(0);
    expect(screen.getByText('transfer/channel-0')).toBeInTheDocument();
    expect(screen.getByText('transfer/channel-42')).toBeInTheDocument();
    expect(screen.getByText('07-tendermint-12')).toBeInTheDocument();
    expect(screen.getByText('ics20-1')).toBeInTheDocument();
    expect(screen.getByText(/1 open channel/)).toBeInTheDocument();
  });

  test('shows an error with a retry action when the request fails', async () => {
    getIbc.mockRejectedValueOnce(new Error('IBC endpoint down'));
    getIbc.mockResolvedValueOnce(overview());

    render(<Interchain />);

    expect(await screen.findByText('IBC endpoint down')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(screen.getByText('No IBC connections')).toBeInTheDocument());
  });
});
