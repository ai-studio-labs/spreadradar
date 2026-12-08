import type { OutcomeSide, Venue } from './types.js'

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

/** No trading fees (Polygon gas is negligible at our contract sizes). */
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
 * PLACEHOLDER — verify against the current Kalshi fee schedule before
 * trusting any net-of-fee number. Kalshi's published formula is approximately
 * round_up_to_cent(0.0175 * C * P * (1 - P)) per ORDER of C contracts, which
 * is ~0.44c per contract near P = 50c and falls toward 0 at the extremes.
 * We apply the raw per-contract rate WITHOUT the per-order round-up: at
 * realistic order sizes the round-up is negligible, and applying it per
 * contract (as an earlier version did) wildly overstates tail fees.
 * Confirm the exact formula and rounding from current docs.
 */
export class KalshiPerContractFeeModel implements FeeModel {
  readonly venue = 'kalshi' as const
  readonly description =
    'PLACEHOLDER per-contract fee: 0.0175 * P * (1 - P), no round-up; VERIFY against current Kalshi docs'

  costPerContract(_side: OutcomeSide, price: number): number {
    if (price <= 0 || price >= 1) return 0
    return 0.0175 * price * (1 - price)
  }
}

export function defaultFeeModels(): Record<Venue, FeeModel> {
  return {
    kalshi: new KalshiPerContractFeeModel(),
    polymarket: new ZeroFeeModel('polymarket'),
  }
}
