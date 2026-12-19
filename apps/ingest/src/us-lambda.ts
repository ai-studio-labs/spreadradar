import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { CURATED_US_PAIRS, isLiveGameWindow, isUsPairPollable } from '@spreadradar/domain'
import type { PolymarketUsCredentials } from '@spreadradar/polymarket-us-client'
import { S3TickStore } from '@spreadradar/storage'
import { formatUsTickLine, newUsTickDeps, runUsTickCycle, type UsTickDeps } from './us-core.js'
import { checkPmUsNonSports } from './nonsports-core.js'

/**
 * Polymarket US scanner Lambda, scheduled by EventBridge at rate(1 minute).
 *
 * EventBridge cannot schedule faster than 1 minute, and tonight's MNF probe
 * showed live-game Kalshi × PM US dislocations close in 5–15 seconds. So:
 * - No live game in its window -> one tick and exit (~1s).
 * - Live game in window (tip-15m .. tip+4h) -> burst ticks spaced
 *   LIVE_BURST_INTERVAL_MS apart within a hard time budget so the invocation
 *   always finishes before the next minute's trigger.
 *
 * Signal dedupe is safe under overlap: S3TickStore.writeSignal uses
 * If-None-Match: * (first writer wins).
 */

let deps: UsTickDeps | null = null
let store: S3TickStore | null = null
let lastNonSportsScanHour = ''

/** Loads PM US API credentials once per cold start; falls back to keyless public reads if absent. */
async function maybePmUsCredentials(): Promise<PolymarketUsCredentials | undefined> {
  const secretArn = process.env.PM_US_SECRET_ARN
  if (!secretArn) return undefined
  try {
    const sm = new SecretsManagerClient({})
    const res = await sm.send(new GetSecretValueCommand({ SecretId: secretArn }))
    const parsed = JSON.parse(res.SecretString ?? '{}') as Partial<PolymarketUsCredentials>
    if (!parsed.keyId || !parsed.secretKey) throw new Error('missing keyId/secretKey')
    console.log('PM US authenticated market data enabled (20 req/s per-key budget)')
    return { keyId: parsed.keyId, secretKey: parsed.secretKey }
  } catch (error) {
    console.warn('PM US credentials unavailable, using keyless reads:', error instanceof Error ? error.message : error)
    return undefined
  }
}

export interface UsPollerResult {
  mode: 'idle' | 'live'
  ticks: number
  bursts: number
  newSignals: number
  errors: number
}

export async function handler(): Promise<UsPollerResult> {
  const bucket = process.env.DATA_BUCKET
  if (!bucket) throw new Error('DATA_BUCKET env var is required')

  deps ??= newUsTickDeps({ polymarketUsCredentials: await maybePmUsCredentials() })
  store ??= new S3TickStore({ bucket })

  const now = new Date()
  const pollable = CURATED_US_PAIRS.filter((entry) => isUsPairPollable(entry, now))
  const live = pollable.some((entry) => isLiveGameWindow(entry, now))

  const burstCount = live ? Number(process.env.LIVE_BURST_COUNT ?? 5) : 1
  const intervalMs = Number(process.env.LIVE_BURST_INTERVAL_MS ?? 10_000)
  const budgetMs = Number(process.env.LIVE_BUDGET_MS ?? 50_000)
  const startedAt = Date.now()

  let ticks = 0
  let bursts = 0
  let newSignals = 0
  let errors = 0

  for (let i = 0; i < burstCount; i++) {
    if (i > 0 && Date.now() - startedAt > budgetMs - intervalMs) break

    const result = await runUsTickCycle(deps, store)
    bursts += 1
    ticks += result.records.length
    newSignals += result.newSignals.length

    for (const record of result.records) {
      if (record.signal || record.note?.startsWith('error:')) console.log(formatUsTickLine(record))
      if (record.note?.startsWith('error:')) errors += 1
    }
    for (const signal of result.newSignals) {
      console.log(`NEW US SIGNAL ${signal.eventKey} net ${(signal.netEdgePct * 100).toFixed(2)}% (${signal.signalId})`)
    }
    const burstErrors = result.records.filter((r) => r.note?.startsWith('error:')).length
    const best = result.records.reduce((acc, r) => Math.max(acc, r.signal?.netEdgePct ?? -1), -1)
    console.log(
      `us-burst ${bursts}/${burstCount}: ${result.records.length} pairs, ${result.newSignals.length} new signals, ${burstErrors} errors, best net ${(best * 100).toFixed(2)}%`,
    )

    if (i < burstCount - 1) {
      const elapsed = Date.now() - startedAt
      const waitMs = Math.min(intervalMs, budgetMs - elapsed)
      if (waitMs <= 0) break
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
  }

  // Hourly PM US non-sports discovery (Fed/CPI/politics/crypto launch detector).
  // Rides the existing 1-min Lambda at ~$0 extra cost; never blocks live-game bursts.
  const hourKey = now.toISOString().slice(0, 13)
  const elapsedMs = Date.now() - startedAt
  if (hourKey !== lastNonSportsScanHour && elapsedMs < budgetMs - 10_000) {
    lastNonSportsScanHour = hourKey
    try {
      const report = await checkPmUsNonSports(deps.polymarketUs, store)
      console.log(
        `pm-us non-sports watch: ${report.totalEventsScanned} scanned, ${report.sportsEvents} sports, ` +
          `${report.inactiveNonSportsEvents} inactive non-sports, ${report.activeCount} active non-sports`,
      )
      if (report.activeCount > 0) {
        console.log(
          `PM US NON-SPORTS DETECTED: ${report.candidates.map((c) => `${c.slug} [${c.topics.join(',')}]`).join('; ')}`,
        )
      }
    } catch (error) {
      console.warn('pm-us non-sports watch failed (scanner unaffected):', error instanceof Error ? error.message : error)
    }
  }

  return { mode: live ? 'live' : 'idle', ticks, bursts, newSignals, errors }
}
