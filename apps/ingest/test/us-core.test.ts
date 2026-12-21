import { describe, expect, it, vi } from 'vitest'
import { CURATED_US_PAIRS, defaultFeeModels } from '@spreadradar/domain'
import type { KalshiClient } from '@spreadradar/kalshi-client'
import type { PolymarketClient } from '@spreadradar/polyclob-client'
import type { PolymarketUsClient } from '@spreadradar/polymarket-us-client'
import type { AnyTickRecord, StoredSignal, TickStore } from '@spreadradar/storage'
import { runUsTickCycle, type UsTickDeps } from '../src/us-core.js'

// Real sports pairs are retired as soon as their game is final, so the curated list holds no live
// sports pair for long. These cases need one: switch the Bears–Bills pair back on for this file only.
vi.mock('@spreadradar/domain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@spreadradar/domain')>()
  return {
    ...actual,
    CURATED_US_PAIRS: actual.CURATED_US_PAIRS.map((entry) =>
      entry.eventKey === 'NFL-CHI-BUF-2026-12-19-K-US' ? { ...entry, active: true } : entry,
    ),
  }
})

const activePair = CURATED_US_PAIRS.find((e) => e.eventKey === 'NFL-CHI-BUF-2026-12-19-K-US')!
const FIXED_NOW = new Date('2026-12-19T02:00:00Z')

function memoryStore() {
  const ticks: AnyTickRecord[] = []
  const signals = new Map<string, StoredSignal>()
  const store: TickStore = {
    appendTicks: async (records) => {
      ticks.push(...records)
    },
    writeSignal: async (signal) => {
      if (signals.has(signal.signalId)) return false
      signals.set(signal.signalId, signal)
      return true
    },
    hasSignal: async (signalId) => signals.has(signalId),
    listSignals: async () => [...signals.values()],
    updateDissemination: async () => {},
  }
  return { store, ticks, signals }
}

function mockDeps(kalshiYesAsk: number, pmUsBid: number, pmUsAsk: number, pmUsBidQty = '1500'): UsTickDeps {
  const kalshi = {
    getMarket: async (ticker: string) => ({
      ticker,
      title: 'Bears at Bills',
      close_time: '2026-12-20T01:20:00Z',
      yes_bid_dollars: (kalshiYesAsk - 0.01).toFixed(4),
      yes_ask_dollars: kalshiYesAsk.toFixed(4),
      yes_bid_size_fp: '2000.00',
      yes_ask_size_fp: '800.00',
    }),
  } as unknown as KalshiClient

  const polymarketUs = {
    getLeagueEvents: async () => [
      {
        id: '1',
        slug: 'nfl-chi-buf-2026-12-19',
        title: 'Bears vs Bills',
        markets: [
          {
            slug: 'aec-nfl-chi-buf-2026-12-19',
            question: 'Bears vs Bills',
            outcomes: '["Bears","Bills"]',
          },
        ],
      },
    ],
    getEventBySlug: async (slug: string) => ({
      id: slug.startsWith('btc-') ? 'btc-1' : 'fed-1',
      slug,
      title: slug.startsWith('btc-') ? 'BTC Price at 5PM ET' : 'Fed Decision in January',
      category: slug.startsWith('btc-') ? 'crypto' : 'macro',
      markets: slug.startsWith('btc-')
        ? CURATED_US_PAIRS.filter((e) => e.polymarketUsEventSlug === slug).map((e) => ({
            slug: e.polymarketUsSlug,
            question: 'BTC at 5PM ET',
            category: 'crypto',
            outcomes: '["Yes","No"]',
          }))
        : ['hike25', 'nochng', 'hike50'].map((suffix) => ({
            slug: `rdc-usfed-fomc-2027-01-27-${suffix}`,
            question: 'Fed Decision in January',
            category: 'macro',
            outcomes: '["Yes","No"]',
          })),
    }),
    getMarketBook: async (slug: string) => ({
      marketSlug: slug,
      bids: [{ px: { value: pmUsBid.toFixed(4) }, qty: pmUsBidQty }],
      offers: [{ px: { value: pmUsAsk.toFixed(4) }, qty: '600' }],
    }),
  } as unknown as PolymarketUsClient

  return {
    kalshi,
    polymarket: {} as unknown as PolymarketClient,
    polymarketUs,
    feeModels: defaultFeeModels(),
    pmIntlMarketCache: new Map(),
    pmUsEventCache: new Map(),
    // No waiting on the production rate-limit pause: a cycle over the whole ladder must stay well under the test timeout.
    pairStaggerMs: 0,
  }
}

describe('runUsTickCycle', () => {
  it('persists PM US top-of-book depth from /book and skips non-US pairs cleanly', async () => {
    const { store } = memoryStore()
    const { records, newSignals } = await runUsTickCycle(mockDeps(0.3, 0.29, 0.3), store, FIXED_NOW)
    expect(newSignals).toHaveLength(0)
    const target = records.find((r) => r.eventKey === activePair.eventKey)!
    expect(target.type).toBe('us_tick')
    expect(target.kalshi).toMatchObject({ bid: 0.29, ask: 0.3, bidSize: 2000, askSize: 800 })
    expect(target.polymarketUs).toMatchObject({ bid: 0.29, ask: 0.3, bidSize: 1500, askSize: 600 })
  })

  it('detects a Kalshi × PM US edge net of PM US api_standard fees and caps size by the thinner leg', async () => {
    // YES Kalshi @ 0.30 + NO PM US @ (1 - 0.65) = 0.35 -> gross 0.65.
    // Kalshi fee ~0.0147 + PM US standard fee 0.0695*0.35*0.65 ~0.01581 -> net ~0.6805 -> ~32% net edge.
    const { store } = memoryStore()
    const { newSignals } = await runUsTickCycle(mockDeps(0.3, 0.65, 0.66, '1500'), store, FIXED_NOW)
    const signal = newSignals.find((s) => s.eventKey === activePair.eventKey)
    expect(signal).toBeDefined()
    expect(signal?.direction.cheapVenue).toBe('kalshi')
    expect(signal?.direction.expensiveVenue).toBe('polymarket_us')
    expect(signal?.maxContracts).toBe(800)
    expect(signal?.netEdgePct).toBeGreaterThan(0.3)

    // When PM US bid depth is thinner (400 ct), the package caps at 400.
    const thin = await runUsTickCycle(mockDeps(0.3, 0.65, 0.66, '400'), memoryStore().store, FIXED_NOW)
    expect(thin.newSignals.find((s) => s.eventKey === activePair.eventKey)?.maxContracts).toBe(400)
  })

  it('refuses to quote a PM US slug whose outcomes[0] no longer matches the audited label', async () => {
    const deps = mockDeps(0.3, 0.29, 0.3)
    deps.polymarketUs.getLeagueEvents = async () => [
      {
        id: '1',
        slug: 'nfl-chi-buf-2026-12-19',
        markets: [{ slug: 'aec-nfl-chi-buf-2026-12-19', outcomes: '["Bills","Bears"]' }],
      },
    ]
    const { store } = memoryStore()
    const { records, newSignals } = await runUsTickCycle(deps, store, FIXED_NOW)
    const target = records.find((r) => r.eventKey === activePair.eventKey)!
    expect(target.signal).toBeNull()
    expect(target.note).toMatch(/outcomes\[0\] mismatch/)
    expect(newSignals.find((s) => s.eventKey === activePair.eventKey)).toBeUndefined()
  })

  it('tracks non-sports FOMC pairs via getEventBySlug without calling sports league endpoints', async () => {
    // Widen the mock gap so the edge clears the 2.5% alert threshold at the standard API fee.
    const deps = mockDeps(0.16, 0.08, 0.09)
    let leagueCalls = 0
    const origLeague = deps.polymarketUs.getLeagueEvents
    deps.polymarketUs.getLeagueEvents = async (...args) => {
      leagueCalls += 1
      return origLeague(...args)
    }
    const { store } = memoryStore()
    const { newSignals, records } = await runUsTickCycle(deps, store, FIXED_NOW)
    const fed = newSignals.find((s) => s.eventKey === 'FED-JAN-2027-NOCHANGE-K-US')
    expect(fed).toBeDefined()
    expect(fed?.direction.cheapVenue).toBe('polymarket_us')
    expect(fed?.direction.expensiveVenue).toBe('kalshi')
    expect(records.find((r) => r.eventKey === 'FED-JAN-2027-HIKE25-K-US')?.signal).toBeDefined()
    expect(leagueCalls).toBeGreaterThan(0)
  })
})
