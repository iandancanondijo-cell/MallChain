/**
 * Network Status and Blockchain Connection Routes
 * Provides health checks and network information endpoints
 */

const router = require('express').Router()
const axios = require('axios')

const CHAIN_RPC = process.env.CHAIN_RPC || 'http://127.0.0.1:26657'
const CHAIN_REST = process.env.CHAIN_REST || 'http://127.0.0.1:1317'
const CHAIN_ID = process.env.CHAIN_ID || 'mallchain-1'
const CHAIN_PREFIX = process.env.CHAIN_PREFIX || 'mall'

/**
 * GET /network/status
 * Get blockchain network status and connectivity
 */
router.get('/status', async (_req, res) => {
  try {
    const startTime = Date.now()
    
    // Query CometBFT status
    const rpcRes = await axios.get(`${CHAIN_RPC}/status`, { timeout: 3500 })
    const pingMs = Date.now() - startTime
    
    if (rpcRes.data?.result) {
      const result = rpcRes.data.result
      const syncInfo = result.sync_info || {}
      const nodeInfo = result.node_info || {}
      
      return res.json({
        connected: true,
        chainId: nodeInfo.network || CHAIN_ID,
        latestBlock: parseInt(syncInfo.latest_block_height || '0', 10),
        catchingUp: syncInfo.catching_up || false,
        nodeVersion: nodeInfo.version || 'unknown',
        rpcUrl: CHAIN_RPC,
        restUrl: CHAIN_REST,
        pingMs,
        timestamp: new Date().toISOString()
      })
    }
    
    return res.status(503).json({
      connected: false,
      error: 'Invalid response from blockchain node',
      rpcUrl: CHAIN_RPC
    })
  } catch (error) {
    return res.status(503).json({
      connected: false,
      error: error.message || 'Cannot reach blockchain node',
      rpcUrl: CHAIN_RPC,
      timestamp: new Date().toISOString()
    })
  }
})

/**
 * GET /network/info
 * Get network configuration information
 */
router.get('/info', (_req, res) => {
  res.json({
    chainId: CHAIN_ID,
    bech32Prefix: CHAIN_PREFIX,
    rpcEndpoint: CHAIN_RPC,
    restEndpoint: CHAIN_REST,
    coinType: 118,
    nativeDenom: 'umal',
    gasPrice: process.env.GAS_PRICE || '0.01stake'
  })
})

/**
 * GET /network/account/:address
 * Get account information (account number and sequence)
 * 
 * Uses the validated account-list endpoint with client-side filtering
 * to work around the broken individual account query endpoint.
 * See PHASE_1C_STEP10_ACCOUNT_LIST_WORKAROUND_REVIEW.md
 */
router.get('/account/:address', async (req, res) => {
  try {
    const { address } = req.params
    
    // Validate address parameter
    if (!address || typeof address !== 'string') {
      return res.status(400).json({
        error: 'Invalid address parameter',
        message: 'Address must be a non-empty string'
      })
    }
    
    // Query the list accounts endpoint with pagination
    // Using limit=1000 to fetch all accounts (current chain has 17)
    const listRes = await axios.get(
      `${CHAIN_REST}/cosmos/auth/v1beta1/accounts?pagination.limit=1000`,
      { timeout: 4000 }
    )
    
    if (!listRes.data?.accounts || !Array.isArray(listRes.data.accounts)) {
      return res.status(502).json({
        error: 'Invalid response from blockchain node',
        message: 'Accounts list endpoint returned malformed response'
      })
    }
    
    // Find account by exact address match
    // Handle both BaseAccount (address at top level) and ModuleAccount (in base_account)
    const account = listRes.data.accounts.find(acc => {
      const accAddress = acc.address || acc.base_account?.address
      return accAddress === address
    })
    
    // Account not found in the list
    if (!account) {
      return res.status(404).json({
        error: 'Account not found',
        address,
        message: 'Account does not exist on chain. It must receive an initial funding transaction first.'
      })
    }
    
    // Extract account metadata based on account type
    // BaseAccount: top-level fields
    // ModuleAccount: fields in base_account
    const accountNumber = account.account_number !== undefined 
      ? account.account_number 
      : account.base_account?.account_number
    
    const sequence = account.sequence !== undefined
      ? account.sequence
      : account.base_account?.sequence
    
    // Validate that required fields are present (no silent defaults)
    if (accountNumber === undefined || accountNumber === null) {
      return res.status(502).json({
        error: 'Missing account metadata',
        message: 'account_number not found in blockchain response',
        address
      })
    }
    
    if (sequence === undefined || sequence === null) {
      return res.status(502).json({
        error: 'Missing account metadata',
        message: 'sequence not found in blockchain response',
        address
      })
    }
    
    // Validate numeric fields are valid decimal strings (no precision loss)
    // Account numbers and sequences can be very large; preserve as strings to avoid
    // JavaScript Number precision loss (MAX_SAFE_INTEGER = 2^53 - 1 = 9007199254740991)
    
    const accountNumberStr = String(accountNumber)
    const sequenceStr = String(sequence)
    
    // Validate that both are valid non-negative decimal strings
    const VALID_DECIMAL_REGEX = /^\d+$/
    
    if (!VALID_DECIMAL_REGEX.test(accountNumberStr)) {
      return res.status(502).json({
        error: 'Invalid account metadata format',
        message: 'account_number is not a valid non-negative decimal',
        address
      })
    }
    
    if (!VALID_DECIMAL_REGEX.test(sequenceStr)) {
      return res.status(502).json({
        error: 'Invalid account metadata format',
        message: 'sequence is not a valid non-negative decimal',
        address
      })
    }
    
    // Return account metadata as validated strings to preserve precision
    // (fresh from blockchain, never cached)
    return res.json({
      address,
      accountNumber: accountNumberStr,
      sequence: sequenceStr,
      type: account['@type'] || 'unknown'
    })
    
  } catch (error) {
    // Network or timeout error
    if (error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT') {
      return res.status(503).json({
        error: 'Blockchain node unavailable',
        message: 'Cannot reach blockchain node',
        address: req.params.address
      })
    }
    
    // Axios response error
    if (error.response?.status === 404) {
      return res.status(502).json({
        error: 'Blockchain endpoint error',
        message: 'Accounts endpoint returned 404',
        address: req.params.address
      })
    }
    
    if (error.response?.status === 500) {
      return res.status(502).json({
        error: 'Blockchain endpoint error',
        message: 'Accounts endpoint returned 500',
        address: req.params.address
      })
    }
    
    // Generic error
    return res.status(500).json({
      error: 'Failed to fetch account information',
      message: error.message,
      address: req.params.address
    })
  }
})

/**
 * GET /network/balances/:address
 * Get all token balances for an address
 */
router.get('/balances/:address', async (req, res) => {
  try {
    const { address } = req.params
    
    const balanceRes = await axios.get(
      `${CHAIN_REST}/cosmos/bank/v1beta1/balances/${address}`,
      { timeout: 3000 }
    )
    
    const balances = balanceRes.data?.balances || []
    
    return res.json({
      address,
      balances: balances.map(b => ({
        denom: b.denom,
        amount: b.amount,
        formatted: formatAmount(b.amount, 6)
      }))
    })
  } catch (error) {
    return res.json({
      address: req.params.address,
      balances: []
    })
  }
})

/**
 * GET /network/tx/:hash
 * Query transaction by hash
 */
router.get('/tx/:hash', async (req, res) => {
  try {
    const { hash } = req.params
    const cleanHash = hash.replace(/^0x/, '')
    
    const txRes = await axios.get(
      `${CHAIN_RPC}/tx?hash=0x${cleanHash}`,
      { timeout: 3000 }
    )
    
    const result = txRes.data?.result
    if (!result) {
      return res.status(404).json({
        error: 'Transaction not found',
        hash
      })
    }
    
    const txResult = result.tx_result || {}
    
    return res.json({
      hash: hash.startsWith('0x') ? hash : '0x' + hash,
      height: parseInt(result.height || '0', 10),
      code: txResult.code || 0,
      status: txResult.code === 0 ? 'confirmed' : 'failed',
      gasUsed: parseInt(txResult.gas_used || '0', 10),
      gasWanted: parseInt(txResult.gas_wanted || '0', 10),
      rawLog: txResult.log || txResult.data,
      timestamp: result.timestamp || new Date().toISOString()
    })
  } catch (error) {
    if (error.response?.status === 404) {
      return res.status(404).json({
        error: 'Transaction not found',
        hash: req.params.hash,
        message: 'Transaction has not been included in a block yet.'
      })
    }
    
    return res.status(500).json({
      error: error.message || 'Failed to fetch transaction'
    })
  }
})

/**
 * POST /network/broadcast
 * Broadcast a signed transaction
 */
router.post('/broadcast', async (req, res) => {
  try {
    const { txRawBase64 } = req.body
    
    if (!txRawBase64) {
      return res.status(400).json({
        error: 'txRawBase64 is required'
      })
    }
    
    const broadcastRes = await axios.post(
      `${CHAIN_REST}/cosmos/tx/v1beta1/txs`,
      {
        tx_bytes: txRawBase64,
        mode: 'BROADCAST_MODE_SYNC'
      },
      { timeout: 6000 }
    )
    
    const txResponse = broadcastRes.data?.tx_response
    if (!txResponse) {
      return res.status(500).json({
        error: 'No tx_response from blockchain node'
      })
    }
    
    if (txResponse.code !== 0) {
      return res.status(400).json({
        error: 'Transaction rejected',
        code: txResponse.code,
        rawLog: txResponse.raw_log
      })
    }
    
    return res.json({
      success: true,
      txHash: txResponse.txhash,
      code: txResponse.code,
      height: parseInt(txResponse.height || '0', 10),
      rawLog: txResponse.raw_log
    })
  } catch (error) {
    return res.status(500).json({
      error: error.message || 'Broadcast failed',
      details: error.response?.data
    })
  }
})

/**
 * Helper: Format amount with decimals
 */
function formatAmount(amount, decimals = 6) {
  const num = parseFloat(amount) / Math.pow(10, decimals)
  return num.toLocaleString('en-US', { 
    minimumFractionDigits: 2,
    maximumFractionDigits: 6
  })
}

module.exports = router
