const request = require('supertest');
const express = require('express');

jest.mock('axios');
const axios = require('axios');

const economyRouter = require('../routes/economy');

// The named wallets this route reports are configured in the module
// (WALLET_ADDRESSES). The test only needs their keys, not their values, so it
// asserts on the set of keys and on per-key status rather than on addresses.
const NAMED_WALLETS = ['founder', 'afa', 'orthopharm', 'team'];

function chainNotFound() {
  const err = new Error('Request failed with status code 404');
  err.response = { status: 404, data: { code: 5, message: 'rpc error: code = NotFound desc = not found: key not found' } };
  throw err;
}

describe('GET /api/economy/wallets', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use('/api/economy', economyRouter);
  });

  beforeEach(() => jest.clearAllMocks());

  test('reads every named wallet by address, not from the balance list', async () => {
    axios.get.mockImplementation(async (url) => {
      if (url.includes('/wallet_balance/mall')) {
        return { data: { wallet_balance: { address: url.split('/').pop(), balance: '1500000000000' } } };
      }
      throw new Error(`unexpected REST call: ${url}`);
    });

    const res = await request(app).get('/api/economy/wallets');

    expect(res.status).toBe(200);
    expect(Object.keys(res.body.wallets).sort()).toEqual([...NAMED_WALLETS].sort());
    // 1_500_000_000_000 base units / 10^6
    expect(res.body.wallets.founder.balance).toBe(1500000);
    expect(axios.get.mock.calls.filter(([u]) => u.endsWith('/wallet_balance')).length).toBe(0);
  });

  test('reports a wallet with no on-chain record as 0, not as missing', async () => {
    // Selecting by call ordinal rather than by address keeps this test honest
    // if WALLET_ADDRESSES is ever re-keyed: Promise.all over Object.entries
    // issues the requests in declaration order.
    let n = 0;
    axios.get.mockImplementation(async () => {
      n += 1;
      if (n === 1) return chainNotFound();
      return { data: { wallet_balance: { balance: '3000000000' } } };
    });

    const res = await request(app).get('/api/economy/wallets');

    expect(res.status).toBe(200);
    expect(res.body.wallets[NAMED_WALLETS[0]].balance).toBe(0);
    // The wallets that answered must not be dragged down by the one that 404s.
    expect(res.body.wallets[NAMED_WALLETS[1]].balance).toBe(3000);
  });

  test('leaves a wallet unreadable (non-404) as null so callers can tell the difference', async () => {
    let n = 0;
    axios.get.mockImplementation(async () => {
      n += 1;
      if (n === 2) {
        const err = new Error('timeout of 2000ms exceeded');
        err.code = 'ECONNABORTED';
        throw err;
      }
      return { data: { wallet_balance: { balance: '3000000000' } } };
    });

    const res = await request(app).get('/api/economy/wallets');

    expect(res.body.wallets[NAMED_WALLETS[1]].balance).toBeNull();
    expect(res.body.wallets[NAMED_WALLETS[2]].balance).toBe(3000);
  });

  test('a dead chain returns every named wallet with a null balance instead of an empty object', async () => {
    axios.get.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1317'));

    const res = await request(app).get('/api/economy/wallets');

    expect(res.status).toBe(200);
    expect(Object.keys(res.body.wallets)).toHaveLength(NAMED_WALLETS.length);
    for (const key of NAMED_WALLETS) expect(res.body.wallets[key].balance).toBeNull();
  });

  test('keeps the locked/unlocked flags from configuration', async () => {
    axios.get.mockResolvedValue({ data: { wallet_balance: { balance: '0' } } });

    const res = await request(app).get('/api/economy/wallets');

    expect(res.body.wallets.founder.locked).toBe('locked');
    expect(res.body.wallets.team.locked).toBe('unlocked');
  });
});
