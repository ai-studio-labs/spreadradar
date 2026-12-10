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

  // Most recent alert per pair across all channels — drives the cooldown.
  const lastAlertByPair = new Map<string, number>()
  for (const stored of signals) {
    for (const sentAt of [
      stored.dissemination.telegramPaidSentAt,
      stored.dissemination.telegramFreeSentAt,
      stored.dissemination.xPostedAt,
    ]) {
      if (!sentAt) continue
      const ms = Date.parse(sentAt)
      if (!Number.isFinite(ms)) continue
      lastAlertByPair.set(stored.signal.eventKey, Math.max(lastAlertByPair.get(stored.signal.eventKey) ?? 0, ms))
    }
  }

  let paidSent = 0
  let freeSent = 0
  let xSent = 0
  let pending = 0

  for (const stored of signals) {
    const due = decidePendingSends(
      stored,
      now,
      config.freeDelayMs,
      cooldownMs,
      lastAlertByPair.get(stored.signal.eventKey) ?? null,
    )
    if (!due.paid && !due.free && !(due.x && extras.xClient)) continue
    pending += 1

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

  return { paidSent, freeSent, xSent, pending }
}
