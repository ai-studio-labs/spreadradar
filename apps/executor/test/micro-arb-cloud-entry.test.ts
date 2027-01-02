import { describe, expect, it } from 'vitest'
import type { CuratedUsPairEntry } from '@spreadradar/domain'
import {
  assertLadderLoaded,
  buildRunnerArgv,
  planUploads,
  todayLadderDate,
} from '../src/micro-arb/cloud-entry.js'

function btcPair(strike: string, dateSuffix: string, active = true): CuratedUsPairEntry {
  return {
    eventKey: `CRYPTO-BTC-ABOVE-${strike}-${dateSuffix}-K-US`,
    legVenue: 'kalshi',
    kalshiTicker: `KXBTCABOVE${strike}-${dateSuffix}`,
    kalshiSide: 'YES',
    polymarketUsSlug: `cpc-btc-above-${strike}-${dateSuffix}`,
    polymarketUsLeague: 'crypto',
    polymarketUsYesLabel: 'Yes',
    resolutionSource: 'CF Benchmarks BRTI',
    closeTime: '2026-12-22T22:00:00Z',
    expiresAt: '2026-12-22T22:00:00Z',
    resolutionAudit: { auditedAt: '2026-12-21', primarySource: 'CF Benchmarks', matched: true },
    notes: 'fixture',
    active,
  } as CuratedUsPairEntry
}

const NOW = new Date('2026-12-21T12:44:00-08:00')

describe('todayLadderDate', () => {
  it('is the local (container PT) calendar date', () => {
    expect(todayLadderDate(new Date(2026, 11, 21, 23, 59, 0))).toBe('2026-12-21')
    expect(todayLadderDate(new Date(2026, 11, 22, 0, 1, 0))).toBe('2026-12-22')
  })
})

describe('buildRunnerArgv', () => {
  it('live mode carries --live and pins the honest fee profile', () => {
    expect(
      buildRunnerArgv({ mode: 'live', ladderDate: '2026-12-22', clipUsd: 5, durationSec: 4500, maxAttempts: 1 }),
    ).toEqual([
      '--live', '--ladder', '2026-12-22', '--duration', '4500', '--clip', '5',
      '--max-attempts', '1', '--pm-fee-profile', 'api_standard',
    ])
  })

  it('shadow mode has no live flag at all', () => {
    const argv = buildRunnerArgv({ mode: 'shadow', ladderDate: '2026-12-22', clipUsd: 5, durationSec: 4500, maxAttempts: 1 })
    expect(argv).not.toContain('--live')
    expect(argv).toContain('--ladder')
  })

  it('pins ETH through runner selection', () => {
    const argv = buildRunnerArgv({ mode: 'shadow', underlying: 'ETH', ladderDate: '2027-01-01', clipUsd: 5, durationSec: 3600, maxAttempts: 1 })
    expect(argv).toEqual(
      expect.arrayContaining(['--ladder', '2027-01-01', '--underlying', 'ETH']),
    )
    expect(argv).not.toContain('--live')
  })

  it('v1.00b: explicit events replace the ladder selection and repeat', () => {
    const argv = buildRunnerArgv({
      mode: 'shadow',
      ladderDate: '2026-12-30',
      clipUsd: 5,
      durationSec: 28800,
      maxAttempts: 1,
      events: ['NBA-PHI-PHX-2026-12-30-K-US'],
    })
    expect(argv).not.toContain('--ladder')
    expect(argv).toEqual(
      expect.arrayContaining(['--event', 'NBA-PHI-PHX-2026-12-30-K-US', '--duration', '28800']),
    )
    const liveArgv = buildRunnerArgv({
      mode: 'live',
      ladderDate: '2026-12-30',
      clipUsd: 5,
      durationSec: 4500,
      maxAttempts: 1,
      events: ['A', 'B'],
    })
    expect(liveArgv[0]).toBe('--live')
    expect(liveArgv.filter((a) => a === '--event')).toHaveLength(2)
  })
})

describe('assertLadderLoaded (cloud tripwire)', () => {
  it('passes a loaded ladder and reports the strike count', () => {
    const pairs = [btcPair('43000', '12-22'), btcPair('43050', '12-22'), btcPair('43100', '12-22')]
    process.env.TRADER_MIN_LADDER_PAIRS = '3'
    expect(assertLadderLoaded('2026-12-22', NOW, pairs)).toBe(3)
    delete process.env.TRADER_MIN_LADDER_PAIRS
  })

  it('refuses when the ladder is below the strike floor', () => {
    process.env.TRADER_MIN_LADDER_PAIRS = '25'
    expect(() => assertLadderLoaded('2026-12-22', NOW, [btcPair('43000', '12-22')])).toThrow(/TRIPWIRE/)
    delete process.env.TRADER_MIN_LADDER_PAIRS
  })

  it('refuses a day with no ladder loaded at all', () => {
    expect(() => assertLadderLoaded('2026-12-29', NOW, [btcPair('43000', '12-22')])).toThrow(/No active BTC ladder pairs/)
  })

  it('retired strikes do not count toward the floor', () => {
    process.env.TRADER_MIN_LADDER_PAIRS = '2'
    const pairs = [btcPair('43000', '12-22', false), btcPair('43050', '12-22', false)]
    expect(() => assertLadderLoaded('2026-12-22', NOW, pairs)).toThrow(/TRIPWIRE|No active BTC ladder pairs/)
    delete process.env.TRADER_MIN_LADDER_PAIRS
  })
})

describe('planUploads', () => {
  const listDir = (names: string[]) => async () => names
  const statFile = (mtimes: Record<string, number>) => async (p: string) => ({ mtimeMs: mtimes[p] ?? 0 })

  it('takes the live ledger and this run’s jsonl, skips old files and strays', async () => {
    const names = ['micro-arb-live-ledger.jsonl', 'micro-arb-live-2026-12-21T20-45-01.jsonl', 'micro-arb-shadow-2026-12-20T19-00-00.jsonl', 'unrelated.txt']
    const mtimes: Record<string, number> = {
      'ldir/micro-arb-live-ledger.jsonl': 2_000,
      'ldir/micro-arb-live-2026-12-21T20-45-01.jsonl': 3_000,
      'ldir/micro-arb-shadow-2026-12-20T19-00-00.jsonl': 3_000,
    }
    const files = await planUploads('ldir', 1_500, 'runs/2026-12-21/1/', 'live', listDir(names), statFile(mtimes))
    expect(files.map((f) => f.key)).toEqual([
      'runs/2026-12-21/1/micro-arb-live-ledger.jsonl',
      'runs/2026-12-21/1/micro-arb-live-2026-12-21T20-45-01.jsonl',
    ])
  })

  it('in shadow mode takes shadow logs only, never the live ledger', async () => {
    const names = ['micro-arb-live-ledger.jsonl', 'micro-arb-shadow-2026-12-21T20-45-01.jsonl']
    const mtimes: Record<string, number> = {
      'ldir/micro-arb-live-ledger.jsonl': 9_000,
      'ldir/micro-arb-shadow-2026-12-21T20-45-01.jsonl': 3_000,
    }
    const files = await planUploads('ldir', 1_500, 'p/', 'shadow', listDir(names), statFile(mtimes))
    expect(files.map((f) => f.key)).toEqual(['p/micro-arb-shadow-2026-12-21T20-45-01.jsonl'])
  })

  it('returns nothing when the log dir is absent', async () => {
    expect(await planUploads('nope', 0, 'p/', 'live', async () => { throw new Error('ENOENT') })).toEqual([])
  })
})
