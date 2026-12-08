import { createHash } from 'node:crypto'
import type { FeeModel } from './fees.js'
import type {
  ArbDirection,
  ArbSignal,
  MatchedPair,
  NormalizedQuote,
  Venue,
} from './types.js'

export interface DetectArbOptions {
  feeModels: Record<Venue, FeeModel>
  /** Minimum net-of-fee edge (as a fraction) to emit a signal. Default 0.025 = 2.5%. */
  minNetEdgePct?: number
  /** Notional bankroll per pair, USD. Detection-only sizing hint. Default 1000. */
  bankrollPerPairUsd?: number
}

const DEFAULT_MIN_NET_EDGE_PCT = 0.025
const DEFAULT_BANKROLL_USD = 1000

/**
 * Detect a cross-venue arbitrage for one matched pair.
 *
 * The trade being priced: buy YES on the cheaper venue AND buy NO on the
 * more expensive venue. One of the two always pays $1 at resolution, so any
 * combined cost below $1 (net of fees) is a locked edge.
 *
 * Completeness assumption: buying NO at ask on a venue costs approximately
 * (1 - YES bid on that venue), valid while each venue's YES+NO books are
 * complete. Validate against real books in M1; if a venue's books are
 * asymmetric, extend NormalizedQuote with explicit NO asks.
 *
 * Viability is judged PER DIRECTION: a direction needs only the cheap
 * venue's YES ask and the expensive venue's YES bid. Deep-tail books are
 * often one-sided (zero bid), and rejecting the whole pair for that hides
 * real edges — the lesson of the 2026-12-01 Fed-tail dislocation.
 */
export function detectArb(pair: MatchedPair, options: DetectArbOptions): ArbSignal | null {
  const minNetEdgePct = options.minNetEdgePct ?? DEFAULT_MIN_NET_EDGE_PCT
  const bankrollUsd = options.bankrollPerPairUsd ?? DEFAULT_BANKROLL_USD

  if (pair.quotes.length !== 2) return null
  const [quoteA, quoteB] = pair.quotes
  if (!quoteA || !quoteB || quoteA.venue === quoteB.venue) return null

  const directions: Array<{ direction: ArbDirection; cheapQuote: NormalizedQuote; expensiveQuote: NormalizedQuote }> = []
  if (isValidAsk(quoteA.askPrice) && isValidBid(quoteB.bidPrice)) {
    directions.push({
      direction: {
        cheapVenue: quoteA.venue,
        expensiveVenue: quoteB.venue,
        cheapYesAsk: quoteA.askPrice,
        expensiveNoAsk: 1 - quoteB.bidPrice,
      },
      cheapQuote: quoteA,
      expensiveQuote: quoteB,
    })
  }
  if (isValidAsk(quoteB.askPrice) && isValidBid(quoteA.bidPrice)) {
    directions.push({
      direction: {
        cheapVenue: quoteB.venue,
        expensiveVenue: quoteA.venue,
        cheapYesAsk: quoteB.askPrice,
        expensiveNoAsk: 1 - quoteA.bidPrice,
      },
      cheapQuote: quoteB,
      expensiveQuote: quoteA,
    })
  }
  if (directions.length === 0) return null

  const priced = directions
    .map((entry) => {
      const { direction } = entry
      const grossCost = direction.cheapYesAsk + direction.expensiveNoAsk
      const fees =
        options.feeModels[direction.cheapVenue].costPerContract('YES', direction.cheapYesAsk) +
        options.feeModels[direction.expensiveVenue].costPerContract('NO', direction.expensiveNoAsk)
      const netCost = grossCost + fees
      return { ...entry, grossCost, fees, netCost }
    })
    .sort((a, b) => a.netCost - b.netCost)

  const best = priced[0]
  if (!best) return null

  const netEdgePct = 1 - best.netCost
  if (netEdgePct < minNetEdgePct) return null

  // Fillable size: buying YES at the cheap ask consumes cheap-side ask depth;
  // buying NO at (1 - expensive bid) consumes expensive-side bid depth.
  const legDepths = [best.cheapQuote.askSize, best.expensiveQuote.bidSize]
  const maxContracts = legDepths.every((size) => size !== undefined)
    ? Math.floor(Math.min(...(legDepths as number[])))
    : undefined

  return {
    signalId: signalIdFor(pair, best.direction),
    eventKey: pair.eventKey,
    detectedAt: new Date().toISOString(),
    direction: best.direction,
    grossCost: round4(best.grossCost),
    fees: round4(best.fees),
    netCost: round4(best.netCost),
    grossEdgePct: round4(1 - best.grossCost),
    netEdgePct: round4(netEdgePct),
    estContracts: Math.floor(bankrollUsd / best.netCost),
    maxContracts,
    maxProfitUsd: maxContracts === undefined ? undefined : round2(maxContracts * netEdgePct),
    pair,
  }
}

function isValidAsk(askPrice: number): boolean {
  return Number.isFinite(askPrice) && askPrice > 0 && askPrice < 1
}

function isValidBid(bidPrice: number): boolean {
  return Number.isFinite(bidPrice) && bidPrice > 0 && bidPrice < 1
}

function signalIdFor(pair: MatchedPair, direction: ArbDirection): string {
  // Price-stable by design: capture timestamps are excluded so identical books
  // across ticks dedupe to one signal. Changed books mint a new id.
  const canonical = [
    pair.eventKey,
    direction.cheapVenue,
    direction.expensiveVenue,
    direction.cheapYesAsk.toFixed(4),
    direction.expensiveNoAsk.toFixed(4),
  ].join('|')
  return `sig_${createHash('sha256').update(canonical).digest('hex').slice(0, 16)}`
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}
