import type { StoredSignal } from '@spreadradar/storage'

/** Settlement proof attached to a public-log entry once the event resolves. */
export interface SettlementInfo {
  /** Which side of the Kalshi leg won ('yes' = the mapped team won). */
  result: 'yes' | 'no'
  /** When the underlying market finalized (UTC ISO). */
  settledAt: string
  /** The two-leg package always pays exactly $1.00 — one side always wins. */
  payoutUsd: 1
  /** What one package returned over cost, net of the detection-time spread. */
  edgePerPackageUsd: number
}

/** Minimal market-read surface — the real KalshiClient satisfies this. */
export interface MarketStatusReader {
  getMarket(ticker: string): Promise<{ status: string; result?: string; close_time: string }>
}

/**
 * Best-effort settlement enrichment. One market read per unique event per
 * cycle; a fetch failure leaves that event unsettled and is retried next
 * cycle. Never throws — settlement proof must never break the alert cycle.
 */
export async function fetchSettlements(
  client: MarketStatusReader,
  signals: StoredSignal[],
): Promise<Map<string, SettlementInfo>> {
  const marketByEvent = new Map<string, string>()
  for (const stored of signals) {
    const kalshiQuote = stored.signal.pair.quotes.find((q) => q.venue === 'kalshi')
    if (kalshiQuote && !marketByEvent.has(stored.signal.eventKey)) {
      marketByEvent.set(stored.signal.eventKey, kalshiQuote.marketId)
    }
  }

  const settledByEvent = new Map<string, { result: 'yes' | 'no'; settledAt: string }>()
  for (const [eventKey, ticker] of marketByEvent) {
    try {
      const market = await client.getMarket(ticker)
      const finalized = market.status === 'finalized' || market.status === 'settled'
      if (finalized && (market.result === 'yes' || market.result === 'no')) {
        settledByEvent.set(eventKey, { result: market.result, settledAt: market.close_time })
      }
    } catch {
      // leave unsettled — retried next cycle
    }
  }

  const out = new Map<string, SettlementInfo>()
  for (const stored of signals) {
    const settled = settledByEvent.get(stored.signal.eventKey)
    if (settled) {
      out.set(stored.signalId, {
        result: settled.result,
        settledAt: settled.settledAt,
        payoutUsd: 1,
        edgePerPackageUsd: Number((1 - stored.signal.netCost).toFixed(4)),
      })
    }
  }
  return out
}
