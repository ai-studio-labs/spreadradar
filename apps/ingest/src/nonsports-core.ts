import type { PolymarketUsClient, PmUsEvent } from '@spreadradar/polymarket-us-client'
import type { S3TickStore } from '@spreadradar/storage'

export type NonSportsTopic =
  | 'fed_rates'
  | 'inflation_jobs'
  | 'politics'
  | 'geopolitics'
  | 'ipo_tech'
  | 'crypto'
  | 'equities_commodities'
  | 'weather'
  | 'other'

export interface NonSportsCandidate {
  slug: string
  title: string
  category?: string
  topics: NonSportsTopic[]
  endDate?: string
  volume?: string | number
  liquidity?: string | number
  marketSlugs: string[]
}

export interface NonSportsReport {
  checkedAt: string
  totalEventsScanned: number
  sportsEvents: number
  inactiveNonSportsEvents: number
  activeCount: number
  candidates: NonSportsCandidate[]
}

const TOPIC_PATTERNS: Array<[NonSportsTopic, RegExp]> = [
  ['fed_rates', /\b(fed|fomc|federal reserve|interest rate|rate hike|rate cut|powell)\b/i],
  ['inflation_jobs', /\b(cpi|inflation|pce|ppi|jobs report|nonfarm|payrolls|unemployment|gdp|recession)\b/i],
  ['politics', /\b(election|president|presidential|senate|congress|house|governor|trump|biden|newsom|primary|impeach|shutdown|scotus|fbi)\b/i],
  ['geopolitics', /\b(nato|iran|ukraine|zelenskyy|putin|russia|china|taiwan|hormuz|ceasefire|war|sanctions|tariff)\b/i],
  ['ipo_tech', /\b(ipo|openai|anthropic|spacex|starlink|ai model|artificial intelligence|apple|google|microsoft)\b/i],
  ['crypto', /\b(bitcoin|btc|ethereum|eth|solana|sol|crypto|xrp|doge)\b/i],
  ['equities_commodities', /\b(s&p|spx|nasdaq|dow|stock|nvidia|nvda|tesla|tsla|aapl|gold|oil|crude)\b/i],
  ['weather', /\b(weather|temperature|hurricane|snow|rain|climate)\b/i],
]

export function classifyNonSportsTopics(event: PmUsEvent): NonSportsTopic[] {
  const text = `${event.slug} ${event.title} ${event.description ?? ''}`
  const topics = TOPIC_PATTERNS.filter(([, re]) => re.test(text)).map(([topic]) => topic)
  return topics.length > 0 ? topics : ['other']
}

export function isSportsEvent(event: PmUsEvent): boolean {
  if (event.category?.toLowerCase() === 'sports') return true
  if (/^(aec|nfl|nba|nhl|mlb|cbb|wcbb|cfb|ufc|boxing|epl|soccer)-/.test(event.slug)) return true
  const markets = event.markets ?? []
  return markets.length > 0 && markets.every((m) => Boolean(m.sportsMarketType))
}

export function extractNonSportsCandidates(events: PmUsEvent[], checkedAt = new Date().toISOString()): NonSportsReport {
  const candidates: NonSportsCandidate[] = []
  let sportsEvents = 0
  let inactiveNonSportsEvents = 0

  for (const event of events) {
    if (event.closed) continue
    if (isSportsEvent(event)) {
      sportsEvents += 1
      continue
    }
    if (event.active === false) {
      inactiveNonSportsEvents += 1
      continue
    }
    candidates.push({
      slug: event.slug,
      title: event.title,
      category: event.category,
      topics: classifyNonSportsTopics(event),
      endDate: event.endDate,
      volume: event.volume,
      liquidity: event.liquidity,
      marketSlugs: (event.markets ?? []).map((m) => m.slug),
    })
  }

  return {
    checkedAt,
    totalEventsScanned: events.length,
    sportsEvents,
    inactiveNonSportsEvents,
    activeCount: candidates.length,
    candidates,
  }
}

/**
 * Targeted non-sports keyword sweep. `/v1/events` is oldest-first (38 pages of
 * mostly sports = Lambda timeout from AWS IPs); `/v1/search` returns full
 * event+market payloads in ~150ms per query, so a 4-way batched sweep finishes
 * in ~1s and never threatens UsPollerFn's 58s timeout.
 */
export const NONSPORTS_SEARCH_QUERIES = [
  'fed',
  'fomc',
  'cpi',
  'inflation',
  'powell',
  'recession',
  'election',
  'trump',
  'ipo',
  'bitcoin',
  'ethereum',
  'nato',
  'tariff',
  'shutdown',
] as const

export async function checkPmUsNonSports(
  client: Pick<PolymarketUsClient, 'searchEvents'>,
  store?: Pick<S3TickStore, 'writeJson'>,
  queries: readonly string[] = NONSPORTS_SEARCH_QUERIES,
): Promise<NonSportsReport> {
  const bySlug = new Map<string, PmUsEvent>()
  for (let i = 0; i < queries.length; i += 4) {
    const batch = queries.slice(i, i + 4)
    const pages = await Promise.all(batch.map((q) => client.searchEvents(q, 20)))
    for (const events of pages) {
      for (const event of events) {
        if (!bySlug.has(event.slug)) bySlug.set(event.slug, event)
      }
    }
  }
  const report = extractNonSportsCandidates([...bySlug.values()])
  if (store) {
    await store.writeJson('nonsports/pm-us-latest.json', report)
  }
  return report
}
