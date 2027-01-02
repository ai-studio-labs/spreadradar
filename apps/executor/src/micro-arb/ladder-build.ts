import { readFile, stat } from 'node:fs/promises'
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3'
import type { CuratedUsPairEntry } from '@spreadradar/domain'
import { buildBtcDailyUsPairs, buildBtcHourlyUsPairs, buildEthHourlyUsPairs } from '@spreadradar/domain'
import { localDateIso, microArbPairClosesAt, selectSessionPairs } from './session.js'

/**
 * Auto-ladder builder (v0.88) — the automated form of the morning pair-loading ritual.
 *
 * Why this exists: the window's pair set used to come ONLY from the hand-curated
 * CURATED_US_PAIRS list, refreshed each morning by an agent-run ritual. When that ritual
 * slipped (2026-12-25: the 12:44 PM PT cloud run tripwired on an empty ladder and the whole
 * window died in one second) the window was lost even though both venues were sitting there
 * with fully-listed, perfectly auditable ladders. This module lets the cloud entrypoint build
 * the window's pairs itself, minutes before trading, under the EXACT same doctrine as the
 * manual ritual:
 *
 *   - expected settlement wording is built from the strike number ALONE and compared
 *     verbatim against both venues' live API responses — the audit scripts' templates
 *     (scripts/audit-btc-ladder.ts, scripts/audit-btc-hourly-ladder.ts) ported 1:1. A wording
 *     drift or status mismatch is a dropped strike and a loud receipt line, never a trade;
 *   - failing strikes are dropped and recorded (the manual ritual's "shrink the band until
 *     PASS"), so a lazy edge strike can never sink an otherwise-good ladder;
 *   - every built entry carries a substantive resolutionAudit naming this module as auditor,
 *     and entries are shaped by the domain's BTC/ETH pair builders — identical
 *     eventKey/ticker/slug conventions to the curated list;
 *   - if too little passes the audit floor, the build is NOT ok and the cloud tripwire still
 *     retires the run — automation widens WHERE pairs come from, never WHETHER they were
 *     audited. The anchor rule (operator-ratified 2026-12-25, "yes lets do it then"): EITHER a
 *     daily near-money core (≥10 above strikes) OR at least TWO hourlies each carrying a real
 *     core — one thin hourly alone never arms a window, and hourlies are explicitly inside the
 *     approved BTC window, so a settled daily must not block them on late/manual starts.
 *
 * Read-only against the venues: keyless GETs only, same endpoints as the audit scripts.
 */

const KALSHI_API = 'https://external-api.kalshi.com/trade-api/v2'
const PM_US_GATEWAY = 'https://gateway.polymarket.us'
const KRAKEN_TICKER_URL = 'https://api.kraken.com/0/public/Ticker'

/** Recorded on every built entry's resolutionAudit so receipts name the automated auditor. */
export const AUTO_LADDER_AUDITOR =
  'auto-ladder-builder (executor-session; verbatim BTC/ETH settlement templates; expected wording built from ' +
  'the strike and settlement alone; live keyless venue reads)'

/** Same band shape as the manual ritual: daily ±$3k on the 250 grid; hourly ±$1k on the 100 grid
 *  (the hourly band is the one that traded on 2026-12-24, 21 strikes — thin hourly books make
 *  far strikes dead weight). Edges round UP so the band always spans slightly more than ±band. */
export const DAILY_BAND_USD = 3000
export const DAILY_GRID_USD = 250
export const HOURLY_BAND_USD = 1000
export const HOURLY_GRID_USD = 100
export const ETH_HOURLY_BAND_USD = 20
export const ETH_HOURLY_GRID_USD = 5

export type LadderUnderlying = 'BTC' | 'ETH'

const UNDERLYING = {
  BTC: {
    kalshiSeries: 'KXBTCD', assetName: 'Bitcoin', kalshiIndex: 'BRTI', pmIndex: 'BRTI',
    pmEventPrefix: 'btc-above-hr', pmMarketPrefix: 'cpc', band: HOURLY_BAND_USD, grid: HOURLY_GRID_USD,
    krakenPair: 'XBTUSD', krakenResult: 'XXBTZUSD', minHourlyCore: 10,
  },
  ETH: {
    kalshiSeries: 'KXETHD', assetName: 'Ethereum', kalshiIndex: 'ERTI', pmIndex: 'ETHUSD_RTI',
    pmEventPrefix: 'eth-above-hr', pmMarketPrefix: 'cpceth', band: ETH_HOURLY_BAND_USD, grid: ETH_HOURLY_GRID_USD,
    krakenPair: 'ETHUSD', krakenResult: 'XETHZUSD', minHourlyCore: 5,
  },
} as const

/** EST settlement hours probed for the extended window (4 PM = the ladder that traded 2026-12-24;
 *  6/7/8 PM = the rest of the approved window). */
export const DEFAULT_HOURS = [16, 18, 19, 20] as const

/** Floors: below this the run is not worth trading (cloud tripwire uses the same 25 default). */
export const DEFAULT_MIN_ENTRIES = 25
/** The daily ladder is the window's anchor — it must carry a real near-money core. */
export const DEFAULT_MIN_DAILY_ABOVE = 10
/** A built pair needs at least this much life left or it can't survive file-load validation. */
export const MIN_TRADABLE_REMAINING_MS = 3 * 60_000

const HTTP_TIMEOUT_MS = 15_000

function cents(n: number): string {
  return String(Math.round(n * 100) / 100)
}

/** Round UP to the grid so the band includes the first strike at-or-beyond the edge. */
function gridCeil(n: number, grid: number): number {
  return Math.ceil(n / grid) * grid
}

export interface DailyNaming {
  /** e.g. '26DEC2617' — the 17 = 5 PM EST settlement slot. */
  kalshiSuffix: string
  closeTime: string
  dateLabel: string
}

export function dailyNaming(dateIso: string): DailyNaming {
  const d = new Date(`${dateIso}T12:00:00Z`)
  const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })
  const day = d.getUTCDate()
  const year = d.getUTCFullYear()
  const yy = String(year).slice(2)
  const mmm = mon.toUpperCase()
  const dd = String(day).padStart(2, '0')
  return {
    kalshiSuffix: `${yy}${mmm}${dd}17`,
    closeTime: `${dateIso}T22:00:00Z`,
    dateLabel: `${mon} ${day}, ${year}`,
  }
}

export interface HourlyNaming {
  kalshiSuffix: string
  closeTime: string
  pmUsEventSlug: string
  hourLabel: string
  dateLabel: string
  hour12: number
  ampm: 'AM' | 'PM'
}

export function hourlyNaming(dateIso: string, hour: number, underlying: LadderUnderlying = 'BTC'): HourlyNaming {
  const daily = dailyNaming(dateIso)
  // EST is UTC-5 in December; the PM US slug embeds the UTC settlement instant, with date rollover.
  const utcHour = hour + 5
  const utcDate = new Date(`${dateIso}T12:00:00Z`)
  utcDate.setUTCDate(utcDate.getUTCDate() + (utcHour >= 24 ? 1 : 0))
  const closeTime = `${utcDate.toISOString().slice(0, 10)}T${String(utcHour % 24).padStart(2, '0')}:00:00Z`
  const hour12 = hour % 12 === 0 ? 12 : hour % 12
  const ampm = hour < 12 ? ('AM' as const) : ('PM' as const)
  return {
    kalshiSuffix: `${daily.kalshiSuffix.slice(0, 7)}${String(hour).padStart(2, '0')}`,
    closeTime,
    pmUsEventSlug: `${UNDERLYING[underlying].pmEventPrefix}-${closeTime.slice(0, 10)}-${String(utcHour % 24).padStart(2, '0')}00z`,
    hourLabel: `${hour12}:00 ${ampm} EST`,
    dateLabel: daily.dateLabel,
    hour12,
    ampm,
  }
}

export function dailyBand(spot: number): { aboveStrikes: number[]; rangeStarts: number[] } {
  const min = gridCeil(spot - DAILY_BAND_USD, DAILY_GRID_USD)
  const max = gridCeil(spot + DAILY_BAND_USD, DAILY_GRID_USD)
  const aboveStrikes: number[] = []
  for (let s = min; s <= max; s += DAILY_GRID_USD) aboveStrikes.push(s)
  const rangeStarts: number[] = []
  for (let s = min; s <= max - DAILY_GRID_USD; s += DAILY_GRID_USD) rangeStarts.push(s)
  return { aboveStrikes, rangeStarts }
}

export function hourlyBand(spot: number, underlying: LadderUnderlying = 'BTC'): number[] {
  const spec = UNDERLYING[underlying]
  const min = gridCeil(spot - spec.band, spec.grid)
  const max = gridCeil(spot + spec.band, spec.grid)
  const strikes: number[] = []
  for (let s = min; s <= max; s += spec.grid) strikes.push(s)
  return strikes
}

export interface HourlyWindow {
  /** Ladder date (EST settlement day) this hourly belongs to. */
  dateIso: string
  /** EST settlement hour (0-23). */
  hour: number
  closeTime: string
}

/** Kalshi's BTC daily occupies the 5 PM EST settlement slot (suffix …17, close 22:00Z) — the
 *  hourly audits would pass it as a "17:00 hourly" and arm a duplicate book under hourly
 *  eventKeys. It is always probed via buildDailyLadder instead; discovery skips the slot. */
export const DAILY_SLOT_HOUR = 17

/** All 23 hourly settlement slots of a ladder date (the daily slot excluded), UTC rollover included. */
export function hourlyWindowsForDate(dateIso: string): HourlyWindow[] {
  const windows: HourlyWindow[] = []
  for (let hour = 0; hour < 24; hour++) {
    if (hour === DAILY_SLOT_HOUR) continue
    windows.push({ dateIso, hour, closeTime: hourlyNaming(dateIso, hour).closeTime })
  }
  return windows
}

/**
 * Continuous-mode discovery (v0.90): the hourly ladders that can matter from `now` — closing
 * within the horizon but not already expired. Scans PT-today AND PT-tomorrow (post-midnight-PT
 * slots belong to tomorrow's dateIso). Kalshi decides which suffixes exist: windows for slots
 * the venue hasn't listed fail their audit in the probe rounds and are recorded, never traded.
 * Verified 2026-12-26: suffixes run past the 4–8 PM ET block (21/22/23 = 9/10/11 PM ET exist,
 * PM US lists the matching events) — so this must not assume the flagship's four hours.
 */
export function upcomingHourlyWindows(now: Date = new Date(), horizonHours = 5): HourlyWindow[] {
  const dateIso = localDateIso(now)
  const next = new Date(`${dateIso}T12:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  const minClose = now.getTime() + 2 * 60_000
  const maxClose = now.getTime() + horizonHours * 3_600_000
  return [...hourlyWindowsForDate(dateIso), ...hourlyWindowsForDate(next.toISOString().slice(0, 10))]
    .filter((w) => {
      const t = Date.parse(w.closeTime)
      return t > minClose && t <= maxClose
    })
    .sort((a, b) => Date.parse(a.closeTime) - Date.parse(b.closeTime))
}

/** The venue reads a build needs. Injectable in tests; `liveLadderVenueFetch` is the real one. */
export interface LadderVenueFetch {
  spotUsd(underlying?: LadderUnderlying): Promise<number>
  /** The Kalshi market object, or null when the ticker 404s / the read fails. */
  kalshiMarket(ticker: string): Promise<Record<string, unknown> | null>
  /** Every market on a PM US event (empty when the event is unlisted or the gateway degrades). */
  pmUsEventMarkets(eventSlug: string): Promise<Array<Record<string, unknown>>>
}

async function getJson(url: string): Promise<unknown> {
  const r = await fetch(url, { signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
  if (!r.ok) throw new Error(`${r.status} for ${url}`)
  return r.json()
}

/**
 * The real keyless fetch. One instance carries a per-event PM US cache with the scripts' gentle
 * retry (hammering the gateway per strike returns degraded empty shells) — so callers that want
 * fresh answers across probe rounds build a NEW instance per round (hourlies activate lazily;
 * a cached "not listed yet" must not survive into the next round).
 */
export function liveLadderVenueFetch(): LadderVenueFetch {
  const pmCache = new Map<string, Promise<Array<Record<string, unknown>>>>()
  return {
    spotUsd: async (underlying = 'BTC') => {
      const spec = UNDERLYING[underlying]
      const j = (await getJson(`${KRAKEN_TICKER_URL}?pair=${spec.krakenPair}`)) as {
        result?: Record<string, { c?: [string, ...unknown[]] }>
      }
      const price = Number(j?.result?.[spec.krakenResult]?.c?.[0])
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error(`Kraken ${underlying} spot unreadable: ${JSON.stringify(j).slice(0, 160)}`)
      }
      return price
    },
    kalshiMarket: async (ticker) => {
      try {
        const j = (await getJson(`${KALSHI_API}/markets/${encodeURIComponent(ticker)}`)) as {
          market?: Record<string, unknown>
        }
        return j.market ?? null
      } catch {
        return null
      }
    },
    pmUsEventMarkets: (eventSlug) => {
      let cached = pmCache.get(eventSlug)
      if (!cached) {
        cached = (async () => {
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const j = (await getJson(`${PM_US_GATEWAY}/v1/events?slug=${encodeURIComponent(eventSlug)}`)) as {
                events?: Array<{ markets?: Array<Record<string, unknown>> }>
              }
              const markets = j.events?.[0]?.markets ?? []
              if (markets.length > 0) return markets
            } catch {
              // gateway hiccup — the scripts' backoff and retry
            }
            await new Promise((s) => setTimeout(s, 400 * (attempt + 1)))
          }
          return []
        })()
        pmCache.set(eventSlug, cached)
      }
      return cached
    },
  }
}

type VenueMarket = Record<string, unknown> | null

function kalshiStatusFailure(tag: string, k: VenueMarket): string | null {
  if (k && k.status !== 'active') {
    return `${tag}: Kalshi status expected active | actual ${JSON.stringify(k.status)}`
  }
  return null
}

function closeTimeFailure(tag: string, k: VenueMarket, closeTime: string): string | null {
  if (k && k.close_time !== closeTime) {
    return `${tag}: Kalshi close_time expected ${closeTime} | actual ${JSON.stringify(k.close_time)}`
  }
  return null
}

function pmOutcomesFailure(tag: string, p: VenueMarket): string | null {
  const outcomes = p?.outcomes
  if (!(outcomes === '["Yes","No"]' || JSON.stringify(outcomes) === '["Yes","No"]')) {
    return `${tag}: PM US outcomes expected ["Yes","No"] | actual ${JSON.stringify(outcomes)}`
  }
  return null
}

function pmOpenFailure(tag: string, p: VenueMarket): string | null {
  if (!(p && p.active === true && p.closed === false)) {
    return `${tag}: PM US expected active and not closed | actual ${JSON.stringify({ active: p?.active, closed: p?.closed })}`
  }
  return null
}

function pmTickFailure(tag: string, p: VenueMarket): string | null {
  if (p && p.orderPriceMinTickSize !== 0.01) {
    return `${tag}: PM US tick expected 0.01 | actual ${JSON.stringify(p.orderPriceMinTickSize)}`
  }
  return null
}

/**
 * Verbatim port of audit-btc-ladder.ts checkAbove. Returns [] only when every check passes.
 * `k`/`p` null (market missing) is itself the failure — never traded on a guess.
 */
export function checkDailyAbove(k: VenueMarket, p: VenueMarket, n: DailyNaming, dateIso: string, strike: number): string[] {
  const tag = `ABOVE ${strike}`
  if (!k) return [`${tag}: Kalshi market KXBTCD-${n.kalshiSuffix}-T${cents(strike - 0.01)} not found`]
  if (!p) return [`${tag}: PM US market cpc-btc-above-day-${dateIso}-${strike} not found`]
  const failures: string[] = []
  for (const f of [kalshiStatusFailure(tag, k), closeTimeFailure(tag, k, n.closeTime)]) if (f) failures.push(f)
  const kRules =
    `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) ` +
    `before 5 PM EST is above ${cents(strike - 0.01)} at 5 PM EST on ${n.dateLabel}, then the market resolves to Yes.`
  if (k.rules_primary !== kRules) {
    failures.push(`${tag}: Kalshi rules_primary expected "${kRules}" | actual ${JSON.stringify(k.rules_primary)}`)
  }
  if (!String(k.rules_secondary ?? '').includes('60 RTI prices')) {
    failures.push(`${tag}: Kalshi rules_secondary mentions 60 RTI prices | actual ${JSON.stringify(String(k.rules_secondary ?? '').slice(0, 120))}`)
  }
  for (const f of [pmOutcomesFailure(tag, p), pmOpenFailure(tag, p)]) if (f) failures.push(f)
  const desc = String(p.description ?? '')
  if (!desc.includes(`at or above $${strike.toLocaleString('en-US')}`)) {
    failures.push(`${tag}: PM US desc "at or above $${strike.toLocaleString('en-US')}" | actual ${desc.slice(0, 140)}`)
  }
  if (!desc.includes('60 BRTI prices')) failures.push(`${tag}: PM US desc mentions 60 BRTI prices | actual ${desc.slice(0, 140)}`)
  if (!desc.includes('simple average')) failures.push(`${tag}: PM US desc mentions simple average | actual ${desc.slice(0, 140)}`)
  for (const f of [pmTickFailure(tag, p)]) if (f) failures.push(f)
  return failures
}

/**
 * Verbatim port of audit-btc-ladder.ts checkRange. NOTE: the script's range audit is lighter than
 * its above audit (no PM active/closed check, no BRTI wording checks) — ported as-is on purpose;
 * the scripts are the audited source of truth and PASSed every loaded day.
 */
export function checkDailyRange(k: VenueMarket, p: VenueMarket, n: DailyNaming, dateIso: string, start: number): string[] {
  const tag = `RANGE ${start}`
  // Integer-cent math: 46000 + 249.99 drifts in floats; 4_600_000 + 24_999 does not.
  const upper = String((Math.round(start * 100) + 24999) / 100)
  const kTicker = `KXBTC-${n.kalshiSuffix}-B${cents((Math.round(start * 100) + 12500) / 100)}`
  if (!k) return [`${tag}: Kalshi market ${kTicker} not found`]
  if (!p) return [`${tag}: PM US market cpc-btc-range-day-${dateIso}-${start} not found`]
  const failures: string[] = []
  for (const f of [kalshiStatusFailure(tag, k), closeTimeFailure(tag, k, n.closeTime)]) if (f) failures.push(f)
  const kRules =
    `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) ` +
    `before 5 PM EST is between ${start}-${upper} at 5 PM EST on ${n.dateLabel}, then the market resolves to Yes.`
  if (k.rules_primary !== kRules) {
    failures.push(`${tag}: Kalshi rules_primary expected "${kRules}" | actual ${JSON.stringify(k.rules_primary)}`)
  }
  for (const f of [pmOutcomesFailure(tag, p)]) if (f) failures.push(f)
  const desc = String(p.description ?? '')
  const upperComma = Number(upper).toLocaleString('en-US')
  if (!desc.includes(`between $${start.toLocaleString('en-US')} and $${upperComma}, inclusive of both bounds`)) {
    failures.push(
      `${tag}: PM US desc range bounds $${start.toLocaleString('en-US')}–${upperComma} inclusive | actual ${desc.slice(0, 160)}`,
    )
  }
  for (const f of [pmTickFailure(tag, p)]) if (f) failures.push(f)
  return failures
}

/** Verbatim port of audit-btc-hourly-ladder.ts checkAbove (hourly settlement convention). */
export function checkHourlyAbove(
  k: VenueMarket,
  p: VenueMarket,
  n: HourlyNaming,
  strike: number,
  underlying: LadderUnderlying = 'BTC',
): string[] {
  const spec = UNDERLYING[underlying]
  const tag = `ABOVE ${strike}`
  if (!k) return [`${tag}: Kalshi market ${spec.kalshiSeries}-${n.kalshiSuffix}-T${cents(strike - 0.01)} not found`]
  if (!p) return [`${tag}: PM US market ${spec.pmMarketPrefix}-${n.pmUsEventSlug}-${strike} not found`]
  const failures: string[] = []
  for (const f of [kalshiStatusFailure(tag, k), closeTimeFailure(tag, k, n.closeTime)]) if (f) failures.push(f)
  const kRules =
    `If the simple average of the sixty seconds of CF Benchmarks' ${spec.assetName} Real-Time Index (${spec.kalshiIndex}) ` +
    `before ${n.hour12} ${n.ampm} EST is above ${cents(strike - 0.01)} at ${n.hour12} ${n.ampm} EST on ${n.dateLabel}, ` +
    `then the market resolves to Yes.`
  if (k.rules_primary !== kRules) {
    failures.push(`${tag}: Kalshi rules_primary expected "${kRules}" | actual ${JSON.stringify(k.rules_primary)}`)
  }
  if (!String(k.rules_secondary ?? '').includes('60 RTI prices')) {
    failures.push(`${tag}: Kalshi rules_secondary mentions 60 RTI prices | actual ${JSON.stringify(String(k.rules_secondary ?? '').slice(0, 120))}`)
  }
  for (const f of [pmOutcomesFailure(tag, p), pmOpenFailure(tag, p)]) if (f) failures.push(f)
  const desc = String(p.description ?? '')
  if (!desc.includes(`at or above $${strike.toLocaleString('en-US')}`)) {
    failures.push(`${tag}: PM US desc "at or above $${strike.toLocaleString('en-US')}" | actual ${desc.slice(0, 140)}`)
  }
  if (!desc.includes(`60 ${spec.pmIndex} prices`)) failures.push(`${tag}: PM US desc mentions 60 ${spec.pmIndex} prices | actual ${desc.slice(0, 140)}`)
  if (!desc.includes('simple average')) failures.push(`${tag}: PM US desc mentions simple average | actual ${desc.slice(0, 140)}`)
  for (const f of [pmTickFailure(tag, p)]) if (f) failures.push(f)
  return failures
}

export interface LadderBuildResult {
  entries: CuratedUsPairEntry[]
  /** Strikes where BOTH venues' markets existed (the audit scripts' "checked" semantics). */
  checked: number
  /** Per-strike failures — every dropped strike, with the reason. Empty = full PASS. */
  failures: string[]
  passedAboveStrikes: number[]
  passedRangeStarts: number[]
  closeTime: string
}

export async function buildDailyLadder(
  dateIso: string,
  spot: number,
  fetch: LadderVenueFetch,
  now: Date = new Date(),
): Promise<LadderBuildResult> {
  const n = dailyNaming(dateIso)
  const band = dailyBand(spot)
  const [pmAbove, pmRange] = await Promise.all([
    fetch.pmUsEventMarkets(`btc-above-day-${dateIso}`),
    fetch.pmUsEventMarkets(`btc-range-day-${dateIso}`),
  ])
  const passedAbove: number[] = []
  const passedRange: number[] = []
  const failures: string[] = []
  let checked = 0
  for (const strike of band.aboveStrikes) {
    const k = await fetch.kalshiMarket(`KXBTCD-${n.kalshiSuffix}-T${cents(strike - 0.01)}`)
    const p = (pmAbove.find((m) => m.slug === `cpc-btc-above-day-${dateIso}-${strike}`) as VenueMarket) ?? null
    if (k && p) checked += 1
    const f = checkDailyAbove(k, p, n, dateIso, strike)
    if (f.length === 0) passedAbove.push(strike)
    else failures.push(...f)
  }
  for (const start of band.rangeStarts) {
    const kTicker = `KXBTC-${n.kalshiSuffix}-B${cents((Math.round(start * 100) + 12500) / 100)}`
    const k = await fetch.kalshiMarket(kTicker)
    const p = (pmRange.find((m) => m.slug === `cpc-btc-range-day-${dateIso}-${start}`) as VenueMarket) ?? null
    if (k && p) checked += 1
    const f = checkDailyRange(k, p, n, dateIso, start)
    if (f.length === 0) passedRange.push(start)
    else failures.push(...f)
  }
  if (passedAbove.length === 0 && passedRange.length === 0) {
    return { entries: [], checked, failures, passedAboveStrikes: [], passedRangeStarts: [], closeTime: n.closeTime }
  }
  const entries = buildBtcDailyUsPairs({
    dateIso,
    kalshiEventSuffix: n.kalshiSuffix,
    dateLabel: n.dateLabel,
    closeTime: n.closeTime,
    auditedAt: now.toISOString(),
    auditor: AUTO_LADDER_AUDITOR,
    aboveStrikes: passedAbove,
    rangeStarts: passedRange,
  })
  return { entries, checked, failures, passedAboveStrikes: passedAbove, passedRangeStarts: passedRange, closeTime: n.closeTime }
}

export async function buildHourlyLadder(
  dateIso: string,
  hour: number,
  spot: number,
  fetch: LadderVenueFetch,
  now: Date = new Date(),
  underlying: LadderUnderlying = 'BTC',
): Promise<LadderBuildResult> {
  const spec = UNDERLYING[underlying]
  const n = hourlyNaming(dateIso, hour, underlying)
  const pmMarkets = await fetch.pmUsEventMarkets(n.pmUsEventSlug)
  const passed: number[] = []
  const failures: string[] = []
  let checked = 0
  for (const strike of hourlyBand(spot, underlying)) {
    const k = await fetch.kalshiMarket(`${spec.kalshiSeries}-${n.kalshiSuffix}-T${cents(strike - 0.01)}`)
    const p = (pmMarkets.find((m) => m.slug === `${spec.pmMarketPrefix}-${n.pmUsEventSlug}-${strike}`) as VenueMarket) ?? null
    if (k && p) checked += 1
    const f = checkHourlyAbove(k, p, n, strike, underlying)
    if (f.length === 0) passed.push(strike)
    else failures.push(...f)
  }
  if (passed.length === 0) {
    return { entries: [], checked, failures, passedAboveStrikes: [], passedRangeStarts: [], closeTime: n.closeTime }
  }
  const pairSpec = {
    dateIso,
    kalshiEventSuffix: n.kalshiSuffix,
    pmUsEventSlug: n.pmUsEventSlug,
    closeTime: n.closeTime,
    hourLabel: n.hourLabel,
    dateLabel: n.dateLabel,
    auditedAt: now.toISOString(),
    auditor: AUTO_LADDER_AUDITOR,
    aboveStrikes: passed,
  }
  const entries = underlying === 'ETH' ? buildEthHourlyUsPairs(pairSpec) : buildBtcHourlyUsPairs(pairSpec)
  return { entries, checked, failures, passedAboveStrikes: passed, passedRangeStarts: [], closeTime: n.closeTime }
}

export interface LadderRoundReceipt {
  round: number
  kind: 'daily' | `hourly-${number}`
  /** Set when the hourly belongs to a different ladder date than the receipt (UTC rollover). */
  dateIso?: string
  spotUsd: number
  checked: number
  armed: number
  failures: string[]
}

export interface LadderBuildReceipt {
  schemaVersion: 1
  builtBy: 'auto-ladder-builder'
  underlying: LadderUnderlying
  ladderDate: string
  minEntries: number
  minDailyAbove: number
  /** Which anchor satisfied the floor: the daily core, or 1–2 real hourly cores. */
  anchor?: 'daily' | 'hourly-1x' | 'hourly-2x'
  rounds: LadderRoundReceipt[]
  entries: string[]
  ok: boolean
  reason?: string
}

export interface AutoBuildResult {
  ok: boolean
  entries: CuratedUsPairEntry[]
  receipt: LadderBuildReceipt
  reason?: string
}

const DEFAULT_PROBE_ROUNDS = 3
const DEFAULT_PROBE_INTERVAL_MS = 5 * 60_000

/**
 * Builds the full window ladder: daily anchor + the 4/6/7/8 PM ET hourlies. Hourly venues list
 * lazily near the window, so the probe re-runs (a fresh live fetch per round — a cached "not
 * listed yet" must not survive) until every hour is armed or the rounds run out. Worst-case added
 * latency is (probeRounds-1) × probeIntervalMs — by design the window is 4.5h, so 10 minutes of
 * probing is an acceptable price for never again losing a window to a missed morning ritual.
 */
export async function autoBuildWindowLadder(opts: {
  underlying?: LadderUnderlying
  now?: Date
  ladderDate?: string
  /** Legacy explicit hours (paired with ladderDate) — tests and the flagship. */
  hours?: readonly number[]
  /** Continuous mode: explicit windows override discovery. */
  windows?: readonly HourlyWindow[]
  /** Continuous mode (hourly tasks): ONE real hourly anchors a window, not two. */
  allowSingleHourly?: boolean
  probeRounds?: number
  probeIntervalMs?: number
  minEntries?: number
  minDailyAbove?: number
  /** Injected in tests; absent → a FRESH live fetch per round. */
  fetch?: LadderVenueFetch
  sleep?: (ms: number) => Promise<void>
  log?: (line: string) => void
} = {}): Promise<AutoBuildResult> {
  const underlying = opts.underlying ?? 'BTC'
  const now = opts.now ?? new Date()
  const ladderDate = opts.ladderDate ?? localDateIso(now)
  // Probe set: explicit hours (legacy), explicit windows, or discovery over the live
  // neighborhood. Each window carries its own dateIso — post-midnight-PT slots belong to
  // tomorrow's ladder date.
  const windows: HourlyWindow[] =
    opts.windows !== undefined
      ? [...opts.windows]
      : opts.hours !== undefined
        ? opts.hours.map((hour) => ({ dateIso: ladderDate, hour, closeTime: hourlyNaming(ladderDate, hour, underlying).closeTime }))
        : upcomingHourlyWindows(now).map((w) => ({ ...w, closeTime: hourlyNaming(w.dateIso, w.hour, underlying).closeTime }))
  const probeRounds = opts.probeRounds ?? DEFAULT_PROBE_ROUNDS
  const probeIntervalMs = opts.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
  const minEntries = opts.minEntries ?? DEFAULT_MIN_ENTRIES
  const minDailyAbove = opts.minDailyAbove ?? DEFAULT_MIN_DAILY_ABOVE
  const anchorHourlies = underlying === 'ETH' || opts.allowSingleHourly ? 1 : 2
  const log = opts.log ?? ((): void => {})
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  // When the caller injects one fetch it is reused across rounds (tests drive it); live runs get
  // a fresh instance per round so PM "not listed yet" caches cannot go stale.
  const fetchFor = (round: number): LadderVenueFetch => opts.fetch ?? liveLadderVenueFetch()

  const receipt: LadderBuildReceipt = {
    schemaVersion: 1,
    builtBy: 'auto-ladder-builder',
    underlying,
    ladderDate,
    minEntries,
    minDailyAbove,
    rounds: [],
    entries: [],
    ok: false,
  }
  const fail = (reason: string): AutoBuildResult => {
    receipt.reason = reason
    return { ok: false, entries: [], receipt, reason }
  }

  let daily: LadderBuildResult | undefined
  const hourlies = new Map<string, LadderBuildResult>()
  const windowKey = (w: HourlyWindow): string => `${w.dateIso}T${String(w.hour).padStart(2, '0')}`
  for (let round = 0; round < probeRounds; round++) {
    if (round > 0) await sleep(probeIntervalMs)
    const fetch = fetchFor(round)
    const spot = await fetch.spotUsd(underlying)
    if (underlying === 'BTC' && (!daily || daily.passedAboveStrikes.length < minDailyAbove)) {
      daily = await buildDailyLadder(ladderDate, spot, fetch, now)
      receipt.rounds.push({
        round,
        kind: 'daily',
        spotUsd: spot,
        checked: daily.checked,
        armed: daily.entries.length,
        failures: daily.failures,
      })
      log(
        `round ${round}: daily ${daily.entries.length} pair(s) armed (${daily.passedAboveStrikes.length} above + ` +
          `${daily.passedRangeStarts.length} range) at spot $${spot.toLocaleString('en-US')} — ${daily.failures.length} failure line(s)`,
      )
    }
    for (const window of windows) {
      const key = windowKey(window)
      if (hourlies.has(key)) continue
      const h = await buildHourlyLadder(window.dateIso, window.hour, spot, fetch, now, underlying)
      receipt.rounds.push({
        round,
        kind: `hourly-${window.hour}`,
        dateIso: window.dateIso,
        spotUsd: spot,
        checked: h.checked,
        armed: h.entries.length,
        failures: h.failures,
      })
      if (h.entries.length > 0) {
        hourlies.set(key, h)
        log(`round ${round}: hourly ${window.dateIso} ${window.hour}:00 ET armed ${h.entries.length} pair(s)`)
      } else {
        log(`round ${round}: hourly ${window.dateIso} ${window.hour}:00 ET NOT armed — ${h.failures.length} failure line(s)`)
      }
    }
    if ((underlying === 'ETH' || (daily?.passedAboveStrikes.length ?? 0) >= minDailyAbove) && windows.every((w) => hourlies.has(windowKey(w)))) break
  }

  if (underlying === 'BTC' && !daily) return fail('no probe round ran')
  const armedHourlies = [...hourlies.values()]
  // Anchor rule (operator 2026-12-25; hourly tasks relaxed 2026-12-26): the daily core anchors a
  // normal window; without it, N hourlies each carrying a real core anchor it instead — one thin
  // hourly only when the caller explicitly allows it (continuous hourly tasks).
  const dailyCoreOk = underlying === 'BTC' && (daily?.passedAboveStrikes.length ?? 0) >= minDailyAbove
  const minHourlyCore = UNDERLYING[underlying].minHourlyCore
  const hourlyAnchors = armedHourlies.filter((h) => h.passedAboveStrikes.length >= minHourlyCore).length
  if (!dailyCoreOk && hourlyAnchors < anchorHourlies) {
    return fail(
      `no anchor: ${underlying === 'BTC' ? `daily above-core ${daily?.passedAboveStrikes.length ?? 0} < ${minDailyAbove} and ` : ''}only ` +
        `${hourlyAnchors} ${underlying} hourly ladder(s) with a ${minHourlyCore}+ core (needs ${anchorHourlies}) — refusing to trade`,
    )
  }
  // A pair that expires before the runner can act is dead weight that KILLS the whole file at
  // load time (selectSessionPairs refuses closed pairs) — drop anything with under
  // MIN_TRADABLE_REMAINING_MS of life left (probes can outlast a ladder that closes mid-build;
  // seen live 2026-12-26: a round-2 build armed an hourly that had closed two minutes earlier).
  const minCloseMs = now.getTime() + MIN_TRADABLE_REMAINING_MS
  const entriesAll = [...(daily?.entries ?? []), ...armedHourlies.flatMap((h) => h.entries)]
  const entries = entriesAll.filter((e) => Date.parse(microArbPairClosesAt(e)) > minCloseMs)
  if (entries.length < entriesAll.length) {
    log(`dropped ${entriesAll.length - entries.length} pair(s) with under ${MIN_TRADABLE_REMAINING_MS / 60_000} min left to trade`)
  }
  // A single-hourly window legitimately carries just one ~21-pair band — scale the floor down
  // for that mode; the daily/2-hourly windows keep the full anti-half-load floor.
  const effectiveMinEntries = underlying === 'ETH' ? Math.min(minEntries, 9) : opts.allowSingleHourly ? Math.min(minEntries, 10) : minEntries
  if (entries.length < effectiveMinEntries) {
    return fail(`${entries.length} audited pair(s) < floor ${effectiveMinEntries} — refusing to trade`)
  }
  receipt.anchor = dailyCoreOk ? 'daily' : anchorHourlies === 1 ? 'hourly-1x' : 'hourly-2x'
  receipt.entries = entries.map((e) => e.eventKey)
  receipt.ok = true
  log(`OK: ${entries.length} pair(s) armed (anchor ${receipt.anchor})`)
  return { ok: true, entries, receipt }
}

/** Dedup merge for cloud-entry: static (hand-curated) entries win on eventKey collision. */
export function mergeAutoLadderEntries(
  staticEntries: CuratedUsPairEntry[],
  autoEntries: CuratedUsPairEntry[],
): CuratedUsPairEntry[] {
  const seen = new Set(staticEntries.map((e) => e.eventKey))
  return [...staticEntries, ...autoEntries.filter((e) => !seen.has(e.eventKey))]
}

/** Auto-built pair sets are only trustworthy minutes after the audit ran. */
export const AUTO_LADDER_FILE_TTL_MS = 15 * 60_000

/**
 * Persistent daily breaker (v0.90): sum `attemptPnlUsd` across every live ledger this calendar
 * day already uploaded to the runs bucket, so each new task starts with the day's realized P&L
 * and the $15 breaker means the DAY, not the task. Best-effort: unreadable files are skipped,
 * never fatal — a fresh day with no receipts reads 0.
 */
export async function fetchDayRealizedPnl(
  bucket: string,
  ladderDate: string,
  s3: { send(cmd: unknown): Promise<unknown> },
  listObjects: (prefix: string) => Promise<Array<{ Key?: string }>> = async (prefix) => {
    const res = (await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1000 }))) as {
      Contents?: Array<{ Key?: string }>
    }
    return res.Contents ?? []
  },
  readObject: (key: string) => Promise<string> = async (key) => {
    const res = (await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))) as {
      Body?: { transformToString(): Promise<string> }
    }
    return res.Body?.transformToString() ?? ''
  },
): Promise<number> {
  const keys = (await listObjects(`runs/${ladderDate}/`))
    .map((o) => o.Key)
    .filter((k): k is string => typeof k === 'string' && k.endsWith('micro-arb-live-ledger.jsonl'))
  let total = 0
  for (const key of keys) {
    try {
      const body = await readObject(key)
      for (const line of body.split('\n')) {
        if (!line.includes('"arb_attempt_end"')) continue
        const row = JSON.parse(line) as { kind?: string; attemptPnlUsd?: number }
        if (row.kind === 'arb_attempt_end' && Number.isFinite(row.attemptPnlUsd)) {
          total += row.attemptPnlUsd!
        }
      }
    } catch {
      // A unreadable receipt never blocks the day total — the breaker errs toward trading.
    }
  }
  return Math.round(total * 10_000) / 10_000
}

/**
 * Loads and re-validates an auto-ladder file for the runner. Freshness (mtime inside the TTL),
 * JSON shape, and EVERY live gate (non-sports, not-closed, YES-side Kalshi) via selectSessionPairs
 * against the file's own entries — a stale or degraded file throws and the caller falls back.
 */
export async function loadAutoLadderFile(
  file: string,
  opts: { live: boolean; now?: Date; statFile?: (p: string) => Promise<{ mtimeMs: number }>; read?: (p: string) => Promise<string> },
): Promise<{ entries: CuratedUsPairEntry[]; builtAt: string; tripwire: string }> {
  const now = opts.now ?? new Date()
  const statFile = opts.statFile ?? ((p: string) => stat(p))
  const read = opts.read ?? ((p: string) => readFile(p, 'utf8'))
  const { mtimeMs } = await statFile(file)
  if (now.getTime() - mtimeMs > AUTO_LADDER_FILE_TTL_MS) {
    throw new Error(`auto-ladder file is stale (${Math.round((now.getTime() - mtimeMs) / 60_000)} min old)`)
  }
  const parsed = JSON.parse(await read(file)) as {
    builtAt?: unknown
    tripwire?: unknown
    entries?: unknown
  }
  if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    throw new Error('auto-ladder file has no entries')
  }
  for (const e of parsed.entries as Array<Record<string, unknown>>) {
    if (typeof e?.eventKey !== 'string' || typeof e?.kalshiTicker !== 'string' || typeof e?.polymarketUsSlug !== 'string') {
      throw new Error(`auto-ladder entry missing eventKey/kalshiTicker/polymarketUsSlug: ${JSON.stringify(e).slice(0, 120)}`)
    }
  }
  const entries = parsed.entries as CuratedUsPairEntry[]
  const validated = selectSessionPairs(
    { eventKeys: entries.map((e) => e.eventKey) },
    { live: opts.live, now, pairs: entries },
  )
  return { entries: validated, builtAt: String(parsed.builtAt ?? ''), tripwire: String(parsed.tripwire ?? 'auto-built') }
}
