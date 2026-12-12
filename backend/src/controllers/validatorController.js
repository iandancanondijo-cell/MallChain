const axios = require('axios');
const { config } = require('../config');
const {
  getValidatorLeaderboard,
  getValidatorDetail,
  fetchValidators,
  fetchSigningInfos,
  fetchEstimatedApr,
  consensusAddressFromPubkey,
} = require('../services/validatorCenterService');
const ValidatorApplication = require('../models/ValidatorApplication');

const CHAIN_REST = config.chain.rest;

/** List active validators from chain REST (for staking UI). */
exports.listValidators = async (_req, res) => {
  try {
    // fetchValidators() walks the chain's pagination instead of asking for one
    // 100-row page: the staking list used to stop at 100 bonded validators, so
    // a validator that bonded later sat at a rank the UI never showed and a
    // user could not delegate to it at all.
    const [validatorResult, signing, apr] = await Promise.all([
      fetchValidators(),
      // Real per-validator missed-block counts and a real inflation/bonded-ratio
      // APR estimate — both were previously hardcoded (apr: 12, uptime: 99.5)
      // regardless of what the chain actually reported.
      fetchSigningInfos(),
      fetchEstimatedApr(),
    ]);
    const signingInfos = signing.infos;
    const validators = validatorResult.items.map((v, index) => {
      const commission = v.commission?.commission_rates?.rate || '0';
      const tokens = Number(v.tokens || 0);
      // signing_infos is keyed by consensus address (mallvalcons1...), not
      // operator_address — see consensusAddressFromPubkey's doc comment.
      const consAddress = consensusAddressFromPubkey(v.consensus_pubkey?.key);
      const signingInfo = consAddress ? signingInfos[consAddress] : null;
      // No signing record is not "zero blocks missed" — an unknown uptime is
      // reported as null so the staking UI can say so instead of showing the
      // most flattering possible number.
      const missedBlocks = signingInfo ? Number(signingInfo.missed_blocks_counter || 0) : null;
      const uptime = missedBlocks === null
        ? null
        : Math.max(0, Math.min(100, 100 - Math.min(100, missedBlocks / 10)));
      return {
        id: v.operator_address,
        operatorAddress: v.operator_address,
        name: v.description?.moniker || `Validator ${index + 1}`,
        description: v.description?.details || v.description?.website || '',
        commission: Math.round(parseFloat(commission) * 10000) / 100,
        apr, // null when the chain query fails — never a fabricated fallback number
        totalStaked: tokens / 1e6,
        uptime,
        logo: '🛡️',
        status: v.status,
      };
    });
    return res.json({
      success: true,
      validators,
      // Whether this is the whole bonded set. Without it a page that stopped
      // mid-pagination is indistinguishable from a chain with that many
      // validators on it.
      partial: validatorResult.partial || signing.partial,
      partialReasons: [
        ...(validatorResult.partial ? [validatorResult.reason] : []),
        ...(signing.partial && signing.reason ? [signing.reason] : []),
      ],
    });
  } catch (e) {
    console.error('list validators error:', e.message);
    // `{ok:false, error:'<what to do about it>', code:'<machine key>'}` — the
    // shape the rest of the API answers 5xx with. The old body put the machine
    // key in `error` and the explanation in `message`, and services/api.ts
    // reads `error`, so every screen in front of a user printed the literal
    // string `validators_unavailable` instead of a reason. `success:false` is
    // kept so anything still branching on it branches the same way.
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'The validator list could not be read from the chain. Please retry.',
      code: 'validators_unavailable',
      detail: e.message,
    });
  }
};

exports.listLeaderboard = async (_req, res) => {
  try {
    const { validators, partial, partialReasons } = await getValidatorLeaderboard();
    return res.json({ success: true, validators, partial, partialReasons });
  } catch (e) {
    console.error('validator leaderboard error:', e.message);
    // Same contract fix as listValidators above: a screen that renders `error`
    // must be handed a sentence, not a key. `detail` carries the driver message
    // for anyone who needs to diagnose it, because the full text of a chain
    // node's failure is not something to put in front of a user.
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'The validator leaderboard could not be read from the chain. Please retry.',
      code: 'leaderboard_unavailable',
      detail: e.message,
    });
  }
};

exports.getValidator = async (req, res) => {
  try {
    const { operatorAddress } = req.params;
    if (!operatorAddress) return res.status(400).json({ ok: false, success: false, error: 'A validator operator address is required', code: 'operator_address_required' });
    const validator = await getValidatorDetail(operatorAddress);
    if (!validator) return res.status(404).json({ ok: false, success: false, error: 'No validator is registered under that operator address', code: 'validator_not_found' });
    return res.json({ success: true, validator });
  } catch (e) {
    console.error('validator detail error:', e.message);
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'This validator profile could not be read from the chain. Please retry.',
      code: 'validator_unavailable',
      detail: e.message,
    });
  }
};

exports.applyValidator = async (req, res) => {
  try {
    const { applicantAddress, validatorAddress, moniker, website, details, selfDelegationAmount, denom } = req.body || {};
    if (!applicantAddress || !moniker) {
      return res.status(400).json({ success: false, error: 'applicant_address_and_moniker_required' });
    }

    const application = await ValidatorApplication.create({
      userId: req.user?._id,
      applicantAddress,
      validatorAddress,
      moniker,
      website,
      details,
      selfDelegationAmount: String(selfDelegationAmount || '0'),
      denom: denom || config.chain.baseDenom,
      status: 'pending',
    });

    return res.json({ success: true, application });
  } catch (e) {
    console.error('validator application error:', e.message);
    return res.status(500).json({ success: false, error: 'application_failed', message: e.message });
  }
};

// Application listing/review now lives solely at /api/admin/validators/*
// (adminPanel.js, requireAdmin + audit logging) — this pair used to
// duplicate it behind a shared static API key with no audit trail; removed
// as dead, insecure code (confirmed no frontend caller).

// Checks the chain directly for whether validatorAddress is a real bonded
// validator — independent of (and not implied by) the application's own
// status/isActiveValidator, which are admin-review bookkeeping only.
async function checkOnChainBonded(validatorAddress) {
  if (!validatorAddress) return false;
  try {
    const base = CHAIN_REST.replace(/\/$/, '');
    const { data } = await axios.get(
      `${base}/cosmos/staking/v1beta1/validators/${encodeURIComponent(validatorAddress)}`,
      { timeout: 5000 }
    );
    return data?.validator?.status === 'BOND_STATUS_BONDED';
  } catch {
    return false;
  }
}

exports.getMyApplication = async (req, res) => {
  try {
    const address = req.query.address?.trim();
    if (!address) {
      return res.status(400).json({ success: false, error: 'address_required' });
    }
    const application = await ValidatorApplication.findOne({ applicantAddress: address }).sort({ submittedAt: -1 });
    if (!application) {
      return res.json({ success: true, application: null });
    }
    const onChainBonded = await checkOnChainBonded(application.validatorAddress);
    return res.json({ success: true, application, onChainBonded });
  } catch (e) {
    console.error('get my application error:', e.message);
    return res.status(500).json({ success: false, error: 'lookup_failed', message: e.message });
  }
};

// Real validator creation is now a client-signed MsgCreateValidator self-bond
// (see mallchain-os-v14/src/services/validatorCreateTx.ts) broadcast through
// the generic /api/staking/broadcast relay, the same pattern used by
// governance/delegate txs. This endpoint used to sign with the treasury key
// while claiming an arbitrary caller-supplied delegator/validator address —
// broken (signature wouldn't match the claimed delegator) and insecure (any
// authed user could invoke it for any address). Removed rather than fixed
// in place, since this platform holds no custodial keys for regular users —
// only the applicant's own wallet can legitimately sign their self-bond.
