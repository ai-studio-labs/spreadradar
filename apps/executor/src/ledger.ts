import { mkdir, appendFile, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { OutcomeSide, TradeIntent } from '@spreadradar/domain'

/**
 * The paper-trading ledger: an append-only record of every decision the
 * executor makes, in every mode. This is the review artifact ("what did the
 * bot do and why") and the future input for realized-P&L tracking.
 */

export type LedgerEvent =
  | { type: 'cycle_start'; ts: string; mode: string; pairs: number }
  | { type: 'portfolio'; ts: string; balanceDollars: number; positions: number; realizedPnlTodayDollars: number }
  | { type: 'intent'; ts: string; intent: TradeIntent }
  | {
      type: 'decision'
      ts: string
      intent: TradeIntent
      approved: boolean
      count?: number
      clientOrderId?: string
      reason?: string
    }
  | {
      type: 'order_placed'
      ts: string
      clientOrderId: string
      orderId: string
      fillCount: number
      remainingCount: number
      averageFillPriceDollars?: number
      /** Self-contained order identity — replay must not need to join back to `decision`. */
      ticker?: string
      side?: OutcomeSide
      limitPrice?: number
    }
  | { type: 'order_error'; ts: string; clientOrderId: string; error: string }
  | { type: 'order_cancelled'; ts: string; clientOrderId: string; orderId: string; reason: string }
  | {
      type: 'fill'
      ts: string
      fillId: string
      orderId: string
      ticker: string
      outcomeSide: 'yes' | 'no'
      count: number
      yesPriceDollars: number
      noPriceDollars: number
      feeDollars: number
      venueTime?: string
      /** Paper only: the book key this fill consumed, for per-level depth accounting on replay. */
      paperBookKey?: string
    }
  | {
      type: 'settlement'
      ts: string
      key: string
      ticker: string
      marketResult: string
      revenueDollars: number
      totalCostDollars: number
      feeDollars: number
      pnlDollars: number
      settledTime: string
    }
  | { type: 'cycle_summary'; ts: string; intents: number; approved: number; placed: number; errors: number }
  | { type: 'error'; ts: string; eventKey?: string; error: string }

export interface LedgerStore {
  append(event: LedgerEvent): Promise<void>
}

/** JSONL ledger partitioned by UTC date — mirrors the lake layout. */
export class LocalJsonlLedgerStore implements LedgerStore {
  constructor(private readonly dataDir: string) {}

  async append(event: LedgerEvent): Promise<void> {
    const date = event.ts.slice(0, 10)
    const dir = path.join(this.dataDir, 'ledger', `date=${date}`)
    await mkdir(dir, { recursive: true })
    await appendFile(path.join(dir, 'part.jsonl'), `${JSON.stringify(event)}\n`, 'utf8')
  }
}

/** In-memory store for tests. */
export class MemoryLedgerStore implements LedgerStore {
  readonly events: LedgerEvent[] = []
  async append(event: LedgerEvent): Promise<void> {
    this.events.push(event)
  }
}

/**
 * Read every ledger partition under `ledgerDir` in chronological order
 * (date=YYYY-MM-DD directories, append order within each file). Torn final
 * lines from interrupted writes are skipped. Shared by every state
 * projection (PnL tracker, paper broker, scorecard): the ledger is the
 * single source of truth and this is the one replay path.
 */
export async function readLedgerEvents(ledgerDir: string): Promise<LedgerEvent[]> {
  let dateDirs: string[]
  try {
    dateDirs = (await readdir(ledgerDir)).sort()
  } catch {
    return []
  }
  const events: LedgerEvent[] = []
  for (const dateDir of dateDirs) {
    let lines: string
    try {
      lines = await readFile(path.join(ledgerDir, dateDir, 'part.jsonl'), 'utf8')
    } catch {
      continue
    }
    for (const line of lines.split('\n')) {
      if (!line.trim()) continue
      try {
        events.push(JSON.parse(line) as LedgerEvent)
      } catch {
        continue // torn final line — never kill a replay over it
      }
    }
  }
  return events
}