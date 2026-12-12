const axios = require('axios')
const Transaction = require('../models/transaction')
const logger = require('../utils/logger')
const { createBlockchainBackoff } = require('../utils/circuitBreaker')
const activityEvents = require('./activityEvents')

const CHAIN_REST = process.env.CHAIN_REST_URL || process.env.CHAIN_REST || 'http://localhost:1317'
const BASE_POLL_INTERVAL_MS = Number(process.env.BLOCKCHAIN_LISTENER_INTERVAL_MS || 3000)
const MAX_POLL_INTERVAL_MS = Number(process.env.BLOCKCHAIN_LISTENER_MAX_INTERVAL_MS || 30000)
const backoff = createBlockchainBackoff()

let currentIntervalMs = BASE_POLL_INTERVAL_MS
let consecutiveErrors = 0

function chainUrl(path) {
  return `${CHAIN_REST.replace(/\/$/, '')}${path}`
}

async function fetchTransactionFromChain(txHash) {
  return await backoff.execute(async () => {
    const response = await axios.get(chainUrl(`/cosmos/tx/v1beta1/txs/${txHash}`), {
      timeout: 10000,
    })
    return response.data
  }, `fetchTransaction:${txHash}`)
}

async function reconcilePendingTransactions() {
  try {
    const pendingTxs = await Transaction.find({
      status: { $in: ['pending', 'broadcasting'] },
      txHash: { $ne: null },
    })

    if (!pendingTxs.length) {
      // No pending transactions - reset interval on success
      consecutiveErrors = 0
      currentIntervalMs = BASE_POLL_INTERVAL_MS
      return
    }

    logger.info('blockchainListener', 'Reconciling pending transactions', { count: pendingTxs.length })

    await Promise.all(pendingTxs.map(async (tx) => {
      try {
        const data = await fetchTransactionFromChain(tx.txHash)
        const txResponse = data.tx_response || data

        if (!txResponse || txResponse.code === undefined) {
          logger.debug('blockchainListener', 'Transaction still unavailable on chain', { txHash: tx.txHash })
          return
        }

        tx.blockHeight = Number(txResponse.height || tx.blockHeight || 0)
        tx.status = txResponse.code === 0 ? 'confirmed' : 'failed'
        if (txResponse.raw_log) tx.error = txResponse.raw_log
        await tx.save()

        logger.info('blockchainListener', 'Pending transaction updated', {
          txHash: tx.txHash,
          status: tx.status,
          blockHeight: tx.blockHeight,
        })

        // Send notification when transaction is confirmed or failed
        if (tx.userId && (tx.status === 'confirmed' || tx.status === 'failed')) {
          // This used to call notify() and then notifyUser() — and notifyUser()
          // calls notify() itself, so every settled transaction was persisted
          // twice in the inbox with a raw, template-less body. One template
          // dispatch instead: it persists once, renders the catalogue wording,
          // and reaches email. eventId is the tx hash plus the verdict, so a
          // listener restart cannot email the same settlement twice.
          const asset = tx.denom && tx.denom !== 'mln' ? tx.denom : 'MLCNS';
          const payload = {
            amount: tx.amount,
            asset,
            eventId: `chain.settled:${tx.txHash}:${tx.status}`,
            referenceId: tx.txHash,
          };
          const dispatch = tx.status === 'confirmed'
            ? activityEvents.emitTransferSent(tx.userId.toString(), {
              ...payload,
              recipient_display: activityEvents.displayAddress(tx.to),
              transaction_status: 'confirmed on-chain',
              tx_hash_short: String(tx.txHash).slice(0, 12),
            })
            : activityEvents.emitTransferFailed(tx.userId.toString(), {
              ...payload,
              user_safe_reason: activityEvents.userSafeReason(tx.error),
            });
          dispatch.catch(() => {});
        }

        if (global.io) {
          global.io.emit('tx:update', {
            transactionId: tx._id,
            status: tx.status,
            txHash: tx.txHash,
            height: tx.blockHeight,
          })
        }
      } catch (err) {
        logger.warn('blockchainListener', 'Failed to reconcile pending transaction', err, {
          txHash: tx.txHash,
        })
      }
    }))

    // Reset error counter on successful reconciliation
    consecutiveErrors = 0
    currentIntervalMs = BASE_POLL_INTERVAL_MS
  } catch (err) {
    consecutiveErrors++
    // Exponential backoff: double interval on each error, capped at MAX_POLL_INTERVAL_MS
    currentIntervalMs = Math.min(
      BASE_POLL_INTERVAL_MS * Math.pow(2, consecutiveErrors),
      MAX_POLL_INTERVAL_MS
    )
    logger.error('blockchainListener', 'Blockchain listener failed', err, {
      consecutiveErrors,
      nextIntervalMs: currentIntervalMs,
    })
  }
}

function startBlockchainListener() {
  logger.info('blockchainListener', 'Started transaction listener', {
    baseIntervalMs: BASE_POLL_INTERVAL_MS,
    maxIntervalMs: MAX_POLL_INTERVAL_MS,
  })

  let stopped = false
  let timer = null

  // Use recursive setTimeout to support dynamic interval changes
  function scheduleNext() {
    if (stopped) return
    timer = setTimeout(() => {
      reconcilePendingTransactions().finally(() => {
        scheduleNext()
      })
    }, currentIntervalMs)
    // Don't hold the event loop open in tests / during shutdown.
    if (typeof timer.unref === 'function') timer.unref()
  }

  scheduleNext()

  // The caller wires this to SIGINT; returning nothing used to make
  // `stopBlockListener()` in index.js a no-op guard that never fired, so the
  // loop kept reconciling transactions against the chain after shutdown began.
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    timer = null
  }
}

module.exports = {
  startBlockchainListener,
}
