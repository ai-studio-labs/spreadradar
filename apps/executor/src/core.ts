import {
  CURATED_PAIRS,
  detectGrindIntent,
  KalshiPerContractFeeModel,
  type CuratedPairEntry,
  type TradeIntent,
} from '@spreadradar/domain'
import type { PairQuotes } from '@spreadradar/ingest'
import type { LedgerStore } from './ledger.js'
import { evaluateIntents, type PortfolioState, type RiskLimits } from './risk.js'
import type { OrderSink } from './sink.js'

export interface ExecutorDeps {
  mode: 'dry-run' | 'paper' | 'live'
  ledger: LedgerStore
  sink: OrderSink
  limits: RiskLimits
  /** Fetch both venues' quotes for a pair (ingest's fetchPairQuotes in production wiring). */
  fetchQuotes: (entry: CuratedPairEntry) => Promise<PairQuotes>
  /** Current portfolio; dry-run wiring supplies a synthetic paper portfolio. */
  fetchPortfolio: () => Promise<PortfolioState>
  /** Pairs to consider; defaults to the active curated set. */
  entries?: CuratedPairEntry[]
  /** Minimum net edge per contract for the grind strategy, dollars. */
  minEdgeDollars?: number
  /** Contract price band eligible for the grind (macro uses a wider band than sports). */
  priceBand?: { min: number; max: number }
  /**
   * Refuse to trade on quotes older than this (ms, from their own asOf
   * timestamps) — the decision is only as fresh as its stalest input.
   * The executable Kalshi quote and the Polymarket reference must both pass.
   */
  maxQuoteAgeMs?: number
  /** Paper mode: feed this cycle's quotes to resting orders for fill simulation. */
  onQuotes?: (quotes: PairQuotes[]) => Promise<void>
  /** Paper mode: poll the venue for resolutions of open paper positions. */
  settle?: () => Promise<void>
}

export interface CycleSummary {
  intents: number
  approved: number
  placed: number
  errors: number
  skipped: number
}

/**
 * One executor cycle: quotes → grind intents → risk gate → order sink,
 * ledgering every step. In-memory dedupe of clientOrderIds prevents the
 * poll loop from re-placing an identical intent; the venue's own
 * client_order_id idempotency is the backstop.
 */
const placedOrderIds = new Set<string>()

export async function runExecutorCycle(deps: ExecutorDeps): Promise<CycleSummary> {
  const entries = (deps.entries ?? CURATED_PAIRS).filter((entry) => entry.active)
  const ts = () => new Date().toISOString()
  await deps.ledger.append({ type: 'cycle_start', ts: ts(), mode: deps.mode, pairs: entries.length })

  const portfolio = await deps.fetchPortfolio()
  await deps.ledger.append({
    type: 'portfolio',
    ts: ts(),
    balanceDollars: portfolio.balanceDollars,
    positions: portfolio.positions.length,
    realizedPnlTodayDollars: portfolio.realizedPnlTodayDollars,
  })

  const intents: TradeIntent[] = []
  const fetchedQuotes: PairQuotes[] = []
  for (const entry of entries) {
    try {
      const quotes = await deps.fetchQuotes(entry)
      fetchedQuotes.push(quotes)
      if (isStale(quotes, deps.maxQuoteAgeMs, Date.parse(ts()))) {
        const age = quoteAgeMs(quotes, Date.parse(ts()))
        await deps.ledger.append({
          type: 'error',
          ts: ts(),
          eventKey: entry.eventKey,
          error: `stale_quote: ${Math.round(age / 1000)}s old (max ${Math.round((deps.maxQuoteAgeMs as number) / 1000)}s)`,
        })
        continue
      }
      const intent = detectGrindIntent(quotes.pair, {
        feeModel: new KalshiPerContractFeeModel(),
        minEdgeDollars: deps.minEdgeDollars,
        priceBand: deps.priceBand,
      })
      if (intent) {
        intents.push(intent)
        await deps.ledger.append({ type: 'intent', ts: ts(), intent })
      }
    } catch (error) {
      await deps.ledger.append({
        type: 'error',
        ts: ts(),
        eventKey: entry.eventKey,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const decisions = evaluateIntents(intents, portfolio, deps.limits)
  let approved = 0
  let placed = 0
  let errors = 0
  let skipped = 0

  for (const decision of decisions) {
    if (!decision.approved) {
      await deps.ledger.append({ type: 'decision', ts: ts(), intent: decision.intent, approved: false, reason: decision.reason })
      continue
    }
    approved += 1
    await deps.ledger.append({
      type: 'decision',
      ts: ts(),
      intent: decision.intent,
      approved: true,
      count: decision.count,
      clientOrderId: decision.clientOrderId,
    })

    if (placedOrderIds.has(decision.clientOrderId)) {
      skipped += 1
      continue
    }

    try {
      const order = await deps.sink.place({
        intent: decision.intent,
        count: decision.count,
        clientOrderId: decision.clientOrderId,
        kalshiQuote: fetchedQuotes.find((q) => q.entry.eventKey === decision.intent.eventKey)?.kalshiQuote,
      })
      placedOrderIds.add(decision.clientOrderId)
      placed += 1
      await deps.ledger.append({
        type: 'order_placed',
        ts: ts(),
        clientOrderId: decision.clientOrderId,
        orderId: order.orderId,
        fillCount: order.fillCount,
        remainingCount: order.remainingCount,
        averageFillPriceDollars: order.averageFillPriceDollars,
        ticker: decision.intent.marketId,
        side: decision.intent.side,
        limitPrice: decision.intent.limitPrice,
      })
    } catch (error) {
      errors += 1
      await deps.ledger.append({
        type: 'order_error',
        ts: ts(),
        clientOrderId: decision.clientOrderId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // Resting paper orders see this cycle's books, then open positions get their
  // shot at venue resolution — after all placements so new orders had their
  // immediate fill chance in place() first.
  await deps.onQuotes?.(fetchedQuotes)
  await deps.settle?.()

  await deps.ledger.append({ type: 'cycle_summary', ts: ts(), intents: intents.length, approved, placed, errors })
  return { intents: intents.length, approved, placed, errors, skipped }
}

/**
 * A pair is stale when either input quote is older than maxQuoteAgeMs,
 * measured against the quote's own asOf (not the wall clock at parse time).
 */
function isStale(quotes: PairQuotes, maxQuoteAgeMs: number | undefined, nowMs: number): boolean {
  return maxQuoteAgeMs !== undefined && quoteAgeMs(quotes, nowMs) > maxQuoteAgeMs
}

function quoteAgeMs(quotes: PairQuotes, nowMs: number): number {
  const kalshiAge = nowMs - Date.parse(quotes.kalshiQuote.asOf)
  const pmAge = nowMs - Date.parse(quotes.pmQuote.asOf)
  return Math.max(kalshiAge, pmAge)
}

/** Test hook: the dedupe set is process-global; tests reset it between cases. */
export function resetPlacedOrderIds(): void {
  placedOrderIds.clear()
}