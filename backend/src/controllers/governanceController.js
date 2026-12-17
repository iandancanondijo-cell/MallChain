const axios = require('axios');
const { config } = require('../config');
const customGov = require('../services/customGovernanceService');
const {
  normalizeProposal,
  fetchTally,
  fetchUserVote,
  fetchParams,
  fetchDepositParams,
  fetchGovRules,
  fetchVotingPower,
  tallyToNumbers,
} = require('../services/governanceService');

const CHAIN_REST = config.chain.rest.replace(/\/$/, '');

async function fetchCustomProposals(status) {
  try {
    const result = await customGov.listProposals({ status });
    if (!result || !Array.isArray(result.proposals)) return null;
    return result;
  } catch {
    return null;
  }
}

async function normalizeCustomProposalList(customResult, voter) {
  const normalized = await Promise.all(
    customResult.proposals.map(async (p) => {
      const n = normalizeProposal(p);
      if (!n) return null;
      n.module = 'custom';
      const liveTally = await customGov.getTally(p.id).catch(() => null);
      if (liveTally) n.tally = tallyToNumbers(liveTally);
      if (voter) {
        n.userVote = await fetchUserVote(p.id, voter);
      }
      return n;
    })
  );
  return normalized.filter(Boolean);
}

async function fetchProposalsAnyVersion(status) {
  const statusQuery = status ? `?proposal_status=${status}` : '';
  const endpoints = [
    { version: 'v1', url: `${CHAIN_REST}/cosmos/gov/v1/proposals${statusQuery}` },
    { version: 'v1beta1', url: `${CHAIN_REST}/cosmos/gov/v1beta1/proposals${statusQuery}` },
  ];
  // `answered` separates a chain that has no proposals from one that could not
  // be reached. Reporting "unavailable" for an empty v1 list made an outage and
  // a fresh chain look identical to the client, which then promised the operator
  // proposals existed somewhere while telling a user the ledger was empty.
  let answered = null;
  for (const { version, url } of endpoints) {
    try {
      const r = await axios.get(url, { timeout: 6000 });
      if (!answered) answered = version;
      if (r.data?.proposals?.length || r.data?.proposal) {
        // source names the endpoint that produced THIS payload: v1 answering
        // empty before v1beta1 answered with rows must not be reported as v1.
        return {
          proposals: r.data.proposals || [r.data.proposal],
          pagination: r.data.pagination || {},
          source: version,
        };
      }
    } catch {
      /* next */
    }
  }
  return { proposals: [], pagination: {}, source: answered || 'unavailable' };
}

exports.listProposals = async (req, res) => {
  try {
    const { status, voter } = req.query;
    const customResult = await fetchCustomProposals(status);

    if (customResult && customResult.proposals.length > 0) {
      const normalized = await normalizeCustomProposalList(customResult, voter);
      const active = normalized.filter((p) => p?.status === 'active').length;
      return res.json({
        success: true,
        proposals: normalized,
        pagination: customResult.pagination || {},
        source: 'custom',
        stats: { total: normalized.length, active },
      });
    }

    const { proposals, pagination, source } = await fetchProposalsAnyVersion(status);

    if (source === 'unavailable' && customResult) {
      return res.json({
        success: true,
        proposals: [],
        pagination: customResult.pagination || {},
        source: 'custom',
        stats: { total: 0, active: 0 },
      });
    }

    const normalized = await Promise.all(
      proposals.map(async (p) => {
        const n = normalizeProposal(p);
        if (!n) return null;
        n.module = 'cosmos';
        const liveTally = await fetchTally(p.id);
        if (liveTally) n.tally = liveTally;
        if (voter) {
          n.userVote = await fetchUserVote(p.id, voter);
        }
        return n;
      })
    );

    const active = normalized.filter((p) => p?.status === 'active').length;

    res.json({
      success: true,
      proposals: normalized.filter(Boolean),
      pagination,
      source,
      stats: {
        total: normalized.filter(Boolean).length,
        active,
      },
    });
  } catch (e) {
    console.error('governance proposals error:', e.message);
    // success:false + source:'unavailable' — an empty list with success:true
    // reads as "this chain has no proposals" to any client that trusts the flag.
    res.json({ success: false, error: e.message, proposals: [], pagination: {}, source: 'unavailable', stats: { total: 0, active: 0 } });
  }
};

exports.getProposal = async (req, res) => {
  try {
    let customProposal = null;
    try {
      customProposal = await customGov.getProposal(req.params.id);
    } catch {
      /* fall through to cosmos REST */
    }
    if (customProposal) {
      const proposal = normalizeProposal(customProposal);
      if (proposal) {
        proposal.module = 'custom';
        const tally = await customGov.getTally(req.params.id).catch(() => null);
        if (tally) proposal.tally = tallyToNumbers(tally);
        const voter = req.query.voter;
        if (voter) {
          proposal.userVote = await fetchUserVote(req.params.id, voter);
        }
        const params = await fetchParams();
        return res.json({ success: true, proposal, params });
      }
    }

    const urls = [
      `${CHAIN_REST}/cosmos/gov/v1/proposals/${req.params.id}`,
      `${CHAIN_REST}/cosmos/gov/v1beta1/proposals/${req.params.id}`,
    ];
    let resp = null;
    for (const url of urls) {
      resp = await axios.get(url, { timeout: 5000 }).catch(() => null);
      if (resp) break;
    }
    if (!resp) return res.status(404).json({ success: false, error: 'proposal_not_found' });

    const proposal = normalizeProposal(resp.data?.proposal || resp.data);
    if (proposal) proposal.module = 'cosmos';
    const tally = await fetchTally(req.params.id);
    if (proposal && tally) proposal.tally = tally;

    const voter = req.query.voter;
    if (voter && proposal) {
      proposal.userVote = await fetchUserVote(req.params.id, voter);
    }

    const params = await fetchParams();

    return res.json({ success: true, proposal, params });
  } catch (e) {
    console.error('governance proposal error:', e.message);
    res.status(404).json({ success: false, error: 'proposal_not_found' });
  }
};

exports.getDepositParams = async (_req, res) => {
  try {
    const params = await fetchDepositParams();
    res.json({ success: true, params });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
};

/** GET /api/governance/params — the live rules a vote is judged by. */
exports.getGovRules = async (_req, res) => {
  const rules = await fetchGovRules();
  return res.json({ success: rules.available, rules });
};

exports.getVotingPower = async (req, res) => {
  try {
    const { address } = req.params;
    const power = await fetchVotingPower(address);
    return res.json({ success: true, ...power });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
};

exports.getUserVote = async (req, res) => {
  try {
    const { id, voter } = req.params;
    const userVote = await fetchUserVote(id, voter);
    return res.json({ success: true, userVote });
  } catch (e) {
    return res.status(500).json({ success: false, error: e.message });
  }
};

exports.vote = async (req, res) => {
  try {
    const { txBytes, mode } = req.body || {};
    if (!txBytes) {
      return res.status(400).json({
        success: false,
        error: 'tx_bytes_required',
        hint: 'Sign MsgVote on the client and POST { txBytes: base64 }',
      });
    }

    const broadcastUrl = `${CHAIN_REST}/cosmos/tx/v1beta1/txs`;
    const payload = { tx_bytes: txBytes, mode: mode || 'BROADCAST_MODE_SYNC' };
    const r = await axios.post(broadcastUrl, payload, { timeout: 10000 });
    const txResp = r.data?.tx_response || r.data;
    const code = txResp?.code ?? 0;
    if (code !== 0) {
      return res.status(400).json({
        success: false,
        error: txResp?.raw_log || 'vote_failed',
        txResponse: txResp,
      });
    }
    return res.json({
      success: true,
      txHash: txResp?.txhash || txResp?.txHash,
      txResponse: txResp,
    });
  } catch (e) {
    console.error('governance vote broadcast error:', e.message, JSON.stringify(e.response?.data || {}));
    return res.status(500).json({ success: false, error: 'broadcast_failed', detail: e.response?.data?.message || e.message });
  }
};

exports.broadcast = exports.vote;
