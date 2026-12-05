/* eslint-env node */
/* global require, module, process */
const axios = require('axios');
const { Console } = require('console');
const { stdout, stderr } = require('process');
const console = new Console(stdout, stderr);

const CHAIN_REST = process.env.CHAIN_REST_URL || process.env.VITE_CHAIN_REST || 'http://localhost:1317';
const DENOM = process.env.DENOM || 'mlcoin';
const MLCNS_DECIMALS = Number(process.env.MLCNS_DECIMALS || 6);

/**
 * Current circulating MLCNS supply, in display units.
 *
 * Two sources, in order of trustworthiness:
 *
 *  1. x/mlcoin's `EmissionState.circulating`. MLCNS balances live in the
 *     module's own ledger (WalletBalance), not in x/bank coins, so this is the
 *     number that actually describes how much MLCNS exists. It is also the
 *     figure the cash-out burn rate's dynamic thresholds are compared against,
 *     and the one MsgBurnMallcoin decrements when a burn lands.
 *  2. x/bank total supply for the denom, via
 *     `/cosmos/bank/v1beta1/supply/by_denom?denom=...`.
 *
 * The previous version queried `/cosmos/bank/v1beta1/supply/{denom}`, which
 * this SDK no longer serves — it answers HTTP 200 with
 * `{"code":12,"message":"Not Implemented"}` (an unregistered grpc-gateway path,
 * not an empty result). The axios call therefore "succeeded" with no amount,
 * `BigInt(undefined || 0)` produced 0, and every caller silently received the
 * 1,000,000,000 estimate. A supply-dependent burn rate has been computed from
 * a made-up number ever since.
 *
 * So: no fabricated fallback any more. Returns `null` when the chain cannot be
 * read, and callers decide what a missing supply means. For the cash-out burn
 * that is `burnCalculator.getEffectiveBurnRate`'s static policy path, which is
 * the right tiebreaker anyway.
 *
 * @returns {Promise<number|null>}
 */
async function getCirculatingSupply() {
  const cleanBase = CHAIN_REST.replace(/\/$/, '');

  const fromEmissionState = await readEmissionStateSupply(cleanBase);
  if (fromEmissionState !== null) return fromEmissionState;

  return readBankSupply(cleanBase, { height: undefined });
}

/**
 * Circulating supply at a specific block height, for historical comparisons.
 * Returns null when the chain cannot answer.
 */
async function getCirculatingSupplyAtHeight(height) {
  const cleanBase = CHAIN_REST.replace(/\/$/, '');

  const fromEmissionState = await readEmissionStateSupply(cleanBase, height);
  if (fromEmissionState !== null) return fromEmissionState;

  return readBankSupply(cleanBase, { height });
}

async function readEmissionStateSupply(cleanBase, height) {
  try {
    const { data } = await axios.get(
      `${cleanBase}/tmp/marketplace/mlcoin/v1/emission_state`,
      { params: height ? { height } : undefined, timeout: 5000 }
    );
    const raw = data?.emission_state?.circulating ?? data?.circulating;
    if (raw === undefined || raw === null) return null;
    const base = BigInt(String(raw));
    const supply = Number(base) / 10 ** MLCNS_DECIMALS;
    console.log(`[Supply] Circulating supply (x/mlcoin emission state): ${supply} ${DENOM}`);
    return supply;
  } catch (err) {
    console.warn('[Supply] Emission-state supply unavailable:', err.message || err);
    return null;
  }
}

async function readBankSupply(cleanBase, { height } = {}) {
  try {
    const params = { denom: DENOM };
    if (height) params.height = height;
    const { data } = await axios.get(
      `${cleanBase}/cosmos/bank/v1beta1/supply/by_denom`,
      { params, timeout: 5000 }
    );
    // A grpc-gateway "Not Implemented" envelope arrives as HTTP 200 with a
    // `code` field — treat it as unavailable rather than as a zero supply.
    if (data && data.code !== undefined && data.code !== 0) {
      console.warn('[Supply] Bank supply route unavailable:', data.message || data.code);
      return null;
    }
    const base = BigInt(String(data?.amount?.amount || 0));
    const supply = Number(base) / 10 ** MLCNS_DECIMALS;
    console.log(`[Supply] Circulating supply (bank): ${supply} ${DENOM}`);
    return supply;
  } catch (err) {
    console.error('[Supply] Failed to fetch circulating supply:', err.message || err);
    return null;
  }
}

module.exports = {
  getCirculatingSupply,
  getCirculatingSupplyAtHeight,
};
