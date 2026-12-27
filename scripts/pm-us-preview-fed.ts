#!/usr/bin/env tsx
/**
 * READ-ONLY diagnostic: how does PM US interpret order intents for the Fed market?
 * Uses the NON-EXECUTING preview endpoint — places nothing. We ask the venue to describe
 * both candidate shapes for closing a NO short, then compare.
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
  process.env[m[1]!] = value
}

const SLUG = 'rdc-usfed-fomc-2027-01-27-hike25'
const pm = new PolymarketUsClient({ credentials: pmUsCredentialsFromEnv(process.env) })

const candidates = [
  { label: 'A BUY_SHORT @ YES 0.90 (what the bot uses to BUY NO)', intent: 'ORDER_INTENT_BUY_SHORT', price: '0.9000' },
  { label: 'B SELL_SHORT @ YES 0.10', intent: 'ORDER_INTENT_SELL_SHORT', price: '0.1000' },
] as const

for (const c of candidates) {
  try {
    const res = await pm.previewOrder({
      marketSlug: SLUG,
      type: 'ORDER_TYPE_LIMIT',
      price: { value: c.price, currency: 'USD' },
      quantity: 1,
      tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL',
      intent: c.intent as never,
      manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC',
    })
    console.log(c.label, '→', JSON.stringify(res.order ?? res))
  } catch (err) {
    console.log(c.label, '→ ERROR:', err instanceof Error ? err.message : String(err))
  }
}
