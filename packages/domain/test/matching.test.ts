import { describe, expect, it } from 'vitest'
import {
  assertArbitrable,
  CURATED_PAIRS,
  isMatchCandidate,
  isPairPollable,
  RESOLUTION_AUDIT_REQUIRED,
  scoreCandidates,
} from '../src/matching.js'
import type { CandidateMeta } from '../src/matching.js'

const kalshiFed: CandidateMeta = {
  venue: 'kalshi',
  question: 'Will the Fed cut rates at the December 2026 FOMC meeting?',
  closeTime: '2026-12-16T19:00:00Z',
  outcomes: ['yes', 'no'],
  resolutionSource: 'Official FOMC statement',
}

describe('scoreCandidates', () => {
  it('scores near-identical questions closing the same day as a match candidate', () => {
    const polymarketFed: CandidateMeta = {
      venue: 'polymarket',
      question: 'Will the Federal Reserve cut interest rates at the December 2026 FOMC meeting?',
      closeTime: '2026-12-16T21:00:00Z',
      outcomes: ['Yes', 'No'],
      resolutionSource: 'FOMC statement via news oracle',
    }
    const { score } = scoreCandidates(kalshiFed, polymarketFed)
    expect(score).toBeGreaterThanOrEqual(0.8)
    expect(isMatchCandidate(kalshiFed, polymarketFed)).toBe(true)
  })

  it('rejects same question when close dates diverge by days', () => {
    const januaryFed: CandidateMeta = {
      ...kalshiFed,
      venue: 'polymarket',
      closeTime: '2027-01-27T19:00:00Z',
    }
    expect(isMatchCandidate(kalshiFed, januaryFed)).toBe(false)
  })

  it('rejects unrelated questions even on the same day', () => {
    const bitcoin: CandidateMeta = {
      venue: 'polymarket',
      question: 'Will Bitcoin close above $150,000 on December 31, 2026?',
      closeTime: '2026-12-16T19:00:00Z',
      outcomes: ['Yes', 'No'],
      resolutionSource: 'Coinbase spot price',
    }
    expect(isMatchCandidate(kalshiFed, bitcoin)).toBe(false)
  })
})

describe('resolution audit gate', () => {
  it('requires an audit before a pair is arbitrable', () => {
    expect(RESOLUTION_AUDIT_REQUIRED).toBe(true)
    expect(() =>
      assertArbitrable({ resolutionAudit: { audited: false, auditor: '', auditedAt: '', notes: '' } }),
    ).toThrow(/resolution rules have not been audited/)
    expect(() =>
      assertArbitrable({
        resolutionAudit: { audited: true, auditor: 'dana', auditedAt: '2026-11-29T00:00:00Z', notes: 'ok' },
      }),
    ).not.toThrow()
  })
})

describe('CURATED_PAIRS', () => {
  it('every curated entry carries a completed resolution audit', () => {
    for (const entry of CURATED_PAIRS) {
      expect(entry.resolutionAudit.audited, `${entry.eventKey} must be audited`).toBe(true)
      expect(entry.resolutionAudit.notes.length).toBeGreaterThan(50)
      expect(entry.resolutionAudit.auditor.length).toBeGreaterThan(0)
    }
  })

  it('every curated entry has venue identifiers on both sides', () => {
    const eventKeys = new Set<string>()
    for (const entry of CURATED_PAIRS) {
      expect(entry.kalshiTicker.length).toBeGreaterThan(0)
      expect(entry.polymarketConditionId).toMatch(/^0x[0-9a-f]{64}$/)
      expect(entry.polymarketYesTokenId).toMatch(/^\d+$/)
      expect(entry.resolutionSource.length).toBeGreaterThan(0)
      expect(Number.isFinite(new Date(entry.closeTime).getTime())).toBe(true)
      expect(eventKeys.has(entry.eventKey)).toBe(false)
      eventKeys.add(entry.eventKey)
    }
  })
})

describe('isPairPollable', () => {
  const baseEntry = {
    eventKey: 'TEST-1',
    kalshiTicker: 'KXTEST',
    kalshiSide: 'YES' as const,
    polymarketConditionId: '0x0',
    polymarketYesTokenId: '1',
    polymarketYesLabel: 'Yes',
    resolutionSource: 'test',
    closeTime: '2026-12-10T01:00:00Z',
    resolutionAudit: { audited: true, auditor: 't', auditedAt: '2026-12-01T00:00:00Z', notes: 't' },
    notes: 't',
    active: true,
  }

  it('polls an active pair inside its trading window', () => {
    expect(isPairPollable(baseEntry, new Date('2026-12-10T12:00:00Z'))).toBe(true)
  })

  it('still polls during the 48h post-tip trading window (closeTime + 40h)', () => {
    expect(isPairPollable(baseEntry, new Date('2026-12-11T17:00:00Z'))).toBe(true)
  })

  it('stops polling after the retirement grace (closeTime + 56h)', () => {
    expect(isPairPollable(baseEntry, new Date('2026-12-12T10:00:00Z'))).toBe(false)
  })

  it('never polls a manually-retired pair', () => {
    expect(isPairPollable({ ...baseEntry, active: false }, new Date('2026-12-10T12:00:00Z'))).toBe(false)
  })
})
