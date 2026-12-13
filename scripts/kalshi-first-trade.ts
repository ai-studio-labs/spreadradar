import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KalshiClient,
  KALSHI_DEMO_BASE_URL,
  KALSHI_PROD_BASE_URL,
} from '@spreadradar/kalshi-client'

/**
 * Standalone first-trade CLI — deliberately independent of apps/executor.
 *
 *   npx tsx scripts/kalshi-first-trade.ts preview --ticker KXNBAGAME-26DEC12NYKMIA-NYK --side YES --price 0.46 --count 5
 *   npx tsx scripts/kalshi-first-trade.ts place   --ticker KXNBAGAME-26DEC12NYKMIA-NYK --side YES --price 0.46 --count 5 --confirm
 *   npx tsx scripts/kalshi-first-trade.ts cancel  --ticker KXNBAGAME-26DEC12NYKMIA-NYK --order-id <id>
 *
 * Defaults to --env demo (fake money). Pass --env prod for real money.
 * Hard caps on place: 1..20 contracts, price 0.02..0.98, notional <= $10.00, --confirm required.
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAX_CONTRACTS = 20
const MAX_NOTIONAL_USD = 10

interface CliArgs {
  command: string
  ticker?: string
  action: 'buy' | 'sell'
  side: 'YES' | 'NO'
  price?: number
  count?: number
  env: 'demo' | 'prod'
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
    if (next === undefined || next.startsWith('--')) {
      flags.set(key, true)
    } else {
      flags.set(key, next)
      i++
    }
  }
  const side = String(flags.get('side') ?? 'YES').toUpperCase()
  if (side !== 'YES' && side !== 'NO') throw new Error('--side must be YES or NO')
  const action = String(flags.get('action') ?? 'buy').toLowerCase()
  if (action !== 'buy' && action !== 'sell') throw new Error('--action must be buy or sell')
  const env = String(flags.get('env') ?? 'demo')
  if (env !== 'demo' && env !== 'prod') throw new Error('--env must be demo or prod')
  return {
    command,
    ticker: flags.get('ticker') as string | undefined,
    action,
    side,
    price: flags.has('price') ? Number(flags.get('price')) : undefined,
    count: flags.has('count') ? Number(flags.get('count')) : undefined,
    env,
    orderId: flags.get('order-id') as string | undefined,
    confirm: flags.get('confirm') === true,
  }
}

function requireTicker(args: CliArgs): string {
  if (!args.ticker) throw new Error('--ticker is required')
  return args.ticker
}

function loadClient(env: 'demo' | 'prod', requireAuth: boolean): KalshiClient {
  const envPath = path.join(ROOT, 'apps', 'executor', '.env')
  if (existsSync(envPath)) process.loadEnvFile(envPath)

  const prefix = env === 'demo' ? 'KALSHI_DEMO_' : 'KALSHI_'
  const keyId = process.env[`${prefix}KEY_ID`]
  const privateKeyPem = process.env[`${prefix}PRIVATE_KEY_PEM`]?.replace(/\\n/g, '\n')
  if (requireAuth && (!keyId || !privateKeyPem)) {
    throw new Error(
      env === 'demo'
        ? 'missing KALSHI_DEMO_KEY_ID / KALSHI_DEMO_PRIVATE_KEY_PEM in apps/executor/.env'
        : 'missing KALSHI_KEY_ID / KALSHI_PRIVATE_KEY_PEM in apps/executor/.env (create a prod key at https://kalshi.com/account/profile)',
    )
  }
  return new KalshiClient({
    baseUrl: env === 'demo' ? KALSHI_DEMO_BASE_URL : KALSHI_PROD_BASE_URL,
    keyId,
    privateKeyPem,
  })
}

/** Kalshi fee schedule (verified 2026-12-10): ceil_to_cent(rate * C * P * (1 - P)) per order. */
function orderFeeDollars(count: number, price: number, isTaker: boolean): number {
  const rate = isTaker ? 0.07 : 0.0175
  return Math.ceil(rate * count * price * (1 - price) * 100 - 1e-9) / 100
}

function bestLevel(levels: ReadonlyArray<{ 0: string; 1: string }> | undefined): { price: number; size: number } | null {
  if (!levels || levels.length === 0) return null
  let best: { price: number; size: number } | null = null
  for (const level of levels) {
    const price = Number(level[0])
    const size = Number(level[1])
    if (!best || price > best.price) best = { price, size }
  }
  return best
}

async function printPreview(client: KalshiClient, args: CliArgs, ticker: string): Promise<void> {
  const [market, book] = await Promise.all([client.getMarket(ticker), client.getOrderbook(ticker)])
  const yesBid = bestLevel(book.orderbook_fp?.yes_dollars)
  const noBid = bestLevel(book.orderbook_fp?.no_dollars)
  const yesAsk = noBid ? { price: Math.round((1 - noBid.price) * 10000) / 10000, size: noBid.size } : null
  const noAsk = yesBid ? { price: Math.round((1 - yesBid.price) * 10000) / 10000, size: yesBid.size } : null

  console.log(`\nMarket:  ${market.title ?? market.ticker}`)
  console.log(`Ticker:  ${market.ticker} (${args.env.toUpperCase()})`)
  console.log(`YES:     bid ${yesBid?.price.toFixed(2) ?? '—'} (${yesBid?.size ?? 0} ct) / ask ${yesAsk?.price.toFixed(2) ?? '—'} (${yesAsk?.size ?? 0} ct)`)
  console.log(`NO:      bid ${noBid?.price.toFixed(2) ?? '—'} (${noBid?.size ?? 0} ct) / ask ${noAsk?.price.toFixed(2) ?? '—'} (${noAsk?.size ?? 0} ct)`)

  if (args.price !== undefined && args.count !== undefined) {
    const ask = args.side === 'YES' ? yesAsk : noAsk
    const bid = args.side === 'YES' ? yesBid : noBid
    const isTaker = args.action === 'buy'
      ? ask !== null && args.price >= ask.price
      : bid !== null && args.price <= bid.price
    const notional = args.count * args.price
    const fee = orderFeeDollars(args.count, args.price, isTaker)
    console.log(`\nOrder:   ${args.action.toUpperCase()} ${args.count} ${args.side} @ $${args.price.toFixed(2)} limit`)
    console.log(`Style:   ${isTaker ? 'TAKER (crosses the spread immediately)' : 'MAKER (rests on the book until matched)'}`)
    if (args.action === 'buy') {
      const payout = args.count * 1
      console.log(`Cost:    $${notional.toFixed(2)} + $${fee.toFixed(2)} fee = $${(notional + fee).toFixed(2)} total debit`)
      console.log(`Payout:  $${payout.toFixed(2)} if ${args.side} wins → ${payout - notional - fee >= 0 ? '+' : ''}$${(payout - notional - fee).toFixed(2)} net`)
      console.log(`Max loss: $${(notional + fee).toFixed(2)} if ${args.side} loses`)
    } else {
      console.log(`Proceeds: $${notional.toFixed(2)} − $${fee.toFixed(2)} fee = $${(notional - fee).toFixed(2)} net credit`)
    }
  }

  if (process.env[args.env === 'demo' ? 'KALSHI_DEMO_KEY_ID' : 'KALSHI_KEY_ID']) {
    const authed = loadClient(args.env, true)
    const [balance, positions, orders] = await Promise.all([
      authed.getBalance(),
      authed.getPositions(),
      authed.listOrders({ ticker }),
    ])
    const pos = positions.find((p) => p.ticker === ticker)
    console.log(`\nAccount: cash balance $${balance.balanceDollars.toFixed(2)}`)
    console.log(`Position on ${ticker}: ${pos ? `${pos.positionContracts} ct ($${pos.exposureDollars.toFixed(2)} exposure)` : 'none'}`)
    if (orders.length > 0) {
      console.log(`Open orders on ${ticker}: ${orders.map((o) => `${o.order_id} (${o.status})`).join(', ')}`)
    }
  }
  console.log('')
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const ticker = args.command === 'help' ? '' : requireTicker(args)

  if (args.command === 'preview') {
    await printPreview(loadClient(args.env, false), args, ticker)
    return
  }

  if (args.command === 'place') {
    if (!args.confirm) throw new Error('refusing to place an order without --confirm (run preview first)')
    const count = args.count
    const price = args.price
    if (count === undefined || !Number.isInteger(count) || count < 1 || count > MAX_CONTRACTS) {
      throw new Error(`--count must be an integer between 1 and ${MAX_CONTRACTS}`)
    }
    if (price === undefined || price < 0.02 || price > 0.98) {
      throw new Error('--price must be between 0.02 and 0.98')
    }
    if (count * price > MAX_NOTIONAL_USD) {
      throw new Error(`notional $${(count * price).toFixed(2)} exceeds the $${MAX_NOTIONAL_USD} first-trade cap`)
    }
    const client = loadClient(args.env, true)
    await printPreview(client, args, ticker)

    const priceMicro = Math.round(price * 10000)
    const clientOrderId = `srx-first-${args.env}-${args.action}-${ticker}-${args.side}-${priceMicro}`.slice(0, 64)
    const placed = await client.createOrder({
      ticker,
      action: args.action,
      side: args.side.toLowerCase() as 'yes' | 'no',
      type: 'limit',
      count,
      priceDollars: price,
      timeInForce: 'GTC',
      clientOrderId,
    })
    console.log('ORDER ACCEPTED:')
    console.log(`  orderId:        ${placed.orderId}`)
    console.log(`  clientOrderId:  ${placed.clientOrderId}`)
    console.log(`  filled now:     ${placed.fillCount} ct @ avg $${placed.averageFillPriceDollars?.toFixed(4) ?? '—'}`)
    console.log(`  resting:        ${placed.remainingCount} ct`)

    if (placed.fillCount > 0) {
      const fills = await client.listFills({ orderId: placed.orderId })
      const expectedBookSide = (args.action === 'buy') === (args.side === 'YES') ? 'bid' : 'ask'
      // V2 single-book YES API: buy YES / sell NO both arrive as book_side='bid';
      // buy NO / sell YES both arrive as book_side='ask'. book_side is canonical.
      const mismatched = fills.filter((f) => f.book_side !== undefined && f.book_side !== expectedBookSide)
      const totalFees = fills.reduce((sum, f) => sum + Number(f.fee_cost ?? 0), 0)
      if (mismatched.length > 0) {
        console.error(`\n🚨 FILL MISMATCH: requested ${args.action.toUpperCase()} ${args.side} (${expectedBookSide}) but venue fill says ${mismatched.map((f) => `${f.action} ${f.outcome_side} (${f.book_side})`).join(', ')} — CHECK POSITION NOW!`)
        process.exitCode = 2
      } else {
        console.log(`  verified:       all ${fills.length} fill(s) match ${args.action.toUpperCase()} ${args.side} (${expectedBookSide}), total fees $${totalFees.toFixed(4)}`)
      }
      await new Promise((resolve) => setTimeout(resolve, 1200))
      try {
        const after = await client.getBalance()
        console.log(`  cash balance:   $${after.balanceDollars.toFixed(2)}`)
      } catch {
        console.log('  cash balance:   (rate-limited on immediate read — check with preview)')
      }
    }
    if (placed.remainingCount > 0) {
      console.log(`\nTo cancel the unfilled remainder:\n  npx tsx scripts/kalshi-first-trade.ts cancel --env ${args.env} --ticker ${ticker} --order-id ${placed.orderId}`)
    }
    return
  }

  if (args.command === 'cancel') {
    if (!args.orderId) throw new Error('--order-id is required')
    const cancelled = await loadClient(args.env, true).cancelOrder(args.orderId, { marketTicker: ticker })
    console.log(`Cancelled ${cancelled.orderId}: ${cancelled.reducedBy} ct canceled`)
    return
  }

  throw new Error('unknown command (expected preview, place, or cancel)')
}

main().catch((error) => {
  console.error('Error:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
