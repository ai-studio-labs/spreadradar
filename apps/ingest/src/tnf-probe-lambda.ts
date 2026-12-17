import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { assertArbitrable, CURATED_US_PAIRS, detectArb } from '@spreadradar/domain'
import type { PolymarketUsCredentials } from '@spreadradar/polymarket-us-client'
import { S3TickStore } from '@spreadradar/storage'
import type { TickLeg, UsTickRecord } from '@spreadradar/storage'
import { fetchUsPairQuotes, newUsTickDeps, type UsTickDeps } from './us-core.js'

/**
 * Temporary 1-second Kalshi × PM US capture for NFL-SF-LAC-2026-12-17-K-US (TNF).
 * EventBridge fires every 1 minute; each invocation samples one curated US pair
 * every INTERVAL_MS (1s) for ~50s and flushes immutable us_tick JSONL parts to
 * <DATA_BUCKET>/probes/tnf-1s/ticks/date=YYYY-MM-DD/hour=HH/ so two-leg-runner
 * can replay true 1s ticks without mixing in the regular 10s UsPollerFn grid.
 *
 * Does NOT call writeSignal — research capture only; zero alerts, zero orders.
 * Self-gates on PROBE_START_AT / PROBE_EXPIRES_AT; remove after TNF concludes.
 */

let deps: UsTickDeps | null = null
let store: S3TickStore | null = null

async function maybePmUsCredentials(): Promise<PolymarketUsCredentials | undefined> {
  const secretArn = process.env.PM_US_SECRET_ARN
  if (!secretArn) return undefined
  const sm = new SecretsManagerClient({})
  const res = await sm.send(new GetSecretValueCommand({ SecretId: secretArn }))
  const parsed = JSON.parse(res.SecretString ?? '{}') as Partial<PolymarketUsCredentials>
  if (!parsed.keyId || !parsed.secretKey) throw new Error('PM US secret missing keyId/secretKey')
  return { keyId: parsed.keyId, secretKey: parsed.secretKey }
}

export async function handler(): Promise<{ ticks: number; signals: number; skipped?: boolean }> {
  const bucket = process.env.DATA_BUCKET
  const eventKey = process.env.PROBE_EVENT_KEY ?? 'NFL-SF-LAC-2026-12-17-K-US'
  const startsAt = Date.parse(process.env.PROBE_START_AT ?? '2026-12-17T21:15:00Z')
  const expiresAt = Date.parse(process.env.PROBE_EXPIRES_AT ?? '2026-12-18T05:15:00Z')
  const count = Number(process.env.SAMPLES_PER_INVOCATION ?? 50)
  const intervalMs = Number(process.env.INTERVAL_MS ?? 1000)
  const budgetMs = Number(process.env.LIVE_BUDGET_MS ?? 50_000)

  if (!bucket) throw new Error('DATA_BUCKET is required')
  const nowMs = Date.now()
  if (nowMs < startsAt || nowMs > expiresAt) {
    return { ticks: 0, signals: 0, skipped: true }
  }

  const entry = CURATED_US_PAIRS.find((e) => e.eventKey === eventKey && e.active)
  if (!entry) throw new Error(`Active curated US pair not found: ${eventKey}`)

  deps ??= newUsTickDeps({ polymarketUsCredentials: await maybePmUsCredentials() })
  store ??= new S3TickStore({ bucket, prefix: 'probes/tnf-1s' })

  const records: UsTickRecord[] = []
  let signals = 0
  const startedAt = Date.now()

  for (let i = 0; i < count; i++) {
    if (i > 0 && Date.now() - startedAt > budgetMs - intervalMs) break
    const ts = new Date().toISOString()
    try {
      const { legQuote, pmUsQuote, pair } = await fetchUsPairQuotes(entry, deps)
      assertArbitrable(pair)
      const signal = detectArb(pair, { feeModels: deps.feeModels })
      if (signal) signals += 1
      const kalshi: TickLeg = {
        marketId: legQuote.marketId,
        bid: legQuote.bidPrice,
        ask: legQuote.askPrice,
        bidSize: legQuote.bidSize,
        askSize: legQuote.askSize,
      }
      records.push({
        type: 'us_tick',
        ts,
        eventKey: entry.eventKey,
        legVenue: 'kalshi',
        kalshi,
        polymarketUs: {
          marketId: pmUsQuote.marketId,
          bid: pmUsQuote.bidPrice,
          ask: pmUsQuote.askPrice,
          bidSize: pmUsQuote.bidSize,
          askSize: pmUsQuote.askSize,
        },
        signal,
        note: signal ? undefined : 'no arb above threshold (or unusable book side)',
      })
    } catch (error) {
      console.error(`tnf-probe ${eventKey}:`, error instanceof Error ? error.message : error)
    }
    if (i < count - 1) {
      const elapsed = Date.now() - startedAt
      const waitMs = Math.min(intervalMs, budgetMs - elapsed)
      if (waitMs <= 0) break
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
  }

  await store.appendTicks(records)
  const best = records.reduce((acc, r) => Math.max(acc, r.signal?.netEdgePct ?? -1), -1)
  console.log(`tnf-probe ${eventKey}: ${records.length} 1s ticks, ${signals} signals, best net ${(best * 100).toFixed(2)}%`)
  return { ticks: records.length, signals }
}
