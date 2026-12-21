#!/usr/bin/env npx tsx
/**
 * Daily BTC 5pm ET ladder auditor (Kalshi KXBTCD/KXBTC × PM US btc-above/btc-range-day).
 *
 * For every strike in the requested band, reads BOTH venues live (keyless) and checks the
 * settlement wording against templates built from the strike number ALONE — never from an
 * exchange's answer. Expected text is formatted from the strike so a typo in the script shows
 * as a line-level diff (lesson from 2026-12-21: wrong expected text produced false failures).
 *
 * Usage:
 *   npx tsx scripts/audit-btc-ladder.ts --date 2026-12-22 \
 *     --above-min 42750 --above-max 47500 --range-min 42750 --range-max 47250
 *
 * Read-only. Exit 0 only when every strike passes.
 */
const args = process.argv.slice(2)
function arg(flag: string, fallback: string): string {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
}
const DATE = arg('--date', new Date().toISOString().slice(0, 10))
const ABOVE_MIN = Number(arg('--above-min', '0'))
const ABOVE_MAX = Number(arg('--above-max', '0'))
const RANGE_MIN = Number(arg('--range-min', '0'))
const RANGE_MAX = Number(arg('--range-max', '0'))

const KALSHI = 'https://external-api.kalshi.com/trade-api/v2'
const GATEWAY = 'https://gateway.polymarket.us'
const GRID = 250

const d = new Date(`${DATE}T12:00:00Z`)
const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
const day = d.getUTCDate()
const year = d.getUTCFullYear()
const dateLabel = `${mon} ${day}, ${year}`
const yy = String(year).slice(2)
const mmm = mon.toUpperCase()
const dd = String(day).padStart(2, '0')
const KALSHI_SUFFIX = `${yy}${mmm}${dd}17`
const closeTime = `${DATE}T22:00:00Z`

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
  if (!cond) failures.push(`${label}: expected ${expected} | actual ${JSON.stringify(actual)}`)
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
  // Market slugs carry a cpc-/cpceth- prefix; the EVENT slug does not (btc-above-day-..., btc-range-day-...).
  const eventSlug = slug.slice(0, slug.lastIndexOf('-')).replace(/^cpc(eth)?-/, '')
  const markets = await pmUsEventMarkets(eventSlug)
  return markets.find((m: any) => m.slug === slug) ?? null
}

async function checkAbove(strike: number): Promise<void> {
  const tag = `ABOVE ${strike}`
  const kTicker = `KXBTCD-${KALSHI_SUFFIX}-T${cents(strike - 0.01)}`
  const pSlug = `cpc-btc-above-day-${DATE}-${strike}`
  const k = await kalshiMarket(kTicker)
  expect(k !== null, tag, `Kalshi market ${kTicker} to exist`, 'not found')
  const p = await pmUsMarket(pSlug)
  expect(p !== null, tag, `PM US market ${pSlug} to exist`, 'not found')
  if (!k || !p) return
  checked += 1
  expect(k.status === 'active', tag, 'Kalshi status active', k.status)
  expect(k.close_time === closeTime, tag, `Kalshi close_time ${closeTime}`, k.close_time)
  const kRules = `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 5 PM EST is above ${cents(strike - 0.01)} at 5 PM EST on ${dateLabel}, then the market resolves to Yes.`
  expect(k.rules_primary === kRules, tag, `Kalshi rules_primary "${kRules}"`, k.rules_primary)
  expect(k.rules_secondary?.includes('60 RTI prices'), tag, 'Kalshi rules_secondary mentions 60 RTI prices', k.rules_secondary?.slice(0, 120))
  expect(p.outcomes === '["Yes","No"]' || JSON.stringify(p.outcomes) === '["Yes","No"]', tag, 'PM US outcomes ["Yes","No"]', p.outcomes)
  expect(p.active === true && p.closed === false, tag, 'PM US active and not closed', { active: p.active, closed: p.closed })
  const desc: string = p.description ?? ''
  expect(desc.includes(`at or above $${strike.toLocaleString('en-US')}`), tag, `PM US desc "at or above $${strike.toLocaleString('en-US')}"`, desc.slice(0, 140))
  expect(desc.includes('60 BRTI prices'), tag, 'PM US desc mentions 60 BRTI prices', desc.slice(0, 140))
  expect(desc.includes('simple average'), tag, 'PM US desc mentions simple average', desc.slice(0, 140))
  expect(p.orderPriceMinTickSize === 0.01, tag, 'PM US tick 0.01', p.orderPriceMinTickSize)
}

async function checkRange(start: number): Promise<void> {
  const tag = `RANGE ${start}`
  // Integer-cent math: 46000 + 249.99 drifts in floats; 4_600_000 + 24_999 does not.
  const upper = String((Math.round(start * 100) + 24999) / 100)
  const kTicker = `KXBTC-${KALSHI_SUFFIX}-B${cents((Math.round(start * 100) + 12500) / 100)}`
  const pSlug = `cpc-btc-range-day-${DATE}-${start}`
  const k = await kalshiMarket(kTicker)
  expect(k !== null, tag, `Kalshi market ${kTicker} to exist`, 'not found')
  const p = await pmUsMarket(pSlug)
  expect(p !== null, tag, `PM US market ${pSlug} to exist`, 'not found')
  if (!k || !p) return
  checked += 1
  expect(k.status === 'active', tag, 'Kalshi status active', k.status)
  expect(k.close_time === closeTime, tag, `Kalshi close_time ${closeTime}`, k.close_time)
  const kRules = `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) before 5 PM EST is between ${start}-${upper} at 5 PM EST on ${dateLabel}, then the market resolves to Yes.`
  expect(k.rules_primary === kRules, tag, `Kalshi rules_primary "${kRules}"`, k.rules_primary)
  expect(p.outcomes === '["Yes","No"]' || JSON.stringify(p.outcomes) === '["Yes","No"]', tag, 'PM US outcomes ["Yes","No"]', p.outcomes)
  const desc: string = p.description ?? ''
  const upperComma = Number(upper).toLocaleString('en-US')
  expect(
    desc.includes(`between $${start.toLocaleString('en-US')} and $${upperComma}, inclusive of both bounds`),
    tag,
    `PM US desc range bounds $${start.toLocaleString('en-US')}–$${upperComma} inclusive`,
    desc.slice(0, 160),
  )
  expect(p.orderPriceMinTickSize === 0.01, tag, 'PM US tick 0.01', p.orderPriceMinTickSize)
}

async function main(): Promise<void> {
  console.log(`Auditing ${DATE} (Kalshi suffix ${KALSHI_SUFFIX}, close ${closeTime})`)
  const jobs: Array<() => Promise<void>> = []
  for (let s = ABOVE_MIN; ABOVE_MAX && s <= ABOVE_MAX; s += GRID) jobs.push(() => checkAbove(s))
  for (let s = RANGE_MIN; RANGE_MAX && s <= RANGE_MAX; s += GRID) jobs.push(() => checkRange(s))
  if (jobs.length === 0) {
    console.error('Nothing to audit — pass --above-min/--above-max/--range-min/--range-max.')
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
