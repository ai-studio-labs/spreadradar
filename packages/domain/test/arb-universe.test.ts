import { describe, expect, it } from 'vitest'
import {
  expectedCryptoPmSlug,
  kalshiSeriesOf,
  matchFamily,
  tierCandidate,
  titlesMatch,
  universeMarketsMatch,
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

describe('universeMarketsMatch', () => {
  it('matches exact crypto strike and settlement identities', () => {
    expect(expectedCryptoPmSlug('KXBTCD-26DEC2618-T49999.99')).toBe('cpc-btc-above-hr-2026-12-26-2300z-50000')
    expect(expectedCryptoPmSlug('KXETHD-27JAN0118-T1559.99')).toBe('cpceth-eth-above-hr-2027-01-01-2300z-1560')
    expect(universeMarketsMatch('KXBTCD-26DEC2618-T49999.99', 'Bitcoin', 'cpc-btc-above-hr-2026-12-26-2300z-50000', 'Bitcoin')).toBe(true)
    expect(universeMarketsMatch('KXBTCD-26DEC2618-T49999.99', 'Bitcoin', 'cpc-btc-above-hr-2026-12-26-2300z-50100', 'Bitcoin')).toBe(false)
  })

  it('requires the same Fed meeting and decision', () => {
    const title = 'Will the Federal Reserve Hike rates by >25bps at their January 2028 meeting?'
    expect(universeMarketsMatch('KXFEDDECISION-28JAN-H26', title, 'rdc-usfed-fomc-2028-01-26-hike50', 'Fed')).toBe(true)
    expect(universeMarketsMatch('KXFEDDECISION-28JAN-H26', title, 'rdc-usfed-fomc-2027-01-27-hike50', 'Fed')).toBe(false)
    expect(universeMarketsMatch('KXFEDDECISION-28JAN-H26', title, 'rdc-usfed-fomc-2028-01-26-nochng', 'Fed')).toBe(false)
  })

  it('matches same-game sports titles and rejects other dates and political markets', () => {
    expect(universeMarketsMatch('KXNFLGAME-27JAN02WASJAC-WAS', 'Washington wins', 'aec-nfl-was-jax-2027-01-02', 'Washington Commanders vs Jacksonville Jaguars')).toBe(true)
    expect(universeMarketsMatch('KXNFLGAME-27JAN02WASJAC-WAS', 'Washington wins', 'aec-nfl-was-jax-2027-01-03', 'Washington Commanders vs Jacksonville Jaguars')).toBe(false)
    expect(universeMarketsMatch('KXNCAAMBGAME-27JAN02SCSTHOW-SCST', 'South Carolina State wins', 'pvwc-uspp-sc-2028-11-07-rep-marrub', 'South Carolina governor',)).toBe(false)
  })
})

describe('tierCandidate', () => {
  it('tiers on the weaker side', () => {
    expect(tierCandidate({ kalshiVolume: 500_000, pmVolume: 60_000 })).toBe('S')
    expect(tierCandidate({ kalshiVolume: 500_000, pmVolume: 5_000 })).toBe('B')
    expect(tierCandidate({ kalshiVolume: 0, pmVolume: 10_000_000 })).toBe('C')
    expect(tierCandidate({ kalshiVolume: 25_000, pmVolume: 40_000 })).toBe('A')
    expect(tierCandidate({ kalshiVolume: 25_000, pmVolume: 0, pmSharesTraded: 12_000 })).toBe('A')
    expect(tierCandidate({ kalshiVolume: 25_000, pmVolume: 0, pmSharesTraded: 500 })).toBe('C')
    expect(tierCandidate({ kalshiVolume: 25_000, pmVolume: 40_000, pmSharesTraded: 500 })).toBe('A')
  })
})
