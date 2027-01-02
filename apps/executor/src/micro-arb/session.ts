import { CURATED_US_PAIRS, LIVE_WINDOW_DURATION_MS, type CuratedUsPairEntry } from '@spreadradar/domain'
import type { PolymarketUsFeeProfile } from '@spreadradar/domain'
import { isActiveBookState, type PmUsWsEnvelope } from '@spreadradar/ingest'
import type { KalshiYesTopOfBook } from '@spreadradar/kalshi-client'
import {
  pmUsBookToQuote,
  type PmUsOrderPreviewRequest,
  type PmUsOrderPreviewResponse,
} from '@spreadradar/polymarket-us-client'
import { bestGrossMicroArbEdge, planMicroArb, type MicroArbPlan } from './plan.js'
import type { TradeNotifyEvent } from './notify.js'
import {
  MICRO_ARB_MAX_ATTEMPTS_PER_SESSION,
  type MicroArbAttemptResult,
  type MicroArbSessionState,
} from './live.js'

/**
 * Watch session for one or many Kalshi × Polymarket US pairs in a single process.
 *
 * Everything that decides lives here and nothing here talks to an exchange: book updates
 * arrive through `onKalshiBook` / `onPmUsMessage`, and every outward action (shadow
 * preview, live attempt, logging, console) is a function handed in by the caller. That
 * keeps the routing and gating rules testable, and leaves `live.ts` as the only code
 * that can move money.
 *
 * Live gating across pairs: ONE attempt in flight for the whole session, a shared
 * attempts counter and halt flag, and a pause after a rejected attempt. The same
 * `MicroArbSessionState` is passed to every attempt, so the daily loss cap is one
 * number for the session, not one per pair.
 */

export const MICRO_ARB_PM_FEE_PROFILES: readonly PolymarketUsFeeProfile[] = [
  'api_standard',
  'api_promo',
  'api_base',
  'web_tier1',
]
/** Leagues classed as sports for the real-money gate (operator decision 2026-12-29: venue choice is data-driven). */
export const MICRO_ARB_SPORTS_LEAGUES: readonly string[] = ['nfl', 'nba', 'nhl']

/**
 * Operator decision 2026-12-29 lifts the 2026-12-20 non-sports-only real-money constraint:
 * Kalshi sports contracts are CFTC-regulated and available to the operator's account, and the
 * replay lane shows competitive in-game sports carrying the larger, longer-lived edges. The lift
 * is opt-in per session (TRADER_ALLOW_SPORTS_LIVE=1) so a default deploy stays conservative and
 * each sports window arms deliberately — every other gate (resolution audit, active, not closed,
 * YES-side Kalshi leg, clip/attempt/loss caps) still applies unchanged.
 */
export const MICRO_ARB_ALLOW_SPORTS_LIVE = process.env.TRADER_ALLOW_SPORTS_LIVE === '1'
export const MICRO_ARB_ALLOW_ETH_LIVE = process.env.TRADER_ALLOW_ETH_LIVE === '1'

/** A Kalshi top older than this against the tick that triggered the check is not traded on. */
const KALSHI_MAX_LAG_MS = 2_000
/** No live attempt for this long after the executor refused one (e.g. balances still moving). */
const LIVE_REJECT_BACKOFF_MS = 45_000

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export interface MicroArbPairSelection {
  /** Event keys in the order given; a value may hold several comma-separated keys. */
  eventKeys?: string[]
  /** Settlement date (YYYY-MM-DD) of a crypto ladder: every active strike that settles that day. */
  ladderDate?: string
  underlying?: 'BTC' | 'ETH'
}

/** When a pair stops being tradable: its `expiresAt` where it has one (daily ladder), else one live window. */
export function microArbPairClosesAt(entry: CuratedUsPairEntry): string {
  return entry.expiresAt ?? new Date(Date.parse(entry.closeTime) + LIVE_WINDOW_DURATION_MS).toISOString()
}

/**
 * Resolves the command-line selection to curated pairs and refuses anything the session must not
 * watch: unknown, retired, closed, or (when live) sports on a session not armed for sports.
 * Throws on the first problem.
 */
export function selectSessionPairs(
  selection: MicroArbPairSelection,
  options: { live: boolean; now?: Date; pairs?: CuratedUsPairEntry[]; allowSportsLive?: boolean; allowEthLive?: boolean },
): CuratedUsPairEntry[] {
  const now = options.now ?? new Date()
  const all = options.pairs ?? CURATED_US_PAIRS
  const keys: string[] = []
  const push = (key: string): void => {
    if (!keys.includes(key)) keys.push(key)
  }
  for (const raw of selection.eventKeys ?? []) {
    for (const key of raw.split(',').map((k) => k.trim()).filter(Boolean)) push(key)
  }
  if (selection.ladderDate !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(selection.ladderDate)) {
      throw new Error(`--ladder expects YYYY-MM-DD, got '${selection.ladderDate}'`)
    }
    const suffix = `-${selection.ladderDate.slice(5)}-K-US`
    const underlying = selection.underlying ?? 'BTC'
    for (const entry of all) {
      if (entry.active && entry.eventKey.startsWith(`CRYPTO-${underlying}-`) && entry.eventKey.endsWith(suffix)) {
        push(entry.eventKey)
      }
    }
    if (keys.length === 0) throw new Error(`No active ${underlying} ladder pairs settle on ${selection.ladderDate}`)
  }
  if (keys.length === 0) throw new Error('Give --event <eventKey> (repeatable) and/or --ladder <YYYY-MM-DD>')

  return keys.map((eventKey) => {
    const entry = all.find((e) => e.eventKey === eventKey)
    if (!entry) throw new Error(`Unknown US pair '${eventKey}'`)
    if (!entry.active) throw new Error(`Pair '${eventKey}' is retired (active: false)`)
    // Operator decision 2026-12-29: sports are tradable live, but only when the session is
    // explicitly armed (TRADER_ALLOW_SPORTS_LIVE=1 or allowSportsLive). Shadow mode is unaffected.
    const sportsLiveArmed = options.allowSportsLive ?? MICRO_ARB_ALLOW_SPORTS_LIVE
    if (options.live && !sportsLiveArmed && MICRO_ARB_SPORTS_LEAGUES.includes(entry.polymarketUsLeague)) {
      throw new Error(
        `Live sports pair '${eventKey}' requires TRADER_ALLOW_SPORTS_LIVE=1 — the 2026-12-20 non-sports-only ` +
          'constraint was lifted by operator decision 2026-12-29, but each sports window must arm explicitly.',
      )
    }
    const ethLiveArmed = options.allowEthLive ?? MICRO_ARB_ALLOW_ETH_LIVE
    if (options.live && entry.eventKey.startsWith('CRYPTO-ETH-') && !ethLiveArmed) {
      throw new Error(`Live ETH pair '${eventKey}' requires TRADER_ALLOW_ETH_LIVE=1 after the cloud-shadow gate`)
    }
    const closesAt = microArbPairClosesAt(entry)
    if (now.getTime() >= Date.parse(closesAt)) {
      throw new Error(`Pair '${eventKey}' closed at ${closesAt} — nothing left to arbitrage`)
    }
    if (entry.legVenue !== 'kalshi' || !entry.kalshiTicker || entry.kalshiSide !== 'YES') {
      throw new Error(`Micro-arb planner requires a YES-side Kalshi leg on '${eventKey}'`)
    }
    return entry
  })
}

/** Local calendar date of `now` as `YYYY-MM-DD`. */
export function localDateIso(now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/**
 * Hands-off arming (operator decision 2026-12-21). With no terminal to type into, a start may arm
 * live only by carrying the operator's go at start in `ARB_LIVE_CONFIRM`: the typed phrase plus the
 * local calendar date. The date makes a go good for one amount on one day, so one left behind in a
 * shell profile or a launcher cannot arm the next session.
 */
export function handsOffLivePhrase(clipUsd: number, now: Date = new Date()): string {
  return `LIVE $${clipUsd} ${localDateIso(now)}`
}

/** Exact match only: no trimming, so nothing but the phrase itself arms. */
export function isHandsOffLiveConfirmation(
  supplied: string | undefined,
  clipUsd: number,
  now: Date = new Date(),
): boolean {
  return supplied !== undefined && supplied === handsOffLivePhrase(clipUsd, now)
}

/**
 * v0.91: the ladder a pair belongs to — one hourly settlement (KXBTCD-26DEC2622-T49199.99 →
 * KXBTCD-26DEC2622) or the pair's own key when no strike suffix exists (daily eventKeys).
 * Attempt budgets are tracked per ladder, not per pair.
 */
export function ladderKeyOf(eventKey: string): string {
  const m = /-T\d+(?:\.\d+)?$/.exec(eventKey)
  return m ? eventKey.slice(0, m.index) : eventKey
}

export interface MicroArbSessionConfig {
  clipUsd: number
  priceProtectionCents: number
  pmFeeProfile: PolymarketUsFeeProfile
  cooldownMs: number
  live: boolean
  maxAttempts: number
  /**
   * v0.91: per-ladder attempt budget. A ladder (one hourly settlement, or the daily) may consume
   * at most this many of the session's attempts — the Dec 24 lesson: one hot hourly burned all 6
   * attempts in 9 minutes, an hour before the daily anchor it was built for. Default: min(3,
   * maxAttempts). Exhausted ladders reject loudly (`ladder_budget_reject`) without touching the
   * money path.
   */
  maxAttemptsPerLadder?: number
  /**
   * Profit-completion change 2 (2026-12-24 spec): PM US displayed depth at the quoted price
   * must cover this multiple of the clip before a plan may ticket — mirage quotes for 1–2 lots
   * die at the gate, not at the order endpoint. Undefined/0 = gate off. Runner default: 1.5.
   */
  pmDepthFactor?: number
  /**
   * v0.93C: maker-side liquidity preflight. When a plan qualifies for maker-completion under
   * `makerCompletion` thresholds, the PM US displayed size on the side the REST would quote
   * (BUY_LONG rests as a bid → bidSize; BUY_SHORT rests as an ask → askSize) must cover
   * makerDepthFactor × the clip. Dec 26 anatomy: rests into thin air expired 4× and each expiry
   * unwound at a loss — this gate dies those plans pre-ticket with zero writes. Undefined/0 = off.
   */
  makerDepthFactor?: number
  /** Maker-completion thresholds (same shape as live.ts) so the session can spot maker-eligible plans. */
  makerCompletion?: { minGrossEdgePct: number; minWorstCaseNetEdgePct: number }
  /**
   * v0.94 balance-aware planner tilt (operator-approved spec 2026-12-27): when the two venues'
   * tradeable balances drift apart by more than `imbalanceRatio` (activates; deactivates again
   * at imbalanceRatio × 1.5/1.8), plans whose expensive leg (>50¢/share) sits on the HEAVY
   * venue are skipped, so settlements statistically refill the light venue. A plan that puts
   * its expensive leg on the light venue must leave ≥ reserveMult × clip there after its
   * worst-case spend. imbalanceRatio 0/undefined = off (exact v0.93 behavior).
   */
  tilt?: { imbalanceRatio: number; reserveMult: number }
  /**
   * v0.96 fast-tape gate for maker-completion plans. The BTC proxy is the session's
   * nearest-to-50¢ Kalshi mid (binary delta tracks spot); when that mid's trailing-10s move
   * exceeds this many cents/10s, maker-eligible plans are skipped — resting a completing quote
   * 25–50s into a fast tape is exactly where every Dec 28 unwind loss came from
   * (−$1.64 at ~2¢/10s sustained, −$3.39 at ~4¢/10s). Undefined/0 = off. Runner default: 2.
   */
  maxVelocityCentsPer10s?: number
  /**
   * v0.97 minimum time-to-expiry gate (built 2026-12-28 from the two evening near-expiry losses:
   * 8:57 PM PT −$8.95 settled-wrong + 9:57 PM PT −$1.59 unwind, both on markets expiring ~3 min
   * out). A market that close to settlement has phantom books, no time to complete a pair or
   * unwind a one-sided fill, and an edge model that cannot price resolution risk. Plans on pairs
   * whose close is sooner than this many minutes are rejected pre-ticket with an `expiry_reject`
   * receipt. Undefined/0 = off. Runner default: 15.
   */
  minMinutesToClose?: number
  /**
   * v1.00 size-to-depth (built 2026-12-30 from the overnight anatomy: 808 pm_depth_rejects +
   * 335 maker_depth_rejects vs 6 tickets — detection was fine, the fixed clip was bigger than
   * the quoted book). When true, a depth-gate miss downsizes the plan to
   * floor(displayedDepth ÷ factor) contracts (rebuilt through planMicroArb — edge percentages are
   * size-invariant) instead of rejecting, provided the resized ticket's notional clears
   * minTicketNotionalUsd. False/undefined preserves the exact v0.89–v0.99 reject behavior.
   */
  sizeToDepth?: boolean
  /**
   * v1.00: absolute spend floor (contracts × both legs' limit prices) for a sized-down ticket;
   * below it the plan rejects as before. Undefined = 2.00 when sizeToDepth is on.
   */
  minTicketNotionalUsd?: number
}

export interface MicroArbSessionDeps {
  pairs: CuratedUsPairEntry[]
  config: MicroArbSessionConfig
  /** Append-only record of everything the session decided (one JSON object per call). */
  log: (obj: Record<string, unknown>) => void
  emit?: (line: string) => void
  emitError?: (line: string) => void
  isKilled?: () => boolean
  /** False while either venue's data feed is down: the last books are then not known to be current. */
  feedsUp?: () => boolean
  nowMs?: () => number
  /** Shared across every pair: attempts used, realized P&L, halt. Required when `config.live`. */
  liveState?: MicroArbSessionState
  /** Runs ONE live attempt for `plan`. Only ever called when `config.live`. */
  execute?: (
    plan: MicroArbPlan,
    eventKey: string,
    /** v0.98: live velocity reader for the taker-fallback's completion-time gate (never stale). */
    ctx?: { velocityNow?: () => { c10: number; c30: number | undefined } | undefined },
  ) => Promise<MicroArbAttemptResult>
  /** Awaited after every attempt before another may start (e.g. re-read PM US buying power). */
  afterAttempt?: () => Promise<void>
  /** Polymarket US's NON-EXECUTING order check, asked for every shadow ticket when given. */
  previewOrder?: (order: PmUsOrderPreviewRequest) => Promise<PmUsOrderPreviewResponse>
  /** Live-attempt Telegram notifier (attempt_start / attempt_result / halt). Never blocks trading. */
  notify?: (event: TradeNotifyEvent) => void
}

export interface MicroArbSession {
  /** Feed for `connectKalshiOrderbookSocket`'s `onBook`. Unknown tickers are ignored. */
  onKalshiBook(update: { ticker: string; top: KalshiYesTopOfBook; recvTs: string }): void
  /** Feed for `connectPmUsMarketSocket`'s `onMessage`. Books for other markets are ignored. */
  onPmUsMessage(raw: unknown, recvTs: string): void
  /** Buying power that must cover margin + premium of a PM US NO-buy leg; 0 plans none. Also the
   *  PM-side balance input for the v0.94 tilt (it is the venue's buying power). */
  setPmShortCapacityUsd(usd: number): void
  /** v0.94: Kalshi tradeable balance (total $ across shards) for the balance-tilt gate. */
  setKalshiBalanceUsd(usd: number): void
  /**
   * Forget every Kalshi book. Call whenever the Kalshi feed (re)connects: a book last updated before
   * a drop must not be checked against a PM US tick that arrived after it.
   */
  clearKalshiBooks(): void
  /** Same for PM US quotes, whenever the PM US feed (re)connects. */
  clearPmUsQuotes(): void
  stats(): MicroArbSessionStats
  isLiveInFlight(): boolean
  /** True once the session's attempt count or a halt says no further order may go out. */
  isStopRequested(): boolean
  /** For shutdown: no further evaluation on either feed. */
  stop(): void
  /**
   * v0.96b: ms timestamp of the last still-open watched pair's close (0 when every pair has
   * closed). The runner's stop timer reads this each tick so a session that picks up later-
   * settling pairs mid-run (hourly ladders listing after boot) outlives the earliest close.
   */
  lastOpenPairClosesAtMs(): number
}

export interface MicroArbSessionStats {
  updates: number
  tickets: number
  previews: number
  bestEdgeSeen: number
  pmShortCapacityUsd: number
  /** Plans eaten by the PM US depth gate (change 2) — the mirage-quote body count. */
  depthRejects: number
  /** v0.91: plans rejected because their ladder exhausted the per-ladder attempt budget. */
  ladderBudgetRejects: number
  /** v0.93C: maker-eligible plans rejected by the maker-side (rest-location) liquidity gate. */
  makerDepthRejects: number
  /** v0.94: plans skipped by the balance-aware tilt (expensive-on-heavy / light-reserve). */
  balanceTiltSkips: number
  /** v0.96: maker plans rejected by the fast-tape (BTC velocity) gate. */
  velocityRejects: number
  /** v0.97: plans rejected by the minimum time-to-expiry gate. */
  expiryRejects: number
  /** v1.00: depth-gate misses converted into smaller tickets (pm / maker). */
  pmDepthSizedDown: number
  makerDepthSizedDown: number
  /** v0.96: last velocity reading (10s/30s windows, cents/10s of the near-50¢ Kalshi mid). */
  velocity?: { c10: number; c30: number | undefined; eventKey: string }
  /** v0.94: last Kalshi balance fed by the runner's background preflight (stats snapshot). */
  kalshiBalanceUsd: number
  liveState?: MicroArbSessionState
  pairs: Array<{
    eventKey: string
    updates: number
    tickets: number
    previews: number
    bestEdgeSeen: number
    depthRejects: number
    ladderBudgetRejects: number
    makerDepthRejects: number
    balanceTiltSkips: number
    velocityRejects: number
    /** v0.97: plans rejected by the minimum time-to-expiry gate. */
    expiryRejects: number
    /** v1.00: depth-gate misses converted into smaller tickets (pm / maker). */
    pmDepthSizedDown: number
    makerDepthSizedDown: number
  }>
}

interface PairWatch {
  readonly entry: CuratedUsPairEntry
  kalshiTop?: KalshiYesTopOfBook
  kalshiAsOf: string
  /** Latest PM US YES quote (bid/ask/sizes); the PM US leg of a plan is derived from it. */
  pmQuote?: ReturnType<typeof pmUsBookToQuote>
  updates: number
  tickets: number
  previews: number
  bestEdgeSeen: number
  /** Plans rejected by the PM US depth gate (change 2) since the session started. */
  depthRejects: number
  /** v0.91: plans rejected by the per-ladder attempt budget for this pair's ladder. */
  ladderBudgetRejects: number
  /** v0.93C: maker-eligible plans rejected by the maker-side liquidity gate. */
  makerDepthRejects: number
  /** v0.94: plans skipped by the balance-aware tilt for this pair. */
  balanceTiltSkips: number
  /** v0.96: maker plans rejected by the fast-tape (BTC velocity) gate. */
  velocityRejects: number
  /** v0.97: plans rejected by the minimum time-to-expiry gate. */
  expiryRejects: number
  /** v1.00: depth-gate misses converted into smaller tickets (pm / maker). */
  pmDepthSizedDown: number
  makerDepthSizedDown: number
  /**
   * v0.99b: the expiry gate below fires on every book update once a pair enters its final
   * `minMinutesToClose` window (~333 lines/sec → a 396 MB full-record file from ONE hourly run
   * folder on 2026-12-29). Counters keep incrementing per evaluation; the receipt log fires
   * once per pair per window entry instead (time-to-close only decreases, so no reset is
   * needed within a run — a fresh session re-logs once per pair).
   */
  expiryRejectLogged: boolean
  /** v0.96: (ts, mid) ring buffer (~60s) for the session-wide BTC-velocity proxy. */
  mids: Array<{ ts: number; mid: number }>
  lastTicketAt: number
  previewInFlight: boolean
}

type Trigger = 'kalshi_ws' | 'pm_us_ws'

export function fmtPlan(plan: MicroArbPlan, pmFeeProfile: PolymarketUsFeeProfile): string {
  const k = plan.kalshi
  const p = plan.polymarketUs
  return (
    `${plan.direction} · ${plan.contracts} pairs · detection ${(plan.detectionNetEdgePct * 100).toFixed(2)}% net (PM US fee ${pmFeeProfile}) · ` +
    `worst-case ${(plan.worstCaseNetEdgePct * 100).toFixed(2)}% net\n` +
    `   Kalshi ${k.outcome} ${k.contracts}ct @ ≤$${k.contractLimitPrice.toFixed(2)} ` +
    `(spend ≤$${k.worstCaseSpendUsd.toFixed(2)}, fee $${k.worstCaseFeeUsd.toFixed(2)}) [${k.order.ticker}]\n` +
    `   PM US  ${p.outcome} ${p.contracts}ct @ ≤$${p.contractLimitPrice.toFixed(2)} ` +
    `(spend ≤$${p.worstCaseSpendUsd.toFixed(2)}, fee $${p.worstCaseFeeUsd.toFixed(2)}) ` +
    `[${p.order.intent} price.value=${p.order.price.value} = YES-side]\n` +
    `   Worst-case double fill: spend $${plan.worstCaseSpendUsd.toFixed(2)} → payout $${plan.contracts.toFixed(2)} ` +
    `→ +$${plan.worstCaseNetProfitUsd.toFixed(2)} net (post-promo Θ=0.095: +$${plan.postPromoBaseNetProfitUsd.toFixed(2)})`
  )
}

/** The mirror order of a plan's PM US leg: same market and size, opposite side, YES-price reflected. */
export function complementPreviewOrder(order: PmUsOrderPreviewRequest): PmUsOrderPreviewRequest {
  return {
    ...order,
    intent: order.intent === 'ORDER_INTENT_BUY_LONG' ? 'ORDER_INTENT_BUY_SHORT' : 'ORDER_INTENT_BUY_LONG',
    price: { value: (1 - Number(order.price.value)).toFixed(4), currency: 'USD' },
  }
}

export function createMicroArbSession(deps: MicroArbSessionDeps): MicroArbSession {
  const { config } = deps
  if (deps.pairs.length === 0) throw new Error('createMicroArbSession needs at least one pair')
  if (config.live && (!deps.liveState || !deps.execute)) {
    throw new Error('A live session needs liveState and execute')
  }
  if (
    !Number.isInteger(config.maxAttempts) ||
    config.maxAttempts < 1 ||
    config.maxAttempts > MICRO_ARB_MAX_ATTEMPTS_PER_SESSION
  ) {
    throw new Error(`maxAttempts must be an integer in 1..${MICRO_ARB_MAX_ATTEMPTS_PER_SESSION}`)
  }
  const perLadderCap = config.maxAttemptsPerLadder ?? Math.min(3, config.maxAttempts)
  if (!Number.isInteger(perLadderCap) || perLadderCap < 1 || perLadderCap > config.maxAttempts) {
    throw new Error(`maxAttemptsPerLadder must be an integer in 1..maxAttempts (${config.maxAttempts})`)
  }
  const emit = deps.emit ?? ((line: string) => console.log(line))
  const emitError = deps.emitError ?? ((line: string) => console.error(line))
  const isKilled = deps.isKilled ?? ((): boolean => false)
  const feedsUp = deps.feedsUp ?? ((): boolean => true)
  const nowMs = deps.nowMs ?? ((): number => Date.now())
  const liveState = config.live ? deps.liveState : undefined

  const watches: PairWatch[] = deps.pairs.map((entry) => ({
    entry,
    kalshiAsOf: '',
    updates: 0,
    tickets: 0,
    previews: 0,
    bestEdgeSeen: 0,
    depthRejects: 0,
    ladderBudgetRejects: 0,
    makerDepthRejects: 0,
    balanceTiltSkips: 0,
    velocityRejects: 0,
    expiryRejects: 0,
    expiryRejectLogged: false,
    pmDepthSizedDown: 0,
    makerDepthSizedDown: 0,
    mids: [],
    lastTicketAt: 0,
    previewInFlight: false,
  }))
  const byTicker = new Map(watches.map((w) => [w.entry.kalshiTicker ?? '', w]))
  const bySlug = new Map(watches.map((w) => [w.entry.polymarketUsSlug, w]))

  let updates = 0
  let tickets = 0
  let previews = 0
  let depthRejects = 0
  let ladderBudgetRejects = 0
  let makerDepthRejects = 0
  // v1.00: depth-gate misses converted into smaller tickets (see resizeToDepth).
  let pmDepthSizedDown = 0
  let makerDepthSizedDown = 0
  let balanceTiltSkips = 0
  let velocityRejects = 0
  let expiryRejects = 0
  let lastVelocity: { c10: number; c30: number | undefined; eventKey: string } | undefined
  let pmShortCapacityUsd = 0
  let kalshiBalanceUsd = 0
  // v0.94 tilt hysteresis: activates at imbalanceRatio, deactivates at imbalanceRatio × 1.5/1.8.
  let tiltActive = false
  // Receipt field for ticketed plans while the tilt regime is live: 'refills_light' when the
  // expensive leg settles on the light venue, 'cheap_leg_on_light' when only the cheap leg does.
  const planTiltField = (plan: MicroArbPlan): { tilt: string } | Record<string, never> => {
    if (!config.tilt || config.tilt.imbalanceRatio <= 0 || !tiltActive) return {}
    const expensiveVenue: 'kalshi' | 'polymarket_us' | undefined =
      plan.kalshi.contractLimitPrice > 0.5
        ? 'kalshi'
        : plan.polymarketUs.contractLimitPrice > 0.5
          ? 'polymarket_us'
          : undefined
    if (expensiveVenue === undefined) return {}
    const lightVenue: 'kalshi' | 'polymarket_us' =
      kalshiBalanceUsd < pmShortCapacityUsd ? 'kalshi' : 'polymarket_us'
    return { tilt: expensiveVenue === lightVenue ? 'refills_light' : 'cheap_leg_on_light' }
  }

  // v0.96 BTC-velocity proxy: the watch whose latest Kalshi mid is closest to 50¢ (binary delta
  // tracks spot dollar-for-dollar at the money). Two trailing windows — 10s (instantaneous) and
  // 30s (sustained). The 30s window exists because of the 2026-12-28 2:51 PM unwind: the gate
  // blocked the same crash at 4.01¢/10s, a ~20s lull dropped the 10s reading to 0.5, the gate
  // opened, and the crash resumed underneath us (−$2.72). A violent move with quiet breaths
  // still reads hot on the 30s window. Undefined when unmeasurable — degrades open.
  const VELOCITY_WINDOW_10S_MS = 10_000
  const VELOCITY_WINDOW_30S_MS = 30_000
  interface VelocityReading {
    c10: number
    c30: number | undefined
    eventKey: string
  }
  const btcVelocity = (): VelocityReading | undefined => {
    const now = nowMs()
    let proxy: PairWatch | undefined
    for (const w of watches) {
      const last = w.mids.at(-1)
      if (!last || now - last.ts > VELOCITY_WINDOW_30S_MS) continue
      if (!proxy || Math.abs(last.mid - 0.5) < Math.abs(proxy.mids.at(-1)!.mid - 0.5)) proxy = w
    }
    if (!proxy) return undefined
    const samples = proxy.mids.filter((m) => now - m.ts <= VELOCITY_WINDOW_30S_MS)
    if (samples.length < 2) return undefined
    const last = samples.at(-1)!
    const windowed = (windowMs: number, minSpanMs: number): number | undefined => {
      const inWin = samples.filter((m) => now - m.ts <= windowMs)
      if (inWin.length < 2) return undefined
      const first = inWin[0]
      const spanMs = last.ts - first.ts
      if (spanMs < minSpanMs) return undefined
      // cents moved × (10s / span) → cents per 10 seconds
      return (Math.abs(last.mid - first.mid) * 100 * 10_000) / spanMs
    }
    const c10 = windowed(VELOCITY_WINDOW_10S_MS, 2_000)
    if (c10 === undefined) return undefined
    // The 30s window needs a longer minimum span or it just re-measures noise; when too young,
    // fall back to the 10s reading so a fresh proxy in a real crash still reads hot.
    const c30 = windowed(VELOCITY_WINDOW_30S_MS, 8_000) ?? c10
    return { c10, c30, eventKey: proxy.entry.eventKey }
  }
  let liveInFlight = false
  let liveBackoffUntil = 0
  let stopRequested = false
  let stopped = false
  /** v0.91: live attempts launched per ladder (see ladderKeyOf). */
  const attemptsByLadder = new Map<string, number>()

  const liveResultLine = (res: MicroArbAttemptResult): string =>
    res.outcome === 'rejected'
      ? `   ⏭ Live attempt skipped: ${res.reason}`
      : `   ${res.outcome === 'hedged' ? '✅' : '⚠️'} Live result: ${res.outcome} · hedged=${res.hedgedContracts}ct · ` +
        `residual=${res.residualContracts}ct · P&L=$${res.attemptPnlUsd.toFixed(4)}` +
        `${res.reason ? ` · ${res.reason}` : ''}`

  // A notifier failure (sync throw from a custom impl) must never reach the feed handler.
  const notifySafe = (event: TradeNotifyEvent): void => {
    if (!deps.notify) return
    try {
      deps.notify(event)
    } catch (err) {
      emitError(`trade notify failed (${event.kind}): ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const runLiveAttempt = (w: PairWatch, ticket: number, plan: MicroArbPlan): void => {
    const eventKey = w.entry.eventKey
    const ladderKey = ladderKeyOf(eventKey)
    attemptsByLadder.set(ladderKey, (attemptsByLadder.get(ladderKey) ?? 0) + 1)
    liveInFlight = true
    void (async () => {
      try {
        const res = await deps.execute!(plan, eventKey, { velocityNow: () => btcVelocity() })
        emit(liveResultLine(res))
        deps.log({ kind: 'live_result', eventKey, ticket, result: res })
        notifySafe({
          kind: 'attempt_result',
          eventKey,
          ticket,
          outcome: res.outcome,
          hedgedContracts: res.outcome === 'rejected' ? 0 : res.hedgedContracts,
          residualContracts: res.outcome === 'rejected' ? 0 : res.residualContracts,
          attemptPnlUsd: res.outcome === 'rejected' ? 0 : res.attemptPnlUsd,
          reason: res.reason,
        })
        if (res.outcome === 'rejected') {
          // e.g. deposit not arrived yet — back off before re-checking balances.
          liveBackoffUntil = nowMs() + LIVE_REJECT_BACKOFF_MS
        } else if (liveState!.halted || liveState!.attemptsUsed >= config.maxAttempts) {
          stopRequested = true
        }
      } catch (err: unknown) {
        liveState!.halted = true
        liveState!.haltReason = err instanceof Error ? err.message : String(err)
        stopRequested = true
        notifySafe({ kind: 'halt', eventKey, ticket, reason: liveState!.haltReason })
        emitError(`   ✗ Live attempt threw — session halted: ${liveState!.haltReason}`)
        deps.log({ kind: 'live_error', eventKey, ticket, error: liveState!.haltReason })
      } finally {
        // Nothing else may start until balances have been re-read: an attempt just changed them.
        try {
          await deps.afterAttempt?.()
        } catch (err: unknown) {
          emitError(`   ! Post-attempt balance refresh failed: ${err instanceof Error ? err.message : String(err)}`)
        }
        liveInFlight = false
      }
    })()
  }

  const runShadowPreview = (w: PairWatch, ticket: number, plan: MicroArbPlan): void => {
    const eventKey = w.entry.eventKey
    w.previewInFlight = true
    void (async () => {
      try {
        const [primary, complement] = await Promise.all([
          deps.previewOrder!(plan.polymarketUs.order),
          deps.previewOrder!(complementPreviewOrder(plan.polymarketUs.order)),
        ])
        previews += 1
        w.previews += 1
        emit(
          `   ✓ PM US non-executing preview accepted: primary=${primary.order?.state ?? 'unknown'} ` +
            `(outcome=${primary.order?.marketMetadata?.outcome ?? '?'}), complement=${complement.order?.state ?? 'unknown'} — ZERO orders placed`,
        )
        deps.log({ kind: 'pm_us_preview', eventKey, ticket, primary, complement })
      } catch (err) {
        emitError(`   ✗ PM US preview rejected: ${err instanceof Error ? err.message : err}`)
        deps.log({ kind: 'pm_us_preview_error', eventKey, ticket, error: String(err) })
      } finally {
        w.previewInFlight = false
      }
    })()
  }

  const evaluate = (w: PairWatch, trigger: Trigger, recvTs: string): void => {
    if (stopped || stopRequested || isKilled() || !feedsUp() || !w.kalshiTop || !w.pmQuote) return
    // Mid-session expiry: an hourly ladder that has settled (or the daily at 5pm ET) must never be
    // evaluated again inside an extended window — the venues may still stream stale books until
    // delisting catches up. Selection-time checks in selectSessionPairs cover the start of the run.
    if (nowMs() >= Date.parse(microArbPairClosesAt(w.entry))) return
    // v0.97 — minimum time-to-expiry gate: the Dec 28 evening losses (−$8.95 settled-wrong at
    // 8:57 PM PT, −$1.59 unwind at 9:57 PM PT) were both plans on markets expiring ~3 minutes
    // out. That close to settlement the books are phantom, there is no time to complete a pair or
    // unwind a one-sided fill, and the edge model can't price resolution risk. Reject pre-ticket
    // with a receipt; the closed-pair check above keeps handling the already-settled case.
    if (config.minMinutesToClose !== undefined && config.minMinutesToClose > 0) {
      const closesAtMs = Date.parse(microArbPairClosesAt(w.entry))
      const minutesToClose = (closesAtMs - nowMs()) / 60_000
      if (minutesToClose < config.minMinutesToClose) {
        expiryRejects += 1
        w.expiryRejects += 1
        // v0.99b throttle: the counters above stay per-evaluation; the receipt logs once per
        // pair per window entry (this branch is hit on every book update inside the window).
        if (!w.expiryRejectLogged) {
          w.expiryRejectLogged = true
          deps.log({
            kind: 'expiry_reject',
            eventKey: w.entry.eventKey,
            minutesToClose: round2(minutesToClose),
            minMinutesToClose: config.minMinutesToClose,
            closesAt: new Date(closesAtMs).toISOString(),
            kalshiTop: w.kalshiTop,
            pmQuote: w.pmQuote,
          })
        }
        return
      }
    }
    const pmQuote = w.pmQuote
    if (pmQuote.bidSize === undefined || pmQuote.askSize === undefined) return
    // Captured for the closures below — TS narrowing doesn't survive into closure bodies.
    const pmBidSize: number = pmQuote.bidSize
    const pmAskSize: number = pmQuote.askSize
    w.updates += 1
    updates += 1
    const kalshiLagMs = Date.parse(recvTs) - Date.parse(w.kalshiAsOf)
    if (kalshiLagMs > KALSHI_MAX_LAG_MS) return
    const kalshiTop = w.kalshiTop
    w.bestEdgeSeen = Math.max(
      w.bestEdgeSeen,
      bestGrossMicroArbEdge(
        {
          yesBid: kalshiTop.yesBid,
          yesAsk: kalshiTop.yesAsk,
          yesBidSize: kalshiTop.yesBidSize,
          yesAskSize: kalshiTop.yesAskSize,
          asOf: w.kalshiAsOf,
        },
        {
          yesBid: pmQuote.bidPrice,
          yesAsk: pmQuote.askPrice,
          yesBidSize: pmQuote.bidSize,
          yesAskSize: pmQuote.askSize,
          asOf: pmQuote.asOf,
        },
      ),
    )

    const buildWithClip = (clipUsdPerLeg: number): MicroArbPlan | null =>
      planMicroArb(
        {
          kalshiTicker: w.entry.kalshiTicker ?? '',
          pmUsSlug: w.entry.polymarketUsSlug,
          kalshi: {
            yesBid: kalshiTop.yesBid,
            yesAsk: kalshiTop.yesAsk,
            yesBidSize: kalshiTop.yesBidSize,
            yesAskSize: kalshiTop.yesAskSize,
            asOf: w.kalshiAsOf,
          },
          polymarketUs: {
            yesBid: pmQuote.bidPrice,
            yesAsk: pmQuote.askPrice,
            yesBidSize: pmBidSize,
            yesAskSize: pmAskSize,
            asOf: pmQuote.asOf,
          },
        },
        {
          clipUsdPerLeg,
          priceProtectionCents: config.priceProtectionCents,
          pmUsFeeProfile: config.pmFeeProfile,
          polymarketUsShortCapacityUsd: pmShortCapacityUsd,
        },
      )
    let plan = buildWithClip(config.clipUsd)
    if (!plan) return

    /**
     * v1.00 size-to-depth: a depth-gate miss converts into a smaller ticket when the displayed
     * book covers something viable — floor(displayedDepth ÷ factor) contracts, rebuilt through
     * planMicroArb (edge percentages are size-invariant, so a rebuild at a smaller clip keeps the
     * same margins). Returns undefined (caller falls through to the normal reject) when there is
     * nothing worth trading: no actual shrink, sized notional under the dust floor, or the
     * rebuild didn't reproduce the target size. Every outcome receipts.
     */
    const resizeToDepth = (
      gate: 'pm_depth' | 'maker_depth',
      factor: number,
      displayedDepth: number,
      current: MicroArbPlan,
    ): MicroArbPlan | null => {
      const sizedContracts = Math.max(1, Math.floor(displayedDepth / factor))
      const kalshiPrice = current.kalshi.contractLimitPrice ?? 0
      const pmPrice = current.polymarketUs.contractLimitPrice ?? 0
      const perContractSpend = kalshiPrice + pmPrice
      const sizedNotional = Math.round(sizedContracts * perContractSpend * 10_000) / 10_000
      const minNotional = config.minTicketNotionalUsd ?? 2
      const fail = (reason: string): null => {
        deps.log({
          kind: `${gate}_sized_down`,
          eventKey: w.entry.eventKey,
          outcome: 'reject',
          reason,
          requestedContracts: current.contracts,
          sizedContracts,
          sizedNotional,
          displayedDepth,
          minNotional,
        })
        return null
      }
      if (sizedContracts >= current.contracts) return fail('no_shrink')
      if (sizedNotional < minNotional) return fail('below_floor')
      const rebuilt = buildWithClip(
        Math.round(sizedContracts * Math.max(kalshiPrice, pmPrice) * 10_000) / 10_000,
      )
      if (!rebuilt || rebuilt.contracts !== sizedContracts) return fail('rebuild_mismatch')
      deps.log({
        kind: `${gate}_sized_down`,
        eventKey: w.entry.eventKey,
        outcome: 'resized',
        requestedContracts: current.contracts,
        contracts: sizedContracts,
        sizedNotional,
        displayedDepth,
        factor,
        detectionNetEdgePct: rebuilt.detectionNetEdgePct,
      })
      if (gate === 'pm_depth') {
        pmDepthSizedDown += 1
        w.pmDepthSizedDown += 1
      } else {
        makerDepthSizedDown += 1
        w.makerDepthSizedDown += 1
      }
      return rebuilt
    }

    // Change 2 — PM US depth gate (profit-completion spec 2026-12-24): the displayed depth at
    // the quoted price, on the side this plan would hit, must cover pmDepthFactor × the clip.
    // BUY_LONG lifts the YES ask; BUY_SHORT (buy NO) executes against the YES bid. Mirage quotes
    // for 1–2 lots die here — logged and counted — before a ticket exists, let alone an order.
    // v1.00: with sizeToDepth armed, a short book first offers a downsized ticket.
    if (config.pmDepthFactor !== undefined && config.pmDepthFactor > 0) {
      const needed = Math.ceil(plan.contracts * config.pmDepthFactor)
      const depth = plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_LONG' ? pmQuote.askSize : pmQuote.bidSize
      if ((depth ?? 0) < needed) {
        const resized = config.sizeToDepth === true ? resizeToDepth('pm_depth', config.pmDepthFactor, depth ?? 0, plan) : undefined
        if (resized) {
          plan = resized
        } else {
          depthRejects += 1
          w.depthRejects += 1
          deps.log({
            kind: 'pm_depth_reject',
            eventKey: w.entry.eventKey,
            needed,
            displayedDepth: depth ?? 0,
            contracts: plan.contracts,
            intent: plan.polymarketUs.order.intent,
            detectionNetEdgePct: plan.detectionNetEdgePct,
          })
          return
        }
      }
    }

    // v0.93C — maker-side liquidity preflight: maker-completion plans rest a quote on PM US, and
    // a rest into an empty book is a Kalshi-leg trap (Dec 26: every rest expiry unwound at a
    // loss). The side the rest would quote must show ≥ factor × clip of displayed size.
    // v1.00: with sizeToDepth armed, a short book first offers a downsized rest.
    const makerEligible =
      config.makerCompletion !== undefined &&
      plan.detectionGrossEdgePct >= config.makerCompletion.minGrossEdgePct &&
      plan.worstCaseNetEdgePct >= config.makerCompletion.minWorstCaseNetEdgePct
    if (makerEligible && config.makerDepthFactor !== undefined && config.makerDepthFactor > 0) {
      const needed = Math.ceil(plan.contracts * config.makerDepthFactor)
      const restSideDepth =
        plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_LONG' ? pmQuote.bidSize : pmQuote.askSize
      if ((restSideDepth ?? 0) < needed) {
        const resized = config.sizeToDepth === true ? resizeToDepth('maker_depth', config.makerDepthFactor, restSideDepth ?? 0, plan) : undefined
        if (resized) {
          plan = resized
        } else {
          makerDepthRejects += 1
          w.makerDepthRejects += 1
          deps.log({
            kind: 'maker_depth_reject',
            eventKey: w.entry.eventKey,
            needed,
            displayedDepth: restSideDepth ?? 0,
            contracts: plan.contracts,
            intent: plan.polymarketUs.order.intent,
            detectionGrossEdgePct: plan.detectionGrossEdgePct,
          })
          return
        }
      }
    }

    // v0.96 — fast-tape gate (maker-completion plans only): the resting completion holds one
    // naked Kalshi leg for up to 2×TTL; the Dec 28 unwind anatomy shows the loss is the drift
    // over that window, and drift scales with tape velocity. Reject when EITHER the trailing
    // 10s or the trailing 30s (sustained) pace exceeds the threshold. The measurement rides
    // every ticketed maker plan's receipt so the threshold gets tuned against outcomes.
    let velocityField: { velocityCentsPer10s?: number; velocityCentsPer10s30s?: number; velocityProxy?: string } = {}
    if (makerEligible && config.maxVelocityCentsPer10s !== undefined && config.maxVelocityCentsPer10s > 0) {
      const vel = btcVelocity()
      if (vel) {
        lastVelocity = vel
        const over10 = vel.c10 > config.maxVelocityCentsPer10s
        const over30 = vel.c30 !== undefined && vel.c30 > config.maxVelocityCentsPer10s
        velocityField = {
          velocityCentsPer10s: round2(vel.c10),
          velocityCentsPer10s30s: round2(vel.c30 ?? vel.c10),
          velocityProxy: vel.eventKey,
        }
        if (over10 || over30) {
          velocityRejects += 1
          w.velocityRejects += 1
          deps.log({
            kind: 'velocity_reject',
            eventKey: w.entry.eventKey,
            velocityCentsPer10s: round2(vel.c10),
            velocityCentsPer10s30s: round2(vel.c30 ?? vel.c10),
            window: over10 ? '10s' : '30s',
            velocityProxy: vel.eventKey,
            maxCentsPer10s: config.maxVelocityCentsPer10s,
            contracts: plan.contracts,
            detectionGrossEdgePct: plan.detectionGrossEdgePct,
          })
          return
        }
      }
    }

    // v0.94 — balance-aware planner tilt (operator-approved spec 2026-12-27): beyond the
    // imbalance band, refuse plans whose expensive leg settles on the already-HEAVY venue
    // (those payouts refill the fat side — the Dec 26–27 drift); plans whose expensive leg
    // refills the light side stay takeable when they leave the venue a ≥1-clip reserve.
    // Statistical nudge only — absolute fundability stays with the shard preflight and the
    // PM short-capacity sizing, and a light venue that cannot fund a clip gets out of the
    // gate's way entirely (the session keeps evaluating; the fundability gates decide).
    if (config.tilt && config.tilt.imbalanceRatio > 0 && kalshiBalanceUsd > 0 && pmShortCapacityUsd > 0) {
      const lightUsd = Math.min(kalshiBalanceUsd, pmShortCapacityUsd)
      const heavyUsd = Math.max(kalshiBalanceUsd, pmShortCapacityUsd)
      if (lightUsd >= config.clipUsd) {
        const ratio = heavyUsd / lightUsd
        if (!tiltActive && ratio >= config.tilt.imbalanceRatio) tiltActive = true
        else if (tiltActive && ratio <= config.tilt.imbalanceRatio * (1.5 / 1.8)) tiltActive = false
        if (tiltActive) {
          const expensiveVenue: 'kalshi' | 'polymarket_us' | undefined =
            plan.kalshi.contractLimitPrice > 0.5
              ? 'kalshi'
              : plan.polymarketUs.contractLimitPrice > 0.5
                ? 'polymarket_us'
                : undefined
          if (expensiveVenue !== undefined) {
            const heavyVenue: 'kalshi' | 'polymarket_us' =
              kalshiBalanceUsd >= pmShortCapacityUsd ? 'kalshi' : 'polymarket_us'
            let skipReason: 'expensive_on_heavy' | 'light_reserve' | undefined
            if (expensiveVenue === heavyVenue) {
              skipReason = 'expensive_on_heavy'
            } else {
              const expensiveLeg = expensiveVenue === 'kalshi' ? plan.kalshi : plan.polymarketUs
              if (lightUsd - expensiveLeg.worstCaseSpendUsd < config.tilt.reserveMult * config.clipUsd) {
                skipReason = 'light_reserve'
              }
            }
            if (skipReason !== undefined) {
              balanceTiltSkips += 1
              w.balanceTiltSkips += 1
              deps.log({
                kind: 'balance_tilt_skip',
                eventKey: w.entry.eventKey,
                reason: skipReason,
                kalshiBalanceUsd,
                pmBuyingPowerUsd: pmShortCapacityUsd,
                ratio,
                heavyVenue,
                expensiveVenue,
                contracts: plan.contracts,
                detectionNetEdgePct: plan.detectionNetEdgePct,
              })
              return
            }
          }
        }
      }
    }

    const now = nowMs()
    // v0.91: per-ladder attempt budget — one hot ladder (e.g. an hourly in close gamma) may not
    // consume the whole session; the rejection is loud, counted, and writes nothing.
    const ladderKey = ladderKeyOf(w.entry.eventKey)
    if ((attemptsByLadder.get(ladderKey) ?? 0) >= perLadderCap) {
      ladderBudgetRejects += 1
      w.ladderBudgetRejects += 1
      deps.log({
        kind: 'ladder_budget_reject',
        eventKey: w.entry.eventKey,
        ladderKey,
        attemptsUsedOnLadder: attemptsByLadder.get(ladderKey) ?? 0,
        perLadderCap,
        detectionNetEdgePct: plan.detectionNetEdgePct,
      })
      return
    }
    // One ticket per pair per cooldown; previews and live attempts are each one at a time.
    if (now - w.lastTicketAt < config.cooldownMs || w.previewInFlight || liveInFlight || now < liveBackoffUntil) {
      return
    }
    w.lastTicketAt = now
    tickets += 1
    w.tickets += 1
    const ticket = tickets
    const eventKey = w.entry.eventKey

    if (config.live && liveState) {
      emit(
        `\n🎯 LIVE SIGNAL #${ticket} (${trigger}, kalshi age ${kalshiLagMs}ms) · ${eventKey}\n` +
          `${fmtPlan(plan, config.pmFeeProfile)}\n`,
      )
      deps.log({ kind: 'live_signal', eventKey, ticket, trigger, kalshiLagMs, plan, ...planTiltField(plan), ...velocityField })
      notifySafe({
        kind: 'attempt_start',
        eventKey,
        ticket,
        detectionNetEdgePct: plan.detectionNetEdgePct,
        worstCaseNetEdgePct: plan.worstCaseNetEdgePct,
        contracts: plan.contracts,
        clipUsdPerLeg: config.clipUsd,
      })
      runLiveAttempt(w, ticket, plan)
      return
    }

    emit(
      `\n🎯 SHADOW ARB #${ticket} (${trigger}, kalshi age ${kalshiLagMs}ms) · ${eventKey}\n` +
        `${fmtPlan(plan, config.pmFeeProfile)}\n`,
    )
    deps.log({ kind: 'shadow_ticket', eventKey, ticket, trigger, kalshiLagMs, plan, ...planTiltField(plan), ...velocityField })
    if (deps.previewOrder && !w.previewInFlight) runShadowPreview(w, ticket, plan)
  }

  return {
    onKalshiBook(update) {
      const w = byTicker.get(update.ticker)
      if (!w) return
      w.kalshiTop = update.top
      w.kalshiAsOf = update.recvTs
      // v0.96: feed the BTC-velocity proxy ring buffer (~60s of mids).
      if (update.top.yesBid > 0 && update.top.yesAsk > update.top.yesBid) {
        w.mids.push({ ts: nowMs(), mid: (update.top.yesBid + update.top.yesAsk) / 2 })
        const cutoff = nowMs() - 60_000
        while (w.mids.length > 0 && w.mids[0].ts < cutoff) w.mids.shift()
      }
      evaluate(w, 'kalshi_ws', update.recvTs)
    },
    onPmUsMessage(raw, recvTs) {
      const book = (raw as PmUsWsEnvelope).marketData
      if (!book || !isActiveBookState(book.state)) return
      const w = bySlug.get(book.marketSlug)
      if (!w) return
      w.pmQuote = pmUsBookToQuote(book, {
        eventKey: w.entry.eventKey,
        market: { slug: w.entry.polymarketUsSlug, question: w.entry.resolutionSource, description: w.entry.resolutionSource },
        resolutionSource: w.entry.resolutionSource,
        asOf: recvTs,
      })
      evaluate(w, 'pm_us_ws', recvTs)
    },
    setPmShortCapacityUsd(usd) {
      pmShortCapacityUsd = usd
    },
    setKalshiBalanceUsd(usd) {
      kalshiBalanceUsd = usd
    },
    clearKalshiBooks() {
      for (const w of watches) {
        w.kalshiTop = undefined
        w.kalshiAsOf = ''
      }
    },
    clearPmUsQuotes() {
      for (const w of watches) w.pmQuote = undefined
    },
    stats: () => ({
      updates,
      tickets,
      previews,
      bestEdgeSeen: watches.reduce((best, w) => Math.max(best, w.bestEdgeSeen), 0),
      pmShortCapacityUsd,
      depthRejects,
      ladderBudgetRejects,
      makerDepthRejects,
      balanceTiltSkips,
      velocityRejects,
      expiryRejects,
      pmDepthSizedDown,
      makerDepthSizedDown,
      velocity: lastVelocity,
      kalshiBalanceUsd,
      liveState,
      pairs: watches.map((w) => ({
        eventKey: w.entry.eventKey,
        updates: w.updates,
        tickets: w.tickets,
        previews: w.previews,
        bestEdgeSeen: w.bestEdgeSeen,
        depthRejects: w.depthRejects,
        ladderBudgetRejects: w.ladderBudgetRejects,
        makerDepthRejects: w.makerDepthRejects,
        balanceTiltSkips: w.balanceTiltSkips,
        velocityRejects: w.velocityRejects,
        expiryRejects: w.expiryRejects,
        pmDepthSizedDown: w.pmDepthSizedDown,
        makerDepthSizedDown: w.makerDepthSizedDown,
      })),
    }),
    isLiveInFlight: () => liveInFlight,
    isStopRequested: () => stopRequested,
    lastOpenPairClosesAtMs() {
      const now = nowMs()
      let last = 0
      for (const w of watches) {
        const closesAt = Date.parse(microArbPairClosesAt(w.entry))
        if (closesAt > now && closesAt > last) last = closesAt
      }
      return last
    },
    stop() {
      stopped = true
    },
  }
}
