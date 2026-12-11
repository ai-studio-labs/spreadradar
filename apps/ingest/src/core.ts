import {
  assertArbitrable,
  CURATED_PAIRS,
  isPairPollable,
  detectArb,
  defaultFeeModels,
  type ArbSignal,
  type CuratedPairEntry,
  type MatchedPair,
  type NormalizedQuote,
} from '@spreadradar/domain'
import { KalshiClient, marketToQuote } from '@spreadradar/kalshi-client'
import { bookToQuote, PolymarketClient } from '@spreadradar/polyclob-client'
import type { GammaMarket } from '@spreadradar/polyclob-client'
import { newStoredSignal } from '@spreadradar/storage'
import type { TickRecord, TickStore } from '@spreadradar/storage'

/** Shared tick pipeline used by the one-shot runner and the 24/7 poller. */

export interface TickDeps {
  kalshi: KalshiClient
  polymarket: PolymarketClient
  feeModels: ReturnType<typeof defaultFeeModels>
  /** Polymarket market metadata cache — metadata changes rarely; books do not. */
  marketCache: Map<string, { market: GammaMarket; fetchedAt: number }>
}

const MARKET_CACHE_TTL_MS = 60 * 60 * 1000

export function newTickDeps(): TickDeps {
  return {
    kalshi: new KalshiClient(),
    polymarket: new PolymarketClient(),
    feeModels: defaultFeeModels(),
    marketCache: new Map(),
  }
}

export async function runTick(deps: TickDeps): Promise<TickRecord[]> {
  const activePairs = CURATED_PAIRS.filter((entry) => isPairPollable(entry))
  return Promise.all(activePairs.map((entry) => tickPair(entry, deps)))
}

export interface TickCycleResult {
  records: TickRecord[]
  newSignals: ArbSignal[]
}

/**
 * One full scanner cycle against any TickStore (local dir or S3): fetch all
 * pairs, persist ticks, persist new signals (deduped by signalId). Used by
 * the one-shot CLI, the 24/7 poller, and the Lambda handler.
 */
export async function runTickCycle(deps: TickDeps, store: TickStore): Promise<TickCycleResult> {
  const records = await runTick(deps)
  await store.appendTicks(records)

  const newSignals: ArbSignal[] = []
  for (const record of records) {
    if (!record.signal) continue
    const isNew = await store.writeSignal(newStoredSignal(record.signal))
    if (isNew) newSignals.push(record.signal)
  }
  return { records, newSignals }
}

export interface PairQuotes {
  entry: CuratedPairEntry
  kalshiQuote: NormalizedQuote
  pmQuote: NormalizedQuote
  pair: MatchedPair
}

/**
 * Fetch both venues' quotes for one curated pair and assemble the MatchedPair.
 * Shared by the scanner tick and the executor's strategy loop.
 */
export async function fetchPairQuotes(entry: CuratedPairEntry, deps: TickDeps): Promise<PairQuotes> {
  const ts = new Date().toISOString()
  const [market, pmMarket, book] = await Promise.all([
    deps.kalshi.getMarket(entry.kalshiTicker),
    cachedPmMarket(entry, deps),
    deps.polymarket.getBook(entry.polymarketYesTokenId),
  ])

  const kalshiQuote = marketToQuote(market, {
    eventKey: entry.eventKey,
    side: entry.kalshiSide,
    resolutionSource: entry.resolutionSource,
    asOf: ts,
  })
  const pmQuote = bookToQuote(book, {
    eventKey: entry.eventKey,
    market: pmMarket,
    yesTokenId: entry.polymarketYesTokenId,
    resolutionSource: entry.resolutionSource,
    asOf: ts,
  })

  const pair: MatchedPair = {
    eventKey: entry.eventKey,
    quotes: [kalshiQuote, pmQuote] as [NormalizedQuote, NormalizedQuote],
    resolutionAudit: entry.resolutionAudit,
    active: entry.active,
  }
  return { entry, kalshiQuote, pmQuote, pair }
}

async function tickPair(entry: CuratedPairEntry, deps: TickDeps): Promise<TickRecord> {
  const ts = new Date().toISOString()
  try {
    const { kalshiQuote, pmQuote, pair } = await fetchPairQuotes(entry, deps)

    assertArbitrable(pair)
    const signal = detectArb(pair, { feeModels: deps.feeModels })

    return {
      type: 'tick',
      ts,
      eventKey: entry.eventKey,
      kalshi: {
        marketId: kalshiQuote.marketId,
        bid: kalshiQuote.bidPrice,
        ask: kalshiQuote.askPrice,
        bidSize: kalshiQuote.bidSize,
        askSize: kalshiQuote.askSize,
      },
      polymarket: {
        marketId: pmQuote.marketId,
        bid: pmQuote.bidPrice,
        ask: pmQuote.askPrice,
        bidSize: pmQuote.bidSize,
        askSize: pmQuote.askSize,
      },
      signal,
      note: signal ? undefined : 'no arb above threshold (or unusable book side)',
    }
  } catch (error) {
    return {
      type: 'tick',
      ts,
      eventKey: entry.eventKey,
      kalshi: { marketId: entry.kalshiTicker, bid: NaN, ask: NaN },
      polymarket: { marketId: entry.polymarketConditionId, bid: NaN, ask: NaN },
      signal: null,
      note: `error: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

async function cachedPmMarket(entry: CuratedPairEntry, deps: TickDeps): Promise<GammaMarket> {
  const cached = deps.marketCache.get(entry.eventKey)
  if (cached && Date.now() - cached.fetchedAt < MARKET_CACHE_TTL_MS) {
    return cached.market
  }
  const market = await deps.polymarket.getMarketByConditionId(entry.polymarketConditionId)
  if (!market) throw new Error(`Polymarket market not found: ${entry.polymarketConditionId}`)
  deps.marketCache.set(entry.eventKey, { market, fetchedAt: Date.now() })
  return market
}

export function formatTickLine(record: TickRecord): string {
  const k = `${formatPrice(record.kalshi.bid)}/${formatPrice(record.kalshi.ask)}`
  const p = `${formatPrice(record.polymarket.bid)}/${formatPrice(record.polymarket.ask)}`
  const verdict = record.signal
    ? `EDGE ${(record.signal.netEdgePct * 100).toFixed(2)}% (${record.signal.signalId})`
    : `no signal${record.note ? ` [${record.note}]` : ''}`
  return `${record.eventKey.padEnd(24)} kalshi ${k}  poly ${p}  -> ${verdict}`
}

function formatPrice(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : '  -  '
}
