/**
 * GET /api/explorer/ibc — read-only IBC overview for the Interchain page.
 *
 * The chain's REST gateway only answers connections/channels (client-state
 * listing is broken on this node), and either list may fail independently, so
 * the contract is: normalize what the chain gives, surface per-list errors, and
 * never fabricate a client list.
 */
const express = require('express');
const request = require('supertest');

jest.mock('axios');
const axios = require('axios');

const explorerRoutes = require('../routes/explorer');

function app() {
  const e = express();
  e.use('/api/explorer', explorerRoutes);
  return e;
}

const CONNECTION = {
  id: 'connection-0',
  client_id: '07-tendermint-0',
  versions: [{ identifier: '1', features: ['ORDER_ORDERED', 'ORDER_UNORDERED'] }],
  state: 'STATE_OPEN',
  counterparty: { client_id: '07-tendermint-12', connection_id: 'connection-321', prefix: { key_prefix: 'aWJj' } },
  delay_period: '0',
};

const CHANNEL = {
  state: 'STATE_OPEN',
  ordering: 'ORDER_UNORDERED',
  counterparty: { port_id: 'transfer', channel_id: 'channel-42' },
  connection_hops: ['connection-0'],
  version: 'ics20-1',
  port_id: 'transfer',
  channel_id: 'channel-0',
};

beforeEach(() => {
  axios.get.mockReset();
});

describe('GET /api/explorer/ibc', () => {
  test('returns normalized connections and channels with counts and chain height', async () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/ibc/core/connection/v1/connections')) {
        return Promise.resolve({ data: { connections: [CONNECTION], height: { revision_number: '1', revision_height: '1234' } } });
      }
      if (url.endsWith('/ibc/core/channel/v1/channels')) {
        return Promise.resolve({ data: { channels: [CHANNEL], height: { revision_number: '1', revision_height: '1235' } } });
      }
      return Promise.reject(new Error(`unexpected URL ${url}`));
    });

    const res = await request(app()).get('/api/explorer/ibc');

    expect(res.status).toBe(200);
    expect(res.body.height).toBe(1235);
    expect(res.body.counts).toEqual({ connections: 1, openConnections: 1, channels: 1, openChannels: 1 });
    expect(res.body.connections[0]).toEqual({
      id: 'connection-0',
      clientId: '07-tendermint-0',
      state: 'STATE_OPEN',
      versions: ['1'],
      delayPeriod: '0',
      counterparty: { clientId: '07-tendermint-12', connectionId: 'connection-321' },
    });
    expect(res.body.channels[0]).toEqual({
      portId: 'transfer',
      channelId: 'channel-0',
      state: 'STATE_OPEN',
      ordering: 'ORDER_UNORDERED',
      version: 'ics20-1',
      connectionHops: ['connection-0'],
      counterparty: { portId: 'transfer', channelId: 'channel-42' },
    });
    expect(res.body.errors).toEqual({ connections: null, channels: null });
  });

  test('returns an empty overview when the chain has no IBC entries', async () => {
    axios.get.mockImplementation((url) => {
      if (url.includes('/ibc/core/')) return Promise.resolve({ data: { height: { revision_height: '10' } } });
      return Promise.reject(new Error(`unexpected URL ${url}`));
    });

    const res = await request(app()).get('/api/explorer/ibc');

    expect(res.status).toBe(200);
    expect(res.body.connections).toEqual([]);
    expect(res.body.channels).toEqual([]);
    expect(res.body.counts).toEqual({ connections: 0, openConnections: 0, channels: 0, openChannels: 0 });
  });

  test('keeps the half the chain can answer when one endpoint fails', async () => {
    axios.get.mockImplementation((url) => {
      if (url.endsWith('/ibc/core/connection/v1/connections')) {
        return Promise.resolve({ data: { connections: [CONNECTION], height: { revision_height: '99' } } });
      }
      return Promise.reject(new Error('channel endpoint timeout'));
    });

    const res = await request(app()).get('/api/explorer/ibc');

    expect(res.status).toBe(200);
    expect(res.body.connections).toHaveLength(1);
    expect(res.body.channels).toEqual([]);
    expect(res.body.errors.connections).toBeNull();
    expect(res.body.errors.channels).toContain('timeout');
  });

  test('answers 503 when the chain cannot be reached for either list', async () => {
    axios.get.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1317'));

    const res = await request(app()).get('/api/explorer/ibc');

    expect(res.status).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toMatch(/unable to query IBC state/);
    expect(res.body.details).toHaveLength(2);
  });
});
