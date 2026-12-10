import { describe, expect, it } from 'vitest'
import type { ArbSignal } from '@spreadradar/domain'
import type { StoredSignal } from '@spreadradar/storage'
import { fetchSettlements, type MarketStatusReader } from '../src/settlements.js'

function stored(signal: Partial<ArbSignal> = {}): StoredSignal {
  const base: ArbSignal = {
    signalId: signal.signalId ?? 'sig_test0000000000',
    eventKey: signal.eventKey ?? 'NFL-TEST-2026-12-13',
    detectedAt: signal.detectedAt ?? '2026-12-13T20:00:00.000Z',
    direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket', cheapYesAsk: 0.51, expensiveNoAsk: 0.46 },
    grossCost: 0.97,
    fees: 0.003,
    netCost: signal.netCost ?? 0.973,
    grossEdgePct: 0.03,
    netEdgePct: 0.027,
    estContracts: 1000,
    maxContracts: 500,
    maxProfitUsd: 13.5,
    pair: {
      eventKey: signal.eventKey ?? 'NFL-TEST-2026-12-13',
      quotes: [
        {
          venue: 'kalshi',
          eventKey: 'NFL-TEST-2026-12-13',
          marketId: 'KXTEST-TEAM',
          marketQuestion: 'Test team wins',
          outcome: 'YES',
          bidPrice: 0.5,
          askPrice: 0.51,
          marketUrl: 'https://kalshi.com/markets/KXTEST-TEAM',
          closeTime: '2026-12-14T01:00:00Z',
          resolutionSource: 'Official NFL game result',
          asOf: '2026-12-13T20:00:00Z',
        },
        {
          venue: 'polymarket',
          eventKey: 'NFL-TEST-2026-12-13',
          marketId: 'pm-market',
          marketQuestion: 'Test team wins',
          outcome: 'YES',
          bidPrice: 0.53,
          askPrice: 0.54,
          marketUrl: 'https://polymarket.com/x',
          closeTime: '2026-12-14T01:00:00Z',
          resolutionSource: 'Official NFL game result',
          asOf: '2026-12-13T20:00:00Z',
        },
      ],
    },
  }
  return { type: 'signal', signalId: base.signalId, firstSeenAt: base.detectedAt, signal: { ...base, ...signal } }
}

function reader(byTicker: Record<string, { status: string; result?: string; close_time: string }>): MarketStatusReader {
  return {
    async getMarket(ticker: string) {
      const hit = byTicker[ticker]
      if (!hit) throw new Error(`no market ${ticker}`)
      return hit
    },
  }
}

describe('fetchSettlements', () => {
  it('annotates signals whose event has finalized', async () => {
    const signals = [stored()]
    const settlements = await fetchSettlements(
      reader({ 'KXTEST-TEAM': { status: 'finalized', result: 'yes', close_time: '2026-12-14T01:00:00Z' } }),
      signals,
    )
    const info = settlements.get('sig_test0000000000')
    expect(info?.result).toBe('yes')
    expect(info?.payoutUsd).toBe(1)
    expect(info?.edgePerPackageUsd).toBeCloseTo(0.027, 4)
  })

  it('leaves active markets unsettled', async () => {
    const signals = [stored()]
    const settlements = await fetchSettlements(
      reader({ 'KXTEST-TEAM': { status: 'active', close_time: '2026-12-14T01:00:00Z' } }),
      signals,
    )
    expect(settlements.size).toBe(0)
  })

  it('keeps going when one market fetch fails', async () => {
    const signals = [
      stored({ signalId: 'sig_aaaa', eventKey: 'NFL-A-2026-12-13' }),
      stored({ signalId: 'sig_bbbb', eventKey: 'NFL-B-2026-12-13' }),
    ]
    const flaky: MarketStatusReader = {
      async getMarket(ticker: string) {
        if (ticker === 'KXTEST-TEAM') throw new Error('boom')
        return { status: 'finalized', result: 'no', close_time: '2026-12-15T01:00:00Z' }
      },
    }
    const settlements = await fetchSettlements(flaky, signals)
    expect(settlements.get('sig_aaaa')).toBeUndefined()
    expect(settlements.get('sig_bbbb')).toBeUndefined()
  })

  it('computes edge per package from each signal own net cost', async () => {
    const signals = [stored({ signalId: 'sig_a', netCost: 0.95 }), stored({ signalId: 'sig_b', netCost: 0.99 })]
    const settlements = await fetchSettlements(
      reader({ 'KXTEST-TEAM': { status: 'settled', result: 'no', close_time: '2026-12-15T01:00:00Z' } }),
      signals,
    )
    expect(settlements.get('sig_a')?.edgePerPackageUsd).toBeCloseTo(0.05, 4)
    expect(settlements.get('sig_b')?.edgePerPackageUsd).toBeCloseTo(0.01, 4)
  })
})
