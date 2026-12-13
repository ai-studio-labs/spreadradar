import type { FeeModel, NormalizedQuote, TradeIntent } from '@spreadradar/domain'
import { feeForOrder, KalshiPerContractFeeModel } from '@spreadradar/domain'
import type { PlacedOrder } from '@spreadradar/kalshi-client'
import { readLedgerEvents, type LedgerStore } from '../ledger.js'
import {
  foldLedgerEvents,
  openPositionTickers,
  paperOrderId,
  toPortfolioState,
  type PaperOrder,
  type PaperState,
} from './state.js'
import type { PortfolioState } from '../risk.js'

/**
 * The paper broker: a deterministic simulation of the full Kalshi trading
 * lifecycle (place → rest → fill → settle) over the real market data feed.
 * State is a replayable projection of the ledger (see state.ts); the runtime
 * methods below are the only writers of paper-* ledger events.
 *
 * Fill model (spec §5.4 — conservative on purpose):
 * - Fills happen at the limit price exactly, never better.
 * - Placement: fills immediately while the book is marketable at the limit
 *   (ask ≤ L for YES, 1 − bid ≤ L for NO), up to visible depth.
 * - Resting: fills only on strict trade-through (ask < L / 1 − bid < L) — a
 *   mere touch puts us at the back of an unmodeled queue (review fix #2).
 * - Depth is consumed once per book state: an unchanged book never fills the
 *   same liquidity twice; a changed book resets the allowance (review fix #1).
 * - Absent size data means "assume deep" (disclosed on the scorecard).
 * - Resting orders expire after orderTtlMs — no infinite inventory.
 * - Fees use the venue's per-order rounding via feeForOrder (review fix #4).
 */

export interface PaperBrokerDeps {
  ledger: LedgerStore
  /** Root of the JSONL ledger partitions (…/ledger). */
  ledgerDir: string
  startingBalanceDollars: number
  orderTtlMs: number
  feeModel?: FeeModel
  now?: () => Date
}

export interface SettlementInput {
  ticker: string
  result: 'yes' | 'no'
  settledTime: string
}

export class PaperBroker {
  private state!: PaperState
  private replayed = false
  private fillSeq = 0
  private readonly feeModel: FeeModel

  constructor(private readonly deps: PaperBrokerDeps) {
    this.feeModel = deps.feeModel ?? new KalshiPerContractFeeModel()
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  private ts(): string {
    return this.now().toISOString()
  }

  /** Current broker state; replays the ledger on first access. */
  async sync(): Promise<PaperState> {
    if (!this.replayed) {
      const events = await readLedgerEvents(this.deps.ledgerDir)
      this.state = foldLedgerEvents(events, this.foldConfig())
      this.fillSeq = this.state.fills.length
      this.replayed = true
    }
    return this.state
  }

  /** Risk-gate portfolio view (same shape as the live venue path). */
  async portfolio(): Promise<PortfolioState> {
    const state = await this.sync()
    return toPortfolioState(state, this.now())
  }

  /**
   * Register an approved intent as a paper order, immediately filling whatever
   * the current book satisfies at the limit price. The remainder rests and is
   * observed by observeQuotes on later cycles. Idempotent per clientOrderId.
   */
  async place(input: {
    intent: TradeIntent
    count: number
    clientOrderId: string
    kalshiQuote?: NormalizedQuote
  }): Promise<PlacedOrder> {
    const state = await this.sync()
    if (state.placedOrderIds.has(input.clientOrderId)) {
      const existing = state.orders.get(input.clientOrderId)
      return {
        orderId: paperOrderId(input.clientOrderId),
        clientOrderId: input.clientOrderId,
        fillCount: 0,
        remainingCount: existing?.remainingCount ?? 0,
        tsMs: this.now().getTime(),
      }
    }

    const order: PaperOrder = {
      clientOrderId: input.clientOrderId,
      ticker: input.intent.marketId,
      side: input.intent.side,
      limitPrice: input.intent.limitPrice,
      remainingCount: input.count,
      placedAt: this.ts(),
      consumedAtLevel: 0,
    }
    state.placedOrderIds.add(input.clientOrderId)
    // The approved decision is part of broker state: the scorecard's
    // captured-edge metric joins fills back to it.
    state.decisions.set(input.clientOrderId, { clientOrderId: input.clientOrderId, intent: input.intent, ts: this.ts() })

    // Marketable at placement: cross immediately, up to visible depth.
    if (input.kalshiQuote && this.marketable(order, input.kalshiQuote)) {
      const bookKey = bookKeyOf(input.kalshiQuote)
      const size = this.fillableAtLevel(order, input.kalshiQuote, bookKey)
      if (size > 0) await this.applyFill(order, size, bookKey)
    }

    // Whatever the placement didn't fill rests for later cycles.
    if (order.remainingCount > 0) {
      state.orders.set(input.clientOrderId, order)
    }

    return {
      orderId: paperOrderId(input.clientOrderId),
      clientOrderId: input.clientOrderId,
      fillCount: input.count - order.remainingCount,
      remainingCount: order.remainingCount,
      tsMs: this.now().getTime(),
    }
  }

  /**
   * Feed this cycle's Kalshi quotes to every resting order: touch → partial
   * fill at limit, depth-capped; TTL → cancel. Called once per cycle after
   * all placements, so orders placed this cycle already had their immediate
   * fill chance in place().
   */
  async observeQuotes(quotes: NormalizedQuote[]): Promise<void> {
    const state = await this.sync()
    if (state.orders.size === 0) return
    const byTicker = new Map(quotes.map((q) => [q.marketId, q]))
    const nowMs = this.now().getTime()

    for (const order of [...state.orders.values()]) {
      if (nowMs - Date.parse(order.placedAt) >= this.deps.orderTtlMs) {
        state.orders.delete(order.clientOrderId)
        state.expiredOrders += 1
        await this.deps.ledger.append({
          type: 'order_cancelled',
          ts: this.ts(),
          clientOrderId: order.clientOrderId,
          orderId: paperOrderId(order.clientOrderId),
          reason: 'expired',
        })
        continue
      }
      const quote = byTicker.get(order.ticker)
      // Resting fills need the market to trade THROUGH our price — a mere
      // touch at L means the back of an unmodeled queue (review fix #2).
      if (quote && this.tradeThrough(order, quote)) {
        const bookKey = bookKeyOf(quote)
        const size = this.fillableAtLevel(order, quote, bookKey)
        if (size > 0) await this.applyFill(order, size, bookKey)
      }
    }
  }

  /**
   * Settle all open positions in `ticker` at the venue-reported result.
   * Realized P&L = payout − cost basis − fees. Idempotent per (ticker, time):
   * a repeated resolution with the same settledTime is a no-op.
   */
  async settle(input: SettlementInput): Promise<number> {
    const state = await this.sync()
    const key = `paper-${input.ticker}|${input.settledTime}`
    if (state.settlements.some((s) => s.key === key)) return 0

    const positions = [...state.positions.values()].filter((p) => p.ticker === input.ticker)
    if (positions.length === 0) return 0

    let totalRevenue = 0
    let totalCost = 0
    let totalFees = 0
    for (const position of positions) {
      const wins = (position.side === 'YES' && input.result === 'yes') || (position.side === 'NO' && input.result === 'no')
      totalRevenue += wins ? position.contracts : 0
      totalCost += position.costDollars
      totalFees += position.feeDollars
    }
    const pnlDollars = totalRevenue - totalCost - totalFees

    await this.deps.ledger.append({
      type: 'settlement',
      ts: this.ts(),
      key,
      ticker: input.ticker,
      marketResult: input.result,
      revenueDollars: totalRevenue,
      totalCostDollars: totalCost,
      feeDollars: totalFees,
      pnlDollars,
      settledTime: input.settledTime,
    })
    state.settlements.push({ key, ticker: input.ticker, result: input.result, pnlDollars, settledTime: input.settledTime })
    state.cashDollars += totalRevenue
    for (const side of ['YES', 'NO'] as const) {
      state.positions.delete(`${input.ticker}|${side}`)
    }
    return pnlDollars
  }

  /** Tickers with open paper positions — the runner polls these for venue resolution. */
  async tickersAwaitingSettlement(): Promise<string[]> {
    const state = await this.sync()
    return openPositionTickers(state)
  }

  private foldConfig() {
    return { startingBalanceDollars: this.deps.startingBalanceDollars, orderTtlMs: this.deps.orderTtlMs }
  }

  /** Marketable at placement: the book already satisfies the limit. */
  private marketable(order: PaperOrder, quote: NormalizedQuote): boolean {
    return order.side === 'YES' ? quote.askPrice <= order.limitPrice : 1 - quote.bidPrice <= order.limitPrice
  }

  /** Resting fill rule: the market must trade strictly through our price. */
  private tradeThrough(order: PaperOrder, quote: NormalizedQuote): boolean {
    return order.side === 'YES' ? quote.askPrice < order.limitPrice : 1 - quote.bidPrice < order.limitPrice
  }

  /**
   * Fillable size at the current book state: depth at the touched level minus
   * what this order already consumed there. A changed book resets the
   * allowance; absent depth data means "assume deep" (disclosed).
   */
  private fillableAtLevel(order: PaperOrder, quote: NormalizedQuote, bookKey: string): number {
    const depth = order.side === 'YES' ? quote.askSize : quote.bidSize
    if (order.bookKey !== bookKey) {
      order.bookKey = bookKey
      order.consumedAtLevel = 0
    }
    if (depth === undefined) return order.remainingCount
    return Math.min(order.remainingCount, Math.max(Math.floor(depth) - order.consumedAtLevel, 0))
  }

  /** Record one fill at the limit price: ledger first, then state. */
  private async applyFill(order: PaperOrder, count: number, bookKey: string): Promise<void> {
    if (count < 1) return
    const feeDollars = feeForOrder(this.feeModel, order.side, order.limitPrice, count)
    const fillId = `paper-fill-${++this.fillSeq}`
    await this.deps.ledger.append({
      type: 'fill',
      ts: this.ts(),
      fillId,
      orderId: paperOrderId(order.clientOrderId),
      ticker: order.ticker,
      outcomeSide: order.side === 'YES' ? 'yes' : 'no',
      count,
      yesPriceDollars: order.side === 'YES' ? order.limitPrice : round4(1 - order.limitPrice),
      noPriceDollars: order.side === 'NO' ? order.limitPrice : round4(1 - order.limitPrice),
      feeDollars,
      paperBookKey: bookKey,
    })

    const state = this.state
    state.fills.push({
      fillId,
      orderId: paperOrderId(order.clientOrderId),
      clientOrderId: order.clientOrderId,
      ticker: order.ticker,
      side: order.side,
      count,
      priceDollars: order.limitPrice,
      feeDollars,
      ts: this.ts(),
    })
    state.cashDollars -= count * order.limitPrice + feeDollars
    const key = `${order.ticker}|${order.side}`
    const position = state.positions.get(key) ?? { ticker: order.ticker, side: order.side, contracts: 0, costDollars: 0, feeDollars: 0 }
    position.contracts += count
    position.costDollars += count * order.limitPrice
    position.feeDollars += feeDollars
    state.positions.set(key, position)

    order.remainingCount = Math.max(0, order.remainingCount - count)
    order.consumedAtLevel += count
    if (order.remainingCount === 0) state.orders.delete(order.clientOrderId)
  }
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

/** Identity of a book state: prices and visible depths at top of book. */
function bookKeyOf(quote: NormalizedQuote): string {
  return `${quote.bidPrice}:${quote.askPrice}:${quote.bidSize ?? ''}:${quote.askSize ?? ''}`
}
