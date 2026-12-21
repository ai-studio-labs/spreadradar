import {
  assertArbitrable,
  CURATED_US_PAIRS,
  defaultFeeModels,
  detectArb,
  isUsPairPollable,
  type ArbSignal,
  type CuratedUsPairEntry,
  type MatchedPair,
  type NormalizedQuote,
} from '@spreadradar/domain'
import { KalshiClient, marketToQuote } from '@spreadradar/kalshi-client'
import { bookToQuote, PolymarketClient, type GammaMarket } from '@spreadradar/polyclob-client'
import {
  parsePmUsOutcomes,
  PolymarketUsClient,
  pmUsBookToQuote,
  type PolymarketUsCredentials,
  type PmUsEvent,
  type PmUsMarket,
} from '@spreadradar/polymarket-us-client'
import { newStoredSignal, type TickLeg, type TickStore, type UsTickRecord } from '@spreadradar/storage'

export interface UsTickDeps {
  kalshi: KalshiClient
  polymarket: PolymarketClient
  polymarketUs: PolymarketUsClient
  feeModels: ReturnType<typeof defaultFeeModels>
  pmIntlMarketCache: Map<string, { market: GammaMarket; fetchedAt: number }>
  pmUsEventCache: Map<string, { events: PmUsEvent[]; fetchedAt: number }>
  /** Pause between successive pairs on one worker (default 120ms for the PM US rate limit); tests pass 0. */
  pairStaggerMs?: number
}

const METADATA_CACHE_TTL_MS = 60 * 60 * 1000

export function newUsTickDeps(options: { polymarketUsCredentials?: PolymarketUsCredentials } = {}): UsTickDeps {
  return {
    kalshi: new KalshiClient(),
    polymarket: new PolymarketClient(),
    polymarketUs: new PolymarketUsClient({ credentials: options.polymarketUsCredentials }),
    feeModels: defaultFeeModels(),
    pmIntlMarketCache: new Map(),
    pmUsEventCache: new Map(),
  }
}

export interface UsTickCycleResult {
  records: UsTickRecord[]
  newSignals: ArbSignal[]
}

export async function runUsTickCycle(
  deps: UsTickDeps,
  store: TickStore,
  now: Date = new Date(),
): Promise<UsTickCycleResult> {
  const activePairs = CURATED_US_PAIRS.filter((entry) => isUsPairPollable(entry, now))
  // PM US rate-limits (429) aggressive parallel bursts; keep concurrency at 2 with a small stagger.
  const staggerMs = deps.pairStaggerMs ?? 120
  const records: UsTickRecord[] = new Array(activePairs.length)
  let nextIndex = 0
  const worker = async (): Promise<void> => {
    while (nextIndex < activePairs.length) {
      const idx = nextIndex++
      const entry = activePairs[idx]!
      records[idx] = await tickUsPair(entry, deps)
      if (nextIndex < activePairs.length) await new Promise((resolve) => setTimeout(resolve, staggerMs))
    }
  }
  await Promise.all([worker(), worker()])
  await store.appendTicks(records)

  const newSignals: ArbSignal[] = []
  for (const record of records) {
    if (!record.signal) continue
    const isNew = await store.writeSignal(newStoredSignal(record.signal))
    if (isNew) newSignals.push(record.signal)
  }
  return { records, newSignals }
}

export interface UsPairQuotes {
  entry: CuratedUsPairEntry
  legQuote: NormalizedQuote
  pmUsQuote: NormalizedQuote
  pair: MatchedPair
}

export async function fetchUsPairQuotes(entry: CuratedUsPairEntry, deps: UsTickDeps): Promise<UsPairQuotes> {
  const ts = new Date().toISOString()
  const [legQuote, pmUsQuote] = await Promise.all([
    fetchLegQuote(entry, deps, ts),
    fetchPmUsQuote(entry, deps, ts),
  ])

  const pair: MatchedPair = {
    eventKey: entry.eventKey,
    quotes: [legQuote, pmUsQuote] as [NormalizedQuote, NormalizedQuote],
    resolutionAudit: entry.resolutionAudit,
    active: entry.active,
  }
  return { entry, legQuote, pmUsQuote, pair }
}

async function tickUsPair(entry: CuratedUsPairEntry, deps: UsTickDeps): Promise<UsTickRecord> {
  const ts = new Date().toISOString()
  try {
    const { legQuote, pmUsQuote, pair } = await fetchUsPairQuotes(entry, deps)
    assertArbitrable(pair)
    const signal = detectArb(pair, { feeModels: deps.feeModels })

    const leg: TickLeg = {
      marketId: legQuote.marketId,
      bid: legQuote.bidPrice,
      ask: legQuote.askPrice,
      bidSize: legQuote.bidSize,
      askSize: legQuote.askSize,
    }
    return {
      type: 'us_tick',
      ts,
      eventKey: entry.eventKey,
      legVenue: entry.legVenue,
      kalshi: entry.legVenue === 'kalshi' ? leg : undefined,
      polymarket: entry.legVenue === 'polymarket' ? leg : undefined,
      polymarketUs: {
        marketId: pmUsQuote.marketId,
        bid: pmUsQuote.bidPrice,
        ask: pmUsQuote.askPrice,
        bidSize: pmUsQuote.bidSize,
        askSize: pmUsQuote.askSize,
      },
      signal,
      note: signal ? undefined : 'no arb above threshold (or unusable book side)',
    }
  } catch (error) {
    const failedLeg: TickLeg = {
      marketId: entry.legVenue === 'kalshi' ? (entry.kalshiTicker ?? '') : (entry.polymarketConditionId ?? ''),
      bid: NaN,
      ask: NaN,
    }
    return {
      type: 'us_tick',
      ts,
      eventKey: entry.eventKey,
      legVenue: entry.legVenue,
      kalshi: entry.legVenue === 'kalshi' ? failedLeg : undefined,
      polymarket: entry.legVenue === 'polymarket' ? failedLeg : undefined,
      polymarketUs: { marketId: entry.polymarketUsSlug, bid: NaN, ask: NaN },
      signal: null,
      note: `error: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

async function fetchLegQuote(entry: CuratedUsPairEntry, deps: UsTickDeps, ts: string): Promise<NormalizedQuote> {
  if (entry.legVenue === 'kalshi') {
    if (!entry.kalshiTicker || !entry.kalshiSide) {
      throw new Error(`Missing Kalshi identifiers on ${entry.eventKey}`)
    }
    const market = await deps.kalshi.getMarket(entry.kalshiTicker)
    return marketToQuote(market, {
      eventKey: entry.eventKey,
      side: entry.kalshiSide,
      resolutionSource: entry.resolutionSource,
      asOf: ts,
    })
  }

  if (!entry.polymarketConditionId || !entry.polymarketYesTokenId) {
    throw new Error(`Missing Polymarket identifiers on ${entry.eventKey}`)
  }
  const [pmMarket, book] = await Promise.all([
    cachedPmIntlMarket(entry, deps),
    deps.polymarket.getBook(entry.polymarketYesTokenId),
  ])
  return bookToQuote(book, {
    eventKey: entry.eventKey,
    market: pmMarket,
    yesTokenId: entry.polymarketYesTokenId,
    resolutionSource: entry.resolutionSource,
    asOf: ts,
  })
}

async function fetchPmUsQuote(entry: CuratedUsPairEntry, deps: UsTickDeps, ts: string): Promise<NormalizedQuote> {
  const [event, market, book] = await Promise.all([
    cachedPmUsEvent(entry, deps),
    cachedPmUsMarket(entry, deps),
    // /book (not /bbo): /bbo omits top-of-book contract sizes; /book has exact level quantities.
    deps.polymarketUs.getMarketBook(entry.polymarketUsSlug),
  ])
  const outcomes = parsePmUsOutcomes(market)
  if (outcomes[0] && outcomes[0] !== entry.polymarketUsYesLabel) {
    throw new Error(
      `PM US outcomes[0] mismatch on ${entry.polymarketUsSlug}: expected ${entry.polymarketUsYesLabel}, got ${outcomes[0]}`,
    )
  }
  return pmUsBookToQuote(book, {
    eventKey: entry.eventKey,
    market,
    event,
    resolutionSource: entry.resolutionSource,
    asOf: ts,
  })
}

async function cachedPmIntlMarket(entry: CuratedUsPairEntry, deps: UsTickDeps): Promise<GammaMarket> {
  const cached = deps.pmIntlMarketCache.get(entry.eventKey)
  if (cached && Date.now() - cached.fetchedAt < METADATA_CACHE_TTL_MS) return cached.market
  const market = await deps.polymarket.getMarketByConditionId(entry.polymarketConditionId as string)
  if (!market) throw new Error(`Polymarket market not found: ${entry.polymarketConditionId}`)
  deps.pmIntlMarketCache.set(entry.eventKey, { market, fetchedAt: Date.now() })
  return market
}

async function cachedPmUsEvent(entry: CuratedUsPairEntry, deps: UsTickDeps): Promise<PmUsEvent> {
  if (entry.polymarketUsEventSlug) {
    const cacheKey = `slug:${entry.polymarketUsEventSlug}`
    const cached = deps.pmUsEventCache.get(cacheKey)
    if (cached && Date.now() - cached.fetchedAt < METADATA_CACHE_TTL_MS) {
      const hit = cached.events.find((e) => e.markets?.some((m) => m.slug === entry.polymarketUsSlug))
      if (hit) return hit
    }
    const event = await deps.polymarketUs.getEventBySlug(entry.polymarketUsEventSlug)
    deps.pmUsEventCache.set(cacheKey, { events: [event], fetchedAt: Date.now() })
    if (!event.markets?.some((m) => m.slug === entry.polymarketUsSlug)) {
      throw new Error(`PM US market ${entry.polymarketUsSlug} not found in event ${entry.polymarketUsEventSlug}`)
    }
    return event
  }

  const cacheKey = `league:${entry.polymarketUsLeague}`
  const cached = deps.pmUsEventCache.get(cacheKey)
  const events =
    cached && Date.now() - cached.fetchedAt < METADATA_CACHE_TTL_MS
      ? cached.events
      : await deps.polymarketUs.getLeagueEvents(entry.polymarketUsLeague)
  if (!cached || Date.now() - cached.fetchedAt >= METADATA_CACHE_TTL_MS) {
    deps.pmUsEventCache.set(cacheKey, { events, fetchedAt: Date.now() })
  }
  const event = events.find((e) => e.markets?.some((m) => m.slug === entry.polymarketUsSlug))
  if (!event) throw new Error(`PM US event not found for slug: ${entry.polymarketUsSlug}`)
  return event
}

async function cachedPmUsMarket(entry: CuratedUsPairEntry, deps: UsTickDeps): Promise<PmUsMarket> {
  const event = await cachedPmUsEvent(entry, deps)
  const market = event.markets?.find((m) => m.slug === entry.polymarketUsSlug)
  if (!market) throw new Error(`PM US market not found: ${entry.polymarketUsSlug}`)
  return market
}

export function formatUsTickLine(record: UsTickRecord): string {
  const leg = record.kalshi ?? record.polymarket
  const l = leg ? `${formatPrice(leg.bid)}/${formatPrice(leg.ask)}` : '  -  /  -  '
  const u = `${formatPrice(record.polymarketUs.bid)}/${formatPrice(record.polymarketUs.ask)}`
  const verdict = record.signal
    ? `EDGE ${(record.signal.netEdgePct * 100).toFixed(2)}% (${record.signal.signalId})`
    : `no signal${record.note ? ` [${record.note}]` : ''}`
  return `${record.eventKey.padEnd(28)} ${record.legVenue} ${l}  pm_us ${u}  -> ${verdict}`
}

function formatPrice(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : '  -  '
}
