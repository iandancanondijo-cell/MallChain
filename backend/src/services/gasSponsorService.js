/**
 * Sponsored gas / pay-in-MLPTS paymaster.
 *
 * A configured sponsor wallet grants a short-lived Cosmos fee allowance
 * (MsgGrantAllowance / BasicAllowance) to a user's wallet, paid for in MLPTS
 * debited from the user's balance. Once the allowance is on chain the user's
 * client-signed transactions can set feeGranter to the sponsor address and
 * the sponsor's stake covers the network fee.
 *
 * The chain's x/feegrant module is already wired in app_config.go and its
 * REST query live at /cosmos/feegrant/v1beta1/allowances/:grantee.
 */
const axios = require('axios');
const mongoose = require('mongoose');
const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
const { GasPrice, calculateFee } = require('@cosmjs/stargate');
const { MsgGrantAllowance } = require('cosmjs-types/cosmos/feegrant/v1beta1/tx');
const { BasicAllowance } = require('cosmjs-types/cosmos/feegrant/v1beta1/feegrant');
const { Timestamp } = require('cosmjs-types/google/protobuf/timestamp');
const { config } = require('../config');
const logger = require('../utils/logger');
const User = require('../models/user');
const { syncMallPointAccount } = require('./mallpointsService');
const {
  walletFromPrivateKey,
  connectClientWithSigner,
  broadcastSignedTx,
} = require('./mallcoinTxBuilder');
const { isValidAddress } = require('./mallcoinService');

const CHAIN_REST = config.chain.rest.replace(/\/$/, '');
const MSG_GRANT_ALLOWANCE = '/cosmos.feegrant.v1beta1.MsgGrantAllowance';
const BASIC_ALLOWANCE_TYPE = '/cosmos.feegrant.v1beta1.BasicAllowance';
const inFlightGrants = new Set();

class GasSponsorError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.name = 'GasSponsorError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function sponsorCostMlpts() {
  const n = Number(process.env.GAS_SPONSOR_MLPTS_COST || 1);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function spendLimitBaseUnits() {
  const stake = Number(process.env.GAS_SPONSOR_SPEND_LIMIT_STAKE || 0.05);
  const base = Math.floor((Number.isFinite(stake) && stake > 0 ? stake : 0.05) * 1e6);
  return Math.max(base, 1000);
}

function allowanceTtlSeconds() {
  const n = Number(process.env.GAS_SPONSOR_ALLOWANCE_TTL_SECONDS || 86400);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 86400;
}

function baseDenom() {
  return config.chain.baseDenom || 'stake';
}

function sponsorKeyCustody() {
  const vaultConfigured = Boolean(process.env.VAULT_ADDR)
    && (Boolean(process.env.VAULT_TOKEN)
      || (Boolean(process.env.VAULT_ROLE_ID) && Boolean(process.env.VAULT_SECRET_ID)));
  if (vaultConfigured) return 'vault';
  if (process.env.GAS_SPONSOR_PRIVATE_KEY_HEX || process.env.GAS_SPONSOR_MNEMONIC) return 'env';
  return 'none';
}

function getSponsorPrivateKeyHex() {
  // Plaintext private key is acceptable only outside production, matching the
  // faucet custody rule: production must sign from Vault.
  if (process.env.NODE_ENV === 'production') return null;
  return process.env.GAS_SPONSOR_PRIVATE_KEY_HEX || null;
}

async function getSponsorMnemonic() {
  const { getGasSponsorMnemonic } = require('../utils/keyManager');
  return getGasSponsorMnemonic();
}

function sponsorDisabledReason(custody) {
  if (custody === 'vault') {
    return 'The gas sponsor key is held in Vault, which is not answering on this deployment. No sponsorship was started.';
  }
  if (process.env.NODE_ENV === 'production' && custody === 'env') {
    return 'Production refuses to sign sponsorships from a plaintext env-var key; move the gas sponsor key into Vault.';
  }
  return 'This server has no gas sponsor wallet configured.';
}

async function resolveSponsorAccount() {
  const privateKeyHex = getSponsorPrivateKeyHex();
  if (privateKeyHex) {
    const wallet = await walletFromPrivateKey(privateKeyHex);
    const [account] = await wallet.getAccounts();
    return { source: 'private_key', privateKeyHex, address: account.address };
  }

  let mnemonic = null;
  try {
    mnemonic = await getSponsorMnemonic();
  } catch (err) {
    logger.warn('gasSponsor', 'sponsor mnemonic unavailable', { error: err.message });
    return null;
  }
  if (!mnemonic) return null;

  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: config.chain.prefix });
  const [account] = await wallet.getAccounts();
  return { source: 'mnemonic', mnemonic, address: account.address };
}

function parseExpirationMs(expiration) {
  if (!expiration) return null;
  if (typeof expiration === 'string') {
    const ms = Date.parse(expiration);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof expiration === 'object') {
    const seconds = expiration.seconds ?? expiration.Seconds;
    if (seconds !== undefined && seconds !== null && String(seconds) !== '0') {
      return Number(seconds) * 1000;
    }
  }
  return null;
}

function normalizeSpendLimit(limit) {
  if (!Array.isArray(limit)) return [];
  return limit.map((coin) => ({
    denom: coin.denom || coin.Denom || '',
    amount: String(coin.amount ?? coin.Amount ?? '0'),
  }));
}

function parseAllowanceEntry(entry, granter) {
  if (!entry || entry.granter !== granter) return null;
  const a = entry.allowance || {};
  const typeUrl = a['@type'] || a.typeUrl || a.type_url || '';
  if (!/BasicAllowance$/u.test(typeUrl)) return null;

  let spendLimit = normalizeSpendLimit(a.spend_limit || a.spendLimit);
  let expiration = a.expiration;
  if (!spendLimit.length && a.value) {
    try {
      const decoded = BasicAllowance.decode(Buffer.from(a.value, 'base64'));
      spendLimit = normalizeSpendLimit(decoded.spendLimit);
      if (decoded.expiration) {
        expiration = new Date(Number(decoded.expiration.seconds) * 1000).toISOString();
      }
    } catch {
      return null;
    }
  }
  const expMs = parseExpirationMs(expiration);
  const active = expMs === null || expMs > Date.now();
  return {
    granter: entry.granter,
    grantee: entry.grantee || null,
    typeUrl: typeUrl || BASIC_ALLOWANCE_TYPE,
    spendLimit,
    expiration: expMs !== null ? new Date(expMs).toISOString() : null,
    active,
  };
}

async function findActiveAllowance(grantee, granter) {
  const url = `${CHAIN_REST}/cosmos/feegrant/v1beta1/allowances/${encodeURIComponent(grantee)}`;
  const { data } = await axios.get(url, { timeout: 8000 });
  const allowances = Array.isArray(data?.allowances) ? data.allowances : [];
  for (const entry of allowances) {
    const parsed = parseAllowanceEntry(entry, granter);
    if (!parsed || !parsed.active) continue;
    const denom = baseDenom();
    const coin = parsed.spendLimit.find((c) => c.denom === denom);
    if (coin && Number(coin.amount) <= 0) continue;
    return parsed;
  }
  return null;
}

async function getSponsorStatus(granteeAddress) {
  const custody = sponsorKeyCustody();
  let sponsorAccount = null;
  try {
    sponsorAccount = await resolveSponsorAccount();
  } catch (err) {
    logger.warn('gasSponsor', 'sponsor account resolution failed', { error: err.message });
  }

  const spendBase = spendLimitBaseUnits();
  const status = {
    configured: Boolean(sponsorAccount),
    keyCustody: custody,
    sponsorAddress: sponsorAccount?.address || null,
    costMlpts: sponsorCostMlpts(),
    spendLimit: { denom: baseDenom(), amount: String(spendBase) },
    spendLimitStake: spendBase / 1e6,
    allowanceTtlSeconds: allowanceTtlSeconds(),
    gasPrice: config.chain.gasPrice,
    reason: sponsorAccount ? null : sponsorDisabledReason(custody),
    allowance: null,
  };

  if (granteeAddress && sponsorAccount) {
    try {
      status.allowance = await findActiveAllowance(granteeAddress, sponsorAccount.address);
    } catch (err) {
      logger.warn('gasSponsor', 'allowance lookup failed', { error: err.message });
    }
  }
  return status;
}

async function debitMlpts(userId, walletAddress, amount) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const user = await User.findOneAndUpdate(
        {
          _id: userId,
          $expr: {
            $gte: [
              { $subtract: [{ $ifNull: ['$mlpts_balance', 0] }, { $ifNull: ['$mlpts_purchased_balance', 0] }] },
              amount,
            ],
          },
        },
        { $inc: { mlpts_balance: -amount } },
        { new: true, session }
      );
      if (!user) {
        throw new GasSponsorError(
          'insufficient_mlpts',
          `You need ${amount} earned MLPTS to sponsor this send's network fee (purchased MLPTS are reserved for campaign funding).`,
          402
        );
      }
      await syncMallPointAccount(walletAddress, -amount, session, {
        userId,
        flow: 'gas_sponsorship',
        note: 'Sponsored gas fee allowance paid in MLPTS',
      });
    });
  } finally {
    await session.endSession();
  }
}

async function refundMlpts(userId, walletAddress, amount) {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await User.updateOne({ _id: userId }, { $inc: { mlpts_balance: amount } }, { session });
      await syncMallPointAccount(walletAddress, amount, session, {
        userId,
        flow: 'gas_sponsorship_refund',
        note: 'Sponsored gas grant failed; MLPTS refunded',
      });
    });
    return true;
  } catch (err) {
    logger.error('gasSponsor', 'MLPTS refund after failed grant failed', {
      userId: String(userId),
      walletAddress,
      amount,
      error: err.message,
    });
    return false;
  } finally {
    await session.endSession();
  }
}

async function broadcastGrant(sponsorAccount, grantee, spendBase, expiration) {
  const wallet = sponsorAccount.source === 'private_key'
    ? await walletFromPrivateKey(sponsorAccount.privateKeyHex)
    : await DirectSecp256k1HdWallet.fromMnemonic(sponsorAccount.mnemonic, { prefix: config.chain.prefix });
  const [account] = await wallet.getAccounts();
  if (account.address !== sponsorAccount.address) {
    throw new Error('Sponsor key does not match sponsor address');
  }

  const client = await connectClientWithSigner(wallet);
  const basic = BasicAllowance.fromPartial({
    spendLimit: [{ denom: baseDenom(), amount: String(spendBase) }],
    expiration: Timestamp.fromPartial({
      seconds: BigInt(Math.floor(expiration.getTime() / 1000)),
      nanos: 0,
    }),
  });
  const msg = {
    typeUrl: MSG_GRANT_ALLOWANCE,
    value: MsgGrantAllowance.fromPartial({
      granter: account.address,
      grantee,
      allowance: {
        typeUrl: BASIC_ALLOWANCE_TYPE,
        value: BasicAllowance.encode(basic).finish(),
      },
    }),
  };

  const gasEst = await client.simulate(account.address, [msg], 'gas sponsorship').catch(() => 150000);
  const gas = Math.min(Math.ceil(gasEst * 1.3), 400000);
  const fee = calculateFee(gas, GasPrice.fromString(config.chain.gasPrice));
  const signed = await client.sign(account.address, [msg], fee, 'gas sponsorship');
  const result = await broadcastSignedTx(signed);
  return { txHash: result.txHash, height: result.height };
}

/**
 * Grant (or reuse) a fee allowance for walletAddress, charging MLPTS to userId.
 */
async function grantFeeAllowance({ userId, walletAddress }) {
  if (!isValidAddress(walletAddress)) {
    throw new GasSponsorError('invalid_address', 'Invalid wallet address', 400);
  }

  const custody = sponsorKeyCustody();
  let sponsorAccount = null;
  try {
    sponsorAccount = await resolveSponsorAccount();
  } catch (err) {
    logger.warn('gasSponsor', 'sponsor account resolution failed', { error: err.message });
  }
  if (!sponsorAccount) {
    throw new GasSponsorError('gas_sponsor_not_configured', sponsorDisabledReason(custody), 503);
  }

  if (inFlightGrants.has(walletAddress)) {
    throw new GasSponsorError('gas_sponsor_in_progress', 'A gas sponsorship for this wallet is already being set up.', 409);
  }
  inFlightGrants.add(walletAddress);

  try {
    let existing = null;
    try {
      existing = await findActiveAllowance(walletAddress, sponsorAccount.address);
    } catch (err) {
      logger.warn('gasSponsor', 'existing allowance check failed; proceeding with a new grant', { error: err.message });
    }
    if (existing) {
      return {
        sponsored: true,
        reused: true,
        granter: sponsorAccount.address,
        allowance: existing,
        costMlpts: 0,
        spendLimit: { denom: baseDenom(), amount: String(spendLimitBaseUnits()) },
        expiration: existing.expiration,
      };
    }

    const cost = sponsorCostMlpts();
    const spendBase = spendLimitBaseUnits();
    const expiration = new Date(Date.now() + allowanceTtlSeconds() * 1000);

    await debitMlpts(userId, walletAddress, cost);

    try {
      const { txHash, height } = await broadcastGrant(sponsorAccount, walletAddress, spendBase, expiration);
      logger.info('gasSponsor', 'fee allowance granted', {
        userId: String(userId),
        walletAddress,
        granter: sponsorAccount.address,
        costMlpts: cost,
        spendLimit: spendBase,
        txHash,
      });
      return {
        sponsored: true,
        reused: false,
        granter: sponsorAccount.address,
        txHash,
        height,
        costMlpts: cost,
        spendLimit: { denom: baseDenom(), amount: String(spendBase) },
        expiration: expiration.toISOString(),
      };
    } catch (err) {
      const refunded = await refundMlpts(userId, walletAddress, cost);
      throw new GasSponsorError(
        'gas_sponsor_grant_failed',
        refunded
          ? `Could not grant sponsored gas on-chain (${err.message}). Nothing was charged.`
          : `Could not grant sponsored gas on-chain (${err.message}). MLPTS refund is pending — contact support if it does not return.`,
        502,
        { refunded }
      );
    }
  } finally {
    inFlightGrants.delete(walletAddress);
  }
}

module.exports = {
  GasSponsorError,
  grantFeeAllowance,
  getSponsorStatus,
  sponsorKeyCustody,
  sponsorCostMlpts,
  spendLimitBaseUnits,
  allowanceTtlSeconds,
  findActiveAllowance,
  parseAllowanceEntry,
  _inFlightGrants: inFlightGrants,
};
