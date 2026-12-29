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
  takerFallbackIocNow,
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
  /** v0.93A/B: book snapshots returned in call order (the last repeats). */
  pmBooks?: Array<{ bids?: Array<{ px: { value: string; currency: string }; qty: string }>; offers?: Array<{ px: { value: string; currency: string }; qty: string }> }>
}

function mockClients(opts: MockOptions = {}) {
  const calls: string[] = []
  const restOrders: PmUsOrderPreviewRequest[] = []
  let bookCalls = 0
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
      // v0.93A/B: no book by default — the maker path falls back to cap/floor pricing, which is
      // exactly the pre-v0.93 behavior these fixtures were written against.
      getMarketBook: vi.fn(async () => {
        const b = opts.pmBooks?.[Math.min(bookCalls++, opts.pmBooks.length - 1)]
        if (!b) throw new Error('no book in mock')
        return { marketSlug: 'cpc-btc-above-day-2026-12-26-40000', ...b }
      }),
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

/** Wide-gap BUY_LONG plan: Kalshi NO 0.40 vs PM US YES 0.42 → NO_KALSHI__YES_PMUS, gross ~17%. */
function longPlan(): MicroArbPlan {
  const quotes: MicroArbMarketQuotes = {
    kalshiTicker: 'KXBTCD-26DEC2617-T49999.99',
    pmUsSlug: 'cpc-btc-above-day-2026-12-26-50000',
    kalshi: { yesBid: 0.59, yesAsk: 0.6, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-25T20:00:00Z' },
    polymarketUs: { yesBid: 0.41, yesAsk: 0.42, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-25T20:00:00Z' },
  }
  const plan = planMicroArb(quotes, { clipUsdPerLeg: 10, pmUsFeeProfile: 'api_promo' })
  if (!plan) throw new Error('expected long quotes to produce a plan')
  if (plan.polymarketUs.order.intent !== 'ORDER_INTENT_BUY_LONG') throw new Error('fixture must be a BUY_LONG plan')
  return plan
}

const kLeg10At49 = { status: 'filled' as const, filledContracts: 10, avgContractPrice: 0.49, feeUsd: 0.049 }

describe('v0.93A — front-of-queue rest pricing', () => {
  it('BUY_LONG rests at bestBid + 1 tick when that beats the deep ceiling', () => {
    const rest = buildMakerRestOrder(longPlan(), kLeg10At49, MAKER, { yesBestBid: 0.4, yesBestAsk: 0.5 })!
    expect(Number(rest.order.price.value)).toBe(0.41)
    expect(rest.priceSource).toBe('front_plus_tick')
    expect(rest.bookNow).toEqual({ yesBestBid: 0.4, yesBestAsk: 0.5 })
  })

  it('BUY_LONG never rests above the margin ceiling — the cap binds and says so', () => {
    const rest = buildMakerRestOrder(longPlan(), kLeg10At49, MAKER, { yesBestBid: 0.42, yesBestAsk: 0.5 })!
    expect(Number(rest.order.price.value)).toBe(0.43)
    expect(rest.priceSource).toBe('cap')
  })

  it('BUY_LONG without a book keeps the pre-v0.93 ceiling price and receipts it', () => {
    const rest = buildMakerRestOrder(longPlan(), kLeg10At49, MAKER)!
    expect(Number(rest.order.price.value)).toBe(0.43)
    expect(rest.priceSource).toBe('book_unavailable')
  })

  it('BUY_SHORT keeps the margin floor (already the fill-optimal legal price)', () => {
    const rest = buildMakerRestOrder(widePlan(), kLeg10At49, MAKER, { yesBestBid: 0.4, yesBestAsk: 0.5 })!
    expect(rest.priceSource).toBe('floor_margin')
    expect(Number(rest.order.price.value)).toBeCloseTo(1 - rest.pricePerContract, 2)
  })
})

describe('v0.93B — one re-rest before unwind', () => {
  it('rest expiry + completion reachable at the touch → takes the IOC retry and hedges', async () => {
    const plan = longPlan()
    let placedCount = 0
    const { clients, calls, restOrders } = mockClients({
      pmBooks: [
        { bids: [{ px: { value: '0.4000', currency: 'USD' }, qty: '100' }], offers: [{ px: { value: '0.5000', currency: 'USD' }, qty: '100' }] },
        { bids: [{ px: { value: '0.4000', currency: 'USD' }, qty: '100' }], offers: [{ px: { value: '0.4000', currency: 'USD' }, qty: '100' }] },
      ],
      pmPlace: async (order, key) => {
        placedCount += 1
        return { id: key.startsWith('sri-') ? 'p-ord-ioc' : `p-ord-rest-${placedCount}` } as PmUsOrderResponse
      },
      pmGetOrder: async (id): Promise<PmUsOrder> =>
        id === 'p-ord-ioc'
          ? { id, marketSlug: 'cpc-btc-above-day-2026-12-26-50000', state: 'ORDER_STATE_FILLED', cumQuantity: plan.contracts, avgPx: { value: '0.4000', currency: 'USD' } }
          : { id, marketSlug: 'cpc-btc-above-day-2026-12-26-50000', state: 'ORDER_STATE_LIVE', cumQuantity: 0 },
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: { ...MAKER, maxRestRetries: 1 },
      now: fakeNow(),
    })
    expect(res.outcome).toBe('hedged')
    expect(res.hedgedContracts).toBe(plan.contracts)
    // One GTC rest, then the IOC — never a second rest.
    expect(restOrders.filter((o) => o.tif === 'TIME_IN_FORCE_GOOD_TILL_CANCEL')).toHaveLength(1)
    expect(restOrders.filter((o) => o.tif === 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL')).toHaveLength(1)
    expect(calls.some((c) => c.includes('TIME_IN_FORCE_IMMEDIATE_OR_CANCEL') && c.includes('sri-'))).toBe(true)
    const kinds = ledger.events.map((e: MicroArbLiveEvent) => e.kind)
    expect(kinds).toContain('arb_maker_retry')
    expect(state.halted).toBe(false)
  })

  it('rest expiry + completion NOT reachable → exactly one more rest, then the shared unwind', async () => {
    const plan = widePlan()
    const { clients, calls, restOrders } = mockClients({
      pmBooks: [
        { bids: [{ px: { value: '0.4000', currency: 'USD' }, qty: '100' }], offers: [{ px: { value: '0.5000', currency: 'USD' }, qty: '100' }] },
      ],
      pmGetOrder: async (id): Promise<PmUsOrder> => ({ id, marketSlug: 'cpc-btc-above-day-2026-12-26-40000', state: 'ORDER_STATE_LIVE', cumQuantity: 0 }),
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: { ...MAKER, maxRestRetries: 1 },
      now: fakeNow(),
    })
    expect(res.outcome).toBe('unwound')
    // Two rests total (initial + one retry), both GTC; exactly one unwind sell.
    expect(restOrders.filter((o) => o.tif === 'TIME_IN_FORCE_GOOD_TILL_CANCEL')).toHaveLength(2)
    expect(calls.filter((c) => c.startsWith('kalshi:sell'))).toHaveLength(1)
    const rests = ledger.events.filter((e): e is Extract<MicroArbLiveEvent, { kind: 'arb_maker_rest_start' }> => e.kind === 'arb_maker_rest_start')
    expect(rests.map((r) => r.retry)).toEqual([0, 1])
    expect(ledger.events.some((e) => e.kind === 'arb_maker_retry')).toBe(false)
  })

  it('maxRestRetries 0 restores single-rest behavior even when the retry book is reachable', async () => {
    const plan = longPlan()
    const { clients, restOrders } = mockClients({
      pmBooks: [
        { bids: [{ px: { value: '0.4000', currency: 'USD' }, qty: '100' }], offers: [{ px: { value: '0.5000', currency: 'USD' }, qty: '100' }] },
        { bids: [{ px: { value: '0.4000', currency: 'USD' }, qty: '100' }], offers: [{ px: { value: '0.4000', currency: 'USD' }, qty: '100' }] },
      ],
      pmGetOrder: async (id): Promise<PmUsOrder> => ({ id, marketSlug: 'cpc-btc-above-day-2026-12-26-50000', state: 'ORDER_STATE_LIVE', cumQuantity: 0 }),
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: { ...MAKER, maxRestRetries: 0 },
      now: fakeNow(),
    })
    expect(res.outcome).toBe('unwound')
    expect(restOrders).toHaveLength(1)
  })

  it('an unreadable retry book means no blind retry — straight to the unwind', async () => {
    const plan = longPlan()
    const { clients, restOrders } = mockClients({
      // No pmBooks: the mock book throws, so fetchBookNow is undefined at retry time.
      pmGetOrder: async (id): Promise<PmUsOrder> => ({ id, marketSlug: 'cpc-btc-above-day-2026-12-26-50000', state: 'ORDER_STATE_LIVE', cumQuantity: 0 }),
    })
    const res = await executeMicroArbAttempt(clients, new MemoryMicroArbLiveLedger(), plan, freshState(), {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: { ...MAKER, maxRestRetries: 1 },
      now: fakeNow(),
    })
    expect(res.outcome).toBe('unwound')
    expect(restOrders).toHaveLength(1)
  })
})

describe('v0.98 — taker-fallback completion (final rest expiry)', () => {
  const FALLBACK = { maxVelocityCentsPer10s: 6 }
  const quiet = () => ({ c10: 1, c30: 1 })
  /**
   * Book sequence: [0] initial rest pricing · [1] retry check with the bid collapsed (not
   * reachable even fee-free → one re-rest) · [2] fallback read with the bid recovered. Rests stay
   * LIVE (expire); the fallback IOC fills.
   */
  const booksReachableAtFallback = [
    { bids: [{ px: { value: '0.4000', currency: 'USD' }, qty: '100' }], offers: [{ px: { value: '0.6000', currency: 'USD' }, qty: '100' }] },
    { bids: [{ px: { value: '0.2000', currency: 'USD' }, qty: '100' }], offers: [{ px: { value: '0.6000', currency: 'USD' }, qty: '100' }] },
    { bids: [{ px: { value: '0.5500', currency: 'USD' }, qty: '100' }], offers: [{ px: { value: '0.6000', currency: 'USD' }, qty: '100' }] },
  ]

  it('final rest expiry + completion reachable after the taker fee → IOC, hedged', async () => {
    const plan = widePlan()
    const { clients, calls, restOrders } = mockClients({
      pmBooks: booksReachableAtFallback,
      pmPlace: async (order, key) => ({ id: key.startsWith('srf-') ? 'p-ord-fb' : `p-ord-${key}` }) as PmUsOrderResponse,
      pmGetOrder: async (id): Promise<PmUsOrder> =>
        id === 'p-ord-fb'
          ? { id, marketSlug: 'cpc-btc-above-day-2026-12-26-40000', state: 'ORDER_STATE_FILLED', cumQuantity: plan.contracts, avgPx: { value: '0.5500', currency: 'USD' } }
          : { id, marketSlug: 'cpc-btc-above-day-2026-12-26-40000', state: 'ORDER_STATE_LIVE', cumQuantity: 0 },
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: { ...MAKER, maxRestRetries: 1, takerFallback: FALLBACK },
      velocityNow: quiet,
      now: fakeNow(),
    })
    expect(res.outcome).toBe('hedged')
    expect(res.hedgedContracts).toBe(plan.contracts)
    // Two GTC rests, then exactly ONE fallback IOC (never a third rest).
    expect(restOrders.filter((o) => o.tif === 'TIME_IN_FORCE_GOOD_TILL_CANCEL')).toHaveLength(2)
    expect(restOrders.filter((o) => o.tif === 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL')).toHaveLength(1)
    expect(calls.some((c) => c.includes('TIME_IN_FORCE_IMMEDIATE_OR_CANCEL') && c.includes('srf-'))).toBe(true)
    const fb = ledger.events.find((e): e is Extract<MicroArbLiveEvent, { kind: 'arb_maker_taker_fallback' }> => e.kind === 'arb_maker_taker_fallback')
    expect(fb?.action).toBe('ioc')
    expect(fb?.velocityCentsPer10s).toBe(1)
    expect(fb?.netMarginPerPair).toBeGreaterThan(0)
  })

  it('velocity above the completion threshold → skip_velocity receipt, straight to unwind', async () => {
    const plan = widePlan()
    const { clients, calls, restOrders } = mockClients({
      pmBooks: booksReachableAtFallback,
      pmGetOrder: async (id): Promise<PmUsOrder> => ({ id, marketSlug: 'cpc-btc-above-day-2026-12-26-40000', state: 'ORDER_STATE_LIVE', cumQuantity: 0 }),
    })
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fast,
      legOrder: 'fragile_first',
      makerCompletion: { ...MAKER, maxRestRetries: 1, takerFallback: FALLBACK },
      velocityNow: () => ({ c10: 50, c30: 40 }),
      now: fakeNow(),
    })
    expect(res.outcome).toBe('unwound')
    expect(calls.some((c) => c.includes('srf-'))).toBe(false)
    expect(restOrders.filter((o) => o.tif === 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL')).toHaveLength(0)
    const fb = ledger.events.find((e): e is Extract<MicroArbLiveEvent, { kind: 'arb_maker_taker_fallback' }> => e.kind === 'arb_maker_taker_fallback')
    expect(fb?.action).toBe('skip_velocity')
  })

  it('book still unreachable at fallback → skip_no_tick_after_fee receipt, unwind', async () => {
    const plan = widePlan()
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(
      mockClients({
        pmBooks: [booksReachableAtFallback[0]!, booksReachableAtFallback[1]!, booksReachableAtFallback[1]!],
        pmGetOrder: async (id): Promise<PmUsOrder> => ({ id, marketSlug: 'cpc-btc-above-day-2026-12-26-40000', state: 'ORDER_STATE_LIVE', cumQuantity: 0 }),
      }).clients,
      ledger,
      plan,
      freshState(),
      {
        ...fast,
        legOrder: 'fragile_first',
        makerCompletion: { ...MAKER, maxRestRetries: 1, takerFallback: FALLBACK },
        velocityNow: quiet,
        now: fakeNow(),
      },
    )
    expect(res.outcome).toBe('unwound')
    const fb = ledger.events.find((e): e is Extract<MicroArbLiveEvent, { kind: 'arb_maker_taker_fallback' }> => e.kind === 'arb_maker_taker_fallback')
    expect(fb?.action).toBe('skip_no_tick_after_fee')
  })

  it('fallback disabled → exact v0.93 behavior, no fallback receipt', async () => {
    const plan = widePlan()
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(
      mockClients({
        pmBooks: booksReachableAtFallback,
        pmGetOrder: async (id): Promise<PmUsOrder> => ({ id, marketSlug: 'cpc-btc-above-day-2026-12-26-40000', state: 'ORDER_STATE_LIVE', cumQuantity: 0 }),
      }).clients,
      ledger,
      plan,
      freshState(),
      {
        ...fast,
        legOrder: 'fragile_first',
        makerCompletion: { ...MAKER, maxRestRetries: 1 }, // no takerFallback
        velocityNow: quiet,
        now: fakeNow(),
      },
    )
    expect(res.outcome).toBe('unwound')
    expect(ledger.events.some((e) => e.kind === 'arb_maker_taker_fallback')).toBe(false)
  })
})

describe('v0.98 — takerFallbackIocNow (fee-aware margin)', () => {
  const kLeg = { status: 'filled' as const, filledContracts: 10, avgContractPrice: 0.31, feeUsd: 0.01 }
  const feeModel = { costPerContract: (_side: 'yes' | 'no', price: number) => 0.0695 * price * (1 - price) }
  // PM YES leg (BUY_LONG): Kalshi NO @ 0.32 (1 − 0.68 bid) + PM YES @ 0.64 worst case.
  const planPmYes = planMicroArb(
    {
      kalshiTicker: 'KXBTCD-26DEC2617-T39999.99',
      pmUsSlug: 'cpc-btc-above-day-2026-12-26-40000',
      kalshi: { yesBid: 0.68, yesAsk: 0.69, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-25T20:00:00Z' },
      polymarketUs: { yesBid: 0.62, yesAsk: 0.64, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-25T20:00:00Z' },
    },
    { clipUsdPerLeg: 10, pmUsFeeProfile: 'api_standard', minNetEdgePct: 0.001 },
  )!

  it('touch inside the fee-aware margin → IOC at the ask with the margin receipted', () => {
    const cfg = { ...MAKER_COMPLETION_DEFAULTS }
    // Widen the plan's own limit so the fee-aware cap (0.68), not the plan limit, is the binder.
    const plan = { ...planPmYes, polymarketUs: { ...planPmYes.polymarketUs, contractLimitPrice: 0.68 } }
    const ioc = takerFallbackIocNow(plan, kLeg, cfg, { yesBestBid: 0.63, yesBestAsk: 0.66 }, feeModel)
    expect(ioc).not.toBeNull()
    expect(ioc!.yesPrice).toBe(0.66)
    // 1 − 0.31 − 0.001 − 0.66 − 0.0695·0.66·0.34 ≈ 0.0134
    expect(ioc!.netMarginPerPair).toBeCloseTo(0.0134, 3)
  })

  it('the taker fee alone can kill a tick the fee-free cap admits → null', () => {
    const cfg = { ...MAKER_COMPLETION_DEFAULTS }
    const plan = { ...planPmYes, polymarketUs: { ...planPmYes.polymarketUs, contractLimitPrice: 0.68 } }
    // 0.67 passes the fee-free cap (0.68) but 0.67 + 0.0695·0.67·0.33 ≈ 0.6854 > 0.684 → net −0.0014.
    expect(takerFallbackIocNow(plan, kLeg, cfg, { yesBestBid: 0.63, yesBestAsk: 0.67 }, feeModel)).toBeNull()
  })

  it('empty/one-sided book (NaN or missing side) → null, never a NaN order', () => {
    const cfg = { ...MAKER_COMPLETION_DEFAULTS }
    expect(takerFallbackIocNow(planPmYes, kLeg, cfg, { yesBestBid: NaN, yesBestAsk: NaN }, feeModel)).toBeNull()
    expect(takerFallbackIocNow(planPmYes, kLeg, cfg, { yesBestBid: 0.4, yesBestAsk: NaN }, feeModel)).toBeNull()
  })
})

describe('v0.93C — maker-side liquidity preflight (session)', () => {
  function makerSession(pmBidQty: string, pmAskQty: string, makerDepthFactor: number) {
    const records: Array<Record<string, unknown>> = []
    const session = createMicroArbSession({
      pairs: [
        {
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
        } satisfies CuratedUsPairEntry,
      ],
      config: {
        clipUsd: 5,
        priceProtectionCents: 1,
        pmFeeProfile: 'api_standard',
        cooldownMs: 1000,
        live: false,
        maxAttempts: 3,
        makerCompletion: { minGrossEdgePct: 0.04, minWorstCaseNetEdgePct: 0.015 },
        makerDepthFactor,
      },
      log: (obj) => records.push(obj),
      emit: () => {},
    })
    session.setPmShortCapacityUsd(50)
    const ts = new Date().toISOString()
    session.onKalshiBook({ ticker: 'KXBTCD-26DEC2617-T39999.99', top: { yesBid: 0.4, yesAsk: 0.41, yesBidSize: 5000, yesAskSize: 5000 }, recvTs: ts })
    session.onPmUsMessage(
      { marketData: { marketSlug: 'cpc-btc-above-day-2026-12-26-40000', state: 'MARKET_STATE_OPEN', bids: [{ px: { value: '0.5000', currency: 'USD' }, qty: pmBidQty }], offers: [{ px: { value: '0.5100', currency: 'USD' }, qty: pmAskQty }] } },
      ts,
    )
    return { session, records }
  }

  it('a maker-eligible plan with thin rest-side depth dies pre-ticket, loud and counted', () => {
    // YES_KALSHI__NO_PMUS → the rest is a BUY_SHORT (an ask) → the gate reads askSize.
    const { session, records } = makerSession('500', '3', 1.5)
    const stats = session.stats()
    expect(stats.tickets).toBe(0)
    expect(stats.makerDepthRejects).toBe(1)
    expect(stats.pairs[0]!.makerDepthRejects).toBe(1)
    expect(records.some((r) => r.kind === 'maker_depth_reject')).toBe(true)
  })

  it('the same signal tickets when the rest side is deep', () => {
    const { session, records } = makerSession('500', '500', 1.5)
    expect(session.stats().tickets).toBe(1)
    expect(session.stats().makerDepthRejects).toBe(0)
    expect(records.some((r) => r.kind === 'shadow_ticket')).toBe(true)
  })

  it('factor 0 disables the gate — previous semantics preserved', () => {
    const { session } = makerSession('500', '3', 0)
    expect(session.stats().tickets).toBe(1)
    expect(session.stats().makerDepthRejects).toBe(0)
  })
})
