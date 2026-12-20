import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KalshiClient,
  KALSHI_DEMO_BASE_URL,
  type KalshiMarket,
  type KalshiOrderbook,
} from '@spreadradar/kalshi-client'
import { KalshiPerContractFeeModel } from '@spreadradar/domain'
import { resolveKalshiLeg, type MicroArbLiveClients } from '../apps/executor/src/micro-arb/live.js'

/**
 * Zero-real-money check of the exact order path the micro-arb executor uses on Kalshi, run
 * against Kalshi's DEMO exchange (fake money, separate demo keys — never the prod keys).
 *
 *   npx tsx scripts/kalshi-demo-ioc-check.ts
 *
 * For each case it places ONE immediate-or-cancel limit order through `KalshiClient.createOrder`
 * with the executor's own `srk-<uuid>` client order id, then hands the result to the executor's
 * `resolveKalshiLeg` twice:
 *   1. as a normal confirmation (the happy path), and
 *   2. as a REJECTED promise — i.e. "the order went through but we never heard back" — so the
 *      timeout-recovery reads (`listOrders` + `listFills`, matched on client_order_id) are
 *      proven against real venue data rather than mocks.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const COUNT = 5
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function loadDemoClient(): KalshiClient {
  const envPath = path.join(ROOT, 'apps', 'executor', '.env')
  if (existsSync(envPath)) process.loadEnvFile(envPath)
  const keyId = process.env.KALSHI_DEMO_KEY_ID
  const privateKeyPem = process.env.KALSHI_DEMO_PRIVATE_KEY_PEM?.replace(/\\n/g, '\n')
  if (!keyId || !privateKeyPem) throw new Error('missing KALSHI_DEMO_KEY_ID / KALSHI_DEMO_PRIVATE_KEY_PEM in apps/executor/.env')
  return new KalshiClient({ baseUrl: KALSHI_DEMO_BASE_URL, keyId, privateKeyPem })
}

/** Capture raw order/portfolio responses so field names can be compared with the client's parsers. */
function captureVenueResponses(): Array<{ status: number; body: string }> {
  const captured: Array<{ status: number; body: string }> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await realFetch(input, init)
    if (String(input).includes('/portfolio/events/orders')) {
      captured.push({ status: response.status, body: (await response.clone().text()).slice(0, 700) })
    }
    return response
  }) as typeof fetch
  return captured
}

function bestLevel(levels: ReadonlyArray<{ 0: string; 1: string }> | undefined): { price: number; size: number } | null {
  let best: { price: number; size: number } | null = null
  for (const level of levels ?? []) {
    const price = Number(level[0])
    const size = Number(level[1])
    if (Number.isFinite(price) && Number.isFinite(size) && size > 0 && (!best || price > best.price)) best = { price, size }
  }
  return best
}

function topOfBook(book: KalshiOrderbook): { yesBid: number; bidSize: number; yesAsk: number; askSize: number } | null {
  const yesBid = bestLevel(book.orderbook_fp?.yes_dollars)
  const noBid = bestLevel(book.orderbook_fp?.no_dollars)
  if (!yesBid || !noBid) return null
  const yesAsk = Math.round((1 - noBid.price) * 10_000) / 10_000
  if (yesAsk <= yesBid.price) return null // crossed / transient
  return { yesBid: yesBid.price, bidSize: yesBid.size, yesAsk, askSize: noBid.size }
}

/** Most demo markets have empty books; page until enough live two-sided ones are found. */
async function listTwoSidedDemoMarkets(): Promise<KalshiMarket[]> {
  const found: KalshiMarket[] = []
  let cursor = ''
  for (let page = 0; page < 60 && found.length < 40; page++) {
    const response = await fetch(
      `${KALSHI_DEMO_BASE_URL}/markets?status=open&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    )
    const body = (await response.json()) as { markets?: KalshiMarket[]; cursor?: string }
    for (const m of body.markets ?? []) {
      if (m.market_type === 'binary' && Number(m.yes_bid_dollars) > 0 && Number(m.yes_ask_dollars) < 1) found.push(m)
    }
    if (!body.cursor || (body.markets ?? []).length === 0) break
    cursor = body.cursor
  }
  return found
}

async function pickMarket(): Promise<{ market: KalshiMarket; top: NonNullable<ReturnType<typeof topOfBook>> }> {
  const candidates = (await listTwoSidedDemoMarkets())
    .filter((m) => Number(m.yes_bid_dollars) >= 0.2 && Number(m.yes_ask_dollars) <= 0.8)
    .sort((a, b) => Number(b.volume_fp ?? 0) - Number(a.volume_fp ?? 0))
    .slice(0, 8)
  if (candidates.length === 0) throw new Error('no two-sided demo market found')
  // Keyless book reads, pinned to the DEMO host — nothing in this script may touch production.
  const demoReader = new KalshiClient({ baseUrl: KALSHI_DEMO_BASE_URL })
  const books = await Promise.all(candidates.map(async (market) => ({ market, book: await demoReader.getOrderbook(market.ticker) })))
  const scored = books
    .map((b) => ({ market: b.market, top: topOfBook(b.book) }))
    .filter((b): b is { market: KalshiMarket; top: NonNullable<ReturnType<typeof topOfBook>> } => b.top !== null)
    .sort((a, b) => Math.min(b.top.bidSize, b.top.askSize) - Math.min(a.top.bidSize, a.top.askSize))
  const picked = scored[0]
  if (!picked) throw new Error('no demo market with a live two-sided book')
  return picked
}

async function main(): Promise<void> {
  const client = loadDemoClient()
  const executorClients = { kalshi: client } as unknown as MicroArbLiveClients
  const captured = captureVenueResponses()
  const kFee = new KalshiPerContractFeeModel()
  const { market, top } = await pickMarket()
  const balanceBefore = (await client.getBalance()).balanceDollars
  console.log(`DEMO host ${KALSHI_DEMO_BASE_URL}`)
  console.log(`Market ${market.ticker} — "${market.title}" ${market.yes_sub_title ?? ''}`)
  console.log(`  YES bid ${top.yesBid} x${top.bidSize} · ask ${top.yesAsk} x${top.askSize}`)
  console.log(`  demo cash before: $${balanceBefore.toFixed(2)}`)

  const cases: Array<{ label: string; side: 'yes' | 'no'; priceDollars: number; expectFill: boolean }> = [
    { label: 'A. IOC buy YES crossing the spread (should fill)', side: 'yes', priceDollars: top.yesAsk, expectFill: true },
    { label: 'B. IOC buy NO crossing the spread (should fill)', side: 'no', priceDollars: Math.round((1 - top.yesBid) * 10_000) / 10_000, expectFill: true },
    { label: 'C. IOC buy YES well below the bid (should NOT fill)', side: 'yes', priceDollars: Math.max(0.01, Math.round((top.yesBid - 0.1) * 100) / 100), expectFill: false },
  ]

  let failures = 0
  for (const c of cases) {
    const clientOrderId = `srk-${randomUUID()}`
    const params = { ticker: market.ticker, action: 'buy' as const, side: c.side, type: 'limit' as const, count: COUNT, priceDollars: c.priceDollars, timeInForce: 'IOC' as const, clientOrderId }
    const minTsSec = Math.floor(Date.now() / 1000) - 5
    console.log(`\n===== ${c.label} =====`)
    console.log(`order ${JSON.stringify(params)}`)
    const settled = await Promise.allSettled([client.createOrder(params)])
    const raw = captured[captured.length - 1]
    console.log(`venue HTTP ${raw?.status}: ${raw?.body ?? '(no captured response)'}`)

    const happy = await resolveKalshiLeg(executorClients, params, c.side === 'yes' ? 'YES' : 'NO', settled[0]!, minTsSec, sleep, 0, kFee)
    console.log(`happy path      → status=${happy.status} filled=${happy.filledContracts} avg=${happy.avgContractPrice?.toFixed(4) ?? '—'} fee=$${(happy.feeUsd ?? 0).toFixed(4)} orderId=${happy.orderId ?? '—'}`)

    await sleep(1_500) // let the venue's reads catch up with the write
    const timedOut: PromiseSettledResult<Awaited<ReturnType<KalshiClient['createOrder']>>> = {
      status: 'rejected',
      reason: new Error('simulated: confirmation lost'),
    }
    const recovered = await resolveKalshiLeg(executorClients, params, c.side === 'yes' ? 'YES' : 'NO', timedOut, minTsSec, sleep, 0, kFee)
    console.log(`timeout recovery → status=${recovered.status} filled=${recovered.filledContracts} avg=${recovered.avgContractPrice?.toFixed(4) ?? '—'} fee=$${(recovered.feeUsd ?? 0).toFixed(4)} orderId=${recovered.orderId ?? '—'}${recovered.error ? ` (${recovered.error})` : ''}`)

    const orders = (await client.listOrders({ ticker: market.ticker })).filter((o) => o.client_order_id === clientOrderId)
    const fills = (await client.listFills({ ticker: market.ticker, minTs: minTsSec })).filter((f) => orders.some((o) => o.order_id === f.order_id))
    console.log(`venue reads: ${orders.length} order(s) with our client_order_id ${orders.map((o) => `${o.status}/${o.book_side ?? o.side}/${o.action}`).join(',')} · ${fills.length} fill(s) ${fills.map((f) => `${f.count_fp}@yes ${f.yes_price_dollars} fee ${f.fee_cost}`).join(', ')}`)

    const ok = happy.filledContracts === (c.expectFill ? COUNT : 0) && recovered.filledContracts === happy.filledContracts && recovered.status === happy.status
    if (!ok) failures += 1
    console.log(ok ? '✓ consistent' : '✗ MISMATCH — investigate before any live attempt')
  }

  const balanceAfter = (await client.getBalance()).balanceDollars
  const position = (await client.getPositions()).find((p) => p.ticker === market.ticker)
  console.log(`\ndemo cash after: $${balanceAfter.toFixed(2)} · position on ${market.ticker}: ${position ? `${position.positionContracts} ct` : 'none'}`)
  console.log(failures === 0 ? 'ALL CASES CONSISTENT' : `${failures} CASE(S) MISMATCHED`)
  process.exitCode = failures === 0 ? 0 : 2
}

main().catch((error) => {
  console.error('Error:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
