import { takerPackageCost } from '@spreadradar/domain'
import type { StoredSignal } from '@spreadradar/storage'
import type { SettlementInfo } from './settlements.js'

/** One row of the public receipts page — no dissemination state, no internals. */
export interface PublicLogEntry {
  signalId: string
  eventKey: string
  netEdgePct: number
  /** Recomputed under the verified Dec 10 taker schedule (Kalshi 0.07, Polymarket sports 0.05). */
  takerFees: number
  takerNetCost: number
  takerNetEdgePct: number
  cheapVenue: string
  expensiveVenue: string
  cheapYesAsk: number
  expensiveNoAsk: number
  netCost: number
  estContracts: number
  maxContracts?: number
  maxProfitUsd?: number
  detectedAt: string
  resolutionSource: string
  /** Disclosed when a Polymarket US leg is present (alerts are priced at the standard API rate). */
  feeProfileNote?: string
  /** Present once the event has settled — the package paid exactly $1.00. */
  settlement?: SettlementInfo
}

export interface PublicLog {
  generatedAt: string
  totalSignals: number
  signals: PublicLogEntry[]
}

/** Newest first — the receipts page renders this verbatim. */
export function buildPublicLog(
  signals: StoredSignal[],
  settlements?: Map<string, SettlementInfo>,
): PublicLog {
  const entries = signals
    .map((stored): PublicLogEntry => {
      const { signal } = stored
      const taker = takerPackageCost(signal.direction)
      return {
        signalId: signal.signalId,
        eventKey: signal.eventKey,
        netEdgePct: signal.netEdgePct,
        takerFees: taker.fees,
        takerNetCost: taker.netCost,
        takerNetEdgePct: taker.netEdgePct,
        cheapVenue: signal.direction.cheapVenue,
        expensiveVenue: signal.direction.expensiveVenue,
        cheapYesAsk: signal.direction.cheapYesAsk,
        expensiveNoAsk: signal.direction.expensiveNoAsk,
        netCost: signal.netCost,
        estContracts: signal.estContracts,
        maxContracts: signal.maxContracts,
        maxProfitUsd: signal.maxProfitUsd,
        detectedAt: signal.detectedAt,
        resolutionSource: signal.pair.quotes[0]?.resolutionSource ?? '',
        feeProfileNote:
          signal.direction.cheapVenue === 'polymarket_us' || signal.direction.expensiveVenue === 'polymarket_us'
            ? 'PM US API standard (Θ=0.0695 at match; verified by live order 2026-12-20)'
            : undefined,
        settlement: settlements?.get(signal.signalId),
      }
    })
    .sort((a, b) => Date.parse(b.detectedAt) - Date.parse(a.detectedAt))

  return {
    generatedAt: new Date().toISOString(),
    totalSignals: entries.length,
    signals: entries,
  }
}
