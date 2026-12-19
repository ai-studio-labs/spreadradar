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
  /**
   * Total fee for one order of `count` contracts at `price`. Models with a
   * per-order rounding rule (Kalshi's cent round-up, Polymarket's 5-decimal
   * rounding) override this; the default is the linear per-contract rate.
   * Execution paths must use this, not costPerContract × count, so paper
   * accounting matches the venue's invoice.
   */
  costPerOrder?(side: OutcomeSide, price: number, count: number): number
}

/** Fee for one order: the model's per-order rule when it has one, else linear. */
export function feeForOrder(model: FeeModel, side: OutcomeSide, price: number, count: number): number {
  if (model.costPerOrder) return model.costPerOrder(side, price, count)
  return model.costPerContract(side, price) * count
}

function ceilToCent(dollars: number): number {
  return Math.ceil(round6(dollars) * 100) / 100
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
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
 * costPerContract returns the marginal per-contract rate; costPerOrder
 * applies the venue's cent round-up so execution accounting matches the
 * invoice (matters on small clips: up to ~1¢/contract at 30–80 lots).
 */
export class KalshiPerContractFeeModel implements FeeModel {
  readonly venue = 'kalshi' as const
  readonly description = 'Kalshi taker: 0.07 * P * (1 - P) per contract, ceil to cent per order'

  costPerContract(_side: OutcomeSide, price: number): number {
    if (price <= 0 || price >= 1) return 0
    return 0.07 * price * (1 - price)
  }

  costPerOrder(_side: OutcomeSide, price: number, count: number): number {
    if (price <= 0 || price >= 1 || count <= 0) return 0
    return ceilToCent(0.07 * count * price * (1 - price))
  }
}

/**
 * Kalshi resting-order (maker) rate on quadratic_with_maker_fees sports series:
 * ceil_to_cent(0.0175 * C * P * (1 - P)) per order. Resting orders take on
 * leg risk while waiting to fill, so default alerts assume taker on both legs.
 */
export class KalshiMakerFeeModel implements FeeModel {
  readonly venue = 'kalshi' as const
  readonly description = 'Kalshi maker: 0.0175 * P * (1 - P) per contract, ceil to cent per order'

  costPerContract(_side: OutcomeSide, price: number): number {
    if (price <= 0 || price >= 1) return 0
    return 0.0175 * price * (1 - price)
  }

  costPerOrder(_side: OutcomeSide, price: number, count: number): number {
    if (price <= 0 || price >= 1 || count <= 0) return 0
    return ceilToCent(0.0175 * count * price * (1 - price))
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
    this.description = `Polymarket taker: ${feeRate} * P * (1 - P) per share, 5-decimal rounding per fill`
  }

  costPerContract(_side: OutcomeSide, price: number): number {
    if (price <= 0 || price >= 1) return 0
    return this.feeRate * price * (1 - price)
  }

  costPerOrder(_side: OutcomeSide, price: number, count: number): number {
    if (price <= 0 || price >= 1 || count <= 0) return 0
    return Math.round(this.feeRate * count * price * (1 - price) * 1e5) / 1e5
  }
}

/**
 * Polymarket US taker fee schedule (verified 2026-12-14, https://docs.polymarket.us/fees.md):
 *   fee = Θ × C × P × (1 − P)
 *
 * Profiles:
 * - `api_promo`: API taker Θ = 0.0695 with the 70% API taker rebate through Dec 31, 2026
 *   (effective Θ = 0.02085). Rebate is credited back, not deducted at match time.
 * - `api_standard`: API taker Θ = 0.0695 (top API volume tier / new-account first 7 days).
 * - `api_base`: API taker Θ = 0.095 (<$10k trailing 30-day taker volume — conservative post-promo default).
 * - `web_tier1`: app/web trader with <$10k trailing 30-day taker volume, Θ = 0.11.
 * Makers pay zero and may earn tiered rebates (not counted toward entry edge).
 */
export type PolymarketUsFeeProfile = 'api_promo' | 'api_standard' | 'api_base' | 'web_tier1'

const PM_US_THETA: Record<PolymarketUsFeeProfile, number> = {
  api_promo: 0.0695 * 0.3,
  api_standard: 0.0695,
  api_base: 0.095,
  web_tier1: 0.11,
}

export class PolymarketUsFeeModel implements FeeModel {
  readonly venue = 'polymarket_us' as const
  readonly description: string

  constructor(readonly profile: PolymarketUsFeeProfile = 'api_promo') {
    this.description = `Polymarket US taker (${profile}): ${PM_US_THETA[profile]} * P * (1 - P) per contract`
  }

  costPerContract(_side: OutcomeSide, price: number): number {
    if (price <= 0 || price >= 1) return 0
    return PM_US_THETA[this.profile] * price * (1 - price)
  }
}

export function defaultFeeModels(): Record<Venue, FeeModel> {
  return {
    kalshi: new KalshiPerContractFeeModel(),
    polymarket: new PolymarketTakerFeeModel(0.05),
    polymarket_us: new PolymarketUsFeeModel('api_promo'),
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
