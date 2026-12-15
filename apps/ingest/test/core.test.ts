import { describe, expect, it } from 'vitest'
import { CURATED_PAIRS, defaultFeeModels, isPairPollable } from '@spreadradar/domain'
import type { KalshiClient } from '@spreadradar/kalshi-client'
import type { PolymarketClient } from '@spreadradar/polyclob-client'
import type { AnyTickRecord, StoredSignal, TickStore } from '@spreadradar/storage'
import { runTickCycle, type TickDeps } from '../src/core.js'

const pair = CURATED_PAIRS.find((entry) => isPairPollable(entry)) ?? CURATED_PAIRS[0]!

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

function mockDeps(kalshiYes: number, polyBid: number, polyAsk: number): TickDeps {
  const kalshi = {
    getMarket: async (ticker: string) => ({
      ticker,
      title: 'Test game',
      close_time: '2026-12-20T01:00:00Z',
      yes_bid_dollars: (kalshiYes - 0.01).toFixed(4),
      yes_ask_dollars: kalshiYes.toFixed(4),
      yes_bid_size_fp: '500.00',
      yes_ask_size_fp: '800.00',
    }),
  } as unknown as KalshiClient

  const polymarket = {
    getMarketByConditionId: async (conditionId: string) => ({
      conditionId,
      question: 'Test game',
      slug: 'test-game',
      endDate: '2026-12-18T01:00:00Z',
    }),
    getBook: async () => ({
      bids: [{ price: polyBid.toFixed(4), size: '1200.5' }],
      asks: [{ price: polyAsk.toFixed(4), size: '600.25' }],
    }),
  } as unknown as PolymarketClient

  return {
    kalshi,
    polymarket,
    feeModels: defaultFeeModels(),
    marketCache: new Map(),
  }
}

describe('runTickCycle', () => {
  it('persists top-of-book depth on every tick leg', async () => {
    // Efficient books (kalshi ask 0.50, poly bid 0.49) -> no signal, but depth recorded.
    const { store, ticks } = memoryStore()
    const { records, newSignals } = await runTickCycle(mockDeps(0.5, 0.49, 0.51), store)

    expect(newSignals).toHaveLength(0)
    expect(ticks.length).toBeGreaterThan(0)
    const target = records.find((r) => r.eventKey === pair.eventKey)!
    expect(target.kalshi).toMatchObject({ bid: 0.49, ask: 0.5, bidSize: 500, askSize: 800 })
    expect(target.polymarket).toMatchObject({ bid: 0.49, ask: 0.51, bidSize: 1200.5, askSize: 600.25 })
  })

  it('writes a deduped signal with fillable size capped by the thinner leg', async () => {
    // Kalshi YES ask 0.50 (800 ct) + Polymarket NO at 1 - 0.57 = 0.43 (1200.5 ct)
    // -> 7% gross edge, ~4.0% true taker net; depth capped at 800.
    const deps = mockDeps(0.5, 0.57, 0.58)
    const first = memoryStore()
    const { newSignals } = await runTickCycle(deps, first.store)

    const signal = newSignals.find((s) => s.eventKey === pair.eventKey)
    expect(signal).toBeDefined()
    expect(signal?.maxContracts).toBe(800)

    // Second cycle with unchanged books dedupes against the same store.
    const second = await runTickCycle(deps, first.store)
    expect(second.newSignals).toHaveLength(0)
  })
})
