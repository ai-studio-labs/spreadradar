import { describe, expect, it } from 'vitest'
import type { ArbSignal } from '@spreadradar/domain'
import { formatAlert } from '../src/telegram.js'

const SIGNAL: ArbSignal = {
  signalId: 'sig_abc123def4567890',
  eventKey: 'NFL-KC-LAR-2026-12-03',
  detectedAt: '2026-11-29T21:42:00.000Z',
  direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket', cheapYesAsk: 0.5, expensiveNoAsk: 0.46 },
  grossCost: 0.96,
  fees: 0.01,
  netCost: 0.97,
  grossEdgePct: 0.04,
  netEdgePct: 0.031,
  estContracts: 1030,
  maxContracts: 850,
  maxProfitUsd: 26.35,
  pair: {
    eventKey: 'NFL-KC-LAR-2026-12-03',
    quotes: [
      {
        venue: 'kalshi',
        eventKey: 'NFL-KC-LAR-2026-12-03',
        marketId: 'KXNFLGAME-26DEC03KCLAR-KC',
        marketQuestion: 'Kansas City wins',
        outcome: 'YES',
        bidPrice: 0.49,
        askPrice: 0.5,
        marketUrl: 'https://kalshi.com/markets/KXNFLGAME-26DEC03KCLAR-KC',
        closeTime: '2026-12-06T01:15:00Z',
        resolutionSource: 'Official NFL result',
        asOf: '2026-11-29T21:42:00.000Z',
      },
      {
        venue: 'polymarket',
        eventKey: 'NFL-KC-LAR-2026-12-03',
        marketId: '0x6ab9',
        marketQuestion: 'Chiefs vs. Rams',
        outcome: 'YES',
        bidPrice: 0.53,
        askPrice: 0.54,
        marketUrl: 'https://polymarket.com/event/nfl-kc-la-2026-12-04',
        closeTime: '2026-12-04T01:15:00Z',
        resolutionSource: 'Official NFL result',
        asOf: '2026-11-29T21:42:00.000Z',
      },
    ],
    resolutionAudit: { audited: true, auditor: 'test', auditedAt: '2026-11-29T00:00:00Z', notes: 'ok' },
    active: true,
  },
}

describe('formatAlert', () => {
  it('includes direction, economics, resolution source, and id', () => {
    const html = formatAlert(SIGNAL, { variant: 'instant' })
    expect(html).toContain('3.1% cross-venue edge')
    expect(html).toContain('NFL-KC-LAR-2026-12-03')
    expect(html).toContain('Buy YES on <b>Kalshi</b> @ 0.500')
    expect(html).toContain('Buy NO on <b>Polymarket</b> @ 0.460')
    expect(html).toContain('Cost $0.970 → pays $1.00')
    expect(html).toContain('1,030 contracts per $1k')
    expect(html).toContain('Resolves: Official NFL result')
    expect(html).toContain('Detected 21:42 UTC')
    expect(html).toContain('sig_abc123def4567890')
    expect(html).not.toContain('Delayed')
  })

  it('appends the upsell footer only for the delayed variant', () => {
    const html = formatAlert(SIGNAL, { variant: 'delayed', freeDelayMinutes: 30 })
    expect(html).toContain('Delayed 30 min — Pro members got this instantly.')
  })

  it('shows book depth with max profit when sizes are known', () => {
    const html = formatAlert(SIGNAL, { variant: 'instant' })
    expect(html).toContain('Depth at quotes: ~850 contracts (~$26 max profit)')
  })

  it('links both venue market pages for one-tap execution', () => {
    const html = formatAlert(SIGNAL, { variant: 'instant' })
    expect(html).toContain(
      '📈 Trade: <a href="https://kalshi.com/markets/KXNFLGAME-26DEC03KCLAR-KC">Kalshi</a> · ' +
        '<a href="https://polymarket.com/event/nfl-kc-la-2026-12-04">Polymarket</a>',
    )
  })

  it('omits depth and links cleanly when the signal predates those fields', () => {
    const legacy = {
      ...SIGNAL,
      maxContracts: undefined,
      maxProfitUsd: undefined,
      pair: {
        ...SIGNAL.pair,
        quotes: SIGNAL.pair.quotes.map((quote) => ({ ...quote, marketUrl: undefined })) as typeof SIGNAL.pair.quotes,
      },
    }
    const html = formatAlert(legacy, { variant: 'instant' })
    expect(html).not.toContain('Depth at quotes')
    expect(html).not.toContain('📈 Trade:')
    expect(html).toContain('Cost $0.970 → pays $1.00')
  })

  it('discloses the PM US API promo fee profile only when a PM US leg is present', () => {
    const plain = formatAlert(SIGNAL, { variant: 'instant' })
    expect(plain).not.toContain('PM US fees:')

    const pmUsSignal: ArbSignal = {
      ...SIGNAL,
      direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket_us', cheapYesAsk: 0.34, expensiveNoAsk: 0.57 },
    }
    const html = formatAlert(pmUsSignal, { variant: 'instant' })
    expect(html).toContain('Buy NO on <b>Polymarket US</b> @ 0.570')
    expect(html).toContain('PM US fees: API promo rate')
  })

  it('escapes HTML in venue-derived strings', () => {
    const nasty = {
      ...SIGNAL,
      eventKey: 'A&B <script>alert(1)</script>',
    }
    const html = formatAlert(nasty, { variant: 'instant' })
    expect(html).toContain('A&amp;B &lt;script&gt;')
    expect(html).not.toContain('<script>')
  })
})
