import { describe, expect, it, beforeEach } from 'vitest'
import type { CuratedPairEntry } from '@spreadradar/domain'
import type { PairQuotes } from '@spreadradar/ingest'
import { resetPlacedOrderIds, runExecutorCycle, type ExecutorDeps } from '../src/core.js'
import { MemoryLedgerStore } from '../src/ledger.js'
import { DEFAULT_LIMITS, type PortfolioState } from '../src/risk.js'
import { DryRunOrderSink } from '../src/sink.js'

const ENTRY: CuratedPairEntry = {
  eventKey: 'NFL-X',
  kalshiTicker: 'KX-NFL-X',
  kalshiSide: 'YES',
  polymarketConditionId: '0xabc',
  polymarketYesTokenId: '123',
  polymarketYesLabel: 'Yes',
  resolutionSource: 'Official result',
  closeTime: '2026-12-06T00:00:00Z',
  resolutionAudit: { audited: true, auditor: 't', auditedAt: '2026-12-02T00:00:00Z', notes: 'ok' },
  notes: '',
  active: true,
}

/** Quotes with a 4c grind edge: kalshi ask 0.82 vs poly mid 0.86. */
function quotesWithEdge(): PairQuotes {
  const base = {
    eventKey: 'NFL-X',
    marketQuestion: 'q',
    outcome: 'YES' as const,
    closeTime: '2026-12-06T00:00:00Z',
    resolutionSource: 's',
    asOf: '2026-12-02T00:00:00Z',
  }
  const kalshiQuote = { ...base, venue: 'kalshi' as const, marketId: 'KX-NFL-X', bidPrice: 0.81, askPrice: 0.82, bidSize: 1000, askSize: 1000 }
  const pmQuote = { ...base, venue: 'polymarket' as const, marketId: '0xabc', bidPrice: 0.85, askPrice: 0.87, bidSize: 5000, askSize: 5000 }
  return {
    entry: ENTRY,
    kalshiQuote,
    pmQuote,
    pair: { eventKey: 'NFL-X', quotes: [kalshiQuote, pmQuote], resolutionAudit: ENTRY.resolutionAudit, active: true },
  }
}

function quotesWithoutEdge(): PairQuotes {
  const q = quotesWithEdge()
  q.kalshiQuote.askPrice = 0.86
  q.pair.quotes[0].askPrice = 0.86
  return q
}

function makeDeps(overrides: Partial<ExecutorDeps> = {}): ExecutorDeps & { ledger: MemoryLedgerStore } {
  const ledger = new MemoryLedgerStore()
  return {
    mode: 'dry-run',
    ledger,
    sink: new DryRunOrderSink(),
    limits: DEFAULT_LIMITS,
    entries: [ENTRY],
    fetchQuotes: async () => quotesWithEdge(),
    fetchPortfolio: async (): Promise<PortfolioState> => ({
      balanceDollars: 1000,
      positions: [],
      realizedPnlTodayDollars: 0,
      restingOrderCostDollars: 0,
    }),
    ...overrides,
  }
}

beforeEach(() => resetPlacedOrderIds())

describe('runExecutorCycle', () => {
  it('turns an edge into a placed (dry-run) order and ledgers every step', async () => {
    const deps = makeDeps()
    const summary = await runExecutorCycle(deps)

    expect(summary).toMatchObject({ intents: 1, approved: 1, placed: 1, errors: 0 })
    const types = deps.ledger.events.map((e) => e.type)
    expect(types).toEqual(['cycle_start', 'portfolio', 'intent', 'decision', 'order_placed', 'cycle_summary'])

    const placed = deps.ledger.events.find((e) => e.type === 'order_placed')
    expect(placed && placed.type === 'order_placed' && placed.orderId).toContain('dry-srx-NFL-X-YES-8200')
  })

  it('ledgers a no-edge cycle with no intents and no orders', async () => {
    const deps = makeDeps({ fetchQuotes: async () => quotesWithoutEdge() })
    const summary = await runExecutorCycle(deps)
    expect(summary).toMatchObject({ intents: 0, placed: 0 })
    expect(deps.ledger.events.map((e) => e.type)).toEqual(['cycle_start', 'portfolio', 'cycle_summary'])
  })

  it('risk rejections are ledgered and never reach the sink', async () => {
    const deps = makeDeps({
      fetchPortfolio: async () => ({
        balanceDollars: 1000,
        positions: [],
        realizedPnlTodayDollars: -50, // kill switch armed
        restingOrderCostDollars: 0,
      }),
    })
    const summary = await runExecutorCycle(deps)
    expect(summary).toMatchObject({ intents: 1, approved: 0, placed: 0 })
    const decision = deps.ledger.events.find((e) => e.type === 'decision')
    expect(decision && decision.type === 'decision' && decision.reason).toContain('kill switch')
  })

  it('dedupes an identical intent across cycles (one order, then skipped)', async () => {
    const deps = makeDeps()
    await runExecutorCycle(deps)
    const second = await runExecutorCycle(deps)
    expect(second).toMatchObject({ intents: 1, approved: 1, placed: 0, skipped: 1 })
  })

  it('ledger errors from a failing sink without crashing the cycle', async () => {
    const deps = makeDeps({
      sink: {
        place: async () => {
          throw new Error('venue said no')
        },
      },
    })
    const summary = await runExecutorCycle(deps)
    expect(summary).toMatchObject({ approved: 1, placed: 0, errors: 1 })
    const errorEvent = deps.ledger.events.find((e) => e.type === 'order_error')
    expect(errorEvent && errorEvent.type === 'order_error' && errorEvent.error).toContain('venue said no')
  })

  it('a pair fetch failure is ledgered and does not stop other pairs', async () => {
    const deps = makeDeps({
      entries: [ENTRY, { ...ENTRY, eventKey: 'NFL-Y', kalshiTicker: 'KX-NFL-Y' }],
      fetchQuotes: async (entry) => {
        if (entry.eventKey === 'NFL-Y') throw new Error('kalshi timeout')
        return quotesWithEdge()
      },
    })
    const summary = await runExecutorCycle(deps)
    expect(summary).toMatchObject({ intents: 1, placed: 1 })
    const errorEvent = deps.ledger.events.find((e) => e.type === 'error')
    expect(errorEvent && errorEvent.type === 'error' && errorEvent.eventKey).toBe('NFL-Y')
  })
})
describe('stale-quote guard', () => {
  it('refuses to trade on quotes older than maxQuoteAgeMs and ledgers the skip', async () => {
    const deps = makeDeps({ maxQuoteAgeMs: 90_000 })
    const summary = await runExecutorCycle(deps)
    expect(summary).toMatchObject({ intents: 0, approved: 0, placed: 0 })
    const stale = deps.ledger.events.find((e) => e.type === 'error')
    expect(stale && stale.type === 'error' && stale.error).toContain('stale_quote')
  })

  it('trades normally when quotes are fresh', async () => {
    const fresh = quotesWithEdge()
    const now = new Date().toISOString()
    fresh.kalshiQuote.asOf = now
    fresh.pmQuote.asOf = now
    fresh.pair.quotes[0].asOf = now
    fresh.pair.quotes[1].asOf = now
    const deps = makeDeps({ fetchQuotes: async () => fresh, maxQuoteAgeMs: 90_000 })
    const summary = await runExecutorCycle(deps)
    expect(summary).toMatchObject({ intents: 1, placed: 1 })
  })
})
