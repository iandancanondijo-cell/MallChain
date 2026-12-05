const { Worker } = require('bullmq')
const { getBullMQConnection } = require('../queue/redis')
const { processQueuedWithdrawals } = require('../../services/withdrawalLiquidityQueueService')
const { enforceWithdrawalSla } = require('../../services/withdrawalSlaService')
const { scheduleWithdrawalLiquidityScan } = require('../queue/withdrawalLiquidityQueue')
const logger = require('../../utils/logger')

// concurrency: 1 is load-bearing, not a default. Liquidity is one shared
// resource — two overlapping scans reading the same pool reserve could
// jointly release more withdrawals than the pool actually has.
//
// Each tick does two passes over the same held queue, deliberately in this
// order:
//   1. the normal release, bounded by the pool's percentage reserve floor
//      (POOL_MIN_RESERVE_PCT) so the pool can never be drawn empty;
//   2. the 72-hour payment ceiling, which resolves anything that has been
//      waiting too long — under the deeper SLA floor if the pool can back it,
//      otherwise by closing it with the user's MLCNS left in their wallet.
// The ceiling pass must run after the normal one, otherwise a withdrawal that
// the ordinary queue discipline would have paid anyway gets settled under
// the exception floor and the pool loses margin for no reason.
const worker = new Worker(
  'withdrawal-liquidity-scan',
  async () => {
    const scan = await processQueuedWithdrawals()
    let sla = null
    try {
      sla = await enforceWithdrawalSla()
    } catch (err) {
      // A failed ceiling sweep must never lose the releases the scan already
      // made, and must never fail the job — the next tick tries again.
      logger.error('withdrawalLiquidityWorker', '72h payment-ceiling sweep failed', err)
    }
    return { ...scan, sla }
  },
  {
    connection: getBullMQConnection(),
    concurrency: 1,
  },
)

worker.on('completed', (job, result) => {
  if (result?.released?.length) {
    logger.info('withdrawalLiquidityWorker', `released ${result.released.length} withdrawal(s)`, { released: result.released })
  }
  const sla = result?.sla
  if (sla && (sla.settled || sla.retried || sla.cancelled || sla.escalated)) {
    logger.warn('withdrawalLiquidityWorker', '72h payment ceiling enforced on held withdrawal(s)', {
      settled: sla.settled,
      retried: sla.retried,
      cancelled: sla.cancelled,
      escalated: sla.escalated,
    })
  }
})

worker.on('failed', (job, err) => {
  logger.warn('withdrawalLiquidityWorker', `scan job ${job?.id} failed: ${err?.message || err}`)
})

scheduleWithdrawalLiquidityScan().catch(err => {
  logger.warn('withdrawalLiquidityWorker', 'failed to schedule recurring scan', { error: err.message })
})

module.exports = worker
