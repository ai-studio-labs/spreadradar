import {
  assertArbitrable,
  detectArb,
  type CuratedUsPairEntry,
  type FeeModel,
  type MatchedPair,
  type NormalizedQuote,
  type Venue,
} from '@spreadradar/domain'
import { marketToQuote, type KalshiClient } from '@spreadradar/kalshi-client'
import { pmUsBookToQuote, type PmUsBook } from '@spreadradar/polymarket-us-client'
import type { TickLeg, UsTickRecord } from '@spreadradar/storage'

/** Pure assembly of sub-second PM US WebSocket book pushes + cached Kalshi quotes into UsTickRecords. */

export interface PmUsWsEnvelope {
  requestId?: string
  subscriptionType?: string
  marketData?: PmUsBook & {
    state?: string
    transactTime?: string
    stats?: Record<string, unknown>
  }
  heartbeat?: Record<string, unknown>
  error?: string
}

export interface HighFreqTickContext {
  entry: CuratedUsPairEntry
  pmUsBook: PmUsBook
  pmUsMarketQuestion: string
  kalshiQuote?: NormalizedQuote
  pmIntlQuote?: NormalizedQuote
  recvTs: string
  feeModels: Record<Venue, FeeModel>
}

export interface HighFreqTick extends UsTickRecord {
  source: 'pm_us_ws'
  pmUsTransactTime?: string
  kalshiAsOf?: string
  exchangeLagMs?: number
}

export function isActiveBookState(state: string | undefined): boolean {
  return state === undefined || state === 'MARKET_STATE_OPEN'
}

export function buildHighFreqTick(ctx: HighFreqTickContext): HighFreqTick | null {
  const { entry, pmUsBook, recvTs } = ctx
  if (!isActiveBookState(pmUsBook.state)) return null

  const pmUsQuote = pmUsBookToQuote(pmUsBook, {
    eventKey: entry.eventKey,
    market: { slug: entry.polymarketUsSlug, question: ctx.pmUsMarketQuestion, description: entry.resolutionSource },
    resolutionSource: entry.resolutionSource,
    asOf: recvTs,
  })

  const legVenue = entry.legVenue
  const legQuote = legVenue === 'kalshi' ? ctx.kalshiQuote : ctx.pmIntlQuote
  if (!legQuote) return null

  const pair: MatchedPair = {
    eventKey: entry.eventKey,
    quotes: [legQuote, pmUsQuote] as [NormalizedQuote, NormalizedQuote],
    resolutionAudit: entry.resolutionAudit,
    active: entry.active,
  }
  assertArbitrable(pair)
  const signal = detectArb(pair, { feeModels: ctx.feeModels })

  const transactTime = pmUsBook.transactTime
  const exchangeLagMs = transactTime ? Date.parse(recvTs) - Date.parse(transactTime) : undefined

  return {
    type: 'us_tick',
    source: 'pm_us_ws',
    ts: recvTs,
    eventKey: entry.eventKey,
    legVenue,
    kalshi: legVenue === 'kalshi' ? toLeg(legQuote) : undefined,
    polymarket: legVenue === 'polymarket' ? toLeg(legQuote) : undefined,
    polymarketUs: toLeg(pmUsQuote),
    signal,
    note: signal ? undefined : 'no arb above threshold (or unusable book side)',
    pmUsTransactTime: transactTime,
    kalshiAsOf: legQuote.asOf,
    exchangeLagMs: Number.isFinite(exchangeLagMs) ? exchangeLagMs : undefined,
  }
}

export async function fetchKalshiQuoteForPair(
  client: KalshiClient,
  entry: CuratedUsPairEntry,
): Promise<NormalizedQuote> {
  if (!entry.kalshiTicker || !entry.kalshiSide) throw new Error(`Missing Kalshi identifiers on ${entry.eventKey}`)
  const market = await client.getMarket(entry.kalshiTicker)
  return marketToQuote(market, {
    eventKey: entry.eventKey,
    side: entry.kalshiSide,
    resolutionSource: entry.resolutionSource,
  })
}

function toLeg(quote: NormalizedQuote): TickLeg {
  return {
    marketId: quote.marketId,
    bid: quote.bidPrice,
    ask: quote.askPrice,
    bidSize: quote.bidSize,
    askSize: quote.askSize,
  }
}
