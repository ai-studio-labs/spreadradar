import { appendFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import {
  feeForOrder,
  KalshiPerContractFeeModel,
  PolymarketUsFeeModel,
  type OutcomeSide,
  type PolymarketUsFeeProfile,
} from '@spreadradar/domain'
import type {
  CreateOrderParams,
  KalshiFill,
  KalshiOrder,
  KalshiShardBalance,
  PlacedOrder,
} from '@spreadradar/kalshi-client'
import type {
  PmUsBalancesResponse,
  PmUsBook,
  PmUsExecution,
  PmUsOrder,
  PmUsOrderPreviewRequest,
  PmUsOrderResponse,
  PmUsPositionsResponse,
} from '@spreadradar/polymarket-us-client'
import type { MicroArbPlan } from './plan.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../../../..')

// Hard per-session attempt cap. Raised 3 → 6 (operator 2026-12-23) when the daily window was
// extended through the 6/7/8 PM ET hourly settlements — four settlement events per session now.
// The daily-loss breaker below remains the real blast-radius control. Both scaled 2× with the
// proof-stage capital step (operator 2026-12-27 "full go"): clip $5 → $10/leg, wall $15 → $30,
// same posture (~50% of per-venue bankroll per clip, ~79% of combined as the day wall).
// Env-overridable so the stack (not a rebuild) can carry future steps.
export const MICRO_ARB_MAX_ATTEMPTS_PER_SESSION = 6
export const MICRO_ARB_MAX_DAILY_LOSS_USD = Number(process.env.TRADER_MAX_DAILY_LOSS_USD ?? 15)

export interface MicroArbLiveClients {
  kalshi: {
    getBalance(): Promise<{ balanceDollars: number; balanceBreakdown?: KalshiShardBalance[] }>
    createOrder(params: CreateOrderParams): Promise<PlacedOrder>
    listOrders(params: { ticker?: string; status?: string }): Promise<KalshiOrder[]>
    listFills(params: { ticker?: string; orderId?: string; minTs?: number }): Promise<KalshiFill[]>
  }
  polymarketUs: {
    getBalances(): Promise<PmUsBalancesResponse>
    getPortfolioPositions(): Promise<PmUsPositionsResponse>
    placeOrder(order: PmUsOrderPreviewRequest, idempotencyKey: string): Promise<PmUsOrderResponse>
    getOrder(orderId: string): Promise<PmUsOrder>
    getMarketBook(slug: string): Promise<PmUsBook>
    getOpenOrders(): Promise<{ orders?: PmUsOrder[] }>
    cancelAllOrders(slugs?: string[]): Promise<Record<string, unknown>>
  }
}

export type MicroArbLiveEvent =
  | {
      kind: 'arb_attempt_start'
      ts: string
      attemptId: string
      eventKey: string
      kalshiClientOrderId: string
      pmUsIdempotencyKey: string
      plan: MicroArbPlan
      kalshiBalanceUsd: number
      /** Balance on the market's Kalshi exchange index when the runner resolved it. */
      kalshiShardBalanceUsd?: number
      pmUsBuyingPowerUsd: number
      pmUsBaseline: { qtyBought: number; qtySold: number }
      /** Set when those balances came from a recent background reading rather than a fresh round trip. */
      preflightAgeMs?: number
      /** Leg sequencing for this attempt ('concurrent' unless the caller chose fragile-first). */
      legOrder?: 'concurrent' | 'fragile_first' | 'maker_completion'
    }
  | {
      kind: 'arb_maker_rest_start'
      ts: string
      attemptId: string
      restId: string
      /** v0.93B: 0 = first rest, 1 = the single allowed retry after an expiry. */
      retry?: number
      /** v0.93A: which pricing rule set the rest price (BUY_SHORT rests are always floor_margin). */
      priceSource?: 'front_plus_tick' | 'cap' | 'floor_margin' | 'book_unavailable'
      /** v0.93A: the YES-side best bid/ask snapshot the pricing used, when the book was readable. */
      bookNow?: { yesBestBid: number; yesBestAsk: number }
      /** Number of Kalshi contracts the rest must complete against. */
      kalshiFilledContracts: number
      /** Outcome-side price cap that completes the arb with margin (receipt math). */
      priceCapPerContract: number
      ttlMs: number
      order: PmUsOrderPreviewRequest
      reason: string
    }
  | {
      /** v0.93B: a rest expiry followed by a re-evaluation that found the completion reachable. */
      kind: 'arb_maker_retry'
      ts: string
      attemptId: string
      retry: number
      mode: 'ioc_taker'
      yesPrice: number
      bookNow?: { yesBestBid: number; yesBestAsk: number }
      reason: string
    }
  | {
      /**
       * v0.98: after the FINAL rest expired, the last-chance taker completion evaluation. 'ioc' =
       * the fee-aware margin held and the IOC was fired; 'skip_velocity' | 'skip_no_tick_after_fee'
       * | 'skip_book_unavailable' = the fallback declined and the shared unwind tail ran.
       */
      kind: 'arb_maker_taker_fallback'
      ts: string
      attemptId: string
      action: 'ioc' | 'skip_velocity' | 'skip_no_tick_after_fee' | 'skip_book_unavailable'
      yesPrice?: number
      netMarginPerPair?: number
      velocityCentsPer10s?: number
      bookNow?: { yesBestBid: number; yesBestAsk: number }
      reason: string
    }
  | {
      kind: 'arb_leg_result'
      ts: string
      attemptId: string
      venue: 'kalshi' | 'polymarket_us'
      status: 'filled' | 'partial' | 'unfilled' | 'unknown'
      orderId?: string
      filledContracts: number
      avgContractPrice?: number
      feeUsd?: number
      error?: string
    }
  | {
      kind: 'arb_unwind_start'
      ts: string
      attemptId: string
      unwindId: string
      venue: 'kalshi' | 'polymarket_us'
      outcome: OutcomeSide
      contracts: number
      reason: string
      order: CreateOrderParams | PmUsOrderPreviewRequest
    }
  | {
      kind: 'arb_unwind_result'
      ts: string
      attemptId: string
      unwindId: string
      venue: 'kalshi' | 'polymarket_us'
      status: 'filled' | 'partial' | 'unfilled' | 'unknown'
      filledContracts: number
      avgContractPrice?: number
      feeUsd?: number
      error?: string
    }
  | {
      kind: 'arb_attempt_end'
      ts: string
      attemptId: string
      outcome: 'hedged' | 'no_fill' | 'unwound' | 'rejected' | 'manual_intervention_required'
      hedgedContracts: number
      residualContracts: number
      attemptPnlUsd: number
      sessionRealizedPnlUsd: number
      attemptsUsed: number
      halted: boolean
      reason?: string
    }

export interface MicroArbLiveLedger {
  append(event: MicroArbLiveEvent): Promise<void>
}

/** Append-only JSONL ledger; `arb_attempt_start` is fsync-awaited before any order write. */
export class LocalMicroArbLiveLedger implements MicroArbLiveLedger {
  readonly filePath: string

  constructor(dir?: string) {
    const logDir = dir ?? path.join(HERE, '../../logs')
    this.filePath = path.join(logDir, 'micro-arb-live-ledger.jsonl')
  }

  async append(event: MicroArbLiveEvent): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true })
    await appendFile(this.filePath, `${JSON.stringify(event)}\n`, 'utf8')
  }
}

export class MemoryMicroArbLiveLedger implements MicroArbLiveLedger {
  readonly events: MicroArbLiveEvent[] = []
  async append(event: MicroArbLiveEvent): Promise<void> {
    this.events.push(event)
  }
}

export interface MicroArbSessionState {
  attemptsUsed: number
  /** Realized USD P&L across live attempts this session (negative = loss). */
  realizedPnlUsd: number
  halted: boolean
  haltReason?: string
  /** v0.90 circuit breakers: losing unwinds chain and cumulative unwind drag. */
  consecutiveUnwindLosses?: number
  totalUnwindDragUsd?: number
}

/**
 * Account state read by the runner shortly before an attempt. Gaps last as little as 0.1 s, and
 * the three round trips an attempt would otherwise make first cost ~145 ms median (2026-12-20),
 * so the runner reads balances and positions in the background and hands them over while fresh.
 * The runner re-reads after every attempt, so a reading can only be wrong if someone else moved
 * money in the account during the last few seconds.
 */
export interface MicroArbPreflight {
  kalshiBalanceDollars: number
  /** Per-shard balances when Kalshi reports them — the attempt gate needs the market's shard. */
  kalshiBalanceBreakdown?: KalshiShardBalance[]
  pmUsBuyingPowerUsd: number
  pmUsPositions: PmUsPositionsResponse
  readAtMs: number
}

export const MICRO_ARB_PREFLIGHT_MAX_AGE_MS = 10_000

export interface MicroArbLiveConfig {
  maxAttemptsPerSession?: number
  maxDailyLossUsd?: number
  pmUsFeeProfile?: PolymarketUsFeeProfile
  reconcileDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  isKilled?: () => boolean
  now?: () => Date
  /** Recent background reading of both accounts; used instead of fresh round trips while young enough. */
  recentPreflight?: () => MicroArbPreflight | undefined
  preflightMaxAgeMs?: number
  /**
   * Balance available on the Kalshi exchange index ("shard") the given ticker trades on.
   * Kalshi does not auto-fund shards — an order draws on its market's `exchange_index`,
   * and rejects `insufficient_shard_balance` even when the account total is ample
   * (live 2026-12-23). Return undefined when the ticker's shard is unknown so the gate
   * falls back to the account total.
   */
  kalshiShardBalance?: (ticker: string) => number | undefined
  /**
   * Leg sequencing (profit-completion spec, 2026-12-24). 'concurrent' fires both IOCs at once
   * (legacy). 'fragile_first' fires the PM US leg alone and sends the Kalshi leg only on a
   * confirmed PM fill — a clean PM miss aborts before the Kalshi order exists, costing $0.00
   * instead of a stranded-leg unwind (2026-12-24: PM 0/6 fills, Kalshi 4/4, −$0.50 of unwind
   * slippage on otherwise-identical signals). A PM leg in an UNKNOWN state never aborts: the
   * Kalshi leg is withheld and the session halts for reconciliation, same as the unknown doctrine.
   * 'maker_completion' (change 3) is chosen per-plan when the gap is wide and the config is set:
   * Kalshi taker first, then REST the PM US leg at the price that completes the arb until TTL.
   */
  legOrder?: 'concurrent' | 'fragile_first' | 'maker_completion'
  /**
   * Change 3 — maker-completion mode (profit-completion spec 2026-12-24, "the shout trade").
   * Present = enabled; only plans whose detection gross edge AND worst-case net edge clear the
   * thresholds take this path. Kalshi is the deep reliable book (taker); PM US's phantom quotes
   * can't be raced with IOCs (0/6 on 2026-12-24), so the completing quote RESTS on PM US —
   * makers pay zero fees (verified 2026-12-20) — and the market comes to it within the TTL.
   */
  makerCompletion?: MakerCompletionConfig
  /**
   * v0.90 circuit breakers (unattended-safety layer for continuous operation). A chain of losing
   * unwinds means the venues are systematically filling us and moving against — stop. The drag
   * cap bounds the day's total unwind cost regardless of chain length. Halts are for the day
   * (the operator's pause script remains the master stop).
   */
  maxConsecutiveUnwindLosses?: number
  maxUnwindDragUsd?: number
  /**
   * v0.98: live BTC-velocity reader supplied by the session (ring-buffer proxy), sampled at
   * fallback-evaluation time — NOT at decision time, which can be a rest-TTL stale. Undefined =
   * velocity unmeasurable; the fallback then degrades open (fee-aware margin still applies).
   */
  velocityNow?: () => { c10: number; c30: number | undefined } | undefined
}

export interface MakerCompletionConfig {
  /** Wide-gap qualifier: raw detection edge (1 − both asks, pre-fee) must be at least this. */
  minGrossEdgePct: number
  /** ... and the plan's worst-case net edge at least this. */
  minWorstCaseNetEdgePct: number
  /** How long the PM US quote rests before cancel-on-expiry. */
  ttlMs: number
  /** Minimum worst-case margin locked into the rested completing price. */
  minMarginPct: number
  /**
   * v0.93B: rest expiries get this many RE-TRIES against fresh books before the shared unwind
   * tail runs. Each retry re-evaluates: if the completing price is reachable as a TAKER at the
   * touch, it takes the sure IOC instead of resting again; otherwise it re-rests (front-priced
   * where legal). Default 1 (spec 2026-12-27); 0 restores pure v0.89 behavior.
   */
  maxRestRetries?: number
  /**
   * v0.98 taker-fallback (spec 2026-12-28): after the final rest expires, re-read the PM US book
   * ONCE — if completing as a TAKER still nets ≥ minMarginPct per pair after the api_standard fee
   * (makers pay $0, takers don't) AND the session's live 10s velocity is at or below this
   * threshold, take the IOC and lock the thin win instead of unwinding. A completed pair is
   * hedged — velocity only matters for the naked window, so the completion threshold is
   * deliberately looser than the entry gate's. Undefined = fallback off (v0.93 behavior).
   */
  takerFallback?: { maxVelocityCentsPer10s: number }
}

/** Best YES-side bid/ask snapshot used to price/diagnose a maker rest (from getMarketBook). */
export interface PmYesBookNow {
  yesBestBid: number
  yesBestAsk: number
}

export const MAKER_COMPLETION_DEFAULTS = {
  minGrossEdgePct: 0.04,
  minWorstCaseNetEdgePct: 0.015,
  ttlMs: 25_000,
  minMarginPct: 0.005,
} as const

export type MicroArbAttemptResult =
  | { outcome: 'rejected'; reason: string }
  | {
      outcome: 'hedged' | 'no_fill' | 'unwound' | 'manual_intervention_required'
      attemptId: string
      hedgedContracts: number
      residualContracts: number
      attemptPnlUsd: number
      reason?: string
    }

export interface LegFill {
  status: 'filled' | 'partial' | 'unfilled' | 'unknown'
  orderId?: string
  filledContracts: number
  avgContractPrice?: number
  feeUsd?: number
  error?: string
}

interface PmUsBaseline {
  qtyBought: number
  qtySold: number
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function defaultIsKilled(): boolean {
  return process.env.ARB_KILL === '1' || existsSync(path.join(REPO_ROOT, 'KILL'))
}

export function pmUsBuyingPowerUsd(balances: PmUsBalancesResponse): number {
  const rows = balances.balances ?? []
  const usd = rows.find((r) => !r.currency || r.currency === 'USD') ?? rows[0]
  if (!usd) return 0
  const raw = usd.buyingPower ?? usd.available?.value ?? usd.currentBalance ?? 0
  return Number(raw) || 0
}

export function pmUsPositionBaseline(
  positions: PmUsPositionsResponse,
  slug: string,
): PmUsBaseline {
  const map = positions.positions ?? {}
  const row = map[slug] ?? Object.values(map).find((p) => p.marketMetadata?.slug === slug)
  return {
    qtyBought: Number(row?.qtyBought ?? 0) || 0,
    qtySold: Number(row?.qtySold ?? 0) || 0,
  }
}

/**
 * Which running total on a PM US position an intent moves. `BUY_SHORT` (buy NO) is booked as
 * SELLING YES, so it raises `qtySold` — verified live 2026-12-20 (test order EERC3DK016TC: 5 NO
 * bought → qtySold 5, netPosition -5). `SELL_SHORT` (sell NO ≡ buy YES) is assumed symmetric.
 */
export function pmUsIntentBucket(intent: PmUsOrderPreviewRequest['intent']): 'qtyBought' | 'qtySold' {
  return intent === 'ORDER_INTENT_BUY_LONG' || intent === 'ORDER_INTENT_SELL_SHORT' ? 'qtyBought' : 'qtySold'
}

function applyPmUsFill(
  baseline: PmUsBaseline,
  intent: PmUsOrderPreviewRequest['intent'],
  filled: number,
): PmUsBaseline {
  const bucket = pmUsIntentBucket(intent)
  return { ...baseline, [bucket]: baseline[bucket] + filled }
}

/** Terminal OrderState values per docs.polymarket.us; `PENDING_*` and `NEW` are still in flight. */
export function isTerminalPmUsOrderState(state: string | undefined): boolean {
  return /^ORDER_STATE_(FILLED|PARTIALLY_FILLED|CANCELED|REPLACED|REJECTED|EXPIRED)$/.test(state ?? '')
}

/** Bound on how long an in-flight PM US order is polled before its state is declared unknown. */
export const PM_US_ORDER_STATE_POLLS = 6
export const PM_US_ORDER_POLL_MS = 250

/**
 * Builds the immediate risk-flattening IOC order for an unhedged residual.
 * `residualYes > 0` means net long YES; `< 0` means net long NO.
 * Unwinds sweep at a 1¢ worst-acceptable contract price so they cross the spread
 * immediately rather than chasing the hedge on the other venue.
 *
 * PM US `price.value` is ALWAYS the YES-side price:
 * - SELL_LONG (sell YES) @ 0.0100 → accepts any YES bid >= $0.01.
 * - SELL_SHORT (sell NO) @ 0.9900 → buy YES <= $0.99 ⟺ sell NO >= $0.01.
 */
export function buildUnwindOrder(
  plan: MicroArbPlan,
  residualYes: number,
): { venue: 'kalshi' | 'polymarket_us'; outcome: OutcomeSide; contracts: number; order: CreateOrderParams | PmUsOrderPreviewRequest } | null {
  if (!Number.isInteger(residualYes) || residualYes === 0) return null
  const excessOnKalshi =
    plan.direction === 'YES_KALSHI__NO_PMUS' ? residualYes > 0 : residualYes < 0
  // v1.02: venue order counts must be positive integers — floor the residual (a fractional
  // value here would be rejected or, worse, mis-sized; the plan fix is in plan.ts).
  const contracts = Math.floor(Math.abs(residualYes))

  if (excessOnKalshi) {
    const outcome: OutcomeSide = plan.direction === 'YES_KALSHI__NO_PMUS' ? 'YES' : 'NO'
    return {
      venue: 'kalshi',
      outcome,
      contracts,
      order: {
        ticker: plan.kalshi.order.ticker,
        action: 'sell',
        side: outcome === 'YES' ? 'yes' : 'no',
        type: 'limit',
        count: contracts,
        priceDollars: 0.01,
        timeInForce: 'IOC',
      },
    }
  }

  const outcome: OutcomeSide = plan.direction === 'NO_KALSHI__YES_PMUS' ? 'YES' : 'NO'
  return {
    venue: 'polymarket_us',
    outcome,
    contracts,
    order: {
      marketSlug: plan.polymarketUs.order.marketSlug,
      type: 'ORDER_TYPE_LIMIT',
      price: { value: outcome === 'YES' ? '0.0100' : '0.9900', currency: 'USD' },
      quantity: contracts,
      tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL',
      intent: outcome === 'YES' ? 'ORDER_INTENT_SELL_LONG' : 'ORDER_INTENT_SELL_SHORT',
      manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
    },
  }
}

/**
 * Change 3 (maker-completion): the PM US rest order at the price that completes the arb.
 * `kLeg` is the RESOLVED Kalshi leg. The outcome-side price cap is the most a PM US contract
 * can cost while the pair still settles $1.00 with ≥ minMarginPct worst-case margin after
 * Kalshi's actual fill price and fee; it rounds DOWN to the tick so the margin always holds.
 * The rest never prices above the plan's own IOC limit — we never pay more than the taker plan
 * would have. Null when no tick in [1¢, 99¢] completes (caller unwinds the Kalshi leg instead).
 *
 * v0.93A: with `bookNow` (best YES bid/ask at rest time) the BUY_LONG rest (a bid) prices at
 * bestBid + 1 tick when that beats the deep ceiling — front of queue instead of the depth of
 * the book. BUY_SHORT already rests at the margin floor (the cheapest legal ask), which IS the
 * fill-optimal price, so it is unchanged; the receipts say which source priced the rest.
 */
export function buildMakerRestOrder(
  plan: MicroArbPlan,
  kLeg: LegFill,
  config: MakerCompletionConfig,
  bookNow?: PmYesBookNow,
): {
  order: PmUsOrderPreviewRequest
  pricePerContract: number
  priceCapPerContract: number
  priceSource: 'front_plus_tick' | 'cap' | 'floor_margin' | 'book_unavailable'
  bookNow?: PmYesBookNow
} | null {
  const n = kLeg.filledContracts
  if (!Number.isInteger(n) || n < 1) return null
  const kAvg = kLeg.avgContractPrice ?? plan.kalshi.contractLimitPrice
  const kFeePer = (kLeg.feeUsd ?? 0) / n
  const cap = Math.floor((1 - kAvg - kFeePer - config.minMarginPct) * 100) / 100
  if (cap < 0.01) return null
  const pEff = Math.min(cap, plan.polymarketUs.contractLimitPrice)
  if (pEff < 0.01) return null
  const intent = plan.polymarketUs.order.intent
  let yesPrice: number
  let priceSource: 'front_plus_tick' | 'cap' | 'floor_margin' | 'book_unavailable'
  if (intent === 'ORDER_INTENT_BUY_SHORT') {
    // Selling YES (buying NO): margin floor is the fill-optimal legal price — v0.93A leaves it.
    yesPrice = Math.round((1 - pEff) * 100) / 100
    priceSource = 'floor_margin'
  } else {
    // Buying YES: the deep ceiling is legal but unfilled-into-air (Dec 26: rests at the ceiling
    // expired 4×). With a book, bid bestBid + 1 tick — never above the cap, never below 1¢.
    const ceiling = Math.round(pEff * 100) / 100
    if (bookNow && Number.isFinite(bookNow.yesBestBid)) {
      const front = Math.round((bookNow.yesBestBid + 0.01) * 100) / 100
      yesPrice = Math.min(front, ceiling)
      priceSource = yesPrice < ceiling ? 'front_plus_tick' : 'cap'
    } else {
      yesPrice = ceiling
      priceSource = 'book_unavailable'
    }
  }
  if (yesPrice < 0.01 || yesPrice > 0.99) return null
  return {
    order: {
      ...plan.polymarketUs.order,
      price: { value: yesPrice.toFixed(4), currency: 'USD' },
      quantity: n,
      tif: 'TIME_IN_FORCE_GOOD_TILL_CANCEL',
    },
    pricePerContract: pEff,
    priceCapPerContract: cap,
    priceSource,
    bookNow,
  }
}

/**
 * v0.93B: can the arb still complete at the PM US touch RIGHT NOW? Returns the IOC order to
 * fire when the completing price is reachable as a taker (strictly better than re-resting: the
 * completion is immediate), or null when only a (possibly re-priced) rest could complete it.
 */
export function makerCompleteIocNow(
  plan: MicroArbPlan,
  kLeg: LegFill,
  config: MakerCompletionConfig,
  bookNow: PmYesBookNow,
): { order: PmUsOrderPreviewRequest; yesPrice: number } | null {
  const n = kLeg.filledContracts
  if (!Number.isInteger(n) || n < 1) return null
  const kAvg = kLeg.avgContractPrice ?? plan.kalshi.contractLimitPrice
  const kFeePer = (kLeg.feeUsd ?? 0) / n
  const cap = Math.floor((1 - kAvg - kFeePer - config.minMarginPct) * 100) / 100
  if (cap < 0.01) return null
  if (plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_SHORT') {
    // Buying NO: reachable when the YES best bid is at/above the margin floor.
    const yesFloor = Math.round((1 - Math.min(cap, plan.polymarketUs.contractLimitPrice)) * 100) / 100
    if (bookNow.yesBestBid + 1e-9 < yesFloor) return null
    const yesPrice = Math.min(bookNow.yesBestBid, 0.99)
    return {
      order: { ...plan.polymarketUs.order, price: { value: yesPrice.toFixed(4), currency: 'USD' }, quantity: n },
      yesPrice,
    }
  }
  // Buying YES: reachable when the YES best ask is at/below the cap.
  const ceiling = Math.min(cap, plan.polymarketUs.contractLimitPrice)
  if (bookNow.yesBestAsk - 1e-9 > ceiling) return null
  const yesPrice = Math.max(bookNow.yesBestAsk, 0.01)
  return {
    order: { ...plan.polymarketUs.order, price: { value: yesPrice.toFixed(4), currency: 'USD' }, quantity: n },
    yesPrice,
  }
}

const MAKER_POLL_MS = 500

/**
 * v0.98 taker-fallback: after the final maker rest expired, can the arb complete at the PM US
 * touch RIGHT NOW with the TAKER fee priced in? Unlike `makerCompleteIocNow` (maker fills pay
 * $0), this subtracts the venue-reported api_standard fee at the actual execution price and
 * requires the remaining per-pair margin ≥ config.minMarginPct — the spec's "nets ≥ break-even
 * after the api_standard fee". The candidate price comes straight from the book touch (cheapest
 * ask for BUY_LONG, best bid for BUY_SHORT), and since margin degrades monotonically away from
 * the touch, a single check at the touch decides. Null → the caller unwinds.
 */
export function takerFallbackIocNow(
  plan: MicroArbPlan,
  kLeg: LegFill,
  config: MakerCompletionConfig,
  bookNow: PmYesBookNow,
  pmFee: { costPerContract: (side: OutcomeSide, price: number) => number },
): { order: PmUsOrderPreviewRequest; yesPrice: number; netMarginPerPair: number } | null {
  const n = kLeg.filledContracts
  if (!Number.isInteger(n) || n < 1) return null
  const kAvg = kLeg.avgContractPrice ?? plan.kalshi.contractLimitPrice
  const kFeePer = (kLeg.feeUsd ?? 0) / n
  // Fee-free ceiling: the rest-order cap. The fee-aware cap can only sit at or below it.
  const cap = Math.floor((1 - kAvg - kFeePer - config.minMarginPct) * 100) / 100
  if (cap < 0.01) return null
  const yesPrice =
    plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_SHORT'
      ? (Number.isFinite(bookNow.yesBestBid) ? Math.min(bookNow.yesBestBid, 0.99) : NaN)
      : Number.isFinite(bookNow.yesBestAsk)
        ? Math.max(bookNow.yesBestAsk, 0.01)
        : NaN
  if (!Number.isFinite(yesPrice)) return null
  // BUY_SHORT buys NO at (1 − yesPrice); BUY_LONG buys YES at yesPrice. The PM US fee is
  // Θ·p·(1−p) at the bought contract's own price.
  const noFeeCap = Math.min(cap, plan.polymarketUs.contractLimitPrice)
  const pmCost = plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_SHORT' ? 1 - yesPrice : yesPrice
  if (plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_SHORT' && pmCost > noFeeCap + 1e-9) return null
  if (plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_LONG' && yesPrice > Math.min(cap, plan.polymarketUs.contractLimitPrice) + 1e-9)
    return null
  const feePer = pmCost > 0 && pmCost < 1 ? pmFee.costPerContract(plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_SHORT' ? 'NO' : 'YES', pmCost) : 0
  const netMarginPerPair = 1 - kAvg - kFeePer - pmCost - feePer
  if (netMarginPerPair < config.minMarginPct - 1e-9) return null
  return {
    order: { ...plan.polymarketUs.order, price: { value: yesPrice.toFixed(4), currency: 'USD' }, quantity: n },
    yesPrice,
    netMarginPerPair: Math.round(netMarginPerPair * 10000) / 10000,
  }
}

/**
 * Change 3 (maker-completion): poll the rested PM US order until it fills (cumQuantity reaches
 * the Kalshi fill count), the TTL expires (cancel-on-expiry, then two final reads to catch a
 * fill racing the cancel), or the kill switch trips (cancel + unknown → the caller's shared tail
 * unwinds the Kalshi residual and halts). Read errors NEVER cut the rest short — a lagging read
 * path must not cancel a live quote; only the deadline and the kill switch do. Maker fees are
 * zero (verified 2026-12-20), so the venue's commission is the fee; when the venue reports none
 * the fee books as 0 with the note on the record, never the taker model.
 */
export async function resolvePmUsMakerLeg(
  clients: MicroArbLiveClients,
  order: PmUsOrderPreviewRequest,
  outcome: OutcomeSide,
  targetContracts: number,
  placed: PromiseSettledResult<PmUsOrderResponse>,
  ttlMs: number,
  sleep: (ms: number) => Promise<void>,
  isKilled: () => boolean,
  nowMs: () => number,
): Promise<LegFill> {
  const contractFromYes = (yesPx: number): number => (outcome === 'YES' ? yesPx : 1 - yesPx)
  if (placed.status === 'rejected') {
    return {
      status: 'unknown',
      filledContracts: 0,
      error: `maker rest placement rejected: ${placed.reason instanceof Error ? placed.reason.message : String(placed.reason)} — Kalshi leg may be naked, halt for reconciliation`,
    }
  }
  const res = placed.value
  if (!res.id) {
    return { status: 'unknown', filledContracts: 0, error: 'maker rest placement returned no order id' }
  }
  // Maker fees are zero (verified 2026-12-20): the venue's commission on the polled order is the
  // fee; when no commission is reported the fee books as 0 with the note on the record — never
  // the taker fee model.
  let lastFee: number | undefined
  const summarize = (filled: number, orderId: string, error?: string): LegFill => {
    const leg: LegFill = { status: filledStatus(filled, targetContracts), orderId, filledContracts: filled, error }
    leg.feeUsd = lastFee !== undefined ? lastFee : 0
    if (lastFee === undefined) {
      leg.error = `${error ? `${error}; ` : ''}maker fee: venue reported no commission — booked $0 (PM US makers pay 0, verified 2026-12-20)`
    }
    return leg
  }
  const readCum = async (): Promise<{ cum: number; avgYes?: number; state?: string; fee?: number } | undefined> => {
    try {
      const fetched = await clients.polymarketUs.getOrder(res.id!)
      const fee = Number(fetched.commissionNotionalTotalCollected?.value)
      if (Number.isFinite(fee)) lastFee = fee
      return { cum: Math.max(0, Number(fetched.cumQuantity ?? 0)), avgYes: Number(fetched.avgPx?.value), state: fetched.state }
    } catch {
      return undefined
    }
  }
  const cancel = async (): Promise<void> => {
    try {
      await clients.polymarketUs.cancelAllOrders([order.marketSlug])
    } catch {
      // Cancel failures are logged by the caller's tail; the final reads below still bound the fill.
    }
  }

  const deadline = nowMs() + ttlMs
  let lastRead: { cum: number; avgYes?: number; state?: string } | undefined
  let readErrors = 0
  for (;;) {
    if (isKilled()) {
      await cancel()
      return summarize(lastRead?.cum ?? 0, res.id, 'kill switch during maker rest — cancelled, unwind the Kalshi residual')
    }
    const r = await readCum()
    if (r === undefined) {
      readErrors += 1
    } else {
      lastRead = r
      if (r.cum >= targetContracts) {
        const leg = summarize(
          r.cum,
          res.id,
          r.state && !isTerminalPmUsOrderState(r.state) ? `rest filled while ${r.state}` : undefined,
        )
        if (r.avgYes !== undefined && Number.isFinite(r.avgYes)) {
          leg.avgContractPrice = contractFromYes(r.avgYes)
        }
        return leg
      }
    }
    if (nowMs() >= deadline) break
    await sleep(MAKER_POLL_MS)
  }
  await cancel()
  // Two final reads to catch a fill racing the cancel.
  for (let i = 0; i < 2; i++) {
    await sleep(250)
    const r = await readCum()
    if (r !== undefined) lastRead = r
  }
  const cum = lastRead?.cum ?? 0
  const avg = lastRead?.avgYes !== undefined && Number.isFinite(lastRead.avgYes) ? contractFromYes(lastRead.avgYes) : undefined
  const leg = summarize(cum, res.id, cum > 0 ? 'maker rest partially filled before TTL — remainder cancelled' : 'maker rest expired unfilled — cancelled')
  leg.avgContractPrice = avg
  return leg
}

function sumPmUsExecutions(
  executions: PmUsExecution[] | undefined,
  outcome: OutcomeSide,
): { filled: number; avgContractPrice?: number } {
  const fills = (executions ?? []).filter(
    (e) => !e.orderRejectReason && Number(e.lastShares ?? 0) > 0,
  )
  const filled = fills.reduce((sum, e) => sum + Number(e.lastShares), 0)
  if (filled <= 0) return { filled: 0 }
  const yesNotional = fills.reduce(
    (sum, e) => sum + Number(e.lastShares) * Number(e.lastPx?.value ?? 0),
    0,
  )
  const yesAvg = yesNotional / filled
  return { filled, avgContractPrice: outcome === 'YES' ? yesAvg : 1 - yesAvg }
}

function filledStatus(filled: number, requested: number): LegFill['status'] {
  if (filled <= 0) return 'unfilled'
  return filled >= requested ? 'filled' : 'partial'
}

export async function resolveKalshiLeg(
  clients: MicroArbLiveClients,
  params: CreateOrderParams & { clientOrderId: string },
  outcome: OutcomeSide,
  placed: PromiseSettledResult<PlacedOrder>,
  minTsSec: number,
  sleep: (ms: number) => Promise<void>,
  reconcileDelayMs: number,
  kFee: KalshiPerContractFeeModel,
): Promise<LegFill> {
  if (placed.status === 'fulfilled') {
    const p = placed.value
    const reported = Number(p.fillCount)
    if (!Number.isFinite(reported)) {
      // Malformed or drifted response: never guess a fill count. Surface it as unknown so the
      // session halts for manual reconciliation instead of unwinding against a NaN.
      return {
        status: 'unknown',
        orderId: p.orderId,
        filledContracts: 0,
        feeUsd: 0,
        error: `Kalshi order response had no usable fill count (fill_count=${String(p.fillCount)})`,
      }
    }
    const filled = Math.max(0, Math.round(reported))
    const reportedYesAvg = p.averageFillPriceDollars !== undefined ? Number(p.averageFillPriceDollars) : NaN
    // `average_fill_price` is the YES-side price even for a NO order (V2 single book; verified on
    // the demo exchange 2026-12-20), so each NO contract cost 1 − that. A missing value falls back
    // to our own limit — the most a buy can have paid.
    const yesAvg =
      filled > 0
        ? Number.isFinite(reportedYesAvg)
          ? reportedYesAvg
          : outcome === 'YES'
            ? params.priceDollars
            : round4(1 - params.priceDollars)
        : undefined
    const avg = yesAvg === undefined ? undefined : outcome === 'YES' ? yesAvg : round4(1 - yesAvg)
    const venueFeePerContract = p.averageFeePaidDollars !== undefined ? Number(p.averageFeePaidDollars) : NaN
    return {
      status: filledStatus(filled, params.count),
      orderId: p.orderId,
      filledContracts: filled,
      avgContractPrice: avg,
      // Prefer the venue's own fee over the (conservatively cent-rounded) model.
      feeUsd:
        avg !== undefined && filled > 0
          ? Number.isFinite(venueFeePerContract)
            ? round4(venueFeePerContract * filled)
            : feeForOrder(kFee, outcome, avg, filled)
          : 0,
    }
  }

  const errMsg = placed.reason instanceof Error ? placed.reason.message : String(placed.reason)
  let lastReadError: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0 && reconcileDelayMs > 0) await sleep(reconcileDelayMs)
    try {
      const [orders, fills] = await Promise.all([
        clients.kalshi.listOrders({ ticker: params.ticker }),
        clients.kalshi.listFills({ ticker: params.ticker, minTs: minTsSec }),
      ])
      const match = orders.find((o: KalshiOrder) => o.client_order_id === params.clientOrderId)
      const matchedFills = match ? fills.filter((f) => f.order_id === match.order_id) : []
      const filled = matchedFills.reduce((sum, f) => sum + Number(f.count_fp), 0)
      if (match || filled > 0) {
        const notional = matchedFills.reduce(
          (sum, f) => sum + Number(f.count_fp) * Number(outcome === 'YES' ? f.yes_price_dollars : f.no_price_dollars),
          0,
        )
        const feeUsd = matchedFills.reduce((sum, f) => sum + Number(f.fee_cost ?? 0), 0)
        const avg = filled > 0 ? notional / filled : undefined
        return {
          status: filled > 0 ? filledStatus(filled, params.count) : 'unfilled',
          orderId: match?.order_id,
          filledContracts: filled,
          avgContractPrice: avg,
          feeUsd: filled > 0 ? feeUsd : 0,
          error: errMsg,
        }
      }
      // Reads succeeded and no order carries our client_order_id: IOC never matched.
      return { status: 'unfilled', filledContracts: 0, feeUsd: 0, error: errMsg }
    } catch (reconcileErr) {
      lastReadError = reconcileErr
    }
  }
  return {
    status: 'unknown',
    filledContracts: 0,
    error: `${errMsg}; reconciliation failed: ${lastReadError instanceof Error ? lastReadError.message : String(lastReadError)}`,
  }
}

export async function resolvePmUsLeg(
  clients: MicroArbLiveClients,
  order: PmUsOrderPreviewRequest,
  outcome: OutcomeSide,
  baseline: PmUsBaseline,
  placed: PromiseSettledResult<PmUsOrderResponse>,
  sleep: (ms: number) => Promise<void>,
  reconcileDelayMs: number,
  pFee: PolymarketUsFeeModel,
): Promise<LegFill> {
  const contractFromYes = (yesPx: number): number => (outcome === 'YES' ? yesPx : 1 - yesPx)
  const summarize = (filled: number, avg: number | undefined, orderId?: string, error?: string): LegFill => ({
    status: filledStatus(filled, order.quantity),
    orderId,
    filledContracts: filled,
    avgContractPrice: avg,
    feeUsd: avg !== undefined && filled > 0 ? feeForOrder(pFee, outcome, avg, filled) : 0,
    error,
  })

  /**
   * Reconcile an order we cannot read via the authoritative position totals (the same
   * diff the placed-rejected path uses). Returns undefined when the reads themselves
   * fail — callers decide whether that means 'unknown' (it always does today).
   */
  const reconcileViaPositions = async (errMsg: string): Promise<LegFill | undefined> => {
    try {
      if (reconcileDelayMs > 0) await sleep(reconcileDelayMs)
      const [positions, openOrders] = await Promise.all([
        clients.polymarketUs.getPortfolioPositions(),
        clients.polymarketUs.getOpenOrders(),
      ])
      const resting = (openOrders.orders ?? []).filter((o) => o.marketSlug === order.marketSlug)
      if (resting.length > 0) {
        await clients.polymarketUs.cancelAllOrders([order.marketSlug])
      }
      const nowPos = pmUsPositionBaseline(positions, order.marketSlug)
      // Diff the total this intent actually moves (BUY_SHORT raises qtySold — see pmUsIntentBucket).
      const bucket = pmUsIntentBucket(order.intent)
      const delta = nowPos[bucket] - baseline[bucket]
      const filled = Math.min(order.quantity, Math.max(0, Math.round(delta * 100) / 100))
      return summarize(filled, undefined, resting[0]?.id, `reconciled by positions: ${errMsg}`)
    } catch {
      return undefined
    }
  }

  if (placed.status === 'fulfilled') {
    const res = placed.value
    const fromExec = sumPmUsExecutions(res.executions, outcome)
    if (fromExec.filled > 0 || res.executions?.some((e) => e.orderRejectReason)) {
      return summarize(fromExec.filled, fromExec.avgContractPrice, res.id)
    }
    if (res.id) {
      // Without `synchronousExecution` the venue returns only an id, and an immediate read can
      // still be PENDING_NEW (verified live 2026-12-20). Worse, the read path can lag the write
      // path: 2026-12-22 order EG1MHZ3017DJ was created 21:05:15.149Z and the FIRST GET 404'd
      // 44ms later — a thrown error that killed the whole attempt mid-flight. Read errors on a
      // just-placed order (404 replica lag, 5xx, network) are therefore retried inside the SAME
      // poll budget; this function never throws, and an order still unreadable after the budget
      // is the 'unknown' halt path — never a crash that orphans the other leg.
      let fetched: PmUsOrder | undefined
      let readError: string | undefined
      for (let poll = 0; poll <= PM_US_ORDER_STATE_POLLS; poll++) {
        if (poll > 0) await sleep(PM_US_ORDER_POLL_MS)
        try {
          fetched = await clients.polymarketUs.getOrder(res.id)
          readError = undefined
          if (isTerminalPmUsOrderState(fetched.state)) break
        } catch (err) {
          fetched = undefined
          readError = err instanceof Error ? err.message : String(err)
        }
      }
      if (!fetched) {
        // v0.83 keep-watching refinement: a just-placed IOC whose reads all failed is
        // usually an expired order behind a lagging read path, not a live unknown. If the
        // position totals prove the account flat vs the pre-attempt baseline, report
        // unfilled and let the session keep watching; anything unproven stays 'unknown'.
        const reconciled = await reconcileViaPositions(
          `order ${res.id} unreadable after ${PM_US_ORDER_STATE_POLLS + 1} reads${readError ? `: ${readError}` : ''}`,
        )
        if (reconciled) return reconciled
        return {
          status: 'unknown',
          orderId: res.id,
          filledContracts: 0,
          error: `PM US order ${res.id} unreadable after ${PM_US_ORDER_STATE_POLLS + 1} reads${readError ? `: ${readError}` : ''}; position reconciliation could not prove the order flat`,
        }
      }
      const cum = Number(fetched.cumQuantity ?? 0)
      if (!isTerminalPmUsOrderState(fetched.state) || !Number.isFinite(cum)) {
        return {
          status: 'unknown',
          orderId: res.id,
          filledContracts: 0,
          error: `PM US order ${res.id} is ${fetched.state ?? 'in an unknown state'} after ${PM_US_ORDER_STATE_POLLS} state reads`,
        }
      }
      const filled = Math.max(0, cum)
      const yesAvg = Number(fetched.avgPx?.value)
      const leg = summarize(
        filled,
        fetched.avgPx?.value !== undefined && Number.isFinite(yesAvg) ? contractFromYes(yesAvg) : undefined,
        res.id,
      )
      // Prefer the venue's own commission over the model: the live test showed a fee at the
      // standard rate while the model assumed the promo rebate.
      const venueFee = Number(fetched.commissionNotionalTotalCollected?.value)
      if (filled > 0 && Number.isFinite(venueFee)) leg.feeUsd = venueFee
      if (filled === 0 && fetched.state !== 'ORDER_STATE_FILLED') leg.error = `PM US order ${fetched.state}`
      return leg
    }
    return summarize(0, undefined, undefined)
  }

  const errMsg = placed.reason instanceof Error ? placed.reason.message : String(placed.reason)
  const reconciled = await reconcileViaPositions(errMsg)
  if (reconciled) return reconciled
  return {
    status: 'unknown',
    filledContracts: 0,
    error: `${errMsg}; reconciliation failed (positions/open-orders unreadable)`,
  }
}

/**
 * Executes ONE bounded two-legged IOC micro-arb attempt with pre-write ledger
 * persistence, fill reconciliation (never blind-retried), and immediate
 * single-leg unwind when the hedge misses or partially fills.
 */
export async function executeMicroArbAttempt(
  clients: MicroArbLiveClients,
  ledger: MicroArbLiveLedger,
  plan: MicroArbPlan,
  state: MicroArbSessionState,
  config: MicroArbLiveConfig = {},
): Promise<MicroArbAttemptResult> {
  const maxAttempts = Math.min(
    MICRO_ARB_MAX_ATTEMPTS_PER_SESSION,
    config.maxAttemptsPerSession ?? 1,
  )
  const maxDailyLoss = Math.min(
    MICRO_ARB_MAX_DAILY_LOSS_USD,
    config.maxDailyLossUsd ?? MICRO_ARB_MAX_DAILY_LOSS_USD,
  )
  const sleep = config.sleep ?? defaultSleep
  const isKilled = config.isKilled ?? defaultIsKilled
  const now = config.now ?? (() => new Date())
  const reconcileDelayMs = config.reconcileDelayMs ?? 750
  // Default to the fee PM US actually collects at match time (Θ = 0.0695, observed live
  // 2026-12-20). The 70% API promo rebate is credited back later, if at all — never relied on.
  const profile = config.pmUsFeeProfile ?? 'api_standard'
  const kFee = new KalshiPerContractFeeModel()
  const pFee = new PolymarketUsFeeModel(profile)

  const reject = async (reason: string): Promise<MicroArbAttemptResult> => {
    await ledger.append({
      kind: 'arb_attempt_end',
      ts: now().toISOString(),
      attemptId: 'rejected',
      outcome: 'rejected',
      hedgedContracts: 0,
      residualContracts: 0,
      attemptPnlUsd: 0,
      sessionRealizedPnlUsd: state.realizedPnlUsd,
      attemptsUsed: state.attemptsUsed,
      halted: state.halted,
      reason,
    })
    return { outcome: 'rejected', reason }
  }

  if (state.halted) return reject(`session halted: ${state.haltReason ?? 'kill switch'}`)
  if (isKilled()) {
    state.halted = true
    state.haltReason = 'kill switch active'
    return reject(state.haltReason)
  }
  if (state.attemptsUsed >= maxAttempts) {
    return reject(`session attempt cap reached (${state.attemptsUsed}/${maxAttempts})`)
  }
  if (state.realizedPnlUsd <= -maxDailyLoss) {
    state.halted = true
    state.haltReason = `daily loss cap reached (${state.realizedPnlUsd.toFixed(2)} <= -${maxDailyLoss})`
    return reject(state.haltReason)
  }
  // v0.90 circuit breakers: unwind losses are the expensive failure shape — a chain of them or
  // a heavy drag day means conditions are wrong (adverse selection, venue behavior drift).
  const maxUnwindChain = config.maxConsecutiveUnwindLosses ?? 3
  if ((state.consecutiveUnwindLosses ?? 0) >= maxUnwindChain) {
    state.halted = true
    state.haltReason = `circuit breaker: ${state.consecutiveUnwindLosses} consecutive losing unwinds — halt for the day`
    return reject(state.haltReason)
  }
  const maxUnwindDrag = config.maxUnwindDragUsd ?? 1
  if ((state.totalUnwindDragUsd ?? 0) >= maxUnwindDrag) {
    state.halted = true
    state.haltReason = `circuit breaker: unwind drag $${state.totalUnwindDragUsd!.toFixed(4)} >= $${maxUnwindDrag} — halt for the day`
    return reject(state.haltReason)
  }
  if (plan.contracts < 1 || plan.worstCaseNetEdgePct < 0.005) {
    return reject('plan fails minimum worst-case net edge (0.5%)')
  }

  // A recent background reading stands in for the three round trips; anything older is read again.
  const cached = config.recentPreflight?.()
  const preflightAgeMs = cached === undefined ? undefined : now().getTime() - cached.readAtMs
  const useCached =
    cached !== undefined &&
    preflightAgeMs! >= 0 &&
    preflightAgeMs! <= (config.preflightMaxAgeMs ?? MICRO_ARB_PREFLIGHT_MAX_AGE_MS)
  let kalshiBalanceDollars: number
  let pmBuyingPower: number
  let pmPositions: PmUsPositionsResponse
  if (cached !== undefined && useCached) {
    kalshiBalanceDollars = cached.kalshiBalanceDollars
    pmBuyingPower = cached.pmUsBuyingPowerUsd
    pmPositions = cached.pmUsPositions
  } else {
    let reads: Awaited<ReturnType<MicroArbLiveClients['kalshi']['getBalance']>>
    let pmBal: PmUsBalancesResponse
    let positions: PmUsPositionsResponse
    try {
      ;[reads, pmBal, positions] = await Promise.all([
        clients.kalshi.getBalance(),
        clients.polymarketUs.getBalances(),
        clients.polymarketUs.getPortfolioPositions(),
      ])
    } catch (err) {
      return reject(`account preflight read failed: ${err instanceof Error ? err.message : String(err)}`)
    }
    kalshiBalanceDollars = reads.balanceDollars
    pmBuyingPower = pmUsBuyingPowerUsd(pmBal)
    pmPositions = positions
  }
  const kCost = plan.kalshi.worstCaseSpendUsd + plan.kalshi.worstCaseFeeUsd
  const pCost = plan.polymarketUs.worstCaseSpendUsd + plan.polymarketUs.worstCaseFeeUsd
  // Kalshi draws the order on the market's exchange index ("shard"), not the account total —
  // a shard with $0 rejects even when the total is ample (insufficient_shard_balance,
  // live 2026-12-23). Gate on the shard balance whenever the caller resolved the index.
  const kalshiShardBalance = config.kalshiShardBalance?.(plan.kalshi.order.ticker)
  const kalshiAvailable = kalshiShardBalance ?? kalshiBalanceDollars
  if (kalshiAvailable + 1e-9 < kCost) {
    return reject(
      kalshiShardBalance !== undefined
        ? `insufficient Kalshi cash on the market's exchange index ($${kalshiAvailable.toFixed(2)} < $${kCost.toFixed(2)}) — fund the shard via transferToExchangeIndex`
        : `insufficient Kalshi cash ($${kalshiAvailable.toFixed(2)} < $${kCost.toFixed(2)})`,
    )
  }
  if (pmBuyingPower + 1e-9 < pCost) {
    return reject(`insufficient PM US buying power ($${pmBuyingPower.toFixed(2)} < $${pCost.toFixed(2)})`)
  }
  if (isKilled()) {
    state.halted = true
    state.haltReason = 'kill switch active'
    return reject(state.haltReason)
  }

  state.attemptsUsed += 1
  const attemptId = randomUUID()
  const kalshiClientOrderId = `srk-${attemptId}`
  const pmUsIdempotencyKey = `srp-${attemptId}`
  const pmSlug = plan.polymarketUs.order.marketSlug
  const baseline = pmUsPositionBaseline(pmPositions, pmSlug)
  const minTsSec = Math.floor(now().getTime() / 1000) - 5

  // Change 3 — maker-completion mode selection (per-plan): only WIDE gaps rest the PM US quote.
  const makerCfg = config.makerCompletion
  const useMaker =
    makerCfg !== undefined &&
    plan.detectionGrossEdgePct >= makerCfg.minGrossEdgePct &&
    plan.worstCaseNetEdgePct >= makerCfg.minWorstCaseNetEdgePct

  // Durable intent BEFORE any network write can create an order.
  await ledger.append({
    kind: 'arb_attempt_start',
    ts: now().toISOString(),
    attemptId,
    eventKey: plan.kalshi.order.ticker,
    kalshiClientOrderId,
    pmUsIdempotencyKey,
    plan,
    kalshiBalanceUsd: kalshiBalanceDollars,
    kalshiShardBalanceUsd: kalshiShardBalance,
    pmUsBuyingPowerUsd: pmBuyingPower,
    pmUsBaseline: baseline,
    preflightAgeMs: useCached ? preflightAgeMs : undefined,
    legOrder: useMaker ? 'maker_completion' : (config.legOrder ?? 'concurrent'),
  })

  const appendLegResult = async (venue: 'kalshi' | 'polymarket_us', leg: LegFill): Promise<void> => {
    await ledger.append({
      kind: 'arb_leg_result',
      ts: now().toISOString(),
      attemptId,
      venue,
      status: leg.status,
      orderId: leg.orderId,
      filledContracts: leg.filledContracts,
      avgContractPrice: leg.avgContractPrice,
      feeUsd: leg.feeUsd,
      error: leg.error,
    })
  }

  const kParams: CreateOrderParams & { clientOrderId: string } = {
    ...plan.kalshi.order,
    clientOrderId: kalshiClientOrderId,
  }

  // 2026-12-22: a thrown PM read rejected Promise.all here, discarding the Kalshi leg's
  // in-flight resolution and skipping the leg records AND the unwind — the session halted
  // with a possibly naked filled leg. allSettled + the unknown fallback below mean a leg
  // error can never skip the other leg's result, the ledger appends, or the unwind.
  const settledLeg = (r: PromiseSettledResult<LegFill>, venue: 'kalshi' | 'polymarket_us'): LegFill =>
    r.status === 'fulfilled'
      ? r.value
      : {
          status: 'unknown',
          filledContracts: 0,
          error: `${venue} leg resolution threw: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`,
        }
  let kLeg: LegFill
  let pLeg: LegFill
  if (useMaker && makerCfg) {
    // Change 3 — the shout trade. Kalshi taker FIRST (the deep, reliable book), then REST the PM
    // US completing quote until its TTL. A Kalshi miss costs $0 (no rest exists); every other
    // failure shape (rest rejected / expired / partial / kill) resolves into the SAME shared tail
    // as the IOC paths — residual unwind, P&L, attempt_end — so the money path stays singular.
    const kOnly = await Promise.allSettled([clients.kalshi.createOrder(kParams)])
    kLeg = settledLeg(
      (await Promise.allSettled([resolveKalshiLeg(clients, kParams, plan.kalshi.outcome, kOnly[0]!, minTsSec, sleep, reconcileDelayMs, kFee)]))[0]!,
      'kalshi',
    )
    await appendLegResult('kalshi', kLeg)
    if (kLeg.status === 'unknown') {
      pLeg = {
        status: 'unfilled',
        filledContracts: 0,
        error: 'maker-completion: Kalshi leg unknown — PM rest withheld, halt for reconciliation',
      }
    } else if (kLeg.filledContracts <= 0) {
      pLeg = {
        status: 'unfilled',
        filledContracts: 0,
        error: 'maker-completion: Kalshi leg missed — PM rest never placed ($0)',
      }
    } else {
      const fetchBookNow = async (): Promise<PmYesBookNow | undefined> => {
        try {
          const b = await clients.polymarketUs.getMarketBook(plan.polymarketUs.order.marketSlug)
          const bid = (b.bids ?? []).map((l) => Number(l.px.value))
          const ask = (b.offers ?? []).map((l) => Number(l.px.value))
          const yesBestBid = bid.length ? Math.max(...bid) : NaN
          const yesBestAsk = ask.length ? Math.min(...ask) : NaN
          if (!Number.isFinite(yesBestBid) && !Number.isFinite(yesBestAsk)) return undefined
          return { yesBestBid, yesBestAsk }
        } catch {
          return undefined // pricing/fallback decisions below treat undefined as book_unavailable
        }
      }
      const maxRests = 1 + (makerCfg.maxRestRetries ?? 1)
      let bookNow = await fetchBookNow()
      for (let restTry = 0; ; restTry++) {
        const rest = buildMakerRestOrder(plan, kLeg, makerCfg, bookNow)
        if (!rest) {
          pLeg = {
            status: 'unfilled',
            filledContracts: 0,
            error: 'maker-completion: no tick completes the arb with margin — PM rest impossible; unwinding the Kalshi leg',
          }
          break
        }
        const restId = randomUUID()
        await ledger.append({
          kind: 'arb_maker_rest_start',
          ts: now().toISOString(),
          attemptId,
          restId,
          retry: restTry,
          priceSource: rest.priceSource,
          bookNow: rest.bookNow,
          kalshiFilledContracts: kLeg.filledContracts,
          priceCapPerContract: rest.priceCapPerContract,
          ttlMs: makerCfg.ttlMs,
          order: rest.order,
          reason:
            (restTry > 0 ? `retry ${restTry} after prior rest expired — ` : '') +
            `wide gap (gross ${(plan.detectionGrossEdgePct * 100).toFixed(2)}%, worst-case net ${(plan.worstCaseNetEdgePct * 100).toFixed(2)}%) — ` +
            `resting PM US ${rest.order.intent} at YES ${rest.order.price.value} to complete ${kLeg.filledContracts} pair(s) within ${makerCfg.ttlMs}ms`,
        })
        const placed = await Promise.allSettled([clients.polymarketUs.placeOrder(rest.order, `srm-${restId}`)])
        pLeg = await resolvePmUsMakerLeg(
          clients,
          rest.order,
          plan.polymarketUs.outcome,
          kLeg.filledContracts,
          placed[0]!,
          makerCfg.ttlMs,
          sleep,
          isKilled,
          () => now().getTime(),
        )
        if (pLeg.filledContracts > 0 || pLeg.status === 'unknown') break
        if (restTry + 1 >= maxRests) break
        const fresh = await fetchBookNow()
        if (!fresh) break
        // v0.93B retry: if the completion is reachable as a TAKER at the touch, take the sure
        // IOC instead of resting into the air again — then let the shared tail decide.
        const ioc = makerCompleteIocNow(plan, kLeg, makerCfg, fresh)
        if (ioc) {
          await ledger.append({
            kind: 'arb_maker_retry',
            ts: now().toISOString(),
            attemptId,
            retry: restTry + 1,
            mode: 'ioc_taker',
            yesPrice: ioc.yesPrice,
            bookNow: fresh,
            reason: 'completing price reachable at the PM US touch after rest expiry — taking the IOC instead of re-resting',
          })
          const pSettled = (await Promise.allSettled([clients.polymarketUs.placeOrder(ioc.order, `sri-${randomUUID()}`)]))[0]!
          pLeg = settledLeg(
            (await Promise.allSettled([resolvePmUsLeg(clients, ioc.order, plan.polymarketUs.outcome, baseline, pSettled, sleep, reconcileDelayMs, pFee)]))[0]!,
            'polymarket_us',
          )
          break
        }
        bookNow = fresh // loop: one more front-priced rest with a fresh TTL
      }
      // v0.98 taker-fallback (spec 2026-12-28): the final rest expired — one last look at the PM
      // US book before the unwind. A gap that persisted through the whole rest TTL is a real,
      // slow dislocation; if completing as a TAKER still nets ≥ minMarginPct after the
      // api_standard fee and the live velocity is inside the (looser) completion threshold, take
      // the IOC — a completed pair is hedged and settles $1 regardless of tape velocity. The
      // velocity is read NOW (config.velocityNow), not at decision time: a rest-TTL-old reading
      // is exactly the lull-hole class the 30s entry window was built for.
      if (makerCfg.takerFallback && pLeg.filledContracts <= 0 && pLeg.status !== 'unknown') {
        const velReading = config.velocityNow?.()
        const velocityCentsPer10s = velReading?.c10
        const velocityOk =
          velocityCentsPer10s === undefined || velocityCentsPer10s <= makerCfg.takerFallback.maxVelocityCentsPer10s
        const freshFallback = velocityOk ? await fetchBookNow() : undefined
        const ioc = freshFallback ? takerFallbackIocNow(plan, kLeg, makerCfg, freshFallback, pFee) : undefined
        if (ioc) {
          await ledger.append({
            kind: 'arb_maker_taker_fallback',
            ts: now().toISOString(),
            attemptId,
            action: 'ioc',
            yesPrice: ioc.yesPrice,
            netMarginPerPair: ioc.netMarginPerPair,
            velocityCentsPer10s,
            bookNow: freshFallback,
            reason:
              `final rest expired — completing as taker at YES ${ioc.yesPrice.toFixed(2)} nets ` +
              `${(ioc.netMarginPerPair * 100).toFixed(2)}% per pair after the api_standard fee ` +
              `(velocity ${velocityCentsPer10s?.toFixed(2) ?? 'unmeasured'}¢/10s ≤ ${makerCfg.takerFallback.maxVelocityCentsPer10s}¢)`,
          })
          const pSettled = (await Promise.allSettled([clients.polymarketUs.placeOrder(ioc.order, `srf-${randomUUID()}`)]))[0]!
          pLeg = settledLeg(
            (await Promise.allSettled([resolvePmUsLeg(clients, ioc.order, plan.polymarketUs.outcome, baseline, pSettled, sleep, reconcileDelayMs, pFee)]))[0]!,
            'polymarket_us',
          )
        } else {
          await ledger.append({
            kind: 'arb_maker_taker_fallback',
            ts: now().toISOString(),
            attemptId,
            action: !velocityOk ? 'skip_velocity' : freshFallback ? 'skip_no_tick_after_fee' : 'skip_book_unavailable',
            velocityCentsPer10s,
            bookNow: freshFallback ?? undefined,
            reason: !velocityOk
              ? `velocity ${velocityCentsPer10s?.toFixed(2)}¢/10s above the completion threshold ${makerCfg.takerFallback.maxVelocityCentsPer10s}¢ — unwinding`
              : freshFallback
                ? 'no PM US tick at the touch completes with margin after the taker fee — unwinding'
                : 'PM US book unreadable at fallback time — unwinding',
          })
        }
      }
    }
    await appendLegResult('polymarket_us', pLeg)
  } else if ((config.legOrder ?? 'concurrent') === 'fragile_first') {
    // Fragile-first: the PM US leg fires alone. A clean miss aborts BEFORE the
    // Kalshi order exists — $0.00, no unwind. An unknown PM state withholds the Kalshi leg and
    // halts for reconciliation (it may have filled; never guess). A PM fill proceeds to Kalshi
    // and flows through the shared unwind/P&L tail below.
    const pSettled = (await Promise.allSettled([clients.polymarketUs.placeOrder(plan.polymarketUs.order, pmUsIdempotencyKey)]))[0]!
    pLeg = settledLeg((await Promise.allSettled([resolvePmUsLeg(clients, plan.polymarketUs.order, plan.polymarketUs.outcome, baseline, pSettled, sleep, reconcileDelayMs, pFee)]))[0]!, 'polymarket_us')
    await appendLegResult('polymarket_us', pLeg)
    if (pLeg.status === 'unknown') {
      kLeg = {
        status: 'unfilled',
        filledContracts: 0,
        error: 'fragile-first: PM US order state unknown — Kalshi leg withheld for manual reconciliation',
      }
    } else if (pLeg.filledContracts <= 0) {
      kLeg = {
        status: 'unfilled',
        filledContracts: 0,
        error: 'fragile-first abort: PM US leg missed — Kalshi leg never sent',
      }
    } else {
      const kOnly = await Promise.allSettled([clients.kalshi.createOrder(kParams)])
      kLeg = settledLeg((await Promise.allSettled([resolveKalshiLeg(clients, kParams, plan.kalshi.outcome, kOnly[0]!, minTsSec, sleep, reconcileDelayMs, kFee)]))[0]!, 'kalshi')
    }
    await appendLegResult('kalshi', kLeg)
  } else {
    const [kSettled, pSettled] = await Promise.allSettled([
      clients.kalshi.createOrder(kParams),
      clients.polymarketUs.placeOrder(plan.polymarketUs.order, pmUsIdempotencyKey),
    ])
    const [kLegSettled, pLegSettled] = await Promise.allSettled([
      resolveKalshiLeg(clients, kParams, plan.kalshi.outcome, kSettled, minTsSec, sleep, reconcileDelayMs, kFee),
      resolvePmUsLeg(clients, plan.polymarketUs.order, plan.polymarketUs.outcome, baseline, pSettled, sleep, reconcileDelayMs, pFee),
    ])
    kLeg = settledLeg(kLegSettled, 'kalshi')
    pLeg = settledLeg(pLegSettled, 'polymarket_us')
    await appendLegResult('kalshi', kLeg)
    await appendLegResult('polymarket_us', pLeg)
  }

  // Ambiguous leg: never trade against it, and never return early — the early return this
  // replaced (pre-2026-12-22) skipped the unwind entirely, leaving a filled leg naked for
  // however long it takes a human to notice. The known leg's fill flows through the normal
  // unwind below; the session still halts for manual reconciliation either way.
  const ambiguousVenue =
    kLeg.status === 'unknown' ? ('kalshi' as const) : pLeg.status === 'unknown' ? ('polymarket_us' as const) : undefined
  if (ambiguousVenue) {
    state.halted = true
    state.haltReason = `ambiguous order state on ${ambiguousVenue} — reconcile manually before further trading`
  }

  const kFilled = kLeg.filledContracts
  const pFilled = pLeg.filledContracts
  const hedged = Math.min(kFilled, pFilled)
  const kYesCost = (kLeg.avgContractPrice ?? plan.kalshi.contractLimitPrice) * kFilled + (kLeg.feeUsd ?? 0)
  const pYesCost = (pLeg.avgContractPrice ?? plan.polymarketUs.contractLimitPrice) * pFilled + (pLeg.feeUsd ?? 0)

  if (kFilled === 0 && pFilled === 0) {
    await ledger.append({
      kind: 'arb_attempt_end',
      ts: now().toISOString(),
      attemptId,
      outcome: 'no_fill',
      hedgedContracts: 0,
      residualContracts: 0,
      attemptPnlUsd: 0,
      sessionRealizedPnlUsd: state.realizedPnlUsd,
      attemptsUsed: state.attemptsUsed,
      halted: state.halted,
    })
    return { outcome: 'no_fill', attemptId, hedgedContracts: 0, residualContracts: 0, attemptPnlUsd: 0 }
  }

  const residualYes =
    (plan.direction === 'YES_KALSHI__NO_PMUS' ? kFilled : -kFilled) +
    (plan.direction === 'NO_KALSHI__YES_PMUS' ? pFilled : -pFilled)

  let attemptPnl = hedged - kYesCost - pYesCost
  let residualAfterUnwind = residualYes
  let unwindError: string | undefined
  // Running expectation of the PM US position totals, so an unwind is diffed against what the
  // account should look like AFTER the entry fill rather than against zero.
  let pmBase: PmUsBaseline = applyPmUsFill(baseline, plan.polymarketUs.order.intent, pFilled)

  if (residualYes !== 0) {
    let remaining = residualYes
    for (let pass = 0; pass < 2 && remaining !== 0; pass++) {
      const unwind = buildUnwindOrder(plan, remaining)
      if (!unwind) break
      const unwindId = randomUUID()
      await ledger.append({
        kind: 'arb_unwind_start',
        ts: now().toISOString(),
        attemptId,
        unwindId,
        venue: unwind.venue,
        outcome: unwind.outcome,
        contracts: unwind.contracts,
        reason: `unhedged residual ${residualYes} YES-equivalent contracts`,
        order: unwind.order,
      })

      let uLeg: LegFill
      if (unwind.venue === 'kalshi') {
        const uParams: CreateOrderParams & { clientOrderId: string } = {
          ...(unwind.order as CreateOrderParams),
          clientOrderId: `sru-${unwindId}`,
        }
        const settled = await Promise.allSettled([clients.kalshi.createOrder(uParams)])
        uLeg = await resolveKalshiLeg(
          clients,
          uParams,
          unwind.outcome,
          settled[0]!,
          minTsSec,
          sleep,
          reconcileDelayMs,
          kFee,
        )
      } else {
        const settled = await Promise.allSettled([
          clients.polymarketUs.placeOrder(unwind.order as PmUsOrderPreviewRequest, `sru-${unwindId}`),
        ])
        uLeg = await resolvePmUsLeg(
          clients,
          unwind.order as PmUsOrderPreviewRequest,
          unwind.outcome,
          { ...pmBase },
          settled[0]!,
          sleep,
          reconcileDelayMs,
          pFee,
        )
        if (uLeg.status !== 'unknown') {
          pmBase = applyPmUsFill(pmBase, (unwind.order as PmUsOrderPreviewRequest).intent, uLeg.filledContracts)
        }
      }

      await ledger.append({
        kind: 'arb_unwind_result',
        ts: now().toISOString(),
        attemptId,
        unwindId,
        venue: unwind.venue,
        status: uLeg.status,
        filledContracts: uLeg.filledContracts,
        avgContractPrice: uLeg.avgContractPrice,
        feeUsd: uLeg.feeUsd,
        error: uLeg.error,
      })

      if (uLeg.status === 'unknown') {
        unwindError = uLeg.error ?? 'unwind state unknown'
        break
      }
      const uFilled = Math.min(remaining > 0 ? remaining : -remaining, uLeg.filledContracts)
      if (uFilled > 0) {
        // Closing the excess leg recovers proceeds (contract price × count − fee);
        // its entry cost was already charged in kYesCost/pYesCost above.
        const exitPrice = uLeg.avgContractPrice ?? 0.01
        attemptPnl += uFilled * exitPrice - (uLeg.feeUsd ?? 0)
        remaining = remaining > 0 ? remaining - uFilled : remaining + uFilled
      }
      if (uLeg.error && uLeg.status === 'unfilled') {
        unwindError = uLeg.error
      }
    }
    residualAfterUnwind = remaining
  }

  attemptPnl = round4(attemptPnl)
  state.realizedPnlUsd = round4(state.realizedPnlUsd + attemptPnl)

  const outcome =
    ambiguousVenue !== undefined || residualAfterUnwind !== 0
      ? 'manual_intervention_required'
      : residualYes !== 0
        ? 'unwound'
        : 'hedged'

  // v0.90 circuit-breaker accounting: a losing unwind extends the chain, a completed hedge
  // (or a $0 day) resets it. Drag accumulates until the day-level cap halts the session.
  if (outcome === 'unwound' && attemptPnl < 0) {
    state.consecutiveUnwindLosses = (state.consecutiveUnwindLosses ?? 0) + 1
    state.totalUnwindDragUsd = round4((state.totalUnwindDragUsd ?? 0) + -attemptPnl)
  } else if (outcome === 'hedged') {
    state.consecutiveUnwindLosses = 0
  }

  if (ambiguousVenue) {
    state.halted = true
    state.haltReason = `ambiguous order state on ${ambiguousVenue} — reconcile manually before further trading${unwindError ? `; unwind error: ${unwindError}` : ''}`
  } else if (residualAfterUnwind !== 0) {
    state.halted = true
    state.haltReason = `unwind incomplete (${residualAfterUnwind} YES-equivalent contracts still exposed)${unwindError ? `: ${unwindError}` : ''}`
  } else if (state.realizedPnlUsd <= -maxDailyLoss) {
    state.halted = true
    state.haltReason = `daily loss cap reached (${state.realizedPnlUsd.toFixed(2)} <= -${maxDailyLoss})`
  }

  await ledger.append({
    kind: 'arb_attempt_end',
    ts: now().toISOString(),
    attemptId,
    outcome,
    hedgedContracts: hedged,
    residualContracts: residualAfterUnwind,
    attemptPnlUsd: attemptPnl,
    sessionRealizedPnlUsd: state.realizedPnlUsd,
    attemptsUsed: state.attemptsUsed,
    halted: state.halted,
    reason: state.haltReason ?? unwindError,
  })

  return {
    outcome,
    attemptId,
    hedgedContracts: hedged,
    residualContracts: residualAfterUnwind,
    attemptPnlUsd: attemptPnl,
    reason: state.haltReason ?? unwindError,
  }
}
