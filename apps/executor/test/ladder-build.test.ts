import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  autoBuildWindowLadder,
  buildDailyLadder,
  buildHourlyLadder,
  fetchDayRealizedPnl,
  hourlyWindowsForDate,
  upcomingHourlyWindows,
  checkDailyAbove,
  checkDailyRange,
  checkHourlyAbove,
  dailyBand,
  dailyNaming,
  hourlyBand,
  hourlyNaming,
  loadAutoLadderFile,
  mergeAutoLadderEntries,
  AUTO_LADDER_FILE_TTL_MS,
  type LadderVenueFetch,
} from '../src/micro-arb/ladder-build.js'
import { planUploads } from '../src/micro-arb/cloud-entry.js'

const DATE = '2026-12-26'
const SPOT = 49863
const N = dailyNaming(DATE)

/** Independent fixture constructors — wording spelled out here, not imported from the module. */
function kDailyAbove(strike: number) {
  return {
    ticker: `KXBTCD-${N.kalshiSuffix}-T${strike - 0.01}`,
    status: 'active',
    close_time: N.closeTime,
    rules_primary:
      `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) ` +
      `before 5 PM EST is above ${strike - 0.01} at 5 PM EST on ${N.dateLabel}, then the market resolves to Yes.`,
    rules_secondary: 'Resolves per the 60 RTI prices published in the final minute before settlement.',
  }
}

function pDailyAbove(strike: number) {
  return {
    slug: `cpc-btc-above-day-${DATE}-${strike}`,
    outcomes: ['Yes', 'No'],
    active: true,
    closed: false,
    description:
      `Resolves Yes if the simple average of the 60 BRTI prices in the last minute is at or above ` +
      `$${strike.toLocaleString('en-US')} at 5 PM EST on ${N.dateLabel}.`,
    orderPriceMinTickSize: 0.01,
  }
}

function kDailyRange(start: number) {
  const upper = String((Math.round(start * 100) + 24999) / 100)
  return {
    ticker: `KXBTC-${N.kalshiSuffix}-B${(Math.round(start * 100) + 12500) / 100}`,
    status: 'active',
    close_time: N.closeTime,
    rules_primary:
      `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) ` +
      `before 5 PM EST is between ${start}-${upper} at 5 PM EST on ${N.dateLabel}, then the market resolves to Yes.`,
    rules_secondary: null,
  }
}

function pDailyRange(start: number) {
  const upperComma = ((Math.round(start * 100) + 24999) / 100).toLocaleString('en-US')
  return {
    slug: `cpc-btc-range-day-${DATE}-${start}`,
    outcomes: ['Yes', 'No'],
    active: true,
    closed: false,
    description:
      `Resolves Yes if the BRTI simple average settles between $${start.toLocaleString('en-US')} and ` +
      `$${upperComma}, inclusive of both bounds.`,
    orderPriceMinTickSize: 0.01,
  }
}

function hourlyFixtures(dateIso: string, hour: number, spot: number) {
  const n = hourlyNaming(dateIso, hour)
  const kalshi = new Map<string, Record<string, unknown>>()
  const pm: Array<Record<string, unknown>> = []
  for (const strike of hourlyBand(spot)) {
    kalshi.set(`KXBTCD-${n.kalshiSuffix}-T${strike - 0.01}`, {
      ticker: `KXBTCD-${n.kalshiSuffix}-T${strike - 0.01}`,
      status: 'active',
      close_time: n.closeTime,
      rules_primary:
        `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) ` +
        `before ${n.hour12} ${n.ampm} EST is above ${strike - 0.01} at ${n.hour12} ${n.ampm} EST on ${n.dateLabel}, ` +
        `then the market resolves to Yes.`,
      rules_secondary: 'Resolves per the 60 RTI prices published in the final minute before settlement.',
    })
    pm.push({
      slug: `cpc-${n.pmUsEventSlug}-${strike}`,
      outcomes: ['Yes', 'No'],
      active: true,
      closed: false,
      description:
        `Resolves Yes if the simple average of the 60 BRTI prices in the last minute is at or above ` +
        `$${strike.toLocaleString('en-US')} at ${n.hourLabel} on ${n.dateLabel}.`,
      orderPriceMinTickSize: 0.01,
    })
  }
  return { n, kalshi, pm }
}

function ethHourlyFixtures(dateIso: string, hour: number, spot: number) {
  const n = hourlyNaming(dateIso, hour, 'ETH')
  const kalshi = new Map<string, Record<string, unknown>>()
  const pm: Array<Record<string, unknown>> = []
  for (const strike of hourlyBand(spot, 'ETH')) {
    kalshi.set(`KXETHD-${n.kalshiSuffix}-T${strike - 0.01}`, {
      ticker: `KXETHD-${n.kalshiSuffix}-T${strike - 0.01}`,
      status: 'active',
      close_time: n.closeTime,
      rules_primary:
        `If the simple average of the sixty seconds of CF Benchmarks' Ethereum Real-Time Index (ERTI) ` +
        `before ${n.hour12} ${n.ampm} EST is above ${strike - 0.01} at ${n.hour12} ${n.ampm} EST on ${n.dateLabel}, ` +
        `then the market resolves to Yes.`,
      rules_secondary: 'Resolves per the 60 RTI prices published in the final minute before settlement.',
    })
    pm.push({
      slug: `cpceth-${n.pmUsEventSlug}-${strike}`,
      outcomes: ['Yes', 'No'],
      active: true,
      closed: false,
      description:
        `Resolves Yes if the simple average of the 60 ETHUSD_RTI prices in the last minute is at or above ` +
        `$${strike.toLocaleString('en-US')} at ${n.hourLabel} on ${n.dateLabel}.`,
      orderPriceMinTickSize: 0.01,
    })
  }
  return { n, kalshi, pm }
}

/** Full-pass fake fetch for the daily ladder at a spot (and optionally stateless hourly fixtures). */
function fullPassFetch(spot: number, hours: number[] = []): { fetch: LadderVenueFetch; kalshi: Map<string, Record<string, unknown>> } {
  const kalshi = new Map<string, Record<string, unknown>>()
  const pmEvents = new Map<string, Array<Record<string, unknown>>>()
  for (const s of dailyBand(spot).aboveStrikes) {
    kalshi.set(`KXBTCD-${N.kalshiSuffix}-T${s - 0.01}`, kDailyAbove(s))
  }
  for (const s of dailyBand(spot).rangeStarts) {
    kalshi.set(`KXBTC-${N.kalshiSuffix}-B${(Math.round(s * 100) + 12500) / 100}`, kDailyRange(s))
  }
  pmEvents.set(
    `btc-above-day-${DATE}`,
    dailyBand(spot).aboveStrikes.map(pDailyAbove),
  )
  pmEvents.set(
    `btc-range-day-${DATE}`,
    dailyBand(spot).rangeStarts.map(pDailyRange),
  )
  for (const hour of hours) {
    const h = hourlyFixtures(DATE, hour, spot)
    for (const [t, m] of h.kalshi) kalshi.set(t, m)
    pmEvents.set(h.n.pmUsEventSlug, h.pm)
  }
  return {
    kalshi,
    fetch: {
      spotUsd: async () => spot,
      kalshiMarket: async (t) => kalshi.get(t) ?? null,
      pmUsEventMarkets: async (slug) => pmEvents.get(slug) ?? [],
    },
  }
}

describe('bands and naming', () => {
  it('dailyBand spans spot ±$3k on the 250 grid, ranges one step shorter', () => {
    const { aboveStrikes, rangeStarts } = dailyBand(49863)
    expect(aboveStrikes).toHaveLength(25)
    expect(aboveStrikes[0]).toBe(47000)
    expect(aboveStrikes.at(-1)).toBe(53000)
    expect(rangeStarts).toHaveLength(24)
    expect(rangeStarts[0]).toBe(47000)
    expect(rangeStarts.at(-1)).toBe(52750)
  })

  it('hourlyBand spans spot ±$1k on the 100 grid (21 strikes)', () => {
    const strikes = hourlyBand(49863)
    expect(strikes).toHaveLength(21)
    expect(strikes[0]).toBe(48900)
    expect(strikes.at(-1)).toBe(50900)
  })

  it('dailyNaming builds the 5 PM EST settlement identity', () => {
    expect(N).toEqual({
      kalshiSuffix: '26DEC2617',
      closeTime: '2026-12-26T22:00:00Z',
      dateLabel: 'Dec 26, 2026',
    })
  })

  it('ETH uses a ±$20 nine-strike band and the cpceth hourly identity', () => {
    const strikes = hourlyBand(1563, 'ETH')
    expect(strikes).toEqual([1545, 1550, 1555, 1560, 1565, 1570, 1575, 1580, 1585])
    const n = hourlyNaming('2027-01-01', 18, 'ETH')
    expect(n.pmUsEventSlug).toBe('eth-above-hr-2027-01-01-2300z')
    expect(n.kalshiSuffix).toBe('27JAN0118')
  })

  it('hourlyNaming rolls the UTC date past midnight and labels 12-hour clock', () => {
    const h20 = hourlyNaming(DATE, 20)
    expect(h20.kalshiSuffix).toBe('26DEC2620')
    expect(h20.closeTime).toBe('2026-12-27T01:00:00Z')
    expect(h20.pmUsEventSlug).toBe('btc-above-hr-2026-12-27-0100z')
    expect(h20.hourLabel).toBe('8:00 PM EST')
    expect(h20.hour12).toBe(8)
    expect(h20.ampm).toBe('PM')
    const h16 = hourlyNaming(DATE, 16)
    expect(h16.closeTime).toBe('2026-12-26T21:00:00Z')
    expect(h16.pmUsEventSlug).toBe('btc-above-hr-2026-12-26-2100z')
    expect(h16.hour12).toBe(4)
  })
})

describe('checkDailyAbove — verbatim audit template', () => {
  const strike = 50000
  const goodK = () => kDailyAbove(strike)
  const goodP = () => pDailyAbove(strike)

  it('passes the clean fixture', () => {
    expect(checkDailyAbove(goodK(), goodP(), N, DATE, strike)).toEqual([])
  })

  it.each([
    ['initialized status', { status: 'initialized' }, null, /Kalshi status/],
    ['wrong close_time', { close_time: '2026-12-26T21:00:00Z' }, null, /close_time/],
    ['reworded rules_primary', { rules_primary: goodK().rules_primary.replace(' is above ', ' is at or above ') }, null, /rules_primary/],
    ['missing 60 RTI prices', { rules_secondary: 'nothing here' }, null, /rules_secondary/],
    ['wrong outcomes', null, { outcomes: ['Yes'] }, /outcomes/],
    ['PM closed', null, { closed: true }, /active and not closed/],
    ['desc missing level', null, { description: goodP().description.replace('at or above $50,000', 'above $50,000') }, /at or above \$50,000/],
    ['desc missing BRTI', null, { description: goodP().description.replace('60 BRTI prices', 'one print') }, /60 BRTI prices/],
    ['desc missing simple average', null, { description: goodP().description.replace('simple average', 'median') }, /simple average/],
    ['wrong tick', null, { orderPriceMinTickSize: 0.001 }, /tick/],
  ] as const)('fails on %s', (_label, kPatch, pPatch, pattern) => {
    const failures = checkDailyAbove({ ...goodK(), ...kPatch }, { ...goodP(), ...pPatch }, N, DATE, strike)
    expect(failures.length).toBeGreaterThan(0)
    expect(failures.join('\n')).toMatch(pattern)
  })

  it('missing markets are failures, never guesses', () => {
    expect(checkDailyAbove(null, goodP(), N, DATE, strike).join('\n')).toMatch(/not found/)
    expect(checkDailyAbove(goodK(), null, N, DATE, strike).join('\n')).toMatch(/not found/)
  })
})

describe('checkDailyRange — verbatim audit template', () => {
  const start = 47000
  const goodK = () => kDailyRange(start)
  const goodP = () => pDailyRange(start)

  it('passes the clean fixture', () => {
    expect(checkDailyRange(goodK(), goodP(), N, DATE, start)).toEqual([])
  })

  it('fails on wrong bounds and reworded rules', () => {
    expect(
      checkDailyRange({ ...goodK(), rules_primary: goodK().rules_primary.replace('between', 'from') }, goodP(), N, DATE, start).join('\n'),
    ).toMatch(/rules_primary/)
    expect(
      checkDailyRange(goodK(), { ...goodP(), description: goodP().description.replace('inclusive of both bounds', '') }, N, DATE, start).join('\n'),
    ).toMatch(/range bounds/)
  })

  it('ports the script faithfully: no PM active/closed gate on ranges', () => {
    // audit-btc-ladder.ts checkRange has no PM open check — the 1:1 port keeps it that way, locked here.
    expect(checkDailyRange(goodK(), { ...goodP(), closed: true }, N, DATE, start)).toEqual([])
  })
})

describe('checkHourlyAbove — verbatim audit template', () => {
  const strike = 50000
  const n = hourlyNaming(DATE, 18)
  const goodK = () => ({
    ticker: `KXBTCD-${n.kalshiSuffix}-T${strike - 0.01}`,
    status: 'active',
    close_time: n.closeTime,
    rules_primary:
      `If the simple average of the sixty seconds of CF Benchmarks' Bitcoin Real-Time Index (BRTI) ` +
      `before ${n.hour12} ${n.ampm} EST is above ${strike - 0.01} at ${n.hour12} ${n.ampm} EST on ${n.dateLabel}, ` +
      `then the market resolves to Yes.`,
    rules_secondary: 'Resolves per the 60 RTI prices published in the final minute before settlement.',
  })
  const goodP = () => ({
    slug: `cpc-${n.pmUsEventSlug}-${strike}`,
    outcomes: ['Yes', 'No'],
    active: true,
    closed: false,
    description:
      `Resolves Yes if the simple average of the 60 BRTI prices in the last minute is at or above ` +
      `$${strike.toLocaleString('en-US')} at ${n.hourLabel} on ${n.dateLabel}.`,
    orderPriceMinTickSize: 0.01,
  })

  it('passes the clean fixture and enforces the hourly clock', () => {
    expect(checkHourlyAbove(goodK(), goodP(), n, strike)).toEqual([])
    const wrongHour = { ...goodK(), rules_primary: goodK().rules_primary.replace('6 PM EST', '7 PM EST') }
    expect(checkHourlyAbove(wrongHour, goodP(), n, strike).join('\n')).toMatch(/rules_primary/)
    const wrongClose = { ...goodK(), close_time: '2026-12-26T22:00:00Z' }
    expect(checkHourlyAbove(wrongClose, goodP(), n, strike).join('\n')).toMatch(/close_time/)
  })
})

describe('buildDailyLadder', () => {
  it('builds the full 49-pair ladder from a full-pass venue', async () => {
    const { fetch } = fullPassFetch(SPOT)
    const result = await buildDailyLadder(DATE, SPOT, fetch)
    expect(result.failures).toEqual([])
    expect(result.checked).toBe(49)
    expect(result.entries).toHaveLength(49)
    const above = result.entries.find((e) => e.eventKey === 'CRYPTO-BTC-ABOVE-50000-12-26-K-US')!
    expect(above.kalshiTicker).toBe('KXBTCD-26DEC2617-T49999.99')
    expect(above.polymarketUsSlug).toBe('cpc-btc-above-day-2026-12-26-50000')
    expect(above.expiresAt).toBe('2026-12-26T22:00:00Z')
    expect(above.resolutionAudit.audited).toBe(true)
    expect(above.resolutionAudit.auditor).toContain('auto-ladder-builder')
    const range = result.entries.find((e) => e.eventKey === 'CRYPTO-BTC-RANGE-47000-12-26-K-US')!
    expect(range.kalshiTicker).toBe('KXBTC-26DEC2617-B47125')
    expect(range.polymarketUsSlug).toBe('cpc-btc-range-day-2026-12-26-47000')
  })

  it('drops and records a failing strike instead of sinking the ladder', async () => {
    const { fetch, kalshi } = fullPassFetch(SPOT)
    kalshi.delete('KXBTCD-26DEC2617-T49999.99') // ABOVE 50000 goes missing on Kalshi
    const result = await buildDailyLadder(DATE, SPOT, fetch)
    expect(result.entries).toHaveLength(48)
    expect(result.failures.join('\n')).toMatch(/ABOVE 50000.*not found/)
  })

  it('returns nothing when the venues are dark', async () => {
    const dark: LadderVenueFetch = { spotUsd: async () => SPOT, kalshiMarket: async () => null, pmUsEventMarkets: async () => [] }
    const result = await buildDailyLadder(DATE, SPOT, dark)
    expect(result.entries).toHaveLength(0)
    expect(result.failures.length).toBeGreaterThan(0)
  })
})

describe('buildHourlyLadder', () => {
  it('builds an hourly ladder with the same entry conventions', async () => {
    const h = hourlyFixtures(DATE, 16, SPOT)
    const fetch: LadderVenueFetch = {
      spotUsd: async () => SPOT,
      kalshiMarket: async (t) => h.kalshi.get(t) ?? null,
      pmUsEventMarkets: async () => h.pm,
    }
    const result = await buildHourlyLadder(DATE, 16, SPOT, fetch)
    expect(result.failures).toEqual([])
    expect(result.entries).toHaveLength(21)
    const entry = result.entries.find((e) => e.eventKey === 'CRYPTO-BTC-ABOVE-HR16-50000-12-26-K-US')!
    expect(entry.kalshiTicker).toBe('KXBTCD-26DEC2616-T49999.99')
    expect(entry.polymarketUsSlug).toBe('cpc-btc-above-hr-2026-12-26-2100z-50000')
    expect(entry.closeTime).toBe('2026-12-26T21:00:00Z')
  })
})

describe('ETH hourly ladders', () => {
  it('audits ERTI/ETHUSD_RTI wording and anchors one nine-pair shadow window', async () => {
    const h = ethHourlyFixtures(DATE, 18, 1563)
    const fetch: LadderVenueFetch = {
      spotUsd: async (underlying) => underlying === 'ETH' ? 1563 : SPOT,
      kalshiMarket: async (t) => h.kalshi.get(t) ?? null,
      pmUsEventMarkets: async () => h.pm,
    }
    const built = await buildHourlyLadder(DATE, 18, 1563, fetch, new Date('2026-12-26T22:30:00Z'), 'ETH')
    expect(built.failures).toEqual([])
    expect(built.entries).toHaveLength(9)
    expect(built.entries[0]!.kalshiTicker).toBe('KXETHD-26DEC2618-T1544.99')
    expect(built.entries[0]!.polymarketUsSlug).toBe('cpceth-eth-above-hr-2026-12-26-2300z-1545')

    const result = await autoBuildWindowLadder({
      underlying: 'ETH',
      now: new Date('2026-12-26T14:30:00-08:00'),
      ladderDate: DATE,
      hours: [18],
      fetch,
      probeRounds: 1,
      sleep: () => Promise.resolve(),
    })
    expect(result.ok).toBe(true)
    expect(result.entries).toHaveLength(9)
    expect(result.receipt).toMatchObject({ underlying: 'ETH', anchor: 'hourly-1x' })
    expect(result.receipt.rounds.every((r) => r.kind === 'hourly-18')).toBe(true)
  })
})

describe('autoBuildWindowLadder', () => {
  const noSleep = () => Promise.resolve()

  it('arms daily + every hourly on a full-pass day, in one round', async () => {
    const { fetch } = fullPassFetch(SPOT, [16, 18, 19, 20])
    const result = await autoBuildWindowLadder({
      now: new Date('2026-12-26T12:44:00-08:00'),
      ladderDate: DATE,
      fetch,
      sleep: noSleep,
    })
    expect(result.ok).toBe(true)
    expect(result.entries).toHaveLength(49 + 4 * 21)
    expect(result.receipt.rounds).toHaveLength(5)
    expect(result.receipt.rounds.every((r) => r.round === 0)).toBe(true)
  })

  it('re-probes a lazily-listed hourly in a later round', async () => {
    const { fetch: baseFetch, kalshi } = fullPassFetch(SPOT, [16, 19, 20])
    const h18 = hourlyFixtures(DATE, 18, SPOT)
    for (const [t, m] of h18.kalshi) kalshi.set(t, m)
    let pm18Calls = 0
    const fetch: LadderVenueFetch = {
      spotUsd: baseFetch.spotUsd,
      kalshiMarket: (t) => baseFetch.kalshiMarket(t),
      pmUsEventMarkets: async (slug) => {
        if (slug === h18.n.pmUsEventSlug) {
          pm18Calls += 1
          return pm18Calls >= 2 ? h18.pm : []
        }
        return baseFetch.pmUsEventMarkets(slug)
      },
    }
    const result = await autoBuildWindowLadder({
      now: new Date('2026-12-26T12:44:00-08:00'),
      ladderDate: DATE,
      fetch,
      probeRounds: 2,
      probeIntervalMs: 0,
      sleep: noSleep,
    })
    expect(result.ok).toBe(true)
    expect(result.entries.some((e) => e.eventKey.includes('-HR18-'))).toBe(true)
    const h18Rounds = result.receipt.rounds.filter((r) => r.kind === 'hourly-18')
    expect(h18Rounds.map((r) => r.armed)).toEqual([0, 21])
  })

  it('refuses to trade when the venues are dark (the 2026-12-25 scenario)', async () => {
    const dark: LadderVenueFetch = { spotUsd: async () => SPOT, kalshiMarket: async () => null, pmUsEventMarkets: async () => [] }
    const result = await autoBuildWindowLadder({
      now: new Date('2026-12-26T12:44:00-08:00'),
      ladderDate: DATE,
      fetch: dark,
      probeRounds: 2,
      probeIntervalMs: 0,
      sleep: noSleep,
    })
    expect(result.ok).toBe(false)
    expect(result.entries).toHaveLength(0)
    expect(result.reason).toMatch(/no anchor/)
    expect(result.receipt.ok).toBe(false)
  })

  it('anchors on two real hourlies when the daily is settled (operator 2026-12-25)', async () => {
    const h18 = hourlyFixtures(DATE, 18, SPOT)
    const h19 = hourlyFixtures(DATE, 19, SPOT)
    const kalshi = new Map<string, Record<string, unknown>>([...h18.kalshi, ...h19.kalshi])
    const pmEvents = new Map<string, Array<Record<string, unknown>>>([
      [h18.n.pmUsEventSlug, h18.pm],
      [h19.n.pmUsEventSlug, h19.pm],
    ])
    const fetch: LadderVenueFetch = {
      spotUsd: async () => SPOT,
      kalshiMarket: async (t) => kalshi.get(t) ?? null,
      pmUsEventMarkets: async (slug) => pmEvents.get(slug) ?? [],
    }
    const result = await autoBuildWindowLadder({
      now: new Date('2026-12-26T14:30:00-08:00'), // 22:30Z — hour 18 still has 30 min of life
      ladderDate: DATE,
      hours: [18, 19],
      fetch,
      probeRounds: 1,
      probeIntervalMs: 0,
      sleep: noSleep,
    })
    expect(result.ok).toBe(true)
    expect(result.entries).toHaveLength(42)
    expect(result.receipt.anchor).toBe('hourly-2x')
  })

  it('still refuses with only one live hourly — a single thin hourly is not a window', async () => {
    const h18 = hourlyFixtures(DATE, 18, SPOT)
    const fetch: LadderVenueFetch = {
      spotUsd: async () => SPOT,
      kalshiMarket: async (t) => h18.kalshi.get(t) ?? null,
      pmUsEventMarkets: async (slug) => (slug === h18.n.pmUsEventSlug ? h18.pm : []),
    }
    const result = await autoBuildWindowLadder({
      now: new Date('2026-12-26T15:30:00-08:00'),
      ladderDate: DATE,
      fetch,
      probeRounds: 1,
      probeIntervalMs: 0,
      sleep: noSleep,
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/no anchor/)
  })

  it('still arms the window when hourlies never list (daily-only day)', async () => {
    const { fetch } = fullPassFetch(SPOT)
    const result = await autoBuildWindowLadder({
      now: new Date('2026-12-26T12:44:00-08:00'),
      ladderDate: DATE,
      fetch,
      probeRounds: 2,
      probeIntervalMs: 0,
      sleep: noSleep,
    })
    expect(result.ok).toBe(true)
    expect(result.entries).toHaveLength(49)
    expect(result.receipt.rounds.filter((r) => r.kind !== 'daily').every((r) => r.armed === 0)).toBe(true)
  })

  it('refuses when the daily above-core is below the floor', async () => {
    const { fetch, kalshi } = fullPassFetch(SPOT)
    // Knock out every daily ABOVE strike except nine — the near-money core must survive.
    for (const s of dailyBand(SPOT).aboveStrikes.slice(0, 16)) {
      kalshi.delete(`KXBTCD-${N.kalshiSuffix}-T${s - 0.01}`)
    }
    const result = await autoBuildWindowLadder({
      now: new Date('2026-12-26T12:44:00-08:00'),
      ladderDate: DATE,
      fetch,
      probeRounds: 1,
      probeIntervalMs: 0,
      sleep: noSleep,
    })
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/above-core/)
  })
})

describe('mergeAutoLadderEntries', () => {
  it('dedups by eventKey with the curated entry winning', () => {
    const mk = (key: string, tag: string) =>
      ({ eventKey: key, notes: tag }) as unknown as import('@spreadradar/domain').CuratedUsPairEntry
    const merged = mergeAutoLadderEntries([mk('A', 'static-A'), mk('B', 'static-B')], [mk('B', 'auto-B'), mk('C', 'auto-C')])
    expect(merged.map((e) => e.eventKey)).toEqual(['A', 'B', 'C'])
    expect(merged.find((e) => e.eventKey === 'B')!.notes).toBe('static-B')
  })
})

describe('loadAutoLadderFile', () => {
  const FUTURE_CLOSE = '2099-01-01T22:00:00Z'
  const entry = (key: string) => ({
    eventKey: key,
    legVenue: 'kalshi',
    kalshiTicker: `KXTEST-${key}`,
    kalshiSide: 'YES',
    polymarketUsSlug: `cpc-${key}`,
    polymarketUsLeague: 'crypto',
    polymarketUsYesLabel: 'Yes',
    resolutionSource: 'fixture',
    closeTime: FUTURE_CLOSE,
    resolutionAudit: { audited: true, auditor: 'fixture', auditedAt: '2026-12-25', notes: 'fixture' },
    notes: 'fixture',
    active: true,
  })

  it('loads a fresh file and re-validates every entry through the live gates', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ladder-build-'))
    try {
      const file = path.join(dir, 'auto-ladder-2099-01-01.json')
      await writeFile(file, JSON.stringify({ builtAt: '2099-01-01T12:44:00Z', tripwire: 'auto-built', entries: [entry('A'), entry('B')] }))
      // Real clock for freshness (mtime just landed); the 2099 closeTimes keep the pairs open.
      const loaded = await loadAutoLadderFile(file, { live: true })
      expect(loaded.entries.map((e) => e.eventKey)).toEqual(['A', 'B'])
      expect(loaded.tripwire).toBe('auto-built')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('throws on a stale file', async () => {
    const staleStat = async () => ({ mtimeMs: Date.now() - AUTO_LADDER_FILE_TTL_MS - 1000 })
    await expect(loadAutoLadderFile('/x.json', { live: false, statFile: staleStat, read: async () => '{}' })).rejects.toThrow(/stale/)
  })

  it('throws on degraded entries', async () => {
    const freshStat = async () => ({ mtimeMs: Date.now() })
    await expect(
      loadAutoLadderFile('/x.json', { live: false, statFile: freshStat, read: async () => JSON.stringify({ entries: [{}] }) }),
    ).rejects.toThrow(/eventKey/)
  })

  it('throws when an entry is already closed', async () => {
    const freshStat = async () => ({ mtimeMs: Date.now() })
    // Ladder entries self-retire AT closeTime (expiresAt = closeTime) — settled an hour ago.
    const closed = { ...entry('A'), closeTime: '2026-12-25T22:00:00Z', expiresAt: '2026-12-25T22:00:00Z' }
    await expect(
      loadAutoLadderFile('/x.json', {
        live: false,
        statFile: freshStat,
        read: async () => JSON.stringify({ entries: [closed] }),
      }),
    ).rejects.toThrow(/closed/)
  })
})

describe('planUploads includes the auto-ladder receipt', () => {
  it('plans auto-ladder json in live and shadow modes', async () => {
    const listDir = async () => ['auto-ladder-2026-12-26.json', 'micro-arb-live-1.jsonl', 'micro-arb-live-ledger.jsonl', 'ignore.txt']
    const statFile = async () => ({ mtimeMs: Date.now() })
    const live = await planUploads('/logs', 0, 'k/', 'live', listDir, statFile)
    expect(live.map((p) => p.key).sort()).toEqual(['k/auto-ladder-2026-12-26.json', 'k/micro-arb-live-1.jsonl', 'k/micro-arb-live-ledger.jsonl'])
    const shadow = await planUploads('/logs', 0, 'k/', 'shadow', async () => ['auto-ladder-x.json', 'micro-arb-shadow-1.jsonl'], statFile)
    expect(shadow.map((p) => p.key).sort()).toEqual(['k/auto-ladder-x.json', 'k/micro-arb-shadow-1.jsonl'])
  })
})

describe('v0.90 — continuous operation', () => {
  const noSleep = () => Promise.resolve()

  it('upcomingHourlyWindows discovers the live neighborhood, incl. tomorrow-date rollover', () => {
    // 2026-12-26 8:44 PM PT = 2026-12-27T04:44Z. Horizon 5h → closes 04:46Z..09:44Z:
    // Dec-26 hours 22(03:00Z ✗ past), 23(04:00Z ✗) — nothing from today; tomorrow's hours
    // 0(05:00Z), 1(06:00Z), 2(07:00Z), 3(08:00Z), 4(09:00Z) all inside.
    const now = new Date('2026-12-26T20:44:00-08:00')
    const windows = upcomingHourlyWindows(now, 5)
    expect(windows.every((w) => w.dateIso === '2026-12-27')).toBe(true)
    expect(windows.map((w) => w.hour)).toEqual([0, 1, 2, 3, 4])
    expect(windows[0]!.closeTime).toBe('2026-12-27T05:00:00Z')
  })

  it('upcomingHourlyWindows at 12:44 PM PT finds the flagship block (16/18/19/20)', () => {
    const now = new Date('2026-12-26T12:44:00-08:00')
    const windows = upcomingHourlyWindows(now, 5)
    expect(windows.map((w) => w.hour)).toEqual([16, 18, 19, 20])
    expect(windows.every((w) => w.dateIso === '2026-12-26')).toBe(true)
  })

  it('hourlyWindowsForDate covers 23 slots (daily hour excluded) with UTC rollover', () => {
    const windows = hourlyWindowsForDate('2026-12-26')
    expect(windows).toHaveLength(23)
    expect(windows.map((w) => w.hour)).not.toContain(17)
    expect(windows.find((w) => w.hour === 20)!.closeTime).toBe('2026-12-27T01:00:00Z')
  })

  it('allowSingleHourly anchors one real hourly (hourly tasks); without it the anchor refuses', async () => {
    const h19 = hourlyFixtures(DATE, 19, SPOT)
    const fetch: LadderVenueFetch = {
      spotUsd: async () => SPOT,
      kalshiMarket: async (t) => h19.kalshi.get(t) ?? null,
      pmUsEventMarkets: async (slug) => (slug === h19.n.pmUsEventSlug ? h19.pm : []),
    }
    const base = {
      now: new Date('2026-12-26T15:30:00-08:00'),
      ladderDate: DATE,
      hours: [19] as const,
      fetch,
      probeRounds: 1,
      probeIntervalMs: 0,
      sleep: noSleep,
    }
    const refused = await autoBuildWindowLadder(base)
    expect(refused.ok).toBe(false)
    expect(refused.reason).toMatch(/needs 2/)
    const allowed = await autoBuildWindowLadder({ ...base, allowSingleHourly: true })
    expect(allowed.ok).toBe(true)
    expect(allowed.entries).toHaveLength(21)
    expect(allowed.receipt.anchor).toBe('hourly-1x')
  })

  it('fetchDayRealizedPnl sums attemptPnlUsd across the day’s ledgers and skips garbage', async () => {
    const s3 = { send: async () => ({}) }
    const listObjects = async () => [{ Key: 'runs/2026-12-26/a/micro-arb-live-ledger.jsonl' }, { Key: 'runs/2026-12-26/b/micro-arb-live-ledger.jsonl' }, { Key: 'runs/2026-12-26/b/auto-ladder-x.json' }]
    const bodies: Record<string, string> = {
      'runs/2026-12-26/a/micro-arb-live-ledger.jsonl': [
        JSON.stringify({ kind: 'arb_attempt_end', attemptPnlUsd: -0.05 }),
        JSON.stringify({ kind: 'arb_attempt_start' }),
        'not-json',
      ].join('\n'),
      'runs/2026-12-26/b/micro-arb-live-ledger.jsonl': JSON.stringify({ kind: 'arb_attempt_end', attemptPnlUsd: 1.23456 }),
    }
    const readObject = async (key: string) => bodies[key] ?? '** UNREADABLE **'
    const total = await fetchDayRealizedPnl('bucket', '2026-12-26', s3, listObjects, readObject)
    expect(total).toBeCloseTo(1.1846, 4)
  })
})

describe('v0.90a — tradability filter', () => {
  const noSleep = () => Promise.resolve()

  it('drops pairs with under 3 minutes of life at build time (mid-probe expiry)', async () => {
    // Hour 19 closes 2026-12-27T00:00Z; build "now" is 23:58Z — 2 min left → all 19s dropped.
    const h19 = hourlyFixtures(DATE, 19, SPOT)
    const h20 = hourlyFixtures(DATE, 20, SPOT)
    const kalshi = new Map<string, Record<string, unknown>>([...h19.kalshi, ...h20.kalshi])
    const pmEvents = new Map<string, Array<Record<string, unknown>>>([
      [h19.n.pmUsEventSlug, h19.pm],
      [h20.n.pmUsEventSlug, h20.pm],
    ])
    const fetch: LadderVenueFetch = {
      spotUsd: async () => SPOT,
      kalshiMarket: async (t) => kalshi.get(t) ?? null,
      pmUsEventMarkets: async (slug) => pmEvents.get(slug) ?? [],
    }
    const dying = await autoBuildWindowLadder({
      now: new Date('2026-12-26T15:58:00-08:00'), // 23:58Z — hour 19 has 2 min left
      ladderDate: DATE,
      hours: [19, 20],
      allowSingleHourly: true, // hourly-task mode, as the 2026-12-26 live incident carried
      fetch,
      probeRounds: 1,
      probeIntervalMs: 0,
      sleep: noSleep,
    })
    expect(dying.ok).toBe(true)
    // Only hour 20 (closes 01:00Z) survives the filter.
    expect(dying.entries).toHaveLength(21)
    expect(dying.entries.every((e) => e.eventKey.includes('-HR20-'))).toBe(true)
    const healthy = await autoBuildWindowLadder({
      now: new Date('2026-12-26T15:30:00-08:00'), // 23:30Z — hour 19 has 30 min left
      ladderDate: DATE,
      hours: [19, 20],
      fetch,
      probeRounds: 1,
      probeIntervalMs: 0,
      sleep: noSleep,
    })
    expect(healthy.ok).toBe(true)
    expect(healthy.entries).toHaveLength(42)
  })
})
