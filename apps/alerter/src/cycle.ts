import type { TickStore } from '@spreadradar/storage'
import { KalshiClient } from '@spreadradar/kalshi-client'
import { decidePendingSends } from './decide.js'
import { buildPublicLog, type PublicLog } from './public-log.js'
import { fetchSettlements } from './settlements.js'
import { formatAlert, TelegramClient } from './telegram.js'
import { formatTweet } from './x.js'

export interface AlertCycleConfig {
  paidChannel: string
  freeChannel: string
  freeDelayMs: number
  freeDelayMinutes: number
  /** Minimum gap between alerts for the same eventKey, across all channels. Default 0 (no cooldown). */
  alertCooldownMs?: number
  /** Shorter X cooldown once a game has started (default: same as alertCooldownMs). */
  inGameXCCooldownMs?: number
}

export interface AlertCycleExtras {
  /** When present, new signals are posted publicly (instant, no delay tier). */
  xClient?: { postTweet(text: string): Promise<string> }
  /** Public receipts page URL, appended to tweets. */
  logUrl?: string
  /** When present, the public log is refreshed every cycle. */
  publishPublicLog?: (log: PublicLog) => Promise<void>
}

export interface AlertCycleResult {
  paidSent: number
  freeSent: number
  xSent: number
  xSkipped: number
  pending: number
}

/**
 * One dissemination cycle against any TickStore (local dir or S3): send every
 * due alert and record it in the signal's dissemination state, so restarts
 * and duplicate invocations never double-post. X failures are logged and
 * retried next cycle without blocking Telegram delivery.
 */
export async function runAlertCycle(
  store: TickStore,
  telegram: TelegramClient,
  config: AlertCycleConfig,
  extras: AlertCycleExtras = {},
): Promise<AlertCycleResult> {
  const signals = await store.listSignals()
  const now = Date.now()
  const cooldownMs = config.alertCooldownMs ?? 0

  // Most recent alert per pair, tracked PER CHANNEL — a delayed free send
  // must not suppress an instant X post for a fresh dislocation.
  const lastSentByPair = new Map<string, { paid: number | null; free: number | null; x: number | null }>()
  for (const stored of signals) {
    const entry = lastSentByPair.get(stored.signal.eventKey) ?? { paid: null, free: null, x: null }
    const timestamps = [
      ['paid', stored.dissemination.telegramPaidSentAt],
      ['free', stored.dissemination.telegramFreeSentAt],
      ['x', stored.dissemination.xPostedAt],
    ] as const
    for (const [channel, sentAt] of timestamps) {
      if (!sentAt) continue
      const ms = Date.parse(sentAt)
      if (!Number.isFinite(ms)) continue
      entry[channel] = Math.max(entry[channel] ?? 0, ms)
    }
    lastSentByPair.set(stored.signal.eventKey, entry)
  }

  let paidSent = 0
  let freeSent = 0
  let xSent = 0
  let xSkipped = 0
  let pending = 0

  for (const stored of signals) {
    const due = decidePendingSends(
      stored,
      now,
      config.freeDelayMs,
      cooldownMs,
      lastSentByPair.get(stored.signal.eventKey),
      config.inGameXCCooldownMs,
    )
    if (!due.paid && !due.free && !due.skipStaleX && !(due.x && extras.xClient)) continue
    pending += 1

    if (due.skipStaleX && extras.xClient) {
      await store.updateDissemination(stored.signalId, { xSkippedAt: new Date().toISOString() })
      xSkipped += 1
      console.log(`X post skipped (stale in-game signal): ${stored.signalId} (${stored.signal.eventKey})`)
    }

    if (due.paid) {
      await telegram.sendMessage(config.paidChannel, formatAlert(stored.signal, { variant: 'instant' }))
      await store.updateDissemination(stored.signalId, {
        telegramPaidSentAt: new Date().toISOString(),
      })
      paidSent += 1
      console.log(`PAID alert sent: ${stored.signalId} (${stored.signal.eventKey})`)
    }

    if (due.free) {
      await telegram.sendMessage(
        config.freeChannel,
        formatAlert(stored.signal, { variant: 'delayed', freeDelayMinutes: config.freeDelayMinutes }),
      )
      await store.updateDissemination(stored.signalId, {
        telegramFreeSentAt: new Date().toISOString(),
      })
      freeSent += 1
      console.log(`FREE alert sent: ${stored.signalId} (${stored.signal.eventKey})`)
    }

    if (due.x && extras.xClient) {
      try {
        await extras.xClient.postTweet(formatTweet(stored.signal, extras.logUrl))
        await store.updateDissemination(stored.signalId, { xPostedAt: new Date().toISOString() })
        xSent += 1
        console.log(`X post sent: ${stored.signalId} (${stored.signal.eventKey})`)
      } catch (error) {
        console.error(
          `X post failed for ${stored.signalId} (will retry):`,
          error instanceof Error ? error.message : error,
        )
      }
    }
  }

  if (extras.publishPublicLog) {
    let settlements
    try {
      settlements = await fetchSettlements(new KalshiClient(), signals)
    } catch (error) {
      console.error('settlement fetch failed (cycle continues):', error instanceof Error ? error.message : error)
    }
    await extras.publishPublicLog(buildPublicLog(signals, settlements))
  }

  return { paidSent, freeSent, xSent, xSkipped, pending }
}
