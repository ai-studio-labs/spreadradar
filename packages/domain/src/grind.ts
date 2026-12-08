import type { FeeModel } from './fees.js'
import type { MatchedPair, NormalizedQuote, OutcomeSide, Venue } from './types.js'

/**
 * The consensus-gap grind (M6): a single-venue directional strategy.
 *
 * The reference venue's mid price is treated as the crowd's fair-value
 * estimate (the "sharp book"). When the executable venue offers a side
 * cheaper than that reference by more than fees + margin, buying it is a
 * positive-EV trade — never riskless, profitable only across many trades.
 * The executable venue is Kalshi (the only venue the operator can legally
 * trade); the reference is Polymarket.
 */

export interface TradeIntent {
  eventKey: string
  venue: Venue
  /** Venue market identifier (Kalshi ticker). */
  marketId: string
  action: 'buy'
  side: OutcomeSide
  /** Limit price for the chosen side, dollars. */
  limitPrice: number
  /** Reference fair value for the chosen side, dollars. */
  referencePrice: number
  /** reference − price − fee, per contract. The reason the trade exists. */
  edgeDollars: number
  reason: string
}

export interface GrindOptions {
  /** Fee model for the EXECUTABLE venue. */
  feeModel: FeeModel
  /** Venue we can trade. Default 'kalshi'. */
  executableVenue?: Venue
  /** Minimum net-of-fee edge per contract, dollars. Default 0.02. */
  minEdgeDollars?: number
  /** Only buy prices inside this band — the 75–92¢ grind zone, widened a touch. Default [0.6, 0.95]. */
  priceBand?: { min: number; max: number }
  /** Reference book must be two-sided with at least this depth at top. Default 100. */
  minReferenceDepth?: number
}

const DEFAULT_MIN_EDGE = 0.02
const DEFAULT_BAND = { min: 0.6, max: 0.95 }
const DEFAULT_MIN_DEPTH = 100

export function detectGrindIntent(pair: MatchedPair, options: GrindOptions): TradeIntent | null {
  const executableVenue = options.executableVenue ?? 'kalshi'
  const minEdge = options.minEdgeDollars ?? DEFAULT_MIN_EDGE
  const band = options.priceBand ?? DEFAULT_BAND
  const minDepth = options.minReferenceDepth ?? DEFAULT_MIN_DEPTH

  const executable = pair.quotes.find((quote) => quote.venue === executableVenue)
  const reference = pair.quotes.find((quote) => quote.venue !== executableVenue)
  if (!executable || !reference) return null

  // The reference must be a real two-sided market with depth — a thin or
  // one-sided book is an opinion, not a consensus.
  if (!(reference.bidPrice > 0 && reference.askPrice < 1)) return null
  const refDepth = Math.min(reference.bidSize ?? 0, reference.askSize ?? 0)
  if (refDepth < minDepth) return null

  const mid = (reference.bidPrice + reference.askPrice) / 2
  const candidates: TradeIntent[] = []

  // Buy YES on the executable venue when its ask is cheap vs the reference.
  if (executable.askPrice > 0 && executable.askPrice < 1 && inBand(executable.askPrice, band)) {
    const fee = options.feeModel.costPerContract('YES', executable.askPrice)
    const edge = mid - executable.askPrice - fee
    if (edge >= minEdge) {
      candidates.push(
        intent(pair, executable, 'YES', executable.askPrice, mid, edge,
          `reference mid ${mid.toFixed(3)} vs ask ${executable.askPrice.toFixed(3)}`),
      )
    }
  }

  // Buy NO when the executable venue's YES bid is rich vs the reference
  // (NO costs 1 − bid; the NO reference is 1 − mid).
  const noPrice = 1 - executable.bidPrice
  if (executable.bidPrice > 0 && executable.bidPrice < 1 && inBand(noPrice, band)) {
    const fee = options.feeModel.costPerContract('NO', noPrice)
    const edge = bid3(executable.bidPrice) - mid - fee
    if (edge >= minEdge) {
      candidates.push(
        intent(pair, executable, 'NO', noPrice, 1 - mid, edge,
          `reference mid ${mid.toFixed(3)} vs bid ${executable.bidPrice.toFixed(3)}`),
      )
    }
  }

  if (candidates.length === 0) return null
  return candidates.sort((a, b) => b.edgeDollars - a.edgeDollars)[0] ?? null
}

function intent(
  pair: MatchedPair,
  executable: NormalizedQuote,
  side: OutcomeSide,
  limitPrice: number,
  referencePrice: number,
  edgeDollars: number,
  reason: string,
): TradeIntent {
  return {
    eventKey: pair.eventKey,
    venue: executable.venue,
    marketId: executable.marketId,
    action: 'buy',
    side,
    limitPrice: round4(limitPrice),
    referencePrice: round4(referencePrice),
    edgeDollars: round4(edgeDollars),
    reason,
  }
}

function inBand(price: number, band: { min: number; max: number }): boolean {
  return price >= band.min && price <= band.max
}

/** Guard against float dust on 1 - bid arithmetic. */
function bid3(value: number): number {
  return Math.round(value * 10000) / 10000
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}