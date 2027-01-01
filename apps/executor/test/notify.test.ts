import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTraderNotifier, formatTradeNotify } from '../src/micro-arb/notify.js'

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

// v1.04: one retry on network-level failures only (Fargate → api.telegram.org blipped 3× in 2
// days and silently ate attempt pings). Telegram 4xx must never retry.
describe('createTraderNotifier network retry', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  function stubFetch(failFirstWith?: Error) {
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        calls.push(String(JSON.parse(String(init?.body)).text))
        if (calls.length === 1 && failFirstWith) throw failFirstWith
        return { ok: true, json: async () => ({ ok: true }) } as unknown as Response
      }),
    )
    return calls
  }

  it('delivers on the second attempt after a network-level failure', async () => {
    vi.useFakeTimers()
    const calls = stubFetch(new TypeError('fetch failed'))
    const notify = createTraderNotifier({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' })
    expect(notify).toBeDefined()
    notify!({ kind: 'halt', eventKey: 'X', ticket: 1, reason: 'breaker' })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('trader HALTED')
    expect(calls[1]).toContain('trader HALTED')
  })

  it('does not retry a Telegram 4xx (permanent failure)', async () => {
    vi.useFakeTimers()
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        calls.push(String(JSON.parse(String(init?.body)).text))
        return {
          ok: false,
          status: 400,
          json: async () => ({ ok: false, description: 'Bad Request: chat not found' }),
        } as unknown as Response
      }),
    )
    const notify = createTraderNotifier({ TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_CHAT_ID: 'chat' })!
    notify({ kind: 'halt', eventKey: 'X', ticket: 1, reason: 'breaker' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(1)
  })
})
