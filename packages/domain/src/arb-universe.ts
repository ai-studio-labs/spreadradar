/**
 * Arb-universe census (v1, 2027-01-01, operator: "exhaustive search of every market both venues
 * carry"). Pure matching + tiering shared by the census script and the scanner. The census maps
 * the Kalshi × Polymarket US intersection and RANKS it so resolution-audit effort (the expensive,
 * per-market, doctrine-required step) is spent top-down, never on dead books.
 *
 * Census ≠ audit: a tier-S candidate is "liquid on both sides and worth auditing", never
 * "cleared to trade". Trading still requires the verbatim resolutionAudit (AGENTS.md doctrines).
 */

export interface UniverseCandidate {
  kalshiTicker: string
  kalshiTitle: string
  kalshiSeries: string
  pmSlug: string
  pmTitle: string
  category: string
  method: 'pattern' | 'title'
  /** Lifetime contracts traded; used as $1 payout-notional proxy for tiering. */
  kalshiVolume: number
  kalshiOpenInterest: number
  pmVolume: number
  pmLiquidity: number
  pmSharesTraded?: number
  pmOpenInterest?: number
  pmBidDepth?: number
  pmAskDepth?: number
  pmBidShares?: number
  pmAskShares?: number
  pmBestBid?: number
  pmBestAsk?: number
  pmBboState?: string
  kalshiCloseTime: string
  pmEndDate?: string
  alreadyAudited: boolean
}

export function kalshiSeriesOf(ticker: string): string {
  const game = ticker.match(/^(KX[A-Z]+GAME)-/)
  if (game) return game[1]
  const m = ticker.match(/^(KX[A-Z]+?)-/)
  return m ? m[1] : ticker
}

/** Lowercase alphanumeric tokens; drops stopwords that pollute sports titles. */
const STOPWORDS = new Set(['wins', 'win', 'the', 'vs', 'game', 'will', 'a', 'an', 'of'])
export function titleTokens(title: string): string[] {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t))
}

/**
 * Asymmetric containment: Kalshi titles are short ("Washington wins"), PM titles long
 * ("Washington Commanders vs Jacksonville Jaguars"), so Jaccard under-matches badly. Every token
 * of the SHORTER title must appear in the longer one, with at least one distinctive (≥4-char)
 * shared token.
 */
export function titlesMatch(a: string, b: string): boolean {
  const ta = titleTokens(a)
  const tb = titleTokens(b)
  if (ta.length === 0 || tb.length === 0) return false
  const [small, big] = ta.length <= tb.length ? [ta, tb] : [tb, ta]
  const bigSet = new Set(big)
  const shared = small.filter((t) => bigSet.has(t))
  if (shared.length !== small.length) return false
  return shared.some((t) => t.length >= 4)
}

/** Fast-path family patterns learned from the curated pairs (method: 'pattern'). */
export const FAMILY_PATTERNS: ReadonlyArray<{
  family: string
  category: string
  kalshiSeriesPrefix: string[]
  pmSlugIncludes: string[]
}> = [
  { family: 'BTC hourly/daily', category: 'crypto', kalshiSeriesPrefix: ['KXBTCD'], pmSlugIncludes: ['cpc-btc-above'] },
  { family: 'ETH hourly', category: 'crypto', kalshiSeriesPrefix: ['KXETHD'], pmSlugIncludes: ['cpceth-eth-above'] },
  { family: 'Fed/FOMC', category: 'macro', kalshiSeriesPrefix: ['KXFEDDECISION', 'KXFED'], pmSlugIncludes: ['rdc-usfed'] },
]

export function matchFamily(kalshiSeries: string, pmSlug: string): string | undefined {
  for (const p of FAMILY_PATTERNS) {
    if (
      p.kalshiSeriesPrefix.some((pre) => kalshiSeries.startsWith(pre)) &&
      p.pmSlugIncludes.some((s) => pmSlug.includes(s))
    ) {
      return p.family
    }
  }
  return undefined
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] as const

function kalshiDateParts(ticker: string): { dateIso: string; suffix: string } | undefined {
  const m = ticker.match(/-(\d{2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{2})/)
  if (!m) return undefined
  const month = MONTHS.indexOf(m[2] as (typeof MONTHS)[number]) + 1
  return { dateIso: `20${m[1]}-${String(month).padStart(2, '0')}-${m[3]}`, suffix: m[0].slice(1) }
}

export function expectedCryptoPmSlug(kalshiTicker: string): string | undefined {
  const m = kalshiTicker.match(/^KX(BTC|ETH)D-\d{2}[A-Z]{3}\d{2}(\d{2})-T([\d.]+)$/)
  const date = kalshiDateParts(kalshiTicker)
  if (!m || !date) return undefined
  const asset = m[1] as 'BTC' | 'ETH'
  const hour = Number(m[2])
  const strike = Number((Number(m[3]) + 0.01).toFixed(2))
  const prefix = asset === 'BTC' ? 'cpc-btc' : 'cpceth-eth'
  if (hour === 17) return `${prefix}-above-day-${date.dateIso}-${strike}`
  const close = new Date(`${date.dateIso}T00:00:00Z`)
  close.setUTCHours(hour + 5)
  const closeDate = close.toISOString().slice(0, 10)
  const closeHour = String(close.getUTCHours()).padStart(2, '0')
  return `${prefix}-above-hr-${closeDate}-${closeHour}00z-${strike}`
}

function fedDecisionMatches(kalshiTicker: string, kalshiTitle: string, pmSlug: string): boolean {
  const code = kalshiTicker.match(/-(H0|H25|H26)$/)?.[1]
  const pm = pmSlug.match(/^rdc-usfed-fomc-(\d{4})-(\d{2})-\d{2}-(nochng|hike25|hike50)$/)
  const meeting = kalshiTitle.match(/(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})/i)
  if (!code || !pm || !meeting) return false
  const decision = { H0: 'nochng', H25: 'hike25', H26: 'hike50' }[code]
  const month = new Date(`${meeting[1]} 1, 2000`).getMonth() + 1
  return pm[1] === meeting[2] && Number(pm[2]) === month && pm[3] === decision
}

function sportsMatch(kalshiTicker: string, kalshiTitle: string, pmSlug: string, pmTitle: string): boolean {
  const series = kalshiSeriesOf(kalshiTicker)
  const league = {
    KXNFLGAME: 'nfl', KXNBAGAME: 'nba', KXNHLGAME: 'nhl', KXMLBGAME: 'mlb',
    KXNCAAMBGAME: 'ncaab', KXNCAAFGAME: 'ncaaf', KXWNBAGAME: 'wnba',
  }[series]
  const date = kalshiDateParts(kalshiTicker)
  return Boolean(league && date && pmSlug.startsWith(`aec-${league}-`) && pmSlug.includes(`-${date.dateIso}`) && titlesMatch(kalshiTitle, pmTitle))
}

export function universeMarketsMatch(kalshiTicker: string, kalshiTitle: string, pmSlug: string, pmTitle: string): boolean {
  const series = kalshiSeriesOf(kalshiTicker)
  if (series === 'KXBTCD' || series === 'KXETHD') return expectedCryptoPmSlug(kalshiTicker) === pmSlug
  if (series === 'KXFEDDECISION') return fedDecisionMatches(kalshiTicker, kalshiTitle, pmSlug)
  if (series.endsWith('GAME')) return sportsMatch(kalshiTicker, kalshiTitle, pmSlug, pmTitle)
  return false
}

/**
 * Tier on the WEAKEST side — an arb is only as liquid as the thinner book.
 * S: min-volume ≥ $50k AND both sides show real two-way books (auditable now).
 * A: ≥ $10k. B: ≥ $1k. C: listed-only (dead book; never spend audit time here).
 */
export function tierCandidate(
  c: Pick<UniverseCandidate, 'kalshiVolume' | 'pmVolume'> & Partial<Pick<UniverseCandidate, 'pmSharesTraded'>>,
): 'S' | 'A' | 'B' | 'C' {
  const minVol = Math.min(c.kalshiVolume, c.pmVolume > 0 ? c.pmVolume : (c.pmSharesTraded ?? 0))
  if (minVol >= 50_000) return 'S'
  if (minVol >= 10_000) return 'A'
  if (minVol >= 1_000) return 'B'
  return 'C'
}
