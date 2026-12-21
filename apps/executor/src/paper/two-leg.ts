import { mkdir, appendFile, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  assertArbitrable,
  defaultFeeModels,
  detectArb,
  feeForOrder,
  PolymarketUsFeeModel,
  type ArbDirection,
  type FeeModel,
  type MatchedPair,
  type NormalizedQuote,
  type OutcomeSide,
  type PolymarketUsFeeProfile,
  type Venue,
} from '@spreadradar/domain'
import type { TickLeg, UsTickRecord } from '@spreadradar/storage'

/**
 * Two-legged cross-venue paper simulator (spec §5.6, extended with execution
 * latency and leg risk). Detection-only in production — this module NEVER
 * touches a real order endpoint; it replays UsTickRecords through a
 * deterministic simultaneous-IOC execution model.
 *
 * Honesty rules (conservative by construction):
 * - Both legs are sent as IOC limit orders at detection ask + `priceProtectionCents`,
 *   clamped so even a worst-case fill on both legs clears `minWorstCaseNetEdgePct`.
 * - Fills execute at min(limit, confirmation ask) — never better than the limit price.
 * - Confirmation uses the first observed tick at or after `detectedAt + latencyMs`.
 *   A leg whose ask moved above our limit by confirmation filled ZERO (the
 *   quote was pulled or sniped ahead of us); a leg still marketable fills up
 *   to min(target, detection depth, confirmation depth).
 * - Matched pairs (min of the two fills) lock a $1.00 payout at settlement.
 * - Any unmatched residual on one leg is unwound IMMEDIATELY at the
 *   confirmation tick's exit bid, paying taker fees a second time.
 * - If no tick arrives within `maxConfirmGapMs`, the attempt is recorded as
 *   `unverified_gap` (excluded from wins; disclosed in the scorecard).
 */

export type TwoLegOutcome =
  | 'both_filled'
  | 'leg_risk_unwound'
  | 'both_missed'
  | 'aborted_first_missed'
  | 'unverified_gap'

export type TwoLegExecutionMode = 'simultaneous' | 'sequential'
export type TwoLegFirstLeg = 'polymarket_us' | 'cheap' | 'expensive'

export interface TwoLegAttemptEvent {
  type: 'two_leg_attempt'
  ts: string
  attemptId: string
  signalId: string
  eventKey: string
  direction: ArbDirection
  targetPairs: number
  cheapFill: number
  expensiveFill: number
  pairedContracts: number
  residualVenue?: Venue
  residualSide?: OutcomeSide
  residualContracts: number
  /** All-in entry cost + entry fees for every contract filled (paired + residual). */
  entryDebitDollars: number
  /** Self-contained exact cost + per-order entry fees of the matched subset. */
  pairedCostWithFeesDollars: number
  /** Immediate exit proceeds (net of exit taker fees) from unwinding the residual leg. */
  residualExitCreditDollars: number
  /** Realized P&L from the residual unwind alone (negative = slippage + double fees). */
  residualRealizedPnlDollars: number
  /** Quoted net edge per pair at detection (before per-order cent round-up). */
  quotedNetEdgePct: number
  /** Walk-away IOC limit prices (detection ask + price protection, capped so worst-case fill stays net-positive). */
  cheapLimitPrice?: number
  expensiveLimitPrice?: number
  /** Actual simulated fill prices (min(limit, confirmation ask)); absent when that leg filled 0. */
  cheapFillPrice?: number
  expensiveFillPrice?: number
  /** Hypothetical P&L if both legs had filled targetPairs with zero latency (clipped to depth). */
  perfectCapturePnlDollars: number
  /** Standard-rate PM US P&L for targetPairs (apples-to-apples post-promo fee sensitivity). */
  pairedPnlAtStandardFeeDollars: number
  confirmTs?: string
  confirmLagMs?: number
  outcome: TwoLegOutcome
  executionMode?: TwoLegExecutionMode
  firstLegVenue?: Venue
}

export interface TwoLegSettlementEvent {
  type: 'two_leg_settlement'
  ts: string
  attemptId: string
  eventKey: string
  result: 'yes' | 'no'
  pairedContracts: number
  payoutDollars: number
  /** Package-only P&L (payout − paired cost − paired entry fees). Residual unwind P&L is realized at attempt time. */
  pnlDollars: number
  settledTime: string
}

export type TwoLegEvent = TwoLegAttemptEvent | TwoLegSettlementEvent

export interface TwoLegLedgerStore {
  append(event: TwoLegEvent): Promise<void>
}

export class LocalJsonlTwoLegLedgerStore implements TwoLegLedgerStore {
  constructor(private readonly rootDir: string) {}

  async append(event: TwoLegEvent): Promise<void> {
    const dir = path.join(this.rootDir, 'two-leg-ledger', `date=${event.ts.slice(0, 10)}`)
    await mkdir(dir, { recursive: true })
    await appendFile(path.join(dir, 'part.jsonl'), `${JSON.stringify(event)}\n`, 'utf8')
  }

  async readEvents(): Promise<TwoLegEvent[]> {
    return readTwoLegLedgerEvents(this.rootDir)
  }
}

export class MemoryTwoLegLedgerStore implements TwoLegLedgerStore {
  readonly events: TwoLegEvent[] = []
  async append(event: TwoLegEvent): Promise<void> {
    this.events.push(event)
  }
}

export async function readTwoLegLedgerEvents(rootDir: string): Promise<TwoLegEvent[]> {
  const dir = path.join(rootDir, 'two-leg-ledger')
  let dateDirs: string[]
  try {
    dateDirs = (await readdir(dir)).sort()
  } catch {
    return []
  }
  const events: TwoLegEvent[] = []
  for (const dateDir of dateDirs) {
    let text: string
    try {
      text = await readFile(path.join(dir, dateDir, 'part.jsonl'), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        events.push(JSON.parse(line) as TwoLegEvent)
      } catch {
        continue
      }
    }
  }
  return events
}

export interface TwoLegSimConfig {
  startingBalanceDollars: number
  clipUsdPerLeg: number
  minNetEdgePct: number
  latencyMs: number
  maxConfirmGapMs: number
  cooldownMs: number
  pmUsFeeProfile: PolymarketUsFeeProfile
  /**
   * Max cents each IOC limit may walk above the detection ask to absorb 1-tick
   * quote movement during the round-trip. Clamped per attempt so even a
   * worst-case fill on both legs clears `minWorstCaseNetEdgePct`.
   */
  priceProtectionCents: number
  /** Minimum net edge (after fees) required at the walk-away limit prices. */
  minWorstCaseNetEdgePct: number
  /**
   * 'simultaneous': fire both IOCs at detection.
   * 'sequential': fire only at `firstLeg` (default the lagging PM US quote);
   * send the hedge IOC only after the first leg confirms a fill, sized to that fill.
   */
  executionMode: TwoLegExecutionMode
  firstLeg: TwoLegFirstLeg
}

export const DEFAULT_TWO_LEG_CONFIG: TwoLegSimConfig = {
  startingBalanceDollars: 1000,
  clipUsdPerLeg: 100,
  minNetEdgePct: 0.025,
  latencyMs: 500,
  maxConfirmGapMs: 30_000,
  cooldownMs: 60_000,
  pmUsFeeProfile: 'api_standard',
  priceProtectionCents: 1,
  minWorstCaseNetEdgePct: 0.005,
  executionMode: 'simultaneous',
  firstLeg: 'polymarket_us',
}

export function buildTwoLegFeeModels(profile: PolymarketUsFeeProfile): Record<Venue, FeeModel> {
  return {
    kalshi: defaultFeeModels().kalshi,
    polymarket: defaultFeeModels().polymarket,
    polymarket_us: new PolymarketUsFeeModel(profile),
  }
}

interface PendingAttempt {
  attemptId: string
  signalId: string
  eventKey: string
  detectedMs: number
  direction: ArbDirection
  targetPairs: number
  quotedNetEdgePct: number
  cheapLimitPrice: number
  expensiveLimitPrice: number
  perfectCapturePnlDollars: number
  pairedPnlAtStandardFeeDollars: number
  stage: 'confirm_both' | 'confirm_first' | 'confirm_hedge'
  hedgeStartMs?: number
  firstFill?: number
  firstFillPrice?: number
  firstQuoteAtFill?: NormalizedQuote
}

export interface OpenTwoLegPackage {
  attemptId: string
  eventKey: string
  pairedContracts: number
  /** Cost + entry fees attributable to the paired contracts. */
  pairedCostWithFeesDollars: number
  residualRealizedPnlDollars: number
}

export interface TwoLegSimState {
  cashDollars: number
  pending: PendingAttempt[]
  openPackages: Map<string, OpenTwoLegPackage>
  settledAttemptIds: Set<string>
  lastAttemptByEvent: Map<string, number>
  attempts: TwoLegAttemptEvent[]
  settlements: TwoLegSettlementEvent[]
}

export function emptyTwoLegState(startingBalanceDollars: number): TwoLegSimState {
  return {
    cashDollars: startingBalanceDollars,
    pending: [],
    openPackages: new Map(),
    settledAttemptIds: new Set(),
    lastAttemptByEvent: new Map(),
    attempts: [],
    settlements: [],
  }
}

/** Pure fold of one ledger event into two-leg state (no IO, no clock, no fee recomputation). */
export function applyTwoLegEvent(state: TwoLegSimState, event: TwoLegEvent): void {
  if (event.type === 'two_leg_attempt') {
    state.attempts.push(event)
    state.cashDollars = round4(state.cashDollars + event.residualExitCreditDollars - event.entryDebitDollars)
    if (event.pairedContracts > 0) {
      state.openPackages.set(event.attemptId, {
        attemptId: event.attemptId,
        eventKey: event.eventKey,
        pairedContracts: event.pairedContracts,
        pairedCostWithFeesDollars: event.pairedCostWithFeesDollars,
        residualRealizedPnlDollars: event.residualRealizedPnlDollars,
      })
    }
    return
  }

  if (state.settledAttemptIds.has(event.attemptId)) return
  state.settledAttemptIds.add(event.attemptId)
  state.settlements.push(event)
  state.cashDollars = round4(state.cashDollars + event.payoutDollars)
  state.openPackages.delete(event.attemptId)
}

/** Pure replay fold — restores cash, open packages, and settlement dedupe from ledger events alone. */
export function foldTwoLegEvents(events: Iterable<TwoLegEvent>, startingBalanceDollars: number): TwoLegSimState {
  const state = emptyTwoLegState(startingBalanceDollars)
  for (const event of events) applyTwoLegEvent(state, event)
  return state
}

export class TwoLegPaperSimulator {
  readonly config: TwoLegSimConfig
  private readonly ledger: TwoLegLedgerStore
  private readonly feeModels: Record<Venue, FeeModel>
  private readonly standardFeeModels: Record<Venue, FeeModel>
  private state: TwoLegSimState
  private seq = 0

  constructor(deps: { ledger: TwoLegLedgerStore; config?: Partial<TwoLegSimConfig>; priorEvents?: Iterable<TwoLegEvent> }) {
    this.ledger = deps.ledger
    this.config = { ...DEFAULT_TWO_LEG_CONFIG, ...deps.config }
    if (!(this.config.latencyMs >= 0) || !(this.config.maxConfirmGapMs > this.config.latencyMs)) {
      throw new Error('maxConfirmGapMs must be greater than latencyMs >= 0')
    }
    if (!(this.config.clipUsdPerLeg > 0) || !(this.config.startingBalanceDollars > 0)) {
      throw new Error('clipUsdPerLeg and startingBalanceDollars must be positive')
    }
    if (!(this.config.priceProtectionCents >= 0) || !Number.isFinite(this.config.priceProtectionCents)) {
      throw new Error('priceProtectionCents must be finite and >= 0')
    }
    if (!(this.config.minWorstCaseNetEdgePct >= 0 && this.config.minWorstCaseNetEdgePct < 1)) {
      throw new Error('minWorstCaseNetEdgePct must be in [0, 1)')
    }
    this.feeModels = buildTwoLegFeeModels(this.config.pmUsFeeProfile)
    this.standardFeeModels = buildTwoLegFeeModels('api_standard')
    this.state = foldTwoLegEvents(deps.priorEvents ?? [], this.config.startingBalanceDollars)
    this.seq = this.state.attempts.length
  }

  getState(): TwoLegSimState {
    return this.state
  }

  /** Feed one chronological UsTickRecord; emits attempt events as confirmations arrive. */
  async onTick(tick: UsTickRecord): Promise<TwoLegAttemptEvent[]> {
    const state = this.state
    const tickMs = Date.parse(tick.ts)
    if (!Number.isFinite(tickMs)) return []

    const emitted: TwoLegAttemptEvent[] = []
    const stillPending: PendingAttempt[] = []
    for (const attempt of state.pending) {
      if (attempt.eventKey !== tick.eventKey) {
        stillPending.push(attempt)
        continue
      }

      if (attempt.stage === 'confirm_first') {
        const lagMs = tickMs - attempt.detectedMs
        if (lagMs < this.config.latencyMs) {
          stillPending.push(attempt)
          continue
        }
        if (lagMs > this.config.maxConfirmGapMs) {
          const event = this.buildGapAttempt(attempt, tick)
          await this.recordAttempt(event)
          emitted.push(event)
          continue
        }
        const firstIsCheap = this.firstLegIsCheap(attempt.direction)
        const [qCheap, qExp] = quotesForDirectionFromLegs(tick, attempt.direction)
        const firstQuote = firstIsCheap ? qCheap : qExp
        const firstLimit = firstIsCheap ? attempt.cheapLimitPrice : attempt.expensiveLimitPrice
        const firstAsk = firstIsCheap ? firstQuote.askPrice : round4(1 - firstQuote.bidPrice)
        const firstDepth = firstQuoteAskDepth(firstQuote, firstIsCheap, attempt.targetPairs)
        if (firstAsk > firstLimit || firstDepth < 1) {
          const event = this.buildAbortedFirstAttempt(attempt, tick)
          await this.recordAttempt(event)
          emitted.push(event)
          continue
        }
        attempt.stage = 'confirm_hedge'
        attempt.firstFill = firstDepth
        attempt.firstFillPrice = firstAsk
        attempt.firstQuoteAtFill = firstQuote
        attempt.hedgeStartMs = tickMs
        stillPending.push(attempt)
        continue
      }

      if (attempt.stage === 'confirm_hedge') {
        const hedgeLagMs = tickMs - (attempt.hedgeStartMs ?? attempt.detectedMs)
        if (hedgeLagMs < this.config.latencyMs) {
          stillPending.push(attempt)
          continue
        }
        const event = this.buildSequentialHedgeAttempt(attempt, tick, hedgeLagMs > this.config.maxConfirmGapMs)
        await this.recordAttempt(event)
        emitted.push(event)
        continue
      }

      const lagMs = tickMs - attempt.detectedMs
      if (lagMs < this.config.latencyMs) {
        stillPending.push(attempt)
        continue
      }
      if (lagMs > this.config.maxConfirmGapMs) {
        const event = this.buildGapAttempt(attempt, tick)
        await this.recordAttempt(event)
        emitted.push(event)
        continue
      }
      const event = this.buildConfirmedAttempt(attempt, tick)
      await this.recordAttempt(event)
      emitted.push(event)
    }
    state.pending = stillPending

    if (!tick.signal || tick.signal.netEdgePct < this.config.minNetEdgePct) return emitted
    const lastMs = state.lastAttemptByEvent.get(tick.eventKey)
    if (lastMs !== undefined && tickMs - lastMs < this.config.cooldownMs) return emitted
    if (state.pending.some((p) => p.eventKey === tick.eventKey)) return emitted

    const pair = tick.signal.pair
    try {
      assertArbitrable(pair)
    } catch {
      return emitted
    }
    const signal = detectArb(pair, { feeModels: this.feeModels, minNetEdgePct: this.config.minNetEdgePct })
    if (!signal) return emitted

    const limits = this.computeLimits(signal.direction)
    const sized = this.sizeAttempt(signal.pair, signal.direction, limits, state.cashDollars)
    if (!sized) return emitted

    const attemptId = `twoleg-${++this.seq}-${signal.signalId.slice(4, 12)}`
    state.lastAttemptByEvent.set(tick.eventKey, tickMs)
    state.pending.push({
      attemptId,
      signalId: signal.signalId,
      eventKey: tick.eventKey,
      detectedMs: tickMs,
      direction: signal.direction,
      targetPairs: sized.targetPairs,
      quotedNetEdgePct: signal.netEdgePct,
      cheapLimitPrice: limits.cheapLimit,
      expensiveLimitPrice: limits.expLimit,
      perfectCapturePnlDollars: sized.perfectCapturePnlDollars,
      pairedPnlAtStandardFeeDollars: sized.pairedPnlAtStandardFeeDollars,
      stage: this.config.executionMode === 'sequential' ? 'confirm_first' : 'confirm_both',
    })
    return emitted
  }

  private firstLegIsCheap(direction: ArbDirection): boolean {
    if (this.config.firstLeg === 'cheap') return true
    if (this.config.firstLeg === 'expensive') return false
    return direction.cheapVenue === 'polymarket_us'
  }

  /** Settle all open paired packages for an event once the primary venue reports a result. */
  async settle(eventKey: string, result: 'yes' | 'no', settledTime: string): Promise<number> {
    const state = this.state
    let totalPnl = 0
    for (const [attemptId, pkg] of [...state.openPackages.entries()]) {
      if (pkg.eventKey !== eventKey) continue
      const payout = pkg.pairedContracts * 1
      const pnl = round4(payout - pkg.pairedCostWithFeesDollars)
      const event: TwoLegSettlementEvent = {
        type: 'two_leg_settlement',
        ts: new Date().toISOString(),
        attemptId,
        eventKey,
        result,
        pairedContracts: pkg.pairedContracts,
        payoutDollars: payout,
        pnlDollars: pnl,
        settledTime,
      }
      await this.ledger.append(event)
      applyTwoLegEvent(state, event)
      totalPnl += pnl
    }
    return round4(totalPnl)
  }

  /** Flush any attempts still waiting for confirmation at end-of-replay as unverified gaps. */
  async flushEndOfData(ts: string): Promise<TwoLegAttemptEvent[]> {
    const state = this.state
    const emitted: TwoLegAttemptEvent[] = []
    for (const attempt of state.pending) {
      const event = this.buildGapAttempt(attempt, undefined, ts)
      await this.recordAttempt(event)
      emitted.push(event)
    }
    state.pending = []
    return emitted
  }

  /**
   * Walk-away IOC limits: detection ask + up to `priceProtectionCents` on each
   * leg, reduced until even a worst-case fill on both legs clears
   * `minWorstCaseNetEdgePct` after per-contract fees. Never emits two limits
   * whose sum could lock in a loss.
   */
  private computeLimits(direction: ArbDirection): { cheapLimit: number; expLimit: number } {
    const maxSlip = Math.floor(this.config.priceProtectionCents)
    for (let slip = maxSlip; slip >= 0; slip--) {
      const cheapLimit = round2(Math.min(0.99, direction.cheapYesAsk + slip / 100))
      const expLimit = round2(Math.min(0.99, direction.expensiveNoAsk + slip / 100))
      const worstCost =
        cheapLimit +
        expLimit +
        feeForOrder(this.feeModels[direction.cheapVenue], 'YES', cheapLimit, 100) / 100 +
        feeForOrder(this.feeModels[direction.expensiveVenue], 'NO', expLimit, 100) / 100
      if (1 - worstCost >= this.config.minWorstCaseNetEdgePct - 1e-9) {
        return { cheapLimit, expLimit }
      }
    }
    return { cheapLimit: direction.cheapYesAsk, expLimit: direction.expensiveNoAsk }
  }

  private sizeAttempt(
    pair: MatchedPair,
    direction: ArbDirection,
    limits: { cheapLimit: number; expLimit: number },
    cashDollars: number,
  ): { targetPairs: number; perfectCapturePnlDollars: number; pairedPnlAtStandardFeeDollars: number } | null {
    const [qCheap, qExp] = quotesForDirection(pair, direction)
    let target = Math.min(
      Math.floor(this.config.clipUsdPerLeg / limits.cheapLimit),
      Math.floor(this.config.clipUsdPerLeg / limits.expLimit),
    )
    if (qCheap.askSize !== undefined) target = Math.min(target, Math.max(0, Math.floor(qCheap.askSize)))
    if (qExp.bidSize !== undefined) target = Math.min(target, Math.max(0, Math.floor(qExp.bidSize)))
    const worstPairCost =
      limits.cheapLimit +
      limits.expLimit +
      feeForOrder(this.feeModels[direction.cheapVenue], 'YES', limits.cheapLimit, 100) / 100 +
      feeForOrder(this.feeModels[direction.expensiveVenue], 'NO', limits.expLimit, 100) / 100
    target = Math.min(target, Math.floor(cashDollars / worstPairCost))
    if (target < 1) return null

    const detectCost = target * (direction.cheapYesAsk + direction.expensiveNoAsk)
    const fees =
      feeForOrder(this.feeModels[direction.cheapVenue], 'YES', direction.cheapYesAsk, target) +
      feeForOrder(this.feeModels[direction.expensiveVenue], 'NO', direction.expensiveNoAsk, target)
    const stdFees =
      feeForOrder(this.standardFeeModels[direction.cheapVenue], 'YES', direction.cheapYesAsk, target) +
      feeForOrder(this.standardFeeModels[direction.expensiveVenue], 'NO', direction.expensiveNoAsk, target)

    return {
      targetPairs: target,
      perfectCapturePnlDollars: round4(target - detectCost - fees),
      pairedPnlAtStandardFeeDollars: round4(target - detectCost - stdFees),
    }
  }

  private buildConfirmedAttempt(attempt: PendingAttempt, confirmTick: UsTickRecord): TwoLegAttemptEvent {
    const { targetPairs } = attempt
    const [qCheap, qExp] = quotesForDirectionFromLegs(confirmTick, attempt.direction)
    const cheapDepth = firstQuoteAskDepth(qCheap, true, targetPairs)
    const expDepth = firstQuoteAskDepth(qExp, false, targetPairs)

    const cheapAsk = qCheap.askPrice
    const expAsk = round4(1 - qExp.bidPrice)
    const cheapOk = cheapAsk <= attempt.cheapLimitPrice
    const expOk = expAsk <= attempt.expensiveLimitPrice
    return this.buildAttemptFromFills(
      attempt,
      confirmTick,
      cheapOk ? cheapDepth : 0,
      expOk ? expDepth : 0,
      qCheap,
      qExp,
      cheapOk ? cheapAsk : undefined,
      expOk ? expAsk : undefined,
    )
  }

  private buildSequentialHedgeAttempt(
    attempt: PendingAttempt,
    confirmTick: UsTickRecord,
    hedgeGapExceeded: boolean,
  ): TwoLegAttemptEvent {
    const firstFill = attempt.firstFill ?? 0
    const firstIsCheap = this.firstLegIsCheap(attempt.direction)
    const [qCheap, qExp] = quotesForDirectionFromLegs(confirmTick, attempt.direction)

    if (hedgeGapExceeded) {
      // Hedge could not be verified inside the gap window: conservatively market-out of leg 1 at its last seen bid.
      return this.buildAttemptFromFills(
        attempt,
        confirmTick,
        firstIsCheap ? firstFill : 0,
        firstIsCheap ? 0 : firstFill,
        firstIsCheap && attempt.firstQuoteAtFill ? attempt.firstQuoteAtFill : qCheap,
        !firstIsCheap && attempt.firstQuoteAtFill ? attempt.firstQuoteAtFill : qExp,
        firstIsCheap ? attempt.firstFillPrice : undefined,
        firstIsCheap ? undefined : attempt.firstFillPrice,
      )
    }

    const hedgeIsCheap = !firstIsCheap
    const hedgeQuote = hedgeIsCheap ? qCheap : qExp
    const hedgeWalkLimit = hedgeIsCheap ? attempt.cheapLimitPrice : attempt.expensiveLimitPrice
    const firstFillPrice = attempt.firstFillPrice ?? (firstIsCheap ? attempt.cheapLimitPrice : attempt.expensiveLimitPrice)
    // Cap the hedge limit so the ACTUAL first-leg fill + hedge fill still clear minWorstCaseNetEdgePct.
    const firstVenue = firstIsCheap ? attempt.direction.cheapVenue : attempt.direction.expensiveVenue
    const hedgeVenue = hedgeIsCheap ? attempt.direction.cheapVenue : attempt.direction.expensiveVenue
    const estFees =
      feeForOrder(this.feeModels[firstVenue], firstIsCheap ? 'YES' : 'NO', firstFillPrice, 100) / 100 +
      feeForOrder(this.feeModels[hedgeVenue], hedgeIsCheap ? 'YES' : 'NO', hedgeWalkLimit, 100) / 100
    const maxAffordable = Math.floor((1 - firstFillPrice - this.config.minWorstCaseNetEdgePct - estFees) * 100 + 1e-9) / 100
    const hedgeLimit = Math.min(hedgeWalkLimit, Math.max(0.01, round2(maxAffordable)))

    const hedgeAsk = hedgeIsCheap ? hedgeQuote.askPrice : round4(1 - hedgeQuote.bidPrice)
    const hedgeDepth = Math.min(firstFill, firstQuoteAskDepth(hedgeQuote, hedgeIsCheap, firstFill))
    const hedgeOk = hedgeAsk <= hedgeLimit
    const hedgeFill = hedgeOk ? hedgeDepth : 0
    const hedgeFillPrice = hedgeOk ? hedgeAsk : undefined

    return this.buildAttemptFromFills(
      attempt,
      confirmTick,
      firstIsCheap ? firstFill : hedgeFill,
      firstIsCheap ? hedgeFill : firstFill,
      qCheap,
      qExp,
      firstIsCheap ? firstFillPrice : hedgeFillPrice,
      firstIsCheap ? hedgeFillPrice : firstFillPrice,
    )
  }

  private buildAbortedFirstAttempt(attempt: PendingAttempt, tick: UsTickRecord): TwoLegAttemptEvent {
    return {
      ...this.buildAttemptFromFills(attempt, tick, 0, 0, ...quotesForDirectionFromLegs(tick, attempt.direction)),
      outcome: 'aborted_first_missed',
    }
  }

  private buildAttemptFromFills(
    attempt: PendingAttempt,
    confirmTick: UsTickRecord,
    cheapFill: number,
    expensiveFill: number,
    qCheap: NormalizedQuote,
    qExp: NormalizedQuote,
    cheapFillPrice?: number,
    expensiveFillPrice?: number,
  ): TwoLegAttemptEvent {
    const { direction, targetPairs } = attempt
    const cPx = cheapFill > 0 ? (cheapFillPrice ?? direction.cheapYesAsk) : undefined
    const ePx = expensiveFill > 0 ? (expensiveFillPrice ?? direction.expensiveNoAsk) : undefined
    const paired = Math.min(cheapFill, expensiveFill)
    const residual = Math.abs(cheapFill - expensiveFill)
    const residualIsCheap = cheapFill > expensiveFill
    const residualVenue = residual > 0 ? (residualIsCheap ? direction.cheapVenue : direction.expensiveVenue) : undefined
    const residualSide: OutcomeSide | undefined = residual > 0 ? (residualIsCheap ? 'YES' : 'NO') : undefined

    const entryDebit =
      (cPx !== undefined ? cheapFill * cPx : 0) +
      (ePx !== undefined ? expensiveFill * ePx : 0) +
      (cPx !== undefined ? feeForOrder(this.feeModels[direction.cheapVenue], 'YES', cPx, cheapFill) : 0) +
      (ePx !== undefined ? feeForOrder(this.feeModels[direction.expensiveVenue], 'NO', ePx, expensiveFill) : 0)

    // Unwind any unmatched residual immediately at the confirmation tick's exit bid.
    let residualExitCredit = 0
    if (residual > 0 && residualVenue && residualSide) {
      const rq = residualIsCheap ? qCheap : qExp
      const exitPrice = residualSide === 'YES' ? rq.bidPrice : round4(1 - rq.askPrice)
      const safeExit = Number.isFinite(exitPrice) && exitPrice > 0 && exitPrice < 1 ? exitPrice : 0
      residualExitCredit = residual * safeExit - feeForOrder(this.feeModels[residualVenue], residualSide, safeExit, residual)
    }

    const pairedEntryCost =
      cPx !== undefined && ePx !== undefined
        ? paired * (cPx + ePx) +
          (paired > 0 ? feeForOrder(this.feeModels[direction.cheapVenue], 'YES', cPx, paired) : 0) +
          (paired > 0 ? feeForOrder(this.feeModels[direction.expensiveVenue], 'NO', ePx, paired) : 0)
        : 0
    const residualRealized = round4(residualExitCredit - (entryDebit - pairedEntryCost))

    const outcome: TwoLegOutcome =
      paired > 0 && residual === 0 ? 'both_filled' : paired === 0 && residual === 0 ? 'both_missed' : 'leg_risk_unwound'

    return {
      type: 'two_leg_attempt',
      ts: confirmTick.ts,
      attemptId: attempt.attemptId,
      signalId: attempt.signalId,
      eventKey: attempt.eventKey,
      direction,
      targetPairs,
      cheapFill,
      expensiveFill,
      pairedContracts: paired,
      residualVenue,
      residualSide,
      residualContracts: residual,
      entryDebitDollars: round4(entryDebit),
      pairedCostWithFeesDollars: round4(pairedEntryCost),
      residualExitCreditDollars: round4(residualExitCredit),
      residualRealizedPnlDollars: residualRealized,
      quotedNetEdgePct: attempt.quotedNetEdgePct,
      cheapLimitPrice: attempt.cheapLimitPrice,
      expensiveLimitPrice: attempt.expensiveLimitPrice,
      cheapFillPrice: cPx,
      expensiveFillPrice: ePx,
      perfectCapturePnlDollars: attempt.perfectCapturePnlDollars,
      pairedPnlAtStandardFeeDollars: attempt.pairedPnlAtStandardFeeDollars,
      confirmTs: confirmTick.ts,
      confirmLagMs: Date.parse(confirmTick.ts) - attempt.detectedMs,
      outcome,
      executionMode: this.config.executionMode,
      firstLegVenue: this.config.executionMode === 'sequential' ? (this.firstLegIsCheap(direction) ? direction.cheapVenue : direction.expensiveVenue) : undefined,
    }
  }

  private buildGapAttempt(attempt: PendingAttempt, confirmTick?: UsTickRecord, endTs?: string): TwoLegAttemptEvent {
    return {
      type: 'two_leg_attempt',
      ts: confirmTick?.ts ?? endTs ?? new Date(attempt.detectedMs).toISOString(),
      attemptId: attempt.attemptId,
      signalId: attempt.signalId,
      eventKey: attempt.eventKey,
      direction: attempt.direction,
      targetPairs: attempt.targetPairs,
      cheapFill: 0,
      expensiveFill: 0,
      pairedContracts: 0,
      residualContracts: 0,
      entryDebitDollars: 0,
      pairedCostWithFeesDollars: 0,
      residualExitCreditDollars: 0,
      residualRealizedPnlDollars: 0,
      quotedNetEdgePct: attempt.quotedNetEdgePct,
      perfectCapturePnlDollars: attempt.perfectCapturePnlDollars,
      pairedPnlAtStandardFeeDollars: attempt.pairedPnlAtStandardFeeDollars,
      confirmTs: confirmTick?.ts,
      confirmLagMs: confirmTick ? Date.parse(confirmTick.ts) - attempt.detectedMs : undefined,
      outcome: 'unverified_gap',
      executionMode: this.config.executionMode,
      firstLegVenue: this.config.executionMode === 'sequential' ? (this.firstLegIsCheap(attempt.direction) ? attempt.direction.cheapVenue : attempt.direction.expensiveVenue) : undefined,
    }
  }

  private async recordAttempt(event: TwoLegAttemptEvent): Promise<void> {
    await this.ledger.append(event)
    applyTwoLegEvent(this.state, event)
  }
}

function legToQuote(leg: TickLeg, venue: Venue): NormalizedQuote {
  return {
    venue,
    eventKey: '',
    marketId: leg.marketId,
    marketQuestion: '',
    outcome: 'YES',
    bidPrice: leg.bid,
    askPrice: leg.ask,
    bidSize: leg.bidSize,
    askSize: leg.askSize,
    closeTime: '',
    resolutionSource: '',
    asOf: '',
  }
}

function quotesForDirection(pair: MatchedPair, direction: ArbDirection): [NormalizedQuote, NormalizedQuote] {
  const cheap = pair.quotes.find((q) => q.venue === direction.cheapVenue)
  const expensive = pair.quotes.find((q) => q.venue === direction.expensiveVenue)
  if (!cheap || !expensive) throw new Error(`Missing quotes for ${direction.cheapVenue}/${direction.expensiveVenue}`)
  return [cheap, expensive]
}

function quotesForDirectionFromLegs(tick: UsTickRecord, direction: ArbDirection): [NormalizedQuote, NormalizedQuote] {
  const byVenue = new Map<Venue, NormalizedQuote>()
  if (tick.kalshi) byVenue.set('kalshi', legToQuote(tick.kalshi, 'kalshi'))
  if (tick.polymarket) byVenue.set('polymarket', legToQuote(tick.polymarket, 'polymarket'))
  byVenue.set('polymarket_us', legToQuote(tick.polymarketUs, 'polymarket_us'))
  const cheap = byVenue.get(direction.cheapVenue)
  const expensive = byVenue.get(direction.expensiveVenue)
  if (!cheap || !expensive) throw new Error(`Confirming tick missing leg ${direction.cheapVenue}/${direction.expensiveVenue}`)
  return [cheap, expensive]
}

function firstQuoteAskDepth(quote: NormalizedQuote, isYesBuy: boolean, cap: number): number {
  const depth = isYesBuy ? quote.askSize : quote.bidSize
  return depth === undefined ? cap : Math.min(cap, Math.max(0, Math.floor(depth)))
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}
