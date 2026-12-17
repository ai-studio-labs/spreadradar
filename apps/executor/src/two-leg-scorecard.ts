import type { TwoLegSimConfig, TwoLegSimState } from './paper/two-leg.js'

/**
 * Public two-legged paper scorecard (spec §5.6). Pure projection of the
 * two-leg simulator state — every number traces to two_leg_* ledger events.
 */

export const TWO_LEG_FILL_MODEL_DISCLOSURE =
  'Paper simulation only — no real orders on either venue. IOC limits at detection ask + priceProtectionCents ' +
  '(clamped so worst-case two-leg fill clears minWorstCaseNetEdgePct); fills at min(limit, confirmation ask) ' +
  'on the first observed tick at or after latencyMs. ' +
  'A leg whose ask moved above our limit by confirmation fills 0; still-marketable legs fill up to ' +
  'min(target, detection depth, confirmation depth). Matched pairs lock $1.00 at settlement; any unmatched ' +
  'residual is unwound immediately at the confirmation exit bid, paying taker fees twice. ' +
  'Attempts with no confirming tick inside maxConfirmGapMs are excluded as unverified_gap. ' +
  'Fees use per-order venue rounding (Kalshi cent round-up; PM US profile as disclosed). ' +
  'SAMPLING LIMIT: replays over 10-second live-burst ticks confirm "500ms" orders 10–39s later, so ' +
  'residual unwinds include directional price drift. Coarse replays measure quote survival, NOT sub-second ' +
  'execution P&L; validating execution requires sub-second/WebSocket book capture.'

export interface TwoLegScorecard {
  generatedAt: string
  fillModel: string
  config: TwoLegSimConfig
  bankroll: {
    startingBalanceDollars: number
    cashDollars: number
    /** Cash + $1.00 per open paired contract (audited 1-to-1 resolution match). */
    equityAtParDollars: number
    realizedSettledPnlDollars: number
    residualUnwindPnlDollars: number
    openLockedEdgeDollars: number
  }
  attempts: {
    total: number
    bothFilled: number
    legRiskUnwound: number
    bothMissed: number
    /** Sequential mode only: first leg missed, so the hedge was never sent ($0 at risk). */
    abortedFirstMissed: number
    unverifiedGap: number
    /** (bothFilled + legRiskUnwound) / verified attempts. */
    anyFillRate: number | null
    /** bothFilled / verified attempts — share of attempts with zero leg risk. */
    cleanPairRate: number | null
    averageConfirmLagMs: number | null
    maxConfirmLagMs: number | null
    /** Confirmed attempts whose first observed tick arrived >4x later than latencyMs (coarse-grid warning). */
    coarseConfirmations: number
  }
  capture: {
    /** Sum of hypothetical zero-latency, guaranteed-fill P&L across all verified attempts. */
    perfectCapturePnlDollars: number
    /** Simulated net P&L across all attempts (settled + open locked + residual unwinds). */
    simulatedNetPnlDollars: number
    /** Same attempts repriced at PM US standard (post-promo) fees. */
    standardFeeNetPnlDollars: number
    /** simulatedNetPnlDollars / perfectCapturePnlDollars. */
    captureRate: number | null
  }
  settled: {
    packages: number
    pairedContracts: number
    payoutDollars: number
    pnlDollars: number
  }
  open: {
    packages: number
    pairedContracts: number
    costWithFeesDollars: number
    lockedPayoutDollars: number
  }
}

export function computeTwoLegScorecard(
  state: TwoLegSimState,
  config: TwoLegSimConfig,
  now: Date = new Date(),
): TwoLegScorecard {
  const verified = state.attempts.filter((a) => a.outcome !== 'unverified_gap')
  const bothFilled = verified.filter((a) => a.outcome === 'both_filled').length
  const legRiskUnwound = verified.filter((a) => a.outcome === 'leg_risk_unwound').length
  const bothMissed = verified.filter((a) => a.outcome === 'both_missed').length
  const abortedFirstMissed = verified.filter((a) => a.outcome === 'aborted_first_missed').length
  const unverifiedGap = state.attempts.length - verified.length

  const lags = verified.map((a) => a.confirmLagMs).filter((x): x is number => x !== undefined)
  const averageConfirmLagMs = lags.length > 0 ? Math.round(lags.reduce((s, x) => s + x, 0) / lags.length) : null
  const maxConfirmLagMs = lags.length > 0 ? Math.max(...lags) : null
  const coarseConfirmations = lags.filter((ms) => ms > Math.max(2000, config.latencyMs * 4)).length

  const residualUnwindPnlDollars = round4(state.attempts.reduce((s, a) => s + a.residualRealizedPnlDollars, 0))
  const realizedSettledPnlDollars = round4(state.settlements.reduce((s, x) => s + x.pnlDollars, 0))
  const openPairedContracts = [...state.openPackages.values()].reduce((s, p) => s + p.pairedContracts, 0)
  const openCost = round4([...state.openPackages.values()].reduce((s, p) => s + p.pairedCostWithFeesDollars, 0))
  const openLockedEdgeDollars = round4(openPairedContracts - openCost)

  const perfectCapturePnlDollars = round4(verified.reduce((s, a) => s + a.perfectCapturePnlDollars, 0))
  // Non-overlapping sum: settled packages + open locked edge + immediate residual unwind P&L.
  // Identically equal to equityAtParDollars − startingBalanceDollars.
  const simulatedNetPnlDollars = round4(realizedSettledPnlDollars + openLockedEdgeDollars + residualUnwindPnlDollars)
  const standardFeeNetPnlDollars = round4(
    state.attempts.reduce((s, a) => {
      if (a.outcome === 'unverified_gap') return s
      if (a.outcome === 'both_filled') return s + a.pairedPnlAtStandardFeeDollars
      return s + a.residualRealizedPnlDollars
    }, 0),
  )

  return {
    generatedAt: now.toISOString(),
    fillModel: TWO_LEG_FILL_MODEL_DISCLOSURE,
    config,
    bankroll: {
      startingBalanceDollars: config.startingBalanceDollars,
      cashDollars: round4(state.cashDollars),
      equityAtParDollars: round4(state.cashDollars + openPairedContracts),
      realizedSettledPnlDollars,
      residualUnwindPnlDollars,
      openLockedEdgeDollars,
    },
    attempts: {
      total: state.attempts.length,
      bothFilled,
      legRiskUnwound,
      bothMissed,
      abortedFirstMissed,
      unverifiedGap,
      anyFillRate: verified.length > 0 ? (bothFilled + legRiskUnwound) / verified.length : null,
      cleanPairRate: verified.length > 0 ? bothFilled / verified.length : null,
      averageConfirmLagMs,
      maxConfirmLagMs,
      coarseConfirmations,
    },
    capture: {
      perfectCapturePnlDollars,
      simulatedNetPnlDollars,
      standardFeeNetPnlDollars,
      captureRate: perfectCapturePnlDollars > 0 ? simulatedNetPnlDollars / perfectCapturePnlDollars : null,
    },
    settled: {
      packages: state.settlements.length,
      pairedContracts: state.settlements.reduce((s, x) => s + x.pairedContracts, 0),
      payoutDollars: round4(state.settlements.reduce((s, x) => s + x.payoutDollars, 0)),
      pnlDollars: realizedSettledPnlDollars,
    },
    open: {
      packages: state.openPackages.size,
      pairedContracts: openPairedContracts,
      costWithFeesDollars: openCost,
      lockedPayoutDollars: openPairedContracts,
    },
  }
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}
