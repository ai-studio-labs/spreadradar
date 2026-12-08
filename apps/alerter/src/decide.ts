import type { StoredSignal } from '@spreadradar/storage'

export interface PendingSends {
  /** Send to the paid channel now (instant tier). */
  paid: boolean
  /** Send to the free channel now (delay has elapsed). */
  free: boolean
  /** Post to X now (public receipts — always instant). */
  x: boolean
}

/**
 * Which channels a stored signal still needs to go to. Paid and X are due
 * until sent; free becomes due once the configured delay has elapsed since
 * firstSeenAt. All channels are additionally gated by a per-pair cooldown so
 * a persistent dislocation doesn't spam subscribers with the same market
 * every cycle (every detection is still stored — only dissemination is
 * rate-limited). Pure and clock-injected for testability.
 */
export function decidePendingSends(
  stored: StoredSignal,
  nowMs: number,
  freeDelayMs: number,
  cooldownMs = 0,
  lastAlertAtMs: number | null = null,
): PendingSends {
  const firstSeenMs = Date.parse(stored.firstSeenAt)
  const cooledDown = lastAlertAtMs === null || nowMs - lastAlertAtMs >= cooldownMs
  return {
    paid: stored.dissemination.telegramPaidSentAt === null && cooledDown,
    free:
      stored.dissemination.telegramFreeSentAt === null &&
      Number.isFinite(firstSeenMs) &&
      nowMs - firstSeenMs >= freeDelayMs &&
      cooledDown,
    x: stored.dissemination.xPostedAt === null && cooledDown,
  }
}
