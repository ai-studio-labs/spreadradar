import { describe, expect, it } from 'vitest'
import { bestBidAsk, bookToQuote, parseGammaJsonArray, yesTokenIndex } from '../src/normalize.js'
import type { ClobBook, GammaMarket } from '../src/types.js'

// Recorded from clob.polymarket.com/book (trimmed); note the descending ask order.
const BOOK: ClobBook = {
  market: '0xa467b14d51f01b957109d9cbb1d6c124fab2a089d52ed8f471d23c2812e743b7',
  asset_id: '32338220190071351435772801779725302244575775216413325951443816017994629993401',
  timestamp: '1796001614038',
  hash: 'cae055f0c0fad6a2f18d886aca72adacc74b0a3e',
  bids: [
    { price: '0.001', size: '237074.44' },
    { price: '0.016', size: '118.7' },
    { price: '0.015', size: '6484.56' },
    { price: '0.01', size: '0' },
  ],
  asks: [
    { price: '0.999', size: '2187890.32' },
    { price: '0.99', size: '500' },
    { price: '0.02', size: '1200.5' },
    { price: '0.017', size: '0' },
  ],
}

const MARKET: GammaMarket = {
  id: '559651',
  question: 'Chiefs vs. Rams',
  conditionId: '0x6ab9743b318739e38ff6d702fcd661a95a234ba7faeacb2c690f1824d09a6b3e',
  slug: 'nfl-kc-la-2026-12-04',
  description: 'In the upcoming NFL football game...',
  resolutionSource: '',
  endDate: '2026-12-04T01:15:00Z',
  startDate: '2026-11-20T00:00:00Z',
  outcomes: '["Chiefs", "Rams"]',
  outcomePrices: '["0.535", "0.465"]',
  clobTokenIds: '["41759905716400606647078786966427979896667548153125754792608858623622998428446", "45077088642640837041009614766924082417445760496037223554921608627081843953099"]',
  active: true,
  closed: false,
  enableOrderBook: true,
  acceptingOrders: true,
}

describe('parseGammaJsonArray', () => {
  it('parses JSON-string arrays and passes through real arrays', () => {
    expect(parseGammaJsonArray('["Yes", "No"]')).toEqual(['Yes', 'No'])
    expect(parseGammaJsonArray(['a', 'b'])).toEqual(['a', 'b'])
    expect(parseGammaJsonArray('not json')).toEqual([])
  })
})

describe('bestBidAsk', () => {
  it('finds top of book regardless of level order, ignoring zero-size levels', () => {
    const { bid, ask, bidSize, askSize } = bestBidAsk(BOOK)
    expect(bid).toBe(0.016)
    expect(ask).toBe(0.02)
    expect(bidSize).toBe(118.7)
    expect(askSize).toBe(1200.5)
  })

  it('returns null for an empty side', () => {
    const { bid, ask, bidSize, askSize } = bestBidAsk({ ...BOOK, bids: [], asks: [{ price: '0.5', size: '0' }] })
    expect(bid).toBeNull()
    expect(ask).toBeNull()
    expect(bidSize).toBeNull()
    expect(askSize).toBeNull()
  })
})

describe('yesTokenIndex', () => {
  it('locates the proposition token among the outcome tokens', () => {
    expect(yesTokenIndex(MARKET, '41759905716400606647078786966427979896667548153125754792608858623622998428446')).toBe(0)
    expect(yesTokenIndex(MARKET, 'nope')).toBe(-1)
  })
})

describe('bookToQuote', () => {
  it('maps a book to a normalized YES quote', () => {
    const quote = bookToQuote(BOOK, {
      eventKey: 'NFL-KC-LAR-2026-12-03',
      market: MARKET,
      yesTokenId: '41759905716400606647078786966427979896667548153125754792608858623622998428446',
      resolutionSource: 'Official NFL result',
      asOf: '2026-11-29T00:00:00Z',
    })
    expect(quote.venue).toBe('polymarket')
    expect(quote.outcome).toBe('YES')
    expect(quote.bidPrice).toBe(0.016)
    expect(quote.askPrice).toBe(0.02)
    expect(quote.bidSize).toBe(118.7)
    expect(quote.askSize).toBe(1200.5)
    expect(quote.marketUrl).toBe('https://polymarket.com/event/nfl-kc-la-2026-12-04')
    expect(quote.closeTime).toBe('2026-12-04T01:15:00Z')
  })

  it('prefers the parent event slug for the market URL when present', () => {
    const quote = bookToQuote(BOOK, {
      eventKey: 'NFL-KC-LAR-2026-12-03',
      market: { ...MARKET, events: [{ slug: 'nfl-week-13' }] },
      yesTokenId: '41759905716400606647078786966427979896667548153125754792608858623622998428446',
      resolutionSource: 'Official NFL result',
    })
    expect(quote.marketUrl).toBe('https://polymarket.com/event/nfl-week-13')
  })

  it('encodes missing book sides as unusable (bid 0 / ask 1)', () => {
    const quote = bookToQuote({ ...BOOK, bids: [], asks: [] }, {
      eventKey: 'X',
      market: MARKET,
      yesTokenId: 'x',
      resolutionSource: 's',
    })
    expect(quote.bidPrice).toBe(0)
    expect(quote.askPrice).toBe(1)
  })
})
