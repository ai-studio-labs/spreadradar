import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  detectGrindIntent,
  KalshiPerContractFeeModel,
  type MatchedPair,
  type NormalizedQuote,
  type OutcomeSide,
  type Venue,
} from '@spreadradar/domain'

/**
 * Backtest: replay the grind strategy over the tick lake and report every
 * trade it would have taken, marked to the latest quote.
 *
 * Faithful to live behavior: the strategy function is the production one;
 * sizing mirrors the risk gate (notional $25, caps 10/order and 10/market),
 * so the first intent in a market fills the market cap — one position per
 * market, entered at the first qualifying tick, held.
 *
 * Documented approximations:
 * - Book sizes only exist in ticks from Dec 2 (v0.13). Earlier ticks get
 *   depth patched to 1000 so the reference-depth check can run; these are
 *   liquid major markets where the depth was real. Flagged in the output.
 * - Entries assume a marketable limit fills at the quoted ask. Fees use the
 *   same (placeholder) fee model as live — verify before trusting cents.
 * - P&L is mark-to-market at the last tick's exit bid until markets settle.
 */

interface TickLeg {
  marketId: string
  bid: number
  ask: number
  bidSize?: number
  askSize?: number
}
interface TickRecord {
  type: string
  ts: string
  eventKey: string
  kalshi: TickLeg
  polymarket: TickLeg
}

const MIN_EDGE_DOLLARS = 0.02
const NOTIONAL_PER_TRADE = 25
const MAX_CONTRACTS = 10
const PATCHED_DEPTH = 1000

async function loadTicks(dir: string): Promise<TickRecord[]> {
  const files: string[] = []
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.jsonl')) files.push(full)
    }
  }
  await walk(dir)
  const ticks: TickRecord[] = []
  for (const file of files) {
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line) as TickRecord
        if (record.type === 'tick' && record.kalshi && record.polymarket) ticks.push(record)
      } catch {
        // torn line — skip
      }
    }
  }
  ticks.sort((a, b) => a.ts.localeCompare(b.ts))
  return ticks
}

function toPair(tick: TickRecord): MatchedPair {
  const quote = (venue: Venue, leg: TickLeg): NormalizedQuote => ({
    venue,
    eventKey: tick.eventKey,
    marketId: leg.marketId,
    marketQuestion: '',
    outcome: 'YES' as OutcomeSide,
    bidPrice: leg.bid,
    askPrice: leg.ask,
    bidSize: leg.bidSize ?? PATCHED_DEPTH,
    askSize: leg.askSize ?? PATCHED_DEPTH,
    asOf: tick.ts,
    closeTime: '',
    resolutionSource: '',
  })
  return {
    eventKey: tick.eventKey,
    quotes: [quote('kalshi', tick.kalshi), quote('polymarket', tick.polymarket)],
    resolutionAudit: { audited: true, auditor: 'backtest', auditedAt: tick.ts, notes: '' },
    active: true,
  }
}

interface Position {
  eventKey: string
  side: OutcomeSide
  entryTs: string
  entryPrice: number
  referencePrice: number
  edgeDollars: number
  count: number
  feePerContract: number
  lastTs: string
  lastExitBid: number
}

async function main(): Promise<void> {
  const dir = process.argv[2] ?? '/tmp/srx-backtest/ticks'
  const ticks = await loadTicks(dir)
  const feeModel = new KalshiPerContractFeeModel()
  const positions = new Map<string, Position>()
  const intentsByMarket = new Map<string, number>()
  const bestGapByMarket = new Map<string, number>()
  let patchedTicks = 0

  for (const tick of ticks) {
    if (tick.polymarket.bidSize === undefined) patchedTicks += 1
    const open = positions.get(tick.eventKey)
    if (open) {
      open.lastTs = tick.ts
      open.lastExitBid = open.side === 'YES' ? tick.kalshi.bid : 1 - tick.kalshi.ask
    }

    const mid = (tick.polymarket.bid + tick.polymarket.ask) / 2
    const rawGap = Math.max(mid - tick.kalshi.ask, tick.kalshi.bid - mid)
    bestGapByMarket.set(tick.eventKey, Math.max(bestGapByMarket.get(tick.eventKey) ?? -1, rawGap))

    const intent = detectGrindIntent(toPair(tick), {
      feeModel,
      minEdgeDollars: MIN_EDGE_DOLLARS,
    })
    if (!intent) continue
    intentsByMarket.set(tick.eventKey, (intentsByMarket.get(tick.eventKey) ?? 0) + 1)
    if (open) continue // market cap already filled by the first order — live behavior

    const count = Math.min(Math.floor(NOTIONAL_PER_TRADE / intent.limitPrice), MAX_CONTRACTS)
    if (count < 1) continue
    positions.set(tick.eventKey, {
      eventKey: tick.eventKey,
      side: intent.side,
      entryTs: tick.ts,
      entryPrice: intent.limitPrice,
      referencePrice: intent.referencePrice,
      edgeDollars: intent.edgeDollars,
      count,
      feePerContract: feeModel.costPerContract(intent.side, intent.limitPrice),
      lastTs: tick.ts,
      lastExitBid: intent.side === 'YES' ? tick.kalshi.bid : 1 - tick.kalshi.ask,
    })
  }

  console.log(`\n=== Grind backtest over ${ticks.length} pair-ticks ===`)
  console.log(`window: ${ticks[0]?.ts} → ${ticks[ticks.length - 1]?.ts}`)
  console.log(`ticks with patched depth (pre-Dec 2, no sizes recorded): ${patchedTicks}\n`)

  let totalCost = 0
  let totalValue = 0
  let totalFees = 0
  for (const position of positions.values()) {
    const exitBid = position.lastExitBid ?? 0
    const cost = position.count * position.entryPrice
    const fees = position.count * position.feePerContract
    const value = position.count * exitBid
    const pnl = value - cost - fees
    totalCost += cost
    totalValue += value
    totalFees += fees
    console.log(
      `${position.eventKey}  ${position.side} x${position.count} @ ${position.entryPrice.toFixed(3)} ` +
        `(ref ${position.referencePrice.toFixed(3)}, edge ${(position.edgeDollars * 100).toFixed(1)}¢) ` +
        `entered ${position.entryTs.slice(5, 16)}  mark ${exitBid.toFixed(3)}  ` +
        `uP&L ${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`,
    )
  }
  if (positions.size === 0) console.log('no trades — the strategy never saw a qualifying gap in this window')

  console.log(`\npositions: ${positions.size}  cost $${totalCost.toFixed(2)}  fees $${totalFees.toFixed(2)}  mark $${totalValue.toFixed(2)}  uP&L $${(totalValue - totalCost - totalFees).toFixed(2)}`)
  console.log('\nintent fires (incl. re-signals while position open) and best raw gap per market:')
  for (const [eventKey, best] of [...bestGapByMarket.entries()].sort()) {
    console.log(`  ${eventKey}  intents ${intentsByMarket.get(eventKey) ?? 0}  best raw gap ${(best * 100).toFixed(1)}¢`)
  }
  console.log('\nnote: P&L is mark-to-market — no curated market has settled inside the window yet.')
}

main().catch((error) => {
  console.error('backtest failed:', error)
  process.exitCode = 1
})
