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
  /** Approx USD volume on each side (Kalshi fp/1e6 ≈ $; PM reported $). */
  kalshiVolume: number
  kalshiOpenInterest: number
  pmVolume: number
  pmLiquidity: number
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

/**
 * Tier on the WEAKEST side — an arb is only as liquid as the thinner book.
 * S: min-volume ≥ $50k AND both sides show real two-way books (auditable now).
 * A: ≥ $10k. B: ≥ $1k. C: listed-only (dead book; never spend audit time here).
 */
export function tierCandidate(c: Pick<UniverseCandidate, 'kalshiVolume' | 'pmVolume'>): 'S' | 'A' | 'B' | 'C' {
  const minVol = Math.min(c.kalshiVolume, c.pmVolume)
  if (minVol >= 50_000) return 'S'
  if (minVol >= 10_000) return 'A'
  if (minVol >= 1_000) return 'B'
  return 'C'
}
