import {
  feeForOrder,
  KalshiPerContractFeeModel,
  PolymarketUsFeeModel,
  type OutcomeSide,
  type PolymarketUsFeeProfile,
} from '@spreadradar/domain'
import type { CreateOrderParams } from '@spreadradar/kalshi-client'
import type { PmUsOrderPreviewRequest } from '@spreadradar/polymarket-us-client'

export const MICRO_ARB_DEFAULT_CLIP_USD = 10
export const MICRO_ARB_MAX_CLIP_USD = 25

export interface VenueYesQuote {
  yesBid: number
  yesAsk: number
  yesBidSize: number
  yesAskSize: number
  asOf: string
}

export interface MicroArbMarketQuotes {
  kalshiTicker: string
  pmUsSlug: string
  kalshi: VenueYesQuote
  polymarketUs: VenueYesQuote
}

export interface MicroArbPlanConfig {
  clipUsdPerLeg?: number
  priceProtectionCents?: number
  minNetEdgePct?: number
  minWorstCaseNetEdgePct?: number
  /** Defaults to `api_standard` — the fee PM US actually collects at match time. */
  pmUsFeeProfile?: PolymarketUsFeeProfile
  /**
   * Buying power that must cover margin + premium when the PM US leg is a NO buy (BUY_SHORT).
   * PM US books that as a short YES position and reports $1/share of margin requirement
   * (observed live 2026-12-20: 5 NO → marginRequirement 5). Enforcement is unverified, so size
   * for contracts × (1 + limit) ≤ this. Undefined = no cap.
   */
  polymarketUsShortCapacityUsd?: number
}

export type MicroArbDirection = 'YES_KALSHI__NO_PMUS' | 'NO_KALSHI__YES_PMUS'

export interface PlannedLeg<TOrder> {
  venue: 'kalshi' | 'polymarket_us'
  outcome: OutcomeSide
  /** Contract cost per share (YES price for YES buys, 1 - YES price for NO buys). */
  contractLimitPrice: number
  contracts: number
  worstCaseSpendUsd: number
  worstCaseFeeUsd: number
  order: TOrder
}

export interface MicroArbPlan {
  direction: MicroArbDirection
  contracts: number
  detectionCost: number
  detectionNetEdgePct: number
  /** Raw (pre-fee) edge at detection: 1 − (Kalshi ask + PM US ask) on the planned legs. */
  detectionGrossEdgePct: number
  worstCaseCostPerPair: number
  worstCaseNetEdgePct: number
  worstCaseSpendUsd: number
  worstCaseNetProfitUsd: number
  postPromoBaseNetProfitUsd: number
  kalshi: PlannedLeg<CreateOrderParams> & { venue: 'kalshi' }
  polymarketUs: PlannedLeg<PmUsOrderPreviewRequest> & { venue: 'polymarket_us' }
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function isUsableQuote(q: VenueYesQuote): boolean {
  return (
    Number.isFinite(q.yesBid) &&
    Number.isFinite(q.yesAsk) &&
    q.yesBid > 0 &&
    q.yesAsk < 1 &&
    q.yesBid < q.yesAsk &&
    q.yesBidSize > 0 &&
    q.yesAskSize > 0
  )
}

/**
 * PM US rounds each order's taker fee to whole cents (observed live 2026-12-20: 5 NO @ 0.18 were
 * charged $0.05 on a raw $0.0512). Rounded UP here so the worst-case clamp never understates it.
 */
export function pmUsOrderFeeUsd(
  model: PolymarketUsFeeModel,
  side: OutcomeSide,
  price: number,
  count: number,
): number {
  if (price <= 0 || price >= 1 || count <= 0) return 0
  return Math.ceil(feeForOrder(model, side, price, count) * 100 - 1e-9) / 100
}

/**
 * Best raw (pre-fee) complementary edge across both directions:
 * YES_K + NO_P = yesAsk_K + (1 − yesBid_P), NO_K + YES_P = (1 − yesBid_K) + yesAsk_P.
 * Never sums YES+YES or NO+NO (those are same-direction packages, not arbs).
 */
export function bestGrossMicroArbEdge(kalshi: VenueYesQuote, pmUs: VenueYesQuote): number {
  const yesKNoP = kalshi.yesAsk + (1 - pmUs.yesBid)
  const noKYesP = (1 - kalshi.yesBid) + pmUs.yesAsk
  return Math.max(1 - yesKNoP, 1 - noKYesP)
}

/**
 * Pure micro-arb order planner for Kalshi × Polymarket US. Zero I/O.
 *
 * Both legs are IOC limits: detection contract ask + up to `priceProtectionCents`,
 * stepped down until even a worst-case fill on BOTH legs at the ACTUAL contract
 * count (including Kalshi's per-order cent round-up) clears
 * `minWorstCaseNetEdgePct`. Contract count is floored so each leg's worst-case
 * spend stays within `clipUsdPerLeg`.
 *
 * Polymarket US convention (verified against live `/v1/order/preview` + official
 * SDK 2026-12-18): `price.value` is ALWAYS the YES-side price. Buying NO uses
 * `ORDER_INTENT_BUY_SHORT` (sells YES) at `1 - noContractLimit`.
 */
export function planMicroArb(
  quotes: MicroArbMarketQuotes,
  config: MicroArbPlanConfig = {},
): MicroArbPlan | null {
  const clip = config.clipUsdPerLeg ?? MICRO_ARB_DEFAULT_CLIP_USD
  if (!(clip > 0 && clip <= MICRO_ARB_MAX_CLIP_USD)) {
    throw new Error(`clipUsdPerLeg must be in (0, ${MICRO_ARB_MAX_CLIP_USD}], got ${clip}`)
  }
  if (!isUsableQuote(quotes.kalshi) || !isUsableQuote(quotes.polymarketUs)) return null

  const maxSlip = Math.floor(config.priceProtectionCents ?? 1)
  const minEdge = config.minNetEdgePct ?? 0.02
  const minWorst = config.minWorstCaseNetEdgePct ?? 0.005
  // Default to the fee PM US actually collects at match time (Θ = 0.0695, observed live
  // 2026-12-20). The 70% API promo rebate is credited back later, if at all — never relied on.
  const profile = config.pmUsFeeProfile ?? 'api_standard'
  const kFee = new KalshiPerContractFeeModel()
  const pFee = new PolymarketUsFeeModel(profile)
  const pBaseFee = new PolymarketUsFeeModel('api_base')

  const candidates: Array<{
    direction: MicroArbDirection
    kalshiOutcome: OutcomeSide
    pmUsOutcome: OutcomeSide
    kAsk: number
    pAsk: number
    available: number
    detectionNetEdgePct: number
  }> = [
    {
      direction: 'YES_KALSHI__NO_PMUS',
      kalshiOutcome: 'YES',
      pmUsOutcome: 'NO',
      kAsk: quotes.kalshi.yesAsk,
      pAsk: round4(1 - quotes.polymarketUs.yesBid),
      available: Math.min(quotes.kalshi.yesAskSize, quotes.polymarketUs.yesBidSize),
      detectionNetEdgePct: 0,
    },
    {
      direction: 'NO_KALSHI__YES_PMUS',
      kalshiOutcome: 'NO',
      pmUsOutcome: 'YES',
      kAsk: round4(1 - quotes.kalshi.yesBid),
      pAsk: quotes.polymarketUs.yesAsk,
      available: Math.min(quotes.kalshi.yesBidSize, quotes.polymarketUs.yesAskSize),
      detectionNetEdgePct: 0,
    },
  ]

  let best: MicroArbPlan | null = null

  for (const c of candidates) {
    const grossCost = round4(c.kAsk + c.pAsk)
    if (grossCost >= 1) continue
    const detCost =
      grossCost +
      kFee.costPerContract(c.kalshiOutcome, c.kAsk) +
      pFee.costPerContract(c.pmUsOutcome, c.pAsk)
    c.detectionNetEdgePct = round4(1 - detCost)
    if (c.detectionNetEdgePct < minEdge) continue

    for (let slip = maxSlip; slip >= 0; slip--) {
      const kLimit = round2(Math.min(0.99, c.kAsk + slip / 100))
      const pLimit = round2(Math.min(0.99, c.pAsk + slip / 100))
      // v1.02: floor AFTER the min — `c.available` is fractional venue depth, and a fractional
      // contracts value here reaches the Kalshi order endpoint verbatim (2026-12-30 04:21 PT:
      // contracts 4.999999999999886 -> venue rejection "Order count must be a positive integer",
      // a 6.0%-gross maker plan died at $0). floor(<1) -> 0 -> the contracts < 1 guard skips.
      let contracts = Math.floor(Math.min(c.available, Math.floor(clip / Math.max(kLimit, pLimit))))
      if (c.pmUsOutcome === 'NO' && config.polymarketUsShortCapacityUsd !== undefined) {
        // A NO buy on PM US is a short YES position: $1/share margin + the premium must fit.
        contracts = Math.min(contracts, Math.floor(config.polymarketUsShortCapacityUsd / (1 + pLimit)))
      }
      if (contracts < 1) continue

      const kFeeTotal = feeForOrder(kFee, c.kalshiOutcome, kLimit, contracts)
      const pFeeTotal = pmUsOrderFeeUsd(pFee, c.pmUsOutcome, pLimit, contracts)
      const spend = round4(contracts * (kLimit + pLimit))
      const worstCostPerPair = round4(
        kLimit + pLimit + (kFeeTotal + pFeeTotal) / contracts,
      )
      const worstEdge = round4(1 - worstCostPerPair)
      if (worstEdge < minWorst - 1e-9) continue

      const baseFeeTotal = pmUsOrderFeeUsd(pBaseFee, c.pmUsOutcome, pLimit, contracts)
      const kOrder: CreateOrderParams = {
        ticker: quotes.kalshiTicker,
        action: 'buy',
        side: c.kalshiOutcome === 'YES' ? 'yes' : 'no',
        type: 'limit',
        count: contracts,
        priceDollars: kLimit,
        timeInForce: 'IOC',
      }
      const pYesSidePrice = c.pmUsOutcome === 'YES' ? pLimit : round2(1 - pLimit)
      if (pYesSidePrice < 0.01 || pYesSidePrice > 0.99) continue
      const pOrder: PmUsOrderPreviewRequest = {
        marketSlug: quotes.pmUsSlug,
        type: 'ORDER_TYPE_LIMIT',
        price: { value: pYesSidePrice.toFixed(4), currency: 'USD' },
        quantity: contracts,
        tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL',
        intent: c.pmUsOutcome === 'YES' ? 'ORDER_INTENT_BUY_LONG' : 'ORDER_INTENT_BUY_SHORT',
        manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
      }

      const plan: MicroArbPlan = {
        direction: c.direction,
        contracts,
        detectionCost: round4(detCost),
        detectionNetEdgePct: c.detectionNetEdgePct,
        detectionGrossEdgePct: round4(1 - grossCost),
        worstCaseCostPerPair: worstCostPerPair,
        worstCaseNetEdgePct: worstEdge,
        worstCaseSpendUsd: spend,
        worstCaseNetProfitUsd: round4(contracts * (1 - worstCostPerPair)),
        postPromoBaseNetProfitUsd: round4(
          contracts - spend - kFeeTotal - baseFeeTotal,
        ),
        kalshi: {
          venue: 'kalshi',
          outcome: c.kalshiOutcome,
          contractLimitPrice: kLimit,
          contracts,
          worstCaseSpendUsd: round4(contracts * kLimit),
          worstCaseFeeUsd: kFeeTotal,
          order: kOrder,
        },
        polymarketUs: {
          venue: 'polymarket_us',
          outcome: c.pmUsOutcome,
          contractLimitPrice: pLimit,
          contracts,
          worstCaseSpendUsd: round4(contracts * pLimit),
          worstCaseFeeUsd: pFeeTotal,
          order: pOrder,
        },
      }
      if (!best || plan.detectionNetEdgePct > best.detectionNetEdgePct) best = plan
      break
    }
  }

  return best
}
