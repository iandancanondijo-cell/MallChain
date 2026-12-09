const axios = require('axios');
const { bech32 } = require('bech32');
const { config } = require('../config');
const { createBlockchainBreaker } = require('../utils/circuitBreaker');
const { getCacheService, CacheService } = require('./cacheService');
const { initialMarketPrice, marketPriceFromCents, hasMarketPriceCents, marketPriceRawPayload, normalizeMarketPrice, isVerifiedMarketPrice } = require('./marketPriceContract');

const CHAIN_REST = config.chain.rest.replace(/\/$/, '');
const MLCNS_DECIMALS = Number(process.env.MLCNS_DECIMALS || 6);
// Single source of truth for the Mallpoints -> Mallcoin conversion ratio.
// Mirrors x/mlcoin/types/params.go DefaultMlptsPerMlcns (3_200_000 = 3.2
// fixed-point with 6 decimals). Used only as a safe fallback when the live
// on-chain governance param can't be fetched via REST.
const DEFAULT_MLPTS_PER_MLCNS_FIXED = 3_200_000;
const MLPTS_PER_MLCNS_SCALE = 1_000_000;
// Matches x/mlcoin/types DefaultMinStakeAmount (18250 = equal to default
// RewardDivisor so the smallest accepted stake always earns >= 1 unit of
// block reward per block). Used as the fallback when chain params are down.
const DEFAULT_MIN_STAKE_AMOUNT = 18_250;
const blockchainBreaker = createBlockchainBreaker();

function fromBaseUnits(units) {
  return Number(units || 0) / 10 ** MLCNS_DECIMALS;
}

function toBaseUnits(amount) {
  return Math.floor(Number(amount) * 10 ** MLCNS_DECIMALS);
}

// mlptsPerMlcnsToNumber converts the on-chain 6-decimal fixed-point
// `mlpts_per_mlcns` governance param into a floating-point ratio suitable
// for preview math in the frontend and backend /convert settle.
// Example: 3_200_000 (fixed) -> 3.2 (float)
function mlptsPerMlcnsToNumber(fixed) {
  const f = Number(fixed || 0);
  if (!Number.isFinite(f) || f <= 0) {
    return DEFAULT_MLPTS_PER_MLCNS_FIXED / MLPTS_PER_MLCNS_SCALE;
  }
  return f / MLPTS_PER_MLCNS_SCALE;
}

function getMlptsPerMlcnsScale() {
  return MLPTS_PER_MLCNS_SCALE;
}

// getChainParams returns the current on-chain x/mlcoin governance params.
// Source of truth for: MinStakeAmount, MlptsPerMlcns, BurnWallet.
// Falls back to safe compiled defaults if REST is unreachable, callers
// can detect the fallback via result.source === 'fallback'.
async function getChainParams() {
  const cache = getCacheService();
  const cacheKey = CacheService.Keys.mlcoinParams();
  if (cache) {
    const cached = await cache.get(cacheKey);
    if (cached) return cached;
  }

  const url = `${CHAIN_REST}/tmp/marketplace/mlcoin/v1/params`;
  try {
    const { data } = await blockchainBreaker.execute(async () => {
      return await axios.get(url, { timeout: 8000 });
    });
    const p = data.params || data.Params || {};
    const minStake = Number(p.min_stake_amount ?? p.minStakeAmount ?? 0);
    const mlptsFixed = Number(p.mlpts_per_mlcns ?? p.mlptsPerMlcns ?? 0);
    const minConvRate = Number(p.min_conversion_rate ?? p.minConversionRate ?? 0);
    const maxConvRate = Number(p.max_conversion_rate ?? p.maxConversionRate ?? 0);
    const result = {
      source: 'chain',
      burn_wallet: p.burn_wallet || p.burnWallet || '',
      min_stake_amount: minStake > 0 ? minStake : DEFAULT_MIN_STAKE_AMOUNT,
      mlpts_per_mlcns: mlptsFixed > 0 ? mlptsFixed : DEFAULT_MLPTS_PER_MLCNS_FIXED,
      min_conversion_rate: minConvRate,
      max_conversion_rate: maxConvRate,
    };
    if (cache) {
      await cache.set(cacheKey, result, CacheService.TTL.MEDIUM);
    }
    return result;
  } catch {
    const fallback = {
      source: 'fallback',
      burn_wallet: '',
      min_stake_amount: DEFAULT_MIN_STAKE_AMOUNT,
      mlpts_per_mlcns: DEFAULT_MLPTS_PER_MLCNS_FIXED,
      min_conversion_rate: 1_000,
      max_conversion_rate: 100_000_000,
    };
    if (cache) {
      await cache.set(cacheKey, fallback, CacheService.TTL.SHORT);
    }
    return fallback;
  }
}

async function getWalletBalance(address) {
  const cache = getCacheService();
  const cacheKey = CacheService.Keys.walletBalance(address);
  
  // Try cache first
  if (cache) {
    const cached = await cache.get(cacheKey);
    if (cached) {
      return cached;
    }
  }

  const url = `${CHAIN_REST}/tmp/marketplace/mlcoin/v1/wallet_balance/${encodeURIComponent(address)}`;
  try {
    const { data } = await blockchainBreaker.execute(async () => {
      return await axios.get(url, { timeout: 8000 });
    });
    const wb = data.wallet_balance || data.walletBalance || {};
    const balance = BigInt(wb.balance || 0);
    const locked = BigInt(wb.locked || 0);
    const available = balance > locked ? balance - locked : 0n;
    const unlockTimeSec = Number(wb.unlock_time || wb.unlockTime || 0);
    const result = {
      address,
      balance: balance.toString(),
      locked: locked.toString(),
      available: available.toString(),
      balanceDisplay: fromBaseUnits(balance),
      availableDisplay: fromBaseUnits(available),
      lockedDisplay: fromBaseUnits(locked),
      unlockTime: unlockTimeSec > 0 ? unlockTimeSec * 1000 : null,
      denom: 'MLCNS',
      exists: true,
    };
    
    // Cache for 30 seconds
    if (cache) {
      await cache.set(cacheKey, result, CacheService.TTL.SHORT);
    }
    
    return result;
  } catch (err) {
    if (err.response?.status === 404) {
      const notFoundResult = {
        address,
        balance: '0',
        locked: '0',
        available: '0',
        balanceDisplay: 0,
        availableDisplay: 0,
        denom: 'MLCNS',
        exists: false,
      };
      // Cache not-found results for shorter time
      if (cache) {
        await cache.set(cacheKey, notFoundResult, CacheService.TTL.SHORT);
      }
      return notFoundResult;
    }
    throw err;
  }
}

/**
 * The x/mlcoin `walletBalance` map key, exactly as collections encodes it:
 * the NewPrefix string followed by the raw bech32 address (StringKey adds no
 * length prefix or terminator for a single-key map).
 */
const WALLET_BALANCE_PREFIX = 'walletBalance/value/';

// Resolved per call rather than at module scope: suites that mock `../config`
// with only the fields they use would otherwise make this file unloadable — the
// whole suite fails to start on `undefined.replace` before a single test runs.
const chainRpc = () => String(config.chain.rpc || '').replace(/\/$/, '');

/** Read one protobuf varint; returns [value, nextIndex]. */
function readVarint(buf, i) {
  let value = 0n;
  let shift = 0n;
  for (;;) {
    const byte = buf[i++];
    if (byte === undefined) throw new Error('truncated varint');
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return [value, i];
    shift += 7n;
  }
}

/**
 * Decode a `WalletBalance` record (proto/marketplace/mlcoin/v1/
 * wallet_balance.proto): index=1, address=2, balance=3, locked=4,
 * unlock_time=5. Only the varint fields are kept; the two strings are skipped.
 */
function decodeWalletBalance(buf) {
  const out = {};
  let i = 0;
  while (i < buf.length) {
    const [tag, afterTag] = readVarint(buf, i);
    i = afterTag;
    const field = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (wireType === 0) {
      const [value, afterValue] = readVarint(buf, i);
      i = afterValue;
      if (field === 3) out.balance = value;
      if (field === 4) out.locked = value;
    } else if (wireType === 2) {
      const [len, afterLen] = readVarint(buf, i);
      i = Number(afterLen) + Number(len);
    } else {
      throw new Error(`unexpected wire type ${wireType}`);
    }
  }
  return out;
}

/**
 * The wallet's MLCNS balance as the chain's own state recorded it at a specific
 * block height.
 *
 * This is a raw KV read of the application store through the CometBFT RPC, not
 * a reconstruction: the LCD's gRPC-gateway on this node ignores its `?height=`
 * parameter (a query for a height that has not happened yet answers with the
 * current value), so a per-transaction "balance before / after" cannot come
 * from the REST module query. `/abci_query` does honour the height, and with
 * `pruning = "default"` the node keeps the last 362,880 states, so every height
 * a history page can show is still readable.
 *
 * Returns null — never a guess — when the height is unusable, the node no
 * longer holds that state, or the record is absent (a wallet that did not exist
 * yet genuinely has no record at that height).
 */
async function getWalletBalanceAtHeight(address, height) {
  const h = Number(height);
  if (!Number.isSafeInteger(h) || h < 1) return null;
  if (typeof address !== 'string' || !/^mall1[a-z0-9]+$/.test(address)) return null;

  const key = WALLET_BALANCE_PREFIX + address;
  const rpc = chainRpc();
  if (!rpc) return null;
  try {
    const r = await axios.post(
      rpc,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'abci_query',
        // CometBFT's URL/JSON param decoder is strict: `path` is a JSON string,
        // `data` bare hex, and `height` must be a *string* integer.
        params: { path: '/store/mlcoin/key', data: Buffer.from(key, 'utf8').toString('hex'), height: String(h), prove: false },
      },
      { timeout: 6000, headers: { 'Content-Type': 'application/json' } },
    );
    const resp = r.data?.result?.response;
    if (!resp || resp.code !== 0 || !resp.value) return null;
    // The node echoes the key it looked up. If it is not the one asked for, the
    // encoding is wrong and the bytes belong to some other record — reading them
    // would show one wallet's money on another's transaction.
    if (Buffer.from(resp.key || '', 'base64').toString('utf8') !== key) return null;
    const decoded = decodeWalletBalance(Buffer.from(resp.value, 'base64'));
    if (decoded.balance === undefined) return null;
    return {
      height: h,
      balance: decoded.balance.toString(),
      locked: (decoded.locked ?? 0n).toString(),
      denom: 'MLCNS',
      balanceDisplay: fromBaseUnits(decoded.balance),
    };
  } catch {
    return null;
  }
}

async function getMarketPrice() {
  const cache = getCacheService();
  const cacheKey = CacheService.Keys.marketPrice();
  
  // Try cache first. Values written before provenance was introduced are not
  // safe to reuse for a financial decision, so evict them and read the chain.
  if (cache) {
    const cached = await cache.get(cacheKey);
    if (cached) {
      if (cached.fallback === true) return cached;
      if (isVerifiedMarketPrice(cached)) {
        return { ...cached, ...normalizeMarketPrice(cached) };
      }
      await cache.del(cacheKey);
    }
  }

  try {
    const { data } = await blockchainBreaker.execute(async () => {
      return await axios.get(`${CHAIN_REST}/tmp/marketplace/mlcoin/v1/market/price`, {
        timeout: 8000,
      });
    });
    const mp = data.market_price || data.marketPrice || {};
    if (!hasMarketPriceCents(mp)) {
      throw new Error('Chain market-price response did not contain a complete quote');
    }
    const result = {
      ...marketPriceFromCents(mp),
      engagementScore: data.activity_metrics?.engagement_score,
      priceImpactMultiplier: data.activity_metrics?.price_impact_multiplier,
      raw: marketPriceRawPayload(mp),
      fallback: false,
      source: 'onchain',
    };
    
    // Cache for 30 seconds
    if (cache) {
      await cache.set(cacheKey, result, CacheService.TTL.SHORT);
    }
    
    return result;
  } catch {
    const fallbackResult = {
      ...initialMarketPrice(),
      fallback: true,
      source: 'fallback',
    };
    // Cache fallback for shorter time
    if (cache) {
      await cache.set(cacheKey, fallbackResult, CacheService.TTL.SHORT);
    }
    return fallbackResult;
  }
}

async function getActivityMetrics() {
  const cache = getCacheService();
  const cacheKey = CacheService.Keys.emissionState();
  
  // Try cache first
  if (cache) {
    const cached = await cache.get(cacheKey);
    if (cached) {
      return cached;
    }
  }

  try {
    const { data } = await blockchainBreaker.execute(async () => {
      return await axios.get(`${CHAIN_REST}/tmp/marketplace/mlcoin/v1/emission_state`, {
        timeout: 8000,
      });
    });
    const result = data.emission_state || data.emissionState || null;
    
    // Cache for 1 minute
    if (cache) {
      await cache.set(cacheKey, result, CacheService.TTL.MEDIUM);
    }
    
    return result;
  } catch {
    return null;
  }
}

// Real bech32 decode + checksum validation — not just a prefix/length check.
// A prefix/length heuristic accepts typo'd addresses (e.g. one flipped
// character) as "valid", since bech32's whole purpose is a checksum that
// catches exactly that class of error. This gates real fund-moving paths
// (sendController.js send/broadcast, faucetService.js minting), so letting
// a mistyped address through here means the failure only surfaces after
// broadcast (or, worse, some other consequence) instead of a clear
// client-visible rejection up front.
function isValidAddress(address) {
  if (typeof address !== 'string' || !address) return false;
  let decoded;
  try {
    decoded = bech32.decode(address);
  } catch {
    return false;
  }
  if (decoded.prefix !== config.chain.prefix) return false;
  // Standard Cosmos SDK addresses are 20 bytes (RIPEMD-160 of the pubkey).
  return bech32.fromWords(decoded.words).length === 20;
}

module.exports = {
  MLCNS_DECIMALS,
  DEFAULT_MLPTS_PER_MLCNS_FIXED,
  MLPTS_PER_MLCNS_SCALE,
  DEFAULT_MIN_STAKE_AMOUNT,
  fromBaseUnits,
  toBaseUnits,
  mlptsPerMlcnsToNumber,
  getMlptsPerMlcnsScale,
  getChainParams,
  getWalletBalance,
  getWalletBalanceAtHeight,
  getMarketPrice,
  getActivityMetrics,
  isValidAddress,
};
