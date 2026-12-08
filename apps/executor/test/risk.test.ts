import { describe, expect, it } from 'vitest'
import type { TradeIntent } from '@spreadradar/domain'
import { clientOrderIdFor, DEFAULT_LIMITS, evaluateIntents, type PortfolioState } from '../src/risk.js'

function intent(overrides: Partial<TradeIntent> = {}): TradeIntent {
  return {
    eventKey: 'NFL-KC-LAR-2026-12-03',
    venue: 'kalshi',
    marketId: 'KXNFLGAME-26DEC03KCLAR-KC',
    action: 'buy',
    side: 'YES',
    limitPrice: 0.85,
    referencePrice: 0.88,
    edgeDollars: 0.03,
    reason: 'test',
    ...overrides,
  }
}

function portfolio(overrides: Partial<PortfolioState> = {}): PortfolioState {
  return {
    balanceDollars: 1000,
    positions: [],
    realizedPnlTodayDollars: 0,
    restingOrderCostDollars: 0,
    ...overrides,
  }
}

describe('evaluateIntents', () => {
  it('approves a clean intent sized by notional-per-trade', () => {
    // floor(25 / 0.85) = 29 -> capped by maxContractsPerOrder 10
    const [decision] = evaluateIntents([intent()], portfolio(), DEFAULT_LIMITS)
    expect(decision?.approved).toBe(true)
    if (decision?.approved) {
      expect(decision.count).toBe(10)
      expect(decision.clientOrderId).toBe('srx-NFL-KC-LAR-2026-12-03-YES-8500')
    }
  })

  it('kill switch rejects everything once the daily loss limit is hit', () => {
    const decisions = evaluateIntents(
      [intent(), intent({ marketId: 'OTHER' })],
      portfolio({ realizedPnlTodayDollars: -50 }),
      DEFAULT_LIMITS,
    )
    expect(decisions.every((d) => !d.approved)).toBe(true)
    expect(decisions[0] && !decisions[0].approved && decisions[0].reason).toContain('kill switch')
  })

  it('enforces the per-market position cap', () => {
    const full = portfolio({ positions: [{ ticker: 'KXNFLGAME-26DEC03KCLAR-KC', contracts: 10, exposureDollars: 8.5 }] })
    const [decision] = evaluateIntents([intent()], full, DEFAULT_LIMITS)
    expect(decision?.approved).toBe(false)
    if (decision && !decision.approved) expect(decision.reason).toContain('market position cap')

    const partial = portfolio({ positions: [{ ticker: 'KXNFLGAME-26DEC03KCLAR-KC', contracts: 7, exposureDollars: 6 }] })
    const [shrunk] = evaluateIntents([intent()], partial, DEFAULT_LIMITS)
    expect(shrunk?.approved).toBe(true)
    if (shrunk?.approved) expect(shrunk.count).toBe(3) // room for 3 more
  })

  it('enforces the total exposure cap across intents in one cycle', () => {
    const limits = { ...DEFAULT_LIMITS, maxTotalExposureDollars: 20 }
    const [first, second] = evaluateIntents(
      [intent(), intent({ marketId: 'M2', eventKey: 'E2' })],
      portfolio(),
      limits,
    )
    // first: floor(20/0.85)=23 -> notional 29 -> order cap 10 -> cost 8.50
    expect(first?.approved && first.count).toBe(10)
    // second: room = 20 - 8.50 = 11.50 -> floor(11.50/0.85) = 13 -> cap 10 -> cost 8.50
    expect(second?.approved && second.count).toBe(10)
    const limitsTight = { ...DEFAULT_LIMITS, maxTotalExposureDollars: 12 }
    const [a, b] = evaluateIntents([intent(), intent({ marketId: 'M2', eventKey: 'E2' })], portfolio(), limitsTight)
    expect(a?.approved && a.count).toBe(10) // 8.50 committed
    // room = 12 - 8.50 = 3.50 -> floor(3.50/0.85) = 4
    expect(b?.approved && b.count).toBe(4)
  })

  it('rejects when balance leaves no room', () => {
    const poor = portfolio({ balanceDollars: 0.5 })
    const [decision] = evaluateIntents([intent()], poor, DEFAULT_LIMITS)
    expect(decision?.approved).toBe(false)
  })

  it('sizes cheap contracts by notional, not the order cap', () => {
    // floor(25 / 0.10) = 250 -> order cap 10 still binds; use tiny notional instead
    const limits = { ...DEFAULT_LIMITS, notionalPerTradeDollars: 1 }
    const [decision] = evaluateIntents([intent({ limitPrice: 0.1 })], portfolio(), limits)
    expect(decision?.approved && decision.count).toBe(10) // floor(1/0.1)=10
  })
})

describe('clientOrderIdFor', () => {
  it('is deterministic per event/side/price and within the venue charset', () => {
    const a = clientOrderIdFor(intent())
    const b = clientOrderIdFor(intent())
    expect(a).toBe(b)
    expect(a).toMatch(/^[A-Za-z0-9_\-:+=/]{1,64}$/)
    expect(clientOrderIdFor(intent({ limitPrice: 0.86 }))).not.toBe(a)
    expect(clientOrderIdFor(intent({ side: 'NO' }))).not.toBe(a)
  })
})