// Coverage for governanceController.js, which proxies x/gov proposal
// listing/voting from the real chain REST API. These tests exercise the
// controller together with the real governanceService (only axios is
// mocked), matching the CHAIN_REST default of http://127.0.0.1:1317.

jest.mock('axios');
jest.mock('../services/customGovernanceService', () => ({
  listProposals: jest.fn(),
  getProposal: jest.fn(),
  getTally: jest.fn(),
  getVote: jest.fn(),
  getParams: jest.fn(),
}));

const axios = require('axios');
const express = require('express');
const request = require('supertest');

const governanceCtrl = require('../controllers/governanceController');
const customGov = require('../services/customGovernanceService');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.get('/proposals', governanceCtrl.listProposals);
  app.get('/proposal/:id', governanceCtrl.getProposal);
  app.get('/proposal/:id/vote/:voter', governanceCtrl.getUserVote);
  app.get('/deposit-params', governanceCtrl.getDepositParams);
  app.get('/params', governanceCtrl.getGovRules);
  app.get('/voting-power/:address', governanceCtrl.getVotingPower);
  app.post('/vote', governanceCtrl.vote);
  return app;
}

describe('governanceController', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  describe('listProposals', () => {
    test('normalizes proposals from the v1 gov endpoint and computes active count', async () => {
      axios.get.mockImplementation((url) => {
        if (url.includes('/tally')) {
          return Promise.resolve({ data: { tally: { yes: '10', no: '0', abstain: '0', no_with_veto: '0' } } });
        }
        if (url.includes('/cosmos/gov/v1/proposals')) {
          return Promise.resolve({
            data: {
              proposals: [
                { id: '1', status: 'PROPOSAL_STATUS_VOTING_PERIOD', title: 'Proposal one' },
                { id: '2', status: 'PROPOSAL_STATUS_PASSED', title: 'Proposal two' },
              ],
              pagination: { next_key: null },
            },
          });
        }
        return Promise.reject(new Error('unexpected url ' + url));
      });

      const app = buildApp();
      const res = await request(app).get('/proposals');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.proposals).toHaveLength(2);
      expect(res.body.stats).toEqual({ total: 2, active: 1 });
      expect(res.body.proposals[0].tally.yes).toBe('10');
    });

    test('falls back to v1beta1 when v1 returns no proposals', async () => {
      axios.get.mockImplementation((url) => {
        if (url.includes('/cosmos/gov/v1/proposals')) {
          return Promise.resolve({ data: {} });
        }
        if (url.includes('/cosmos/gov/v1beta1/proposals')) {
          return Promise.resolve({
            data: { proposals: [{ id: '5', status: 'PROPOSAL_STATUS_REJECTED', title: 'Old proposal' }] },
          });
        }
        if (url.includes('/tally')) {
          return Promise.reject(new Error('no tally'));
        }
        return Promise.reject(new Error('unexpected url ' + url));
      });

      const app = buildApp();
      const res = await request(app).get('/proposals');

      expect(res.status).toBe(200);
      expect(res.body.source).toBe('v1beta1');
      expect(res.body.proposals).toHaveLength(1);
    });

    test('returns a safe empty fallback (not a 500) when the chain is entirely unreachable', async () => {
      axios.get.mockRejectedValue(new Error('ECONNREFUSED'));

      const app = buildApp();
      const res = await request(app).get('/proposals');

      expect(res.status).toBe(200);
      // fetchProposalsAnyVersion catches per-URL errors internally and never
      // throws, so the controller's own try/catch is not hit — the chain
      // being fully unreachable is reported as source "unavailable" with an
      // empty proposal list, not a 500.
      expect(res.body).toEqual({
        success: true,
        proposals: [],
        pagination: {},
        source: 'unavailable',
        stats: { total: 0, active: 0 },
      });
    });

    test('includes userVote per-proposal when a voter query param is supplied', async () => {
      axios.get.mockImplementation((url) => {
        if (url.includes('/votes/')) {
          return Promise.resolve({ data: { vote: { options: [{ option: 'VOTE_OPTION_YES' }] } } });
        }
        if (url.includes('/tally')) return Promise.reject(new Error('no tally'));
        if (url.includes('/cosmos/gov/v1/proposals')) {
          return Promise.resolve({
            data: { proposals: [{ id: '1', status: 'PROPOSAL_STATUS_VOTING_PERIOD', title: 'P1' }] },
          });
        }
        return Promise.reject(new Error('unexpected url ' + url));
      });

      const app = buildApp();
      const res = await request(app).get('/proposals').query({ voter: 'mall1voter' });

      expect(res.status).toBe(200);
      expect(res.body.proposals[0].userVote).toEqual({ option: 'VOTE_OPTION_YES', voted: true });
    });
    test('tells an answered-but-empty chain apart from an unreachable one', async () => {
      // Both gov versions reply with an empty list: this is a fresh chain, and
      // the client must be able to say "nothing submitted yet" rather than
      // "cannot reach the node". Before this, both cases returned the same
      // source and a user was invited to submit the first proposal during an
      // outage.
      axios.get.mockImplementation((url) => {
        if (url.includes('/proposals')) return Promise.resolve({ data: { proposals: [] } });
        return Promise.reject(new Error('unexpected url ' + url));
      });

      const app = buildApp();
      const res = await request(app).get('/proposals');

      expect(res.status).toBe(200);
      expect(res.body.source).toBe('v1');
      expect(res.body.proposals).toEqual([]);
    });

    test('serves live custom x/governance proposals instead of the empty cosmos.gov list', async () => {
      customGov.listProposals.mockResolvedValue({
        proposals: [{
          id: '0',
          status: 'PROPOSAL_STATUS_VOTING_PERIOD',
          title: 'Set badge_issuer and points_issuer',
          summary: 'Enable issuance',
          total_deposit: [{ denom: 'stake', amount: '2000' }],
          final_tally_result: { yes_count: '0', abstain_count: '0', no_count: '0', no_with_veto_count: '0' },
          messages: [{ type_url: '/marketplace.badge.v1.MsgUpdateParams', value: 'AA==' }],
        }],
        pagination: { total: '1' },
      });
      customGov.getTally.mockResolvedValue({
        yes_count: '10', abstain_count: '0', no_count: '0', no_with_veto_count: '0',
      });

      const app = buildApp();
      const res = await request(app).get('/proposals');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.source).toBe('custom');
      expect(res.body.stats).toEqual({ total: 1, active: 1 });
      expect(res.body.proposals[0]).toMatchObject({
        id: '0',
        module: 'custom',
        status: 'active',
        title: 'Set badge_issuer and points_issuer',
        messages: ['/marketplace.badge.v1.MsgUpdateParams'],
      });
      expect(res.body.proposals[0].tally.yes).toBe('10');
      expect(axios.get).not.toHaveBeenCalled();
    });

    test('reads custom module tallies and votes for custom proposals', async () => {
      customGov.listProposals.mockResolvedValue({
        proposals: [{ id: '0', status: 'PROPOSAL_STATUS_VOTING_PERIOD', title: 'P', summary: '' }],
      });
      customGov.getTally.mockResolvedValue({
        yes_count: '7', abstain_count: '1', no_count: '0', no_with_veto_count: '0',
      });
      customGov.getVote.mockResolvedValue({
        proposal_id: '0',
        voter: 'mall1voter',
        options: [
          { option: 'VOTE_OPTION_YES', weight: '0.600000000000000000' },
          { option: 'VOTE_OPTION_NO', weight: '0.400000000000000000' },
        ],
      });

      const app = buildApp();
      const res = await request(app).get('/proposals').query({ voter: 'mall1voter' });

      expect(res.status).toBe(200);
      expect(res.body.source).toBe('custom');
      expect(res.body.proposals[0].tally.total).toBe('8');
      expect(res.body.proposals[0].userVote).toMatchObject({
        voted: true,
        option: 'VOTE_OPTION_YES',
      });
      expect(res.body.proposals[0].userVote.weightedOptions).toHaveLength(2);
    });
  });

  describe('getProposal', () => {
    test('returns 404 when neither v1 nor v1beta1 has the proposal', async () => {
      axios.get.mockRejectedValue(new Error('not found'));

      const app = buildApp();
      const res = await request(app).get('/proposal/999');

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ success: false, error: 'proposal_not_found' });
    });

    test('returns the normalized proposal with tally and params on success', async () => {
      axios.get.mockImplementation((url) => {
        if (url.includes('/tally')) {
          return Promise.resolve({ data: { tally: { yes: '3', no: '1', abstain: '0', no_with_veto: '0' } } });
        }
        if (url.includes('/params/voting')) {
          return Promise.resolve({ data: { params: { voting_period: '172800s' } } });
        }
        if (url.includes('/proposals/42')) {
          return Promise.resolve({ data: { proposal: { id: '42', status: 'PROPOSAL_STATUS_VOTING_PERIOD', title: 'Test' } } });
        }
        return Promise.reject(new Error('unexpected url ' + url));
      });

      const app = buildApp();
      const res = await request(app).get('/proposal/42');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.proposal.id).toBe('42');
      expect(res.body.proposal.module).toBe('cosmos');
      expect(res.body.proposal.tally.yes).toBe('3');
      expect(res.body.params).toEqual({ voting_period: '172800s' });
    });

    test('returns a custom x/governance proposal with its tally, voter state and params', async () => {
      customGov.getProposal.mockResolvedValue({
        id: '0',
        status: 'PROPOSAL_STATUS_VOTING_PERIOD',
        title: 'Set badge_issuer and points_issuer',
        summary: 'Enable issuance',
        final_tally_result: { yes_count: '0', abstain_count: '0', no_count: '0', no_with_veto_count: '0' },
        messages: [{ type_url: '/marketplace.mallpoints.v1.MsgUpdateParams', value: 'AA==' }],
      });
      customGov.getTally.mockResolvedValue({
        yes_count: '5', abstain_count: '0', no_count: '0', no_with_veto_count: '0',
      });
      customGov.getVote.mockResolvedValue({
        proposal_id: '0',
        voter: 'mall1voter',
        options: [{ option: 'VOTE_OPTION_YES', weight: '1.000000000000000000' }],
      });
      customGov.getParams.mockResolvedValue({
        min_deposit: [{ denom: 'stake', amount: '1000' }],
        voting_period: '604800s',
        threshold: '0.500000000000000000',
        veto_threshold: '0.334000000000000000',
        quorum: '0.334000000000000000',
      });
      axios.get.mockRejectedValue(new Error('501 Not Implemented'));

      const app = buildApp();
      const res = await request(app).get('/proposal/0').query({ voter: 'mall1voter' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.proposal).toMatchObject({
        id: '0',
        module: 'custom',
        status: 'active',
        title: 'Set badge_issuer and points_issuer',
      });
      expect(res.body.proposal.tally.yes).toBe('5');
      expect(res.body.proposal.userVote).toEqual({ option: 'VOTE_OPTION_YES', voted: true });
      expect(res.body.params.voting_period).toBe('604800s');
    });
  });

  describe('getDepositParams', () => {
    test('returns params on success', async () => {
      axios.get.mockResolvedValue({ data: { deposit_params: { min_deposit: [{ denom: 'stake', amount: '10000000' }] } } });

      const app = buildApp();
      const res = await request(app).get('/deposit-params');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, params: { min_deposit: [{ denom: 'stake', amount: '10000000' }] } });
    });

    test('falls back to custom x/governance params when cosmos.gov answers 501', async () => {
      customGov.getParams.mockResolvedValue({
        min_deposit: [{ denom: 'stake', amount: '1000' }],
        voting_period: '604800s',
        threshold: '0.500000000000000000',
        veto_threshold: '0.334000000000000000',
        quorum: '0.334000000000000000',
      });
      axios.get.mockRejectedValue(new Error('501 Not Implemented'));

      const app = buildApp();
      const res = await request(app).get('/deposit-params');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        params: {
          min_deposit: [{ denom: 'stake', amount: '1000' }],
          max_deposit_period: null,
        },
      });
    });
  });

  describe('getUserVote', () => {
    test('returns a custom module vote without asking cosmos.gov', async () => {
      customGov.getVote.mockResolvedValue({
        proposal_id: '0',
        voter: 'mall1voter',
        options: [{ option: 'VOTE_OPTION_NO', weight: '1.000000000000000000' }],
      });

      const app = buildApp();
      const res = await request(app).get('/proposal/0/vote/mall1voter');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        success: true,
        userVote: { option: 'VOTE_OPTION_NO', voted: true },
      });
      expect(axios.get).not.toHaveBeenCalled();
    });
  });

  describe('getVotingPower', () => {
    test('sums bonded delegations for the address (real x/staking power, not the off-chain pool)', async () => {
      axios.get.mockResolvedValue({
        data: {
          delegation_responses: [
            { delegation: { validator_address: 'mallvaloper1a' }, balance: { denom: 'stake', amount: '1000' } },
            { delegation: { validator_address: 'mallvaloper1b' }, balance: { denom: 'stake', amount: '2500' } },
          ],
        },
      });

      const app = buildApp();
      const res = await request(app).get('/voting-power/mall1voter');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.totalStaked).toBe('3500');
      expect(res.body.delegations).toHaveLength(2);
    });

    test('returns zero voting power (not an error) when the address has no delegations', async () => {
      axios.get.mockRejectedValue(new Error('not found'));

      const app = buildApp();
      const res = await request(app).get('/voting-power/mall1nobody');

      expect(res.status).toBe(200);
      expect(res.body.totalStaked).toBe('0');
    });
  });

  describe('getGovRules', () => {
    test('reports the chain rules and turns quorum into a stake figure', async () => {
      axios.get.mockImplementation((url) => {
        if (url.includes('/cosmos/gov/v1/params/deposit')) {
          return Promise.resolve({
            data: {
              params: {
                min_deposit: [{ denom: 'stake', amount: '10000000' }],
                max_deposit_period: '172800s',
                voting_period: '172800s',
                expedited_voting_period: '86400s',
                expedited_min_deposit: [{ denom: 'stake', amount: '50000000' }],
                quorum: '0.334000000000000000',
                threshold: '0.500000000000000000',
                veto_threshold: '0.334000000000000000',
                burn_vote_veto: true,
              },
            },
          });
        }
        if (url.includes('/cosmos/staking/v1beta1/pool')) {
          return Promise.resolve({ data: { pool: { bonded_tokens: '1000000000', not_bonded_tokens: '0' } } });
        }
        if (url.includes('/cosmos/staking/v1beta1/params')) {
          return Promise.resolve({ data: { params: { bond_denom: 'stake', unbonding_time: '1814400s', max_validators: 100 } } });
        }
        return Promise.reject(new Error('unexpected url ' + url));
      });

      const app = buildApp();
      const res = await request(app).get('/params');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.rules).toMatchObject({
        available: true,
        denom: 'stake',
        minDeposit: '10000000',
        quorum: '0.334000000000000000',
        bondedStake: '1000000000',
        // 0.334 × 1,000,000,000 base units without float drift.
        quorumStake: '334000000',
        unbondingPeriod: '1814400s',
        burnVoteVeto: true,
      });
    });

    test('says the rules are unavailable rather than inventing defaults', async () => {
      axios.get.mockRejectedValue(new Error('ECONNREFUSED'));

      const app = buildApp();
      const res = await request(app).get('/params');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(false);
      expect(res.body.rules.available).toBe(false);
      expect(res.body.rules.quorum).toBeNull();
      expect(res.body.rules.minDeposit).toBeNull();
    });

    test('reads live rules from the custom x/governance params when cosmos.gov answers 501', async () => {
      customGov.getParams.mockResolvedValue({
        min_deposit: [{ denom: 'stake', amount: '1000' }],
        voting_period: '604800s',
        threshold: '0.500000000000000000',
        veto_threshold: '0.334000000000000000',
        quorum: '0.334000000000000000',
      });
      axios.get.mockImplementation((url) => {
        if (url.includes('/cosmos/gov/v1/params/deposit')) {
          return Promise.reject(new Error('501 Not Implemented'));
        }
        if (url.includes('/cosmos/staking/v1beta1/pool')) {
          return Promise.resolve({ data: { pool: { bonded_tokens: '1000000000', not_bonded_tokens: '0' } } });
        }
        if (url.includes('/cosmos/staking/v1beta1/params')) {
          return Promise.resolve({ data: { params: { bond_denom: 'stake', unbonding_time: '1814400s' } } });
        }
        return Promise.reject(new Error('unexpected url ' + url));
      });

      const app = buildApp();
      const res = await request(app).get('/params');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.rules).toMatchObject({
        available: true,
        module: 'custom',
        denom: 'stake',
        minDeposit: '1000',
        votingPeriod: '604800s',
        quorum: '0.334000000000000000',
        threshold: '0.500000000000000000',
        vetoThreshold: '0.334000000000000000',
        bondedStake: '1000000000',
        quorumStake: '334000000',
        unbondingPeriod: '1814400s',
      });
    });

    test('reports an unreadable spendable balance as null, not zero', async () => {
      // Delegations answered (so the power is a real 0) but every other read
      // failed: "you have nothing to delegate" and "we could not ask" are
      // different statements and the UI only disables on a real zero.
      axios.get.mockImplementation((url) => {
        if (url.includes('/cosmos/staking/v1beta1/delegations/')) {
          return Promise.resolve({ data: { delegation_responses: [] } });
        }
        return Promise.reject(new Error('ECONNREFUSED'));
      });

      const app = buildApp();
      const res = await request(app).get('/voting-power/mall1voter');

      expect(res.status).toBe(200);
      expect(res.body.totalStaked).toBe('0');
      expect(res.body.liquidStake).toBeNull();
    });
  });

  describe('vote (tx broadcast)', () => {
    test('rejects with 400 when txBytes is missing — never signs on the server', async () => {
      const app = buildApp();
      const res = await request(app).post('/vote').send({});

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('tx_bytes_required');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('broadcasts the client-signed tx and returns the tx hash on success', async () => {
      axios.post = jest.fn().mockResolvedValue({
        data: { tx_response: { code: 0, txhash: 'ABC123' } },
      });

      const app = buildApp();
      const res = await request(app).post('/vote').send({ txBytes: 'base64signedtx==' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        expect.objectContaining({ success: true, txHash: 'ABC123' })
      );
      expect(axios.post).toHaveBeenCalledWith(
        expect.stringContaining('/cosmos/tx/v1beta1/txs'),
        expect.objectContaining({ tx_bytes: 'base64signedtx==', mode: 'BROADCAST_MODE_SYNC' }),
        expect.any(Object)
      );
    });

    test('surfaces a non-zero chain result code as a 400, not a false success', async () => {
      axios.post = jest.fn().mockResolvedValue({
        data: { tx_response: { code: 5, raw_log: 'insufficient funds' } },
      });

      const app = buildApp();
      const res = await request(app).post('/vote').send({ txBytes: 'base64signedtx==' });

      expect(res.status).toBe(400);
      expect(res.body).toEqual(
        expect.objectContaining({ success: false, error: 'insufficient funds' })
      );
    });

    test('returns 500 when the broadcast request itself fails', async () => {
      axios.post = jest.fn().mockRejectedValue(new Error('network error'));

      const app = buildApp();
      const res = await request(app).post('/vote').send({ txBytes: 'base64signedtx==' });

      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });
});
