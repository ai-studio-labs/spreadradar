#!/usr/bin/env npx tsx
/**
 * Hourly BTC ladder auditor (Kalshi KXBTCD × PM US btc-above-hr) — ABOVE strikes only.
 *
 * Same doctrine as audit-btc-ladder.ts: expected wording is built from the strike number and the
 * hour ALONE — never from an exchange's answer — so a template typo shows as a line-level diff.
 * The hourly settlement convention was verified verbatim on the settled 10pm ET pair
 * (2026-12-23): 60 BRTI prices in the last minute before the hour, simple average, cent rounding;
 * Kalshi "above X−0.01" ⟺ PM US "at or above $X (exactly equal settles Yes)".
 *
 * Usage:
 *   npx tsx scripts/audit-btc-hourly-ladder.ts --date 2026-12-24 --hour 18 --min 44000 --max 50000
 *   npx tsx scripts/audit-btc-hourly-ladder.ts --date 2026-12-23 --hour 22 --min 42300 --max 45200 --allow-settled
 *
 * --hour is the EST settlement hour (18/19/20 for the 6/7/8 PM ET hourlies; any 0-23 works).
 * --allow-settled relaxes the active/not-closed checks (for dry-runs against settled markets).
 * Read-only. Exit 0 only when every strike passes.
 */
const args = process.argv.slice(2)
function arg(flag: string, fallback: string): string {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const DATE = arg('--date', new Date().toISOString().slice(0, 10))
const HOUR = Number(arg('--hour', ''))
const MIN = Number(arg('--min', '0'))
const MAX = Number(arg('--max', '0'))
const ALLOW_SETTLED = args.includes('--allow-settled')

if (!Number.isInteger(HOUR) || HOUR < 0 || HOUR > 23) {
  console.error('Pass --hour <0-23> (EST settlement hour, e.g. 18/19/20 for 6/7/8 PM ET).')
  process.exit(2)
}

const KALSHI = 'https://external-api.kalshi.com/trade-api/v2'
const GATEWAY = 'https://gateway.polymarket.us'
const GRID = 100

// EST is UTC-5 in December (settlement dates are all inside the winter rule). Kalshi's event
// suffix embeds the EST clock hour; the PM US slug embeds the UTC settlement instant.
const utcHour = HOUR + 5
const utcDate = new Date(`${DATE}T12:00:00Z`)
utcDate.setUTCDate(utcDate.getUTCDate() + (utcHour >= 24 ? 1 : 0))
const closeTime = `${utcDate.toISOString().slice(0, 10)}T${String(utcHour % 24).padStart(2, '0')}:00:00Z`

const d = new Date(`${DATE}T12:00:00Z`)
const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
const day = d.getUTCDate()
const year = d.getUTCFullYear()
const dateLabel = `${mon} ${day}, ${year}`
const yy = String(year).slice(2)
const mmm = mon.toUpperCase()
const dd = String(day).padStart(2, '0')
const KALSHI_SUFFIX = `${yy}${mmm}${dd}${String(HOUR).padStart(2, '0')}`
const PM_US_EVENT_SLUG = `btc-above-hr-${closeTime.slice(0, 10)}-${String(utcHour % 24).padStart(2, '0')}00z`

const hour12 = HOUR % 12 === 0 ? 12 : HOUR % 12
const ampm = HOUR < 12 ? 'AM' : 'PM'

const failures: string[] = []
let checked = 0

function cents(n: number): string {
  return String(Math.round(n * 100) / 100)
}

async function j(url: string): Promise<any> {
  const r = await fetch(url)
  if (!r.ok) throw new Error(`${r.status} for ${url}`)
  return r.json()
}

function expect(cond: boolean, label: string, expected: string, actual: unknown): void {
  if (!cond) failures.push(`${label}: expected ${expected} | actual: ${JSON.stringify(actual)}`)
}

async function kalshiMarket(ticker: string): Promise<any | null> {
  try {
    const r = await j(`${KALSHI}/markets/${encodeURIComponent(ticker)}`)
    return r.market ?? null
  } catch {
    return null
  }
}

const eventCache = new Map<string, Promise<any[]>>()
/** Fetch an event's markets ONCE (cached) — hammering the gateway per strike returns degraded empty shells. */
function pmUsEventMarkets(eventSlug: string): Promise<any[]> {
  let cached = eventCache.get(eventSlug)
  if (!cached) {
    cached = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await j(`${GATEWAY}/v1/events?slug=${encodeURIComponent(eventSlug)}`)
        const markets = r.events?.[0]?.markets ?? []
        if (markets.length > 0) return markets
        await new Promise((s) => setTimeout(s, 400 * (attempt + 1)))
      }
      return []
    })()
    eventCache.set(eventSlug, cached)
  }
  return cached
}

async function pmUsMarket(slug: string): Promise<any | null> {
  const markets = await pmUsEventMarkets(PM_US_EVENT_SLUG)
  return markets.find((m: any) => m.slug === slug) ?? null
}

async function checkAbove(strike: number): Promise<void> {
  const tag = `ABOVE ${strike}`
  const kTicker = `KXBTCD-${KALSHI_SUFFIX}-T${cents(strike - 0.01)}`
  const pSlug = `cpc-${PM_US_EVENT_SLUG}-${strike}`
  const k = await kalshiMarket(kTicker)
  expect(k !== null, tag, `Kalshi market ${kTicker} to exist`, 'not found')
  const p = await pmUsMarket(pSlug)
  expect(p !== null, tag, `PM US market ${pSlug} to exist`, 'not found')
  if (!k || !p) return
  checked += 1
  if (!ALLOW_SETTLED) expect(k.status === 'active', tag, 'Kalshi status active', k.status)
  expect(k.close_time === closeTime, tag, `Kalshi close_time ${closeTime}`, k.close_time)
  const kRules =
    `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) ` +
    `before ${hour12} ${ampm} EST is above ${cents(strike - 0.01)} at ${hour12} ${ampm} EST on ${dateLabel}, ` +
    `then the market resolves to Yes.`
  expect(k.rules_primary === kRules, tag, `Kalshi rules_primary "${kRules}"`, k.rules_primary)
  expect(k.rules_secondary?.includes('60 RTI prices'), tag, 'Kalshi rules_secondary mentions 60 RTI prices', k.rules_secondary?.slice(0, 120))
  expect(p.outcomes === '["Yes","No"]' || JSON.stringify(p.outcomes) === '["Yes","No"]', tag, 'PM US outcomes ["Yes","No"]', p.outcomes)
  if (!ALLOW_SETTLED) expect(p.active === true && p.closed === false, tag, 'PM US active and not closed', { active: p.active, closed: p.closed })
  const desc: string = p.description ?? ''
  expect(desc.includes(`at or above $${strike.toLocaleString('en-US')}`), tag, `PM US desc "at or above $${strike.toLocaleString('en-US')}"`, desc.slice(0, 140))
  expect(desc.includes('60 BRTI prices'), tag, 'PM US desc mentions 60 BRTI prices', desc.slice(0, 140))
  expect(desc.includes('simple average'), tag, 'PM US desc mentions simple average', desc.slice(0, 140))
  expect(p.orderPriceMinTickSize === 0.01, tag, 'PM US tick 0.01', p.orderPriceMinTickSize)
}

async function main(): Promise<void> {
  console.log(`Auditing hourly ${DATE} ${HOUR}:00 EST (Kalshi suffix ${KALSHI_SUFFIX}, close ${closeTime}, PM US ${PM_US_EVENT_SLUG})`)
  const jobs: Array<() => Promise<void>> = []
  for (let s = MIN; MAX && s <= MAX; s += GRID) jobs.push(() => checkAbove(s))
  if (jobs.length === 0) {
    console.error('Nothing to audit — pass --min/--max.')
    process.exit(2)
  }
  for (const job of jobs) await job()
  console.log(`\nChecked ${checked} strikes. ${failures.length === 0 ? 'PASS — all wording exact.' : `FAIL — ${failures.length} problem(s):`}`)
  for (const f of failures) console.log(`  ✗ ${f}`)
  process.exit(failures.length === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('audit failed:', e instanceof Error ? e.message : e)
  process.exit(2)
})
