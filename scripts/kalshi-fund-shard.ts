/**
 * Fund a Kalshi exchange index ("shard") by moving cash within the account.
 * Why: Kalshi routes markets to shards (market payload `exchange_index`) and does NOT
 * auto-fund API orders — orders reject `insufficient_shard_balance` (live 2026-12-23;
 * KXBTCD BTC dailies trade on index 2 while new accounts land on index 0).
 *
 *   npx tsx scripts/kalshi-fund-shard.ts --index 2 --usd 7 --yes
 *
 * Refuses to run without --yes. Prints the per-shard balance breakdown before AND after;
 * moves nothing else. Funds come from the account's unallocated balance.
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

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const index = Number(arg('index'))
const usd = Number(arg('usd'))
if (!Number.isInteger(index) || index < 0) throw new Error('usage: --index <non-negative integer> --usd <dollars> --yes')
if (!Number.isFinite(usd) || usd <= 0) throw new Error('usage: --index <n> --usd <positive dollars> --yes')
if (!process.argv.includes('--yes')) throw new Error('refusing to move funds without --yes')

const pem = process.env.KALSHI_PRIVATE_KEY_PEM!.replace(/^(["'])([\s\S]*)\1$/, '$2').replace(/\\n/g, '\n')
const k = new KalshiClient({ keyId: process.env.KALSHI_KEY_ID!, privateKeyPem: pem })

const printBreakdown = (label: string, b: Awaited<ReturnType<KalshiClient['getBalance']>>): void => {
  const rows = (b.balanceBreakdown ?? [])
    .map((r) => `index ${r.exchangeIndex}: $${r.balanceDollars.toFixed(4)}`)
    .join('  ·  ')
  console.log(`${label}: total $${b.balanceDollars.toFixed(4)}  (${rows || 'no breakdown reported'})`)
}

const before = await k.getBalance()
printBreakdown('BEFORE', before)

const result = await k.transferToExchangeIndex({ exchangeIndex: index, amountDollars: usd })
console.log(`transfer OK: $${result.amountDollars.toFixed(2)} → exchange_index ${result.exchangeIndex}`)

const after = await k.getBalance()
printBreakdown('AFTER ', after)
