import type { NormalizedQuote } from '@spreadradar/domain'
import type { PaperState } from './paper/state.js'

/**
 * The public scorecard: a pure projection of the paper broker's state, which
 * is itself a projection of the ledger. Every number here traces to ledger
 * events — nothing is hand-curated (spec §5.5).
 *
 * MTM honesty: open positions are marked to EXIT value (YES at the current
 * Kalshi bid, NO at 1 − current yesAsk) — what the position could actually
 * be liquidated for right now, before exit fees.
 */

export interface ScorecardDayPoint {
  date: string // UTC
  realizedPnlDollars: number
  settledMarkets: number
}

export interface Scorecard {
  generatedAt: string
  fillModel: string
  bankroll: {
    startingBalanceDollars: number
    cashDollars: number
    realizedPnlDollars: number
    unrealizedMtmDollars: number
    equityDollars: number
  }
  settled: {
    markets: number
    winners: number
    winRate: number | null
    realizedPnlDollars: number
  }
  fills: {
    ordersPlaced: number
    ordersFilled: number
    ordersExpired: number
    fillRate: number | null
    totalContracts: number
    totalFeesDollars: number
    averageFillSize: number | null
    /** Intent edge at placement, weighted by filled contracts — the "captured edge". */
    averageEdgePerContractDollars: number | null
  }
  open: {
    positions: number
    contracts: number
    costBasisDollars: number
    restingOrders: number
    restingOrderCostDollars: number
  }
  daily: ScorecardDayPoint[]
}

export interface ScorecardInput {
  state: PaperState
  startingBalanceDollars: number
  /** Current Kalshi quotes by ticker, for mark-to-exit. Absent tickers mark at 0. */
  quotes?: Map<string, NormalizedQuote>
  now?: Date
}

export const FILL_MODEL_DISCLOSURE =
  'Paper simulation, no real capital. Fills at limit price, never better. Placement fills only while marketable (ask ≤ limit); ' +
  'resting orders fill only on strict trade-through (ask < limit) — a touch is back-of-queue; ' +
  'visible depth is consumed once per book state, so an unchanged book never fills the same liquidity twice; ' +
  'absent depth data assumes deep; resting orders expire by TTL; fees use per-order venue rounding.'

export function computeScorecard(input: ScorecardInput): Scorecard {
  const { state } = input
  const now = input.now ?? new Date()

  const settledByDay = new Map<string, ScorecardDayPoint>()
  for (const settlement of state.settlements) {
    const date = settlement.settledTime.slice(0, 10)
    const point = settledByDay.get(date) ?? { date, realizedPnlDollars: 0, settledMarkets: 0 }
    point.realizedPnlDollars += settlement.pnlDollars
    point.settledMarkets += 1
    settledByDay.set(date, point)
  }
  const daily = [...settledByDay.values()].sort((a, b) => a.date.localeCompare(b.date))

  const realizedPnlDollars = state.settlements.reduce((sum, s) => sum + s.pnlDollars, 0)
  const winners = state.settlements.filter((s) => s.pnlDollars > 0).length
  const settledMarkets = state.settlements.length

  const ordersFilled = new Set(state.fills.map((f) => f.clientOrderId))
  const totalContracts = state.fills.reduce((sum, f) => sum + f.count, 0)
  const totalFeesDollars = state.fills.reduce((sum, f) => sum + f.feeDollars, 0)

  // Captured edge: each fill joins back to the approved decision's intent.
  let edgeWeightedSum = 0
  for (const fill of state.fills) {
    const decision = state.decisions.get(fill.clientOrderId)
    if (decision) edgeWeightedSum += decision.intent.edgeDollars * fill.count
  }

  const openPositions = [...state.positions.values()]
  const openContracts = openPositions.reduce((sum, p) => sum + p.contracts, 0)
  const openCostBasis = openPositions.reduce((sum, p) => sum + p.costDollars + p.feeDollars, 0)

  // Liquidation P&L of open holdings: exit value minus what we paid (incl. fees).
  const unrealizedMtmDollars = openPositions.reduce((sum, position) => {
    const quote = input.quotes?.get(position.ticker)
    if (!quote) return sum
    const exitPrice = position.side === 'YES' ? quote.bidPrice : round4(1 - quote.askPrice)
    return sum + position.contracts * exitPrice - position.costDollars - position.feeDollars
  }, 0)
  // Equity = cash + liquidation value of open holdings (exit fees ignored = conservative).
  const equityDollars = state.cashDollars + openCostBasis + unrealizedMtmDollars

  const restingOrders = [...state.orders.values()]
  const restingOrderCostDollars = restingOrders.reduce((sum, o) => sum + o.remainingCount * o.limitPrice, 0)

  const ordersPlaced = state.placedOrderIds.size
  return {
    generatedAt: now.toISOString(),
    fillModel: FILL_MODEL_DISCLOSURE,
    bankroll: {
      startingBalanceDollars: input.startingBalanceDollars,
      cashDollars: state.cashDollars,
      realizedPnlDollars,
      unrealizedMtmDollars,
      equityDollars,
    },
    settled: {
      markets: settledMarkets,
      winners,
      winRate: settledMarkets > 0 ? winners / settledMarkets : null,
      realizedPnlDollars,
    },
    fills: {
      ordersPlaced,
      ordersFilled: ordersFilled.size,
      ordersExpired: state.expiredOrders,
      fillRate: ordersPlaced > 0 ? ordersFilled.size / ordersPlaced : null,
      totalContracts,
      totalFeesDollars,
      averageFillSize: state.fills.length > 0 ? totalContracts / state.fills.length : null,
      averageEdgePerContractDollars: totalContracts > 0 ? edgeWeightedSum / totalContracts : null,
    },
    open: {
      positions: openPositions.length,
      contracts: openContracts,
      costBasisDollars: openCostBasis,
      restingOrders: restingOrders.length,
      restingOrderCostDollars,
    },
    daily,
  }
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}
