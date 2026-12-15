import path from 'node:path'
import { CURATED_PAIRS, type NormalizedQuote } from '@spreadradar/domain'
import { fetchPairQuotes, newTickDeps } from '@spreadradar/ingest'
import { KalshiClient, KALSHI_PROD_BASE_URL } from '@spreadradar/kalshi-client'
import { config } from './config.js'
import { PnlTracker } from './fills.js'
import { runExecutorCycle } from './core.js'
import { LocalJsonlLedgerStore } from './ledger.js'
import { PaperBroker } from './paper/broker.js'
import type { PortfolioState } from './risk.js'
import { computeScorecard } from './scorecard.js'
import { DryRunOrderSink, LiveOrderSink, PaperOrderSink } from './sink.js'

/**
 * The executor poll loop.
 * - dry-run: real market data, synthetic portfolio, no orders — the ledger
 *   records what the bot WOULD do.
 * - paper: real market data, persistent paper broker — full simulated
 *   lifecycle (place → rest → fill → settle) with venue-reported resolutions.
 * - live: real portfolio + real orders against KALSHI_BASE_URL (demo by
 *   default). Requires creds + EXECUTOR_LIVE_ACK=I_UNDERSTAND.
 */

const tickDeps = newTickDeps()
const ledger = new LocalJsonlLedgerStore(config.dataDir)
const ledgerDir = path.join(config.dataDir, 'ledger')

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

// Public market-data client (no creds) — always PRODUCTION: paper settlement
// resolution and scorecard MTM describe the real Kalshi markets, regardless
// of which trading host live mode is pointed at.
const dataClient = new KalshiClient({ baseUrl: KALSHI_PROD_BASE_URL })

const broker =
  config.mode === 'paper'
    ? new PaperBroker({
        ledger,
        ledgerDir,
        startingBalanceDollars: config.paper.startingBalanceDollars,
        orderTtlMs: config.paper.orderTtlMs,
      })
    : null

const sink =
  config.mode === 'live' && tradingClient
    ? new LiveOrderSink(tradingClient)
    : config.mode === 'paper' && broker
      ? new PaperOrderSink(broker)
      : new DryRunOrderSink()

const pnlTracker = tradingClient ? new PnlTracker({ client: tradingClient, ledger, ledgerDir }) : null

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
  if (!broker) throw new Error('no paper broker')
  return broker.portfolio()
}

async function fetchSyntheticPortfolio(): Promise<PortfolioState> {
  return {
    balanceDollars: 1000,
    positions: [],
    realizedPnlTodayDollars: 0,
    restingOrderCostDollars: 0,
  }
}

/**
 * Paper settlement: poll the venue for resolutions of open paper positions.
 * The venue's close_time is the idempotency anchor — stable across restarts,
 * so a re-polled market never double-settles.
 */
async function settlePaperMarkets(): Promise<void> {
  if (!broker) return
  for (const ticker of await broker.tickersAwaitingSettlement()) {
    try {
      const market = await dataClient.getMarket(ticker)
      if (market.result !== 'yes' && market.result !== 'no') continue
      await broker.settle({ ticker, result: market.result, settledTime: market.close_time })
    } catch (error) {
      await ledger.append({
        type: 'error',
        ts: new Date().toISOString(),
        eventKey: ticker,
        error: `paper settlement poll failed: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
}

/** Current Kalshi quotes by ticker, for the scorecard's mark-to-exit. */
async function fetchKalshiQuotesByTicker(): Promise<Map<string, NormalizedQuote>> {
  const quotes = new Map<string, NormalizedQuote>()
  const entries = CURATED_PAIRS.filter((entry) => entry.active)
  for (const entry of entries) {
    try {
      const { kalshiQuote } = await fetchPairQuotes(entry, tickDeps)
      quotes.set(kalshiQuote.marketId, kalshiQuote)
    } catch {
      // stale/absent quote → that ticker's open positions mark at 0
    }
  }
  return quotes
}

async function printScorecard(): Promise<void> {
  if (!broker) throw new Error('--scorecard requires EXECUTOR_MODE=paper')
  const state = await broker.sync()
  const card = computeScorecard({
    state,
    startingBalanceDollars: config.paper.startingBalanceDollars,
    quotes: await fetchKalshiQuotesByTicker(),
  })
  console.log(JSON.stringify(card, null, 2))
}

async function cycle(): Promise<void> {
  const summary = await runExecutorCycle({
    mode: config.mode,
    ledger,
    sink,
    limits: config.limits,
    minEdgeDollars: config.minEdgeDollars,
    maxQuoteAgeMs: config.maxQuoteAgeMs,
    fetchQuotes: (entry) => fetchPairQuotes(entry, tickDeps),
    fetchPortfolio:
      config.mode === 'live'
        ? fetchLivePortfolio
        : config.mode === 'paper'
          ? fetchPaperPortfolio
          : fetchSyntheticPortfolio,
    onQuotes: broker ? (quotes) => broker.observeQuotes(quotes.map((q) => q.kalshiQuote)) : undefined,
    settle: broker ? settlePaperMarkets : undefined,
  })
  console.log(
    `[${new Date().toISOString()}] ${config.mode} cycle: ${summary.intents} intent(s), ${summary.approved} approved, ${summary.placed} placed, ${summary.errors} error(s), ${summary.skipped} deduped`,
  )
}

async function main(): Promise<void> {
  console.log(`SpreadRadar executor — mode=${config.mode} base=${config.kalshiBaseUrl} data=${config.dataDir}`)
  if (config.scorecard) {
    await printScorecard()
    return
  }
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
