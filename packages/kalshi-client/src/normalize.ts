import type { CandidateMeta, NormalizedQuote, OutcomeSide } from '@spreadradar/domain'
import type { KalshiEvent, KalshiMarket } from './types.js'

/** Parse a Kalshi dollar string ("0.5300") into a number; NaN propagates so callers can reject. */
export function dollars(field: string | undefined): number {
  if (field === undefined || field === '') return Number.NaN
  return Number(field)
}

/**
 * Top-of-book YES quote from a market object. Kalshi publishes both sides
 * directly (yes_bid/yes_ask), so no book math is needed for the scanner.
 */
export function yesBidAsk(market: KalshiMarket): { bid: number; ask: number } {
  return { bid: dollars(market.yes_bid_dollars), ask: dollars(market.yes_ask_dollars) }
}

export function marketToCandidate(market: KalshiMarket, event?: KalshiEvent): CandidateMeta {
  return {
    venue: 'kalshi',
    question: market.title,
    closeTime: market.close_time,
    outcomes: ['yes', 'no'],
    resolutionSource:
      event?.settlement_sources?.map((source) => source.name).join('; ') || market.rules_primary || '',
  }
}

export interface MarketToQuoteOptions {
  eventKey: string
  /** Which side expresses the tracked proposition. 'NO' flips the book. */
  side: OutcomeSide
  resolutionSource: string
  marketQuestion?: string
  asOf?: string
}

/**
 * Build a NormalizedQuote for the proposition. For side 'NO', the NO book is
 * derived from the YES book: noBid = 1 - yesAsk, noAsk = 1 - yesBid. This is
 * exact on Kalshi, where buying NO at ask is the same contract as selling YES
 * at bid. Depth flips with the price: the NO bid's size is the YES ask's size.
 */
export function marketToQuote(market: KalshiMarket, options: MarketToQuoteOptions): NormalizedQuote {
  const yes = yesBidAsk(market)
  const yesBidSize = dollars(market.yes_bid_size_fp)
  const yesAskSize = dollars(market.yes_ask_size_fp)
  const { bid, ask, bidSize, askSize } =
    options.side === 'YES'
      ? { bid: yes.bid, ask: yes.ask, bidSize: yesBidSize, askSize: yesAskSize }
      : { bid: 1 - yes.ask, ask: 1 - yes.bid, bidSize: yesAskSize, askSize: yesBidSize }
  return {
    venue: 'kalshi',
    eventKey: options.eventKey,
    marketId: market.ticker,
    marketQuestion: options.marketQuestion ?? market.title,
    outcome: 'YES',
    bidPrice: bid,
    askPrice: ask,
    bidSize: Number.isFinite(bidSize) ? bidSize : undefined,
    askSize: Number.isFinite(askSize) ? askSize : undefined,
    marketUrl: `https://kalshi.com/markets/${market.ticker}`,
    closeTime: market.close_time,
    resolutionSource: options.resolutionSource,
    asOf: options.asOf ?? new Date().toISOString(),
    raw: market,
  }
}
