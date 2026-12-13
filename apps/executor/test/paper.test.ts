import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { NormalizedQuote, TradeIntent } from '@spreadradar/domain'
import { KalshiPerContractFeeModel, feeForOrder, ZeroFeeModel } from '@spreadradar/domain'
import { PaperBroker } from '../src/paper/broker.js'
import { foldLedgerEvents, toPortfolioState, type PaperFoldConfig } from '../src/paper/state.js'
import type { LedgerEvent } from '../src/ledger.js'
import { MemoryLedgerStore } from '../src/ledger.js'

const FOLD_CFG: PaperFoldConfig = { startingBalanceDollars: 1000, orderTtlMs: 600_000 }

const INTENT: TradeIntent = {
  eventKey: 'NFL-X',
  venue: 'kalshi',
  marketId: 'KX-NFL-X',
  action: 'buy',
  side: 'YES',
  limitPrice: 0.82,
  referencePrice: 0.86,
  edgeDollars: 0.035,
  reason: 'test',
}

/** Kalshi YES quote; sizes in contracts. */
function quote(bidPrice: number, askPrice: number, bidSize?: number, askSize?: number): NormalizedQuote {
  return {
    venue: 'kalshi',
    eventKey: 'NFL-X',
    marketId: 'KX-NFL-X',
    marketQuestion: 'q',
    outcome: 'YES',
    bidPrice,
    askPrice,
    bidSize,
    askSize,
    closeTime: '2026-12-31T00:00:00Z',
    resolutionSource: 's',
    asOf: '2026-12-10T00:00:00Z',
  }
}

let dir: string
let clock: Date
let ledger: MemoryLedgerStore
let broker: PaperBroker

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'paper-broker-'))
  clock = new Date('2026-12-10T20:00:00.000Z')
  ledger = new MemoryLedgerStore()
  broker = new PaperBroker({
    ledger,
    ledgerDir: path.join(dir, 'ledger'),
    startingBalanceDollars: 1000,
    orderTtlMs: 600_000,
    now: () => clock,
  })
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function place(count: number, kalshiQuote?: NormalizedQuote, intent: TradeIntent = INTENT) {
  return broker.place({ intent, count, clientOrderId: 'srx-NFL-X-YES-8200', kalshiQuote })
}

describe('fee per-order rounding (review fix #4)', () => {
  it('Kalshi taker fee ceils to the cent per order, not per contract × count', () => {
    const model = new KalshiPerContractFeeModel()
    // 25 × 0.07 × 0.85 × 0.15 = 0.223125 → venue invoices 0.23
    expect(model.costPerOrder('YES', 0.85, 25)).toBeCloseTo(0.23, 10)
    expect(model.costPerContract('YES', 0.85) * 25).toBeCloseTo(0.223125, 10)
  })

  it('feeForOrder falls back to the linear rate for models without per-order rules', () => {
    const model = new ZeroFeeModel('kalshi')
    expect(feeForOrder(model, 'YES', 0.82, 10)).toBe(0)
    expect(feeForOrder(new KalshiPerContractFeeModel(), 'YES', 0.82, 25)).toBeCloseTo(0.26, 10)
  })

  it('paper fills carry the per-order-rounded fee into the ledger', async () => {
    await place(25, quote(0.81, 0.82, 1000, 1000), { ...INTENT, limitPrice: 0.85 })
    const fill = ledger.events.find((e) => e.type === 'fill')
    expect(fill && fill.type === 'fill' && fill.feeDollars).toBeCloseTo(0.23, 10)
  })
})

describe('placement fill rule (review fix #2: marketable fills immediately)', () => {
  it('fills immediately when the ask is at the limit, capped by visible depth', async () => {
    const order = await place(25, quote(0.81, 0.82, 1000, 10)) // ask == limit → marketable, depth 10
    expect(order.fillCount).toBe(10)
    expect(order.remainingCount).toBe(15)
    const state = await broker.sync()
    expect(state.fills.reduce((sum, f) => sum + f.count, 0)).toBe(10)
  })

  it('rests unfilled when the book is above the limit', async () => {
    const order = await place(25, quote(0.81, 0.83, 1000, 1000)) // ask > limit
    expect(order.fillCount).toBe(0)
    expect(order.remainingCount).toBe(25)
  })
})

describe('resting fill rules (review fixes #1 and #2)', () => {
  it('a mere touch at the limit does NOT fill a resting order', async () => {
    await place(25, quote(0.81, 0.83, 1000, 1000)) // rests
    await broker.observeQuotes([quote(0.81, 0.82, 1000, 1000)]) // ask == limit: back of queue
    const state = await broker.sync()
    expect(state.fills).toHaveLength(0)
    expect(state.orders.size).toBe(1)
  })

  it('trade-through fills once per book state — an unchanged book never refills (regression)', async () => {
    await place(25, quote(0.81, 0.84, 1000, 1000)) // rests
    const through = quote(0.81, 0.81, 1000, 10) // ask < limit, depth 10
    await broker.observeQuotes([through])
    await broker.observeQuotes([through]) // same book: must NOT fill again
    await broker.observeQuotes([through])
    let state = await broker.sync()
    expect(state.fills.reduce((sum, f) => sum + f.count, 0)).toBe(10)

    // Book changes → new liquidity allowance, fills the remaining 15 up to new depth
    await broker.observeQuotes([quote(0.81, 0.8, 1000, 5)])
    state = await broker.sync()
    expect(state.fills.reduce((sum, f) => sum + f.count, 0)).toBe(15)
    expect(state.orders.size).toBe(1) // 10 remaining, still resting
  })

  it('depth-depleted order rests until the book changes, then expires by TTL', async () => {
    await place(12, quote(0.81, 0.84, 1000, 1000))
    await broker.observeQuotes([quote(0.81, 0.81, 1000, 10)]) // fills 10
    await broker.observeQuotes([quote(0.81, 0.81, 1000, 10)]) // same book: no refill
    let state = await broker.sync()
    expect(state.fills.reduce((sum, f) => sum + f.count, 0)).toBe(10)

    clock = new Date(clock.getTime() + 601_000) // past TTL
    await broker.observeQuotes([quote(0.81, 0.8, 1000, 100)])
    state = await broker.sync()
    expect(state.orders.size).toBe(0)
    expect(state.expiredOrders).toBe(1)
    const cancel = ledger.events.find((e) => e.type === 'order_cancelled')
    expect(cancel && cancel.type === 'order_cancelled' && cancel.reason).toBe('expired')
  })
})

describe('settlement', () => {
  it('pays out winners, deducts cost + fees, and is idempotent', async () => {
    await place(10, quote(0.81, 0.82, 1000, 1000)) // fills 10 at 0.82, fee ≈ 0.10
    const pnl = await broker.settle({ ticker: 'KX-NFL-X', result: 'yes', settledTime: '2026-12-11T00:00:00Z' })
    const fee = feeForOrder(new KalshiPerContractFeeModel(), 'YES', 0.82, 10)
    expect(pnl).toBeCloseTo(10 - 8.2 - fee, 10)

    const state = await broker.sync()
    expect(state.positions.size).toBe(0)
    expect(state.cashDollars).toBeCloseTo(1000 - 8.2 - fee + 10, 10)

    const again = await broker.settle({ ticker: 'KX-NFL-X', result: 'yes', settledTime: '2026-12-11T00:00:00Z' })
    expect(again).toBe(0)
    expect(ledger.events.filter((e) => e.type === 'settlement')).toHaveLength(1)
  })

  it('NO positions win when the result is no', async () => {
    await place(10, quote(0.3, 0.31, 1000, 1000), { ...INTENT, side: 'NO', limitPrice: 0.18 }) // NO price = 1 - 0.82... use explicit
    // NO limit 0.18: placement marketable when 1 - bid <= 0.18 → bid >= 0.82; quote bid 0.3 → rests. Trade-through: bid > 0.82.
    await broker.observeQuotes([quote(0.83, 0.84, 1000, 1000)])
    const stateAfter = await broker.sync()
    expect(stateAfter.fills.reduce((sum, f) => sum + f.count, 0)).toBe(10)
    const pnl = await broker.settle({ ticker: 'KX-NFL-X', result: 'no', settledTime: '2026-12-11T00:00:00Z' })
    expect(pnl).toBeGreaterThan(0) // paid 0.18 × 10, received 10
  })
})

describe('replay (foldLedgerEvents)', () => {
  function replayed(events: LedgerEvent[]) {
    return foldLedgerEvents(events, FOLD_CFG)
  }

  it('order_placed is self-contained: no decision event needed (review fix #3)', () => {
    const state = replayed([
      {
        type: 'order_placed',
        ts: '2026-12-10T20:00:00.000Z',
        clientOrderId: 'srx-1',
        orderId: 'paper-srx-1',
        fillCount: 0,
        remainingCount: 5,
        ticker: 'KX-NFL-X',
        side: 'YES',
        limitPrice: 0.82,
      },
    ])
    const order = state.orders.get('srx-1')
    expect(order).toMatchObject({ ticker: 'KX-NFL-X', side: 'YES', limitPrice: 0.82, remainingCount: 5 })
  })

  it('restores depth consumption across fill-before-order_placed replay (fixes #1/#3)', () => {
    const book = '0.81:0.81:1000:10'
    const state = replayed([
      // Immediate fill lands before the order record (runtime write order)
      {
        type: 'fill',
        ts: '2026-12-10T20:00:00.100Z',
        fillId: 'paper-fill-1',
        orderId: 'paper-srx-1',
        ticker: 'KX-NFL-X',
        outcomeSide: 'yes',
        count: 10,
        yesPriceDollars: 0.82,
        noPriceDollars: 0.18,
        feeDollars: 0.1,
        paperBookKey: book,
      },
      {
        type: 'order_placed',
        ts: '2026-12-10T20:00:00.000Z',
        clientOrderId: 'srx-1',
        orderId: 'paper-srx-1',
        fillCount: 10,
        remainingCount: 15,
        ticker: 'KX-NFL-X',
        side: 'YES',
        limitPrice: 0.82,
      },
      // Resting fill against a changed book
      {
        type: 'fill',
        ts: '2026-12-10T20:01:00.000Z',
        fillId: 'paper-fill-2',
        orderId: 'paper-srx-1',
        ticker: 'KX-NFL-X',
        outcomeSide: 'yes',
        count: 15,
        yesPriceDollars: 0.82,
        noPriceDollars: 0.18,
        feeDollars: 0.15,
        paperBookKey: '0.81:0.8:1000:50',
      },
    ])
    expect(state.fills.reduce((sum, f) => sum + f.count, 0)).toBe(25)
    expect(state.positions.get('KX-NFL-X|YES')).toMatchObject({ contracts: 25 })
    expect(state.cashDollars).toBeCloseTo(1000 - 25 * 0.82 - 0.25, 10)
  })

  it('replay of the broker runtime ledger reproduces identical state (property)', async () => {
    await place(25, quote(0.81, 0.84, 1000, 1000))
    await broker.observeQuotes([quote(0.81, 0.81, 1000, 10)])
    await broker.observeQuotes([quote(0.81, 0.8, 1000, 50)])
    await broker.settle({ ticker: 'KX-NFL-X', result: 'yes', settledTime: '2026-12-11T00:00:00Z' })
    const runtime = await broker.sync()

    const replay = foldLedgerEvents(ledger.events, FOLD_CFG)
    expect(replay.cashDollars).toBeCloseTo(runtime.cashDollars, 10)
    expect([...replay.positions.keys()]).toEqual([...runtime.positions.keys()])
    expect(replay.settlements).toEqual(runtime.settlements)
    expect(replay.fills.map((f) => f.count)).toEqual(runtime.fills.map((f) => f.count))
  })

  it('live-mode events in a shared ledger dir never touch paper state', () => {
    const state = replayed([
      {
        type: 'fill',
        ts: '2026-12-10T20:00:00.000Z',
        fillId: 'fill-venue-1',
        orderId: 'order-venue-1',
        ticker: 'KX-NFL-X',
        outcomeSide: 'yes',
        count: 10,
        yesPriceDollars: 0.82,
        noPriceDollars: 0.18,
        feeDollars: 0.1,
      },
      {
        type: 'settlement',
        ts: '2026-12-10T21:00:00.000Z',
        key: 'KX-NFL-X|2026-12-10T20:00:00Z',
        ticker: 'KX-NFL-X',
        marketResult: 'yes',
        revenueDollars: 10,
        totalCostDollars: 8.2,
        feeDollars: 0.1,
        pnlDollars: 1.7,
        settledTime: '2026-12-10T20:00:00Z',
      },
    ])
    expect(state.cashDollars).toBe(1000)
    expect(state.fills).toHaveLength(0)
    expect(state.settlements).toHaveLength(0)
  })
})

describe('portfolio projection', () => {
  it('toPortfolioState feeds the risk gate: cash, positions, realized, resting cost', async () => {
    await place(25, quote(0.81, 0.82, 1000, 10)) // 10 filled at 0.82 + fee, 15 resting
    const state = await broker.sync()
    const portfolio = toPortfolioState(state, clock)
    const fee = feeForOrder(new KalshiPerContractFeeModel(), 'YES', 0.82, 10)
    expect(portfolio.balanceDollars).toBeCloseTo(1000 - 8.2 - fee, 10)
    expect(portfolio.positions).toEqual([
      { ticker: 'KX-NFL-X', contracts: 10, exposureDollars: expect.closeTo(8.2 + fee, 10) as number },
    ])
    expect(portfolio.realizedPnlTodayDollars).toBe(0)
    expect(portfolio.restingOrderCostDollars).toBeCloseTo(15 * 0.82, 10)
  })
})

describe('scorecard', () => {
  it('projects realized P&L, win rate, fill rate, and captured edge from ledger state', async () => {
    await place(10, quote(0.81, 0.82, 1000, 1000)) // filled at 0.82, edge 0.035/contract
    await broker.settle({ ticker: 'KX-NFL-X', result: 'yes', settledTime: '2026-12-11T00:00:00Z' })
    const state = await broker.sync()

    const { computeScorecard } = await import('../src/scorecard.js')
    const card = computeScorecard({ state, startingBalanceDollars: 1000, now: clock })
    const fee = feeForOrder(new KalshiPerContractFeeModel(), 'YES', 0.82, 10)

    expect(card.settled).toMatchObject({ markets: 1, winners: 1, winRate: 1 })
    expect(card.settled.realizedPnlDollars).toBeCloseTo(10 - 8.2 - fee, 10)
    expect(card.fills).toMatchObject({ ordersPlaced: 1, ordersFilled: 1, totalContracts: 10 })
    expect(card.fills.averageEdgePerContractDollars).toBeCloseTo(0.035, 10)
    expect(card.bankroll.realizedPnlDollars).toBeCloseTo(10 - 8.2 - fee, 10)
    expect(card.daily).toEqual([{ date: '2026-12-11', realizedPnlDollars: expect.closeTo(10 - 8.2 - fee, 10) as number, settledMarkets: 1 }])
    expect(card.fillModel).toContain('strict trade-through')
  })
})
