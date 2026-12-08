import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { KalshiFill, KalshiSettlement } from '@spreadradar/kalshi-client'
import type { LedgerEvent, LedgerStore } from './ledger.js'

/**
 * Realized-P&L tracking for the daily-loss kill switch.
 *
 * The source of truth is the venue's settlement records: each carries the
 * cost basis of the settled position and the payout, so realized P&L is a
 * subtraction — no per-fill FIFO is needed, which matters because the V2
 * fill record's `outcome_side` is directional exposure, not a buy/sell flag.
 * The strategy only buys in v1; sell-side realized P&L lands with the first
 * selling strategy (or manual trades on the same markets — isolate those on
 * a subaccount when that day comes).
 *
 * All tracker state is replayable from the ledger: on startup it re-reads
 * every ledger partition, so restarts continue idempotently (fills dedupe
 * by fill_id, settlements by ticker+settled_time). The ledger stays the
 * single source of truth; the tracker is a projection of it.
 */

export interface FillsClient {
  listFills(params?: { minTs?: number; limit?: number }): Promise<KalshiFill[]>
  listSettlements(params?: { minTs?: number; limit?: number }): Promise<KalshiSettlement[]>
}

/** Realized P&L of one settled market: payout − venue cost basis − settlement fee. */
export function settlementPnlDollars(settlement: KalshiSettlement): number {
  const revenue =
    settlement.revenue_dollars !== undefined ? Number(settlement.revenue_dollars) : (settlement.revenue ?? 0) / 100
  const cost = Number(settlement.yes_total_cost_dollars) + Number(settlement.no_total_cost_dollars)
  return revenue - cost - Number(settlement.fee_cost)
}

export function settlementKey(settlement: KalshiSettlement): string {
  return `${settlement.ticker}|${settlement.settled_time}`
}

export class PnlTracker {
  private readonly ourOrderIds = new Set<string>()
  private readonly ourTickers = new Set<string>()
  private readonly seenFillIds = new Set<string>()
  private readonly seenSettlementKeys = new Set<string>()
  private readonly settlements: Array<{ settledTime: string; pnlDollars: number }> = []
  private replayed = false

  constructor(
    private readonly deps: {
      client: FillsClient
      ledger: LedgerStore
      /** Root of the JSONL ledger partitions (…/ledger). */
      ledgerDir: string
      /** Venue polling lookback; dedupe makes overlaps free. */
      lookbackMs?: number
      now?: () => Date
    },
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date()
  }

  /** Rebuild state from the ledger (first call only), then ingest new venue records. */
  async sync(): Promise<{ newFills: number; newSettlements: number }> {
    if (!this.replayed) {
      await this.replay()
      this.replayed = true
    }
    const minTs = Math.floor((this.now().getTime() - (this.deps.lookbackMs ?? 7 * 24 * 3600_000)) / 1000)
    const [fills, settlements] = await Promise.all([
      this.deps.client.listFills({ minTs }),
      this.deps.client.listSettlements({ minTs }),
    ])

    let newFills = 0
    for (const fill of fills) {
      if (!this.ourOrderIds.has(fill.order_id)) continue // not a bot order (e.g. manual activity)
      if (this.seenFillIds.has(fill.fill_id)) continue
      this.seenFillIds.add(fill.fill_id)
      newFills += 1
      await this.deps.ledger.append({
        type: 'fill',
        ts: this.now().toISOString(),
        fillId: fill.fill_id,
        orderId: fill.order_id,
        ticker: fill.ticker,
        outcomeSide: fill.outcome_side,
        count: Number(fill.count_fp),
        yesPriceDollars: Number(fill.yes_price_dollars),
        noPriceDollars: Number(fill.no_price_dollars),
        feeDollars: Number(fill.fee_cost),
        venueTime: fill.created_time,
      })
    }

    let newSettlements = 0
    for (const settlement of settlements) {
      if (!this.ourTickers.has(settlement.ticker)) continue // venue settles manual positions too; we count only ours
      const key = settlementKey(settlement)
      if (this.seenSettlementKeys.has(key)) continue
      this.seenSettlementKeys.add(key)
      const pnlDollars = settlementPnlDollars(settlement)
      const totalCostDollars = Number(settlement.yes_total_cost_dollars) + Number(settlement.no_total_cost_dollars)
      const revenueDollars =
        settlement.revenue_dollars !== undefined ? Number(settlement.revenue_dollars) : (settlement.revenue ?? 0) / 100
      this.settlements.push({ settledTime: settlement.settled_time, pnlDollars })
      newSettlements += 1
      await this.deps.ledger.append({
        type: 'settlement',
        ts: this.now().toISOString(),
        key,
        ticker: settlement.ticker,
        marketResult: settlement.market_result,
        revenueDollars,
        totalCostDollars,
        feeDollars: Number(settlement.fee_cost),
        pnlDollars,
        settledTime: settlement.settled_time,
      })
    }

    return { newFills, newSettlements }
  }

  /** Realized P&L for the current UTC day, from replayed + newly ingested settlements. */
  realizedPnlToday(): number {
    const today = this.now().toISOString().slice(0, 10)
    return this.settlements
      .filter((settlement) => settlement.settledTime.slice(0, 10) === today)
      .reduce((sum, settlement) => sum + settlement.pnlDollars, 0)
  }

  /** Fold every prior ledger event into tracker state. Missing dir = fresh start. */
  private async replay(): Promise<void> {
    let dateDirs: string[]
    try {
      dateDirs = await readdir(this.deps.ledgerDir)
    } catch {
      return
    }
    for (const dateDir of dateDirs) {
      let lines: string
      try {
        lines = await readFile(path.join(this.deps.ledgerDir, dateDir, 'part.jsonl'), 'utf8')
      } catch {
        continue
      }
      for (const line of lines.split('\n')) {
        if (!line.trim()) continue
        let event: LedgerEvent
        try {
          event = JSON.parse(line) as LedgerEvent
        } catch {
          continue // a torn final line from an interrupted write must not kill the replay
        }
        if (event.type === 'order_placed') this.ourOrderIds.add(event.orderId)
        else if (event.type === 'intent') this.ourTickers.add(event.intent.marketId)
        else if (event.type === 'fill') this.seenFillIds.add(event.fillId)
        else if (event.type === 'settlement') {
          this.seenSettlementKeys.add(event.key)
          this.settlements.push({ settledTime: event.settledTime, pnlDollars: event.pnlDollars })
        }
      }
    }
  }
}
