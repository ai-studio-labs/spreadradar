import type { OutcomeSide, TradeIntent } from '@spreadradar/domain'
import type { LedgerEvent } from '../ledger.js'
import type { PortfolioState } from '../risk.js'

/**
 * The paper broker's state, as a pure fold over ledger events. This module
 * has no IO and no clock: the same event sequence always yields the same
 * state, at runtime and on replay (spec §5.4). The PaperBroker runtime and
 * the scorecard projection share this fold — one source of truth.
 *
 * Fold tolerance notes (load-bearing, do not "simplify"):
 * - A fill may precede its order_placed event in the ledger: immediate
 *   partial fills are written during sink.place(), before core appends the
 *   order record. Fills for unknown orders still apply position/cash; the
 *   order record arrives with its already-reduced remainingCount.
 * - order_placed therefore RESTS the order at the event's remainingCount;
 *   subsequent fills reduce it. Both orderings converge to identical state.
 */

export interface PaperOrder {
  clientOrderId: string
  ticker: string
  side: OutcomeSide
  limitPrice: number
  remainingCount: number
  placedAt: string
  /**
   * Per-level depth accounting: the book key (`bid:ask:bidSize:askSize`) the
   * order last consumed liquidity at, and how many contracts it consumed
   * there. An unchanged book never fills the same liquidity twice (review
   * fix #1); a changed book resets the allowance.
   */
  bookKey?: string
  consumedAtLevel: number
}

export interface PaperPosition {
  ticker: string
  side: OutcomeSide
  contracts: number
  /** Total fill cost (price × contracts), excluding fees. */
  costDollars: number
  /** Total fees paid on the fills that built this position. */
  feeDollars: number
}

export interface PaperSettlement {
  key: string
  ticker: string
  result: 'yes' | 'no'
  pnlDollars: number
  settledTime: string
}

export interface PaperDecision {
  clientOrderId: string
  intent: TradeIntent
  ts: string
}

export interface PaperState {
  cashDollars: number
  /** Resting orders by clientOrderId. */
  orders: Map<string, PaperOrder>
  /** Filled (open) positions keyed `${ticker}|${side}`. */
  positions: Map<string, PaperPosition>
  settlements: PaperSettlement[]
  /** Approved decisions by clientOrderId — the fill→edge join for the scorecard. */
  decisions: Map<string, PaperDecision>
  placedOrderIds: Set<string>
  /** Every fill seen, for dedupe and stats. */
  fills: PaperFillRecord[]
  expiredOrders: number
}

export interface PaperFillRecord {
  fillId: string
  orderId: string
  clientOrderId: string
  ticker: string
  side: OutcomeSide
  count: number
  priceDollars: number
  feeDollars: number
  ts: string
  /** Book state consumed — restores per-level depth accounting on replay. */
  paperBookKey?: string
}

export interface PaperFoldConfig {
  startingBalanceDollars: number
  orderTtlMs: number
}

export function emptyPaperState(cfg: PaperFoldConfig): PaperState {
  return {
    cashDollars: cfg.startingBalanceDollars,
    orders: new Map(),
    positions: new Map(),
    settlements: [],
    decisions: new Map(),
    placedOrderIds: new Set(),
    fills: [],
    expiredOrders: 0,
  }
}

const PAPER_ORDER_PREFIX = 'paper-'

export function paperOrderId(clientOrderId: string): string {
  return `${PAPER_ORDER_PREFIX}${clientOrderId}`
}

export function foldLedgerEvents(events: Iterable<LedgerEvent>, cfg: PaperFoldConfig): PaperState {
  const state = emptyPaperState(cfg)
  for (const event of events) {
    switch (event.type) {
      case 'decision':
        if (event.approved && event.clientOrderId) {
          state.decisions.set(event.clientOrderId, { clientOrderId: event.clientOrderId, intent: event.intent, ts: event.ts })
        }
        break
      case 'order_placed': {
        if (!event.orderId.startsWith(PAPER_ORDER_PREFIX)) break
        state.placedOrderIds.add(event.clientOrderId)
        if (event.remainingCount > 0) {
          const decision = state.decisions.get(event.clientOrderId)
          const order: PaperOrder = {
            clientOrderId: event.clientOrderId,
            // Self-contained fields win; the decision join is only a fallback
            // for partitions written before the event carried them (review fix #3).
            ticker: event.ticker ?? decision?.intent.marketId ?? '',
            side: event.side ?? decision?.intent.side ?? 'YES',
            limitPrice: event.limitPrice ?? decision?.intent.limitPrice ?? 0,
            remainingCount: event.remainingCount,
            placedAt: event.ts,
            consumedAtLevel: 0,
          }
          // Immediate fills precede their order_placed event in the stream;
          // restore level accounting from the fills already seen so a replayed
          // resting order can't re-consume the same book (review fix #1).
          const preFills = state.fills.filter((f) => f.clientOrderId === event.clientOrderId)
          const lastKey = preFills[preFills.length - 1]?.paperBookKey
          if (lastKey !== undefined) {
            let consumed = 0
            for (let i = preFills.length - 1; i >= 0 && preFills[i].paperBookKey === lastKey; i -= 1) {
              consumed += preFills[i].count
            }
            order.bookKey = lastKey
            order.consumedAtLevel = consumed
          }
          state.orders.set(event.clientOrderId, order)
        }
        break
      }
      case 'order_cancelled':
        if (state.orders.delete(event.clientOrderId)) {
          if (event.reason === 'expired') state.expiredOrders += 1
        }
        break
      case 'fill': {
        if (!event.orderId.startsWith(PAPER_ORDER_PREFIX)) break // live-mode fill in a shared ledger dir
        const clientOrderId = event.orderId.slice(PAPER_ORDER_PREFIX.length)
        const price = event.outcomeSide === 'yes' ? event.yesPriceDollars : event.noPriceDollars
        state.fills.push({
          fillId: event.fillId,
          orderId: event.orderId,
          clientOrderId,
          ticker: event.ticker,
          side: event.outcomeSide === 'yes' ? 'YES' : 'NO',
          count: event.count,
          priceDollars: price,
          feeDollars: event.feeDollars,
          ts: event.ts,
          paperBookKey: event.paperBookKey,
        })
        state.cashDollars -= event.count * price + event.feeDollars
        const key = `${event.ticker}|${event.outcomeSide === 'yes' ? 'YES' : 'NO'}`
        const position = state.positions.get(key) ?? {
          ticker: event.ticker,
          side: event.outcomeSide === 'yes' ? 'YES' : 'NO',
          contracts: 0,
          costDollars: 0,
          feeDollars: 0,
        }
        position.contracts += event.count
        position.costDollars += event.count * price
        position.feeDollars += event.feeDollars
        state.positions.set(key, position)
        // A fill against a resting order reduces it (tolerant of fill-before-record)
        // and consumes depth at its book level for replay fidelity (review fix #1).
        const order = clientOrderId ? state.orders.get(clientOrderId) : undefined
        if (order) {
          order.remainingCount = Math.max(0, order.remainingCount - event.count)
          if (event.paperBookKey !== undefined) {
            if (order.bookKey !== event.paperBookKey) {
              order.bookKey = event.paperBookKey
              order.consumedAtLevel = 0
            }
            order.consumedAtLevel += event.count
          }
          if (order.remainingCount === 0) state.orders.delete(clientOrderId as string)
        }
        break
      }
      case 'settlement': {
        if (!event.key.startsWith(PAPER_ORDER_PREFIX)) break
        if (state.settlements.some((s) => s.key === event.key)) break
        state.settlements.push({
          key: event.key,
          ticker: event.ticker,
          result: event.marketResult === 'yes' ? 'yes' : 'no',
          pnlDollars: event.pnlDollars,
          settledTime: event.settledTime,
        })
        state.cashDollars += event.revenueDollars
        for (const side of ['YES', 'NO'] as const) {
          state.positions.delete(`${event.ticker}|${side}`)
        }
        break
      }
      default:
        break
    }
  }
  return state
}

/** Risk-gate view of the paper book: same PortfolioState shape the live venue path produces. */
export function toPortfolioState(state: PaperState, now: Date = new Date()): PortfolioState {
  const byTicker = new Map<string, { contracts: number; exposureDollars: number }>()
  for (const position of state.positions.values()) {
    const net = byTicker.get(position.ticker) ?? { contracts: 0, exposureDollars: 0 }
    net.contracts += position.side === 'YES' ? position.contracts : -position.contracts
    net.exposureDollars += position.costDollars + position.feeDollars
    byTicker.set(position.ticker, net)
  }
  const today = now.toISOString().slice(0, 10)
  return {
    balanceDollars: state.cashDollars,
    positions: [...byTicker.entries()].map(([ticker, p]) => ({
      ticker,
      contracts: p.contracts,
      exposureDollars: p.exposureDollars,
    })),
    realizedPnlTodayDollars: state.settlements
      .filter((s) => s.settledTime.slice(0, 10) === today)
      .reduce((sum, s) => sum + s.pnlDollars, 0),
    restingOrderCostDollars: [...state.orders.values()].reduce(
      (sum, order) => sum + order.remainingCount * order.limitPrice,
      0,
    ),
  }
}

/** Tickers with open paper positions — candidates for settlement resolution. */
export function openPositionTickers(state: PaperState): string[] {
  return [...new Set([...state.positions.values()].map((p) => p.ticker))].sort()
}
