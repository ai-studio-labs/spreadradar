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

export const MICRO_ARB_MAX_ATTEMPTS_PER_SESSION = 3
export const MICRO_ARB_MAX_DAILY_LOSS_USD = 15

export interface MicroArbLiveClients {
  kalshi: {
    getBalance(): Promise<{ balanceDollars: number }>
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
      pmUsBuyingPowerUsd: number
      pmUsBaseline: { qtyBought: number; qtySold: number }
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

export interface MicroArbLiveConfig {
  maxAttemptsPerSession?: number
  maxDailyLossUsd?: number
  pmUsFeeProfile?: PolymarketUsFeeProfile
  reconcileDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  isKilled?: () => boolean
  now?: () => Date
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

interface LegFill {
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

async function resolveKalshiLeg(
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
    const filled = Math.max(0, Math.round(p.fillCount))
    const avg = filled > 0 ? (p.averageFillPriceDollars ?? params.priceDollars) : undefined
    return {
      status: filledStatus(filled, params.count),
      orderId: p.orderId,
      filledContracts: filled,
      avgContractPrice: avg,
      feeUsd: avg !== undefined && filled > 0 ? feeForOrder(kFee, outcome, avg, filled) : 0,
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

async function resolvePmUsLeg(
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

  if (placed.status === 'fulfilled') {
    const res = placed.value
    const fromExec = sumPmUsExecutions(res.executions, outcome)
    if (fromExec.filled > 0 || res.executions?.some((e) => e.orderRejectReason)) {
      return summarize(fromExec.filled, fromExec.avgContractPrice, res.id)
    }
    if (res.id) {
      const fetched = await clients.polymarketUs.getOrder(res.id)
      const filled = Math.max(0, Number(fetched.cumQuantity ?? 0))
      const yesAvg = fetched.avgPx?.value !== undefined ? Number(fetched.avgPx.value) : undefined
      return summarize(filled, yesAvg !== undefined ? contractFromYes(yesAvg) : undefined, res.id)
    }
    return summarize(0, undefined, undefined)
  }

  const errMsg = placed.reason instanceof Error ? placed.reason.message : String(placed.reason)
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
    const isBuy = order.intent === 'ORDER_INTENT_BUY_LONG' || order.intent === 'ORDER_INTENT_BUY_SHORT'
    const delta = isBuy ? nowPos.qtyBought - baseline.qtyBought : nowPos.qtySold - baseline.qtySold
    const filled = Math.min(order.quantity, Math.max(0, Math.round(delta * 100) / 100))
    return summarize(filled, undefined, resting[0]?.id, errMsg)
  } catch (reconcileErr) {
    return {
      status: 'unknown',
      filledContracts: 0,
      error: `${errMsg}; reconciliation failed: ${reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)}`,
    }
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
  const profile = config.pmUsFeeProfile ?? 'api_promo'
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

  const [kalshiBal, pmBal, pmPositions] = await Promise.all([
    clients.kalshi.getBalance(),
    clients.polymarketUs.getBalances(),
    clients.polymarketUs.getPortfolioPositions(),
  ])
  const kCost = plan.kalshi.worstCaseSpendUsd + plan.kalshi.worstCaseFeeUsd
  const pCost = plan.polymarketUs.worstCaseSpendUsd + plan.polymarketUs.worstCaseFeeUsd
  if (kalshiBal.balanceDollars + 1e-9 < kCost) {
    return reject(`insufficient Kalshi cash ($${kalshiBal.balanceDollars.toFixed(2)} < $${kCost.toFixed(2)})`)
  }
  const pmBuyingPower = pmUsBuyingPowerUsd(pmBal)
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
    kalshiBalanceUsd: kalshiBal.balanceDollars,
    pmUsBuyingPowerUsd: pmBuyingPower,
    pmUsBaseline: baseline,
  })

  const kParams: CreateOrderParams & { clientOrderId: string } = {
    ...plan.kalshi.order,
    clientOrderId: kalshiClientOrderId,
  }
  const [kSettled, pSettled] = await Promise.allSettled([
    clients.kalshi.createOrder(kParams),
    clients.polymarketUs.placeOrder(plan.polymarketUs.order, pmUsIdempotencyKey),
  ])

  const [kLeg, pLeg] = await Promise.all([
    resolveKalshiLeg(clients, kParams, plan.kalshi.outcome, kSettled, minTsSec, sleep, reconcileDelayMs, kFee),
    resolvePmUsLeg(clients, plan.polymarketUs.order, plan.polymarketUs.outcome, baseline, pSettled, sleep, reconcileDelayMs, pFee),
  ])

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

  if (kLeg.status === 'unknown' || pLeg.status === 'unknown') {
    state.halted = true
    state.haltReason = `ambiguous order state on ${kLeg.status === 'unknown' ? 'kalshi' : 'polymarket_us'} — reconcile manually before further trading`
    await ledger.append({
      kind: 'arb_attempt_end',
      ts: now().toISOString(),
      attemptId,
      outcome: 'manual_intervention_required',
      hedgedContracts: Math.min(kLeg.filledContracts, pLeg.filledContracts),
      residualContracts: 0,
      attemptPnlUsd: 0,
      sessionRealizedPnlUsd: state.realizedPnlUsd,
      attemptsUsed: state.attemptsUsed,
      halted: true,
      reason: state.haltReason,
    })
    return {
      outcome: 'manual_intervention_required',
      attemptId,
      hedgedContracts: Math.min(kLeg.filledContracts, pLeg.filledContracts),
      residualContracts: 0,
      attemptPnlUsd: 0,
      reason: state.haltReason,
    }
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
          { qtyBought: 0, qtySold: 0 },
          settled[0]!,
          sleep,
          reconcileDelayMs,
          pFee,
        )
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

  if (residualAfterUnwind !== 0) {
    state.halted = true
    state.haltReason = `unwind incomplete (${residualAfterUnwind} YES-equivalent contracts still exposed)${unwindError ? `: ${unwindError}` : ''}`
  } else if (state.realizedPnlUsd <= -maxDailyLoss) {
    state.halted = true
    state.haltReason = `daily loss cap reached (${state.realizedPnlUsd.toFixed(2)} <= -${maxDailyLoss})`
  }

  const outcome =
    residualAfterUnwind !== 0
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
