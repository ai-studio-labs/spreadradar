import { describe, expect, it } from 'vitest'
import type { CuratedUsPairEntry } from '@spreadradar/domain'
import { claimLadders, groupEntriesByLadder, heldLadderKeys, type ClaimStore } from '../src/micro-arb/claims.js'

function entry(eventKey: string, closeTime: string): CuratedUsPairEntry {
  return {
    eventKey,
    legVenue: 'kalshi',
    kalshiTicker: eventKey,
    kalshiSide: 'YES',
    polymarketUsSlug: `slug-${eventKey}`,
    polymarketUsEventSlug: 'fixture',
    polymarketUsLeague: 'crypto',
    polymarketUsYesLabel: 'Yes',
    resolutionSource: 'fixture',
    closeTime,
    resolutionAudit: { audited: true, auditor: 'fixture', auditedAt: '2026-12-27T00:00:00Z', notes: 'fixture' },
    notes: 'fixture',
    active: true,
  }
}

/** In-memory claim store mimicking S3 conditional puts. */
function memoryStore(): ClaimStore & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    async putIfAbsent(key, body) {
      if (map.has(key)) return 'exists'
      map.set(key, body)
      return 'put'
    },
    async get(key) {
      return map.get(key)
    },
    async remove(key) {
      map.delete(key)
    },
  }
}

const T0 = Date.parse('2026-12-27T20:00:00Z') // noon PT
const CLOSE = '2026-12-27T21:00:00Z'

describe('groupEntriesByLadder', () => {
  it('groups hourly strikes into one ladder and leaves daily keys whole', () => {
    const entries = [
      entry('KXBTCD-26DEC2622-T49199.99', CLOSE),
      entry('KXBTCD-26DEC2622-T49299.99', CLOSE),
      entry('CRYPTO-BTC-ABOVE-49000-12-27-K-US', CLOSE),
    ]
    const byLadder = groupEntriesByLadder(entries)
    expect(byLadder.get('KXBTCD-26DEC2622')).toHaveLength(2)
    expect(byLadder.get('CRYPTO-BTC-ABOVE-49000-12-27-K-US')).toHaveLength(1)
  })
})

describe('claimLadders', () => {
  it('first writer claims every armed ladder', async () => {
    const store = memoryStore()
    const outcomes = await claimLadders({
      entries: [entry('KXBTCD-26DEC2622-T49199.99', CLOSE), entry('KXBTCD-26DEC2623-T49199.99', CLOSE)],
      runId: 'run-a',
      nowMs: T0,
      store,
    })
    expect(outcomes.map((o) => o.status)).toEqual(['claimed', 'claimed'])
    expect(heldLadderKeys(outcomes)).toEqual([])
    expect(store.map.size).toBe(2)
  })

  it('a second live writer sees held-by-other and never overwrites', async () => {
    const store = memoryStore()
    await claimLadders({ entries: [entry('KXBTCD-26DEC2622-T49199.99', CLOSE)], runId: 'run-a', nowMs: T0, store })
    const outcomes = await claimLadders({
      entries: [entry('KXBTCD-26DEC2622-T49299.99', CLOSE)],
      runId: 'run-b',
      nowMs: T0 + 60_000,
      store,
    })
    expect(outcomes[0]!.status).toBe('held-by-other')
    expect(outcomes[0]!.holder?.runId).toBe('run-a')
    expect(heldLadderKeys(outcomes)).toEqual(['KXBTCD-26DEC2622'])
    // run-a's claim is intact
    expect((await store.get('runs/claims/KXBTCD-26DEC2622.json'))).toContain('run-a')
  })

  it('an expired claim is reclaimed by the next writer', async () => {
    const store = memoryStore()
    await claimLadders({ entries: [entry('KXBTCD-26DEC2622-T49199.99', CLOSE)], runId: 'run-a', nowMs: T0, store })
    // After the ladder's settlement the claim is dead even if startedAt is fresh.
    const outcomes = await claimLadders({
      entries: [entry('KXBTCD-26DEC2622-T49299.99', CLOSE)],
      runId: 'run-b',
      nowMs: Date.parse(CLOSE) + 1_000,
      store,
    })
    expect(outcomes[0]!.status).toBe('reclaimed-expired')
    expect((await store.get('runs/claims/KXBTCD-26DEC2622.json'))).toContain('run-b')
  })

  it('a crashed writer (stale start, unexpired claim) is reclaimed after maxWriterAgeMs', async () => {
    const store = memoryStore()
    await claimLadders({ entries: [entry('KXBTCD-26DEC2622-T49199.99', '2026-12-27T23:59:00Z')], runId: 'run-a', nowMs: T0, store })
    // 7 hours later, well past the 6h writer TTL, claim still unexpired (late-listed ladder).
    const outcomes = await claimLadders({
      entries: [entry('KXBTCD-26DEC2622-T49299.99', '2026-12-27T23:59:00Z')],
      runId: 'run-b',
      nowMs: T0 + 7 * 3_600_000,
      store,
    })
    expect(outcomes[0]!.status).toBe('reclaimed-expired')
  })

  it('a throwing store receipts claim-error and never blocks the caller', async () => {
    const store: ClaimStore = {
      async putIfAbsent() {
        throw new Error('s3 down')
      },
      async get() {
        return undefined
      },
      async remove() {},
    }
    const outcomes = await claimLadders({
      entries: [entry('KXBTCD-26DEC2622-T49199.99', CLOSE)],
      runId: 'run-a',
      nowMs: T0,
      store,
    })
    expect(outcomes[0]!.status).toBe('claim-error')
    expect(outcomes[0]!.error).toContain('s3 down')
  })
})
