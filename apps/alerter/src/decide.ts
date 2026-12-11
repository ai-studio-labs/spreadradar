import type { StoredSignal } from '@spreadradar/storage'

export interface PendingSends {
  /** Send to the paid channel now (instant tier). */
  paid: boolean
  /** Send to the free channel now (delay has elapsed). */
  free: boolean
  /** Post to X now (public receipts — always instant). */
  x: boolean
  /** Mark X as skipped: the signal went stale in-game before it could be posted. */
  skipStaleX: boolean
}

/** Per-channel last-alert timestamps for one eventKey. */
export interface ChannelLastSent {
  paid?: number | null
  free?: number | null
  x?: number | null
}

/** In-game signals older than this must not be broadcast as breaking alerts. */
export const STALE_IN_GAME_MS = 15 * 60_000

/**
 * True kickoff = earliest closeTime across quotes. Kalshi game markets use
 * kickoff + 48h for close_time while Polymarket uses kickoff, so the minimum
 * is the reliable start time across venues.
 */
export function kickoffMs(stored: StoredSignal): number | null {
  const times = (stored.signal.pair?.quotes ?? [])
    .map((quote) => Date.parse(quote.closeTime))
    .filter((ms) => Number.isFinite(ms))
  return times.length > 0 ? Math.min(...times) : null
}

export function isStaleInGame(stored: StoredSignal, nowMs: number): boolean {
  const firstSeenMs = Date.parse(stored.firstSeenAt)
  const kickoff = kickoffMs(stored)
  if (!Number.isFinite(firstSeenMs) || kickoff === null) return false
  return nowMs > kickoff && nowMs - firstSeenMs > STALE_IN_GAME_MS
}

/**
 * Which channels a stored signal still needs to go to. Paid and X are due
 * until sent; free becomes due once the configured delay has elapsed since
 * firstSeenAt. Cooldowns are tracked PER CHANNEL: a delayed free-tier send
 * must never mute an instant X receipt for a fresh dislocation. Every
 * detection is still stored and published to the public log — only channel
 * dissemination is rate-limited. Pure and clock-injected for testability.
 */
export function decidePendingSends(
  stored: StoredSignal,
  nowMs: number,
  freeDelayMs: number,
  cooldownMs = 0,
  lastSent: ChannelLastSent = {},
): PendingSends {
  const firstSeenMs = Date.parse(stored.firstSeenAt)
  const cooledDown = (lastMs: number | null | undefined): boolean =>
    lastMs === null || lastMs === undefined || nowMs - lastMs >= cooldownMs
  const xUnsent =
    stored.dissemination.xPostedAt === null && stored.dissemination.xSkippedAt == null
  const stale = isStaleInGame(stored, nowMs)

  return {
    paid: stored.dissemination.telegramPaidSentAt === null && cooledDown(lastSent.paid),
    free:
      stored.dissemination.telegramFreeSentAt === null &&
      Number.isFinite(firstSeenMs) &&
      nowMs - firstSeenMs >= freeDelayMs &&
      cooledDown(lastSent.free),
    x: xUnsent && !stale && cooledDown(lastSent.x),
    skipStaleX: xUnsent && stale,
  }
}
