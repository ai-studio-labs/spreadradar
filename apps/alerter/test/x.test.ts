import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ArbSignal } from '@spreadradar/domain'
import { buildOAuth1Header, formatRecapTweet, formatTweet, weightedTweetLength, XClient, type XCredentials } from '../src/x.js'
import { newStoredSignal } from '@spreadradar/storage'

const CREDS: XCredentials = {
  apiKey: 'test-api-key',
  apiSecret: 'test-api-secret',
  accessToken: 'test-access-token',
  accessTokenSecret: 'test-access-secret',
}

describe('buildOAuth1Header', () => {
  it('produces a deterministic, correctly-structured OAuth 1.0a header', () => {
    const header = buildOAuth1Header('POST', 'https://api.x.com/2/tweets', CREDS, 'fixed-nonce', '1700000000')

    expect(header.startsWith('OAuth ')).toBe(true)
    for (const field of [
      'oauth_consumer_key="test-api-key"',
      'oauth_nonce="fixed-nonce"',
      'oauth_signature_method="HMAC-SHA1"',
      'oauth_timestamp="1700000000"',
      'oauth_token="test-access-token"',
      'oauth_version="1.0"',
      'oauth_signature="',
    ]) {
      expect(header).toContain(field)
    }

    // Independently recompute the signature from first principles.
    const paramString = [
      'oauth_consumer_key=test-api-key',
      'oauth_nonce=fixed-nonce',
      'oauth_signature_method=HMAC-SHA1',
      'oauth_timestamp=1700000000',
      'oauth_token=test-access-token',
      'oauth_version=1.0',
    ].join('&')
    const baseString = `POST&${encodeURIComponent('https://api.x.com/2/tweets')}&${encodeURIComponent(paramString)}`
    const expected = createHmac('sha1', 'test-api-secret&test-access-secret')
      .update(baseString)
      .digest('base64')
    expect(header).toContain(`oauth_signature="${encodeURIComponent(expected)}"`)
  })

  it('percent-encodes special characters per RFC 3986', () => {
    const header = buildOAuth1Header(
      'POST',
      'https://api.x.com/2/tweets',
      { ...CREDS, apiKey: 'key!with*special(s)' },
      'n',
      '1',
    )
    expect(header).toContain('key%21with%2Aspecial%28s%29')
  })
})

const SIGNAL: ArbSignal = {
  signalId: 'sig_abc',
  eventKey: 'NFL-KC-LAR-2026-12-03',
  detectedAt: '2026-11-29T21:42:00.000Z',
  direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket', cheapYesAsk: 0.5, expensiveNoAsk: 0.46 },
  grossCost: 0.96,
  fees: 0.01,
  netCost: 0.97,
  grossEdgePct: 0.04,
  netEdgePct: 0.031,
  estContracts: 1030,
  pair: {
    eventKey: 'NFL-KC-LAR-2026-12-03',
    quotes: [
      {
        venue: 'kalshi', eventKey: 'X', marketId: 'K', marketQuestion: 'q', outcome: 'YES',
        bidPrice: 0.49, askPrice: 0.5, closeTime: '2026-12-06T01:15:00Z', resolutionSource: 'Official NFL result', asOf: '2026-11-29T21:42:00Z',
      },
      {
        venue: 'polymarket', eventKey: 'X', marketId: 'P', marketQuestion: 'q', outcome: 'YES',
        bidPrice: 0.53, askPrice: 0.54, closeTime: '2026-12-04T01:15:00Z', resolutionSource: 'Official NFL result', asOf: '2026-11-29T21:42:00Z',
      },
    ],
    resolutionAudit: { audited: true, auditor: 't', auditedAt: '2026-11-29T00:00:00Z', notes: 'ok' },
    active: true,
  },
}

describe('formatTweet', () => {
  it('is compact, informative, and within the 280-char limit', () => {
    const tweet = formatTweet(SIGNAL, 'https://example.com/log')
    expect(tweet.length).toBeLessThanOrEqual(280)
    expect(tweet).toContain('3.1% cross-venue edge')
    expect(tweet).toContain('NFL-KC-LAR-2026-12-03')
    expect(tweet).toContain('YES Kalshi @ 0.500 + NO Polymarket @ 0.460')
    expect(tweet).toContain('https://example.com/log')
  })

  it('stays within the limit even with a very long event key', () => {
    const tweet = formatTweet({ ...SIGNAL, eventKey: 'A'.repeat(200) }, 'https://example.com/log')
    expect(tweet.length).toBeLessThanOrEqual(280)
  })

  it('includes compact depth when sizes are known', () => {
    const tweet = formatTweet({ ...SIGNAL, maxContracts: 531069, maxProfitUsd: 16461.14 }, 'https://example.com/log')
    expect(tweet).toContain('max ~531k ct')
    expect(tweet.length).toBeLessThanOrEqual(280)

    const millions = formatTweet({ ...SIGNAL, maxContracts: 1_234_567 }, undefined)
    expect(millions).toContain('max ~1.2M ct')

    const noDepth = formatTweet(SIGNAL, undefined)
    expect(noDepth).not.toContain('max ~')
  })

  it('discloses PM US standard fees within the 280-char limit', () => {
    const pmUsTweet = formatTweet(
      {
        ...SIGNAL,
        eventKey: 'NFL-PIT-JAC-2026-12-14-K-US',
        direction: { cheapVenue: 'polymarket_us', expensiveVenue: 'kalshi', cheapYesAsk: 0.3425, expensiveNoAsk: 0.57 },
      },
      'https://spreadradar.ailabs.it.com',
    )
    expect(pmUsTweet).toContain('YES Polymarket US @ 0.343 + NO Kalshi @ 0.570')
    expect(pmUsTweet).toContain('(PM US std API fee)')
    expect(pmUsTweet.length).toBeLessThanOrEqual(280)
    expect(formatTweet(SIGNAL, undefined)).not.toContain('PM US std API fee')
  })
})

describe('formatRecapTweet', () => {
  it('summarizes all game receipts within 280 weighted chars and discloses PM US standard fees', () => {
    const mk = (id: string, ask: number) =>
      newStoredSignal({
        ...SIGNAL,
        signalId: id,
        eventKey: 'NBA-LAL-MIN-2026-12-16-K-US',
        maxContracts: 29_978,
        direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket_us', cheapYesAsk: ask, expensiveNoAsk: 0.35 },
      })
    const tweet = formatRecapTweet('NBA-LAL-MIN-2026-12-16', [mk('s1', 0.6), mk('s2', 0.55)], 'https://spreadradar.ailabs.it.com')
    expect(weightedTweetLength(tweet)).toBeLessThanOrEqual(280)
    expect(tweet).toContain('🏁 NBA-LAL-MIN-2026-12-16 — final receipts')
    expect(tweet).toContain('2 cross-venue edges logged')
    expect(tweet).toContain('net of fees, PM US std fee)')
    expect(tweet).toContain('~30k ct')
    expect(tweet).toContain('https://spreadradar.ailabs.it.com')
  })

  it('handles singular receipts and very long game keys within the limit', () => {
    const single = formatRecapTweet('A'.repeat(200), [newStoredSignal(SIGNAL)], 'https://spreadradar.ailabs.it.com')
    expect(weightedTweetLength(single)).toBeLessThanOrEqual(280)
    expect(formatRecapTweet('NFL-SF-LAC-2026-12-17', [newStoredSignal(SIGNAL)])).toContain('1 cross-venue edge logged')
  })
})

describe('XClient threads', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('weightedTweetLength counts URLs as 23 chars like X', () => {
    const url = 'https://ailabs.it.com/notes/kalshi-vs-polymarket-fees.html'
    expect(weightedTweetLength(`Read ${url}`)).toBe('Read '.length + 23)
  })

  it('postTweet omits reply by default and includes in_reply_to_tweet_id when given', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>)
      return new Response(JSON.stringify({ data: { id: `tw_${bodies.length}` } }), { status: 200 })
    }))

    const client = new XClient(CREDS)
    await client.postTweet('hello')
    await client.postTweet('world', 'tw_1')

    expect(bodies[0]).toEqual({ text: 'hello' })
    expect(bodies[1]).toEqual({ text: 'world', reply: { in_reply_to_tweet_id: 'tw_1' } })
  })

  it('postThread chains each tweet to the previous id', async () => {
    const bodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>)
      return new Response(JSON.stringify({ data: { id: `id_${bodies.length}` } }), { status: 200 })
    }))

    const ids = await new XClient(CREDS).postThread(['one', 'two', 'three'], 0)
    expect(ids).toEqual(['id_1', 'id_2', 'id_3'])
    expect(bodies[0]).toEqual({ text: 'one' })
    expect(bodies[1]).toEqual({ text: 'two', reply: { in_reply_to_tweet_id: 'id_1' } })
    expect(bodies[2]).toEqual({ text: 'three', reply: { in_reply_to_tweet_id: 'id_2' } })
  })
})
