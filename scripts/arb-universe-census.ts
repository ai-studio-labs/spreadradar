/**
 * Arb-universe census (operator 2027-01-01: "exhaustive search — know the entire available
 * universe in advance"). Read-only. Pulls open Kalshi markets (keyless, cursor-paged, capped at
 * 40k) and open PM US events (signed /v1/events), flattens PM events → their MARKETS (BTC strikes
 * live in market slugs, not event titles), matches the intersection (family patterns + short-side
 * title containment), enriches every match with bounded-batch PM BBO reads, tiers on the weaker
 * side's lifetime contract count ($1 payout-notional proxy), and writes
 * docs/universe/arb-universe-<PT date>.{json,md}.
 *
 * Census ≠ audit: tier S means "liquid both sides — worth a resolution audit", never
 * "cleared to trade" (AGENTS.md doctrines stand).
 *
 * Run from the repo root: npx tsx scripts/arb-universe-census.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  CURATED_US_PAIRS,
  kalshiSeriesOf,
  matchFamily,
  tierCandidate,
  titleTokens,
  universeMarketsMatch,
  type UniverseCandidate,
} from '@spreadradar/domain'
import { PolymarketUsClient, pmUsCredentialsFromEnv } from '@spreadradar/polymarket-us-client'

const ROOT = process.cwd()
try {
  process.loadEnvFile(path.join(ROOT, 'apps/executor/.env'))
} catch {
  /* fall back to process.env */
}

const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2'

async function fetchJson(url: string): Promise<Record<string, unknown>> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url)
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`GET … → ${res.status}`)
        await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)))
        continue
      }
      if (!res.ok) throw new Error(`GET … → ${res.status}`)
      return (await res.json()) as Record<string, unknown>
    } catch (err) {
      lastErr = err
      await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)))
    }
  }
  throw lastErr
}

interface KMarketLite {
  ticker: string
  title: string
  close_time: string
  volume_fp: string
  open_interest_fp: string
}

/** Series that matter: Kalshi's global open listing is drowned by tens of thousands of dead
 * auto-generated crosscategory markets — the liquid arb universe lives in targeted series. */
const CENSUS_SERIES = [
  'KXBTCD', 'KXETHD', 'KXBTC', 'KXETH',
  'KXFEDDECISION', 'KXFED',
  'KXNFLGAME', 'KXNBAGAME', 'KXNHLGAME', 'KXMLBGAME', 'KXNCAAMBGAME', 'KXNCAAFGAME', 'KXWNBAGAME',
]

async function kalshiOpenMarkets(): Promise<KMarketLite[]> {
  const out: KMarketLite[] = []
  for (const series of CENSUS_SERIES) {
    let cursor = ''
    for (let page = 0; page < 8; page++) {
      const q = `series_ticker=${series}&status=open&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
      const body = await fetchJson(`${KALSHI}/markets?${q}`)
      const markets = (body.markets ?? []) as KMarketLite[]
      out.push(...markets)
      cursor = String(body.cursor ?? '')
      if (!cursor || markets.length === 0) break
      await new Promise((r) => setTimeout(r, 350))
    }
  }
  const seen = new Set<string>()
  return out.filter((m) => (seen.has(m.ticker) ? false : (seen.add(m.ticker), true)))
}

interface PmItem {
  slug: string
  title: string
  category: string
  volume: number
  liquidity: number
  endDate?: string
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? n : 0
}

async function main(): Promise<void> {
  console.log('census: pulling Kalshi targeted series…')
  const kMarkets = await kalshiOpenMarkets()
  console.log(`census: ${kMarkets.length} open Kalshi markets across ${CENSUS_SERIES.length} series`)

  console.log('census: pulling PM US open events…')
  const pmCreds = pmUsCredentialsFromEnv()
  if (!pmCreds) throw new Error('Set POLYMARKET_US_KEY_ID / POLYMARKET_US_SECRET_KEY')
  const pm = new PolymarketUsClient({ credentials: pmCreds })
  const pmEvents = await pm.listEvents({ limit: 250, maxPages: 80, closed: false })
  // Flatten to the MARKET level: per-strike slugs + per-market titles/volumes live here.
  const pmItems: PmItem[] = []
  for (const e of pmEvents) {
    const markets = (e as { markets?: Array<Record<string, unknown>> }).markets ?? []
    for (const m of markets) {
      pmItems.push({
        slug: String(m.slug ?? ''),
        title: String(m.question ?? m.title ?? e.title),
        category: String(e.category ?? 'unknown'),
        volume: num(m.volume ?? e.volume),
        liquidity: num(e.liquidity),
        endDate: e.endDate,
      })
    }
    if (markets.length === 0) {
      pmItems.push({ slug: e.slug, title: e.title, category: String(e.category ?? 'unknown'), volume: num(e.volume), liquidity: num(e.liquidity), endDate: e.endDate })
    }
  }
  console.log(`census: ${pmEvents.length} PM US events → ${pmItems.length} markets`)

  const auditedTickers = new Set(CURATED_US_PAIRS.filter((p) => p.active).map((p) => p.kalshiTicker))

  const pmFamily = new Map<string, number[]>()
  const pmIndex = new Map<string, number[]>()
  pmItems.forEach((item, i) => {
    const fam =
      matchFamily('KXBTCD', item.slug) ?? matchFamily('KXETHD', item.slug) ?? matchFamily('KXFEDDECISION', item.slug)
    if (fam) {
      const arr = pmFamily.get(fam) ?? []
      arr.push(i)
      pmFamily.set(fam, arr)
    }
    for (const t of new Set(titleTokens(item.title))) {
      if (t.length < 4) continue
      const arr = pmIndex.get(t) ?? []
      arr.push(i)
      pmIndex.set(t, arr)
    }
  })

  const candidates: UniverseCandidate[] = []
  const claimedPm = new Set<number>()
  for (const k of kMarkets) {
    const series = kalshiSeriesOf(k.ticker)
    const kv = num(k.volume_fp)
    const koi = num(k.open_interest_fp)
    let pmIds: number[] = []
    let method: UniverseCandidate['method'] = 'title'
    const famPre = ['KXBTCD', 'KXETHD', 'KXFEDDECISION', 'KXFED'].find((pre) => series.startsWith(pre))
    if (famPre) {
      const famName = matchFamily(famPre, { KXBTCD: 'cpc-btc-above', KXETHD: 'cpceth-eth-above', KXFEDDECISION: 'rdc-usfed', KXFED: 'rdc-usfed' }[famPre])
      pmIds = famName ? (pmFamily.get(famName) ?? []) : []
      method = 'pattern'
    }
    if (pmIds.length === 0) {
      const hits = new Map<number, number>()
      for (const t of new Set(titleTokens(k.title))) {
        if (t.length < 4) continue
        for (const i of pmIndex.get(t) ?? []) hits.set(i, (hits.get(i) ?? 0) + 1)
      }
      pmIds = [...hits.entries()].sort((a, b) => b[1] - a[1]).map(([i]) => i)
    }
    pmIds = pmIds.filter((i) => universeMarketsMatch(k.ticker, k.title, pmItems[i]!.slug, pmItems[i]!.title))
    for (const i of pmIds) {
      if (claimedPm.has(i)) continue
      const item = pmItems[i]
      claimedPm.add(i)
      candidates.push({
        kalshiTicker: k.ticker,
        kalshiTitle: k.title,
        kalshiSeries: series,
        pmSlug: item.slug,
        pmTitle: item.title,
        category: item.category,
        method,
        kalshiVolume: Math.round(kv),
        kalshiOpenInterest: Math.round(koi),
        pmVolume: Math.round(item.volume),
        pmLiquidity: Math.round(item.liquidity),
        kalshiCloseTime: k.close_time,
        pmEndDate: item.endDate,
        alreadyAudited: auditedTickers.has(k.ticker),
      })
    }
  }

  console.log(`census: enriching ${candidates.length} matched markets with PM US BBO…`)
  const bboResults = await pm.getMarketBbos(candidates.map((c) => c.pmSlug))
  const bboBySlug = new Map(bboResults.map((r) => [r.slug, r]))
  let pmBboFailed = 0
  for (const c of candidates) {
    const result = bboBySlug.get(c.pmSlug)
    const bbo = result?.bbo
    if (!bbo) {
      pmBboFailed += 1
      continue
    }
    c.pmSharesTraded = Math.round(num(bbo.sharesTraded))
    c.pmOpenInterest = Math.round(num(bbo.openInterest))
    c.pmBidDepth = bbo.bidDepth
    c.pmAskDepth = bbo.askDepth
    c.pmBidShares = num(bbo.bidShares)
    c.pmAskShares = num(bbo.askShares)
    c.pmBestBid = num(bbo.bestBid?.value)
    c.pmBestAsk = num(bbo.bestAsk?.value)
    c.pmBboState = bbo.state
  }
  const pmBboEnriched = candidates.length - pmBboFailed
  console.log(`census: PM BBO enriched=${pmBboEnriched} failed=${pmBboFailed}`)

  const byTier: Record<'S' | 'A' | 'B' | 'C', UniverseCandidate[]> = { S: [], A: [], B: [], C: [] }
  for (const c of candidates) byTier[tierCandidate(c)].push(c)
  const tierVolume = (c: UniverseCandidate): number => Math.min(c.kalshiVolume, c.pmVolume > 0 ? c.pmVolume : (c.pmSharesTraded ?? 0))
  for (const t of ['S', 'A', 'B', 'C'] as const) byTier[t].sort((a, b) => tierVolume(b) - tierVolume(a))
  const ptDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
  const dir = path.join(ROOT, 'docs', 'universe')
  mkdirSync(dir, { recursive: true })
  const jsonPath = path.join(dir, `arb-universe-${ptDate}.json`)
  writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        counts: { kalshiOpen: kMarkets.length, series: CENSUS_SERIES.length, pmOpenEvents: pmEvents.length, pmMarkets: pmItems.length, candidates: candidates.length, pmBboEnriched, pmBboFailed },
        byTier: Object.fromEntries(Object.entries(byTier).map(([t, v]) => [t, v.length])),
        candidates,
      },
      null,
      2,
    ),
  )

  const row = (c: UniverseCandidate) =>
    `| ${c.category} | ${c.kalshiTicker} | ${c.pmSlug} | ${c.kalshiVolume} | ${c.pmSharesTraded ?? '—'} | ${c.pmBidShares ?? '—'}/${c.pmAskShares ?? '—'} | ${c.pmBidDepth ?? '—'}/${c.pmAskDepth ?? '—'} | ${c.alreadyAudited ? '✓' : ''} |`
  const section = (title: string, list: UniverseCandidate[], cap: number) =>
    [`## ${title} (${list.length})`, '', '| Category | Kalshi | PM slug | K contracts | PM contracts | PM bid/ask shares | PM bid/ask levels | Audited |', '|---|---|---|---:|---:|---:|---:|---|', ...list.slice(0, cap).map(row), '']
  const md = [
    `# Arb universe census — ${ptDate}`,
    '',
    `Kalshi open markets: **${kMarkets.length}** across ${CENSUS_SERIES.length} targeted series · PM US open events: **${pmEvents.length}** → markets: **${pmItems.length}** · matched candidates: **${candidates.length}**`,
    '',
    `PM BBO enrichment: **${pmBboEnriched}** succeeded · **${pmBboFailed}** failed. PM list endpoints report no executed dollar volume, so tiers use lifetime contracts traded as a **$1 payout-notional proxy**, with current top-of-book shares/levels shown separately.`,
    '',
    `Tiers on the weaker side — S=${byTier.S.length} (≥50k contracts) · A=${byTier.A.length} (≥10k) · B=${byTier.B.length} (≥1k) · C=${byTier.C.length} (listed-only/thin)`,
    '',
    ...section('Tier S', byTier.S, 80),
    ...section('Tier A', byTier.A, 60),
    ...section('Tier B', byTier.B, 40),
    '',
    '_Full data: arb-universe-' + ptDate + '.json. Census ≠ audit — live trading still requires the verbatim resolutionAudit per market (AGENTS.md doctrines)._',
    '',
  ].join('\n')
  const mdPath = path.join(dir, `arb-universe-${ptDate}.md`)
  writeFileSync(mdPath, md)

  console.log(`census: candidates=${candidates.length} tiers S=${byTier.S.length} A=${byTier.A.length} B=${byTier.B.length} C=${byTier.C.length}`)
  console.log(`census: ${jsonPath}`)
  console.log(`census: ${mdPath}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
