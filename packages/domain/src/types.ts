export type Venue = 'kalshi' | 'polymarket' | 'polymarket_us'

export type OutcomeSide = 'YES' | 'NO'

/**
 * A venue-agnostic snapshot of one side of a prediction market.
 * All prices are implied probabilities in the range (0, 1).
 * `outcome` refers to the contract this quote describes (we normalize to YES).
 */
export interface NormalizedQuote {
  venue: Venue
  /** Canonical cross-venue key, e.g. 'FED-DEC-2026'. Assigned by the matcher, never by venues. */
  eventKey: string
  /** Venue-specific market identifier (Kalshi ticker / Polymarket condition id). */
  marketId: string
  /** Raw question text as the venue presents it. Kept for matching audits. */
  marketQuestion: string
  outcome: OutcomeSide
  bidPrice: number
  askPrice: number
  /** Contracts resting at the best bid/ask. Absent when the venue feed lacks sizes. */
  bidSize?: number
  askSize?: number
  /** Deep link to this market's page on the venue — the alert's "act now" target. */
  marketUrl?: string
  closeTime: string // ISO-8601
  /** The venue's stated resolution source/rules. Must match across venues for a valid arb. */
  resolutionSource: string
  /** ISO-8601 capture time of this quote. */
  asOf: string
  /** Original venue payload, retained for audit/replay. */
  raw?: unknown
}

/**
 * Human sign-off that both venues resolve on the same source and rules.
 * A price gap is only arbitrage when this exists; otherwise it is basis risk.
 */
export interface ResolutionAudit {
  audited: boolean
  auditor: string
  auditedAt: string // ISO-8601
  notes: string
}

/** One event matched across both venues, with both YES quotes and an audit gate. */
export interface MatchedPair {
  eventKey: string
  /** Exactly two quotes, one per venue, both for the YES outcome. */
  quotes: [NormalizedQuote, NormalizedQuote]
  resolutionAudit: ResolutionAudit
  active: boolean
}

export interface ArbDirection {
  /** Venue where we buy YES. */
  cheapVenue: Venue
  /** Venue where we buy NO (equivalent to selling YES at its bid). */
  expensiveVenue: Venue
  cheapYesAsk: number
  /** Derived as 1 - expensiveVenue YES bid (completeness assumption; see spread.ts). */
  expensiveNoAsk: number
}

export interface ArbSignal {
  /** Deterministic id from the canonical input snapshot — safe to re-detect, dedupe on insert. */
  signalId: string
  eventKey: string
  detectedAt: string // ISO-8601
  direction: ArbDirection
  /** Cost per $1 payout before fees: cheapYesAsk + expensiveNoAsk. */
  grossCost: number
  /** Total venue fees per contract pair. */
  fees: number
  /** grossCost + fees. Arb exists when netCost < 1 by more than the threshold. */
  netCost: number
  grossEdgePct: number
  netEdgePct: number
  /** Notional sizing for the configured bankroll. Detection-only product — never executed. */
  estContracts: number
  /**
   * Fillable size at the quoted prices: min of the cheap leg's ask depth and
   * the expensive leg's bid depth. Absent when either venue feed lacks sizes.
   */
  maxContracts?: number
  /** maxContracts × netEdgePct — the realistic dollar ceiling for this signal. */
  maxProfitUsd?: number
  pair: MatchedPair
}
