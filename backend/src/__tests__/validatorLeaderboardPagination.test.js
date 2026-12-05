/**
 * validatorCenterService's chain reads must be complete or must say they are
 * not.
 *
 * Two silent failures lived here. The Cosmos REST gateway caps a collection at
 * `pagination.limit` rows and hands back a `next_key` for the rest; this asked
 * for one page of 100 bonded validators and one page of 100 signing records and
 * never followed the cursor. So a bonded validator past row 100 simply did not
 * exist as far as the leaderboard was concerned, and a validator whose signing
 * record happened to sit past row 100 of signing_infos scored as though the
 * chain had nothing to say about it. Meanwhile a failed signing or pool read was
 * swallowed into a default — uptime dropped out of every score, stake share
 * became 0 — and the ranking was still returned as if it were whole.
 *
 * The scoring formula itself (uptime 55%, stake share 25%, commission 20%) is
 * deliberately pinned here too, because completeness is what changed and the
 * numbers must not have.
 */
const axios = require('axios');

jest.mock('axios');

const {
  getValidatorLeaderboard,
  fetchSigningInfos,
  consensusAddressFromPubkey,
} = require('../services/validatorCenterService');

const VALIDATORS = '/cosmos/staking/v1beta1/validators';
const SIGNING = '/cosmos/slashing/v1beta1/signing_infos';
const POOL = '/cosmos/staking/v1beta1/pool';

/** A 32-byte ed25519 pubkey in the base64 shape the chain actually sends. */
const PUBKEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1)).toString('base64');

function validatorAt(n, { tokens = 1000000000000, commission = '0.10' } = {}) {
  return {
    operator_address: `mallvaloper1node${n}`,
    consensus_pubkey: { '@type': '/cosmos.crypto.ed25519.PubKey', key: PUBKEY },
    tokens: String(tokens),
    status: 'BOND_STATUS_BONDED',
    jailed: false,
    description: { moniker: `Node ${n}` },
    commission: { commission_rates: { rate: commission } },
  };
}

/**
 * Answer a chain REST call. `routes` maps a pathname to an array of pages; a
 * pathname missing from the table rejects, which is how a secondary read
 * breaks in these fixtures. The cursor this gateway hands back is echoed into
 * `pagination.continue` on the next request, so paging is what selects a page.
 */
function chain(routes) {
  axios.get.mockImplementation(async (url) => {
    const parsed = new URL(url);
    const pages = routes[parsed.pathname];
    if (!pages) return Promise.reject(new Error(`no route for ${parsed.pathname}`));
    const continueKey = parsed.searchParams.get('pagination.continue');
    const index = continueKey === null ? 0 : Number(continueKey);
    const page = pages[Math.min(index, pages.length - 1)];
    const isLast = index >= pages.length - 1;
    return { data: { ...page, pagination: { next_key: isLast ? null : String(index + 1) } } };
  });
}

/** One validator's signing record, addressed the way the chain addresses it. */
function signingInfoFor(validator, missed) {
  return { address: consensusAddressFromPubkey(validator.consensus_pubkey.key), missed_blocks_counter: String(missed) };
}

function pool(bondedTokens) {
  return [{ pool: { bonded_tokens: String(bondedTokens) } }];
}

/** Split into the 100-row pages a real gateway would answer with. */
function pages(items, key) {
  const chunks = [];
  for (let i = 0; i < items.length; i += 100) chunks.push({ [key]: items.slice(i, i + 100) });
  return chunks;
}

describe('validatorCenterService chain reads', () => {
  beforeEach(() => {
    axios.get.mockReset();
  });

  test('follows next_key past the first 100 bonded validators', async () => {
    const validators = Array.from({ length: 150 }, (_, i) => validatorAt(i + 1));
    chain({
      [VALIDATORS]: pages(validators, 'validators'),
      [SIGNING]: [{ info: [] }],
      [POOL]: pool(150000000000000),
    });

    const result = await getValidatorLeaderboard();

    // Row 101 and up used to be invisible: the read stopped at the limit.
    expect(result.validators).toHaveLength(150);
    expect(result.validators.map((v) => v.operatorAddress)).toContain('mallvaloper1node150');
    expect(result.partial).toBe(false);
    expect(result.partialReasons).toEqual([]);
  });

  test('finds a signing record that lives past the first page of signing_infos', async () => {
    // 120 records, and this validator's is the last of them. Reading one page
    // left it "no signing record" and dropped the 55%-weighted uptime term out
    // of its score for a reason the reader could not see.
    const early = Array.from({ length: 119 }, (_, i) => ({
      address: `mallvalcons1other${i}`, missed_blocks_counter: '0',
    }));
    const mine = validatorAt(7);
    chain({
      [VALIDATORS]: [{ validators: [mine] }],
      [SIGNING]: pages([...early, signingInfoFor(mine, 30)], 'info'),
      [POOL]: pool(1000000000000),
    });

    const result = await getValidatorLeaderboard();

    expect(result.validators[0].uptime).toBe(97);
    expect(result.validators[0].reputationBasis).toBe('uptime + stake share + commission');
  });

  test('stops at the page cap and says the read is partial', async () => {
    // A chain that hands back the same cursor forever must not turn a
    // leaderboard request into a loop that never answers.
    const validators = Array.from({ length: 100 }, (_, i) => validatorAt(i + 1));
    axios.get.mockImplementation(async () => ({
      data: { validators, info: [], pagination: { next_key: '__forever__' } },
    }));

    const result = await getValidatorLeaderboard();

    expect(result.validators).toHaveLength(100 * 20);
    expect(result.partial).toBe(true);
    expect(result.partialReasons.join(' ')).toMatch(/page/i);
  });

  test('a signing read that fails outright is reported, not scored as if it succeeded', async () => {
    const validators = [validatorAt(1)];
    chain({
      [VALIDATORS]: [{ validators }],
      // SIGNING deliberately absent from the table: it rejects.
      [POOL]: pool(1000000000000),
    });

    const result = await getValidatorLeaderboard();

    expect(result.validators).toHaveLength(1);
    expect(result.partial).toBe(true);
    expect(result.partialReasons.join(' ')).toMatch(/signing records/i);
    // Uptime is unknown, never a defaulted 100.
    expect(result.validators[0].uptime).toBeNull();
  });

  test('an unreadable bonded pool is reported, because stake share went to 0', async () => {
    const validators = [validatorAt(1)];
    chain({
      [VALIDATORS]: [{ validators }],
      [SIGNING]: [{ info: [signingInfoFor(validators[0], 0)] }],
      // POOL absent -> the pool read rejects.
    });

    const result = await getValidatorLeaderboard();

    expect(result.partial).toBe(true);
    expect(result.partialReasons.join(' ')).toMatch(/bonded pool/i);
    // 100% uptime, no stake share, 10% commission.
    expect(result.validators[0].reputationScore).toBe(Math.round(100 * 0.55 + 0 * 0.25 + 90 * 0.2));
  });

  test('leaves the scoring formula exactly where it was', async () => {
    const v = validatorAt(1, { tokens: 25000000000000, commission: '0.20' });
    chain({
      [VALIDATORS]: [{ validators: [v] }],
      [SIGNING]: [{ info: [signingInfoFor(v, 10)] }],
      [POOL]: pool(100000000000000),
    });

    const result = await getValidatorLeaderboard();
    const row = result.validators[0];

    // uptime = 100 - min(100, 10/10) = 99; stake share = 25e12/100e12 = 0.25;
    // commission 20%. score = 99*0.55 + 25*0.25 + 80*0.20 = 76.7 -> 77.
    expect(row.uptime).toBe(99);
    expect(row.commission).toBe('20.00');
    expect(row.reputationScore).toBe(77);
  });

  test('fetchSigningInfos reports partial instead of returning an empty map quietly', async () => {
    chain({ [SIGNING]: [{ info: [{ address: 'mallvalcons1a', missed_blocks_counter: '1' }] }] });

    const readable = await fetchSigningInfos();
    expect(readable.partial).toBe(false);
    expect(readable.infos['mallvalcons1a']).toBeTruthy();

    axios.get.mockRejectedValue(new Error('node down'));
    const broken = await fetchSigningInfos();
    expect(broken.infos).toEqual({});
    expect(broken.partial).toBe(true);
    expect(broken.reason).toMatch(/node down/);
  });
});
