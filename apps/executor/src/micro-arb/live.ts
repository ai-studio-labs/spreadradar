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
// The $15 daily-loss breaker below remains the real blast-radius control, unchanged.
export const MICRO_ARB_MAX_ATTEMPTS_PER_SESSION = 6
export const MICRO_ARB_MAX_DAILY_LOSS_USD = 15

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
      legOrder?: 'concurrent' | 'fragile_first'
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
   */
  legOrder?: 'concurrent' | 'fragile_first'
}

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
  const contracts = Math.abs(residualYes)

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
    legOrder: config.legOrder ?? 'concurrent',
  })

  const kParams: CreateOrderParams & { clientOrderId: string } = {
    ...plan.kalshi.order,
    clientOrderId: kalshiClientOrderId,
  }
  const [kSettled, pSettled] =
    (config.legOrder ?? 'concurrent') === 'fragile_first'
      ? ([undefined, (await Promise.allSettled([clients.polymarketUs.placeOrder(plan.polymarketUs.order, pmUsIdempotencyKey)]))[0]!] as const)
      : await Promise.allSettled([
          clients.kalshi.createOrder(kParams),
          clients.polymarketUs.placeOrder(plan.polymarketUs.order, pmUsIdempotencyKey),
        ])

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
  if (kSettled === undefined) {
    // Fragile-first: the PM US leg already fired above (alone). A clean miss aborts BEFORE the
    // Kalshi order exists — $0.00, no unwind. An unknown PM state withholds the Kalshi leg and
    // halts for reconciliation (it may have filled; never guess). A PM fill proceeds to Kalshi
    // and flows through the shared unwind/P&L tail below.
    pLeg = settledLeg((await Promise.allSettled([resolvePmUsLeg(clients, plan.polymarketUs.order, plan.polymarketUs.outcome, baseline, pSettled, sleep, reconcileDelayMs, pFee)]))[0]!, 'polymarket_us')
    await ledger.append({
      kind: 'arb_leg_result',
      ts: now().toISOString(),
      attemptId,
      venue: 'polymarket_us',
      status: pLeg.status,
      orderId: pLeg.orderId,
      filledContracts: pLeg.filledContracts,
      avgContractPrice: pLeg.avgContractPrice,
      feeUsd: pLeg.feeUsd,
      error: pLeg.error,
    })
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
    await ledger.append({
      kind: 'arb_leg_result',
      ts: now().toISOString(),
      attemptId,
      venue: 'kalshi',
      status: kLeg.status,
      orderId: kLeg.orderId,
      filledContracts: kLeg.filledContracts,
      avgContractPrice: kLeg.avgContractPrice,
      feeUsd: kLeg.feeUsd,
      error: kLeg.error,
    })
  } else {
    const [kLegSettled, pLegSettled] = await Promise.allSettled([
      resolveKalshiLeg(clients, kParams, plan.kalshi.outcome, kSettled, minTsSec, sleep, reconcileDelayMs, kFee),
      resolvePmUsLeg(clients, plan.polymarketUs.order, plan.polymarketUs.outcome, baseline, pSettled, sleep, reconcileDelayMs, pFee),
    ])
    kLeg = settledLeg(kLegSettled, 'kalshi')
    pLeg = settledLeg(pLegSettled, 'polymarket_us')
    for (const [venue, leg] of [['kalshi', kLeg], ['polymarket_us', pLeg]] as const) {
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

  const outcome =
    ambiguousVenue !== undefined || residualAfterUnwind !== 0
      ? 'manual_intervention_required'
      : residualYes !== 0
        ? 'unwound'
        : 'hedged'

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
