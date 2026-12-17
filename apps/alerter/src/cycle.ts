import type { StoredSignal, TickStore } from '@spreadradar/storage'
import { KalshiClient } from '@spreadradar/kalshi-client'
import { decidePendingSends, gameKeyOf, kickoffMs, RECAP_WINDOW_MS } from './decide.js'
import { buildPublicLog, type PublicLog } from './public-log.js'
import { fetchSettlements, type MarketStatusReader, type SettlementInfo } from './settlements.js'
import { formatAlert, TelegramClient } from './telegram.js'
import { formatRecapTweet, formatTweet } from './x.js'

export interface AlertCycleConfig {
  paidChannel: string
  freeChannel: string
  freeDelayMs: number
  freeDelayMinutes: number
  /** Minimum gap between Telegram alerts for the same eventKey. Default 0 (no cooldown). */
  alertCooldownMs?: number
}

export interface AlertCycleExtras {
  /** When present, new signals are posted publicly (instant, no delay tier). */
  xClient?: { postTweet(text: string): Promise<string> }
  /** Public receipts page URL, appended to tweets. */
  logUrl?: string
  /** When present, the public log is refreshed every cycle. */
  publishPublicLog?: (log: PublicLog) => Promise<void>
  /** Optional market-status reader override for settlement checks (defaults to public Kalshi reads). */
  marketReader?: MarketStatusReader
}

export interface AlertCycleResult {
  paidSent: number
  freeSent: number
  xSent: number
  xSkipped: number
  xRecapsSent: number
  pending: number
}

/**
 * One dissemination cycle against any TickStore (local dir or S3): send every
 * due alert and record it in the signal's dissemination state, so restarts
 * and duplicate invocations never double-post. X gets at most one first-edge
 * tweet per game (earliest signal wins, shared across -K-US / PM Intl legs)
 * plus one post-settlement recap tweet. X failures are logged and retried
 * next cycle without blocking Telegram delivery.
 */
export async function runAlertCycle(
  store: TickStore,
  telegram: TelegramClient,
  config: AlertCycleConfig,
  extras: AlertCycleExtras = {},
): Promise<AlertCycleResult> {
  const signals = (await store.listSignals()).slice().sort((a, b) => Date.parse(a.firstSeenAt) - Date.parse(b.firstSeenAt))
  const now = Date.now()
  const nowIso = new Date(now).toISOString()
  const cooldownMs = config.alertCooldownMs ?? 0

  // Telegram cooldowns stay per eventKey; X is limited to ONE first-edge tweet
  // per canonical game (so K×PM-Intl and K×PM-US of the same game don't double-post).
  const lastSentByPair = new Map<string, { paid: number | null; free: number | null; x: number | null }>()
  const xPostedGames = new Set<string>()
  const xRecapGames = new Set<string>()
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
    if (stored.dissemination.xPostedAt) xPostedGames.add(gameKeyOf(stored.signal.eventKey))
    if (stored.dissemination.xRecapPostedAt) xRecapGames.add(gameKeyOf(stored.signal.eventKey))
  }

  let paidSent = 0
  let freeSent = 0
  let xSent = 0
  let xSkipped = 0
  let xRecapsSent = 0
  let pending = 0

  for (const stored of signals) {
    const gameKey = gameKeyOf(stored.signal.eventKey)
    const due = decidePendingSends(
      stored,
      now,
      config.freeDelayMs,
      cooldownMs,
      lastSentByPair.get(stored.signal.eventKey),
      xPostedGames.has(gameKey),
    )
    if (!due.paid && !due.free && !due.skipStaleX && !due.skipDuplicateX && !(due.x && extras.xClient)) continue
    pending += 1

    if ((due.skipStaleX || due.skipDuplicateX) && extras.xClient) {
      await store.updateDissemination(stored.signalId, { xSkippedAt: nowIso })
      xSkipped += 1
      const reason = due.skipStaleX ? 'stale in-game signal' : 'game already alerted on X'
      console.log(`X post skipped (${reason}): ${stored.signalId} (${stored.signal.eventKey})`)
    }

    if (due.paid) {
      await telegram.sendMessage(config.paidChannel, formatAlert(stored.signal, { variant: 'instant' }))
      await store.updateDissemination(stored.signalId, {
        telegramPaidSentAt: nowIso,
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
        telegramFreeSentAt: nowIso,
      })
      freeSent += 1
      console.log(`FREE alert sent: ${stored.signalId} (${stored.signal.eventKey})`)
    }

    if (due.x && extras.xClient) {
      try {
        await extras.xClient.postTweet(formatTweet(stored.signal, extras.logUrl))
        await store.updateDissemination(stored.signalId, { xPostedAt: nowIso })
        xPostedGames.add(gameKey)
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

  let settlements: Map<string, SettlementInfo> | undefined
  if (extras.publishPublicLog || extras.xClient) {
    try {
      settlements = await fetchSettlements(extras.marketReader ?? new KalshiClient(), signals)
    } catch (error) {
      console.error('settlement fetch failed (cycle continues):', error instanceof Error ? error.message : error)
    }
  }

  if (extras.publishPublicLog) {
    await extras.publishPublicLog(buildPublicLog(signals, settlements))
  }

  if (extras.xClient && settlements) {
    const byGame = new Map<string, StoredSignal[]>()
    for (const stored of signals) {
      const gameKey = gameKeyOf(stored.signal.eventKey)
      const group = byGame.get(gameKey) ?? []
      group.push(stored)
      byGame.set(gameKey, group)
    }
    for (const [gameKey, group] of byGame) {
      if (xRecapGames.has(gameKey) || !xPostedGames.has(gameKey)) continue
      const kickoff = kickoffMs(group[0]!)
      if (kickoff === null || now - kickoff > RECAP_WINDOW_MS) continue
      if (!group.every((s) => settlements.has(s.signalId))) continue

      try {
        await extras.xClient.postTweet(formatRecapTweet(gameKey, group, extras.logUrl))
        for (const s of group) {
          await store.updateDissemination(s.signalId, { xRecapPostedAt: nowIso })
        }
        xRecapGames.add(gameKey)
        xRecapsSent += 1
        console.log(`X recap sent: ${gameKey} (${group.length} receipts)`)
      } catch (error) {
        console.error(`X recap failed for ${gameKey} (will retry):`, error instanceof Error ? error.message : error)
      }
    }
  }

  return { paidSent, freeSent, xSent, xSkipped, xRecapsSent, pending }
}
