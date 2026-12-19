import { describe, expect, it } from 'vitest'
import {
  CURATED_PAIRS,
  detectGrindIntent,
  isNonSportsPair,
  KalshiPerContractFeeModel,
  pairInUniverse,
  type MatchedPair,
} from '@spreadradar/domain'
import { publishScorecard } from '../src/scorecard-report.js'

describe('macro universe isolation', () => {
  it('classifies sports vs non-sports curated pairs and filters by universe', () => {
    const fedPairs = CURATED_PAIRS.filter((p) => p.eventKey.startsWith('FED-'))
    const sportsPairs = CURATED_PAIRS.filter((p) => /^(NFL|NBA|NHL)-/.test(p.eventKey))
    expect(fedPairs.length).toBeGreaterThan(0)
    expect(sportsPairs.length).toBeGreaterThan(0)

    for (const p of fedPairs) {
      expect(isNonSportsPair(p)).toBe(true)
      expect(pairInUniverse(p, 'macro')).toBe(true)
      expect(pairInUniverse(p, 'sports')).toBe(false)
    }
    for (const p of sportsPairs) {
      expect(isNonSportsPair(p)).toBe(false)
      expect(pairInUniverse(p, 'macro')).toBe(false)
      expect(pairInUniverse(p, 'sports')).toBe(true)
    }
  })

  it('macro price band captures deep-tail Fed divergence that the default sports band ignores', () => {
    // Reference PM mid = 0.10 YES; Kalshi YES ask = 0.06 (NO bid = 0.94).
    // Buying YES at 0.06 has +0.033 net edge, but 0.06 is outside the default [0.6, 0.95] sports band.
    const pair: MatchedPair = {
      eventKey: 'FED-TEST-TAIL',
      kalshiTicker: 'KXFED-TEST-T4.50',
      polymarketConditionId: '0xabc',
      resolutionSource: 'federalreserve.gov',
      quotes: [
        {
          venue: 'kalshi',
          marketId: 'KXFED-TEST-T4.50',
          outcomeLabel: 'Yes',
          bidPrice: 0.05,
          askPrice: 0.06,
          bidSize: 500,
          askSize: 500,
          asOf: '2026-12-19T20:00:00Z',
        },
        {
          venue: 'polymarket',
          marketId: '0xabc',
          outcomeLabel: 'Yes',
          bidPrice: 0.09,
          askPrice: 0.11,
          bidSize: 5000,
          askSize: 5000,
          asOf: '2026-12-19T20:00:00Z',
        },
      ],
    }
    const feeModel = new KalshiPerContractFeeModel()
    expect(detectGrindIntent(pair, { feeModel })).toBeNull()
    const macroIntent = detectGrindIntent(pair, {
      feeModel,
      priceBand: { min: 0.02, max: 0.98 },
      minEdgeDollars: 0.015,
    })
    expect(macroIntent).toMatchObject({
      eventKey: 'FED-TEST-TAIL',
      venue: 'kalshi',
      side: 'YES',
      limitPrice: 0.06,
      referencePrice: 0.1,
    })
  })

  it('publishes macro scorecards under macro-scorecard.json without touching scorecard.json', async () => {
    const calls: Array<Record<string, unknown>> = []
    const client = { send: async (cmd: { input: Record<string, unknown> }) => { calls.push(cmd.input) } }
    await publishScorecard(
      { generatedAt: '2026-12-19T20:00:00Z' } as never,
      { client, bucket: 'test-bucket', key: 'macro-scorecard.json' },
    )
    expect(calls[0]).toMatchObject({ Bucket: 'test-bucket', Key: 'macro-scorecard.json' })
  })
})
