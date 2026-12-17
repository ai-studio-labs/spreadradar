import type { ArbSignal } from '@spreadradar/domain'

/** One scanner observation for one curated pair — the atomic unit of the data lake. */
export interface TickLeg {
  marketId: string
  bid: number
  ask: number
  /** Contracts resting at the best bid/ask; omitted when the venue feed lacks sizes. */
  bidSize?: number
  askSize?: number
}

export interface TickRecord {
  type: 'tick'
  ts: string // ISO-8601 capture time
  eventKey: string
  kalshi: TickLeg
  polymarket: TickLeg
  signal: ArbSignal | null
  note?: string
}

/** Tick for a Polymarket US pair (Kalshi × PM US or PM Intl × PM US). */
export interface UsTickRecord {
  type: 'us_tick'
  ts: string // ISO-8601 capture time
  eventKey: string
  legVenue: 'kalshi' | 'polymarket'
  kalshi?: TickLeg
  polymarket?: TickLeg
  polymarketUs: TickLeg
  signal: ArbSignal | null
  note?: string
}

export type AnyTickRecord = TickRecord | UsTickRecord

/** Channel timestamps the alerter (M3+) fills in as the signal goes out. */
export interface Dissemination {
  telegramFreeSentAt: string | null
  telegramPaidSentAt: string | null
  xPostedAt: string | null
  /** Set when an in-game signal aged past the freshness window before X could post it. */
  xSkippedAt?: string | null
  /** Set once the game's single post-settlement recap tweet has been posted to X. */
  xRecapPostedAt?: string | null
}

/**
 * A detected arb, persisted write-once under its signalId. First-seen wins;
 * later identical books dedupe against the existing record.
 */
export interface StoredSignal {
  type: 'signal'
  signalId: string
  firstSeenAt: string // ISO-8601
  signal: ArbSignal
  dissemination: Dissemination
}

export function newStoredSignal(signal: ArbSignal): StoredSignal {
  return {
    type: 'signal',
    signalId: signal.signalId,
    firstSeenAt: new Date().toISOString(),
    signal,
    dissemination: {
      telegramFreeSentAt: null,
      telegramPaidSentAt: null,
      xPostedAt: null,
    },
  }
}
