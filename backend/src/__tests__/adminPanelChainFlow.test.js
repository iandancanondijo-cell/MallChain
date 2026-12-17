const request = require('supertest');
const express = require('express');

jest.mock('axios', () => {
  const get = jest.fn();
  const instance = () => ({
    get: jest.fn(),
    post: jest.fn(),
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  });
  return { get, post: jest.fn(), create: jest.fn(instance), interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } } };
});

jest.mock('../models/user', () => ({ findOne: jest.fn(), findById: jest.fn(), decryptUserPii: (u) => u }));
jest.mock('../models/AuditLog', () => ({ create: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../models/ValidatorApplication', () => ({}));
jest.mock('../models/kyc', () => ({}));
jest.mock('../models/TaskSubmission', () => ({}));
jest.mock('../models/LiquidityReconciliation', () => ({}));
jest.mock('../models/WithdrawalRequest', () => ({}));
jest.mock('../middleware/adminAuth', () => ({
  requireAdmin: (req, res, next) => {
    req.user = { _id: 'admin1', email: 'admin@x.com', role: 'admin', adminCategory: 'blockchain' };
    next();
  },
  requireSuperAdmin: (req, res, next) => next(),
}));
jest.mock('../models/BurnPolicy', () => ({ BurnPolicy: {}, DynamicBurnThreshold: {} }));
jest.mock('../models/TreasuryLedger', () => ({}));
jest.mock('../models/MaintenanceMode', () => ({}));
jest.mock('../middleware/maintenanceMode', () => ({ invalidateCache: jest.fn() }));
jest.mock('../models/Campaign', () => ({}));
jest.mock('../models/WalletTransaction', () => ({}));
jest.mock('../models/BadgePurchase', () => ({ find: jest.fn(), countDocuments: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/BadgeIssuance', () => ({ find: jest.fn(), countDocuments: jest.fn(), create: jest.fn() }));
jest.mock('../services/badgeService', () => ({ getUserBadgeInfo: jest.fn() }));
jest.mock('../services/badgeTxBuilder', () => ({ issueBadgeFromMnemonic: jest.fn() }));
jest.mock('../services/notify', () => ({ notify: jest.fn(), notifyUser: jest.fn() }));

const axios = require('axios');
const adminPanel = require('../routes/adminPanel');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminPanel);
  return app;
}

function mockChainGet(url) {
    if (url.includes('/node_info')) {
      return Promise.resolve({
        data: {
          default_node_info: { network: 'mallchain-1', version: '0.38.19', moniker: 'AvastaIan' },
          sync_info: { catching_up: false },
        },
      });
    }
    if (url.includes('/blocks/latest')) {
      return Promise.resolve({
        data: {
          block_id: { hash: 'BLOCKHASH' },
          block: { header: { height: '313338', time: '2026-12-15T14:51:38Z' } },
        },
      });
    }
    if (url.includes('/net_info')) {
      return Promise.resolve({ data: { n_peers: '2', peers: [] } });
    }
    if (url.includes('/txs?events=tx.height')) {
      return Promise.resolve({ data: { tx_responses: [] } });
    }
    if (url.endsWith('/status')) {
      return Promise.resolve({
        data: {
          result: {
            node_info: {
              id: '57c770cb4072eaf15bf1314a35c43acb827c09a2',
              listen_addr: 'tcp://0.0.0.0:26656',
              network: 'mallchain-1',
              version: '0.38.19',
              moniker: 'AvastaIan',
              other: { tx_index: 'on', rpc_address: 'tcp://127.0.0.1:26657' },
            },
            sync_info: { latest_app_hash: 'APPHASH', catching_up: false, latest_block_hash: 'BLOCKHASH' },
            validator_info: { address: 'VALADDR', voting_power: '1000' },
          },
        },
      });
    }
    if (url.includes('/num_unconfirmed_txs')) {
      return Promise.resolve({ data: { result: { n_txs: '3', total: '3', total_bytes: '640', txs: [] } } });
    }
    if (url.includes('/ibc/core/connection/v1/connections')) {
      return Promise.resolve({
        data: {
          connections: [{
            id: 'connection-localhost',
            client_id: '09-localhost',
            state: 'STATE_OPEN',
            counterparty: { client_id: '09-localhost', connection_id: 'connection-localhost' },
          }],
          height: { revision_number: '1', revision_height: '313635' },
        },
      });
    }
    if (url.includes('/ibc/core/channel/v1/channels')) {
      return Promise.resolve({
        data: { channels: [], height: { revision_number: '1', revision_height: '313635' } },
      });
    }
    if (url.includes('/cosmos/staking/v1beta1/validators')) {
      return Promise.resolve({
        data: {
          validators: [{
            operator_address: 'mallvaloper130ec9f903l5ylmztxzwzawpywy2s43xr5j6h0s',
            consensus_pubkey: { key: 'N8pZavyOJM/rhoRf92wTWlBO0lSGwFC/pE/Ri3vKZQw=' }, // gitleaks:allow (test fixture, not a secret)
            status: 'BOND_STATUS_BONDED',
            tokens: '1000000000',
            delegator_shares: '1000000000.000000000000000000',
            description: { moniker: 'validator1' },
            commission: {
              commission_rates: { rate: '0.100000000000000000', max_rate: '0.200000000000000000', max_change_rate: '0.010000000000000000' },
              update_time: '2024-01-01T00:00:00Z',
            },
            min_self_delegation: '1',
            unbonding_time: '1970-01-01T00:00:00Z',
            jailed: false,
          }],
        },
      });
    }
    if (url.includes('/cosmos/staking/v1beta1/pool')) {
      return Promise.resolve({ data: { pool: { bonded_tokens: '1000000000', not_bonded_tokens: '0' } } });
    }
    if (url.includes('/cosmos/slashing/v1beta1/signing_infos')) {
      return Promise.resolve({
        data: {
          info: [{
            address: 'mallvalcons137s3z486unk0kd9vlf72mzc8ss04h4nkm7vvf3',
            start_height: '0',
            index_offset: '605469',
            jailed_until: '1970-01-01T00:00:00Z',
            tombstoned: false,
            missed_blocks_counter: '0',
          }],
          pagination: { next_key: null, total: '1' },
        },
      });
    }
    if (url.includes('/cosmos/slashing/v1beta1/params')) {
      return Promise.resolve({
        data: {
          params: {
            signed_blocks_window: '100',
            min_signed_per_window: '0.500000000000000000',
            downtime_jail_duration: '600s',
            slash_fraction_double_sign: '0.050000000000000000',
            slash_fraction_downtime: '0.010000000000000000',
          },
        },
      });
    }
    if (url.includes('/v1/sys/health')) {
      return Promise.resolve({ status: 429, data: { initialized: true } });
    }
    return Promise.reject(new Error(`unexpected ${url}`));
}

function mockChain() {
  axios.get.mockImplementation(mockChainGet);
}

describe('GET /api/admin/chain/status', () => {
  beforeEach(() => { jest.clearAllMocks(); mockChain(); });

  test('merges REST identity/block with RPC mempool and consensus metadata', async () => {
    const res = await request(buildApp()).get('/api/admin/chain/status');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.status).toMatchObject({
      blockHeight: 313338,
      chainId: 'mallchain-1',
      moniker: 'AvastaIan',
      peerCount: 2,
      nodeId: '57c770cb4072eaf15bf1314a35c43acb827c09a2',
      listenAddr: 'tcp://0.0.0.0:26656',
      txIndex: 'on',
      latestAppHash: 'APPHASH',
      validatorAddress: 'VALADDR',
      votingPower: 1000,
      mempoolTxCount: 3,
      mempoolBytes: 640,
      rpcReachable: true,
      restReachable: true,
    });
  });

  test('keeps the REST half when the RPC surface is unreachable', async () => {
    axios.get.mockImplementation((url) => {
      if (url.includes('26657') || url.endsWith('/status') || url.includes('/num_unconfirmed_txs')) {
        return Promise.reject(new Error('rpc down'));
      }
      return Promise.resolve({
        data: url.includes('/blocks/latest')
          ? { block_id: { hash: 'BLOCKHASH' }, block: { header: { height: '42', time: '2026-12-15T14:51:38Z' } } }
          : url.includes('/net_info')
            ? { data: { n_peers: '0', peers: [] } }
            : { data: { default_node_info: { network: 'mallchain-1', version: '0.38.19', moniker: 'AvastaIan' }, sync_info: { catching_up: false } } },
      });
    });

    const res = await request(buildApp()).get('/api/admin/chain/status');

    expect(res.body.status.blockHeight).toBe(42);
    expect(res.body.status.rpcReachable).toBe(false);
    expect(res.body.status.mempoolTxCount).toBeNull();
  });
});

describe('GET /api/admin/chain/flow', () => {
  const prevVaultAddr = process.env.VAULT_ADDR;
  const prevRedis = global.redisClient;

  beforeEach(() => {
    jest.clearAllMocks();
    mockChain();
    process.env.VAULT_ADDR = 'http://127.0.0.1:8200';
    global.redisClient = { ping: jest.fn().mockResolvedValue('PONG') };
  });

  afterEach(() => {
    if (prevVaultAddr === undefined) delete process.env.VAULT_ADDR;
    else process.env.VAULT_ADDR = prevVaultAddr;
    global.redisClient = prevRedis;
  });

  test('aggregates chain, dependency and traffic state in one admin read', async () => {
    const res = await request(buildApp()).get('/api/admin/chain/flow');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const { flow } = res.body;
    expect(flow.chain.mempoolTxCount).toBe(3);
    expect(flow.chain.mempoolBytes).toBe(640);
    expect(flow.ibc.reachable).toBe(true);
    expect(flow.ibc.height).toBe(313635);
    expect(flow.ibc.counts).toEqual({ connections: 1, openConnections: 1, channels: 0, openChannels: 0 });
    expect(flow.ibc.connections[0]).toMatchObject({
      id: 'connection-localhost',
      clientId: '09-localhost',
      state: 'STATE_OPEN',
      counterpartyClientId: '09-localhost',
    });
    expect(flow.backend.vault.status).toBe('sealed');
    expect(flow.backend.redis.status).toBe('ok');
    expect(flow.backend.aml).toHaveProperty('status');
    expect(flow.traffic).not.toBeNull();
    expect(flow.traffic.sse).toHaveProperty('activeClients');
    expect(flow.traffic.websocket).toHaveProperty('activeConnections');
    expect(flow.traffic.slo).toHaveProperty('latency');
    expect(flow.traffic.database).toHaveProperty('slowQueries');
    expect(Array.isArray(flow.backend.degradations)).toBe(true);
  });
});

describe('GET /api/admin/chain/validators', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockChain();
  });

  test('derives consensus address and merges signing info + staking detail', async () => {
    const res = await request(buildApp()).get('/api/admin/chain/validators');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.bondedTokens).toBe('1000000000');
    expect(res.body.slashing).toMatchObject({
      reachable: true,
      signedBlocksWindow: 100,
      minSignedPerWindow: 50,
      downtimeJailDuration: '600s',
      error: null,
    });
    expect(res.body.validators[0]).toMatchObject({
      moniker: 'validator1',
      consensusAddress: 'mallvalcons137s3z486unk0kd9vlf72mzc8ss04h4nkm7vvf3',
      status: 'BOND_STATUS_BONDED',
      tokens: '1000000000',
      commission: '0.100000000000000000',
      commissionMaxRate: '0.200000000000000000',
      commissionMaxChangeRate: '0.010000000000000000',
      minSelfDelegation: '1',
      delegatorShares: '1000000000.000000000000000000',
      missedBlocks: 0,
      uptimePercent: 100,
      signedBlocksWindow: 100,
      tombstoned: false,
    });
  });

  test('reports signing telemetry as unknown when slashing queries fail, never 100%', async () => {
    axios.get.mockImplementation((url) => {
      if (url.includes('/cosmos/slashing/')) return Promise.reject(new Error('slashing down'));
      return mockChainGet(url);
    });

    const res = await request(buildApp()).get('/api/admin/chain/validators');

    expect(res.status).toBe(200);
    expect(res.body.slashing.reachable).toBe(false);
    expect(res.body.validators[0].uptimePercent).toBeNull();
    expect(res.body.validators[0].missedBlocks).toBeNull();
    expect(res.body.validators[0].tombstoned).toBeNull();
    expect(res.body.validators[0].moniker).toBe('validator1');
  });
});
