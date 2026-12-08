import { describe, expect, it } from 'vitest'
import { ZeroFeeModel } from '../src/fees.js'
import { detectGrindIntent } from '../src/grind.js'
import type { MatchedPair, NormalizedQuote, ResolutionAudit } from '../src/types.js'

const AUDIT: ResolutionAudit = { audited: true, auditor: 'test', auditedAt: '2026-12-02T00:00:00Z', notes: 'ok' }
const zeroFee = new ZeroFeeModel('kalshi')

function quote(overrides: Partial<NormalizedQuote> & { venue: NormalizedQuote['venue'] }): NormalizedQuote {
  return {
    eventKey: 'NFL-X',
    marketId: overrides.venue === 'kalshi' ? 'KX-TICKER' : '0xcond',
    marketQuestion: 'q',
    outcome: 'YES',
    bidPrice: 0.5,
    askPrice: 0.51,
    bidSize: 5000,
    askSize: 5000,
    closeTime: '2026-12-06T00:00:00Z',
    resolutionSource: 's',
    asOf: '2026-12-02T00:00:00Z',
    ...overrides,
  }
}

function pair(kalshi: Partial<NormalizedQuote>, poly: Partial<NormalizedQuote>): MatchedPair {
  return {
    eventKey: 'NFL-X',
    quotes: [quote({ venue: 'kalshi', ...kalshi }), quote({ venue: 'polymarket', ...poly })],
    resolutionAudit: AUDIT,
    active: true,
  }
}

describe('detectGrindIntent', () => {
  it('buys YES when the executable ask is cheap vs the reference mid', () => {
    // poly mid 0.865, kalshi ask 0.83 -> 3.5c edge, zero fees
    const intent = detectGrindIntent(
      pair({ bidPrice: 0.82, askPrice: 0.83 }, { bidPrice: 0.86, askPrice: 0.87 }),
      { feeModel: zeroFee },
    )
    expect(intent).not.toBeNull()
    expect(intent?.side).toBe('YES')
    expect(intent?.limitPrice).toBe(0.83)
    expect(intent?.referencePrice).toBeCloseTo(0.865, 4)
    expect(intent?.edgeDollars).toBeCloseTo(0.035, 4)
    expect(intent?.marketId).toBe('KX-TICKER')
  })

  it('buys NO when the executable bid is rich vs the reference mid', () => {
    // The favorite is the NO side: poly mid 0.20 for YES -> NO reference 0.80.
    // Kalshi's YES bid at 0.24 makes NO cost 0.76 -> 4c edge, inside the band.
    const intent = detectGrindIntent(
      pair({ bidPrice: 0.24, askPrice: 0.26 }, { bidPrice: 0.19, askPrice: 0.21 }),
      { feeModel: zeroFee },
    )
    expect(intent?.side).toBe('NO')
    expect(intent?.limitPrice).toBeCloseTo(0.76, 4)
    expect(intent?.referencePrice).toBeCloseTo(0.8, 4)
    expect(intent?.edgeDollars).toBeCloseTo(0.04, 4)
  })

  it('never buys the cheap side even when it shows an edge (band policy)', () => {
    // Kalshi bid 0.84 vs mid 0.80 -> NO costs 0.16 with a 4c "edge", but a
    // 16c longshot is outside the grind band by design: the bias that powers
    // this strategy says cheap sides are usually overpriced, so the edge
    // estimate is least trustworthy exactly there.
    const intent = detectGrindIntent(
      pair({ bidPrice: 0.84, askPrice: 0.86 }, { bidPrice: 0.79, askPrice: 0.81 }),
      { feeModel: zeroFee },
    )
    expect(intent).toBeNull()
  })

  it('rejects edges below the minimum', () => {
    // mid 0.85 vs ask 0.84 -> 1c < default 2c
    const intent = detectGrindIntent(
      pair({ bidPrice: 0.83, askPrice: 0.84 }, { bidPrice: 0.84, askPrice: 0.86 }),
      { feeModel: zeroFee },
    )
    expect(intent).toBeNull()
  })

  it('fees can erase an edge', () => {
    const fee = { venue: 'kalshi' as const, costPerContract: () => 0.02 }
    const intent = detectGrindIntent(
      pair({ bidPrice: 0.82, askPrice: 0.83 }, { bidPrice: 0.86, askPrice: 0.87 }),
      { feeModel: fee, minEdgeDollars: 0.02 },
    )
    // 3.5c gross - 2c fee = 1.5c < 2c min
    expect(intent).toBeNull()
  })

  it('only trades inside the price band (the grind zone)', () => {
    // cheap but at 0.50 — below the band: no trade
    expect(
      detectGrindIntent(pair({ bidPrice: 0.49, askPrice: 0.5 }, { bidPrice: 0.55, askPrice: 0.56 }), { feeModel: zeroFee }),
    ).toBeNull()
    // cheap at 0.97 — above the band (fine-print territory): no trade
    expect(
      detectGrindIntent(pair({ bidPrice: 0.96, askPrice: 0.97 }, { bidPrice: 0.99, askPrice: 0.995 }), {
        feeModel: zeroFee,
      }),
    ).toBeNull()
  })

  it('rejects a one-sided or thin reference book', () => {
    // reference has no bid -> not a consensus
    expect(
      detectGrindIntent(pair({ bidPrice: 0.82, askPrice: 0.83 }, { bidPrice: 0, askPrice: 0.87 }), { feeModel: zeroFee }),
    ).toBeNull()
    // reference too thin
    expect(
      detectGrindIntent(
        pair({ bidPrice: 0.82, askPrice: 0.83 }, { bidPrice: 0.86, askPrice: 0.87, bidSize: 10 }),
        { feeModel: zeroFee },
      ),
    ).toBeNull()
  })

  it('returns null when venues agree (no gap, no trade)', () => {
    const intent = detectGrindIntent(
      pair({ bidPrice: 0.85, askPrice: 0.86 }, { bidPrice: 0.85, askPrice: 0.86 }),
      { feeModel: zeroFee },
    )
    expect(intent).toBeNull()
  })
})
