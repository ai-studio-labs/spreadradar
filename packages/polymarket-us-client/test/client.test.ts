import { afterEach, describe, expect, it, vi } from 'vitest'
import { PolymarketUsClient } from '../src/client.js'

const CREDS = {
  keyId: '4b402442-3b54-4ed8-a93e-ec04ce2199ba',
  secretKey: Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex').toString('base64'),
}

function mockFetchJson(payload: unknown) {
  const calls: Array<{ url: string; headers: Record<string, string>; body?: string }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { headers: Record<string, string>; body?: string }) => {
      calls.push({ url, headers: init.headers, body: init.body })
      return new Response(JSON.stringify(payload), { status: 200 })
    }),
  )
  return calls
}

describe('PolymarketUsClient host routing & auth', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('routes /v2/leagues/* to gateway.polymarket.us even when authenticated', async () => {
    const calls = mockFetchJson({ events: [] })
    const client = new PolymarketUsClient({ credentials: CREDS })
    await client.getLeagueEvents('nba')
    expect(calls[0]!.url).toBe('https://gateway.polymarket.us/v2/leagues/nba/events?limit=100&offset=0')
    expect(calls[0]!.headers['X-PM-Access-Key']).toBeUndefined()
  })

  it('paginates league events past the 10-event default so later same-day games are not dropped', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: String(i), slug: `nba-game-${i}`, title: `Game ${i}` }))
    const page2 = [{ id: '100', slug: 'nba-lal-min-2026-12-16', title: 'Lakers vs Timberwolves' }]
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url)
        const offset = new URL(url).searchParams.get('offset')
        return new Response(JSON.stringify({ events: offset === '0' ? page1 : page2 }), { status: 200 })
      }),
    )
    const events = await new PolymarketUsClient().getLeagueEvents('nba')
    expect(urls).toEqual([
      'https://gateway.polymarket.us/v2/leagues/nba/events?limit=100&offset=0',
      'https://gateway.polymarket.us/v2/leagues/nba/events?limit=100&offset=100',
    ])
    expect(events).toHaveLength(101)
    expect(events.at(-1)?.slug).toBe('nba-lal-min-2026-12-16')
  })

  it('routes authenticated /book to api.polymarket.us with X-PM-* headers, and keyless to gateway', async () => {
    const authedCalls = mockFetchJson({ marketData: { marketSlug: 'aec-nba-sa-cle-2026-12-15', bids: [], offers: [] } })
    await new PolymarketUsClient({ credentials: CREDS }).getMarketBook('aec-nba-sa-cle-2026-12-15')
    expect(authedCalls[0]!.url).toBe('https://api.polymarket.us/v1/markets/aec-nba-sa-cle-2026-12-15/book')
    expect(authedCalls[0]!.headers['X-PM-Access-Key']).toBe(CREDS.keyId)
    expect(authedCalls[0]!.headers['X-PM-Signature']).toBeTruthy()

    const keylessCalls = mockFetchJson({ marketData: { marketSlug: 'aec-nba-sa-cle-2026-12-15', bids: [], offers: [] } })
    await new PolymarketUsClient().getMarketBook('aec-nba-sa-cle-2026-12-15')
    expect(keylessCalls[0]!.url).toBe('https://gateway.polymarket.us/v1/markets/aec-nba-sa-cle-2026-12-15/book')
    expect(keylessCalls[0]!.headers['X-PM-Access-Key']).toBeUndefined()
  })

  it('wraps order previews in { request } on api.polymarket.us without ever calling /v1/orders', async () => {
    const calls = mockFetchJson({ order: { state: 'ORDER_STATE_PENDING_NEW' } })
    const client = new PolymarketUsClient({ credentials: CREDS })
    await client.previewOrder({
      marketSlug: 'aec-nfl-sf-lac-2026-12-17',
      type: 'ORDER_TYPE_LIMIT',
      price: { value: '0.86', currency: 'USD' },
      quantity: 1,
      tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL',
      intent: 'ORDER_INTENT_BUY_LONG',
    })
    expect(calls[0]!.url).toBe('https://api.polymarket.us/v1/order/preview')
    expect(JSON.parse(calls[0]!.body!).request.marketSlug).toBe('aec-nfl-sf-lac-2026-12-17')
    expect(calls.every((c) => c.url !== 'https://api.polymarket.us/v1/orders')).toBe(true)
  })

  it('refuses account endpoints when constructed without credentials', async () => {
    const client = new PolymarketUsClient()
    await expect(client.getPortfolioPositions()).rejects.toThrow(/credentials are required/)
  })
})
