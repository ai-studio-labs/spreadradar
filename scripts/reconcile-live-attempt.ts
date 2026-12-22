/**
 * Read-only live-attempt reconciliation (GETs only — never places or cancels).
 *
 * After a live micro-arb window, verify what actually happened at the venues:
 *   - PM US: order state for the placed id, buying power, position on the market slug
 *   - Kalshi: cash balance, open order by client_order_id, position on the ticker
 *
 *   npx tsx scripts/reconcile-live-attempt.ts \
 *     --pm-order EG1MHZ3017DJ --pm-slug cpc-btc-above-day-2026-12-22-47000 \
 *     --kalshi-client-order srk-<attemptId> --kalshi-ticker KXBTCD-26DEC2217-T46999.99
 *
 * Credentials come from apps/executor/.env, parsed explicitly here — this script
 * never chdirs and never invokes the runner/executor code paths.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KalshiClient } from '@spreadradar/kalshi-client'
import { PolymarketUsClient, pmUsCredentialsFromEnv } from '@spreadradar/polymarket-us-client'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function loadEnvFile(file: string): void {
  const text = readFileSync(file, 'utf8')
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (!m || line.trimStart().startsWith('#')) continue
    let value = m[2]!
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
    if (process.env[m[1]!] === undefined) process.env[m[1]!] = value
  }
}

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

loadEnvFile(path.join(ROOT, 'apps/executor/.env'))

const pmOrderId = arg('pm-order')
const pmSlug = arg('pm-slug')
const kalshiClientOrder = arg('kalshi-client-order')
const kalshiTicker = arg('kalshi-ticker')

const pmCreds = pmUsCredentialsFromEnv()
if (!pmCreds) throw new Error('POLYMARKET_US_KEY_ID / POLYMARKET_US_SECRET_KEY not found in apps/executor/.env')
const pm = new PolymarketUsClient({ credentials: pmCreds })
const kalshiKeyId = process.env.KALSHI_KEY_ID
const kalshiPem = process.env.KALSHI_PRIVATE_KEY_PEM?.replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/\\n/g, '\n')
if (!kalshiKeyId || !kalshiPem) throw new Error('KALSHI_KEY_ID / KALSHI_PRIVATE_KEY_PEM not found in apps/executor/.env')
const k = new KalshiClient({ keyId: kalshiKeyId, privateKeyPem: kalshiPem })

const out: Record<string, unknown> = {}

if (pmOrderId) {
  try {
    const o = await pm.getOrder(pmOrderId)
    out.pmOrder = {
      id: o.id,
      state: o.state,
      marketSlug: o.marketSlug,
      side: o.side,
      quantity: o.quantity,
      cumQuantity: o.cumQuantity,
      avgPx: o.avgPx,
      commissionNotionalTotalCollected: o.commissionNotionalTotalCollected,
      createTime: o.createTime,
      transactionTime: o.transactionTime,
    }
  } catch (e) {
    out.pmOrder = { error: e instanceof Error ? e.message : String(e) }
  }
}

const [pmBalances, pmPositions, kBal, kPositions, fillsSinceWindow] = await Promise.all([
  pm.getBalances(),
  pm.getPortfolioPositions(),
  k.getBalance(),
  k.getPositions(),
  k.listFills({ minTs: 1769032900 }),
])

out.kalshiOrdersByStatus = {}
if (kalshiTicker) {
  for (const status of ['active', 'canceled', 'pending', 'processing', 'settled']) {
    const orders = await k.listOrders({ ticker: kalshiTicker, status })
    const mine = orders.filter((o) => String(o.client_order_id).startsWith('srk-'))
    ;(out.kalshiOrdersByStatus as Record<string, unknown>)[status] = {
      total: orders.length,
      ours: mine.map((o) => ({ orderId: o.order_id, clientOrderId: o.client_order_id, status: o.status })),
    }
  }
}
out.kalshiFillsOnTickerSinceWindow = kalshiTicker
  ? fillsSinceWindow.filter((f) => String((f as { ticker?: string }).ticker) === kalshiTicker)
  : 'specify --kalshi-ticker'

out.pmBuyingPower = pmBalances
out.pmPositionOnSlug = pmSlug ? (pmPositions.positions?.[pmSlug] ?? null) : 'specify --pm-slug'
out.kalshiBalanceDollars = kBal.balanceDollars
out.kalshiPositionOnTicker = kalshiTicker
  ? kPositions.filter((p) => (p as { ticker?: string }).ticker === kalshiTicker)
  : 'specify --kalshi-ticker'
if (kalshiClientOrder) {
  out.soughtKalshiClientOrder = kalshiClientOrder
}

console.log(JSON.stringify(out, null, 2))
