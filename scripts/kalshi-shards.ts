/**
 * Read-only Kalshi "exchange index / shard" discovery (2026-12-23).
 * Background: the live trader's Kalshi leg was rejected with
 *   insufficient_shard_balance — "This account has no balance on the exchange index
 *   (shard) this market trades on… transfer funds with POST /portfolio/intra_exchange_instance"
 * This probe lists candidate instance endpoints and inspects the market object for
 * shard hints. GETs only — never transfers.
 *
 *   npx tsx scripts/kalshi-shards.ts [--ticker KXBTCD-23DEC2517-T46749.99]
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KalshiClient } from '@spreadradar/kalshi-client'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const env = readFileSync(path.join(ROOT, 'apps/executor/.env'), 'utf8')
for (const line of env.split('\n')) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
  if (!m || line.trimStart().startsWith('#')) continue
  let v = m[2]!
  if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1)
  if (process.env[m[1]!] === undefined) process.env[m[1]!] = v
}
const pem = process.env.KALSHI_PRIVATE_KEY_PEM!.replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/\\n/g, '\n')
const k = new KalshiClient({ keyId: process.env.KALSHI_KEY_ID!, privateKeyPem: pem })

const tickerIdx = process.argv.indexOf('--ticker')
const ticker = tickerIdx >= 0 ? process.argv[tickerIdx + 1]! : 'KXBTCD-23DEC2517-T46749.99'

// Probe candidate read endpoints; report status + body shape for each.
const candidates = [
  '/portfolio/intra_exchange_instances',
  '/portfolio/intra_exchange_instance',
  '/portfolio/exchange_instances',
  '/portfolio/exchange-instances',
  '/portfolio/balance',
]
for (const p of candidates) {
  try {
    const body = await (k as any).request('GET', `https://api.elections.kalshi.com/trade-api/v2${p}`)
    console.log(`GET ${p} -> OK`)
    console.log(JSON.stringify(body).slice(0, 1200))
  } catch (e) {
    console.log(`GET ${p} -> ${e instanceof Error ? e.message.slice(0, 160) : e}`)
  }
  console.log('---')
}

try {
  const m = await k.getMarket(ticker)
  const shardish = Object.fromEntries(
    Object.entries(m as Record<string, unknown>).filter(([key]) =>
      /instance|shard|index|exchange/i.test(key),
    ),
  )
  console.log(`market ${ticker} shard-ish fields:`, JSON.stringify(shardish, null, 2))
  console.log('market status/series:', (m as any).status, (m as any).series_ticker, (m as any).event_ticker)
} catch (e) {
  console.log(`getMarket ${ticker} -> ${e instanceof Error ? e.message.slice(0, 200) : e}`)
}
