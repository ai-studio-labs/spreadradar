#!/usr/bin/env tsx
/**
 * One-screen Polymarket US account state (READ-ONLY): balances breakdown, open orders,
 * positions. Answers the recurring "why is Available < Portfolio?" question with venue fields
 * instead of guesses. Credentials come from apps/executor/.env (parsed, never printed).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PolymarketUsClient, pmUsCredentialsFromEnv } from '@spreadradar/polymarket-us-client'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
for (const line of readFileSync(path.join(ROOT, 'apps/executor/.env'), 'utf8').split('\n')) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
  if (!m || line.trimStart().startsWith('#')) continue
  let value = m[2]!
  if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1)
  process.env[m[1]!] = value // the file is the source of truth — overwrite presets
}

const pm = new PolymarketUsClient({ credentials: pmUsCredentialsFromEnv(process.env) })
const bal = await pm.getBalances()
const b = bal.balances?.[0]
console.log('balances:', JSON.stringify(b, null, 1))
const open = await pm.getOpenOrders()
console.log('openOrders:', JSON.stringify(open.orders ?? [], null, 1))
const pos = await pm.getPortfolioPositions()
const entries = Object.entries(pos.positions ?? {})
console.log(
  'positions:',
  entries.length === 0 ? '(flat)' : JSON.stringify(Object.fromEntries(entries.slice(0, 10)), null, 1),
)
