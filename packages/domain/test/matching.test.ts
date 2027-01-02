import { describe, expect, it } from 'vitest'
import {
  assertArbitrable,
  CURATED_PAIRS,
  CURATED_US_PAIRS,
  isLiveGameWindow,
  isMatchCandidate,
  isPairPollable,
  isUsPairPollable,
  RESOLUTION_AUDIT_REQUIRED,
  scoreCandidates,
} from '../src/matching.js'
import type { CandidateMeta } from '../src/matching.js'

const kalshiFed: CandidateMeta = {
  venue: 'kalshi',
  question: 'Will the Fed cut rates at the December 2026 FOMC meeting?',
  closeTime: '2026-12-16T19:00:00Z',
  outcomes: ['yes', 'no'],
  resolutionSource: 'Official FOMC statement',
}

describe('scoreCandidates', () => {
  it('scores near-identical questions closing the same day as a match candidate', () => {
    const polymarketFed: CandidateMeta = {
      venue: 'polymarket',
      question: 'Will the Federal Reserve cut interest rates at the December 2026 FOMC meeting?',
      closeTime: '2026-12-16T21:00:00Z',
      outcomes: ['Yes', 'No'],
      resolutionSource: 'FOMC statement via news oracle',
    }
    const { score } = scoreCandidates(kalshiFed, polymarketFed)
    expect(score).toBeGreaterThanOrEqual(0.8)
    expect(isMatchCandidate(kalshiFed, polymarketFed)).toBe(true)
  })

  it('rejects same question when close dates diverge by days', () => {
    const januaryFed: CandidateMeta = {
      ...kalshiFed,
      venue: 'polymarket',
      closeTime: '2027-01-27T19:00:00Z',
    }
    expect(isMatchCandidate(kalshiFed, januaryFed)).toBe(false)
  })

  it('rejects unrelated questions even on the same day', () => {
    const bitcoin: CandidateMeta = {
      venue: 'polymarket',
      question: 'Will Bitcoin close above $150,000 on December 31, 2026?',
      closeTime: '2026-12-16T19:00:00Z',
      outcomes: ['Yes', 'No'],
      resolutionSource: 'Coinbase spot price',
    }
    expect(isMatchCandidate(kalshiFed, bitcoin)).toBe(false)
  })
})

describe('resolution audit gate', () => {
  it('requires an audit before a pair is arbitrable', () => {
    expect(RESOLUTION_AUDIT_REQUIRED).toBe(true)
    expect(() =>
      assertArbitrable({ resolutionAudit: { audited: false, auditor: '', auditedAt: '', notes: '' } }),
    ).toThrow(/resolution rules have not been audited/)
    expect(() =>
      assertArbitrable({
        resolutionAudit: { audited: true, auditor: 'dana', auditedAt: '2026-11-29T00:00:00Z', notes: 'ok' },
      }),
    ).not.toThrow()
  })
})

describe('CURATED_PAIRS', () => {
  it('every curated entry carries a completed resolution audit', () => {
    for (const entry of CURATED_PAIRS) {
      expect(entry.resolutionAudit.audited, `${entry.eventKey} must be audited`).toBe(true)
      expect(entry.resolutionAudit.notes.length).toBeGreaterThan(50)
      expect(entry.resolutionAudit.auditor.length).toBeGreaterThan(0)
    }
  })

  it('every curated entry has venue identifiers on both sides', () => {
    const eventKeys = new Set<string>()
    for (const entry of CURATED_PAIRS) {
      expect(entry.kalshiTicker.length).toBeGreaterThan(0)
      expect(entry.polymarketConditionId).toMatch(/^0x[0-9a-f]{64}$/)
      expect(entry.polymarketYesTokenId).toMatch(/^\d+$/)
      expect(entry.resolutionSource.length).toBeGreaterThan(0)
      expect(Number.isFinite(new Date(entry.closeTime).getTime())).toBe(true)
      expect(eventKeys.has(entry.eventKey)).toBe(false)
      eventKeys.add(entry.eventKey)
    }
  })
})

describe('isPairPollable', () => {
  const baseEntry = {
    eventKey: 'TEST-1',
    kalshiTicker: 'KXTEST',
    kalshiSide: 'YES' as const,
    polymarketConditionId: '0x0',
    polymarketYesTokenId: '1',
    polymarketYesLabel: 'Yes',
    resolutionSource: 'test',
    closeTime: '2026-12-10T01:00:00Z',
    resolutionAudit: { audited: true, auditor: 't', auditedAt: '2026-12-01T00:00:00Z', notes: 't' },
    notes: 't',
    active: true,
  }

  it('polls an active pair inside its trading window', () => {
    expect(isPairPollable(baseEntry, new Date('2026-12-10T12:00:00Z'))).toBe(true)
  })

  it('still polls during the 48h post-tip trading window (closeTime + 40h)', () => {
    expect(isPairPollable(baseEntry, new Date('2026-12-11T17:00:00Z'))).toBe(true)
  })

  it('stops polling after the retirement grace (closeTime + 56h)', () => {
    expect(isPairPollable(baseEntry, new Date('2026-12-12T10:00:00Z'))).toBe(false)
  })

  it('never polls a manually-retired pair', () => {
    expect(isPairPollable({ ...baseEntry, active: false }, new Date('2026-12-10T12:00:00Z'))).toBe(false)
  })
})

describe('CURATED_US_PAIRS', () => {
  it('every US pair carries a completed resolution audit and valid venue identifiers', () => {
    const eventKeys = new Set(CURATED_PAIRS.map((e) => e.eventKey))
    for (const entry of CURATED_US_PAIRS) {
      expect(entry.resolutionAudit.audited, `${entry.eventKey} must be audited`).toBe(true)
      expect(entry.resolutionAudit.notes.length).toBeGreaterThan(50)
      expect(entry.resolutionAudit.auditor.length).toBeGreaterThan(0)
      expect(entry.polymarketUsSlug).toMatch(/^(aec|rdc|cpc)-/)
      expect(entry.polymarketUsYesLabel.length).toBeGreaterThan(0)
      expect(Number.isFinite(Date.parse(entry.closeTime))).toBe(true)
      expect(eventKeys.has(entry.eventKey), `${entry.eventKey} collides`).toBe(false)
      eventKeys.add(entry.eventKey)

      if (entry.legVenue === 'kalshi') {
        expect(entry.kalshiTicker?.length).toBeGreaterThan(0)
        expect(entry.kalshiSide).toMatch(/^(YES|NO)$/)
      } else {
        expect(entry.polymarketConditionId).toMatch(/^0x[0-9a-f]{64}$/)
        expect(entry.polymarketYesTokenId).toMatch(/^\d+$/)
      }
    }
  })

  it('polls active US pairs and respects retirement grace', () => {
    const active = CURATED_US_PAIRS.find((e) => e.active)!
    expect(isUsPairPollable(active, new Date(Date.parse(active.closeTime) + 3600_000))).toBe(true)
    expect(isUsPairPollable(active, new Date(Date.parse(active.closeTime) + 57 * 3600_000))).toBe(false)
  })

  it('stops polling a daily BTC pair the moment it settles (no 56h grace on delisted markets)', () => {
    // The currently-active daily ladder: self-updating — never pinned to a calendar date.
    const today = CURATED_US_PAIRS.find((e) => e.eventKey.startsWith('CRYPTO-BTC-ABOVE') && e.active)!
    expect(today.expiresAt).toBe(today.closeTime)
    expect(isUsPairPollable(today, new Date(Date.parse(today.expiresAt!) - 1000))).toBe(true)
    expect(isUsPairPollable(today, new Date(Date.parse(today.expiresAt!)))).toBe(false)
  })

  it('keeps finished sports pairs retired (a live flag on a delisted PM US event is a 404 every poll)', () => {
    const sportsLeagues = ['nfl', 'nba', 'nhl']
    const finished = CURATED_US_PAIRS.filter(
      (e) => sportsLeagues.includes(e.polymarketUsLeague) && Date.parse(e.closeTime) < Date.parse('2026-12-21T00:00:00Z'),
    )
    expect(finished.length).toBeGreaterThanOrEqual(14)
    for (const entry of finished) {
      expect(entry.active, `${entry.eventKey} is finished and must stay retired`).toBe(false)
      expect(entry.notes).toContain('RETIRED')
    }
    expect(CURATED_PAIRS.find((e) => e.eventKey === 'NFL-SEA-PHI-2026-12-19')?.active).toBe(false)
  })

  it('builds exact Kalshi ↔ PM US BTC daily ladder identifiers and verbatim audits', () => {
    const btc = CURATED_US_PAIRS.filter((e) => e.eventKey.startsWith('CRYPTO-BTC-'))
    expect(btc.length).toBe(293) // 9 Dec 19 + 12 Dec 20 + 39 Dec 21 + 39 Dec 22 + 37 Dec 23 + 46 Dec 24 daily + 21 Dec 24 4pm hourly + 49 Dec 26 daily + 41 Dec 26 4pm hourly
    const above47k = btc.find((e) => e.eventKey === 'CRYPTO-BTC-ABOVE-47000-12-19-K-US')!
    expect(above47k).toMatchObject({
      kalshiTicker: 'KXBTCD-26DEC1917-T46999.99',
      kalshiSide: 'YES',
      polymarketUsSlug: 'cpc-btc-above-day-2026-12-19-47000',
      polymarketUsEventSlug: 'btc-above-day-2026-12-19',
      polymarketUsLeague: 'crypto',
      polymarketUsYesLabel: 'Yes',
      closeTime: '2026-12-19T22:00:00Z',
      active: false, // settled + delisted; retained for history
    })
    expect(above47k.resolutionAudit.audited).toBe(true)
    expect(above47k.resolutionAudit.notes).toContain('BRTI')
    expect(above47k.notes).toContain('RETIRED')
    const range = btc.find((e) => e.eventKey === 'CRYPTO-BTC-RANGE-46750-12-19-K-US')!
    expect(range.kalshiTicker).toBe('KXBTC-26DEC1917-B46875')
    expect(range.polymarketUsSlug).toBe('cpc-btc-range-day-2026-12-19-46750')

    // Daily rollover: the CURRENT settlement date is active with the same identifier scheme
    // (self-updating — resolves whichever daily ladder is active, no pinned date).
    const current = btc.find((e) => e.eventKey.startsWith('CRYPTO-BTC-ABOVE') && e.active)!
    const m = current.eventKey.match(/^CRYPTO-BTC-ABOVE-(\d+)-(\d{2}-\d{2})-K-US$/)!
    const strikeNow = m[1]!
    const dateIsoNow = `2026-${m[2]!}`
    expect(current).toMatchObject({
      kalshiTicker: `KXBTCD-${current.kalshiTicker.match(/^KXBTCD-(.+)-T/)![1]}-T${(Math.round(Number(strikeNow) * 100) - 1) / 100}`,
      polymarketUsSlug: `cpc-btc-above-day-${dateIsoNow}-${strikeNow}`,
      polymarketUsEventSlug: `btc-above-day-${dateIsoNow}`,
      closeTime: `${dateIsoNow}T22:00:00Z`,
      active: true,
    })
    expect(current.resolutionAudit.auditor).toContain('audit-btc-ladder')
    const currentRange = btc.find((e) => e.eventKey.startsWith('CRYPTO-BTC-RANGE') && e.active)!
    const rm = currentRange.eventKey.match(/^CRYPTO-BTC-RANGE-(\d+)-(\d{2}-\d{2})-K-US$/)!
    expect(currentRange.kalshiTicker).toBe(
      `KXBTC-${current.kalshiTicker.match(/^KXBTCD-(.+)-T/)![1]}-B${(Math.round(Number(rm[1]!) * 100) + 12500) / 100}`,
    )
    expect(currentRange.polymarketUsSlug).toBe(`cpc-btc-range-day-${dateIsoNow}-${rm[1]!}`)

    // Loaded a day ahead so the next window needs no rush. (Dec 21 has since settled and retired.)
    const settled = btc.find((e) => e.eventKey === 'CRYPTO-BTC-ABOVE-46750-12-21-K-US')!
    expect(settled).toMatchObject({
      kalshiTicker: 'KXBTCD-26DEC2117-T46749.99',
      polymarketUsSlug: 'cpc-btc-above-day-2026-12-21-46750',
      closeTime: '2026-12-21T22:00:00Z',
      active: false,
    })
    expect(settled.notes).toContain('RETIRED')

    // Widened on settlement day after BTC fell to ~$45,000: the strikes around the price are loaded too.
    const lowestAbove = btc.find((e) => e.eventKey === 'CRYPTO-BTC-ABOVE-42750-12-21-K-US')!
    expect(lowestAbove).toMatchObject({
      kalshiTicker: 'KXBTCD-26DEC2117-T42749.99',
      polymarketUsSlug: 'cpc-btc-above-day-2026-12-21-42750',
      active: false,
    })
    const atTheMoneyRange = btc.find((e) => e.eventKey === 'CRYPTO-BTC-RANGE-45000-12-21-K-US')!
    expect(atTheMoneyRange).toMatchObject({
      kalshiTicker: 'KXBTC-26DEC2117-B45125',
      polymarketUsSlug: 'cpc-btc-range-day-2026-12-21-45000',
      active: false,
    })
    const dec21 = btc.filter((e) => e.eventKey.endsWith('-12-21-K-US'))
    expect(dec21).toHaveLength(39)
    expect(dec21.every((e) => e.resolutionAudit.auditedAt === '2026-12-21T17:52:45Z')).toBe(true)
    // The CURRENT daily ladder: fully active, self-updating (no pinned date).
    const currentDay = btc.filter((e) => e.active && e.eventKey.startsWith('CRYPTO-BTC-'))
    expect(currentDay.length).toBeGreaterThan(20)
    expect(currentDay.every((e) => e.resolutionAudit.audited)).toBe(true)
  })
})

describe('isLiveGameWindow', () => {
  const game = { closeTime: '2026-12-15T01:15:00Z' }

  it('opens 15 minutes before scheduled start and closes 4 hours after', () => {
    expect(isLiveGameWindow(game, new Date('2026-12-15T00:59:59Z'))).toBe(false)
    expect(isLiveGameWindow(game, new Date('2026-12-15T01:00:00Z'))).toBe(true)
    expect(isLiveGameWindow(game, new Date('2026-12-15T03:00:00Z'))).toBe(true)
    expect(isLiveGameWindow(game, new Date('2026-12-15T05:15:00Z'))).toBe(true)
    expect(isLiveGameWindow(game, new Date('2026-12-15T05:15:01Z'))).toBe(false)
  })
})

describe('buildEthHourlyUsPairs', () => {
  it('builds self-retiring ETH pairs with the cpceth prefix and audited boundary mapping', async () => {
    const { buildEthHourlyUsPairs } = await import('../src/matching.js')
    const pair = buildEthHourlyUsPairs({
      dateIso: '2027-01-01',
      kalshiEventSuffix: '27JAN0118',
      pmUsEventSlug: 'eth-above-hr-2027-01-01-2300z',
      closeTime: '2027-01-01T23:00:00Z',
      hourLabel: '6:00 PM EST',
      dateLabel: 'Jan 1, 2027',
      auditedAt: '2027-01-01T22:55:00Z',
      auditor: 'executor-session',
      aboveStrikes: [1560],
    })[0]
    expect(pair.eventKey).toBe('CRYPTO-ETH-ABOVE-HR18-1560-01-01-K-US')
    expect(pair.kalshiTicker).toBe('KXETHD-27JAN0118-T1559.99')
    expect(pair.polymarketUsSlug).toBe('cpceth-eth-above-hr-2027-01-01-2300z-1560')
    expect(pair.expiresAt).toBe('2027-01-01T23:00:00Z')
    expect(pair.resolutionSource).toContain('ETHUSD_RTI')
    expect(pair.resolutionAudit.notes).toContain('above 1559.99')
  })
})

describe('buildBtcHourlyUsPairs', () => {
  it('builds ABOVE-only hourly pairs with UTC slug rollover and per-ladder self-retiry', async () => {
    const { buildBtcHourlyUsPairs } = await import('../src/matching.js')
    const spec = {
      dateIso: '2026-12-24',
      kalshiEventSuffix: '26DEC2418', // 6 PM EST
      pmUsEventSlug: 'btc-above-hr-2026-12-24-2300z',
      closeTime: '2026-12-24T23:00:00Z',
      hourLabel: '6:00 PM ET',
      dateLabel: 'Dec 24, 2026',
      auditedAt: '2026-12-23T04:00:00Z',
      auditor: 'executor-session',
      aboveStrikes: [47000, 47100],
    }
    const pairs = buildBtcHourlyUsPairs(spec)
    expect(pairs).toHaveLength(2)
    const p = pairs[0]
    expect(p.eventKey).toBe('CRYPTO-BTC-ABOVE-HR18-47000-12-24-K-US')
    expect(p.kalshiTicker).toBe('KXBTCD-26DEC2418-T46999.99')
    expect(p.polymarketUsSlug).toBe('cpc-btc-above-hr-2026-12-24-2300z-47000')
    expect(p.polymarketUsEventSlug).toBe('btc-above-hr-2026-12-24-2300z')
    expect(p.expiresAt).toBe('2026-12-24T23:00:00Z')
    expect(p.closeTime).toBe('2026-12-24T23:00:00Z')
    expect(p.active).toBe(true)
    expect(p.resolutionAudit.audited).toBe(true)
    // Every hourly eventKey must still match the ladder-date selection rule in session.ts
    // (startsWith CRYPTO-BTC-, endsWith -MM-DD-K-US) so --ladder picks it up.
    expect(p.eventKey.startsWith('CRYPTO-BTC-')).toBe(true)
    expect(p.eventKey.endsWith('-12-24-K-US')).toBe(true)
    // 7pm EST rolls the UTC date forward (00:00Z on the 25th).
    const seven = buildBtcHourlyUsPairs({ ...spec, kalshiEventSuffix: '26DEC2419', pmUsEventSlug: 'btc-above-hr-2026-12-25-0000z', closeTime: '2026-12-25T00:00:00Z', hourLabel: '7:00 PM ET', aboveStrikes: [47000] })[0]
    expect(seven.eventKey).toBe('CRYPTO-BTC-ABOVE-HR19-47000-12-24-K-US')
    expect(seven.kalshiTicker).toBe('KXBTCD-26DEC2419-T46999.99')
  })

  it('marks retired ladders inactive with a retire reason', async () => {
    const { buildBtcHourlyUsPairs } = await import('../src/matching.js')
    const pairs = buildBtcHourlyUsPairs({
      dateIso: '2026-12-23',
      kalshiEventSuffix: '26DEC2322',
      pmUsEventSlug: 'btc-above-hr-2026-12-24-0300z',
      closeTime: '2026-12-24T03:00:00Z',
      hourLabel: '10:00 PM ET',
      dateLabel: 'Dec 23, 2026',
      auditedAt: '2026-12-23T04:00:00Z',
      auditor: 'executor-session',
      aboveStrikes: [46900],
      active: false,
      retireReason: 'settled',
    })
    expect(pairs[0].active).toBe(false)
    expect(pairs[0].notes).toContain('RETIRED: settled')
  })
})
