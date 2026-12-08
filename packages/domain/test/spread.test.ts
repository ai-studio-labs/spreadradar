import { describe, expect, it } from 'vitest'
import { KalshiPerContractFeeModel, ZeroFeeModel } from '../src/fees.js'
import { detectArb } from '../src/spread.js'
import type { MatchedPair, NormalizedQuote, ResolutionAudit, Venue } from '../src/types.js'

const AUDIT: ResolutionAudit = {
  audited: true,
  auditor: 'test',
  auditedAt: '2026-11-29T00:00:00Z',
  notes: 'Both resolve on the official FOMC statement.',
}

function yesQuote(overrides: Partial<NormalizedQuote> & { venue: Venue }): NormalizedQuote {
  return {
    eventKey: 'FED-DEC-2026',
    marketId: `${overrides.venue.toUpperCase()}-1`,
    marketQuestion: 'Will the Fed cut rates at the December 2026 meeting?',
    outcome: 'YES',
    bidPrice: 0.45,
    askPrice: 0.46,
    closeTime: '2026-12-16T19:00:00Z',
    resolutionSource: 'Official FOMC statement',
    asOf: '2026-11-29T00:00:00Z',
    ...overrides,
  }
}

function makePair(
  kalshiOverrides: Partial<NormalizedQuote> = {},
  polymarketOverrides: Partial<NormalizedQuote> = {},
): MatchedPair {
  return {
    eventKey: 'FED-DEC-2026',
    quotes: [
      yesQuote({ venue: 'kalshi', ...kalshiOverrides }),
      yesQuote({ venue: 'polymarket', bidPrice: 0.5, askPrice: 0.51, ...polymarketOverrides }),
    ],
    resolutionAudit: AUDIT,
    active: true,
  }
}

const zeroFees = {
  kalshi: new ZeroFeeModel('kalshi'),
  polymarket: new ZeroFeeModel('polymarket'),
}

describe('detectArb', () => {
  it('emits a signal on a clean 5% gross edge and picks the cheap venue as YES buyer', () => {
    // kalshi ask 0.46; polymarket bid 0.51 -> NO on polymarket costs 0.49; gross cost 0.95
    const pair = makePair({ askPrice: 0.46 }, { bidPrice: 0.51, askPrice: 0.52 })

    const signal = detectArb(pair, { feeModels: zeroFees })

    expect(signal).not.toBeNull()
    expect(signal?.direction.cheapVenue).toBe('kalshi')
    expect(signal?.direction.expensiveVenue).toBe('polymarket')
    expect(signal?.grossEdgePct).toBeCloseTo(0.05, 4)
    expect(signal?.netEdgePct).toBeCloseTo(0.05, 4)
    expect(signal?.estContracts).toBe(Math.floor(1000 / 0.95))
  })

  it('is deterministic: the same quotes produce the same signalId (idempotent alerts)', () => {
    const pair = makePair()
    const a = detectArb(pair, { feeModels: zeroFees })
    const b = detectArb(pair, { feeModels: zeroFees })
    expect(a?.signalId).toBe(b?.signalId)
    expect(a?.signalId).toMatch(/^sig_[0-9a-f]{16}$/)
  })

  it('is price-stable: identical books at different capture times dedupe to one signalId', () => {
    const early = makePair()
    const late = makePair()
    for (const quote of late.quotes) {
      quote.asOf = '2026-11-29T01:00:00Z'
    }
    const a = detectArb(early, { feeModels: zeroFees })
    const b = detectArb(late, { feeModels: zeroFees })
    expect(a?.signalId).toBe(b?.signalId)
  })

  it('returns null when the market is efficient (no direction beats $1)', () => {
    const pair = makePair(
      { bidPrice: 0.45, askPrice: 0.52 },
      { bidPrice: 0.52, askPrice: 0.53 },
    )
    expect(detectArb(pair, { feeModels: zeroFees })).toBeNull()
  })

  it('returns null when fees erase a thin gross edge', () => {
    // gross cost 0.99 -> 1% gross edge; the Kalshi fee (~0.44c) pulls the net
    // edge to ~0.56%, below a 0.6% threshold.
    const pair = makePair({ bidPrice: 0.47, askPrice: 0.48 }, { bidPrice: 0.49, askPrice: 0.5 })
    const noFees = detectArb(pair, { feeModels: zeroFees, minNetEdgePct: 0.006 })
    expect(noFees).not.toBeNull()

    const withFees = detectArb(pair, {
      feeModels: { kalshi: new KalshiPerContractFeeModel(), polymarket: new ZeroFeeModel('polymarket') },
      minNetEdgePct: 0.006,
    })
    expect(withFees).toBeNull()
  })

  it('fires on a one-sided tail book when the viable direction is quotable', () => {
    // Regression test for the 2026-12-01 Fed-tail dislocation: Kalshi's bid is
    // zero (one-sided tail), but the ask is real — the edge must not be hidden.
    const pair = makePair({ bidPrice: 0, askPrice: 0.01 }, { bidPrice: 0.05, askPrice: 0.06 })
    const signal = detectArb(pair, { feeModels: zeroFees })
    expect(signal).not.toBeNull()
    expect(signal?.direction.cheapVenue).toBe('kalshi')
    expect(signal?.netEdgePct).toBeCloseTo(0.04, 4)
  })

  it('returns null only when no direction has both required sides', () => {
    // dir1 needs kalshi ask + poly bid; dir2 needs poly ask + kalshi bid.
    // Kill kalshi ask AND poly ask -> both directions dead.
    expect(
      detectArb(makePair({ askPrice: 0 }, { askPrice: 1 }), { feeModels: zeroFees }),
    ).toBeNull()
    // NaN bid on poly kills dir1; kalshi bid 0 kills dir2.
    expect(
      detectArb(makePair({ bidPrice: 0 }, { bidPrice: Number.NaN }), { feeModels: zeroFees }),
    ).toBeNull()
    // Efficient crossed-looking book: still no edge above threshold.
    expect(
      detectArb(makePair({ bidPrice: 0.5, askPrice: 0.49 }), { feeModels: zeroFees }),
    ).toBeNull()
  })

  it('respects the minimum net-edge threshold', () => {
    // 2% gross edge with zero fees: below default 2.5% threshold
    const pair = makePair({ askPrice: 0.47 }, { bidPrice: 0.49 })
    expect(detectArb(pair, { feeModels: zeroFees })).toBeNull()
    expect(detectArb(pair, { feeModels: zeroFees, minNetEdgePct: 0.01 })).not.toBeNull()
  })

  it('computes fillable size as the min depth across the two legs', () => {
    // cheap leg buys YES at kalshi ask -> askSize; expensive leg buys NO at
    // 1 - poly bid -> consumes poly's bid depth (bidSize).
    const pair = makePair(
      { askPrice: 0.46, askSize: 800 },
      { bidPrice: 0.51, askPrice: 0.52, bidSize: 5000 },
    )
    const signal = detectArb(pair, { feeModels: zeroFees })
    expect(signal?.maxContracts).toBe(800)
    expect(signal?.maxProfitUsd).toBeCloseTo(Math.round(800 * 0.05 * 100) / 100, 2)
  })

  it('leaves depth undefined when either venue feed lacks sizes', () => {
    const pair = makePair({ askPrice: 0.46, askSize: 800 }, { bidPrice: 0.51, askPrice: 0.52 })
    const signal = detectArb(pair, { feeModels: zeroFees })
    expect(signal).not.toBeNull()
    expect(signal?.maxContracts).toBeUndefined()
    expect(signal?.maxProfitUsd).toBeUndefined()
  })
})

describe('KalshiPerContractFeeModel (placeholder)', () => {
  it('charges the raw schedule rate with no per-contract round-up', () => {
    const model = new KalshiPerContractFeeModel()
    expect(model.costPerContract('YES', 0.5)).toBeCloseTo(0.004375, 6)
    expect(model.costPerContract('YES', 0.01)).toBeCloseTo(0.00017325, 8)
    expect(model.costPerContract('YES', 0)).toBe(0)
    expect(model.costPerContract('YES', 1)).toBe(0)
  })
})
