import { describe, expect, it } from 'vitest'
import { CURATED_US_PAIRS, defaultFeeModels, type NormalizedQuote } from '@spreadradar/domain'
import { buildHighFreqTick } from '../src/ws-core.js'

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
