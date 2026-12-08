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
    expect(decidePendingSends(stored, T0, DELAY)).toEqual({ paid: true, free: false, x: true })
    expect(decidePendingSends(stored, T0 + DELAY - 1, DELAY)).toEqual({ paid: true, free: false, x: true })
    expect(decidePendingSends(stored, T0 + DELAY, DELAY)).toEqual({ paid: true, free: true, x: true })
  })

  it('nothing is due once every channel has been sent', () => {
    const stored = storedWith({
      paid: '2026-11-29T21:00:05Z',
      free: '2026-11-29T21:30:05Z',
      x: '2026-11-29T21:00:06Z',
    })
    expect(decidePendingSends(stored, T0 + 10 * DELAY, DELAY)).toEqual({ paid: false, free: false, x: false })
  })

  it('free stays pending if paid and X were sent but the delay has not elapsed', () => {
    const stored = storedWith({ paid: '2026-11-29T21:00:05Z', x: '2026-11-29T21:00:06Z' })
    expect(decidePendingSends(stored, T0 + 60_000, DELAY)).toEqual({ paid: false, free: false, x: false })
    expect(decidePendingSends(stored, T0 + DELAY + 60_000, DELAY)).toEqual({ paid: false, free: true, x: false })
  })
})
