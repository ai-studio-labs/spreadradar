import { describe, expect, it, vi } from 'vitest'
import type { PlacedOrder } from '@spreadradar/kalshi-client'
import type { PmUsOrder, PmUsOrderResponse } from '@spreadradar/polymarket-us-client'
import { planMicroArb, type MicroArbMarketQuotes, type MicroArbPlan } from '../src/micro-arb/plan.js'
import {
  buildUnwindOrder,
  executeMicroArbAttempt,
  MemoryMicroArbLiveLedger,
  type MicroArbLiveClients,
  type MicroArbLiveEvent,
  type MicroArbSessionState,
} from '../src/micro-arb/live.js'

function makePlan(kalshiBid: number, kalshiAsk: number, pmBid: number, pmAsk: number): MicroArbPlan {
  const quotes: MicroArbMarketQuotes = {
    kalshiTicker: 'KXNBAGAME-26DEC19LALDEN-LAL',
    pmUsSlug: 'aec-nba-lal-den-2026-12-19',
    kalshi: { yesBid: kalshiBid, yesAsk: kalshiAsk, yesBidSize: 5000, yesAskSize: 5000, asOf: '2026-12-19T19:00:00Z' },
    polymarketUs: { yesBid: pmBid, yesAsk: pmAsk, yesBidSize: 4000, yesAskSize: 4000, asOf: '2026-12-19T19:00:00Z' },
  }
  const plan = planMicroArb(quotes, { clipUsdPerLeg: 10 })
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
      getOrder: vi.fn(async (id): Promise<PmUsOrder> => ({ id, marketSlug: 'aec-nba-lal-den-2026-12-19', cumQuantity: 0 })),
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

  it('reconciles a PM US network timeout via position delta instead of assuming zero fill', async () => {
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
        return {
          positions: {
            'aec-nba-lal-den-2026-12-19': {
              netPosition: posReads === 1 ? '0' : String(plan.contracts),
              qtyBought: posReads === 1 ? '0' : String(plan.contracts),
              qtySold: '0',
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
