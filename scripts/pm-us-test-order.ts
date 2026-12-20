import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PolymarketUsFeeModel, feeForOrder, type OutcomeSide } from '@spreadradar/domain'
import {
  PolymarketUsClient,
  pmUsCredentialsFromEnv,
  type PmUsOrder,
  type PmUsOrderPreviewRequest,
  type PmUsOrderResponse,
} from '@spreadradar/polymarket-us-client'
import {
  pmUsBuyingPowerUsd,
  pmUsPositionBaseline,
  resolvePmUsLeg,
  type MicroArbLiveClients,
} from '../apps/executor/src/micro-arb/live.js'

/**
 * One-shot Polymarket US live-order validation.
 *
 * Operator authorization (2026-12-20): a SINGLE tiny (~$1) order, to prove the account and
 * the order path work before any two-legged arbitrage attempt.
 *
 *   npx tsx scripts/pm-us-test-order.ts preview   --slug rdc-usfed-fomc-2027-01-27-hike25 --buy NO --limit 0.19 --quantity 5
 *   npx tsx scripts/pm-us-test-order.ts place     --slug rdc-usfed-fomc-2027-01-27-hike25 --buy NO --limit 0.19 --quantity 5 --confirm
 *   npx tsx scripts/pm-us-test-order.ts reconcile --slug rdc-usfed-fomc-2027-01-27-hike25 --buy NO --limit 0.19 --quantity 5 --order-id <id>
 *
 * Deliberately reuses the live executor's own order shape (plan.ts) and fill reconciliation
 * (`resolvePmUsLeg`), so what is validated here is the real arbitrage path.
 *
 * Safety: `place` is refused without --confirm, is capped at 5 shares / $1.50 notional, and
 * refuses to run twice in one day (one-order lock, read from the append-only ledger below).
 * The order is never retried; an ambiguous result is reconciled from venue reads only
 * (`reconcile` sends no order).
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LEDGER = path.join(ROOT, 'apps', 'executor', 'logs', 'pm-us-test-order.jsonl')
const MAX_QUANTITY = 5
const MAX_NOTIONAL_USD = 1.5

interface CliArgs {
  command: string
  slug?: string
  outcome: OutcomeSide
  limit?: number
  quantity?: number
  orderId?: string
  confirm: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const [command = 'preview', ...rest] = argv
  const flags = new Map<string, string | boolean>()
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!
    if (!token.startsWith('--')) throw new Error(`unexpected argument: ${token}`)
    const key = token.slice(2)
    const next = rest[i + 1]
    if (next === undefined || next.startsWith('--')) flags.set(key, true)
    else {
      flags.set(key, next)
      i++
    }
  }
  const outcome = String(flags.get('buy') ?? 'NO').toUpperCase()
  if (outcome !== 'YES' && outcome !== 'NO') throw new Error('--buy must be YES or NO')
  return {
    command,
    slug: flags.get('slug') as string | undefined,
    outcome: outcome as OutcomeSide,
    limit: flags.has('limit') ? Number(flags.get('limit')) : undefined,
    quantity: flags.has('quantity') ? Number(flags.get('quantity')) : undefined,
    orderId: flags.get('order-id') as string | undefined,
    confirm: flags.get('confirm') === true,
  }
}

const round2 = (value: number): number => Math.round(value * 100) / 100
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const usd = (value: number): string => `$${value.toFixed(4)}`

/** Same payload construction as `planMicroArb` (plan.ts): price.value is ALWAYS the YES-side price. */
function buildOrder(slug: string, outcome: OutcomeSide, limit: number, quantity: number): PmUsOrderPreviewRequest {
  const contractLimit = round2(limit)
  const yesPrice = outcome === 'YES' ? contractLimit : round2(1 - contractLimit)
  if (yesPrice < 0.01 || yesPrice > 0.99) throw new Error(`YES-side price ${yesPrice} outside (0.01, 0.99)`)
  return {
    marketSlug: slug,
    type: 'ORDER_TYPE_LIMIT',
    price: { value: yesPrice.toFixed(4), currency: 'USD' },
    quantity,
    tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL',
    intent: outcome === 'YES' ? 'ORDER_INTENT_BUY_LONG' : 'ORDER_INTENT_BUY_SHORT',
    manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
  }
}

async function append(record: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(LEDGER), { recursive: true })
  await appendFile(LEDGER, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, 'utf8')
}

/** The one-order lock: has a `place` already been sent today (UTC)? */
async function placeAlreadySentToday(): Promise<string | null> {
  if (!existsSync(LEDGER)) return null
  const today = new Date().toISOString().slice(0, 10)
  for (const line of (await readFile(LEDGER, 'utf8')).split('\n')) {
    if (!line.trim()) continue
    const record = JSON.parse(line) as { kind?: string; ts?: string }
    if (record.kind === 'pm_us_test_place_intent' && String(record.ts).slice(0, 10) === today) return String(record.ts)
  }
  return null
}

function loadClient(): PolymarketUsClient {
  const envPath = path.join(ROOT, 'apps', 'executor', '.env')
  if (existsSync(envPath)) process.loadEnvFile(envPath)
  const credentials = pmUsCredentialsFromEnv()
  if (!credentials) throw new Error('missing POLYMARKET_US_KEY_ID / POLYMARKET_US_SECRET_KEY in apps/executor/.env')
  return new PolymarketUsClient({ credentials })
}

async function readTopOfBook(client: PolymarketUsClient, slug: string) {
  const book = await client.getMarketBook(slug)
  const px = (l: { px: { value: string }; qty: string }) => ({ px: Number(l.px.value), qty: Number(l.qty) })
  const bids = (book.bids ?? []).map(px).sort((a, b) => b.px - a.px)
  const asks = (book.offers ?? []).map(px).sort((a, b) => a.px - b.px)
  return { bids, asks, state: book.state }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.command === 'help') {
    console.log('commands: preview | place | reconcile   flags: --slug --buy YES|NO --limit <contract limit> --quantity <shares> [--order-id <id>] [--confirm]')
    return
  }
  if (args.command !== 'preview' && args.command !== 'place' && args.command !== 'reconcile') {
    throw new Error('unknown command (expected preview, place or reconcile)')
  }
  if (!args.slug) throw new Error('--slug is required')
  const slug = args.slug

  const client = loadClient()
  // `resolvePmUsLeg` takes the executor's client bundle; only the Polymarket US half is used here.
  const executorClients = { polymarketUs: client } as unknown as MicroArbLiveClients
  const [book, balances, positions, openOrders] = await Promise.all([
    readTopOfBook(client, slug),
    client.getBalances(),
    client.getPortfolioPositions(),
    client.getOpenOrders(),
  ])
  const buyingPowerBefore = pmUsBuyingPowerUsd(balances)
  const baseline = pmUsPositionBaseline(positions, slug)
  const fmt = (levels: Array<{ px: number; qty: number }>) =>
    levels.length ? levels.map((l) => `${l.px.toFixed(4)}x${l.qty}`).join('  ') : '(empty)'
  console.log(`Market ${slug} · state ${book.state}`)
  console.log(`  YES bids: ${fmt(book.bids.slice(0, 3))}`)
  console.log(`  YES asks: ${fmt(book.asks.slice(0, 3))}`)
  console.log(
    `Account · buying power ${usd(buyingPowerBefore)} · position now: bought ${baseline.qtyBought} / sold ${baseline.qtySold} · open orders ${(openOrders.orders ?? []).length}`,
  )
  if ((openOrders.orders ?? []).some((o) => o.marketSlug === slug)) {
    throw new Error(`an order is already open on ${slug} — refusing to add a test order on top of it`)
  }

  // Default limit: cross the spread by 1¢ on the chosen outcome.
  const yesBid = book.bids[0]?.px
  const yesAsk = book.asks[0]?.px
  const askForOutcome = args.outcome === 'YES' ? yesAsk : yesBid !== undefined ? round2(1 - yesBid) : undefined
  const limit = args.limit ?? (askForOutcome !== undefined ? round2(askForOutcome + 0.01) : undefined)
  const quantity = args.quantity ?? 5
  if (limit === undefined) throw new Error('book has no quote for that outcome; pass --limit explicitly')
  console.log(`\nOrder · buy ${args.outcome} ${quantity} sh @ ≤${usd(limit)} per share (immediate-or-cancel)`)

  const order = buildOrder(slug, args.outcome, limit, quantity)
  const notional = round2(quantity * limit)
  const promoFee = feeForOrder(new PolymarketUsFeeModel('api_promo'), args.outcome, limit, quantity)
  const baseFee = feeForOrder(new PolymarketUsFeeModel('api_base'), args.outcome, limit, quantity)
  console.log(`  payload ${JSON.stringify(order)}`)
  console.log(
    `  worst-case spend ${usd(notional)} + modelled fee ${usd(promoFee)} (promo) / ${usd(baseFee)} (post-promo) = ${usd(notional + promoFee)}`,
  )

  if (args.command === 'reconcile') {
    // Read-only: rebuild the executor's view of an order that was already placed.
    if (!args.orderId) throw new Error('--order-id is required for reconcile')
    const settled: PromiseSettledResult<PmUsOrderResponse> = {
      status: 'fulfilled',
      value: { id: args.orderId, executions: [] },
    }
    await report(client, executorClients, order, args, baseline, buyingPowerBefore, settled, `reconcile:${args.orderId}`)
    return
  }

  // Non-executing exchange validation — always run, for preview AND as the gate before place.
  const preview = await client.previewOrder(order)
  console.log(`\nNon-executing preview response (order block):`)
  const po: PmUsOrder | undefined = preview.order
  console.log(
    JSON.stringify(
      {
        state: po?.state,
        side: po?.side,
        action: po?.action,
        intent: po?.intent,
        outcomeSide: po?.outcomeSide,
        outcome: po?.marketMetadata?.outcome,
        subject: po?.marketMetadata?.subject?.name,
        price: po?.price?.value,
        quantity: po?.quantity,
        estimatedCommission: po?.estimatedCommission,
      },
      null,
      1,
    ),
  )
  const rejected = (preview.executions ?? []).find((e) => e.orderRejectReason)
  if (rejected) throw new Error(`exchange preview REJECTED the order: ${rejected.orderRejectReason} — not placing`)

  if (args.command === 'preview') {
    console.log('\nPREVIEW ONLY — zero orders placed.')
    return
  }

  // ---------------- place (the one authorized live order) ----------------
  if (!args.confirm) throw new Error('refusing to place an order without --confirm (run preview first)')
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw new Error(`--quantity must be an integer in 1..${MAX_QUANTITY}`)
  }
  if (notional > MAX_NOTIONAL_USD) throw new Error(`notional ${usd(notional)} exceeds the ${usd(MAX_NOTIONAL_USD)} test cap`)
  if (args.limit === undefined || args.quantity === undefined) {
    throw new Error('place requires explicit --limit and --quantity (no defaults on a live order)')
  }
  const already = await placeAlreadySentToday()
  if (already) throw new Error(`the single authorized test order was already sent today at ${already} — refusing to send another`)
  if (buyingPowerBefore + 1e-9 < notional) throw new Error('insufficient buying power for the test order')

  const idempotencyKey = `srp-test-${new Date().toISOString().slice(0, 10)}-${slug}-${order.intent}-${quantity}-${order.price.value}`
  await append({ kind: 'pm_us_test_place_intent', slug, order, idempotencyKey, baseline, buyingPowerUsd: buyingPowerBefore })

  console.log(`\nPlacing ONE live order (idempotency key ${idempotencyKey}) …`)
  const settled = await Promise.allSettled([client.placeOrder(order, idempotencyKey)])
  console.log(`Raw place response: ${JSON.stringify(settled[0]!.status === 'fulfilled' ? settled[0]!.value : String(settled[0]!.reason?.message ?? settled[0]!.reason))}`)
  await report(client, executorClients, order, args, baseline, buyingPowerBefore, settled[0]!, idempotencyKey)
}

/** The live executor's own reconciliation + venue reads. Sends no order. */
async function report(
  client: PolymarketUsClient,
  executorClients: MicroArbLiveClients,
  order: PmUsOrderPreviewRequest,
  args: CliArgs,
  baseline: { qtyBought: number; qtySold: number },
  buyingPowerBefore: number,
  settled: PromiseSettledResult<PmUsOrderResponse>,
  idempotencyKey: string,
): Promise<void> {
  const leg = await resolvePmUsLeg(
    executorClients,
    order,
    args.outcome,
    baseline,
    settled,
    sleep,
    1_500,
    new PolymarketUsFeeModel('api_promo'),
  )
  await sleep(2_000)
  const [venueOrder, positionsAfter, balancesAfter, openAfter] = await Promise.all([
    leg.orderId ? client.getOrder(leg.orderId) : Promise.resolve(null),
    client.getPortfolioPositions(),
    client.getBalances(),
    client.getOpenOrders(),
  ])
  const after = pmUsPositionBaseline(positionsAfter, order.marketSlug)
  const row = positionsAfter.positions?.[order.marketSlug]
  const buyingPowerAfter = pmUsBuyingPowerUsd(balancesAfter)
  const balRow = balancesAfter.balances?.[0]
  const feeCollected = Number(venueOrder?.commissionNotionalTotalCollected?.value ?? Number.NaN)
  const isBuyLong = order.intent === 'ORDER_INTENT_BUY_LONG' || order.intent === 'ORDER_INTENT_SELL_SHORT'
  const bucket = isBuyLong ? 'qtyBought' : 'qtySold'
  const moved = after[bucket] - baseline[bucket]
  const otherBucket = isBuyLong ? 'qtySold' : 'qtyBought'
  const otherMoved = after[otherBucket] - baseline[otherBucket]

  console.log(`\n================ RESULT ================`)
  console.log(
    `Executor reconciliation: status=${leg.status} filled=${leg.filledContracts} avgContractPrice=${leg.avgContractPrice ?? '—'} modelledFee=${usd(leg.feeUsd ?? 0)} orderId=${leg.orderId ?? '—'}${leg.error ? `\n  error: ${leg.error}` : ''}`,
  )
  if (venueOrder) {
    console.log(
      `Venue order: state=${venueOrder.state} cumQuantity=${venueOrder.cumQuantity} YES-side avgPx=${venueOrder.avgPx?.value} fee collected=${usd(feeCollected)} (modelled promo fee for this fill: ${usd(leg.feeUsd ?? 0)})`,
    )
  }
  console.log(
    `Position ${order.marketSlug}: bought ${baseline.qtyBought} → ${after.qtyBought} (Δ ${otherMoved >= 0 && !isBuyLong ? moved.toFixed(2) : (after.qtyBought - baseline.qtyBought).toFixed(2)}) · sold ${baseline.qtySold} → ${after.qtySold} (Δ ${(after.qtySold - baseline.qtySold).toFixed(2)}) · netPosition ${row?.netPosition ?? '—'}`,
  )
  console.log(
    `Bucket check: ${order.intent} moved ${bucket} by ${moved.toFixed(2)} (other bucket by ${otherMoved.toFixed(2)}) → ${Math.abs(moved - leg.filledContracts) < 1e-6 ? 'executor bucket assumption HOLDS' : 'MISMATCH — executor must key this intent off the other bucket'}`,
  )
  console.log(
    `Buying power ${usd(buyingPowerBefore)} → ${usd(buyingPowerAfter)} (Δ ${usd(buyingPowerAfter - buyingPowerBefore)}) · currentBalance ${balRow?.currentBalance} · marginRequirement ${balRow?.marginRequirement} · open orders on slug: ${(openAfter.orders ?? []).filter((o) => o.marketSlug === order.marketSlug).length}`,
  )
  console.log(`Raw position row:`)
  console.log(JSON.stringify(row ?? null, null, 1).slice(0, 1600))

  await append({
    kind: 'pm_us_test_place_result',
    via: idempotencyKey.startsWith('reconcile:') ? 'reconcile' : 'place',
    slug: order.marketSlug,
    order,
    idempotencyKey: idempotencyKey.startsWith('reconcile:') ? undefined : idempotencyKey,
    leg,
    venueOrder,
    feeCollectedUsd: Number.isFinite(feeCollected) ? feeCollected : null,
    modelledPromoFeeUsd: leg.feeUsd ?? null,
    positionBefore: baseline,
    positionAfter: after,
    netPosition: row?.netPosition ?? null,
    bucket,
    buyingPowerBefore,
    buyingPowerAfter,
    currentBalanceAfter: balRow?.currentBalance ?? null,
    marginRequirementAfter: balRow?.marginRequirement ?? null,
    openOrdersAfter: (openAfter.orders ?? []).length,
  })
  process.exitCode = leg.status === 'unknown' ? 2 : 0
}

main().catch((error) => {
  console.error('Error:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
