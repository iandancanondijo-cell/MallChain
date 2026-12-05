/* eslint-env node */
/* global require, module, process */
const logger = require('../utils/logger');
const keyManager = require('../utils/keyManager');

// One tolerant front door for the three platform signing keys.
//
// Before this existed the backend had three overlapping ways to obtain the
// same secrets and no single one was authoritative:
//   - `utils/keyManager.js` — Vault-first (static token or AppRole, retry,
//     KV v2 unwrap), throws when Vault is configured and refuses to answer.
//   - `utils/keystore.js` — env-first, Vault-second, no AppRole, no retry;
//     reachable from nothing outside its own test.
//   - ~12 call sites reading `process.env.OPERATOR_MNEMONIC` /
//     `TREASURY_MNEMONIC` inline, which no Vault can ever satisfy.
// The practical consequence: the proven Vault path was dead code, and a
// deployment that stores keys only in Vault signs nothing — the cash-out burn
// dies with "OPERATOR_MNEMONIC is not configured" while the key sits in Vault.
//
// This module keeps keyManager's policy (Vault first, fail closed in
// production) and adds the one thing a call site needs: it never throws.
// A caller that cannot get a key must still be able to record WHY the step
// failed instead of turning a settlement into a 500.
//
// `source` is reported (`vault` | `env` | `none`) so logs and admin output can
// say where the platform actually signed from, rather than implying Vault when
// a plaintext env var was used.

const ENV_BY_KIND = {
  operator: 'OPERATOR_MNEMONIC',
  treasury: 'TREASURY_MNEMONIC',
  faucet: 'FAUCET_MNEMONIC',
};

const GETTER_BY_KIND = {
  operator: 'getOperatorMnemonic',
  treasury: 'getTreasuryMnemonic',
  faucet: 'getFaucetMnemonic',
};

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

// Memoised per process, but only on success: a key that was missing at first
// attempt (Vault not yet unsealed) must be re-fetchable once it is there,
// while a steady-state Vault does not get hit on every settlement.
const cache = new Map();

/**
 * @param {'operator'|'treasury'|'faucet'} kind
 * @param {{forceFresh?: boolean}} [opts]
 * @returns {Promise<{mnemonic: string|null, source: 'vault'|'env'|'none', reason?: string}>}
 */
async function resolveSigningMnemonic(kind, opts = {}) {
  const envVar = ENV_BY_KIND[kind];
  const getter = GETTER_BY_KIND[kind];
  if (!envVar || !getter) {
    return { mnemonic: null, source: 'none', reason: `unknown signing key kind: ${kind}` };
  }

  if (!opts.forceFresh && cache.has(kind)) return cache.get(kind);

  let vaultError = null;
  try {
    const fromVault = await keyManager[getter]();
    if (fromVault) {
      // keyManager falls through to the documented env fallback under
      // TEST_MODE / ALLOW_OPERATOR_MNEMONIC, so label the source by whether a
      // Vault was actually configured rather than assuming one.
      const source = process.env.VAULT_ADDR ? 'vault' : 'env';
      const result = { mnemonic: fromVault, source };
      cache.set(kind, result);
      return result;
    }
  } catch (e) {
    vaultError = e.message || String(e);
  }

  // Vault did not answer. In production that is the end of the road: keyManager
  // fails closed on purpose and this must not undo that by finding a plaintext
  // variable. Outside production, the env value the other services already use
  // stays usable, with the reason logged.
  if (process.env[envVar]) {
    if (isProduction()) {
      logger.error('signingKeys', `${kind} key: refusing the ${envVar} fallback in production (${vaultError || 'Vault returned no value'})`);
      return { mnemonic: null, source: 'none', reason: vaultError || 'Vault returned no value' };
    }
    if (vaultError) {
      logger.warn('signingKeys', `${kind} key: Vault unavailable (${vaultError}); using ${envVar} outside production`);
    }
    const result = { mnemonic: process.env[envVar], source: 'env' };
    cache.set(kind, result);
    return result;
  }

  const reason = vaultError
    ? `Vault failed and ${envVar} is not set: ${vaultError}`
    : `Vault is not configured and ${envVar} is not set`;
  logger.warn('signingKeys', `${kind} key unavailable: ${reason}`);
  return { mnemonic: null, source: 'none', reason };
}

function _resetSigningKeyCache() {
  cache.clear();
}

module.exports = {
  resolveSigningMnemonic,
  // exported for tests — the cache is process-wide by design
  _resetSigningKeyCache,
};
