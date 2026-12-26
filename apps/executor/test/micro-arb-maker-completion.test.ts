import { describe, expect, it, vi } from 'vitest'
import type { CuratedUsPairEntry } from '@spreadradar/domain'
import type { PlacedOrder } from '@spreadradar/kalshi-client'
import type { PmUsOrder, PmUsOrderResponse } from '@spreadradar/polymarket-us-client'
import { planMicroArb, type MicroArbMarketQuotes, type MicroArbPlan } from '../src/micro-arb/plan.js'
import { createMicroArbSession } from '../src/micro-arb/session.js'
import {
  buildMakerRestOrder,
  executeMicroArbAttempt,
  MAKER_COMPLETION_DEFAULTS,
  MemoryMicroArbLiveLedger,
  type MakerCompletionConfig,
  type MicroArbLiveClients,
  type MicroArbLiveEvent,
  type MicroArbSessionState,
} from '../src/micro-arb/live.js'

/**
 * Profit-completion changes 2+3 (spec 2026-12-24), executor lane. Fixture shapes come from the
 * Dec 24 ledger (the −$0.50 session): Kalshi fills reliably, PM US's phantom quotes can't be
 * raced — so wide gaps rest the completing quote instead (the shout trade).
 */

/** Wide-gap plan: Kalshi YES 0.40/0.41 vs PM US YES 0.50/0.51 → YES_KALSHI__NO_PMUS, gross 9%. */
function widePlan(): MicroArbPlan {
  const quotes: MicroArbMarketQuotes = {
    kalshiTicker: 'KXBTCD-26DEC2617-T39999.99',
    pmUsSlug: 'cpc-btc-above-day-2026-12-26-40000',
    kalshi: { yesBid: 0.4, yesAsk: 0.41, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-25T20:00:00Z' },
    polymarketUs: { yesBid: 0.5, yesAsk: 0.51, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-25T20:00:00Z' },
  }
  const plan = planMicroArb(quotes, { clipUsdPerLeg: 10, pmUsFeeProfile: 'api_promo' })
  if (!plan) throw new Error('expected wide quotes to produce a plan')
  return plan
}

/** Narrow-gap plan (gross ~3.6%) — must stay on the fragile-first path even with maker enabled. */
function narrowPlan(): MicroArbPlan {
  const quotes: MicroArbMarketQuotes = {
    kalshiTicker: 'KXBTCD-26DEC2617-T39999.99',
    pmUsSlug: 'cpc-btc-above-day-2026-12-26-40000',
    kalshi: { yesBid: 0.482, yesAsk: 0.487, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-25T20:00:00Z' },
    polymarketUs: { yesBid: 0.523, yesAsk: 0.528, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-25T20:00:00Z' },
  }
  // minNetEdgePct relaxed for the fixture so fees don't kill the plan — the maker qualifier in
  // live.ts gates on gross + worst-case, and this plan's gross stays under the 4% bar.
  const plan = planMicroArb(quotes, { clipUsdPerLeg: 10, pmUsFeeProfile: 'api_promo', minNetEdgePct: 0.01 })
  if (!plan) throw new Error('expected narrow quotes to produce a plan')
  return plan
}

const MAKER: MakerCompletionConfig = { ...MAKER_COMPLETION_DEFAULTS, ttlMs: 2_000 }

function placed(orderId: string, fillCount: number, price: number): PlacedOrder {
  return { orderId, fillCount, remainingCount: 0, averageFillPriceDollars: price, tsMs: Date.now() }
}

interface MockOptions {
  kalshiCreate?: MicroArbLiveClients['kalshi']['createOrder']
  pmPlace?: MicroArbLiveClients['polymarketUs']['placeOrder']
  pmGetOrder?: MicroArbLiveClients['polymarketUs']['getOrder']
}

function mockClients(opts: MockOptions = {}) {
  const calls: string[] = []
  const restOrders: PmUsOrderPreviewRequest[] = []
  const clients: MicroArbLiveClients = {
    kalshi: {
      getBalance: vi.fn(async () => ({ balanceDollars: 50 })),
      createOrder: vi.fn(async (params) => {
        calls.push(`kalshi:${params.action}:${params.side}:${params.count}`)
        if (opts.kalshiCreate) return opts.kalshiCreate(params)
        const price = params.side === 'yes' ? params.priceDollars : 1 - params.priceDollars
        return placed('k-ord-1', params.count, price)
      }),
      listOrders: vi.fn(async () => []),
      listFills: vi.fn(async () => []),
    },
    polymarketUs: {
      getBalances: vi.fn(async () => ({ balances: [{ currency: 'USD', currentBalance: 50, buyingPower: 50 }] })),
      getPortfolioPositions: vi.fn(async () => ({ positions: {} })),
      placeOrder: vi.fn(async (order, key) => {
        calls.push(`pmus:${order.intent}:${order.quantity}:${order.tif}:${key}`)
        restOrders.push(order)
        if (opts.pmPlace) return opts.pmPlace(order, key)
        return { id: 'p-ord-1' } as PmUsOrderResponse
      }),
      getOrder: vi.fn(
        opts.pmGetOrder ??
          (async (id): Promise<PmUsOrder> => ({
            id,
            marketSlug: 'cpc-btc-above-day-2026-12-26-40000',
            state: 'ORDER_STATE_CANCELED',
            cumQuantity: 0,
          })),
      ),
      getOpenOrders: vi.fn(async () => ({ orders: [] })),
      cancelAllOrders: vi.fn(async () => ({})),
    },
  }
  return { clients, calls, restOrders }
}

function freshState(overrides: Partial<MicroArbSessionState> = {}): MicroArbSessionState {
  return { attemptsUsed: 0, realizedPnlUsd: 0, halted: false, ...overrides }
}

/** Fake clock advancing 600ms per read so the maker TTL loop runs without real time. */
function fakeNow(startMs = 1_700_000_000_000) {
  let t = startMs
  return () => new Date((t += 600))
}

const fast = { sleep: async (): Promise<void> => {}, reconcileDelayMs: 0 }

describe('buildMakerRestOrder', () => {
  it('rests at min(margin cap, plan limit), rounded DOWN to the tick, YES-side converted', () => {
    const plan = widePlan()
    const kLeg = { status: 'filled' as const, filledContracts: plan.contracts, avgContractPrice: 0.42, feeUsd: 0.19 }
    const rest = buildMakerRestOrder(plan, kLeg, MAKER)!
    expect(rest).not.toBeNull()
    // cap = 1 − 0.42 − (0.19/19) − 0.005 ≈ 0.565 → floor tick 0.56; plan pLimit 0.51 wins.
    expect(rest.priceCapPerContract).toBeCloseTo(0.56, 2)
    expect(rest.pricePerContract).toBe(0.51)
    expect(rest.order.tif).toBe('TIME_IN_FORCE_GOOD_TILL_CANCEL')
    expect(rest.order.quantity).toBe(plan.contracts)
    expect(rest.order.intent).toBe('ORDER_INTENT_BUY_SHORT')
    expect(rest.order.price.value).toBe((1 - 0.51).toFixed(4)) // NO-side 0.51 ⟺ YES 0.49
  })

  it('uses the margin cap when it sits below the plan limit', () => {
    const plan = widePlan()
    const kLeg = { status: 'filled' as const, filledContracts: plan.contracts, avgContractPrice: 0.48, feeUsd: 0.19 }
    const rest = buildMakerRestOrder(plan, kLeg, MAKER)!
    // cap = 1 − 0.48 − 0.01 − 0.005 = 0.505 → floor 0.50, below pLimit 0.51.
    expect(rest.pricePerContract).toBe(0.5)
    expect(rest.order.price.value).toBe('0.5000')
  })

  it('refuses to rest when no tick completes the arb with margin', () => {
    const plan = widePlan()
    const kLeg = { status: 'filled' as const, filledContracts: plan.contracts, avgContractPrice: 0.99, feeUsd: 0.01 }
    expect(buildMakerRestOrder(plan, kLeg, MAKER)).toBeNull()
  })
})

describe('executeMicroArbAttempt — maker-completion (the shout trade)', () => {
  it('wide gap: Kalshi taker fills, PM rest fills → hedged, maker fee $0, positive P&L', async () => {
    const plan = widePlan()
    expect(plan.detectionGrossEdgePct).toBeGreaterThanOrEqual(0.04)
    expect(plan.worstCaseNetEdgePct).toBeGreaterThanOrEqual(0.015)
    const { clients, calls, restOrders } = mockClients({
      pmGetOrder: async (id): Promise<PmUsOrder> => ({
        id,
        marketSlug: 'cpc-btc-above-day-2026-12-26-40000',
        state: 'ORDER_STATE_FILLED',
        cumQuantity: plan.contracts,
        avgPx: { value: '0.4900', currency: 'USD' },
      }),
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: MAKER,
      now: fakeNow(),
    })
    expect(res.outcome).toBe('hedged')
    expect(res.hedgedContracts).toBe(plan.contracts)
    expect(res.residualContracts).toBe(0)
    expect(res.attemptPnlUsd).toBeGreaterThan(0)
    expect(state.halted).toBe(false)
    // Kalshi taker fired; PM order was a RESTING GTC limit, never an IOC.
    expect(calls.filter((c) => c.startsWith('kalshi:buy'))).toHaveLength(1)
    expect(restOrders[0]!.tif).toBe('TIME_IN_FORCE_GOOD_TILL_CANCEL')
    // Ledger story: mode named, rest receipt, PM leg filled with maker-fee note, clean end.
    const kinds = ledger.events.map((e: MicroArbLiveEvent) => e.kind)
    expect(kinds).toContain('arb_maker_rest_start')
    const start = ledger.events.find((e) => e.kind === 'arb_attempt_start') as Extract<MicroArbLiveEvent, { kind: 'arb_attempt_start' }>
    expect(start.legOrder).toBe('maker_completion')
    const pLeg = ledger.events.find(
      (e): e is Extract<MicroArbLiveEvent, { kind: 'arb_leg_result' }> => e.kind === 'arb_leg_result' && e.venue === 'polymarket_us',
    )!
    expect(pLeg.status).toBe('filled')
    expect(pLeg.feeUsd).toBe(0)
    expect(pLeg.error).toMatch(/makers pay 0/)
  })

  it('TTL expiry: cancel-on-expiry, Kalshi unwound, bounded negative P&L, no halt', async () => {
    const plan = widePlan()
    const { clients, calls } = mockClients({
      pmGetOrder: async (id): Promise<PmUsOrder> => ({
        id,
        marketSlug: 'cpc-btc-above-day-2026-12-26-40000',
        state: 'ORDER_STATE_LIVE',
        cumQuantity: 0,
      }),
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: MAKER,
      now: fakeNow(),
    })
    expect(res.outcome).toBe('unwound')
    expect(res.hedgedContracts).toBe(0)
    expect(res.residualContracts).toBe(0)
    expect(res.attemptPnlUsd).toBeLessThan(0)
    expect(res.attemptPnlUsd).toBeGreaterThan(-15)
    expect(state.halted).toBe(false)
    // One buy + one unwind sell on Kalshi; PM cancel fired.
    expect(calls.filter((c) => c.startsWith('kalshi:buy'))).toHaveLength(1)
    expect(calls.filter((c) => c.startsWith('kalshi:sell'))).toHaveLength(1)
    expect(clients.polymarketUs.cancelAllOrders).toHaveBeenCalledWith(['cpc-btc-above-day-2026-12-26-40000'])
  })

  it('Kalshi miss: $0, no PM rest exists', async () => {
    const plan = widePlan()
    const { clients, calls, restOrders } = mockClients({
      kalshiCreate: async () => placed('k-ord-0', 0, 0.42),
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: MAKER,
      now: fakeNow(),
    })
    expect(res.outcome).toBe('no_fill')
    expect(res.attemptPnlUsd).toBe(0)
    expect(restOrders).toHaveLength(0)
    expect(calls.filter((c) => c.startsWith('kalshi:buy'))).toHaveLength(1)
  })

  it('partial fill by TTL: hedged portion pairs, remainder unwound', async () => {
    const plan = widePlan()
    const half = Math.floor(plan.contracts / 2)
    const { clients } = mockClients({
      pmGetOrder: async (id): Promise<PmUsOrder> => ({
        id,
        marketSlug: 'cpc-btc-above-day-2026-12-26-40000',
        state: 'ORDER_STATE_LIVE',
        cumQuantity: half,
        avgPx: { value: '0.4900', currency: 'USD' },
      }),
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: MAKER,
      now: fakeNow(),
    })
    expect(res.outcome).toBe('unwound')
    expect(res.hedgedContracts).toBe(half)
    expect(res.residualContracts).toBe(0)
    expect(res.attemptPnlUsd).toBeLessThan(res.hedgedContracts * 0.1) // unwind drag dominates
  })

  it('rest placement rejected: unwind Kalshi, halt for reconciliation', async () => {
    const plan = widePlan()
    const { clients } = mockClients({
      pmPlace: async () => {
        throw new Error('gateway 500')
      },
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: MAKER,
      now: fakeNow(),
    })
    expect(res.outcome).toBe('manual_intervention_required')
    expect(state.halted).toBe(true)
    expect(res.residualContracts).toBe(0) // the naked Kalshi leg was unwound by the shared tail
    expect(clients.polymarketUs.getOrder).not.toHaveBeenCalled()
  })

  it('narrow gap ignores the maker config and stays fragile-first (IOC, PM first)', async () => {
    const plan = narrowPlan()
    expect(plan.detectionGrossEdgePct).toBeLessThan(0.04)
    const { clients, calls, restOrders } = mockClients()
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: MAKER,
      now: fakeNow(),
    })
    expect(res.outcome).toBe('no_fill') // PM leg missed in the mock → fragile-first aborts before Kalshi exists
    // PM fired FIRST and as an IOC — no GTC rest exists, and no Kalshi order was ever sent.
    expect(calls.filter((c) => c.startsWith('pmus:'))).toHaveLength(1)
    expect(calls.filter((c) => c.startsWith('kalshi:buy'))).toHaveLength(0)
    expect(restOrders[0]!.tif).toBe('TIME_IN_FORCE_IMMEDIATE_OR_CANCEL')
    const start = ledger.events.find((e) => e.kind === 'arb_attempt_start') as Extract<MicroArbLiveEvent, { kind: 'arb_attempt_start' }>
    expect(start.legOrder).toBe('fragile_first')
  })
})

describe('change 2 — PM US depth gate (session)', () => {
  function btcPair(): CuratedUsPairEntry {
    return {
      eventKey: 'CRYPTO-BTC-ABOVE-40000-12-26-K-US',
      legVenue: 'kalshi',
      kalshiTicker: 'KXBTCD-26DEC2617-T39999.99',
      kalshiSide: 'YES',
      polymarketUsSlug: 'cpc-btc-above-day-2026-12-26-40000',
      polymarketUsEventSlug: 'btc-above-day-2026-12-26',
      polymarketUsLeague: 'crypto',
      polymarketUsYesLabel: 'Yes',
      resolutionSource: 'CF Benchmarks BRTI',
      closeTime: '2099-01-01T00:00:00Z',
      resolutionAudit: { audited: true, auditor: 'fixture', auditedAt: '2026-12-25T00:00:00Z', notes: 'fixture' },
      notes: 'fixture',
      active: true,
    }
  }

  function makeSession(pmBidQty: string, pmAskQty: string) {
    const records: Array<Record<string, unknown>> = []
    const session = createMicroArbSession({
      pairs: [btcPair()],
      config: {
        clipUsd: 5,
        priceProtectionCents: 1,
        pmFeeProfile: 'api_standard',
        cooldownMs: 1000,
        live: false,
        maxAttempts: 3,
        pmDepthFactor: 1.5,
      },
      log: (obj) => records.push(obj),
      emit: () => {},
    })
    // The runner feeds PM US buying power from the background preflight; a NO-buy leg sizes
    // to zero without it.
    session.setPmShortCapacityUsd(50)
    const ts = new Date().toISOString()
    // YES_KALSHI__NO_PMUS setup: buy Kalshi YES @ ≤0.41+ slip, buy PM US NO against its YES bid.
    session.onKalshiBook({
      ticker: 'KXBTCD-26DEC2617-T39999.99',
      top: { yesBid: 0.4, yesAsk: 0.41, yesBidSize: 5000, yesAskSize: 5000 },
      recvTs: ts,
    })
    session.onPmUsMessage(
      {
        marketData: {
          marketSlug: 'cpc-btc-above-day-2026-12-26-40000',
          state: 'MARKET_STATE_OPEN',
          bids: [{ px: { value: '0.5000', currency: 'USD' }, qty: pmBidQty }],
          offers: [{ px: { value: '0.5100', currency: 'USD' }, qty: pmAskQty }],
        },
      },
      ts,
    )
    return { session, records }
  }

  it('eats the mirage: PM displayed depth under 1.5× the clip never tickets, and is counted', () => {
    const { session, records } = makeSession('3', '3')
    const stats = session.stats()
    expect(stats.tickets).toBe(0)
    expect(stats.depthRejects).toBe(1)
    expect(stats.pairs[0]!.depthRejects).toBe(1)
    expect(records.some((r) => r.kind === 'pm_depth_reject')).toBe(true)
  })

  it('passes the same signal when the book is deep', () => {
    const { session, records } = makeSession('500', '500')
    const stats = session.stats()
    expect(stats.tickets).toBe(1)
    expect(stats.depthRejects).toBe(0)
    expect(records.some((r) => r.kind === 'shadow_ticket')).toBe(true)
  })

  it('gate off (factor 0) tickets even the mirage — previous semantics preserved', () => {
    const records: Array<Record<string, unknown>> = []
    const session = createMicroArbSession({
      pairs: [btcPair()],
      config: {
        clipUsd: 5,
        priceProtectionCents: 1,
        pmFeeProfile: 'api_standard',
        cooldownMs: 1000,
        live: false,
        maxAttempts: 3,
        pmDepthFactor: 0,
      },
      log: (obj) => records.push(obj),
      emit: () => {},
    })
    // The runner feeds PM US buying power from the background preflight; a NO-buy leg sizes
    // to zero without it.
    session.setPmShortCapacityUsd(50)
    const ts = new Date().toISOString()
    session.onKalshiBook({
      ticker: 'KXBTCD-26DEC2617-T39999.99',
      top: { yesBid: 0.4, yesAsk: 0.41, yesBidSize: 5000, yesAskSize: 5000 },
      recvTs: ts,
    })
    session.onPmUsMessage(
      {
        marketData: {
          marketSlug: 'cpc-btc-above-day-2026-12-26-40000',
          state: 'MARKET_STATE_OPEN',
          bids: [{ px: { value: '0.5000', currency: 'USD' }, qty: '3' }],
          offers: [{ px: { value: '0.5100', currency: 'USD' }, qty: '3' }],
        },
      },
      ts,
    )
    expect(session.stats().tickets).toBe(1)
    expect(session.stats().depthRejects).toBe(0)
  })
})
