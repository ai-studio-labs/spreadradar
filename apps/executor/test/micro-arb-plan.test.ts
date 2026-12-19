import { describe, expect, it } from 'vitest'
import {
  bestGrossMicroArbEdge,
  planMicroArb,
  type MicroArbMarketQuotes,
} from '../src/micro-arb/plan.js'

function quotes(kalshiBid: number, kalshiAsk: number, pmBid: number, pmAsk: number): MicroArbMarketQuotes {
  return {
    kalshiTicker: 'KXNBAGAME-26DEC20BOSNYK-BOS',
    pmUsSlug: 'aec-nba-bos-nyk-2026-12-20',
    kalshi: { yesBid: kalshiBid, yesAsk: kalshiAsk, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-20T01:00:00Z' },
    polymarketUs: { yesBid: pmBid, yesAsk: pmAsk, yesBidSize: 4000, yesAskSize: 4000, asOf: '2026-12-20T01:00:00Z' },
  }
}

describe('planMicroArb', () => {
  it('plans YES Kalshi + NO Polymarket US with YES-side price inversion on BUY_SHORT', () => {
    // YES Kalshi @ 0.48 + NO PM US @ (1 - 0.53) = 0.47 -> 0.95 gross
    const plan = planMicroArb(quotes(0.47, 0.48, 0.53, 0.54))!
    expect(plan).not.toBeNull()
    expect(plan.direction).toBe('YES_KALSHI__NO_PMUS')
    expect(plan.detectionNetEdgePct).toBeGreaterThan(0.025)
    expect(plan.worstCaseNetEdgePct).toBeGreaterThanOrEqual(0.005)
    expect(plan.worstCaseCostPerPair).toBeLessThan(1)

    expect(plan.kalshi.order).toMatchObject({
      ticker: 'KXNBAGAME-26DEC20BOSNYK-BOS',
      action: 'buy',
      side: 'yes',
      type: 'limit',
      timeInForce: 'IOC',
      priceDollars: 0.49,
    })
    expect(plan.polymarketUs.outcome).toBe('NO')
    expect(plan.polymarketUs.contractLimitPrice).toBe(0.48)
    expect(plan.polymarketUs.order).toMatchObject({
      marketSlug: 'aec-nba-bos-nyk-2026-12-20',
      type: 'ORDER_TYPE_LIMIT',
      tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL',
      intent: 'ORDER_INTENT_BUY_SHORT',
      manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
      price: { value: '0.5200', currency: 'USD' },
    })
    expect(plan.contracts).toBe(plan.kalshi.order.count)
    expect(plan.contracts).toBe(plan.polymarketUs.order.quantity)
    expect(plan.kalshi.worstCaseSpendUsd).toBeLessThanOrEqual(10)
    expect(plan.polymarketUs.worstCaseSpendUsd).toBeLessThanOrEqual(10)
    expect(plan.worstCaseNetProfitUsd).toBeGreaterThan(0)
    expect(plan.postPromoBaseNetProfitUsd).toBeLessThan(plan.worstCaseNetProfitUsd)
  })

  it('plans NO Kalshi + YES Polymarket US', () => {
    // NO Kalshi @ (1 - 0.52) = 0.48 + YES PM US @ 0.47 -> 0.95 gross
    const plan = planMicroArb(quotes(0.52, 0.53, 0.46, 0.47))!
    expect(plan).not.toBeNull()
    expect(plan.direction).toBe('NO_KALSHI__YES_PMUS')
    expect(plan.kalshi.order.side).toBe('no')
    expect(plan.kalshi.order.priceDollars).toBe(0.49)
    expect(plan.polymarketUs.order.intent).toBe('ORDER_INTENT_BUY_LONG')
    expect(plan.polymarketUs.order.price.value).toBe('0.4800')
  })

  it('accounts for Kalshi per-order cent round-up at the ACTUAL contract count', () => {
    // $2 clip -> 4 contracts at 0.49 / 0.48. Kalshi raw fee = 4 * 0.07 * 0.49 * 0.51 = $0.06997 -> ceil $0.07.
    // Linear per-contract math would understate the fee; actual-count math charges the full cent-rounded invoice.
    const plan = planMicroArb(quotes(0.47, 0.48, 0.53, 0.54), { clipUsdPerLeg: 2 })!
    expect(plan).not.toBeNull()
    expect(plan.contracts).toBe(4)
    expect(plan.kalshi.worstCaseFeeUsd).toBe(0.07)
    const perPairFee = (plan.kalshi.worstCaseFeeUsd + plan.polymarketUs.worstCaseFeeUsd) / 4
    expect(plan.worstCaseCostPerPair).toBeCloseTo(0.49 + 0.48 + perPairFee, 4)
    expect(1 - plan.worstCaseCostPerPair).toBeGreaterThanOrEqual(0.005)
  })

  it('steps down price protection so a worst-case double fill never locks in a loss', () => {
    // YES Kalshi @ 0.49 + NO PM US @ (1 - 0.52) = 0.48 -> 0.97 gross (~0.73% net after taker fees).
    // +1c on both legs = 0.99 + fees > 1 -> planner must step down to 0c protection.
    const plan = planMicroArb(quotes(0.48, 0.49, 0.52, 0.53), { minNetEdgePct: 0.005 })!
    expect(plan).not.toBeNull()
    expect(plan.kalshi.contractLimitPrice).toBe(0.49)
    expect(plan.polymarketUs.contractLimitPrice).toBe(0.48)
    expect(plan.worstCaseNetEdgePct).toBeGreaterThanOrEqual(0.005)
  })

  it('enforces the $25 hard clip ceiling and returns null on missing edge or empty books', () => {
    expect(() => planMicroArb(quotes(0.47, 0.48, 0.53, 0.54), { clipUsdPerLeg: 50 })).toThrow(/\(0, 25\]/)
    expect(planMicroArb(quotes(0.50, 0.51, 0.50, 0.51))).toBeNull()
    const empty = quotes(0.47, 0.48, 0.53, 0.54)
    empty.polymarketUs.yesBidSize = 0
    expect(planMicroArb(empty)).toBeNull()
  })

  it('bestGrossMicroArbEdge measures complementary YES+NO cost, never YES+YES', () => {
    // Efficient 0.39/0.40 book on both venues: complementary cost = 0.40 + (1 - 0.39) = 1.01 -> -1%.
    // Summing YES+YES would falsely report 1 - (0.40 + 0.40) = +20%.
    const q = quotes(0.39, 0.40, 0.39, 0.40)
    expect(bestGrossMicroArbEdge(q.kalshi, q.polymarketUs)).toBeCloseTo(-0.01, 6)

    // YES Kalshi @ 0.48 + NO PM US @ (1 - 0.53) = 0.47 -> +5% gross.
    const edge = quotes(0.47, 0.48, 0.53, 0.54)
    expect(bestGrossMicroArbEdge(edge.kalshi, edge.polymarketUs)).toBeCloseTo(0.05, 6)
  })
})
