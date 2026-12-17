const { config } = require('../config');
const { isValidAddress, getWalletBalance } = require('./mallcoinService');
const {
  fundStakeFromMnemonic,
  fundStakeFromPrivateKey,
  transferAndFundGas,
  isAccountNotFoundError,
} = require('./mallcoinTxBuilder');
const { DirectSecp256k1Wallet, DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
const Redis = require('ioredis');
const { redisTlsOptions, redisAuthOptions } = require('../utils/redisTlsOptions');
const logger = require('../utils/logger');
const { recordFaucetActivity } = require('./liquidityActivityService');

const IS_TEST_ENV = process.env.NODE_ENV === 'test';
const isProduction = process.env.NODE_ENV === 'production';

let redis = null;
let redisConnected = false;

if (!IS_TEST_ENV) {
  redis = new Redis({
    host: config.redis.host || '127.0.0.1',
    port: config.redis.port || 6379,
    password: config.redis.password || undefined,
    lazyConnect: true,
    retryStrategy: () => null,
    ...redisAuthOptions(),
    ...redisTlsOptions(),
  });

  redis.on('error', (err) => logger.error('faucet', 'Redis client error', err));

  redis.connect()
    .then(() => {
      redisConnected = true;
      logger.info('faucet', 'Redis connected for faucet cooldown');
    })
    .catch(() => {
      if (isProduction) {
        logger.error('faucet', 'Redis unavailable in production - faucet service disabled', new Error('redis connect failed'));
      } else {
        logger.warn('faucet', 'Redis unavailable, faucet cooldown will be in-memory only (development mode)');
      }
    });
}

/**
 * Where the payout key would come from on this deployment.
 *
 * This is the question that decides whether production may pay out — the
 * environment *name* never was a good proxy for it. `if (isProduction)
 * return false` was written when this repo had no secrets manager at all, so a
 * production faucet could only sign from a plaintext hot key in the server env,
 * i.e. weaker custody than every other signer in the codebase. That is no longer
 * the shape of the deployment: Vault is configured as the key source
 * (VAULT_ADDR + AppRole, `faucet_mnemonic` under the KV path, 5-of-3 unseal and
 * human custody per scripts/vault-unseal.sh), and keyManager.getFaucetMnemonic
 * already requires Vault in production. The old blanket refusal therefore did
 * nothing about custody — it only made Mallpoints→Mallcoin conversion answer
 * `503 payout_disabled` to every real user the moment the backend ran with
 * NODE_ENV=production, which is what the public domain needs for trust-proxy/HSTS.
 *
 *   'vault' — Vault is configured to hold the faucet key, so payouts may run in
 *             production. Configured is not the same as *answering*: a sealed or
 *             stopped Vault still fails closed, as payout_key_locked below.
 *   'env'   — only a plaintext env var could sign (FAUCET_PRIVATE_KEY_HEX /
 *             FAUCET_MNEMONIC / OPERATOR_MNEMONIC / TREASURY_MNEMONIC). Never
 *             acceptable for payouts in production.
 *   'none'  — nothing configured at all.
 *
 * Reads the same process.env keys keyManager reads, so the gate and the actual
 * resolution can never disagree about which source is in play.
 */
function payoutKeyCustody() {
  const vaultConfigured = Boolean(process.env.VAULT_ADDR)
    && (Boolean(process.env.VAULT_TOKEN)
        || (Boolean(process.env.VAULT_ROLE_ID) && Boolean(process.env.VAULT_SECRET_ID)));
  if (vaultConfigured) return 'vault';
  if (process.env.FAUCET_PRIVATE_KEY_HEX || process.env.FAUCET_MNEMONIC
      || process.env.OPERATOR_MNEMONIC || process.env.TREASURY_MNEMONIC) return 'env';
  return 'none';
}

function isFaucetEnabled() {
  // The kill switch wins everywhere, in every environment.
  if (process.env.FAUCET_ENABLED === 'false') return false;
  if (isProduction) {
    // In production custody decides, and FAUCET_ENABLED=true cannot override it.
    // That preserves the original guarantee ("the env flag can no longer turn it
    // back on") while making the feature exist for real users.
    return payoutKeyCustody() === 'vault';
  }
  return true;
}

/**
 * Whether a *free* handout (an unasked-for MLCNS claim, or gas funding for any
 * address) may run. Kept separate from isFaucetEnabled() on purpose: the
 * production gate above is about custody for settlement credits — Mallpoints
 * conversions and paid purchases, which move value the user already owns or
 * already paid for — and turning those on is not the same decision as starting
 * to drip free tokens to whoever posts an address. Nothing in the payout
 * decision authorises that, so free grants stay off in production until asked
 * for explicitly.
 */
function isFreeGrantEnabled() {
  return isFaucetEnabled() && !isProduction;
}

/**
 * Why payouts are off, for the operator-facing status surface. Null when they
 * are on, so a caller can show one honest sentence instead of a bare false.
 */
function payoutDisabledReason() {
  if (isFaucetEnabled()) return null;
  if (process.env.FAUCET_ENABLED === 'false') return 'switched off by FAUCET_ENABLED=false';
  if (isProduction && payoutKeyCustody() === 'env') {
    return 'production refuses to pay out from a plaintext env-var key; move the faucet key into Vault';
  }
  if (isProduction && payoutKeyCustody() === 'none') {
    return 'no payout key configured (Vault holds the faucet key on this deployment)';
  }
  return 'payouts are disabled on this deployment';
}

async function getFaucetMnemonic() {
  try {
    const { getFaucetMnemonic: km } = require('../utils/keyManager');
    const fromKm = await km();
    if (fromKm) return fromKm;
  } catch (e) {
    logger.warn('faucet', 'Vault-backed faucet key unavailable', { error: e && e.message ? e.message : String(e) });
  }

  // A deployment configured for Vault custody must never silently sign with a
  // different plaintext env mnemonic: when Vault was down at boot, this env
  // key was an old unfunded wallet, so a paid buy failed on-chain
  // ("insufficient balance") instead of reporting that Vault is sealed.
  if (process.env.VAULT_ADDR) return null;

  // Reaching this line in production means Vault did not answer, and everything
  // below is a plaintext key. Returning it would make isFaucetEnabled()'s
  // custody gate decorative, so the fallback is dev/staging only.
  if (isProduction) return null;

  if (process.env.FAUCET_MNEMONIC) return process.env.FAUCET_MNEMONIC;
  if (process.env.OPERATOR_MNEMONIC) {
    if (process.env.ALLOW_OPERATOR_MNEMONIC === 'true') {
      logger.warn('faucet', 'Using OPERATOR_MNEMONIC for faucet operations (ALLOW_OPERATOR_MNEMONIC=true)');
      return process.env.OPERATOR_MNEMONIC;
    }
    return null;
  }
  if (process.env.TEST_MODE === 'true') return process.env.TREASURY_MNEMONIC || null;
  return null;
}

function getFaucetPrivateKeyHex() {
  // FAUCET_PRIVATE_KEY_HEX is a raw key in the process environment and
  // getFundingAccount() prefers it over any mnemonic, so without this it would
  // be the signing path in production regardless of the Vault gate above.
  if (isProduction) return null;
  return process.env.FAUCET_PRIVATE_KEY_HEX || null;
}

async function getFundingAccount() {
  const privateKeyHex = getFaucetPrivateKeyHex();
  if (privateKeyHex) {
    const wallet = await DirectSecp256k1Wallet.fromKey(
      Uint8Array.from(Buffer.from(privateKeyHex.replace(/^0x/, ''), 'hex')),
      config.chain.prefix
    );
    const [account] = await wallet.getAccounts();
    return {
      source: 'private_key',
      privateKeyHex,
      address: account.address,
    };
  }

  let mnemonic;
  try { mnemonic = await getFaucetMnemonic(); } catch (_) { mnemonic = null; }
  if (!mnemonic) return null;

  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, {
    prefix: config.chain.prefix,
  });
  const [account] = await wallet.getAccounts();
  return {
    source: 'mnemonic',
    mnemonic,
    address: account.address,
  };
}

// C1: Faucet-unfunded not-ready error.
//
// Genesis repair (adding the faucet mnemonic's derived address to
// auth.accounts + bank.balances) might not have been applied yet. Rather
// than bubbling the raw Cosmos "account does not exist on chain" SDK error
// as a 500 INTERNAL_ERROR, surface an HTTP 503 with a structured error
// code so frontends can render "Faucet not ready — contact admin to fund
// faucetAddress in genesis". This aligns with the project preference for
// explicit not-ready states over simulated/mock data.
function faucetUnfundedError(fundingAccount, underlyingMessage) {
  const err = new Error(
    `Faucet wallet ${fundingAccount?.address || '(unknown)'} holds no MLCNS: its x/mlcoin wallet balance is empty, so payouts cannot be signed. An operator must send mlcoin to this address (MsgTransferMallcoin) to refill the payout float.`
  );
  err.status = 503;
  err.code = 'faucet_unfunded';
  err.faucetAddress = fundingAccount?.address || null;
  if (underlyingMessage) err.underlying = underlyingMessage;
  return err;
}

// Lightweight predicate that gates whether a faucet credit/fund operation
// is safe to attempt. It first resolves the funding account address, then
// asks the chain REST whether the wallet exists — if both resolve and the
// wallet balance record shows `exists: false`, the not-ready error is
// raised before we ever call into the Cosmos RPC (avoiding the ambiguous
// "account not found" text altogether).
async function guardFaucetFundedOrThrow(fundingAccount, amountMlcns = null) {
  if (!fundingAccount) return;
  try {
    const balance = await getWalletBalance(fundingAccount.address);
    if (balance && balance.exists === false) {
      throw faucetUnfundedError(fundingAccount, 'wallet_balance REST returned exists:false');
    }
    // Existence alone is not enough: MsgTransferMallcoin deducts amount + fee
    // (97/10,000,000, min 1 base unit) from the sender. A funded-once-but-nearly
    // -empty wallet would pass the old check and then fail the broadcast.
    if (amountMlcns !== null && amountMlcns !== undefined && Number.isFinite(Number(amountMlcns))) {
      const amountBase = BigInt(Math.round(Number(amountMlcns) * 1e6));
      if (amountBase > 0n) {
        let feeBase = (amountBase * 97n) / 10_000_000n;
        if (feeBase === 0n) feeBase = 1n;
        const needed = amountBase + feeBase;
        const available = BigInt(String(balance.available ?? balance.balance ?? '0'));
        if (available < needed) {
          const err = new Error(
            `Faucet wallet ${fundingAccount.address} holds ${Number(available) / 1e6} MLCNS, less than the ${Number(needed) / 1e6} MLCNS (amount + fee) this payout needs. Refill the payout float.`
          );
          err.status = 503;
          err.code = 'faucet_unfunded';
          err.faucetAddress = fundingAccount.address;
          err.availableBase = available.toString();
          err.requiredBase = needed.toString();
          throw err;
        }
      }
    }
  } catch (e) {
    // If getWalletBalance already threw our structured error, re-raise it
    // verbatim; otherwise wrap common "account-not-found" style messages.
    if (e && e.code === 'faucet_unfunded') throw e;
    if (isAccountNotFoundError(e)) throw faucetUnfundedError(fundingAccount, e.message);
    // Any other failure (network, circuit open) passes through unchanged:
    // surfacing the real root cause is better than wrongly claiming the
    // faucet is unfunded when the chain is simply offline.
    throw e;
  }
}

const DEFAULT_MLCNS = Number(process.env.FAUCET_MLCNS_AMOUNT || 1000);
const DEFAULT_STAKE = process.env.FAUCET_STAKE_AMOUNT || '100';
const MAX_PER_REQUEST = Number(process.env.FAUCET_MAX_MLCNS || 10000);
const COOLDOWN_MS = Number(process.env.FAUCET_COOLDOWN_MS || 60_000);

// Fallback in-memory Map only for development/test mode
const lastRequestByAddress = new Map();

// Pure predicate: has enough time passed since lastRequestTime to allow another request?
function checkCooldown(lastRequestTime, cooldownMs) {
  if (!lastRequestTime) return true;
  return Date.now() - lastRequestTime >= cooldownMs;
}

async function checkAddressCooldown(address) {
  const cooldownKey = `faucet_cooldown:${address}`;

  if (isProduction && !redisConnected) {
    const err = new Error('Faucet service unavailable: Redis required in production');
    err.status = 503;
    throw err;
  }

  let last = null;
  try {
    if (redis && typeof redis.get === 'function') {
      const stored = await redis.get(cooldownKey);
      last = stored ? parseInt(stored, 10) : null;
    } else {
      last = lastRequestByAddress.get(address) || null;
    }
  } catch (redisErr) {
    if (isProduction) {
      const err = new Error('Faucet service unavailable: Redis connection failed');
      err.status = 503;
      throw err;
    }
    last = lastRequestByAddress.get(address) || null;
  }

  if (!checkCooldown(last, COOLDOWN_MS)) {
    const waitSec = Math.ceil((COOLDOWN_MS - (Date.now() - last)) / 1000);
    const err = new Error(`Faucet cooldown: try again in ${waitSec}s`);
    err.status = 429;
    throw err;
  }
}

// Pure validation: is this faucet request well-formed? Does not check cooldown or funding.
function validateFaucetRequest({ walletAddress, amount } = {}) {
  if (!isValidAddress(walletAddress)) {
    return { valid: false, error: 'Invalid address' };
  }

  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return { valid: false, error: 'Amount must be greater than 0' };
  }
  if (numericAmount > MAX_PER_REQUEST) {
    return { valid: false, error: `Amount exceeds maximum of ${MAX_PER_REQUEST} MLCNS per request` };
  }

  return { valid: true };
}

async function setCooldown(address) {
  const cooldownKey = `faucet_cooldown:${address}`;

  if (isProduction && !redisConnected) {
    logger.error('faucet', 'Cannot set cooldown: Redis unavailable in production', new Error('redis not connected'));
    return;
  }

  try {
    if (redis && typeof redis.setEx === 'function') {
      await redis.setEx(cooldownKey, COOLDOWN_MS / 1000, Date.now().toString());
    } else {
      lastRequestByAddress.set(address, Date.now());
    }
  } catch (redisErr) {
    if (isProduction) {
      logger.error('faucet', 'Cannot set cooldown: Redis connection failed', redisErr);
      return;
    }
    lastRequestByAddress.set(address, Date.now());
  }
}

/**
 * Read-only rehearsal of creditMlcns' refusal conditions, for callers that
 * must know whether a payout is possible BEFORE they commit a balance change.
 *
 * POST /api/mallpoints/convert debits Mallpoints in a Mongo transaction and
 * then pays out through this faucet. Discovering at credit time that the
 * payout cannot happen — payouts switched off, the payout wallet unfunded,
 * the amount over the per-request cap — meant the route debited, rolled the
 * debit back, and answered a generic 502 whose detail ("Faucet is disabled in
 * production", "Amount must be between 0 and 10000 MLCNS") described our
 * infrastructure rather than anything the caller could act on.
 *
 * Returns null when the credit would be attempted, otherwise the reason it
 * would not, as { status, code, error } plus `maxMlcns` when a limit is what
 * blocks it. Never mutates: no cooldown is consumed, no tx is broadcast.
 */
async function preflightMlcnsPayout(address, amountMlcns) {
  // Cheap, hermetic checks first so a request that can never be paid is
  // refused without touching Redis, the payout wallet, or the chain.
  if (!isValidAddress(address)) {
    return { status: 400, code: 'invalid_address', error: 'Invalid recipient address' };
  }

  const amount = Number(amountMlcns);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { status: 400, code: 'invalid_amount', error: 'Payout amount must be greater than 0' };
  }
  if (amount > MAX_PER_REQUEST) {
    return {
      status: 400,
      code: 'over_payout_limit',
      error: `This conversion pays out ${amount} Mallcoin, above the ${MAX_PER_REQUEST} maximum for a single conversion.`,
      maxMlcns: MAX_PER_REQUEST,
    };
  }

  if (!isFaucetEnabled()) {
    return {
      status: 503,
      code: 'payout_disabled',
      error: `Mallcoin payouts are switched off on this deployment (${payoutDisabledReason()}), so Mallpoints cannot be converted yet.`,
    };
  }

  // getFundingAccount() resolves the key, which for a Vault-backed deployment
  // means a live Vault call. A sealed or stopped Vault must read as its own
  // state: it is one operator unseal away from paying, whereas "no payout wallet
  // configured" tells the operator to go provision a key. Telling those apart is
  // also why a wallet-construction error is absorbed here — preflight's contract
  // is "reason or null", never a throw.
  const fundingAccount = await getFundingAccount().catch(() => null);
  if (!fundingAccount) {
    if (payoutKeyCustody() === 'vault') {
      return {
        status: 503,
        code: 'payout_key_locked',
        error: 'The payout key is held in Vault, which is not answering on this deployment (it boots sealed). No Mallpoints were moved — conversion works again once an operator unseals it.',
      };
    }
    return {
      status: 503,
      code: 'payout_unconfigured',
      error: 'This server has no funded payout wallet configured, so Mallpoints cannot be converted yet.',
    };
  }

  try {
    await checkAddressCooldown(address);
  } catch (e) {
    if (e && e.status === 429) return { status: 429, code: 'payout_cooldown', error: e.message };
    if (e && e.code === 'faucet_unfunded') {
      return { status: 503, code: 'payout_unfunded', error: 'The payout wallet is not ready on-chain yet — try again shortly.' };
    }
    // Redis/chain unavailability is not a reason to refuse a payout outright:
    // creditMlcns applies the same checks again and is the authority there, so
    // let the real attempt surface the real root cause.
  }

  try {
    await guardFaucetFundedOrThrow(fundingAccount, amount);
  } catch (e) {
    if (e && e.code === 'faucet_unfunded') {
      return { status: 503, code: 'payout_unfunded', error: 'The payout wallet cannot cover this payout right now — try again shortly.' };
    }
    // Same reasoning: a chain read that failed for network reasons must not be
    // reported to the user as "you cannot convert".
  }

  return null;
}

/**
 * Credit MLCNS to a wallet via on-chain MsgTransferMallcoin from the faucet account.
 */
async function creditMlcns(address, amountMlcns = DEFAULT_MLCNS) {
  if (!isFaucetEnabled()) {
    const err = new Error(`Mallcoin payouts are switched off on this deployment (${payoutDisabledReason()})`);
    err.status = 403;
    throw err;
  }

  const fundingAccount = await getFundingAccount().catch(() => null);
  if (!fundingAccount) {
    const err = new Error(
      payoutKeyCustody() === 'vault'
        ? 'The payout key is held in Vault, which is not answering on this deployment (it boots sealed)'
        : 'Set FAUCET_PRIVATE_KEY_HEX, FAUCET_MNEMONIC, or OPERATOR_MNEMONIC (wallet must hold MLCNS + stake for gas)'
    );
    err.status = 503;
    throw err;
  }

  if (!isValidAddress(address)) {
    const err = new Error('Invalid recipient address');
    err.status = 400;
    throw err;
  }

  const amount = Number(amountMlcns);
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_PER_REQUEST) {
    const err = new Error(`Amount must be between 0 and ${MAX_PER_REQUEST} MLCNS`);
    err.status = 400;
    throw err;
  }

  await checkAddressCooldown(address);

  // C1: Faucet-account existence gate BEFORE any signature/broadcast.
  // If the faucet mnemonic doesn't resolve to an account that exists on
  // chain, raise the explicit 503 `faucet_unfunded` error instead of
  // bubbling a generic Cosmos SDK "account does not exist on chain" 500.
  await guardFaucetFundedOrThrow(fundingAccount, amount);

  // transferAndFundGas signs both the MLCNS transfer and the stake-gas top-up
  // against one locally-tracked sequence number (see its doc comment) so the
  // second tx can't be rejected for racing the first tx's on-chain sequence
  // bump. Still two separate broadcasts, so a gas-funding failure can't roll
  // back an already-successful MLCNS transfer.
  let transfer, gasFunding;
  try {
    ({ transfer, gasFunding } = await transferAndFundGas({
      mnemonic: fundingAccount.source === 'private_key' ? undefined : fundingAccount.mnemonic,
      privateKeyHex: fundingAccount.source === 'private_key' ? fundingAccount.privateKeyHex : undefined,
      toAddress: address,
      amountMlcns: amount,
      amountStake: DEFAULT_STAKE,
      memo: 'dev faucet MLCNS',
      fundGas: process.env.FAUCET_FUND_GAS !== 'false',
    }));
  } catch (e) {
    // Defense-in-depth: if the guard above races with a new genesis export
    // or an account-reset during development, reclassify the underlying
    // SDK error to `faucet_unfunded` so the controller can still render
    // the explicit not-ready card instead of INTERNAL_ERROR.
    if (isAccountNotFoundError(e)) throw faucetUnfundedError(fundingAccount, e.message);
    throw e;
  }

  await setCooldown(address);

  // Pool-ledger coverage: every faucet grant is recorded in the liquidity
  // activity ledger as an informational row (affectsReserves: false — a
  // dev/test MLCNS grant moves no fiat into or out of the pool).
  // Fire-and-forget: a ledger miss must never fail an already-broadcast
  // faucet credit.
  try {
    Promise.resolve(recordFaucetActivity({
      address,
      amountMlcns: amount,
      txHash: transfer?.txHash,
      stage: 'faucet_credited',
      metadata: { gasFundingTxHash: gasFunding?.txHash || null },
    })).catch((ledgerErr) => logger.warn('faucet', 'pool-activity ledger write failed (non-fatal)', {
      address,
      error: ledgerErr?.message || String(ledgerErr),
    }));
  } catch (hookErr) {
    logger.warn('faucet', 'pool-activity ledger hook failed (non-fatal)', {
      address,
      error: hookErr?.message || String(hookErr),
    });
  }

  const balance = await getWalletBalance(address);

  return {
    success: true,
    transfer,
    gasFunding,
    balance,
    denom: 'MLCNS',
  };
}

/**
 * The per-request MLCNS ceiling, for callers that need to turn a rate into a
 * maximum number of points (the conversion route does, so it can tell a holder
 * exactly how much of their balance one conversion can carry instead of just
 * refusing). Reading FAUCET_MAX_MLCNS is the operator's lever; this is the only
 * honest way to see it without an async status call.
 */
function payoutMaxMlcns() {
  return MAX_PER_REQUEST;
}

async function getFaucetStatus() {
  const privateKeyHex = getFaucetPrivateKeyHex();
  let mnemonic;
  try { mnemonic = await getFaucetMnemonic(); } catch (_) { mnemonic = null; }
  let faucetBalance = null;
  let faucetAddress = null;
  let source = null;

  try {
    const fundingAccount = await getFundingAccount();
    if (fundingAccount) {
      faucetAddress = fundingAccount.address;
      faucetBalance = await getWalletBalance(fundingAccount.address);
      source = fundingAccount.source;
    }
  } catch {
    /* ignore */
  }

  if (!faucetAddress && mnemonic) {
    try {
      const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, {
        prefix: config.chain.prefix,
      });
      const [account] = await wallet.getAccounts();
      faucetAddress = account.address;
      faucetBalance = await getWalletBalance(account.address);
      source = 'mnemonic';
    } catch {
      /* ignore */
    }
  }

  return {
    enabled: isFaucetEnabled(),
    // What an operator needs to act on: where the key lives, and why payouts are
    // off when they are. `configured` alone could not distinguish "no key" from
    // "key in Vault, Vault sealed".
    keyCustody: payoutKeyCustody(),
    disabledReason: payoutDisabledReason(),
    configured: Boolean(privateKeyHex || mnemonic),
    faucetAddress,
    faucetBalance,
    funded: Boolean(faucetBalance && faucetBalance.exists && faucetBalance.balance !== '0'),
    source,
    defaultMlcns: DEFAULT_MLCNS,
    defaultStake: DEFAULT_STAKE,
    maxMlcns: MAX_PER_REQUEST,
    cooldownMs: COOLDOWN_MS,
  };
}

/**
 * Fund only stake (gas) to a wallet — used when the user already has MLCNS
 * but needs native stake tokens to pay transaction fees.
 */
async function fundGas(address) {
  if (!isFreeGrantEnabled()) {
    const err = new Error(
      isProduction
        ? 'Free gas funding is not enabled on a production deployment'
        : 'Faucet is disabled'
    );
    err.status = 403;
    throw err;
  }

  const fundingAccount = await getFundingAccount();
  if (!fundingAccount) {
    const err = new Error('Faucet funding source not configured');
    err.status = 503;
    throw err;
  }

  if (!isValidAddress(address)) {
    const err = new Error('Invalid recipient address');
    err.status = 400;
    throw err;
  }

  await checkAddressCooldown(address);

  // C1: same faucet-unfunded gate used in creditMlcns — fail early with
  // explicit 503 instead of the SDK's raw not-found error.
  await guardFaucetFundedOrThrow(fundingAccount);

  let result;
  try {
    result =
      fundingAccount.source === 'private_key'
        ? await fundStakeFromPrivateKey({
            privateKeyHex: fundingAccount.privateKeyHex,
            toAddress: address,
            amountStake: DEFAULT_STAKE,
          })
        : await fundStakeFromMnemonic({
            mnemonic: fundingAccount.mnemonic,
            toAddress: address,
            amountStake: DEFAULT_STAKE,
          });
  } catch (e) {
    if (isAccountNotFoundError(e)) throw faucetUnfundedError(fundingAccount, e.message);
    throw e;
  }

  await setCooldown(address);

  return {
    success: true,
    funded: true,
    amount: DEFAULT_STAKE,
    denom: 'stake',
    result,
  };
}

module.exports = {
  isFaucetEnabled,
  isFreeGrantEnabled,
  payoutKeyCustody,
  payoutDisabledReason,
  payoutMaxMlcns,
  preflightMlcnsPayout,
  creditMlcns,
  fundGas,
  getFaucetStatus,
  getFaucetMnemonic,
  getFaucetPrivateKeyHex,
  checkCooldown,
  validateFaucetRequest,
};
