import { describe, expect, it } from 'vitest'
import {
  kalshiSeriesOf,
  matchFamily,
  tierCandidate,
  titlesMatch,
} from '../src/arb-universe.js'

describe('kalshiSeriesOf', () => {
  it('extracts GAME series and generic KX series', () => {
    expect(kalshiSeriesOf('KXNFLGAME-27JAN02WASJAC-WAS')).toBe('KXNFLGAME')
    expect(kalshiSeriesOf('KXNBAGAME-27JAN04BOSPHX-PHX')).toBe('KXNBAGAME')
    expect(kalshiSeriesOf('KXBTCD-27JAN0116-T48999.99')).toBe('KXBTCD')
    expect(kalshiSeriesOf('KXFEDDECISION-27JAN-H0')).toBe('KXFEDDECISION')
  })
})

describe('titlesMatch', () => {
  it('matches same-game titles across venues despite wording differences', () => {
    expect(titlesMatch('Washington wins', 'Washington Commanders vs Jacksonville Jaguars')).toBe(true)
    expect(titlesMatch('Boston wins', 'Boston Celtics at Phoenix Suns')).toBe(true)
  })
  it('rejects unrelated markets', () => {
    expect(titlesMatch('Fed hikes 25bps January 2027', 'Bitcoin above 49000')).toBe(false)
    expect(titlesMatch('Washington wins', 'Denver wins')).toBe(false)
  })
})

describe('matchFamily', () => {
  it('fast-paths the known curated families', () => {
    expect(matchFamily('KXBTCD', 'cpc-btc-above-hr-2027-01-01-1500z-49000')).toBe('BTC hourly/daily')
    expect(matchFamily('KXFEDDECISION', 'rdc-usfed-fomc-2027-01-27-nochng')).toBe('Fed/FOMC')
    expect(matchFamily('KXFED', 'rdc-usfed-fomc-2027-01-27-hike50')).toBe('Fed/FOMC')
    expect(matchFamily('KXNCAAFGAME', 'aec-ncaaf-foo')).toBeUndefined()
  })
})

describe('tierCandidate', () => {
  it('tiers on the weaker side', () => {
    expect(tierCandidate({ kalshiVolume: 500_000, pmVolume: 60_000 })).toBe('S')
    expect(tierCandidate({ kalshiVolume: 500_000, pmVolume: 5_000 })).toBe('B')
    expect(tierCandidate({ kalshiVolume: 0, pmVolume: 10_000_000 })).toBe('C')
    expect(tierCandidate({ kalshiVolume: 25_000, pmVolume: 40_000 })).toBe('A')
  })
})
