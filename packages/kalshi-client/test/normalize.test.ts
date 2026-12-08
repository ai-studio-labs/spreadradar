import { constants, generateKeyPairSync, createVerify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { KalshiClient } from '../src/client.js'
import { dollars, marketToQuote, yesBidAsk } from '../src/normalize.js'
import type { KalshiMarket } from '../src/types.js'

// Recorded from api.elections.kalshi.com/trade-api/v2/markets (trimmed).
const MARKET: KalshiMarket = {
  ticker: 'KXNFLGAME-26DEC03KCLAR-KC',
  event_ticker: 'KXNFLGAME-26DEC03KCLAR',
  title: 'Kansas City wins',
  status: 'active',
  market_type: 'binary',
  close_time: '2026-12-06T01:15:00Z',
  yes_bid_dollars: '0.5300',
  yes_ask_dollars: '0.5400',
  no_bid_dollars: '0.4600',
  no_ask_dollars: '0.4700',
  yes_bid_size_fp: '1200.00',
  yes_ask_size_fp: '850.50',
  rules_primary: 'If Kansas City wins the Kansas City vs Los Angeles R Pro Football game...',
}

describe('dollars', () => {
  it('parses Kalshi dollar strings and rejects missing values', () => {
    expect(dollars('0.5300')).toBe(0.53)
    expect(dollars('1.0000')).toBe(1)
    expect(dollars(undefined)).toBeNaN()
    expect(dollars('')).toBeNaN()
  })
})

describe('yesBidAsk', () => {
  it('reads top of book from the market object', () => {
    expect(yesBidAsk(MARKET)).toEqual({ bid: 0.53, ask: 0.54 })
  })
})

describe('marketToQuote', () => {
  it('maps the YES side directly', () => {
    const quote = marketToQuote(MARKET, {
      eventKey: 'NFL-KC-LAR-2026-12-03',
      side: 'YES',
      resolutionSource: 'Official NFL result',
      asOf: '2026-11-29T00:00:00Z',
    })
    expect(quote.venue).toBe('kalshi')
    expect(quote.bidPrice).toBe(0.53)
    expect(quote.askPrice).toBe(0.54)
    expect(quote.bidSize).toBe(1200)
    expect(quote.askSize).toBe(850.5)
    expect(quote.marketUrl).toBe('https://kalshi.com/markets/KXNFLGAME-26DEC03KCLAR-KC')
    expect(quote.closeTime).toBe('2026-12-06T01:15:00Z')
    expect(quote.outcome).toBe('YES')
  })

  it('flips the book for the NO side (noBid = 1 - yesAsk, noAsk = 1 - yesBid)', () => {
    const quote = marketToQuote(MARKET, {
      eventKey: 'FED-DEC-2026-CUT50',
      side: 'NO',
      resolutionSource: 'FOMC statement',
    })
    expect(quote.bidPrice).toBeCloseTo(0.46, 10)
    expect(quote.askPrice).toBeCloseTo(0.47, 10)
    // Depth flips with the price: NO bid depth = YES ask depth, and vice versa.
    expect(quote.bidSize).toBe(850.5)
    expect(quote.askSize).toBe(1200)
  })

  it('leaves sizes undefined when the feed omits them', () => {
    const { yes_bid_size_fp, yes_ask_size_fp, ...noSizes } = MARKET
    const quote = marketToQuote(noSizes, {
      eventKey: 'X',
      side: 'YES',
      resolutionSource: 's',
    })
    expect(quote.bidSize).toBeUndefined()
    expect(quote.askSize).toBeUndefined()
  })
})

describe('KalshiClient request signing', () => {
  it('produces an RSA-PSS signature verifiable with the public key', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const client = new KalshiClient({
      keyId: 'test-key',
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    })

    let captured: Headers | null = null
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      captured = new Headers(init?.headers)
      return new Response(JSON.stringify({ market: MARKET }), { status: 200 })
    }) as typeof fetch

    try {
      await client.getMarket('KXNFLGAME-26DEC03KCLAR-KC')
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(captured).not.toBeNull()
    const headers = captured as unknown as Headers
    const key = headers.get('KALSHI-ACCESS-KEY')
    const timestamp = headers.get('KALSHI-ACCESS-TIMESTAMP')
    const signature = headers.get('KALSHI-ACCESS-SIGNATURE')
    expect(key).toBe('test-key')
    expect(timestamp).toMatch(/^\d+$/)
    expect(signature).toBeTruthy()

    const message = Buffer.from(`${timestamp}GET/trade-api/v2/markets/KXNFLGAME-26DEC03KCLAR-KC`)
    const valid = createVerify('sha256')
      .update(message)
      .verify(
        {
          key: publicKey,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        },
        Buffer.from(signature as string, 'base64'),
      )
    expect(valid).toBe(true)
  })
})
