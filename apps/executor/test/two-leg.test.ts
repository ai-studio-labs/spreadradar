import { describe, expect, it } from 'vitest'
import { CURATED_US_PAIRS, defaultFeeModels, detectArb, feeForOrder, type NormalizedQuote } from '@spreadradar/domain'
import type { TickLeg, UsTickRecord } from '@spreadradar/storage'
import {
  buildTwoLegFeeModels,
  DEFAULT_TWO_LEG_CONFIG,
  foldTwoLegEvents,
  MemoryTwoLegLedgerStore,
  TwoLegPaperSimulator,
} from '../src/paper/two-leg.js'
import { computeTwoLegScorecard } from '../src/two-leg-scorecard.js'

const entry = CURATED_US_PAIRS.find((e) => e.eventKey === 'NBA-NYK-HOU-2026-12-14-K-US')!

function quote(venue: 'kalshi' | 'polymarket_us', bid: number, ask: number, bidSize = 5000, askSize = 5000): NormalizedQuote {
  return {
    venue,
    eventKey: entry.eventKey,
    marketId: venue === 'kalshi' ? (entry.kalshiTicker as string) : entry.polymarketUsSlug,
    marketQuestion: 'Knicks at Rockets',
    outcome: 'YES',
    bidPrice: bid,
    askPrice: ask,
    bidSize,
    askSize,
    closeTime: entry.closeTime,
    resolutionSource: entry.resolutionSource,
    asOf: '2026-12-15T03:16:09.000Z',
  }
}

function makeTick(
  ts: string,
  kBid: number,
  kAsk: number,
  uBid: number,
  uAsk: number,
  opts: { kBidSize?: number; kAskSize?: number; uBidSize?: number; uAskSize?: number } = {},
): UsTickRecord {
  const kalshi: TickLeg = {
    marketId: entry.kalshiTicker as string,
    bid: kBid,
    ask: kAsk,
    bidSize: opts.kBidSize ?? 5000,
    askSize: opts.kAskSize ?? 5000,
  }
  const polymarketUs: TickLeg = {
    marketId: entry.polymarketUsSlug,
    bid: uBid,
    ask: uAsk,
    bidSize: opts.uBidSize ?? 5000,
    askSize: opts.uAskSize ?? 5000,
  }
  const pair = {
    eventKey: entry.eventKey,
    quotes: [quote('kalshi', kBid, kAsk, kalshi.bidSize, kalshi.askSize), quote('polymarket_us', uBid, uAsk, polymarketUs.bidSize, polymarketUs.askSize)] as [
      NormalizedQuote,
      NormalizedQuote,
    ],
    resolutionAudit: entry.resolutionAudit,
    active: true,
  }
  return {
    type: 'us_tick',
    ts,
    eventKey: entry.eventKey,
    legVenue: 'kalshi',
    kalshi,
    polymarketUs,
    signal: detectArb(pair, { feeModels: defaultFeeModels() }),
  }
}

function newSim(ledger = new MemoryTwoLegLedgerStore(), config = {}) {
  return new TwoLegPaperSimulator({ ledger, config: { cooldownMs: 0, ...config } })
}

describe('TwoLegPaperSimulator', () => {
  it('locks a full pair when both quotes survive the 500ms latency window and settles at $1.00', async () => {
    const ledger = new MemoryTwoLegLedgerStore()
    const sim = newSim(ledger)
    // YES PM US @ 0.65 + NO Kalshi @ 0.27 (YES bid 0.73) -> 6.15% quoted net
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    const emitted = await sim.onTick(makeTick('2026-12-15T03:16:10.000Z', 0.73, 0.74, 0.64, 0.65))

    expect(emitted).toHaveLength(1)
    const a = emitted[0]!
    expect(a.outcome).toBe('both_filled')
    // Sized at the 1c walk-away limit (0.66) so worst-case spend stays within $100/leg.
    expect(a.targetPairs).toBe(151)
    expect(a.cheapLimitPrice).toBe(0.66)
    expect(a.expensiveLimitPrice).toBe(0.28)
    expect(a.cheapFillPrice).toBe(0.65)
    expect(a.expensiveFillPrice).toBe(0.27)
    expect(a.pairedContracts).toBe(151)
    expect(a.residualContracts).toBe(0)

    const fees = buildTwoLegFeeModels('api_standard')
    const expectedDebit =
      151 * (0.65 + 0.27) +
      feeForOrder(fees.polymarket_us, 'YES', 0.65, 151) +
      feeForOrder(fees.kalshi, 'NO', 0.27, 151)
    expect(a.entryDebitDollars).toBeCloseTo(expectedDebit, 4)

    const pnl = await sim.settle(entry.eventKey, 'no', '2026-12-15T05:00:00Z')
    expect(pnl).toBeCloseTo(151 - expectedDebit, 3)
    expect(sim.getState().cashDollars).toBeCloseTo(DEFAULT_TWO_LEG_CONFIG.startingBalanceDollars + pnl, 3)

    // Duplicate settlement is a no-op.
    expect(await sim.settle(entry.eventKey, 'no', '2026-12-15T05:00:00Z')).toBe(0)
    expect(ledger.events.filter((e) => e.type === 'two_leg_settlement')).toHaveLength(1)
  })

  it('does not confirm before latencyMs elapses', async () => {
    const sim = newSim()
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    const tooEarly = await sim.onTick(makeTick('2026-12-15T03:16:09.200Z', 0.73, 0.74, 0.64, 0.65))
    expect(tooEarly).toHaveLength(0)
    expect(sim.getState().pending).toHaveLength(1)
  })

  it('unwinds the leader leg with double taker fees when the lagging quote is sniped during latency', async () => {
    const sim = newSim()
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    // 600ms later PM US ask jumped to 0.74 (> 0.65 limit -> 0 fill), Kalshi bid still 0.73 (NO ask 0.27 -> fills 153).
    const [a] = await sim.onTick(makeTick('2026-12-15T03:16:09.600Z', 0.73, 0.74, 0.73, 0.74))
    expect(a!.outcome).toBe('leg_risk_unwound')
    expect(a!.pairedContracts).toBe(0)
    expect(a!.cheapFill).toBe(0)
    expect(a!.expensiveFill).toBe(151)
    expect(a!.residualVenue).toBe('kalshi')
    expect(a!.residualSide).toBe('NO')
    expect(a!.residualRealizedPnlDollars).toBeLessThan(0)
    expect(a!.residualExitCreditDollars).toBeLessThan(151 * 0.27)

    const score = computeTwoLegScorecard(sim.getState(), sim.config)
    expect(score.attempts.legRiskUnwound).toBe(1)
    expect(score.attempts.cleanPairRate).toBe(0)
    expect(score.capture.simulatedNetPnlDollars).toBeLessThan(0)
    expect(score.capture.captureRate).toBeLessThan(0)
  })

  it('records both_missed with zero cash change when both asks move away', async () => {
    const sim = newSim()
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    const [a] = await sim.onTick(makeTick('2026-12-15T03:16:10.000Z', 0.69, 0.70, 0.73, 0.74))
    expect(a!.outcome).toBe('both_missed')
    expect(a!.entryDebitDollars).toBe(0)
    expect(sim.getState().cashDollars).toBe(DEFAULT_TWO_LEG_CONFIG.startingBalanceDollars)
  })

  it('locks the matched subset and unwinds the residual when confirmation depth shrinks on one leg', async () => {
    const sim = newSim()
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    // PM US still 0.65 ask but only 40 ct left; Kalshi fills all 151 NO -> 40 paired, 111 Kalshi NO unwound.
    const [a] = await sim.onTick(makeTick('2026-12-15T03:16:10.000Z', 0.73, 0.74, 0.64, 0.65, { uAskSize: 40 }))
    expect(a!.outcome).toBe('leg_risk_unwound')
    expect(a!.pairedContracts).toBe(40)
    expect(a!.residualContracts).toBe(111)
    expect(a!.residualSide).toBe('NO')

    const score = computeTwoLegScorecard(sim.getState(), sim.config)
    expect(score.open.pairedContracts).toBe(40)
    expect(score.open.lockedPayoutDollars).toBe(40)
    expect(score.bankroll.residualUnwindPnlDollars).toBeLessThan(0)
    // Unwinding 113 NO contracts at the bid costs more in double taker fees than 40 pairs lock in.
    expect(score.bankroll.equityAtParDollars).toBeCloseTo(
      DEFAULT_TWO_LEG_CONFIG.startingBalanceDollars + score.capture.simulatedNetPnlDollars,
      3,
    )
    expect(score.capture.simulatedNetPnlDollars).toBeLessThan(0)
  })

  it('1c price protection absorbs a 1-tick adverse move cleanly instead of unwinding a leg', async () => {
    const sim = newSim()
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    // PM US ask ticks up 1c to 0.66 (still <= 0.66 walk-away limit); Kalshi NO stays 0.27.
    const [a] = await sim.onTick(makeTick('2026-12-15T03:16:09.600Z', 0.73, 0.74, 0.65, 0.66))
    expect(a!.outcome).toBe('both_filled')
    expect(a!.pairedContracts).toBe(151)
    expect(a!.residualContracts).toBe(0)
    expect(a!.cheapFillPrice).toBe(0.66)
    expect(a!.expensiveFillPrice).toBe(0.27)
    expect(a!.pairedCostWithFeesDollars).toBeLessThan(151)
  })

  it('priceProtectionCents: 0 reproduces strict detection-ask limits (1c move misses that leg)', async () => {
    const sim = newSim(new MemoryTwoLegLedgerStore(), { priceProtectionCents: 0 })
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    const [a] = await sim.onTick(makeTick('2026-12-15T03:16:09.600Z', 0.73, 0.74, 0.65, 0.66))
    expect(a!.outcome).toBe('leg_risk_unwound')
    expect(a!.cheapFill).toBe(0)
    expect(a!.expensiveFill).toBe(153)
  })

  it('clamps walk-away limits on thin edges so a worst-case double fill can never lock in a loss', async () => {
    // K YES 0.49/0.50 + PM US 0.42/0.43: cheap PM US YES @ 0.43 + NO Kalshi @ 0.51 -> 6c gross (~2.5% net at the standard API fee).
    // Asking for 3c protection per leg (6c total) exceeds the edge, so limits must clamp to 1c per leg (0.44 + 0.52 = 0.96).
    const sim = newSim(new MemoryTwoLegLedgerStore(), { priceProtectionCents: 3, minWorstCaseNetEdgePct: 0.005 })
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.49, 0.50, 0.42, 0.43))
    const [a] = await sim.onTick(makeTick('2026-12-15T03:16:10.000Z', 0.49, 0.50, 0.43, 0.44))
    expect(a).toBeDefined()
    expect(a!.cheapLimitPrice).toBe(0.44)
    expect(a!.expensiveLimitPrice).toBe(0.52)
    expect(a!.cheapLimitPrice! + a!.expensiveLimitPrice!).toBeLessThan(0.99)
    expect(a!.outcome).toBe('both_filled')
    expect(a!.pairedCostWithFeesDollars).toBeLessThan(a!.pairedContracts)
  })

  it('marks attempts with no confirming tick inside maxConfirmGapMs as unverified_gap', async () => {
    const sim = newSim()
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    const [a] = await sim.onTick(makeTick('2026-12-15T03:17:09.000Z', 0.73, 0.74, 0.64, 0.65))
    expect(a!.outcome).toBe('unverified_gap')
    const score = computeTwoLegScorecard(sim.getState(), sim.config)
    expect(score.attempts.unverifiedGap).toBe(1)
    expect(score.attempts.anyFillRate).toBeNull()
  })

  it('enforces per-event cooldown between attempts', async () => {
    const sim = newSim(new MemoryTwoLegLedgerStore(), { cooldownMs: 60_000 })
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    await sim.onTick(makeTick('2026-12-15T03:16:10.000Z', 0.73, 0.74, 0.64, 0.65))
    // Same signal 20s later is inside cooldown -> no new pending attempt.
    await sim.onTick(makeTick('2026-12-15T03:16:30.000Z', 0.73, 0.74, 0.64, 0.65))
    expect(sim.getState().pending).toHaveLength(0)
    expect(sim.getState().attempts).toHaveLength(1)
  })

  it('sequential mode never sends the Kalshi hedge when the PM US quote is sniped first', async () => {
    const sim = newSim(new MemoryTwoLegLedgerStore(), { executionMode: 'sequential', firstLeg: 'polymarket_us' })
    // Detection: YES PM US @ 0.65 (cheap) + NO Kalshi @ 0.27 (expensive).
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    // 500ms later PM US jumped to 0.74 -> first leg misses -> hedge NEVER fires -> $0 loss (vs -$10.14 simultaneous).
    const [a] = await sim.onTick(makeTick('2026-12-15T03:16:09.600Z', 0.73, 0.74, 0.73, 0.74))
    expect(a!.outcome).toBe('aborted_first_missed')
    expect(a!.expensiveFill).toBe(0)
    expect(a!.entryDebitDollars).toBe(0)
    expect(sim.getState().cashDollars).toBe(DEFAULT_TWO_LEG_CONFIG.startingBalanceDollars)
  })

  it('sequential mode fires the hedge sized to the confirmed first fill after a second latency hop', async () => {
    const sim = newSim(new MemoryTwoLegLedgerStore(), { executionMode: 'sequential', firstLeg: 'polymarket_us' })
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    // Hop 1 confirms PM US filled 40 ct (uAskSize=40); hedge not sent yet.
    const hop1 = await sim.onTick(makeTick('2026-12-15T03:16:09.600Z', 0.73, 0.74, 0.64, 0.65, { uAskSize: 40 }))
    expect(hop1).toHaveLength(0)
    expect(sim.getState().pending[0]?.stage).toBe('confirm_hedge')

    // Hop 2 confirms Kalshi hedge filled 40 NO -> clean 40-pair package.
    const [a] = await sim.onTick(makeTick('2026-12-15T03:16:10.200Z', 0.73, 0.74, 0.64, 0.65, { uAskSize: 40 }))
    expect(a!.outcome).toBe('both_filled')
    expect(a!.pairedContracts).toBe(40)
    expect(a!.residualContracts).toBe(0)
    expect(a!.firstLegVenue).toBe('polymarket_us')
  })

  it('flags coarse tick-grid confirmations so 10s replays are never mistaken for 500ms execution proof', async () => {
    const sim = newSim()
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    await sim.onTick(makeTick('2026-12-15T03:16:19.500Z', 0.73, 0.74, 0.64, 0.65))
    const score = computeTwoLegScorecard(sim.getState(), sim.config)
    expect(score.attempts.coarseConfirmations).toBe(1)
    expect(score.attempts.maxConfirmLagMs).toBe(10_500)
    expect(score.fillModel).toContain('SAMPLING LIMIT')
  })

  it('replays the ledger deterministically to identical cash and open packages', async () => {
    const ledger = new MemoryTwoLegLedgerStore()
    const sim = newSim(ledger)
    await sim.onTick(makeTick('2026-12-15T03:16:09.000Z', 0.73, 0.74, 0.64, 0.65))
    await sim.onTick(makeTick('2026-12-15T03:16:10.000Z', 0.73, 0.74, 0.64, 0.65, { uAskSize: 40 }))
    await sim.settle(entry.eventKey, 'yes', '2026-12-15T05:00:00Z')

    const replayed = foldTwoLegEvents(ledger.events, DEFAULT_TWO_LEG_CONFIG.startingBalanceDollars)
    expect(replayed.cashDollars).toBeCloseTo(sim.getState().cashDollars, 6)
    expect(replayed.attempts).toEqual(sim.getState().attempts)
    expect(replayed.settlements).toEqual(sim.getState().settlements)
    expect(replayed.openPackages.size).toBe(sim.getState().openPackages.size)
  })
})
