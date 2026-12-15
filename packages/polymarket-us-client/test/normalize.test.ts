import { describe, expect, it } from 'vitest'
import { parsePmUsOutcomes, pmUsBboToQuote, pmUsBookToQuote, pmUsMarketToCandidate } from '../src/normalize.js'
import type { PmUsBbo, PmUsBook, PmUsEvent, PmUsMarket } from '../src/types.js'

const EVENT: PmUsEvent = {
  id: '330255',
  slug: 'nfl-pit-jax-2026-12-14',
  title: 'PIT Steelers vs. JAC Jaguars',
  startTime: '2026-12-15T01:15:00Z',
}

const MARKET: PmUsMarket = {
  slug: 'aec-nfl-pit-jax-2026-12-14',
  question: 'Who will win Steelers vs Jaguars?',
  description: 'Settles to the winner incl. OT; tie $0.50; >48h postponement last fair price.',
  outcomes: ['Steelers', 'Jaguars'],
  sportsMarketType: 'football_team_full_game_winner',
}

describe('pmUsBookToQuote', () => {
  it('reduces unsorted quarter-cent levels and captures top-of-book depth', () => {
    const book: PmUsBook = {
      marketSlug: MARKET.slug,
      bids: [
        { px: { value: '0.2900' }, qty: '850808.82' },
        { px: { value: '0.2950' }, qty: '983770.07' },
      ],
      offers: [
        { px: { value: '0.3000' }, qty: '821011.66' },
        { px: { value: '0.2975' }, qty: '744147.62' },
      ],
    }
    const quote = pmUsBookToQuote(book, { eventKey: 'NFL-PIT-JAC-2026-12-14', market: MARKET, event: EVENT })
    expect(quote.venue).toBe('polymarket_us')
    expect(quote.bidPrice).toBeCloseTo(0.295, 6)
    expect(quote.askPrice).toBeCloseTo(0.2975, 6)
    expect(quote.bidSize).toBeCloseTo(983770.07, 2)
    expect(quote.askSize).toBeCloseTo(744147.62, 2)
    expect(quote.closeTime).toBe('2026-12-15T01:15:00Z')
    expect(quote.marketUrl).toContain('nfl-pit-jax-2026-12-14')
  })

  it('encodes missing sides as bid 0 / ask 1 so spread detection rejects them', () => {
    const quote = pmUsBookToQuote({ marketSlug: MARKET.slug, bids: [], offers: [] }, { eventKey: 'X', market: MARKET })
    expect(quote.bidPrice).toBe(0)
    expect(quote.askPrice).toBe(1)
  })
})

describe('pmUsBboToQuote', () => {
  it('maps bestBid/bestAsk and takes the conservative NO ask when shortQuote disagrees', () => {
    const bbo: PmUsBbo = {
      marketSlug: MARKET.slug,
      bestBid: { value: '0.2950' },
      bestAsk: { value: '0.2975' },
      shortQuote: { value: '0.7080' }, // worse (higher) than 1 - 0.295 = 0.705
    }
    const quote = pmUsBboToQuote(bbo, { eventKey: 'NFL-PIT-JAC-2026-12-14', market: MARKET, event: EVENT })
    expect(quote.bidPrice).toBeCloseTo(0.292, 6)
    expect(quote.askPrice).toBeCloseTo(0.2975, 6)
  })

  it('maps candidate metadata with venue polymarket_us', () => {
    const meta = pmUsMarketToCandidate(MARKET, EVENT)
    expect(meta.venue).toBe('polymarket_us')
    expect(meta.outcomes).toEqual(['Steelers', 'Jaguars'])
  })

  it('parses JSON-stringified outcomes as returned by the live league events endpoint', () => {
    const stringified: PmUsMarket = { ...MARKET, outcomes: '["Steelers","Jaguars"]' }
    expect(parsePmUsOutcomes(stringified)).toEqual(['Steelers', 'Jaguars'])
    expect(pmUsMarketToCandidate(stringified, EVENT).outcomes).toEqual(['Steelers', 'Jaguars'])
  })
})
