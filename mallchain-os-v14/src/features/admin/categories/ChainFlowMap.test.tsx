import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import ChainFlowMap from './ChainFlowMap';
import type { ChainFlow, ChainOverview, ChainStatus, ChainValidator, GovernanceStats, ObservabilityRealtime, ObservabilitySlo } from '../../../services/adminApi';

const STATUS: ChainStatus = {
  blockHeight: 313338,
  blockTime: new Date(Date.now() - 12_000).toISOString(),
  chainId: 'mallchain-1',
  nodeVersion: '0.38.19',
  moniker: 'AvastaIan',
  syncing: false,
  latestBlockHash: '2005A82B082E533D9CF3F702A792FD4EC4AC3D8DD7F356A8C37B6B1F52A5E5BC',
  peerCount: 2,
  txCountInBlock: 0,
  nodeId: '57c770cb4072eaf15bf1314a35c43acb827c09a2',
  listenAddr: 'tcp://0.0.0.0:26656',
  txIndex: 'on',
  latestAppHash: '694DF09D9504676BFB7CBC62F2C9276993BA4D2355DFC444028B5101A80FBB51',
  validatorAddress: '8FA11154FAE4ECFB34ACFA7CAD8B07841F5BD676',
  votingPower: 1000,
  mempoolTxCount: 3,
  mempoolBytes: 640,
  rpcReachable: true,
  restReachable: true,
};

const VALIDATORS: ChainValidator[] = [{
  moniker: 'AvastaIan',
  operatorAddress: 'mallvaloper1x',
  consensusAddress: 'cons1',
  status: 'BOND_STATUS_BONDED',
  tokens: '1000000',
  commission: '0.05',
  jailed: false,
}];

const GOVERNANCE: GovernanceStats = { total: 4, voting: 1, passed: 2, rejected: 1 };

const OVERVIEW: ChainOverview = {
  node: { chainId: 'mallchain-1', moniker: 'AvastaIan', version: '0.38.19', cosmosSdk: '0.50.13', gitCommit: null, goVersion: null, buildTags: null },
  sync: { latestHeight: 313338, latestBlockTime: new Date().toISOString(), catchingUp: false, rpcPeers: 2 },
  staking: { params: {}, pool: {} },
  slashing: {},
  distribution: {},
  mint: { params: {}, inflation: '0.05', inflationRateChange: '0', nextInflation: '0.05' },
  auth: {},
  gov: { voting: {}, tallying: null, deposit: null, proposals: [] },
  supply: [{ denom: 'umall', amount: '1000000000' }],
  evidenceCount: 0,
};

const FLOW: ChainFlow = {
  timestamp: new Date().toISOString(),
  overall: 'degraded',
  chain: STATUS,
  ibc: {
    reachable: true,
    height: 313635,
    connections: [{
      id: 'connection-localhost',
      clientId: '09-localhost',
      state: 'STATE_OPEN',
      counterpartyClientId: '09-localhost',
      counterpartyConnectionId: 'connection-localhost',
    }],
    channels: [{
      portId: 'transfer',
      channelId: 'channel-0',
      state: 'STATE_OPEN',
      version: 'ics20-1',
      connectionHops: ['connection-localhost'],
      counterpartyPortId: 'transfer',
      counterpartyChannelId: 'channel-7',
    }],
    counts: { connections: 1, openConnections: 1, channels: 1, openChannels: 1 },
    error: null,
  },
  backend: {
    status: 'degraded',
    database: { status: 'ok' },
    redis: { status: 'ok' },
    vault: { status: 'sealed' },
    aml: { status: 'not-screening', mode: 'unscreened-dev' },
    degradations: ['vault:sealed', 'aml:unscreened-dev'],
  },
  traffic: {
    sse: { activeClients: 2, maxClients: 500 },
    websocket: { activeConnections: 5, maxConnections: 5000 },
    slo: {
      status: 'healthy',
      availability: { current: 100, target: 99.9, status: 'healthy' },
      errorRate: { current: 0, target: 1, status: 'healthy' },
      latency: { p99Ms: 118, target: 500, status: 'healthy' },
      errorBudget: { consumed: 0, remaining: 1 },
      window: { requests: 136, durationMs: 1800000 },
    },
    database: { slowQueryThresholdMs: 200, slowQueries: 103, totalQueries: 13570 },
  },
};

const REALTIME: ObservabilityRealtime = {
  sse: { activeClients: 2, maxClients: 500 },
  websocket: { activeConnections: 5, maxConnections: 5000 },
};

const SLO: ObservabilitySlo = {
  status: 'healthy',
  slos: {
    availability: { current: 100, target: 99.9, status: 'healthy' },
    errorRate: { current: 0, target: 1, status: 'healthy' },
    latency: { p99Ms: 118, target: 500, status: 'healthy' },
  },
  errorBudget: { consumed: 0, remaining: 1 },
  window: { requests: 136, durationMs: 1800000 },
  database: { slowQueryThresholdMs: 200, slowQueries: 103, totalQueries: 13570 },
};

function renderMap(over: Partial<Parameters<typeof ChainFlowMap>[0]> = {}) {
  return render(
    <ChainFlowMap
      status={STATUS}
      blocks={[]}
      overview={OVERVIEW}
      validators={VALIDATORS}
      governance={GOVERNANCE}
      flow={FLOW}
      realtime={REALTIME}
      slo={SLO}
      loading={false}
      flowError={null}
      {...over}
    />,
  );
}

describe('ChainFlowMap', () => {
  test('renders live chain, memory, network and traffic values from the flow payload', () => {
    const { container } = renderMap();
    const text = container.querySelector('svg')?.textContent || '';

    expect(text).toContain('#313,338');
    expect(text).toContain('5 WS · 2 SSE');
    expect(text).toContain('136');
    expect(text).toContain('118 ms');
    expect(text).toContain('3');
    expect(text).toContain('640 B');
    expect(text).toContain('57c770cb40…7c09a2');
    expect(text).toContain('tcp://0.0.0.0:26656');
    expect(text).toContain('MongoDB ok');
    expect(text).toContain('Vault sealed');
    expect(text).toContain('2 active');
    expect(text).toContain('tendermint');
    expect(text).toContain('gossip blocks & votes');
    expect(text).toContain('Interchain (IBC)');
    expect(text).toContain('reachable');
    expect(text).toContain('1/1 open');
    expect(text).toContain('#313,635');
    expect(text).toContain('connection-localhost');
    expect(text).toContain('09-localhost · open');
    expect(text).toContain('transfer/channel-0');
    expect(text).toContain('transfer/channel-7 · open');
  });

  test('falls back to status + observability when the aggregate flow endpoint is missing', () => {
    const { container } = renderMap({ flow: null, flowError: 'endpoint missing on this backend build' });
    const text = container.querySelector('svg')?.textContent || '';

    expect(text).toContain('#313,338');
    expect(text).toContain('5 WS · 2 SSE');
    expect(text).toContain('136');
    // Mempool telemetry lives only on the flow endpoint — must read as unknown, not zero.
    expect(text).toContain('—');
    // IBC also lives only on the flow endpoint and must stay explicitly unavailable.
    expect(text).toContain('IBC telemetry unavailable');
    expect(screen.getByText(/Aggregate flow telemetry unavailable/)).toBeTruthy();
    expect(screen.getByText(/Showing the chain status and explorer IBC reads only/)).toBeTruthy();
  });

  test('marks missing telemetry as unknown while loading instead of showing zero', () => {
    const { container } = renderMap({
      status: null,
      flow: null,
      overview: null,
      realtime: null,
      slo: null,
      validators: [],
      governance: null,
      loading: true,
      flowError: null,
    } as Partial<Parameters<typeof ChainFlowMap>[0]>);
    const text = container.querySelector('svg')?.textContent || '';

    expect(text).not.toContain('0 WS · 0 SSE');
    expect(text).not.toContain('#0');
    expect(screen.getByText(/Loading live chain data/)).toBeTruthy();
  });
});
