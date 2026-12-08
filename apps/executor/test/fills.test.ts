import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { KalshiFill, KalshiSettlement } from '@spreadradar/kalshi-client'
import type { TradeIntent } from '@spreadradar/domain'
import { PnlTracker, settlementPnlDollars, type FillsClient } from '../src/fills.js'
import { LocalJsonlLedgerStore, MemoryLedgerStore, type LedgerEvent, type LedgerStore } from '../src/ledger.js'

const TICKER = 'KXNFLGAME-26DEC06BUFNE-BUF'
const ORDER_ID = 'ord-1'
const NOW = new Date('2026-12-06T23:45:00Z')

function intentFixture(): TradeIntent {
  return {
    eventKey: 'NFL-BUF-NE-2026-12-06',
    venue: 'kalshi',
    marketId: TICKER,
    action: 'buy',
    side: 'YES',
    limitPrice: 0.81,
    referencePrice: 0.84,
    edgeDollars: 0.03,
    reason: 'test',
  }
}

function fillFixture(overrides: Partial<KalshiFill> = {}): KalshiFill {
  return {
    fill_id: 'fill-1',
    order_id: ORDER_ID,
    ticker: TICKER,
    outcome_side: 'yes',
    count_fp: '10.00',
    yes_price_dollars: '0.8100',
    no_price_dollars: '0.1900',
    is_taker: true,
    fee_cost: '0.0100',
    created_time: '2026-12-06T19:00:06Z',
    ...overrides,
  }
}

function settlementFixture(overrides: Partial<KalshiSettlement> = {}): KalshiSettlement {
  return {
    ticker: TICKER,
    event_ticker: 'KXNFLGAME-26DEC06BUFNE',
    market_result: 'yes',
    yes_count_fp: '10.00',
    yes_total_cost_dollars: '8.1000',
    no_count_fp: '0.00',
    no_total_cost_dollars: '0.0000',
    revenue_dollars: '10.0000',
    settled_time: '2026-12-06T23:30:00Z',
    fee_cost: '0.0000',
    ...overrides,
  }
}

function fakeClient(fills: KalshiFill[], settlements: KalshiSettlement[]): FillsClient {
  return {
    listFills: async () => fills,
    listSettlements: async () => settlements,
  }
}

/** Seed a ledger dir with one intent + one placed bot order for the fixture market. */
async function seedLedgerDir(extraLines: string[] = []): Promise<{ dataDir: string; ledgerDir: string }> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'srx-ledger-'))
  const ledgerDir = path.join(dataDir, 'ledger')
  const partDir = path.join(ledgerDir, 'date=2026-12-06')
  await mkdir(partDir, { recursive: true })
  const events: LedgerEvent[] = [
    { type: 'intent', ts: '2026-12-06T19:00:00.000Z', intent: intentFixture() },
    {
      type: 'order_placed',
      ts: '2026-12-06T19:00:05.000Z',
      clientOrderId: 'srx-NFL-BUF-NE-2026-12-06-YES-8100',
      orderId: ORDER_ID,
      fillCount: 10,
      remainingCount: 0,
    },
  ]
  const lines = [...events.map((event) => JSON.stringify(event)), ...extraLines]
  await writeFile(path.join(partDir, 'part.jsonl'), `${lines.join('\n')}\n`, 'utf8')
  return { dataDir, ledgerDir }
}

function makeTracker(deps: { client: FillsClient; ledger: LedgerStore; ledgerDir: string }): PnlTracker {
  return new PnlTracker({ ...deps, now: () => NOW })
}

describe('settlementPnlDollars', () => {
  it('computes payout minus cost basis minus fee', () => {
    expect(settlementPnlDollars(settlementFixture({ fee_cost: '0.0500' }))).toBeCloseTo(1.85, 10)
  })

  it('falls back to deprecated integer cents when revenue_dollars is absent', () => {
    const { revenue_dollars: _omit, ...rest } = settlementFixture()
    expect(settlementPnlDollars({ ...rest, revenue: 1000 })).toBeCloseTo(1.9, 10)
  })
})

describe('PnlTracker.sync', () => {
  it('ingests fills for bot orders only and dedupes across syncs', async () => {
    const { ledgerDir } = await seedLedgerDir()
    const ledger = new MemoryLedgerStore()
    const client = fakeClient([fillFixture(), fillFixture({ fill_id: 'fill-2', order_id: 'ord-manual' })], [])
    const tracker = makeTracker({ client, ledger, ledgerDir })

    expect(await tracker.sync()).toEqual({ newFills: 1, newSettlements: 0 })
    expect(await tracker.sync()).toEqual({ newFills: 0, newSettlements: 0 })

    const fillEvents = ledger.events.filter((event) => event.type === 'fill')
    expect(fillEvents).toHaveLength(1)
    expect(fillEvents[0]).toMatchObject({ fillId: 'fill-1', orderId: ORDER_ID, ticker: TICKER, count: 10 })
  })

  it('realizes settlement P&L for bot markets settled today, ignoring other tickers', async () => {
    const { ledgerDir } = await seedLedgerDir()
    const ledger = new MemoryLedgerStore()
    const otherMarket = settlementFixture({ ticker: 'KXFED-26DEC-T4.50' })
    const client = fakeClient([], [settlementFixture(), otherMarket])
    const tracker = makeTracker({ client, ledger, ledgerDir })

    const result = await tracker.sync()
    expect(result.newSettlements).toBe(1)
    expect(tracker.realizedPnlToday()).toBeCloseTo(1.9, 10)

    const settlementEvents = ledger.events.filter((event) => event.type === 'settlement')
    expect(settlementEvents).toHaveLength(1)
    expect(settlementEvents[0]).toMatchObject({ ticker: TICKER, marketResult: 'yes' })
    expect(settlementEvents[0]?.type === 'settlement' ? settlementEvents[0].pnlDollars : NaN).toBeCloseTo(1.9, 10)
  })

  it('records settlements from prior days without counting them in today', async () => {
    const { ledgerDir } = await seedLedgerDir()
    const ledger = new MemoryLedgerStore()
    const client = fakeClient([], [settlementFixture({ settled_time: '2026-12-05T23:30:00Z' })])
    const tracker = makeTracker({ client, ledger, ledgerDir })

    expect((await tracker.sync()).newSettlements).toBe(1)
    expect(tracker.realizedPnlToday()).toBe(0)
  })

  it('rebuilds state from the ledger after a restart — no double-counting, torn lines tolerated', async () => {
    const { dataDir, ledgerDir } = await seedLedgerDir(['{"type":"broken-line-no-json'])
    const diskLedger = new LocalJsonlLedgerStore(dataDir)
    const client = fakeClient([fillFixture()], [settlementFixture()])

    const first = makeTracker({ client, ledger: diskLedger, ledgerDir })
    expect(await first.sync()).toEqual({ newFills: 1, newSettlements: 1 })

    // "Restart": a fresh tracker over the same ledger dir; the venue returns the same records.
    const second = makeTracker({ client, ledger: diskLedger, ledgerDir })
    expect(await second.sync()).toEqual({ newFills: 0, newSettlements: 0 })
    expect(second.realizedPnlToday()).toBeCloseTo(1.9, 10)
  })
})