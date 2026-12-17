/**
 * GET /api/search — federated lookup contract.
 *
 * The route fans out to explorer (blocks/txs), chain REST (validators) and
 * Mongo (campaigns, marketplace listings, community posts, EDU resources).
 * Tests pin down:
 *
 *  1. Free-text search only ever sees public rows: active listings, visible
 *     top-level community posts, published EDU resources, active campaigns.
 *     Paused/removed/draft content must never leak through search.
 *  2. User input is regex-escaped before it reaches Mongo, so a query like
 *     ".*" matches the literal two characters instead of every document.
 *  3. Responses expose only public projection fields — no seller address,
 *     owner id, stored filename or moderation flag.
 *  4. Query shape gates explorer lookups: bare integers only try a block
 *     height, 64-hex strings only try a tx hash.
 *  5. Any one backend failing degrades to an empty bucket, not a 500.
 */
const express = require('express');
const request = require('supertest');

jest.mock('axios');
jest.mock('../services/explorerService', () => ({
  getBlock: jest.fn(),
  getTransaction: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({ find: jest.fn() }));
jest.mock('../models/MarketplaceListing', () => ({ find: jest.fn() }));
jest.mock('../models/CommunityPost', () => ({ find: jest.fn() }));
jest.mock('../models/EduResource', () => ({ find: jest.fn() }));

const axios = require('axios');
const explorer = require('../services/explorerService');
const Campaign = require('../models/Campaign');
const MarketplaceListing = require('../models/MarketplaceListing');
const CommunityPost = require('../models/CommunityPost');
const EduResource = require('../models/EduResource');

const router = require('../routes/search');

function makeChain(value) {
  const node = {
    limit: jest.fn(() => node),
    lean: jest.fn(() => Promise.resolve(value)),
  };
  return node;
}

function buildApp() {
  const app = express();
  app.use('/api/search', router);
  return app;
}

beforeEach(() => {
  jest.resetAllMocks();
  axios.get.mockResolvedValue({ data: { validators: [] } });
  Campaign.find.mockReturnValue(makeChain([]));
  MarketplaceListing.find.mockReturnValue(makeChain([]));
  CommunityPost.find.mockReturnValue(makeChain([]));
  EduResource.find.mockReturnValue(makeChain([]));
});

describe('blank query', () => {
  test('returns every bucket empty and touches no backend', async () => {
    const res = await request(buildApp()).get('/api/search?q=');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      query: '',
      blocks: [],
      txs: [],
      validators: [],
      campaigns: [],
      listings: [],
      posts: [],
      eduResources: [],
    });
    expect(axios.get).not.toHaveBeenCalled();
    expect(Campaign.find).not.toHaveBeenCalled();
    expect(MarketplaceListing.find).not.toHaveBeenCalled();
    expect(CommunityPost.find).not.toHaveBeenCalled();
    expect(EduResource.find).not.toHaveBeenCalled();
  });
});

describe('free-text search', () => {
  test('queries only public rows and projects public fields', async () => {
    Campaign.find.mockReturnValue(
      makeChain([
        { _id: 'c1', title: 'Follow us', description: 'd', platform: 'x', rate_per_task: 5, budget_remaining: 100 },
      ])
    );
    MarketplaceListing.find.mockReturnValue(
      makeChain([
        {
          _id: 'l1',
          title: 'Maize seeds',
          description: 'Improved seed',
          category: 'agriculture',
          kind: 'product',
          price: 500,
          sellerName: 'Jane',
          sellerUserId: 'user-secret',
          sellerAddress: 'mall1secretaddress',
          status: 'active',
        },
      ])
    );
    CommunityPost.find.mockReturnValue(
      makeChain([
        {
          _id: 'p1',
          text: 'Maize harvest tips',
          authorId: 'user-1',
          removed: false,
          status: 'published',
          parentId: null,
        },
      ])
    );
    EduResource.find.mockReturnValue(
      makeChain([
        {
          _id: 'e1',
          title: 'Maize guide',
          description: 'Planting handbook',
          category: 'agriculture',
          authorName: 'Dr. Mwangi',
          status: 'published',
          fileName: 'internal-stored-name.pdf',
        },
      ])
    );

    const res = await request(buildApp()).get('/api/search?q=maize');

    expect(res.status).toBe(200);
    expect(res.body.campaigns).toEqual([
      { id: 'c1', title: 'Follow us', description: 'd', platform: 'x', rate_per_task: 5, budget_remaining: 100 },
    ]);
    expect(res.body.listings).toEqual([
      {
        id: 'l1',
        title: 'Maize seeds',
        description: 'Improved seed',
        category: 'agriculture',
        kind: 'product',
        price: 500,
        sellerName: 'Jane',
        createdAt: undefined,
      },
    ]);
    expect(res.body.posts).toEqual([
      { id: 'p1', text: 'Maize harvest tips', authorId: 'user-1', createdAt: undefined },
    ]);
    expect(res.body.eduResources).toEqual([
      {
        id: 'e1',
        title: 'Maize guide',
        description: 'Planting handbook',
        category: 'agriculture',
        authorName: 'Dr. Mwangi',
        createdAt: undefined,
      },
    ]);

    expect(JSON.stringify(res.body)).not.toContain('sellerUserId');
    expect(JSON.stringify(res.body)).not.toContain('sellerAddress');
    expect(JSON.stringify(res.body)).not.toContain('internal-stored-name');

    const campaignArg = Campaign.find.mock.calls[0][0];
    expect(campaignArg.status).toBe('active');
    expect(campaignArg.$or).toEqual([
      { title: { $regex: 'maize', $options: 'i' } },
      { description: { $regex: 'maize', $options: 'i' } },
      { platform: { $regex: 'maize', $options: 'i' } },
    ]);

    const listingArg = MarketplaceListing.find.mock.calls[0][0];
    expect(listingArg.status).toBe('active');
    expect(listingArg.$or).toEqual([
      { title: { $regex: 'maize', $options: 'i' } },
      { description: { $regex: 'maize', $options: 'i' } },
      { tags: { $regex: 'maize', $options: 'i' } },
    ]);
    expect(MarketplaceListing.find.mock.results[0].value.limit).toHaveBeenCalledWith(10);

    const postArg = CommunityPost.find.mock.calls[0][0];
    expect(postArg).toEqual({
      removed: false,
      status: { $nin: ['pending', 'rejected'] },
      parentId: null,
      text: { $regex: 'maize', $options: 'i' },
    });
    expect(CommunityPost.find.mock.results[0].value.limit).toHaveBeenCalledWith(10);

    const eduArg = EduResource.find.mock.calls[0][0];
    expect(eduArg.status).toBe('published');
    expect(eduArg.$or).toEqual([
      { title: { $regex: 'maize', $options: 'i' } },
      { description: { $regex: 'maize', $options: 'i' } },
      { authorName: { $regex: 'maize', $options: 'i' } },
    ]);
    expect(EduResource.find.mock.results[0].value.limit).toHaveBeenCalledWith(10);
  });

  test('regex metacharacters are escaped before reaching Mongo', async () => {
    const res = await request(buildApp()).get(`/api/search?q=${encodeURIComponent('.*(a+)[b]')}`);

    expect(res.status).toBe(200);
    const escaped = '\\.\\*\\(a\\+\\)\\[b\\]';
    expect(Campaign.find.mock.calls[0][0].$or[0].title.$regex).toBe(escaped);
    expect(MarketplaceListing.find.mock.calls[0][0].$or[0].title.$regex).toBe(escaped);
    expect(CommunityPost.find.mock.calls[0][0].text.$regex).toBe(escaped);
    expect(EduResource.find.mock.calls[0][0].$or[0].title.$regex).toBe(escaped);
  });

  test('matches validator monikers case-insensitively and rounds commission', async () => {
    axios.get.mockResolvedValue({
      data: {
        validators: [
          {
            operator_address: 'mallvaloper1abc',
            description: { moniker: 'Mallchain One' },
            commission: { commission_rates: { rate: '0.05' } },
            status: 'BOND_STATUS_BONDED',
          },
          {
            operator_address: 'mallvaloper1xyz',
            description: { moniker: 'Other' },
            commission: { commission_rates: { rate: '0.1' } },
            status: 'BOND_STATUS_BONDED',
          },
        ],
      },
    });

    const res = await request(buildApp()).get('/api/search?q=MALLCHAIN');

    expect(res.status).toBe(200);
    expect(res.body.validators).toEqual([
      { operatorAddress: 'mallvaloper1abc', name: 'Mallchain One', commission: 5, status: 'BOND_STATUS_BONDED' },
    ]);
  });

  test('truncates oversized queries to 80 characters', async () => {
    const q = 'a'.repeat(120);
    const res = await request(buildApp()).get(`/api/search?q=${q}`);

    expect(res.status).toBe(200);
    expect(res.body.query).toBe('a'.repeat(80));
    expect(Campaign.find.mock.calls[0][0].$or[0].title.$regex).toBe('a'.repeat(80));
  });
});

describe('query-shape gating', () => {
  test('a bare integer only looks up a block height', async () => {
    explorer.getBlock.mockResolvedValue({ block: { height: 42, txCount: 1 } });

    const res = await request(buildApp()).get('/api/search?q=42');

    expect(res.status).toBe(200);
    expect(explorer.getBlock).toHaveBeenCalledWith('42');
    expect(explorer.getTransaction).not.toHaveBeenCalled();
    expect(res.body.blocks).toEqual([{ block: { height: 42, txCount: 1 } }]);
  });

  test('a 64-hex string only looks up a transaction hash', async () => {
    const hash = 'ab'.repeat(32);
    explorer.getTransaction.mockResolvedValue({ transaction: { txHash: hash, height: 9, success: true } });

    const res = await request(buildApp()).get(`/api/search?q=${hash}`);

    expect(res.status).toBe(200);
    expect(explorer.getTransaction).toHaveBeenCalledWith(hash);
    expect(explorer.getBlock).not.toHaveBeenCalled();
    expect(res.body.txs).toEqual([{ transaction: { txHash: hash, height: 9, success: true } }]);
  });
});

describe('degradation', () => {
  test('a failing backend empties only its own bucket', async () => {
    const failing = () => ({
      limit: jest.fn().mockReturnThis(),
      lean: jest.fn().mockRejectedValue(new Error('mongo down')),
    });
    Campaign.find.mockImplementation(failing);
    MarketplaceListing.find.mockImplementation(failing);
    CommunityPost.find.mockImplementation(failing);
    EduResource.find.mockImplementation(failing);
    axios.get.mockRejectedValue(new Error('rest down'));
    explorer.getBlock.mockRejectedValue(new Error('rpc down'));

    const res = await request(buildApp()).get('/api/search?q=42');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.blocks).toEqual([]);
    expect(res.body.validators).toEqual([]);
    expect(res.body.campaigns).toEqual([]);
    expect(res.body.listings).toEqual([]);
    expect(res.body.posts).toEqual([]);
    expect(res.body.eduResources).toEqual([]);
  });
});
