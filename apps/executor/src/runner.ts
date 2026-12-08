import path from 'node:path'
import { fetchPairQuotes, newTickDeps } from '@spreadradar/ingest'
import { KalshiClient } from '@spreadradar/kalshi-client'
import { config } from './config.js'
import { PnlTracker } from './fills.js'
import { runExecutorCycle } from './core.js'
import { LocalJsonlLedgerStore } from './ledger.js'
import type { PortfolioState } from './risk.js'
import { DryRunOrderSink, LiveOrderSink } from './sink.js'

/**
 * The executor poll loop. dry-run: real market data, synthetic portfolio, no
 * orders — the ledger records what the bot WOULD do. live: real portfolio +
 * real orders against KALSHI_BASE_URL (demo by default).
 */

const tickDeps = newTickDeps()
const ledger = new LocalJsonlLedgerStore(config.dataDir)

const tradingClient =
  config.kalshiKeyId && config.kalshiPrivateKeyPem
    ? new KalshiClient({
        baseUrl: config.kalshiBaseUrl,
        keyId: config.kalshiKeyId,
        privateKeyPem: config.kalshiPrivateKeyPem,
      })
    : null

if (config.mode === 'live' && !tradingClient) {
  throw new Error('live mode requires KALSHI_KEY_ID + KALSHI_PRIVATE_KEY_PEM')
}

const sink = config.mode === 'live' && tradingClient ? new LiveOrderSink(tradingClient) : new DryRunOrderSink()

const pnlTracker = tradingClient
  ? new PnlTracker({ client: tradingClient, ledger, ledgerDir: path.join(config.dataDir, 'ledger') })
  : null

/**
 * Live portfolio from the venue. realizedPnlToday comes from the PnlTracker:
 * venue settlement records folded into the ledger (see fills.ts). Open
 * positions are bounded by the exposure cap; the kill switch bounds the
 * realized bleed as settlements land.
 */
async function fetchLivePortfolio(): Promise<PortfolioState> {
  if (!tradingClient) throw new Error('no trading client')
  await pnlTracker?.sync()
  const [balance, positions, resting] = await Promise.all([
    tradingClient.getBalance(),
    tradingClient.getPositions(),
    tradingClient.listOrders({ status: 'resting' }),
  ])
  const restingCost = resting.reduce((sum, order) => {
    const remaining = Number(order.remaining_count_fp ?? 0)
    const price = Number(order.yes_price_dollars ?? order.no_price_dollars ?? 0)
    return sum + remaining * price
  }, 0)
  return {
    balanceDollars: balance.balanceDollars,
    positions: positions.map((p) => ({
      ticker: p.ticker,
      contracts: p.positionContracts,
      exposureDollars: p.exposureDollars,
    })),
    realizedPnlTodayDollars: pnlTracker?.realizedPnlToday() ?? 0,
    restingOrderCostDollars: restingCost,
  }
}

async function fetchPaperPortfolio(): Promise<PortfolioState> {
  return {
    balanceDollars: 1000,
    positions: [],
    realizedPnlTodayDollars: 0,
    restingOrderCostDollars: 0,
  }
}

async function cycle(): Promise<void> {
  const summary = await runExecutorCycle({
    mode: config.mode,
    ledger,
    sink,
    limits: config.limits,
    minEdgeDollars: config.minEdgeDollars,
    fetchQuotes: (entry) => fetchPairQuotes(entry, tickDeps),
    fetchPortfolio: config.mode === 'live' ? fetchLivePortfolio : fetchPaperPortfolio,
  })
  console.log(
    `[${new Date().toISOString()}] ${config.mode} cycle: ${summary.intents} intent(s), ${summary.approved} approved, ${summary.placed} placed, ${summary.errors} error(s), ${summary.skipped} deduped`,
  )
}

async function main(): Promise<void> {
  console.log(`SpreadRadar executor — mode=${config.mode} base=${config.kalshiBaseUrl} data=${config.dataDir}`)
  if (config.once) {
    await cycle()
    return
  }
  let stopped = false
  process.on('SIGINT', () => (stopped = true))
  process.on('SIGTERM', () => (stopped = true))
  let backoffMs = 0
  while (!stopped) {
    try {
      await cycle()
      backoffMs = 0
    } catch (error) {
      backoffMs = Math.min((backoffMs || config.intervalMs) * 2, 15 * 60_000)
      console.error(`cycle failed (retry in ${backoffMs / 1000}s):`, error instanceof Error ? error.message : error)
    }
    await new Promise((resolve) => setTimeout(resolve, config.intervalMs + backoffMs))
  }
  console.log('executor stopped')
}

main().catch((error) => {
  console.error('executor failed:', error)
  process.exitCode = 1
})