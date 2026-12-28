import { describe, expect, it } from 'vitest'
import { formatTradeNotify } from '../src/micro-arb/notify.js'

// v0.95a regression: Telegram sendMessage with parse_mode=HTML rejects any text containing a
// bare `<` ("Unsupported start tag"). Reasons from the session include comparisons like
// "depth 1.2x < 1.5x required" — the Dec 27 6:43 PM→Dec 28 outage. Every formatted message
// must be safe to send with parse_mode=HTML: the only real tags are our own <b>…</b>.
describe('formatTradeNotify HTML safety', () => {
  const bareAngleBracket = /<(?!\/?b>)/

  it('escapes < and > in attempt_result reason', () => {
    const msg = formatTradeNotify({
      kind: 'attempt_result',
      eventKey: 'ABOVE-HR9-48900',
      ticket: 48900,
      outcome: 'no_fill',
      hedgedContracts: 0,
      residualContracts: 0,
      attemptPnlUsd: 0,
      reason: 'maker depth 1.2x < 1.5x required & book thin > 25s',
    })
    expect(msg).not.toMatch(bareAngleBracket)
    expect(msg).toContain('&lt; 1.5x')
    expect(msg).toContain('&gt; 25s')
    expect(msg).toContain('&amp;')
    expect(msg).toContain('<b>LIVE result</b>')
  })

  it('escapes halt reason', () => {
    const msg = formatTradeNotify({
      kind: 'halt',
      eventKey: 'ABOVE-HR10-48500',
      ticket: 48500,
      reason: 'unwind drag $3.3866 >= $2 — halt for the day',
    })
    expect(msg).not.toMatch(bareAngleBracket)
    expect(msg).toContain('&gt;=')
  })

  it('leaves plain event keys and standard outcomes untouched apart from the b tags', () => {
    const start = formatTradeNotify({
      kind: 'attempt_start',
      eventKey: 'ABOVE-HR9-48900',
      ticket: 48900,
      detectionNetEdgePct: 0.0401,
      worstCaseNetEdgePct: 0.0217,
      contracts: 12,
      clipUsdPerLeg: 10,
    })
    expect(start).toContain('<b>spreadradar · LIVE attempt</b> — ABOVE-HR9-48900')
    const result = formatTradeNotify({
      kind: 'attempt_result',
      eventKey: 'ABOVE-HR9-48900',
      ticket: 48900,
      outcome: 'hedged',
      hedgedContracts: 12,
      residualContracts: 0,
      attemptPnlUsd: 0.8528,
    })
    expect(result).toContain('✅ <b>LIVE result</b>')
    expect(result).not.toMatch(bareAngleBracket)
  })
})
