/* eslint-env node */
/* global require, module, describe, test, expect, beforeEach, jest */
/**
 * The chain half of the balance check: reading x/mlcoin's per-activity
 * position ledger straight out of the module store
 * (services/chainPositionService.js).
 *
 * These fixtures are hand-written store values in the exact shape
 * activity_position.go writes: a `/abci_query` against path `/store/mlcoin/key`
 * whose key is the hex of the raw store key and whose value is base64 JSON.
 * Asserting against that shape is the point — the same curl against a running
 * node must produce the numbers these tests claim, and the reader's decode
 * rules (units, absent keys, corrupt records) are the parts a live chain cannot
 * be exercised on without one.
 *
 * The chain HTTP client is mocked at utils/chainClient, which is also what
 * keeps this process out of the axios/@cosmjs import graph.
 */
jest.mock('../utils/chainClient', () => ({
  get: jest.fn(),
  post: jest.fn(),
}));

jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const chainClient = require('../utils/chainClient');
const logger = require('../utils/logger');
const { config } = require('../config');
const chainPositions = require('../services/chainPositionService');

// Same source the service uses, so an environment that points at a different
// node cannot make these assertions lie.
const RPC = String(config.chain.rpc || 'http://127.0.0.1:26657').replace(/\/$/, '');
const REST = String(config.chain.rest || 'http://127.0.0.1:1317').replace(/\/$/, '');
const POSITIONS_PREFIX = chainPositions.PREFIX.positions;

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64');
// A store KEY is raw bytes, not JSON, so it is base64ed as written — which is
// exactly what the node returns in a prefix sweep's `key` field.
const keyB64 = (key) => Buffer.from(String(key), 'utf8').toString('base64');
const keyHex = (key) => `0x${Buffer.from(String(key), 'utf8').toString('hex')}`;

/**
 * Route the mocked client. `abci` is a map of raw store key → the value to
 * return (or `absent`); `prefix` answers the with_prefix sweep readPositions
 * makes; `emission` is the EmissionState REST body; `rpcDown` simulates a node
 * that is not there at all.
 */
function routeChain({ abci = {}, prefix = null, emission = null, rpcDown = false, storeError = null } = {}) {
  chainClient.get.mockImplementation(async (url, options = {}) => {
    if (rpcDown) throw new Error('connect ECONNREFUSED 127.0.0.1:26657');
    if (url.endsWith('/abci_query')) {
      if (options.params?.with_prefix) {
        if (storeError) return { data: { result: { response: { code: storeError.code, codespace: 'kvstore', log: 'key not found' } } } };
        return { data: { result: { response: { code: 0, height: 1234, values: prefix ?? [] } } } };
      }
      if (storeError) return { data: { result: { response: { code: storeError.code, codespace: 'kvstore', log: 'bad key' } } } };
      const raw = abci[options.params?.data];
      if (raw === undefined) return { data: { result: { response: { code: 0, height: 1234, value: '' } } } };
      return { data: { result: { response: { code: 0, height: 1234, value: raw } } } };
    }
    if (url.endsWith('/emission_state')) {
      if (!emission) throw new Error('emit down');
      return { data: emission };
    }
    throw new Error(`unexpected url ${url}`);
  });
}

const counters = (over = {}) => ({
  count: 0, mlcn: 0, minted: 0, burned: 0, kes_in: 0, kes_out: 0,
  fees: 0, fees_paid: 0, bank_minted: 0, ...over,
});

const position = (category, over = {}) => b64({
  category,
  lifetime: counters(),
  month: counters(),
  day: counters(),
  month_index: 0,
  day_index: 0,
  window_roll: { month_resets: 0, day_resets: 0 },
  first: { height: 0, time: 0 },
  last: { height: 0, time: 0 },
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  chainPositions._resetChainStateMirror();
});

describe('the raw read', () => {
  test('an abci_query addresses the mlcoin store with a hex key', async () => {
    routeChain({ abci: { [keyHex('p_mlcoin_intervals')]: b64({ daily: 5 }) } });
    await chainPositions.abciQuery('p_mlcoin_intervals');

    expect(chainClient.get).toHaveBeenCalledWith(`${RPC}/abci_query`, {
      params: { path: '/store/mlcoin/key', data: keyHex('p_mlcoin_intervals'), height: 0, prove: false },
      timeout: 8000,
    });
  });

  test('a prefix sweep asks for with_prefix and decodes each entry key', async () => {
    routeChain({ prefix: [{ key: keyB64(`${POSITIONS_PREFIX}sell`), value: position('sell') }] });
    const query = await chainPositions.abciQuery(POSITIONS_PREFIX, { withPrefix: true });

    expect(chainClient.get.mock.calls[0][1].params.with_prefix).toBe(true);
    expect(query.ok).toBe(true);
    expect(query.entries).toEqual([{ key: `${POSITIONS_PREFIX}sell`, valueB64: position('sell') }]);
  });

  test('an absent key is a fact, not an exception', async () => {
    routeChain({});
    await expect(chainPositions.abciQuery('supplyBaseline/value/'))
      .resolves.toMatchObject({ ok: true, found: false });
  });

  test('an unreachable node says so instead of returning a zero', async () => {
    routeChain({ rpcDown: true });
    await expect(chainPositions.abciQuery('p_mlcoin_intervals'))
      .resolves.toMatchObject({ ok: false, reason: expect.stringMatching(/^rpc_unreachable: /) });
  });

  test('a store error code is reported with its codespace', async () => {
    routeChain({ storeError: { code: 5 } });
    await expect(chainPositions.abciQuery('p_mlcoin_intervals'))
      .resolves.toMatchObject({ ok: false, reason: 'kvstore_5: bad key' });
  });

  test('a malformed response is its own reason', async () => {
    chainClient.get.mockResolvedValue({ data: { result: {} } });
    await expect(chainPositions.abciQuery('p_mlcoin_intervals'))
      .resolves.toMatchObject({ ok: false, reason: 'malformed_abci_response' });
  });
});

describe('readPositions — every category, recorded or not', () => {
  test('a hand-written store fixture decodes into base units and display units', async () => {
    routeChain({
      prefix: [
        { key: keyB64(`${POSITIONS_PREFIX}buy`), value: position('buy', { lifetime: counters({ count: 3, mlcn: 15_000_000, kes_in: 6200 }), month_index: 11, day_index: 17 }) },
        { key: keyB64(`${POSITIONS_PREFIX}sell`), value: position('sell', { lifetime: counters({ count: 2, mlcn: 40_000_000, kes_out: 2400, burned: 8_000_000 }), first: { height: 100, time: 1700000000 } }) },
      ],
      abci: {},
    });

    const read = await chainPositions.readPositions();

    expect(read.available).toBe(true);
    expect(read.populated).toBe(true);
    expect(read.height).toBe(1234);
    expect(read.unknown).toEqual([]);

    const buy = read.positions.buy;
    expect(buy.recorded).toBe(true);
    expect(buy.lifetime.mlcnBase).toBe(15_000_000);   // base units, exact
    expect(buy.lifetime.mlcn).toBe(15);               // display MLCNS
    expect(buy.lifetime.kesInCents).toBe(6200);
    expect(buy.lifetime.kesInKes).toBe(62);           // cents → KES
    expect(buy.monthIndex).toBe(11);
    expect(buy.dayIndex).toBe(17);

    const sell = read.positions.sell;
    expect(sell.lifetime.burnedBase).toBe(8_000_000);
    expect(sell.first).toEqual({ height: 100, time: 1700000000 });

    // A category the store never wrote is present, zeroed, and marked
    // unrecorded — so a screen can say "nothing settled" instead of guessing.
    expect(read.positions.burn).toMatchObject({ recorded: false });
    expect(read.positions.burn.lifetime.mlcnBase).toBe(0);
    expect(Object.keys(read.positions).sort()).toEqual([...chainPositions.CATEGORIES].sort());

    // Totals sum the known categories only.
    expect(read.totals.lifetime.count).toBe(5);
    expect(read.totals.lifetime.mlcnBase).toBe(55_000_000);
    expect(read.totals.lifetime.kesInKes).toBe(62);
    expect(read.totals.lifetime.kesOutKes).toBe(24);
  });

  test('an empty prefix is reported as unpopulated, not as a balanced chain', async () => {
    routeChain({ prefix: [] });
    const read = await chainPositions.readPositions();

    expect(read).toMatchObject({ available: true, populated: false, reason: null, unknown: [] });
    expect(read.positions.buy.recorded).toBe(false);
    expect(read.totals.lifetime.mlcnBase).toBe(0);
  });

  test('a category the chain knows and this reader does not is surfaced, not dropped', async () => {
    routeChain({
      prefix: [
        { key: keyB64(`${POSITIONS_PREFIX}buy`), value: position('buy', { lifetime: counters({ mlcn: 1_000_000 }) }) },
        { key: keyB64(`${POSITIONS_PREFIX}swap`), value: position('swap', { lifetime: counters({ mlcn: 9_000_000 }) }) },
      ],
    });

    const read = await chainPositions.readPositions();

    // Version skew has to be visible: silently folding `swap` into the totals
    // would understate nothing here, but silently DROPPING it would.
    expect(read.unknown).toHaveLength(1);
    expect(read.unknown[0].key).toBe('swap');
    expect(read.unknown[0].position.lifetime.mlcnBase).toBe(9_000_000);
    expect(read.positions.swap).toBeUndefined();
    expect(read.totals.lifetime.mlcnBase).toBe(1_000_000);
  });

  test('a value that is not the expected JSON is an unknown entry with its error', async () => {
    routeChain({ prefix: [{ key: keyB64(`${POSITIONS_PREFIX}buy`), value: Buffer.from('not json at all').toString('base64') }] });

    const read = await chainPositions.readPositions();
    expect(read.positions.buy.recorded).toBe(false);
    expect(read.unknown).toHaveLength(1);
    expect(read.unknown[0]).toMatchObject({ key: 'buy', error: expect.stringMatching(/is not the JSON this reader expects/) });
  });

  test('a counter that cannot be totalled exactly is refused, not rounded', async () => {
    routeChain({
      prefix: [{ key: keyB64(`${POSITIONS_PREFIX}buy`), value: position('buy', { lifetime: counters({ mlcn: 9_999_999_999_999_999_999 }) }) }],
    });

    await expect(chainPositions.readPositions()).rejects.toThrow(/exceeds the exact-integer range/);
  });

  test('a garbage counter is reported as unreadable', async () => {
    routeChain({
      prefix: [{ key: keyB64(`${POSITIONS_PREFIX}sell`), value: position('sell', { lifetime: counters({ mlcn: 'twelve' }) }) }],
    });

    await expect(chainPositions.readPositions()).rejects.toThrow(/unreadable mlcn: twelve/);
  });

  test('an unreachable chain gives every category as unrecorded and states why', async () => {
    routeChain({ rpcDown: true });
    const read = await chainPositions.readPositions();

    expect(read.available).toBe(false);
    expect(read.populated).toBeUndefined();
    expect(read.reason).toMatch(/^rpc_unreachable/);
    expect(Object.values(read.positions).every((p) => p.recorded === false)).toBe(true);
    expect(read.totals.lifetime.mlcnBase).toBe(0);
  });
});

describe('the other store records', () => {
  test('the supply baseline decodes captured state and both unit forms', async () => {
    routeChain({
      abci: { [keyHex(chainPositions.PREFIX.supplyBaseline)]: b64({
        captured: true, ledger_populated_at: true, height: 900, time: 1700000000,
        circulating: 500_000_000, total_supply: 670_000_000_000_000,
      }) },
    });

    const baseline = await chainPositions.readSupplyBaseline();
    expect(baseline).toMatchObject({
      available: true, captured: true, ledgerPopulatedAt: true,
      height_captured: 900, circulatingBase: 500_000_000, circulating: 500,
      totalSupplyBase: 670_000_000_000_000, totalSupply: 670_000_000,
    });
  });

  test('no baseline recorded is availability without capture', async () => {
    routeChain({});
    await expect(chainPositions.readSupplyBaseline())
      .resolves.toMatchObject({ available: true, captured: false, reason: 'no_baseline_recorded' });
  });

  test('a baseline beyond the exact-integer range is refused', async () => {
    routeChain({
      abci: { [keyHex(chainPositions.PREFIX.supplyBaseline)]: b64({ captured: true, circulating: 9_999_999_999_999_999_999 }) },
    });
    await expect(chainPositions.readSupplyBaseline()).rejects.toThrow(/exceeds the exact-integer range/);
  });

  test('the conversion window reports its own "not yet ticked" state', async () => {
    routeChain({});
    await expect(chainPositions.readConversionWindow())
      .resolves.toMatchObject({ available: true, published: false, reason: 'not_yet_ticked' });

    routeChain({
      abci: { [keyHex(chainPositions.PREFIX.conversionWindow)]: b64({
        badge_window_open: true, all_users_window_open: false,
        badge_day_of_month: 15, all_users_day_of_month: 27, all_users_month: 12,
        reason: 'scheduled', updated_at_height: 44,
      }) },
    });
    await expect(chainPositions.readConversionWindow()).resolves.toMatchObject({
      available: true, published: true, badgeWindowOpen: true, allUsersWindowOpen: false,
      badgeDayOfMonth: 15, allUsersDayOfMonth: 27, allUsersMonth: 12, updatedAtHeight: 44,
    });
  });

  test('intervals and accumulated fees read as figures, not guesses', async () => {
    routeChain({
      abci: {
        [keyHex(chainPositions.PREFIX.intervals)]: b64({
          daily: 86_400, weekly: 604_800, monthly: 2_592_000,
          badge_conversion_day: 15, non_badge_conversion_mon: 12, non_badge_conversion_day: 27,
        }),
        [keyHex(chainPositions.PREFIX.feesAccumulated)]: b64({ transaction_fees: 2_500_000, sell_fee_reserve: 750_000 }),
      },
    });

    await expect(chainPositions.readIntervals()).resolves.toMatchObject({
      available: true,
      intervals: { daily: 86_400, weekly: 604_800, monthly: 2_592_000, badgeDayOfMonth: 15, nonBadgeMonth: 12, nonBadgeDay: 27 },
    });
    await expect(chainPositions.readFeesAccumulated()).resolves.toMatchObject({
      available: true, transactionFeesBase: 2_500_000, transactionFees: 2.5, sellFeeReserve: 0.75,
    });
  });

  test('unset intervals and fees stay distinguishable from zero', async () => {
    routeChain({});
    await expect(chainPositions.readIntervals()).resolves.toMatchObject({ available: true, intervals: null, reason: 'unset' });
    await expect(chainPositions.readFeesAccumulated()).resolves.toMatchObject({ available: true, transactionFeesBase: 0, reason: 'unset' });
  });

  test('EmissionState comes over REST, because it is a proto message', async () => {
    routeChain({
      emission: { emission_state: { total_supply: '670000000000000', circulating: '120000000000', emitted_total: '30000000000', burned_total: '4000000000', monthly_cap: '50000000000', daily_limit: '2000000000', current_month: 11, current_day: 17, burn_rate_bps: 50 } },
    });

    const emission = await chainPositions.readEmissionState();
    expect(emission.available).toBe(true);
    expect(emission.circulatingBase).toBe(120_000_000_000);
    expect(emission.circulating).toBe(120_000);
    expect(emission.totalSupply).toBe(670_000_000);
    expect(emission.burnRateBps).toBe(50);
    expect(chainClient.get).toHaveBeenCalledWith(`${REST}/tmp/marketplace/mlcoin/v1/emission_state`, { timeout: 5000 });
  });

  test('an unreadable EmissionState is a reason, never a zero supply', async () => {
    routeChain({ emission: null });
    await expect(chainPositions.readEmissionState())
      .resolves.toMatchObject({ available: false, reason: expect.stringMatching(/^emission_state_unreadable/) });

    chainClient.get.mockResolvedValue({ data: {} });
    await expect(chainPositions.readEmissionState())
      .resolves.toMatchObject({ available: false, reason: 'empty_emission_state_response' });
  });
});

describe('the mirror', () => {
  const fullChain = () => routeChain({
    prefix: [{ key: keyB64(`${POSITIONS_PREFIX}buy`), value: position('buy', { lifetime: counters({ count: 1, mlcn: 1_000_000, kes_in: 6200 }) }) }],
    abci: { [keyHex(chainPositions.PREFIX.supplyBaseline)]: b64({ captured: true, circulating: 1_000_000 }) },
    emission: { emission_state: { total_supply: '670000000000000', circulating: '1000000' } },
  });

  test('one read fills seven store queries and a second call is served from the mirror', async () => {
    fullChain();
    const first = await chainPositions.getChainState();
    const queriesAfterFirst = chainClient.get.mock.calls.length;
    const second = await chainPositions.getChainState();

    expect(queriesAfterFirst).toBe(6);          // 5 singles + the prefix sweep…
    expect(chainClient.get).toHaveBeenNthCalledWith(1, `${RPC}/abci_query`, expect.anything());
    expect(second).toBe(first);                 // the identical object, not a re-read
    expect(chainClient.get.mock.calls).toHaveLength(queriesAfterFirst);
    expect(chainPositions.getChainStateStatus()).toMatchObject({ mirrored: true, reads: 1, failures: 0, ledgerPopulated: true });
  });

  test('concurrent readers share one chain read', async () => {
    fullChain();
    const [a, b] = await Promise.all([chainPositions.getChainState(), chainPositions.getChainState()]);
    expect(a).toBe(b);
    expect(chainClient.get.mock.calls).toHaveLength(6);
  });

  test('force bypasses it, and invalidation makes the next reader re-read', async () => {
    fullChain();
    await chainPositions.getChainState();
    await chainPositions.getChainState({ force: true });
    expect(chainClient.get.mock.calls).toHaveLength(12);

    chainPositions.invalidateChainState();
    expect(chainPositions.getChainStateStatus().mirrored).toBe(false);
    await chainPositions.getChainState();
    expect(chainClient.get.mock.calls).toHaveLength(18);
  });

  test('a failed read throws with the state attached, and the status keeps the reason', async () => {
    routeChain({ rpcDown: true, emission: null });
    await expect(chainPositions.getChainState())
      .rejects.toThrow('rpc_unreachable: connect ECONNREFUSED 127.0.0.1:26657');

    const status = chainPositions.getChainStateStatus();
    expect(status).toMatchObject({ mirrored: false, reads: 0, failures: 1 });
    expect(status.lastError.reason).toMatch(/rpc_unreachable/);
    expect(logger.warn).toHaveBeenCalledWith('chainPosition', 'on-chain position ledger unreadable', expect.objectContaining({ reason: expect.stringMatching(/rpc_unreachable/) }));

    // The consumer that matters (balanceParityService) reads err.state, so the
    // failure must carry the same honest unavailability as a partial read.
    const err = await chainPositions.getChainState().catch((e) => e);
    expect(err.state.available).toBe(false);
    expect(err.state.unavailableReason).toMatch(/rpc_unreachable/);
    expect(err.state.positions.available).toBe(false);
    expect(err.state.emission.available).toBe(false);
    expect(err.state.positions.positions.buy.recorded).toBe(false);
  });

  test('a readable position ledger with an unreadable EmissionState is unavailable', async () => {
    routeChain({ prefix: [], abci: {} });   // emission throws
    const err = await chainPositions.getChainState().catch((e) => e);
    expect(err.state.available).toBe(false);
    expect(err.state.unavailableReason).toMatch(/emission_state_unreadable/);
    expect(err.state.positions.available).toBe(true);
  });

  test('a successful read clears the recorded failure', async () => {
    routeChain({ rpcDown: true, emission: null });
    await chainPositions.getChainState().catch(() => {});
    expect(chainPositions.getChainStateStatus().failures).toBe(1);

    fullChain();
    await chainPositions.getChainState({ force: true });
    const status = chainPositions.getChainStateStatus();
    expect(status).toMatchObject({ failures: 1, reads: 1, lastError: null });
    expect(status.lastSuccessAt).toEqual(expect.any(String));
  });
});
