const express = require('express')
const router = express.Router()
const chainClient = require('../utils/chainClient')
const { isValidAddress } = require('../services/mallcoinService')
const { limiters } = require('../middleware/rateLimiter')
const logger = require('../utils/logger')
const { getCacheService } = require('../services/cacheService')

const CHAIN_REST = process.env.MALL_CHAIN_REST || process.env.CHAIN_REST || 'http://127.0.0.1:1317'

/**
 * Cosmos tx-search REST only supports AND across multiple `events` params —
 * `events=message.sender='X'&events=transfer.recipient='X'` requires BOTH
 * to match the same tx, which returns nothing for a wallet that isn't its
 * own counterparty. Sent and received are fetched as two separate queries
 * and unioned (deduped by txhash) instead.
 */
async function fetchAddressTxs(address, { limit = 50 } = {}) {
  const sentUrl = `${CHAIN_REST}/cosmos/tx/v1beta1/txs?events=${encodeURIComponent(`message.sender='${address}'`)}&order_by=ORDER_BY_DESC&limit=${limit}`
  const recvUrl = `${CHAIN_REST}/cosmos/tx/v1beta1/txs?events=${encodeURIComponent(`transfer.recipient='${address}'`)}&order_by=ORDER_BY_DESC&limit=${limit}`

  const [sentRes, recvRes] = await Promise.all([
    chainClient.get(sentUrl, { timeout: 10000 }).catch(() => ({ data: { txs: [] } })),
    chainClient.get(recvUrl, { timeout: 10000 }).catch(() => ({ data: { txs: [] } })),
  ])

  const byHash = new Map()
  for (const tx of [...(sentRes.data.txs || []), ...(recvRes.data.txs || [])]) {
    if (tx && tx.txhash) byHash.set(tx.txhash, tx)
  }

  return Array.from(byHash.values())
    .sort((a, b) => Number(b.height) - Number(a.height))
    .slice(0, limit)
}

function mapTx(tx, address) {
  const msg = (tx.body && tx.body.messages && tx.body.messages[0]) || {}
  const from = msg.from_address || msg.creator || ''
  const to = msg.to_address || msg.to || ''
  const amount = (msg.amount && msg.amount[0] && msg.amount[0].amount) || msg.amount || ''
  const type = from === address ? 'outgoing' : 'incoming'
  return { type, from, to, amount, block: tx.height, txHash: tx.txhash, timestamp: tx.timestamp || '' }
}

// Every paginated history fetch used to cost its own /blocks/latest RPC
// call just to compute a confirmation count — the chain only produces a new
// block every few seconds, so a 2s cache turns a request storm into at most
// one real chain call per block.
async function getLatestHeight() {
  const fetchHeight = async () => {
    const blockRes = await chainClient.get(`${CHAIN_REST}/cosmos/base/tendermint/v1beta1/blocks/latest`, { timeout: 10000 })
    return Number(blockRes.data.block.header.height)
  }
  const cache = getCacheService()
  if (!cache) return fetchHeight()
  return cache.getOrSet('chain:latest_height', fetchHeight, 2)
}

// GET /api/history/performance?address=mall1...&days=30
// Must stay defined before GET /:address — an address-shaped param route
// would otherwise swallow this path (Express matches routes in registration
// order, and "performance" is itself a valid-looking path segment).
//
// Discovery runs on the raw CometBFT RPC (tx_search on :26657): the SDK REST
// list endpoint rejects EVERY events query on this node with "query cannot
// be empty", which made this aggregation permanently empty while its errors
// were swallowed into a clean success. The three queries mirror
// /api/tx/history — a wallet's signed txs (message.sender), MLCNS credits it
// never signed (mlcoin_transfer.to — M-Pesa purchases and faucet payments are
// operator-signed), and plain bank transfers it received.
const PERF_MAX_HITS = 500

router.get('/performance', limiters.lenient, async (req, res) => {
  try {
    const address = req.query.address
    if (!isValidAddress(address)) {
      return res.status(400).json({ error: 'invalid or missing address' })
    }
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 90)
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000

    const chainRpc = (process.env.CHAIN_RPC || 'http://127.0.0.1:26657').replace(/\/$/, '')
    // [] means the node answered "no matches"; null means it could not answer
    // at all. Only an all-null discovery is an error worth surfacing — an
    // empty index is a real state, not a failure.
    const searchTxs = async (query) => {
      try {
        const r = await chainClient.get(`${chainRpc}/tx_search`, {
          params: { query: `"${query}"`, per_page: 100, order_by: '"desc"' },
          timeout: 10000,
        })
        return r.data?.result?.txs || []
      } catch (e) {
        logger.error('history', 'performance tx_search failed', { query, error: e.message || String(e) })
        return null
      }
    }

    const [sent, mlcoinIn, bankIn] = await Promise.all([
      searchTxs(`message.sender='${address}'`),
      searchTxs(`mlcoin_transfer.to='${address}'`),
      searchTxs(`transfer.recipient='${address}'`),
    ])
    if (sent === null && mlcoinIn === null && bankIn === null) {
      return res.status(502).json({ error: 'Chain unreachable — performance could not be computed' })
    }

    const byHash = new Map()
    for (const hits of [sent, mlcoinIn, bankIn]) {
      if (!Array.isArray(hits)) continue
      for (const hit of hits) {
        if (byHash.size >= PERF_MAX_HITS) break
        if (hit && hit.hash && !byHash.has(hit.hash)) byHash.set(hit.hash, hit)
      }
    }
    const truncated = byHash.size >= PERF_MAX_HITS

    // tx_search only yields hashes and heights; amounts and timestamps come
    // from the REST single-tx endpoint, which works even though its list
    // sibling does not (see the discovery note in routes/tx.js). Bank-module
    // messages are skipped for the same reason /api/tx/history skips them:
    // the stake-denom gas top-up that accompanies every MLCNS credit is not
    // the user's money moving. Failed txs moved nothing; a self-transfer
    // moved nothing anywhere — neither belongs in an inflow/outflow chart.
    const decode = async (hash) => {
      try {
        const r = await chainClient.get(`${CHAIN_REST}/cosmos/tx/v1beta1/txs/${hash}`, { timeout: 10000 })
        const resp = r.data?.tx_response || {}
        const msg = r.data?.tx?.body?.messages?.[0] || {}
        if ((resp.code ?? 0) !== 0) return null
        if (typeof msg['@type'] === 'string' && msg['@type'].includes('cosmos.bank.')) return null
        const from = msg.from_address || msg.creator || ''
        const to = msg.to_address || msg.to || ''
        if (from === address && to === address) return null
        const raw = (Array.isArray(msg.amount) && msg.amount[0]?.amount) || (typeof msg.amount === 'string' || typeof msg.amount === 'number' ? msg.amount : 0)
        const amount = Number(raw) || 0
        if (!amount || !resp.timestamp) return null
        return { ts: Date.parse(resp.timestamp), outflow: from === address, amount }
      } catch (e) {
        logger.error('history', 'performance tx decode failed', { hash, error: e.message || String(e) })
        return null
      }
    }

    const decoded = (await Promise.all([...byHash.values()].map((h) => decode(h.hash)))).filter(Boolean)

    const buckets = new Map() // UTC 'YYYY-MM-DD' -> { date, inflow, outflow }
    for (const tx of decoded) {
      if (Number.isNaN(tx.ts) || tx.ts < cutoff) continue
      const day = new Date(tx.ts).toISOString().slice(0, 10)
      const bucket = buckets.get(day) || { date: day, inflow: 0, outflow: 0 }
      if (tx.outflow) bucket.outflow += tx.amount
      else bucket.inflow += tx.amount
      buckets.set(day, bucket)
    }

    let cumulativeNet = 0
    const series = Array.from(buckets.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(b => {
        const net = b.inflow - b.outflow
        cumulativeNet += net
        return { ...b, net, cumulativeNet }
      })

    res.json({ address, days, series, txCount: decoded.length, truncated })
  } catch (e) {
    logger.error('history', 'performance aggregation failed', e)
    res.status(500).json({ error: 'Failed to compute wallet performance', details: e && e.message ? e.message : String(e) })
  }
})

// GET /api/history/:address
router.get('/:address', limiters.lenient, async (req, res) => {
  try {
    const address = req.params.address
    if (!isValidAddress(address)) {
      return res.status(400).json({ error: 'invalid address' })
    }

    const rawTxs = await fetchAddressTxs(address, { limit: 50 })
    const txs = rawTxs.map(tx => mapTx(tx, address))

    const latestHeight = await getLatestHeight()
    txs.forEach(tx => {
      tx.confirmations = tx.block ? (latestHeight - Number(tx.block) + 1) : 0
    })
    res.json({ txs })
  } catch (e) {
    logger.error('history', 'history fetch error', e)
    res.status(500).json({ error: 'Failed to fetch on-chain history', details: e && e.message ? e.message : String(e) })
  }
})

module.exports = router
