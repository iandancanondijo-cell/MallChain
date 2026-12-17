const axios = require('axios');
const { config } = require('../config');
const customGov = require('./customGovernanceService');

const CHAIN_REST = config.chain.rest.replace(/\/$/, '');

const STATUS_MAP = {
  PROPOSAL_STATUS_UNSPECIFIED: 'unknown',
  PROPOSAL_STATUS_DEPOSIT_PERIOD: 'deposit',
  PROPOSAL_STATUS_VOTING_PERIOD: 'active',
  PROPOSAL_STATUS_PASSED: 'passed',
  PROPOSAL_STATUS_REJECTED: 'rejected',
  PROPOSAL_STATUS_FAILED: 'failed',
};

function mapStatus(status) {
  return STATUS_MAP[status] || String(status || 'unknown').toLowerCase();
}

function tallyToNumbers(tally = {}) {
  const yes = BigInt(tally.yes || tally.yes_count || '0');
  const no = BigInt(tally.no || tally.no_count || '0');
  const abstain = BigInt(tally.abstain || tally.abstain_count || '0');
  const veto = BigInt(tally.no_with_veto || tally.no_with_veto_count || '0');
  const total = yes + no + abstain + veto;
  return {
    yes: yes.toString(),
    no: no.toString(),
    abstain: abstain.toString(),
    veto: veto.toString(),
    total: total.toString(),
    yesPct: total > 0n ? Number((yes * 10000n) / total) / 100 : 0,
    noPct: total > 0n ? Number((no * 10000n) / total) / 100 : 0,
    abstainPct: total > 0n ? Number((abstain * 10000n) / total) / 100 : 0,
    vetoPct: total > 0n ? Number((veto * 10000n) / total) / 100 : 0,
  };
}

function normalizeProposal(p) {
  if (!p) return null;
  const messages = p.messages || [];
  const content = p.content || messages[0] || {};
  const title =
    content.title ||
    p.title ||
    messages[0]?.content?.title ||
    `Proposal #${p.id}`;
  const summary =
    content.summary ||
    content.description ||
    p.summary ||
    p.metadata ||
  '';
  const tally = tallyToNumbers(p.final_tally_result || p.tally || {});
  return {
    id: String(p.id),
    status: mapStatus(p.status),
    statusRaw: p.status,
    title,
    summary,
    submitTime: p.submit_time || p.submitTime,
    votingStartTime: p.voting_start_time || p.voting_start_time,
    votingEndTime: p.voting_end_time || p.votingEndTime,
    depositEndTime: p.deposit_end_time || p.depositEndTime,
    totalDeposit: p.total_deposit || p.totalDeposit || [],
    messages: messages
      .map((m) => m?.type_url || m?.typeUrl || '')
      .filter(Boolean),
    proposer: p.proposer || null,
    metadata: p.metadata || '',
    tally,
  };
}

function normalizeCustomVote(vote) {
  if (!vote) return null;
  const options = vote.options || [];
  const first = options[0];
  const result = {
    option: first?.option || vote.option || 'VOTE_OPTION_UNSPECIFIED',
    voted: true,
  };
  if (options.length > 1) result.weightedOptions = options;
  return result;
}

async function fetchTally(id) {
  for (const path of [`v1`, `v1beta1`]) {
    try {
      const url = `${CHAIN_REST}/cosmos/gov/${path}/proposals/${id}/tally`;
      const { data } = await axios.get(url, { timeout: 5000 });
      const tr = data?.tally || data?.tally_result || data;
      return tallyToNumbers(tr);
    } catch {
      /* try next */
    }
  }
  try {
    const tally = await customGov.getTally(id);
    if (tally) return tallyToNumbers(tally);
  } catch {
    /* custom module unavailable */
  }
  return null;
}

async function fetchUserVote(proposalId, voter) {
  try {
    const customVote = await customGov.getVote(proposalId, voter);
    if (customVote) return normalizeCustomVote(customVote);
  } catch {
    /* floor to cosmos REST */
  }
  for (const path of [`v1`, `v1beta1`]) {
    try {
      const url = `${CHAIN_REST}/cosmos/gov/${path}/proposals/${proposalId}/votes/${voter}`;
      const { data } = await axios.get(url, { timeout: 5000 });
      const vote = data.vote || data;
      return {
        option: vote.options?.[0]?.option || vote.option,
        voted: true,
      };
    } catch (e) {
      if (e.response?.status === 404) return { voted: false };
    }
  }
  return { voted: false };
}

async function fetchParams() {
  try {
    const { data } = await axios.get(`${CHAIN_REST}/cosmos/gov/v1/params/voting`, { timeout: 5000 });
    const params = data.voting_params || data.params || null;
    if (params) return params;
  } catch {
    /* try custom x/governance */
  }
  try {
    const params = await customGov.getParams();
    if (params) {
      return {
        voting_period: params.voting_period,
        quorum: params.quorum,
        threshold: params.threshold,
        veto_threshold: params.veto_threshold,
        min_deposit: params.min_deposit,
      };
    }
  } catch {
    /* unavailable */
  }
  return null;
}

async function fetchDepositParams() {
  try {
    const { data } = await axios.get(`${CHAIN_REST}/cosmos/gov/v1/params/deposit`, { timeout: 5000 });
    const params = data.deposit_params || data.params || null;
    if (params) return params;
  } catch {
    /* try custom x/governance */
  }
  try {
    const params = await customGov.getParams();
    if (params) {
      return {
        min_deposit: params.min_deposit,
        max_deposit_period: null,
      };
    }
  } catch {
    /* unavailable */
  }
  return null;
}

/**
 * Real x/gov voting power is weighted by bonded x/staking delegation, not
 * this platform's off-chain MLCNS staking pool (see stakingService.js) —
 * the two are unrelated. Returns the address's total bonded delegation
 * across all validators, so the UI can honestly show whether a vote will
 * actually carry any tally weight.
 *
 * `liquidStake` is the bank balance of the bond denom: what the address can
 * still delegate. Without it the delegate form invites a number the wallet
 * cannot pay and the chain answers with an unhelpful "insufficient funds".
 */
async function fetchVotingPower(address) {
  const rules = await fetchGovRules();
  const denom = rules.denom || 'stake';
  try {
    const { data } = await axios.get(`${CHAIN_REST}/cosmos/staking/v1beta1/delegations/${address}`, { timeout: 5000 });
    const responses = data.delegation_responses || [];
    const totalStaked = responses.reduce((sum, r) => sum + BigInt(r.balance?.amount || '0'), 0n);
    // null = the bank module could not be asked. An empty balance answers with
    // amount "0", so a reachable node always yields a number here.
    let liquidStake = null;
    try {
      const { data: bank } = await axios.get(
        `${CHAIN_REST}/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${denom}`,
        { timeout: 5000 }
      );
      liquidStake = bank?.balance?.amount || '0';
    } catch {
      /* a bank module miss leaves the spendable figure unknown, not zero */
    }
    return {
      address,
      totalStaked: totalStaked.toString(),
      liquidStake,
      denom,
      delegations: responses.map((r) => ({
        validatorAddress: r.delegation?.validator_address,
        amount: r.balance?.amount,
        denom: r.balance?.denom,
      })),
    };
  } catch {
    return { address, totalStaked: '0', liquidStake: null, denom, delegations: [] };
  }
}

/**
 * The chain's own decision rules, in one read. Every gov v1 params section
 * answers with the merged `params` object, so a single request carries
 * deposit, voting and tally rules; the bonded pool supplies the denominator
 * that turns quorum from a fraction into a number of tokens.
 *
 * `available: false` means the node could not be asked, which the UI must not
 * render as "no rules" — it is the difference between an empty chain and an
 * unreachable one.
 */
async function fetchGovRules() {
  const base = {
    available: false,
    module: null,
    denom: 'stake',
    minDeposit: null,
    maxDepositPeriod: null,
    votingPeriod: null,
    expeditedVotingPeriod: null,
    expeditedMinDeposit: null,
    quorum: null,
    threshold: null,
    vetoThreshold: null,
    burnVoteVeto: null,
    unbondingPeriod: null,
    bondedStake: null,
    // Stake that must be voted for a tally to be legal at all (quorum × bonded).
    quorumStake: null,
  };

  let params = null;
  let paramsSource = null;
  try {
    const { data } = await axios.get(`${CHAIN_REST}/cosmos/gov/v1/params/deposit`, { timeout: 5000 });
    params = data.params || data.deposit_params || null;
    if (params) paramsSource = 'cosmos';
  } catch {
    /* leave null */
  }
  if (!params) {
    try {
      const customParams = await customGov.getParams();
      if (customParams) {
        params = customParams;
        paramsSource = 'custom';
      }
    } catch {
      /* leave null */
    }
  }
  let bondedStake = null;
  try {
    const { data } = await axios.get(`${CHAIN_REST}/cosmos/staking/v1beta1/pool`, { timeout: 5000 });
    bondedStake = data?.pool?.bonded_tokens || null;
  } catch {
    /* leave null */
  }
  let bondDenom = null;
  let unbondingPeriod = null;
  try {
    const { data } = await axios.get(`${CHAIN_REST}/cosmos/staking/v1beta1/params`, { timeout: 5000 });
    bondDenom = data?.params?.bond_denom || null;
    unbondingPeriod = data?.params?.unbonding_time || null;
  } catch {
    /* leave null */
  }

  if (!params && !bondedStake) return base;

  const quorum = params?.quorum || null;
  const toDisplay = Number(params?.min_deposit?.[0]?.amount || '0');
  let quorumStake = null;
  if (quorum && bondedStake) {
    // Decimal strings ("0.334…") × base-unit integer, without float drift:
    // scale the fraction to 6 decimals first, then divide.
    const bp = BigInt(Math.round(Number(quorum) * 1e6));
    quorumStake = ((BigInt(bondedStake) * bp) / 1000000n).toString();
  }

  return {
    available: true,
    module: paramsSource,
    denom: bondDenom || params?.min_deposit?.[0]?.denom || 'stake',
    minDeposit: toDisplay ? String(toDisplay) : null,
    maxDepositPeriod: params?.max_deposit_period || null,
    votingPeriod: params?.voting_period || null,
    expeditedVotingPeriod: params?.expedited_voting_period || null,
    expeditedMinDeposit: params?.expedited_min_deposit?.[0]?.amount || null,
    quorum,
    threshold: params?.threshold || null,
    vetoThreshold: params?.veto_threshold || null,
    burnVoteVeto: typeof params?.burn_vote_veto === 'boolean' ? params.burn_vote_veto : null,
    unbondingPeriod,
    bondedStake,
    quorumStake,
  };
}

module.exports = {
  normalizeProposal,
  fetchTally,
  fetchUserVote,
  fetchParams,
  fetchDepositParams,
  fetchGovRules,
  fetchVotingPower,
  tallyToNumbers,
  mapStatus,
};
