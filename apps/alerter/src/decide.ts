import { CURATED_PAIRS, CURATED_US_PAIRS } from '@spreadradar/domain'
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
  /** Mark X as skipped: this game already has its one first-edge X alert. */
  skipDuplicateX: boolean
}

/** Canonical game id: Kalshi×PM Intl and Kalshi×PM US pairs of the same game share one X alert + recap. */
export function gameKeyOf(eventKey: string): string {
  return eventKey.replace(/-K-US$/, '')
}

/** Only recap games that tipped within this window (prevents retroactive recap bursts for old games on deploy). */
export const RECAP_WINDOW_MS = 12 * 60 * 60_000

/** Per-channel last-alert timestamps for one eventKey. */
export interface ChannelLastSent {
  paid?: number | null
  free?: number | null
  x?: number | null
}

/** In-game signals older than this must not be broadcast as breaking alerts. */
export const STALE_IN_GAME_MS = 15 * 60_000

/**
 * True scheduled start time. Curated tables store the audited tip/kickoff
 * directly — essential for Polymarket US pairs, where PM US `endDate` is
 * tip + ~4h (expected game end) and Kalshi `close_time` is tip + 48h, so
 * min(quote closeTimes) would put "kickoff" hours after the game started.
 * Uncurated signals fall back to the earliest quote closeTime (PM Intl = tip).
 */
export function kickoffMs(stored: StoredSignal): number | null {
  const eventKey = stored.signal.eventKey
  const curated =
    CURATED_US_PAIRS.find((e) => e.eventKey === eventKey) ?? CURATED_PAIRS.find((e) => e.eventKey === eventKey)
  if (curated) {
    const ms = Date.parse(curated.closeTime)
    if (Number.isFinite(ms)) return ms
  }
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
 * detection is still stored and published to the public log — X gets at most
 * one first-edge alert per game (plus one post-settlement recap in cycle.ts)
 * so rapid-fire template repeats don't trip X's spam filter. Pure and
 * clock-injected for testability.
 */
export function decidePendingSends(
  stored: StoredSignal,
  nowMs: number,
  freeDelayMs: number,
  cooldownMs = 0,
  lastSent: ChannelLastSent = {},
  xGameAlreadyPosted = false,
): PendingSends {
  const firstSeenMs = Date.parse(stored.firstSeenAt)
  const cooledDown = (lastMs: number | null | undefined): boolean =>
    lastMs === null || lastMs === undefined || nowMs - lastMs >= cooldownMs
  const xUnsent =
    stored.dissemination.xPostedAt === null && stored.dissemination.xSkippedAt == null
  const stale = isStaleInGame(stored, nowMs)
  const xCooledDown = lastSent.x == null || nowMs - lastSent.x >= cooldownMs

  return {
    paid: stored.dissemination.telegramPaidSentAt === null && cooledDown(lastSent.paid),
    free:
      stored.dissemination.telegramFreeSentAt === null &&
      Number.isFinite(firstSeenMs) &&
      nowMs - firstSeenMs >= freeDelayMs &&
      cooledDown(lastSent.free),
    x: xUnsent && !stale && !xGameAlreadyPosted && xCooledDown,
    skipStaleX: xUnsent && stale,
    skipDuplicateX: xUnsent && !stale && xGameAlreadyPosted,
  }
}
