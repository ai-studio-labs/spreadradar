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
  mode: 'dry-run' | 'live'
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
  for (const entry of entries) {
    try {
      const { pair } = await deps.fetchQuotes(entry)
      const intent = detectGrindIntent(pair, {
        feeModel: new KalshiPerContractFeeModel(),
        minEdgeDollars: deps.minEdgeDollars,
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

  await deps.ledger.append({ type: 'cycle_summary', ts: ts(), intents: intents.length, approved, placed, errors })
  return { intents: intents.length, approved, placed, errors, skipped }
}

/** Test hook: the dedupe set is process-global; tests reset it between cases. */
export function resetPlacedOrderIds(): void {
  placedOrderIds.clear()
}