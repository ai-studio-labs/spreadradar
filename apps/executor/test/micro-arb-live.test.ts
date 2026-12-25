import { describe, expect, it, vi } from 'vitest'
import type { PlacedOrder } from '@spreadradar/kalshi-client'
import type { PmUsOrder, PmUsOrderResponse } from '@spreadradar/polymarket-us-client'
import { planMicroArb, type MicroArbMarketQuotes, type MicroArbPlan } from '../src/micro-arb/plan.js'
import {
  buildUnwindOrder,
  executeMicroArbAttempt,
  MemoryMicroArbLiveLedger,
  PM_US_ORDER_STATE_POLLS,
  type MicroArbLiveClients,
  type MicroArbLiveEvent,
  type MicroArbSessionState,
} from '../src/micro-arb/live.js'

/** Fixture plan built on the promo fee schedule; the executor under test runs on its own default. */
function makePlan(kalshiBid: number, kalshiAsk: number, pmBid: number, pmAsk: number): MicroArbPlan {
  const quotes: MicroArbMarketQuotes = {
    kalshiTicker: 'KXNBAGAME-26DEC19LALDEN-LAL',
    pmUsSlug: 'aec-nba-lal-den-2026-12-19',
    kalshi: { yesBid: kalshiBid, yesAsk: kalshiAsk, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-19T19:00:00Z' },
    polymarketUs: { yesBid: pmBid, yesAsk: pmAsk, yesBidSize: 4000, yesAskSize: 4000, asOf: '2026-12-19T19:00:00Z' },
  }
  const plan = planMicroArb(quotes, { clipUsdPerLeg: 10, pmUsFeeProfile: 'api_promo' })
  if (!plan) throw new Error('expected test quotes to produce a plan')
  return plan
}

function placed(orderId: string, fillCount: number, price: number): PlacedOrder {
  return { orderId, fillCount, remainingCount: 0, averageFillPriceDollars: price, tsMs: Date.now() }
}

function pmFilled(id: string, qty: number, yesPrice: number): PmUsOrderResponse {
  return {
    id,
    executions: [
      {
        id: `ex-${id}`,
        order: { id, marketSlug: 'aec-nba-lal-den-2026-12-19' },
        lastShares: String(qty),
        lastPx: { value: yesPrice.toFixed(4), currency: 'USD' },
        type: 'EXECUTION_TYPE_FILL',
      },
    ],
  }
}

interface MockOptions {
  kalshiBalance?: number
  pmBuyingPower?: number
  kalshiCreate?: MicroArbLiveClients['kalshi']['createOrder']
  pmPlace?: MicroArbLiveClients['polymarketUs']['placeOrder']
  kalshiOrders?: MicroArbLiveClients['kalshi']['listOrders']
  kalshiFills?: MicroArbLiveClients['kalshi']['listFills']
  pmPositions?: MicroArbLiveClients['polymarketUs']['getPortfolioPositions']
}

function mockClients(opts: MockOptions = {}) {
  const calls: string[] = []
  const clients: MicroArbLiveClients = {
    kalshi: {
      getBalance: vi.fn(async () => ({ balanceDollars: opts.kalshiBalance ?? 50 })),
      createOrder: vi.fn(async (params) => {
        calls.push(`kalshi:${params.action}:${params.side}:${params.count}`)
        if (opts.kalshiCreate) return opts.kalshiCreate(params)
        const price = params.side === 'yes' ? params.priceDollars : 1 - params.priceDollars
        return placed('k-ord-1', params.count, price)
      }),
      listOrders: vi.fn(opts.kalshiOrders ?? (async () => [])),
      listFills: vi.fn(opts.kalshiFills ?? (async () => [])),
    },
    polymarketUs: {
      getBalances: vi.fn(async () => ({
        balances: [{ currency: 'USD', currentBalance: opts.pmBuyingPower ?? 50, buyingPower: opts.pmBuyingPower ?? 50 }],
      })),
      getPortfolioPositions: vi.fn(
        opts.pmPositions ?? (async () => ({ positions: {} })),
      ),
      placeOrder: vi.fn(async (order, key) => {
        calls.push(`pmus:${order.intent}:${order.quantity}:${key}`)
        if (opts.pmPlace) return opts.pmPlace(order, key)
        const yesPx = Number(order.price.value)
        return pmFilled('p-ord-1', order.quantity, yesPx)
      }),
      getOrder: vi.fn(
        async (id): Promise<PmUsOrder> => ({
          id,
          marketSlug: 'aec-nba-lal-den-2026-12-19',
          state: 'ORDER_STATE_CANCELED',
          cumQuantity: 0,
        }),
      ),
      getOpenOrders: vi.fn(async () => ({ orders: [] })),
      cancelAllOrders: vi.fn(async () => ({})),
    },
  }
  return { clients, calls }
}

function freshState(overrides: Partial<MicroArbSessionState> = {}): MicroArbSessionState {
  return { attemptsUsed: 0, realizedPnlUsd: 0, halted: false, ...overrides }
}

const fastConfig = { sleep: async () => {}, reconcileDelayMs: 0 }

describe('buildUnwindOrder', () => {
  it('unwinds all four residual directions at aggressive 1¢ contract floors', () => {
    const yesK = makePlan(0.47, 0.48, 0.53, 0.54) // YES_KALSHI__NO_PMUS
    expect(yesK.direction).toBe('YES_KALSHI__NO_PMUS')
    expect(buildUnwindOrder(yesK, 5)).toMatchObject({
      venue: 'kalshi',
      outcome: 'YES',
      contracts: 5,
      order: { action: 'sell', side: 'yes', priceDollars: 0.01, timeInForce: 'IOC' },
    })
    expect(buildUnwindOrder(yesK, -3)).toMatchObject({
      venue: 'polymarket_us',
      outcome: 'NO',
      contracts: 3,
      order: { intent: 'ORDER_INTENT_SELL_SHORT', price: { value: '0.9900' }, quantity: 3 },
    })

    const noK = makePlan(0.52, 0.53, 0.46, 0.47) // NO_KALSHI__YES_PMUS
    expect(noK.direction).toBe('NO_KALSHI__YES_PMUS')
    expect(buildUnwindOrder(noK, 4)).toMatchObject({
      venue: 'polymarket_us',
      outcome: 'YES',
      contracts: 4,
      order: { intent: 'ORDER_INTENT_SELL_LONG', price: { value: '0.0100' }, quantity: 4 },
    })
    expect(buildUnwindOrder(noK, -6)).toMatchObject({
      venue: 'kalshi',
      outcome: 'NO',
      contracts: 6,
      order: { action: 'sell', side: 'no', priceDollars: 0.01, timeInForce: 'IOC' },
    })
    expect(buildUnwindOrder(yesK, 0)).toBeNull()
  })
})

describe('executeMicroArbAttempt', () => {
  it('persists intent BEFORE any order write and hedges a clean double fill', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const orderEvents: MicroArbLiveEvent[] = []
    const { clients, calls } = mockClients({
      kalshiCreate: async (p) => {
        expect(ledger.events.some((e) => e.kind === 'arb_attempt_start')).toBe(true)
        return placed('k-1', p.count, 0.48)
      },
      pmPlace: async (o, key) => {
        expect(ledger.events.some((e) => e.kind === 'arb_attempt_start')).toBe(true)
        expect(key).toMatch(/^srp-/)
        return pmFilled('p-1', o.quantity, Number(o.price.value))
      },
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('hedged')
    expect(res.hedgedContracts).toBe(plan.contracts)
    expect(res.residualContracts).toBe(0)
    expect(res.attemptPnlUsd).toBeGreaterThan(0)
    expect(state.realizedPnlUsd).toBeCloseTo(res.attemptPnlUsd, 6)
    expect(state.attemptsUsed).toBe(1)
    expect(calls).toHaveLength(2)
    expect(ledger.events.map((e) => e.kind)).toEqual([
      'arb_attempt_start',
      'arb_leg_result',
      'arb_leg_result',
      'arb_attempt_end',
    ])
    const start = ledger.events[0]!
    if (start.kind === 'arb_attempt_start') {
      expect(start.kalshiClientOrderId).toMatch(/^srk-/)
      expect(start.pmUsIdempotencyKey).toMatch(/^srp-/)
    }
    expect(orderEvents).toHaveLength(0)
  })

  it('records no_fill with zero P&L when both IOC legs miss', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', 0, p.priceDollars),
      pmPlace: async () => ({ id: 'p-1', executions: [{ orderRejectReason: 'IOC canceled', lastShares: '0' }] }),
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)
    expect(res).toMatchObject({ outcome: 'no_fill', hedgedContracts: 0, attemptPnlUsd: 0 })
    expect(clients.polymarketUs.placeOrder).toHaveBeenCalledTimes(1)
  })

  it('automatically unwinds an unhedged Kalshi leg when PM US misses', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) =>
        p.action === 'buy'
          ? placed('k-buy', p.count, 0.48)
          : placed('k-sell', p.count, 0.47),
      pmPlace: async () => ({ id: 'p-1', executions: [{ orderRejectReason: 'no liquidity', lastShares: '0' }] }),
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('unwound')
    expect(res.hedgedContracts).toBe(0)
    expect(res.residualContracts).toBe(0)
    // Bought at 0.48, sold at 0.47, paid taker fees on both sides -> small bounded loss.
    expect(res.attemptPnlUsd).toBeLessThan(0)
    expect(res.attemptPnlUsd).toBeGreaterThan(-1)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(2)
    const sellCall = vi.mocked(clients.kalshi.createOrder).mock.calls[1]![0]
    expect(sellCall).toMatchObject({ action: 'sell', side: 'yes', count: plan.contracts, priceDollars: 0.01, timeInForce: 'IOC' })
    expect(ledger.events.map((e) => e.kind)).toContain('arb_unwind_start')
    expect(ledger.events.map((e) => e.kind)).toContain('arb_unwind_result')
  })

  it('automatically unwinds an unhedged PM US NO leg with YES-side 0.9900 SELL_SHORT', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54) // YES_KALSHI__NO_PMUS
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', 0, p.priceDollars),
      pmPlace: async (o) =>
        o.intent === 'ORDER_INTENT_BUY_SHORT'
          ? pmFilled('p-buy', o.quantity, 0.52)
          : pmFilled('p-sell', o.quantity, 0.53),
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('unwound')
    expect(res.residualContracts).toBe(0)
    expect(res.attemptPnlUsd).toBeLessThan(0)
    const sellOrder = vi.mocked(clients.polymarketUs.placeOrder).mock.calls[1]![0]
    expect(sellOrder).toMatchObject({
      intent: 'ORDER_INTENT_SELL_SHORT',
      quantity: plan.contracts,
      price: { value: '0.9900', currency: 'USD' },
    })
  })

  it('hedges the matched portion and unwinds only the excess on a partial fill', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const partial = Math.max(1, plan.contracts - 2)
    const { clients } = mockClients({
      kalshiCreate: async (p) =>
        p.action === 'buy' ? placed('k-buy', p.count, 0.48) : placed('k-sell', p.count, 0.475),
      pmPlace: async (o) => pmFilled('p-part', partial, Number(o.price.value)),
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('unwound')
    expect(res.hedgedContracts).toBe(partial)
    expect(res.residualContracts).toBe(0)
    const sellCall = vi.mocked(clients.kalshi.createOrder).mock.calls[1]![0]
    expect(sellCall.count).toBe(plan.contracts - partial)
  })

  it('reconciles a PM US network timeout via the position total the intent moves (NO buy -> qtySold)', async () => {
    // Live-verified 2026-12-20: a NO buy (BUY_SHORT) is booked as selling YES, so it raises
    // qtySold and makes netPosition negative. Keying it off qtyBought would read as "unfilled".
    const plan = makePlan(0.47, 0.48, 0.53, 0.54) // BUY_SHORT on PM US
    const ledger = new MemoryMicroArbLiveLedger()
    let posReads = 0
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', 0, p.priceDollars),
      pmPlace: async (order) => {
        if (order.intent === 'ORDER_INTENT_BUY_SHORT') {
          throw new Error('fetch failed: ETIMEDOUT')
        }
        return pmFilled('p-unwind', order.quantity, 0.53)
      },
      pmPositions: async () => {
        posReads += 1
        const filled = posReads >= 2
        return {
          positions: {
            'aec-nba-lal-den-2026-12-19': {
              netPosition: filled ? String(-plan.contracts) : '0',
              qtyBought: '0',
              qtySold: filled ? String(plan.contracts) : '0',
            },
          },
        }
      },
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(posReads).toBe(2)
    const entryBuys = vi
      .mocked(clients.polymarketUs.placeOrder)
      .mock.calls.filter(([o]) => o.intent === 'ORDER_INTENT_BUY_SHORT')
    expect(entryBuys).toHaveLength(1)
    expect(res.outcome).toBe('unwound')
    expect(ledger.events.find((e) => e.kind === 'arb_leg_result' && e.venue === 'polymarket_us')).toMatchObject({
      status: 'filled',
      filledContracts: plan.contracts,
    })
  })

  it('reconciles a Kalshi timeout via client_order_id + fills without blind retry', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async () => {
        throw new Error('socket hang up')
      },
      kalshiOrders: async () => [
        { order_id: 'k-recovered', client_order_id: 'will-match', ticker: plan.kalshi.order.ticker, status: 'executed' },
      ],
      kalshiFills: async () => [
        {
          fill_id: 'f-1',
          order_id: 'k-recovered',
          ticker: plan.kalshi.order.ticker,
          outcome_side: 'yes',
          count_fp: String(plan.contracts),
          yes_price_dollars: '0.4800',
          no_price_dollars: '0.5200',
          is_taker: true,
          fee_cost: '0.02',
        },
      ],
      pmPlace: async (o) => pmFilled('p-1', o.quantity, Number(o.price.value)),
    })
    // Inject matching client_order_id dynamically once generated.
    vi.mocked(clients.kalshi.listOrders).mockImplementation(async () => {
      const start = ledger.events.find((e) => e.kind === 'arb_attempt_start')
      const id = start?.kind === 'arb_attempt_start' ? start.kalshiClientOrderId : ''
      return [{ order_id: 'k-recovered', client_order_id: id, ticker: plan.kalshi.order.ticker, status: 'executed' }]
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(1)
    expect(res.outcome).toBe('hedged')
    expect(res.hedgedContracts).toBe(plan.contracts)
  })

  it('halts for manual intervention when a write times out AND reconciliation reads fail', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async () => {
        throw new Error('socket hang up')
      },
      kalshiOrders: async () => {
        throw new Error('kalshi 503')
      },
      pmPlace: async (o) => pmFilled('p-1', o.quantity, Number(o.price.value)),
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('manual_intervention_required')
    expect(state.halted).toBe(true)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(1)
    expect(clients.kalshi.listOrders).toHaveBeenCalledTimes(2)
  })

  it('halts if the emergency unwind itself cannot flatten the leg', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) =>
        p.action === 'buy' ? placed('k-buy', p.count, 0.48) : placed('k-sell', 0, 0.01),
      pmPlace: async () => ({ id: 'p-1', executions: [{ orderRejectReason: 'IOC canceled', lastShares: '0' }] }),
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('manual_intervention_required')
    expect(res.residualContracts).toBe(plan.contracts)
    expect(state.halted).toBe(true)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(3) // 1 entry + 2 unwind passes
  })

  it('enforces balance, attempt, daily-loss, and kill-switch gates with ZERO writes', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)

    for (const opts of [
      { kalshiBalance: 0.5 },
      { pmBuyingPower: 1 },
    ]) {
      const ledger = new MemoryMicroArbLiveLedger()
      const { clients } = mockClients(opts)
      const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), fastConfig)
      expect(res.outcome).toBe('rejected')
      expect(clients.kalshi.createOrder).not.toHaveBeenCalled()
      expect(clients.polymarketUs.placeOrder).not.toHaveBeenCalled()
    }

    {
      const ledger = new MemoryMicroArbLiveLedger()
      const { clients } = mockClients()
      const res = await executeMicroArbAttempt(clients, ledger, plan, freshState({ attemptsUsed: 1 }), {
        ...fastConfig,
        maxAttemptsPerSession: 1,
      })
      expect(res.outcome).toBe('rejected')
      expect(clients.kalshi.createOrder).not.toHaveBeenCalled()
    }

    {
      const ledger = new MemoryMicroArbLiveLedger()
      const { clients } = mockClients()
      const state = freshState({ realizedPnlUsd: -15 })
      const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)
      expect(res.outcome).toBe('rejected')
      expect(state.halted).toBe(true)
      expect(clients.kalshi.createOrder).not.toHaveBeenCalled()
    }

    {
      const ledger = new MemoryMicroArbLiveLedger()
      const { clients } = mockClients()
      const state = freshState()
      const res = await executeMicroArbAttempt(clients, ledger, plan, state, {
        ...fastConfig,
        isKilled: () => true,
      })
      expect(res.outcome).toBe('rejected')
      expect(state.halted).toBe(true)
      expect(clients.kalshi.createOrder).not.toHaveBeenCalled()
      expect(clients.polymarketUs.placeOrder).not.toHaveBeenCalled()
    }
  })

  it('treats an in-flight PM US order as unfilled only once it reaches a terminal state', async () => {
    // Live 2026-12-20: placement returned only an id; the fill was visible on a later read.
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', p.count, 0.48),
      pmPlace: async () => ({ id: 'p-1', executions: [] }),
    })
    let reads = 0
    vi.mocked(clients.polymarketUs.getOrder).mockImplementation(async (id) => {
      reads += 1
      return reads < 3
        ? { id, marketSlug: 'aec-nba-lal-den-2026-12-19', state: 'ORDER_STATE_PENDING_NEW', cumQuantity: 0 }
        : {
            id,
            marketSlug: 'aec-nba-lal-den-2026-12-19',
            state: 'ORDER_STATE_FILLED',
            cumQuantity: plan.contracts,
            avgPx: { value: '0.4700', currency: 'USD' },
            commissionNotionalTotalCollected: { value: '0.05', currency: 'USD' },
          }
    })
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), fastConfig)

    expect(reads).toBe(3)
    expect(res.outcome).toBe('hedged')
    expect(res.hedgedContracts).toBe(plan.contracts)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(1)
    // The venue's own commission is booked, not the model's estimate.
    expect(ledger.events.find((e) => e.kind === 'arb_leg_result' && e.venue === 'polymarket_us')).toMatchObject({
      status: 'filled',
      filledContracts: plan.contracts,
      feeUsd: 0.05,
    })
  })

  it('flattens the known-filled leg and halts when a PM US order never leaves an in-flight state', async () => {
    // 2026-12-22 follow-up: the known leg is too dangerous to leave naked on an unattended
    // session, so it unwinds through the normal path; the unknown leg is never traded against.
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', p.count, 0.48),
      pmPlace: async () => ({ id: 'p-stuck', executions: [] }),
    })
    vi.mocked(clients.polymarketUs.getOrder).mockImplementation(async (id) => ({
      id,
      marketSlug: 'aec-nba-lal-den-2026-12-19',
      state: 'ORDER_STATE_PENDING_RISK',
      cumQuantity: 0,
    }))
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('manual_intervention_required')
    expect(state.halted).toBe(true)
    expect(clients.polymarketUs.getOrder).toHaveBeenCalledTimes(PM_US_ORDER_STATE_POLLS + 1)
    // Entry on both venues; the known Kalshi fill is flattened once (no unwind against the
    // still-in-flight PM order — the unwind targets the KNOWN leg only).
    expect(clients.polymarketUs.placeOrder).toHaveBeenCalledTimes(1)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(2)
    expect(ledger.events.find((e) => e.kind === 'arb_unwind_start')).toMatchObject({ venue: 'kalshi' })
    expect(ledger.events.find((e) => e.kind === 'arb_leg_result' && e.venue === 'polymarket_us')).toMatchObject({
      status: 'unknown',
    })
  })

  it('retries a 404 on the just-placed PM US order and resolves from the venue state (2026-12-22)', async () => {
    // Live incident: order created 21:05:15.149Z, first GET 404'd 44ms later (read replica
    // lag) and the thrown error killed the attempt. Now the read is retried inside the poll
    // budget and the leg resolves from the venue — here: filled.
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', p.count, 0.48),
      pmPlace: async () => ({ id: 'p-laggy', executions: [] }),
    })
    let reads = 0
    vi.mocked(clients.polymarketUs.getOrder).mockImplementation(async (id) => {
      reads += 1
      if (reads <= 2) throw new Error('Polymarket US GET /v1/order/p-laggy failed: 404 {"code":5,"message":"Order not found"}')
      return {
        id,
        marketSlug: 'aec-nba-lal-den-2026-12-19',
        state: 'ORDER_STATE_FILLED',
        cumQuantity: plan.contracts,
        avgPx: { value: '0.4700', currency: 'USD' },
        commissionNotionalTotalCollected: { value: '0.05', currency: 'USD' },
      }
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(reads).toBe(3)
    expect(res.outcome).toBe('hedged')
    expect(res.hedgedContracts).toBe(plan.contracts)
    expect(state.halted).toBe(false)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(1)
    expect(clients.polymarketUs.placeOrder).toHaveBeenCalledTimes(1)
  })

  it('treats a 404-then-expired just-placed PM US order as no_fill without halting (2026-12-22)', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', 0, p.priceDollars),
      pmPlace: async () => ({ id: 'p-expired', executions: [] }),
    })
    let reads = 0
    vi.mocked(clients.polymarketUs.getOrder).mockImplementation(async (id) => {
      reads += 1
      if (reads === 1) throw new Error('404 Order not found')
      return { id, marketSlug: 'aec-nba-lal-den-2026-12-19', state: 'ORDER_STATE_EXPIRED', cumQuantity: 0 }
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(reads).toBe(2)
    expect(res.outcome).toBe('no_fill')
    expect(res.attemptPnlUsd).toBe(0)
    expect(state.halted).toBe(false)
  })

  it('an unreadable PM order reconciled flat by positions unwinds the filled Kalshi leg and keeps watching', async () => {
    // 2026-12-22 incident shape + 2026-12-23 refinement: PM reads fail hard, Kalshi leg
    // filled. Position totals are authoritative: provably flat → the PM order is treated
    // as unfilled, the stranded Kalshi fill unwinds, and the session KEEPS WATCHING.
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', p.count, 0.48),
      pmPlace: async () => ({ id: 'p-dead-reads', executions: [] }),
    })
    vi.mocked(clients.polymarketUs.getOrder).mockImplementation(async (id) => {
      throw new Error(`Polymarket US GET /v1/order/${id} failed: 500 boom`)
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('unwound')
    expect(state.halted).toBe(false)
    expect(clients.polymarketUs.getOrder).toHaveBeenCalledTimes(PM_US_ORDER_STATE_POLLS + 1)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(2) // entry + flatten
    expect(clients.polymarketUs.placeOrder).toHaveBeenCalledTimes(1)
    expect(ledger.events.filter((e) => e.kind === 'arb_leg_result')).toHaveLength(2)
    expect(ledger.events.find((e) => e.kind === 'arb_leg_result' && e.venue === 'polymarket_us')).toMatchObject({
      status: 'unfilled',
      filledContracts: 0,
    })
    expect(
      String(ledger.events.find((e) => e.kind === 'arb_leg_result' && e.venue === 'polymarket_us')?.error),
    ).toContain('reconciled by positions')
  })

  it('still halts when an unreadable PM order cannot be proven flat (positions unreadable too)', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    let posReads = 0
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', p.count, 0.48),
      pmPlace: async () => ({ id: 'p-everything-down', executions: [] }),
      pmPositions: async () => {
        posReads += 1
        if (posReads === 1) return { positions: {} } // preflight read succeeds…
        throw new Error('PM US positions endpoint down') // …reconcile cannot prove flat
      },
    })
    vi.mocked(clients.polymarketUs.getOrder).mockImplementation(async (id) => {
      throw new Error(`Polymarket US GET /v1/order/${id} failed: 500 boom`)
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('manual_intervention_required')
    expect(res.reason).toContain('ambiguous order state on polymarket_us')
    expect(state.halted).toBe(true)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(2) // entry + flatten of the fill
    expect(clients.polymarketUs.placeOrder).toHaveBeenCalledTimes(1)
  })

  it('rejects with ZERO writes when the market’s Kalshi shard is unfunded even though the account total is ample', async () => {
    // Live 2026-12-23: Kalshi orders draw on the market's exchange index, not the account
    // total — shard 2 held $0 and the leg rejected insufficient_shard_balance while the
    // preflight passed on the total. The gate must see the shard.
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({ kalshiBalance: 50, pmBuyingPower: 50 })
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fastConfig,
      kalshiShardBalance: () => 0,
    })

    expect(res.outcome).toBe('rejected')
    expect(res.reason).toContain("insufficient Kalshi cash on the market's exchange index")
    expect(clients.kalshi.createOrder).not.toHaveBeenCalled()
    expect(clients.polymarketUs.placeOrder).not.toHaveBeenCalled()
    expect(ledger.events.filter((e) => e.kind === 'arb_attempt_start')).toHaveLength(0)
  })

  it('passes the shard gate when the market’s shard is funded', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({ kalshiBalance: 50, pmBuyingPower: 50 })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, {
      ...fastConfig,
      kalshiShardBalance: () => 50,
    })

    expect(res.outcome).toBe('hedged')
    expect(state.halted).toBe(false)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(1)
  })

  it('reports a malformed Kalshi fill count as unknown, flattens the filled PM leg, and halts', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => ({ ...placed('k-bad', p.count, 0.48), fillCount: Number.NaN }),
      pmPlace: async (o) => pmFilled('p-1', o.quantity, Number(o.price.value)),
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan, state, fastConfig)

    expect(res.outcome).toBe('manual_intervention_required')
    expect(res.reason).toContain('ambiguous order state on kalshi')
    expect(state.halted).toBe(true)
    expect(clients.kalshi.createOrder).toHaveBeenCalledTimes(1)
    // The PM fill is real but the hedge is unknowable: it is flattened at the 1¢ floor, so
    // the session realizes a bounded round-trip loss instead of an unbounded naked position.
    expect(clients.polymarketUs.placeOrder).toHaveBeenCalledTimes(2)
    expect(state.realizedPnlUsd).toBeLessThan(0)
    expect(state.realizedPnlUsd).toBeGreaterThan(-plan.worstCaseSpendUsd)
  })

  it('books PM US NO buys to qtySold and YES buys to qtyBought when diffing timeouts', async () => {
    // Entry (BUY_SHORT) and its unwind (SELL_SHORT) both time out; only positions tell the truth.
    const plan = makePlan(0.47, 0.48, 0.53, 0.54) // YES_KALSHI__NO_PMUS
    const ledger = new MemoryMicroArbLiveLedger()
    const q = plan.contracts
    let posReads = 0
    const { clients } = mockClients({
      kalshiCreate: async (p) => placed('k-1', 0, p.priceDollars),
      pmPlace: async () => {
        throw new Error('fetch failed: ETIMEDOUT')
      },
      pmPositions: async () => {
        posReads += 1
        return {
          positions: {
            'aec-nba-lal-den-2026-12-19': {
              netPosition: posReads === 2 ? String(-q) : '0',
              qtyBought: posReads >= 3 ? String(q) : '0',
              qtySold: posReads >= 2 ? String(q) : '0',
            },
          },
        }
      },
    })
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), fastConfig)

    expect(posReads).toBe(3)
    expect(res.outcome).toBe('unwound')
    expect(res.residualContracts).toBe(0)
    const intents = vi.mocked(clients.polymarketUs.placeOrder).mock.calls.map(([o]) => o.intent)
    expect(intents).toEqual(['ORDER_INTENT_BUY_SHORT', 'ORDER_INTENT_SELL_SHORT'])
  })

  it('converts Kalshi’s YES-side average fill price into the NO contract price on a NO leg', async () => {
    // Demo exchange 2026-12-20: a NO buy at a 0.45 limit came back with average_fill_price 0.55.
    // Taking that at face value overstates the NO cost by 10¢ per contract.
    const quotes: MicroArbMarketQuotes = {
      kalshiTicker: 'KXNBAGAME-26DEC19LALDEN-LAL',
      pmUsSlug: 'aec-nba-lal-den-2026-12-19',
      kalshi: { yesBid: 0.52, yesAsk: 0.53, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-19T19:00:00Z' },
      polymarketUs: { yesBid: 0.46, yesAsk: 0.47, yesBidSize: 4000, yesAskSize: 4000, asOf: '2026-12-19T19:00:00Z' },
    }
    const plan = planMicroArb(quotes, { clipUsdPerLeg: 10, pmUsFeeProfile: 'api_promo' })!
    expect(plan.direction).toBe('NO_KALSHI__YES_PMUS')
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients } = mockClients({
      kalshiCreate: async (p) => ({ ...placed('k-no', p.count, 0.52), averageFeePaidDollars: 0.0173 }),
      pmPlace: async (o) => pmFilled('p-1', o.quantity, Number(o.price.value)),
    })
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), fastConfig)

    expect(res.outcome).toBe('hedged')
    const leg = ledger.events.find((e) => e.kind === 'arb_leg_result' && e.venue === 'kalshi')
    // NO cost = 1 − 0.52; the venue's per-contract fee is booked instead of the rounded model.
    expect(leg).toMatchObject({ avgContractPrice: 0.48, feeUsd: Number((0.0173 * plan.contracts).toFixed(4)) })
  })

  it('sends ZERO orders if the pre-write ledger append fails', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const { clients } = mockClients()
    const failingLedger = {
      append: vi.fn(async () => {
        throw new Error('disk full')
      }),
    }
    await expect(
      executeMicroArbAttempt(clients, failingLedger, plan, freshState(), fastConfig),
    ).rejects.toThrow(/disk full/)
    expect(clients.kalshi.createOrder).not.toHaveBeenCalled()
    expect(clients.polymarketUs.placeOrder).not.toHaveBeenCalled()
  })
})

describe('executeMicroArbAttempt — recent preflight', () => {
  const filled: Pick<MockOptions, 'kalshiCreate' | 'pmPlace'> = {
    kalshiCreate: async (p) => placed('k-1', p.count, 0.48),
    pmPlace: async (o) => pmFilled('p-1', o.quantity, Number(o.price.value)),
  }
  const at = (now: Date, ageMs: number, balances: Partial<{ kalshi: number; pm: number }> = {}) => ({
    kalshiBalanceDollars: balances.kalshi ?? 50,
    pmUsBuyingPowerUsd: balances.pm ?? 50,
    pmUsPositions: { positions: {} },
    readAtMs: now.getTime() - ageMs,
  })
  const accountCalls = (clients: MicroArbLiveClients): number =>
    vi.mocked(clients.kalshi.getBalance).mock.calls.length +
    vi.mocked(clients.polymarketUs.getBalances).mock.calls.length +
    vi.mocked(clients.polymarketUs.getPortfolioPositions).mock.calls.length

  it('sends orders without asking the venues first when handed a recent reading of both accounts', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients, calls } = mockClients(filled)
    const now = new Date('2026-12-21T21:00:00.000Z')
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fastConfig,
      now: () => now,
      recentPreflight: () => at(now, 1_200),
    })
    expect(res.outcome).toBe('hedged')
    expect(calls).toHaveLength(2)
    expect(accountCalls(clients)).toBe(0)
    expect(ledger.events[0]).toMatchObject({
      kind: 'arb_attempt_start',
      kalshiBalanceUsd: 50,
      pmUsBuyingPowerUsd: 50,
      preflightAgeMs: 1_200,
    })
  })

  it('asks the venues again when the only reading is older than ten seconds', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const ledger = new MemoryMicroArbLiveLedger()
    const { clients, calls } = mockClients(filled)
    const now = new Date('2026-12-21T21:00:00.000Z')
    const res = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fastConfig,
      now: () => now,
      recentPreflight: () => at(now, 10_001),
    })
    expect(res.outcome).toBe('hedged')
    expect(accountCalls(clients)).toBe(3)
    expect(calls).toHaveLength(2)
    expect(ledger.events[0]).toMatchObject({ kind: 'arb_attempt_start', kalshiBalanceUsd: 50 })
    expect((ledger.events[0] as Record<string, unknown>).preflightAgeMs).toBeUndefined()
  })

  it('honours a longer age limit when the caller sets one', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const { clients } = mockClients(filled)
    const now = new Date('2026-12-21T21:00:00.000Z')
    await executeMicroArbAttempt(clients, new MemoryMicroArbLiveLedger(), plan, freshState(), {
      ...fastConfig,
      now: () => now,
      recentPreflight: () => at(now, 30_000),
      preflightMaxAgeMs: 60_000,
    })
    expect(accountCalls(clients)).toBe(0)
  })

  it('does not trust a reading stamped in the future', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const { clients } = mockClients(filled)
    const now = new Date('2026-12-21T21:00:00.000Z')
    await executeMicroArbAttempt(clients, new MemoryMicroArbLiveLedger(), plan, freshState(), {
      ...fastConfig,
      now: () => now,
      recentPreflight: () => at(now, -5_000),
    })
    expect(accountCalls(clients)).toBe(3)
  })

  it('rejects on a recent reading that shows a shortfall, before any order goes out', async () => {
    const plan = makePlan(0.47, 0.48, 0.53, 0.54)
    const { clients, calls } = mockClients(filled)
    const now = new Date('2026-12-21T21:00:00.000Z')
    const ledger = new MemoryMicroArbLiveLedger()
    const noCash = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fastConfig,
      now: () => now,
      recentPreflight: () => at(now, 900, { kalshi: 0.5 }),
    })
    expect(noCash).toMatchObject({ outcome: 'rejected', reason: expect.stringMatching(/insufficient Kalshi cash/) })
    const noPower = await executeMicroArbAttempt(clients, ledger, plan, freshState(), {
      ...fastConfig,
      now: () => now,
      recentPreflight: () => at(now, 900, { pm: 0.5 }),
    })
    expect(noPower).toMatchObject({ outcome: 'rejected', reason: expect.stringMatching(/insufficient PM US buying power/) })
    expect(calls).toHaveLength(0)
    expect(accountCalls(clients)).toBe(0)
  })
})

describe('fragile-first leg ordering (profit-completion spec 2026-12-24)', () => {
  const ffConfig = { ...fastConfig, legOrder: 'fragile_first' as const }
  const plan = () => makePlan(0.47, 0.48, 0.53, 0.54) // YES_KALSHI__NO_PMUS

  it('clean PM miss aborts before the Kalshi order exists — $0, session keeps watching', async () => {
    // pmPlace: venue accepts, zero executions, terminal CANCELED on the status read (default getOrder mock).
    const { clients, calls } = mockClients({ pmPlace: async () => ({ id: 'p-miss-1', executions: [] }) })
    const ledger = new MemoryMicroArbLiveLedger()
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, ledger, plan(), state, ffConfig)
    expect(res.outcome).toBe('no_fill')
    expect(res.attemptPnlUsd).toBe(0)
    expect(state.halted).toBe(false) // a clean miss is not an emergency — the window keeps watching
    expect(calls.filter((c) => c.startsWith('kalshi:'))).toHaveLength(0)
    const kLeg = ledger.events.find((e) => e.kind === 'arb_leg_result' && e.venue === 'kalshi')
    expect(kLeg).toMatchObject({ status: 'unfilled', error: expect.stringMatching(/fragile-first abort/) })
    expect(ledger.events.find((e) => e.kind === 'arb_attempt_start')).toMatchObject({ legOrder: 'fragile_first' })
  })

  it('PM fill sends the Kalshi leg AFTER it — hedged pair completes in leg order', async () => {
    const { clients, calls } = mockClients() // default mocks fill both legs
    const res = await executeMicroArbAttempt(clients, new MemoryMicroArbLiveLedger(), plan(), freshState(), ffConfig)
    expect(res.outcome).toBe('hedged')
    const pmIdx = calls.findIndex((c) => c.startsWith('pmus:'))
    const kIdx = calls.findIndex((c) => c.startsWith('kalshi:'))
    expect(pmIdx).toBeGreaterThanOrEqual(0)
    expect(kIdx).toBeGreaterThan(pmIdx)
  })

  it('unknown PM state (order AND positions unreadable) withholds the Kalshi leg and halts — never guesses', async () => {
    let posCalls = 0
    const { clients, calls } = mockClients({
      pmPlace: async () => ({ id: 'p-unk-1', executions: [] }),
      pmPositions: async () => {
        posCalls += 1
        if (posCalls === 1) return { positions: {} } // preflight read succeeds
        throw new Error('positions 500') // reconciliation read fails -> true unknown
      },
    })
    clients.polymarketUs.getOrder = vi.fn(async (): Promise<PmUsOrder> => {
      throw new Error('404 Order not found')
    })
    const state = freshState()
    const res = await executeMicroArbAttempt(clients, new MemoryMicroArbLiveLedger(), plan(), state, ffConfig)
    expect(state.halted).toBe(true)
    expect(state.haltReason).toMatch(/ambiguous order state on polymarket_us/)
    expect(res.outcome).not.toBe('hedged')
    expect(calls.filter((c) => c.startsWith('kalshi:'))).toHaveLength(0)
  })

  it('PM fills then Kalshi placement rejects — the PM leg is unwound (stranded-side flip)', async () => {
    const { clients } = mockClients({ kalshiCreate: async () => { throw new Error('insufficient_shard_balance') } })
    const ledger = new MemoryMicroArbLiveLedger()
    const res = await executeMicroArbAttempt(clients, ledger, plan(), freshState(), ffConfig)
    expect(res.outcome).toBe('unwound')
    expect(res.residualContracts).toBe(0)
    const unwinds = ledger.events.filter((e) => e.kind === 'arb_unwind_start')
    expect(unwinds.some((e) => e.venue === 'polymarket_us')).toBe(true)
  })
})
