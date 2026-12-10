import type { StoredSignal } from '@spreadradar/storage'
import type { SettlementInfo } from './settlements.js'

/** One row of the public receipts page — no dissemination state, no internals. */
export interface PublicLogEntry {
  signalId: string
  eventKey: string
  netEdgePct: number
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
      return {
        signalId: signal.signalId,
        eventKey: signal.eventKey,
        netEdgePct: signal.netEdgePct,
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
