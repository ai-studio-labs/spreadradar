import type { CandidateMeta, NormalizedQuote } from '@spreadradar/domain'
import type { PmUsBbo, PmUsBook, PmUsEvent, PmUsMarket } from './types.js'

/**
 * Polymarket US lists one instrument per market slug; /book and /bbo quote the
 * FIRST listed outcome (`outcomes[0]`, the long/YES leg). `longQuote` is the
 * YES ask and `shortQuote` is the direct NO ask. As on other CLOBs, selling
 * YES at the bid is economically buying NO at 1 − yesBid; we verify against
 * `shortQuote` when present.
 */
export function parsePmUsOutcomes(market: PmUsMarket): string[] {
  if (Array.isArray(market.outcomes)) return market.outcomes
  if (typeof market.outcomes === 'string' && market.outcomes.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(market.outcomes)
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === 'string')) return parsed as string[]
    } catch {
      // fall through to default
    }
  }
  return ['Yes', 'No']
}

export function pmUsMarketToCandidate(market: PmUsMarket, event?: PmUsEvent): CandidateMeta {
  return {
    venue: 'polymarket_us',
    question: market.question ?? event?.title ?? '',
    closeTime: event?.endDate ?? event?.startTime ?? '',
    outcomes: parsePmUsOutcomes(market),
    resolutionSource: market.description ?? '',
  }
}

export interface PmUsToQuoteOptions {
  eventKey: string
  market: PmUsMarket
  event?: PmUsEvent
  resolutionSource?: string
  asOf?: string
}

export function pmUsBookToQuote(book: PmUsBook, options: PmUsToQuoteOptions): NormalizedQuote {
  const { bid, ask, bidSize, askSize } = bestLevels(book.bids, book.offers)
  return {
    venue: 'polymarket_us',
    eventKey: options.eventKey,
    marketId: book.marketSlug,
    marketQuestion: options.market.question ?? options.event?.title ?? book.marketSlug,
    outcome: 'YES',
    bidPrice: bid ?? 0,
    askPrice: ask ?? 1,
    bidSize,
    askSize,
    marketUrl: `https://polymarket.us/event/${options.event?.slug ?? book.marketSlug}`,
    closeTime: options.event?.endDate ?? options.event?.startTime ?? '',
    resolutionSource: options.resolutionSource ?? options.market.description ?? '',
    asOf: options.asOf ?? new Date().toISOString(),
    raw: book,
  }
}

export function pmUsBboToQuote(bbo: PmUsBbo, options: PmUsToQuoteOptions): NormalizedQuote {
  const rawBid = parsePx(bbo.bestBid?.value)
  const ask = parsePx(bbo.bestAsk?.value)
  const directNoAsk = parsePx(bbo.shortQuote?.value)
  // Buying NO = selling YES at bid (1 − bid) OR hitting the direct short quote;
  // take the more conservative (higher) NO ask if the two ever disagree.
  const derivedNoAsk = rawBid !== undefined ? 1 - rawBid : undefined
  const effectiveNoAsk =
    directNoAsk !== undefined && derivedNoAsk !== undefined
      ? Math.max(directNoAsk, derivedNoAsk)
      : (directNoAsk ?? derivedNoAsk)
  const bid = effectiveNoAsk !== undefined ? 1 - effectiveNoAsk : undefined

  return {
    venue: 'polymarket_us',
    eventKey: options.eventKey,
    marketId: bbo.marketSlug,
    marketQuestion: options.market.question ?? options.event?.title ?? bbo.marketSlug,
    outcome: 'YES',
    bidPrice: bid ?? 0,
    askPrice: ask ?? 1,
    marketUrl: `https://polymarket.us/event/${options.event?.slug ?? bbo.marketSlug}`,
    closeTime: options.event?.endDate ?? options.event?.startTime ?? '',
    resolutionSource: options.resolutionSource ?? options.market.description ?? '',
    asOf: options.asOf ?? new Date().toISOString(),
    raw: bbo,
  }
}

function parsePx(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) && n > 0 && n < 1 ? n : undefined
}

function bestLevels(
  bids: Array<{ px: { value: string }; qty: string }> | undefined,
  offers: Array<{ px: { value: string }; qty: string }> | undefined,
): { bid: number | undefined; ask: number | undefined; bidSize: number | undefined; askSize: number | undefined } {
  let bid: number | undefined
  let bidSize: number | undefined
  for (const level of bids ?? []) {
    const price = parsePx(level.px.value)
    const size = Number(level.qty)
    if (price !== undefined && (!bid || price > bid) && Number.isFinite(size) && size > 0) {
      bid = price
      bidSize = size
    }
  }
  let ask: number | undefined
  let askSize: number | undefined
  for (const level of offers ?? []) {
    const price = parsePx(level.px.value)
    const size = Number(level.qty)
    if (price !== undefined && (!ask || price < ask) && Number.isFinite(size) && size > 0) {
      ask = price
      askSize = size
    }
  }
  return { bid, ask, bidSize, askSize }
}
