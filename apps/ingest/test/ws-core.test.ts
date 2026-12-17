import { describe, expect, it } from 'vitest'
import { CURATED_US_PAIRS, defaultFeeModels, type NormalizedQuote } from '@spreadradar/domain'
import { buildDualWsTick, buildHighFreqTick, kalshiTopToQuote } from '../src/ws-core.js'

const entry = CURATED_US_PAIRS.find((e) => e.eventKey === 'NFL-SF-LAC-2026-12-17-K-US')!

const kalshiQuote: NormalizedQuote = {
  venue: 'kalshi',
  eventKey: entry.eventKey,
  marketId: entry.kalshiTicker as string,
  marketQuestion: '49ers at Chargers',
  outcome: 'YES',
  bidPrice: 0.73,
  askPrice: 0.74,
  bidSize: 1000,
  askSize: 1200,
  closeTime: entry.closeTime,
  resolutionSource: entry.resolutionSource,
  asOf: '2026-12-17T01:30:00.000Z',
}

describe('buildHighFreqTick', () => {
  it('pairs a streamed PM US book push with the cached Kalshi quote and records exchange lag', () => {
    const tick = buildHighFreqTick({
      entry,
      pmUsBook: {
        marketSlug: entry.polymarketUsSlug,
        state: 'MARKET_STATE_OPEN',
        transactTime: '2026-12-17T01:30:00.000Z',
        bids: [{ px: { value: '0.6400' }, qty: '500' }],
        offers: [{ px: { value: '0.6500' }, qty: '37080' }],
      },
      pmUsMarketQuestion: '49ers vs Chargers',
      kalshiQuote,
      recvTs: '2026-12-17T01:30:00.180Z',
      feeModels: defaultFeeModels(),
    })

    expect(tick).not.toBeNull()
    expect(tick!.source).toBe('pm_us_ws')
    expect(tick!.exchangeLagMs).toBe(180)
    expect(tick!.polymarketUs).toMatchObject({ bid: 0.64, ask: 0.65, bidSize: 500, askSize: 37080 })
    expect(tick!.signal).not.toBeNull()
    expect(tick!.signal?.direction.cheapVenue).toBe('polymarket_us')
    expect(tick!.signal?.direction.expensiveVenue).toBe('kalshi')
  })

  it('ignores expired/closed book pushes and waits for the first Kalshi quote', () => {
    const base = {
      entry,
      pmUsMarketQuestion: '49ers vs Chargers',
      feeModels: defaultFeeModels(),
      recvTs: '2026-12-17T01:30:00.180Z',
    }
    const book = { marketSlug: entry.polymarketUsSlug, bids: [], offers: [] }
    expect(buildHighFreqTick({ ...base, pmUsBook: { ...book, state: 'MARKET_STATE_EXPIRED' }, kalshiQuote })).toBeNull()
    expect(buildHighFreqTick({ ...base, pmUsBook: { ...book, state: 'MARKET_STATE_OPEN' } })).toBeNull()
  })
})

describe('buildDualWsTick', () => {
  const pmUsQuote: NormalizedQuote = {
    venue: 'polymarket_us',
    eventKey: entry.eventKey,
    marketId: entry.polymarketUsSlug,
    marketQuestion: '49ers at Chargers',
    outcome: 'YES',
    bidPrice: 0.64,
    askPrice: 0.65,
    bidSize: 500,
    askSize: 37080,
    closeTime: entry.closeTime,
    resolutionSource: entry.resolutionSource,
    asOf: '2026-12-17T01:30:00.000Z',
  }

  it('emits immediately on a Kalshi WS push with near-zero Kalshi staleness and the cached PM US quote', () => {
    const tick = buildDualWsTick({
      entry,
      kalshiTop: { yesBid: 0.73, yesBidSize: 1000, yesAsk: 0.74, yesAskSize: 1200 },
      kalshiAsOf: '2026-12-17T01:30:00.170Z',
      kalshiExchangeTsMs: Date.parse('2026-12-17T01:30:00.170Z'),
      pmUsQuote,
      pmUsTransactTime: '2026-12-17T01:30:00.000Z',
      trigger: 'kalshi_ws',
      recvTs: '2026-12-17T01:30:00.180Z',
      feeModels: defaultFeeModels(),
    })

    expect(tick).not.toBeNull()
    expect(tick!.source).toBe('dual_ws')
    expect(tick!.trigger).toBe('kalshi_ws')
    expect(tick!.kalshiLagMs).toBe(10)
    expect(tick!.kalshi).toMatchObject({ bid: 0.73, ask: 0.74, bidSize: 1000, askSize: 1200 })
    expect(tick!.signal?.direction.cheapVenue).toBe('polymarket_us')
  })

  it('flips YES top-of-book for NO-side pairs (noBid = 1 - yesAsk, noAsk = 1 - yesBid)', () => {
    const noEntry = { ...entry, kalshiSide: 'NO' as const }
    const q = kalshiTopToQuote(
      noEntry,
      { yesBid: 0.94, yesBidSize: 100, yesAsk: 0.95, yesAskSize: 200 },
      '2026-12-17T01:30:00.000Z',
    )
    expect(q.bidPrice).toBe(0.05)
    expect(q.askPrice).toBe(0.06)
    expect(q.bidSize).toBe(200)
    expect(q.askSize).toBe(100)
  })

  it('waits until both legs have streamed at least once', () => {
    expect(
      buildDualWsTick({
        entry,
        pmUsQuote,
        trigger: 'pm_us_ws',
        recvTs: '2026-12-17T01:30:00.180Z',
        feeModels: defaultFeeModels(),
      }),
    ).toBeNull()
    expect(
      buildDualWsTick({
        entry,
        kalshiTop: { yesBid: 0.73, yesBidSize: 1000, yesAsk: 0.74, yesAskSize: 1200 },
        trigger: 'kalshi_ws',
        recvTs: '2026-12-17T01:30:00.180Z',
        feeModels: defaultFeeModels(),
      }),
    ).toBeNull()
  })
})
