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
    expect(decidePendingSends(stored, T0, DELAY)).toEqual({ paid: true, free: false, x: true, skipStaleX: false, skipDuplicateX: false })
    expect(decidePendingSends(stored, T0 + DELAY - 1, DELAY)).toEqual({ paid: true, free: false, x: true, skipStaleX: false, skipDuplicateX: false })
    expect(decidePendingSends(stored, T0 + DELAY, DELAY)).toEqual({ paid: true, free: true, x: true, skipStaleX: false, skipDuplicateX: false })
  })

  it('nothing is due once every channel has been sent', () => {
    const stored = storedWith({
      paid: '2026-11-29T21:00:05Z',
      free: '2026-11-29T21:30:05Z',
      x: '2026-11-29T21:00:06Z',
    })
    expect(decidePendingSends(stored, T0 + 10 * DELAY, DELAY)).toEqual({ paid: false, free: false, x: false, skipStaleX: false, skipDuplicateX: false })
  })

  it('free stays pending if paid and X were sent but the delay has not elapsed', () => {
    const stored = storedWith({ paid: '2026-11-29T21:00:05Z', x: '2026-11-29T21:00:06Z' })
    expect(decidePendingSends(stored, T0 + 60_000, DELAY)).toEqual({ paid: false, free: false, x: false, skipStaleX: false, skipDuplicateX: false })
    expect(decidePendingSends(stored, T0 + DELAY + 60_000, DELAY)).toEqual({ paid: false, free: true, x: false, skipStaleX: false, skipDuplicateX: false })
  })

  it('applies cooldowns per channel, not across channels', () => {
    const stored = storedWith({})
    const recentFree = T0 - 5 * 60_000
    const recentX = T0 - 5 * 60_000
    expect(decidePendingSends(stored, T0, DELAY, 60 * 60_000, { free: recentFree })).toEqual({
      paid: true, free: false, x: true, skipStaleX: false, skipDuplicateX: false,
    })
    expect(decidePendingSends(stored, T0, DELAY, 60 * 60_000, { x: recentX })).toEqual({
      paid: true, free: false, x: false, skipStaleX: false, skipDuplicateX: false,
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
      paid: true, free: true, x: false, skipStaleX: true, skipDuplicateX: false,
    })

    const beforeKickoff = Date.parse('2026-11-29T23:00:00.000Z')
    expect(decidePendingSends(inGame, beforeKickoff, DELAY)).toEqual({
      paid: true, free: true, x: true, skipStaleX: false, skipDuplicateX: false,
    })

    const settled = storedWith(
      { paid: '2026-11-29T21:00:01Z', free: '2026-11-29T21:30:01Z' },
      '2026-11-29T21:00:00.000Z',
    )
    settled.signal = liveSignal
    settled.dissemination.xSkippedAt = '2026-11-30T00:20:01.000Z'
    expect(decidePendingSends(settled, afterKickoffStale + 60_000, DELAY)).toEqual({
      paid: false, free: false, x: false, skipStaleX: false, skipDuplicateX: false,
    })
  })

  it('uses curated scheduled tip-off (not PM US tip+4h endDate) for stale in-game detection on -K-US pairs', () => {
    // Regression for 2026-12-14: PM US endDate was 04:59Z while true tip was 01:00Z,
    // causing 56-minute-old NBA signals to bypass isStaleInGame and dump to X at 04:15Z.
    const pmUsSignal = {
      signalId: 'sig_pmus',
      eventKey: 'NBA-MIA-CHI-2026-12-14-K-US',
      pair: {
        quotes: [
          { venue: 'kalshi', closeTime: '2026-12-17T01:00:00Z' },
          { venue: 'polymarket_us', closeTime: '2026-12-15T04:59:00Z' },
        ],
      },
    } as unknown as ArbSignal
    const stored = storedWith({}, '2026-12-15T03:19:02.118Z')
    stored.signal = pmUsSignal

    // 04:15Z is 3h15m after scheduled tip (01:00Z) and 56m after firstSeen -> MUST skip X.
    const lateNow = Date.parse('2026-12-15T04:15:41.000Z')
    expect(decidePendingSends(stored, lateNow, DELAY)).toEqual({
      paid: true, free: true, x: false, skipStaleX: true, skipDuplicateX: false,
    })
  })

  it('suppresses repeat X alerts once the game already has an X alert, while leaving Telegram due', () => {
    const pmUsSignal = {
      signalId: 'sig_pmus2',
      eventKey: 'NBA-SAS-CLE-2026-12-15-K-US',
      pair: { quotes: [{ venue: 'polymarket_us', closeTime: '2026-12-16T05:00:00Z' }] },
    } as unknown as ArbSignal
    const HOUR = 60 * 60_000

    const preGame = storedWith({}, '2026-12-16T00:20:00.000Z')
    preGame.signal = pmUsSignal
    const preGameNow = Date.parse('2026-12-16T00:30:00.000Z')
    expect(
      decidePendingSends(preGame, preGameNow, DELAY, HOUR, { x: preGameNow - 10 * 60_000 }, true),
    ).toEqual({ paid: true, free: false, x: false, skipStaleX: false, skipDuplicateX: true })

    const inGame = storedWith({}, '2026-12-16T01:09:00.000Z')
    inGame.signal = pmUsSignal
    const inGameNow = Date.parse('2026-12-16T01:10:00.000Z')
    expect(decidePendingSends(inGame, inGameNow, DELAY, HOUR, { x: inGameNow - 10 * 60_000 }, true).skipDuplicateX).toBe(true)
    expect(decidePendingSends(inGame, inGameNow, DELAY, HOUR, {}, false).x).toBe(true)
  })
})
