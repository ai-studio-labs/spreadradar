import type { ArbDirection, OutcomeSide, Venue } from './types.js'

/**
 * Venue fee schedule, expressed per contract for a single buy fill.
 * `price` is the implied probability of the contract being bought (0..1);
 * for a NO buy this is the NO price, i.e. 1 - the YES bid on that venue.
 */
export interface FeeModel {
  readonly venue: Venue
  readonly description: string
  costPerContract(side: OutcomeSide, price: number): number
}

/** No trading fees (used for gross-edge comparisons and tests). */
export class ZeroFeeModel implements FeeModel {
  readonly description: string

  constructor(readonly venue: Venue) {
    this.description = `${venue}: zero trading fee`
  }

  costPerContract(): number {
    return 0
  }
}

/**
 * Kalshi taker fee schedule, verified 2026-12-10 against Kalshi's fee docs and
 * GET /trade-api/v2/series/{KXNFLGAME,KXNBAGAME} (fee_multiplier = 1,
 * fee_type = "quadratic_with_maker_fees"):
 *
 *   order fee = ceil_to_cent(0.07 * C * P * (1 - P))
 *
 * Returns the marginal per-contract rate without the per-order cent round-up
 * (at most $0.01 per order, < 0.01c/contract at 100+ contract clips).
 */
export class KalshiPerContractFeeModel implements FeeModel {
  readonly venue = 'kalshi' as const
  readonly description = 'Kalshi taker: 0.07 * P * (1 - P) per contract (per-order cent round-up omitted)'

  costPerContract(_side: OutcomeSide, price: number): number {
    if (price <= 0 || price >= 1) return 0
    return 0.07 * price * (1 - price)
  }
}

/**
 * Kalshi resting-order (maker) rate on quadratic_with_maker_fees sports series:
 * ceil_to_cent(0.0175 * C * P * (1 - P)) per order. Resting orders take on
 * leg risk while waiting to fill, so default alerts assume taker on both legs.
 */
export class KalshiMakerFeeModel implements FeeModel {
  readonly venue = 'kalshi' as const
  readonly description = 'Kalshi maker: 0.0175 * P * (1 - P) per contract (per-order cent round-up omitted)'

  costPerContract(_side: OutcomeSide, price: number): number {
    if (price <= 0 || price >= 1) return 0
    return 0.0175 * price * (1 - price)
  }
}

/**
 * Polymarket taker fee schedule, verified 2026-12-10 against
 * https://docs.polymarket.com/trading/fees:
 *
 *   fee = C * feeRate * P * (1 - P), rounded to 5 decimals USDC per fill.
 *
 * Sports (incl. NFL/NBA) feeRate = 0.05 (peaks at $0.0125/share at 50c).
 * Makers are never charged fees.
 */
export class PolymarketTakerFeeModel implements FeeModel {
  readonly venue = 'polymarket' as const
  readonly description: string

  constructor(readonly feeRate = 0.05) {
    this.description = `Polymarket taker: ${feeRate} * P * (1 - P) per share`
  }

  costPerContract(_side: OutcomeSide, price: number): number {
    if (price <= 0 || price >= 1) return 0
    return this.feeRate * price * (1 - price)
  }
}

export function defaultFeeModels(): Record<Venue, FeeModel> {
  return {
    kalshi: new KalshiPerContractFeeModel(),
    polymarket: new PolymarketTakerFeeModel(0.05),
  }
}

/**
 * Recomputes a YES+NO package under the verified taker-taker schedules.
 * Used to annotate receipts logged before the Dec 10 fee-model correction.
 */
export function takerPackageCost(direction: ArbDirection): {
  fees: number
  netCost: number
  netEdgePct: number
} {
  const models = defaultFeeModels()
  const fees =
    models[direction.cheapVenue].costPerContract('YES', direction.cheapYesAsk) +
    models[direction.expensiveVenue].costPerContract('NO', direction.expensiveNoAsk)
  const netCost = direction.cheapYesAsk + direction.expensiveNoAsk + fees
  return {
    fees: Math.round(fees * 10000) / 10000,
    netCost: Math.round(netCost * 10000) / 10000,
    netEdgePct: Math.round((1 - netCost) * 10000) / 10000,
  }
}
