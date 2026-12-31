import { describe, expect, it } from 'vitest'
import { isTransientError, withTransientRetry } from '../src/micro-arb/retry.js'

describe('withTransientRetry (v1.03)', () => {
  it('returns the first success and does not retry', async () => {
    let n = 0
    const v = await withTransientRetry(async () => { n++; return 7 }, { label: 't' })
    expect(v).toBe(7)
    expect(n).toBe(1)
  })

  it('retries transient errors with backoff and then succeeds', async () => {
    let n = 0
    const v = await withTransientRetry(
      async () => { n++; if (n < 3) throw new Error('Kalshi 429 Too Many Requests'); return n },
      { label: 't', attempts: 4, baseBackoffMs: 1 },
    )
    expect(v).toBe(3)
  })

  it('throws through on non-transient errors without retrying', async () => {
    let n = 0
    await expect(
      withTransientRetry(async () => { n++; throw new Error('Order count must be a positive integer') }, { label: 't', baseBackoffMs: 1 }),
    ).rejects.toThrow(/positive integer/)
    expect(n).toBe(1)
  })

  it('gives up after the attempt budget', async () => {
    let n = 0
    await expect(
      withTransientRetry(async () => { n++; throw new Error('fetch failed') }, { label: 't', attempts: 2, baseBackoffMs: 1 }),
    ).rejects.toThrow(/fetch failed/)
    expect(n).toBe(2)
  })

  it('classifies 429s, rate limits, and network blips as transient', () => {
    expect(isTransientError(new Error('Kalshi 429 Too Many Requests'))).toBe(true)
    expect(isTransientError(new Error('fetch failed'))).toBe(true)
    expect(isTransientError(new Error('ECONNRESET'))).toBe(true)
    expect(isTransientError(new Error('Order count must be a positive integer'))).toBe(false)
  })
})
