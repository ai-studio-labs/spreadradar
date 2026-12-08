import type { CandidateMeta, NormalizedQuote } from '@spreadradar/domain'
import type { ClobBook, GammaMarket } from './types.js'

/** Gamma double-encodes array fields as JSON strings; tolerate both shapes. */
export function parseGammaJsonArray(field: string | string[]): string[] {
  if (Array.isArray(field)) return field
  try {
    const parsed: unknown = JSON.parse(field)
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

export function clobTokenIds(market: GammaMarket): string[] {
  return parseGammaJsonArray(market.clobTokenIds)
}

export interface BestBidAsk {
  bid: number | null
  ask: number | null
  /** Size resting at the best bid/ask; null when that side is empty. */
  bidSize: number | null
  askSize: number | null
}

/**
 * Top of book for one token. Level order in the response is not guaranteed
 * (observed descending asks), so reduce explicitly. Zero-size levels are
 * treated as absent.
 */
export function bestBidAsk(book: ClobBook): BestBidAsk {
  let bid: number | null = null
  let bidSize: number | null = null
  for (const level of book.bids) {
    const price = Number(level.price)
    const size = Number(level.size)
    if (size > 0 && Number.isFinite(price) && (bid === null || price > bid)) {
      bid = price
      bidSize = size
    }
  }
  let ask: number | null = null
  let askSize: number | null = null
  for (const level of book.asks) {
    const price = Number(level.price)
    const size = Number(level.size)
    if (size > 0 && Number.isFinite(price) && (ask === null || price < ask)) {
      ask = price
      askSize = size
    }
  }
  return { bid, ask, bidSize, askSize }
}

/** The outcome index whose token expresses our tracked proposition (0 = first listed). */
export function yesTokenIndex(market: GammaMarket, yesTokenId: string): number {
  return clobTokenIds(market).indexOf(yesTokenId)
}

export function marketToCandidate(market: GammaMarket): CandidateMeta {
  return {
    venue: 'polymarket',
    question: market.question,
    closeTime: market.endDate,
    outcomes: parseGammaJsonArray(market.outcomes),
    resolutionSource: market.resolutionSource || market.description,
  }
}

export interface BookToQuoteOptions {
  eventKey: string
  market: GammaMarket
  yesTokenId: string
  resolutionSource: string
  asOf?: string
}

/**
 * Build a NormalizedQuote from a CLOB book for the proposition-expressing
 * token. A missing book side is encoded as bid 0 / ask 1 so the spread engine
 * treats it as unusable rather than inventing a price.
 */
export function bookToQuote(book: ClobBook, options: BookToQuoteOptions): NormalizedQuote {
  const { bid, ask, bidSize, askSize } = bestBidAsk(book)
  const eventSlug = options.market.events?.[0]?.slug
  return {
    venue: 'polymarket',
    eventKey: options.eventKey,
    marketId: options.market.conditionId,
    marketQuestion: options.market.question,
    outcome: 'YES',
    bidPrice: bid ?? 0,
    askPrice: ask ?? 1,
    bidSize: bidSize ?? undefined,
    askSize: askSize ?? undefined,
    marketUrl: `https://polymarket.com/event/${eventSlug ?? options.market.slug}`,
    closeTime: options.market.endDate,
    resolutionSource: options.resolutionSource,
    asOf: options.asOf ?? new Date().toISOString(),
    raw: book,
  }
}
