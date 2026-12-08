import type { TradeIntent } from '@spreadradar/domain'

/**
 * The risk gate. Every trade intent passes through here before any order
 * exists, in every mode (dry-run, demo, production). Limits are compiled
 * configuration, not suggestions — the gate's rejections are final.
 */

export interface RiskLimits {
  /** Max net contracts held in one market after this trade. */
  maxContractsPerMarket: number
  /** Max contracts in a single order. */
  maxContractsPerOrder: number
  /** Max total capital at risk across positions + resting orders + new order, dollars. */
  maxTotalExposureDollars: number
  /** Halt ALL trading for the day once realized P&L ≤ −this, dollars. */
  maxDailyLossDollars: number
  /** Target notional per trade, dollars — the sizing input. */
  notionalPerTradeDollars: number
}

export const DEFAULT_LIMITS: RiskLimits = {
  maxContractsPerMarket: 10,
  maxContractsPerOrder: 10,
  maxTotalExposureDollars: 200,
  maxDailyLossDollars: 50,
  notionalPerTradeDollars: 25,
}

export interface PortfolioState {
  balanceDollars: number
  positions: Array<{ ticker: string; contracts: number; exposureDollars: number }>
  /** Realized P&L for the current UTC day; feeds the kill switch. */
  realizedPnlTodayDollars: number
  /** Capital reserved by currently resting orders. */
  restingOrderCostDollars: number
}

export type RiskDecision =
  | { intent: TradeIntent; approved: true; count: number; clientOrderId: string }
  | { intent: TradeIntent; approved: false; reason: string }

export function evaluateIntents(
  intents: TradeIntent[],
  portfolio: PortfolioState,
  limits: RiskLimits,
): RiskDecision[] {
  if (portfolio.realizedPnlTodayDollars <= -limits.maxDailyLossDollars) {
    return intents.map((intent) => ({
      intent,
      approved: false as const,
      reason: `daily loss kill switch (${portfolio.realizedPnlTodayDollars.toFixed(2)} <= -${limits.maxDailyLossDollars})`,
    }))
  }

  let committedExposure =
    portfolio.positions.reduce((sum, position) => sum + Math.abs(position.exposureDollars), 0) +
    portfolio.restingOrderCostDollars

  return intents.map((intent) => {
    const position = portfolio.positions.find((p) => p.ticker === intent.marketId)
    const held = Math.abs(position?.contracts ?? 0)
    const marketRoom = limits.maxContractsPerMarket - held
    if (marketRoom <= 0) {
      return { intent, approved: false as const, reason: `market position cap reached (${held} held)` }
    }

    let count = Math.min(
      Math.floor(limits.notionalPerTradeDollars / intent.limitPrice),
      limits.maxContractsPerOrder,
      marketRoom,
    )

    const exposureRoom = limits.maxTotalExposureDollars - committedExposure
    count = Math.min(count, Math.floor(exposureRoom / intent.limitPrice))

    const balanceRoom = portfolio.balanceDollars - portfolio.restingOrderCostDollars
    count = Math.min(count, Math.floor(balanceRoom / intent.limitPrice))

    if (count < 1) {
      return { intent, approved: false as const, reason: 'no room under exposure/balance caps' }
    }

    committedExposure += count * intent.limitPrice
    return { intent, approved: true as const, count, clientOrderId: clientOrderIdFor(intent) }
  })
}

/**
 * Deterministic idempotency key per (event, side, price): retries and loop
 * re-runs of the identical intent collapse to one venue-side order. Charset
 * per Kalshi docs: letters, digits, and _ - : + = / (max 64).
 */
export function clientOrderIdFor(intent: TradeIntent): string {
  const priceMicro = Math.round(intent.limitPrice * 10000)
  return `srx-${intent.eventKey}-${intent.side}-${priceMicro}`.slice(0, 64)
}