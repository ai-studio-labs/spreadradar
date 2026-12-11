import { describe, expect, it } from 'vitest'
import { newStoredSignal } from '@spreadradar/storage'
import type { StoredSignal } from '@spreadradar/storage'
import { decidePendingSends } from '../src/decide.js'
import type { ArbSignal } from '@spreadradar/domain'

const SIGNAL = { signalId: 'sig_x' } as ArbSignal
const T0 = Date.parse('2026-11-29T21:00:00.000Z')
const DELAY = 30 * 60_000

function storedWith(
  sent: { paid?: string; free?: string; x?: string },
  firstSeenAt = '2026-11-29T21:00:00.000Z',
): StoredSignal {
  const stored = newStoredSignal(SIGNAL)
  stored.firstSeenAt = firstSeenAt
  stored.dissemination.telegramPaidSentAt = sent.paid ?? null
  stored.dissemination.telegramFreeSentAt = sent.free ?? null
  stored.dissemination.xPostedAt = sent.x ?? null
  return stored
}

describe('decidePendingSends', () => {
  it('new signal: paid and X due immediately, free not due until the delay elapses', () => {
    const stored = storedWith({})
    expect(decidePendingSends(stored, T0, DELAY)).toEqual({ paid: true, free: false, x: true, skipStaleX: false })
    expect(decidePendingSends(stored, T0 + DELAY - 1, DELAY)).toEqual({ paid: true, free: false, x: true, skipStaleX: false })
    expect(decidePendingSends(stored, T0 + DELAY, DELAY)).toEqual({ paid: true, free: true, x: true, skipStaleX: false })
  })

  it('nothing is due once every channel has been sent', () => {
    const stored = storedWith({
      paid: '2026-11-29T21:00:05Z',
      free: '2026-11-29T21:30:05Z',
      x: '2026-11-29T21:00:06Z',
    })
    expect(decidePendingSends(stored, T0 + 10 * DELAY, DELAY)).toEqual({ paid: false, free: false, x: false, skipStaleX: false })
  })

  it('free stays pending if paid and X were sent but the delay has not elapsed', () => {
    const stored = storedWith({ paid: '2026-11-29T21:00:05Z', x: '2026-11-29T21:00:06Z' })
    expect(decidePendingSends(stored, T0 + 60_000, DELAY)).toEqual({ paid: false, free: false, x: false, skipStaleX: false })
    expect(decidePendingSends(stored, T0 + DELAY + 60_000, DELAY)).toEqual({ paid: false, free: true, x: false, skipStaleX: false })
  })

  it('applies cooldowns per channel, not across channels', () => {
    const stored = storedWith({})
    const recentFree = T0 - 5 * 60_000
    const recentX = T0 - 5 * 60_000
    expect(decidePendingSends(stored, T0, DELAY, 60 * 60_000, { free: recentFree })).toEqual({
      paid: true, free: false, x: true, skipStaleX: false,
    })
    expect(decidePendingSends(stored, T0, DELAY, 60 * 60_000, { x: recentX })).toEqual({
      paid: true, free: false, x: false, skipStaleX: false,
    })
  })

  it('skips X for signals older than 15 min after kickoff, but never before kickoff', () => {
    // SIGNAL in decide.test.ts is a stub; give it real quotes with earliest closeTime = kickoff.
    const liveSignal = {
      ...SIGNAL,
      pair: {
        quotes: [
          { venue: 'kalshi', closeTime: '2026-12-02T00:00:00Z' },
          { venue: 'polymarket', closeTime: '2026-11-30T00:00:00Z' },
        ],
      },
    } as unknown as ArbSignal

    const inGame = storedWith({}, '2026-11-29T21:00:00.000Z')
    inGame.signal = liveSignal
    const afterKickoffStale = Date.parse('2026-11-30T00:20:00.000Z')
    expect(decidePendingSends(inGame, afterKickoffStale, DELAY)).toEqual({
      paid: true, free: true, x: false, skipStaleX: true,
    })

    const beforeKickoff = Date.parse('2026-11-29T23:00:00.000Z')
    expect(decidePendingSends(inGame, beforeKickoff, DELAY)).toEqual({
      paid: true, free: true, x: true, skipStaleX: false,
    })

    const settled = storedWith(
      { paid: '2026-11-29T21:00:01Z', free: '2026-11-29T21:30:01Z' },
      '2026-11-29T21:00:00.000Z',
    )
    settled.signal = liveSignal
    settled.dissemination.xSkippedAt = '2026-11-30T00:20:01.000Z'
    expect(decidePendingSends(settled, afterKickoffStale + 60_000, DELAY)).toEqual({
      paid: false, free: false, x: false, skipStaleX: false,
    })
  })
})
