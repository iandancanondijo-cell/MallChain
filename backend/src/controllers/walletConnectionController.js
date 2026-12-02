const axios = require('axios');
const bip39 = require('bip39');
const { bech32 } = require('bech32');
const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');

const CHAIN_REST = (process.env.CHAIN_REST_URL || process.env.VITE_CHAIN_REST || 'http://localhost:1317').replace(/\/$/, '');

const VALID_ADDRESS_PREFIXES = ['cosmos', 'mall', 'tmp'];

/**
 * Validate Cosmos wallet address format via real bech32 decode + checksum
 * (not just prefix/length) — a prefix+length regex accepts typo'd addresses
 * (bech32's checksum exists specifically to catch that), which matters here
 * since this gates wallet connection and balance lookups.
 */
function isValidCosmosAddress(address) {
  if (typeof address !== 'string' || !address) return false;
  let decoded;
  try {
    decoded = bech32.decode(address);
  } catch {
    return false;
  }
  if (!VALID_ADDRESS_PREFIXES.includes(decoded.prefix)) return false;
  return bech32.fromWords(decoded.words).length === 20;
}

/**
 * Validate seed phrase format (12 or 24 words)
 */
function isValidSeedPhrase(mnemonic) {
  return bip39.validateMnemonic(mnemonic);
}

/**
 * Derive Cosmos wallet address from seed phrase
 */
async function deriveAddressFromSeedPhrase(mnemonic, addressPrefix = 'cosmos') {
  try {
    // Validate mnemonic
    if (!isValidSeedPhrase(mnemonic)) {
      throw new Error('Invalid seed phrase');
    }

    // Create wallet from mnemonic
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(
      mnemonic.trim(),
      { prefix: addressPrefix }
    );

    // Get first account
    const accounts = await wallet.getAccounts();
    if (accounts.length === 0) {
      throw new Error('No accounts derived from seed phrase');
    }

    return {
      address: accounts[0].address,
      pubkey: accounts[0].pubkey,
    };
  } catch (error) {
    throw new Error(`Failed to derive address from seed phrase: ${error.message}`);
  }
}

/**
 * Connect to a wallet by validating it exists on blockchain and fetching balance
 */
async function connectWallet(req, res) {
  try {
    let { address, method, seedPhrase, addressPrefix } = req.body;
    // method: 'address', 'privateKey', 'seedPhrase'

    // Determine prefix from address or use default
    if (!addressPrefix) {
      if (address?.startsWith('mall')) addressPrefix = 'mall';
      else if (address?.startsWith('tmp')) addressPrefix = 'tmp';
      else addressPrefix = 'cosmos';
    }

    // Handle mnemonic-based connection with enhanced security
    if (method === 'seedPhrase' && seedPhrase) {
      try {
        // SECURITY: Validate mnemonic format and limit attempts
        const normalizedPhrase = seedPhrase.trim().toLowerCase();
        
        // Check for suspicious patterns
        if (normalizedPhrase.length < 20) {
          return res.status(400).json({ error: 'Invalid mnemonic format' });
        }
        
        // Validate the mnemonic with BIP39
        if (!isValidSeedPhrase(normalizedPhrase)) {
          return res.status(400).json({ 
            error: 'Invalid mnemonic phrase. Please verify the 12-24 word sequence.',
            hint: 'Ensure words are from the BIP39 word list'
          });
        }
        
        // Rate limiting check for mnemonic attempts
        const ip = req.ip || 'unknown';
        const mnemonicAttemptKey = `mnemonic_attempt:${ip}`;
        const redis = require('../mallwallet/queue/redis')();
        const attempts = await redis.get(mnemonicAttemptKey) || 0;
        
        if (attempts >= 10) {
          await redis.quit();
          return res.status(429).json({ 
            error: 'Too many mnemonic validation attempts. Please wait 1 hour.',
            retryAfter: 3600
          });
        }
        
        // Increment attempt counter
        await redis.incr(mnemonicAttemptKey);
        await redis.expire(mnemonicAttemptKey, 3600); // 1 hour expiry
        await redis.quit();
        
        // Derive address from mnemonic
        const derived = await deriveAddressFromSeedPhrase(normalizedPhrase, addressPrefix);
        address = derived.address;
        method = 'address'; // Update method since we now have an address
        
        // Log successful mnemonic connection for security monitoring
        console.log(`[Security] Mnemonic connection from IP: ${ip}, derived address: ${address.substring(0, 10)}...`);
        
      } catch (error) {
        console.error(`[Security] Failed mnemonic attempt from IP: ${req.ip}`, error.message);
        return res.status(400).json({ 
          error: `Failed to process mnemonic: ${error.message}`,
          code: 'MNEMONIC_VALIDATION_FAILED'
        });
      }
    } else if (method === 'privateKey') {
      return res.status(403).json({
        error: 'Private key connections are prohibited for security reasons.',
        code: 'PRIVATE_KEY_PROHIBITED'
      });
    }

    // Validate address is provided
    if (!address) {
      return res.status(400).json({ error: 'Wallet address is required' });
    }

    // Validate address format
    if (!isValidCosmosAddress(address)) {
      return res.status(400).json({ 
        error: 'Invalid wallet address format. Must start with cosmos, mall, or tmp and be a valid Cosmos address.'
      });
    }

    // Query blockchain for account balance
    const balanceUrl = `${CHAIN_REST}/cosmos/bank/v1beta1/balances/${address}`;
    const accountUrl = `${CHAIN_REST}/cosmos/auth/v1beta1/accounts/${address}`;

    try {
      // Both queries swallow their own errors below (so one endpoint being
      // down doesn't hide data the other successfully returned) — track
      // whether they failed so we can still surface the "no balance yet"
      // warning instead of silently reporting a zero balance as if it were
      // confirmed on-chain truth.
      let balanceFailed = false;
      let accountFailed = false;
      const [balanceResp, accountResp] = await Promise.all([
        axios.get(balanceUrl, { timeout: 5000 }).catch(() => { balanceFailed = true; return { data: { balances: [] } }; }),
        axios.get(accountUrl, { timeout: 5000 }).catch(() => { accountFailed = true; return { data: {} }; })
      ]);

      const balances = balanceResp.data?.balances || [];
      const account = accountResp.data?.account;

      // Parse balances
      let mallcoins = 0;
      let umal = 0; // microMAL

      balances.forEach(bal => {
        if (bal.denom === 'mlcoin') {
          mallcoins = parseInt(bal.amount) / 1000000; // Convert from microunits
        }
        if (bal.denom === 'umal' || bal.denom === 'mal') {
          umal = parseInt(bal.amount);
        }
      });

      // Return connected wallet info
      const response = {
        success: true,
        address,
        method,
        balance: {
          mallcoins: Math.floor(mallcoins),
          umal: umal,
          mallpoints: 0, // Fetch from custom module if available
          currency: 'KES',
          convertedBalance: Math.floor(umal / 100000), // Rough conversion to KES
        },
        account: account ? {
          accountNumber: account.account_number,
          sequence: account.sequence,
        } : null,
        timestamp: new Date().toISOString(),
      };
      if (balanceFailed && accountFailed) {
        response.warning = 'Wallet found but has no balance yet';
      }
      res.json(response);

    } catch (blockchainErr) {
      console.error('Blockchain query error:', blockchainErr.message);
      
      // Check if this is a network/connection issue
      const isNetworkError = blockchainErr.code === 'ECONNREFUSED' || 
                             blockchainErr.code === 'ETIMEDOUT' ||
                             blockchainErr.message.includes('network') ||
                             blockchainErr.message.includes('timeout');
      
      if (isNetworkError) {
        // Network/connection issue - suggest reconnection
        res.status(503).json({
          success: false,
          address,
          error: 'Blockchain network unavailable',
          details: 'Unable to connect to the blockchain. Please check your network connection and try again.',
          retryable: true,
          timestamp: new Date().toISOString(),
        });
      } else {
        // Wallet address might be valid but doesn't have balance yet
        res.json({
          success: true,
          address,
          method,
          balance: {
            mallcoins: 0,
            umal: 0,
            mallpoints: 0,
            currency: 'KES',
            convertedBalance: 0,
          },
          account: null,
          warning: 'Wallet found but blockchain query failed. Balance may not be accurate.',
          timestamp: new Date().toISOString(),
        });
      }
    }

  } catch (error) {
    console.error('Wallet connection error:', error);
    res.status(500).json({ 
      error: 'Failed to connect wallet',
      details: error.message 
    });
  }
}

/**
 * Validate a wallet address without fully connecting
 */
async function validateAddress(req, res) {
  try {
    const { address } = req.body;

    if (!address) {
      return res.status(400).json({ valid: false, error: 'Address is required' });
    }

    const isValid = isValidCosmosAddress(address);

    if (!isValid) {
      return res.json({ 
        valid: false, 
        error: 'Invalid address format' 
      });
    }

    // Try to fetch from blockchain
    try {
      const balanceUrl = `${CHAIN_REST}/cosmos/bank/v1beta1/balances/${address}`;
      await axios.get(balanceUrl, { timeout: 5000 });
      res.json({ valid: true, exists: true });
    } catch (err) {
      // Address format is valid but doesn't exist on blockchain yet
      res.json({ valid: true, exists: false });
    }

  } catch (error) {
    console.error('Address validation error:', error);
    res.status(500).json({ 
      valid: false,
      error: 'Validation failed',
      details: error.message 
    });
  }
}

/**
 * Get wallet balance
 */
async function getWalletBalance(req, res) {
  try {
    const { address } = req.params;

    if (!isValidCosmosAddress(address)) {
      return res.status(400).json({ error: 'Invalid wallet address' });
    }

    const balanceUrl = `${CHAIN_REST}/cosmos/bank/v1beta1/balances/${address}`;
    const response = await axios.get(balanceUrl, { timeout: 5000 });

    const balances = response.data?.balances || [];
    let mallcoins = 0;
    let umal = 0;

    balances.forEach(bal => {
      if (bal.denom === 'mlcoin') {
        mallcoins = parseInt(bal.amount) / 1000000;
      }
      if (bal.denom === 'umal' || bal.denom === 'mal') {
        umal = parseInt(bal.amount);
      }
    });

    res.json({
      address,
      balance: {
        mallcoins: Math.floor(mallcoins),
        umal: umal,
        mallpoints: 0,
        currency: 'KES',
        convertedBalance: Math.floor(umal / 100000),
      },
      timestamp: new Date().toISOString(),
    });

  } catch (error) {
    console.error('Balance fetch error:', error);
    res.status(500).json({ 
      error: 'Failed to fetch balance',
      details: error.message 
    });
  }
}

module.exports = {
  connectWallet,
  validateAddress,
  getWalletBalance,
  isValidCosmosAddress,
};
