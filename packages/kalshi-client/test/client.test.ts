import { generateKeyPairSync, verify } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KalshiClient, KALSHI_DEMO_BASE_URL } from '../src/client.js'

/**
 * Fixtures follow Kalshi's authoritative OpenAPI spec (docs.kalshi.com/openapi.yaml,
 * v3.39.0) and were confirmed against the demo environment on 2026-12-02:
 * V1 order writes return 410 deprecated_v1_order_endpoint; V2 lives at
 * /portfolio/events/orders with single-book bid/ask sides.
 */

const CREATE_ORDER_RESPONSE = {
  order_id: 'ord-123',
  client_order_id: 'sr-test-1',
  fill_count: '0.00',
  remaining_count: '10.00',
  ts_ms: 1715793600123,
}

function mockFetchOnce(payload: unknown, capture?: { request?: { url: string; init?: RequestInit } }) {
  const original = globalThis.fetch
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    if (capture) capture.request = { url: String(url), init }
    return new Response(JSON.stringify(payload), { status: 200 })
  }) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Ed25519 request signing', () => {
  it('signs with Ed25519 when the private key is Ed25519 (Kalshi default for new keys)', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const client = new KalshiClient({
      keyId: 'test-key',
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      baseUrl: KALSHI_DEMO_BASE_URL,
    })

    const capture: { request?: { url: string; init?: RequestInit } } = {}
    const restore = mockFetchOnce({ balance_dollars: '1000.00' }, capture)
    try {
      await client.getBalance()
    } finally {
      restore()
    }

    const headers = new Headers(capture.request?.init?.headers)
    const timestamp = headers.get('KALSHI-ACCESS-TIMESTAMP')
    const signature = headers.get('KALSHI-ACCESS-SIGNATURE')
    expect(headers.get('KALSHI-ACCESS-KEY')).toBe('test-key')
    expect(timestamp).toMatch(/^\d+$/)
    expect(signature).toBeTruthy()

    const message = Buffer.from(`${timestamp}GET/trade-api/v2/portfolio/balance`)
    expect(verify(null, message, publicKey, Buffer.from(signature as string, 'base64'))).toBe(true)
  })
})

describe('portfolio endpoints', () => {
  const creds = () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    return {
      keyId: 'k',
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      baseUrl: KALSHI_DEMO_BASE_URL,
    }
  }

  it('getBalance parses fixed-point dollars and legacy cents', async () => {
    const client = new KalshiClient(creds())
    let restore = mockFetchOnce({ balance_dollars: '1000.50' })
    await expect(client.getBalance()).resolves.toMatchObject({ balanceDollars: 1000.5 })
    restore()

    restore = mockFetchOnce({ balance: 100050 })
    await expect(client.getBalance()).resolves.toMatchObject({ balanceDollars: 1000.5 })
    restore()
  })

  it('getPositions normalizes fixed-point and legacy shapes', async () => {
    const client = new KalshiClient(creds())
    const restore = mockFetchOnce({
      market_positions: [
        { ticker: 'KXFED-26DEC-T4.50', position_fp: '25.00', market_exposure_dollars: '2.50' },
        { ticker: 'KXNFLGAME-26DEC03KCLAR-KC', position: -10, market_exposure: 530 },
      ],
    })
    const positions = await client.getPositions()
    restore()
    expect(positions).toHaveLength(2)
    expect(positions[0]).toMatchObject({ ticker: 'KXFED-26DEC-T4.50', positionContracts: 25, exposureDollars: 2.5 })
    expect(positions[1]).toMatchObject({ positionContracts: -10, exposureDollars: 5.3 })
  })

  it('createOrder posts the V2 single-book body with an idempotency key', async () => {
    const client = new KalshiClient(creds())
    const capture: { request?: { url: string; init?: RequestInit } } = {}
    const restore = mockFetchOnce(CREATE_ORDER_RESPONSE, capture)
    const placed = await client.createOrder({
      ticker: 'KXFED-26DEC-T4.50',
      action: 'buy',
      side: 'yes',
      type: 'limit',
      count: 10,
      priceDollars: 0.01,
      clientOrderId: 'sr-test-1',
    })
    restore()

    expect(placed).toMatchObject({ orderId: 'ord-123', fillCount: 0, remainingCount: 10, tsMs: 1715793600123 })
    expect(capture.request?.init?.method).toBe('POST')
    expect(capture.request?.url).toBe(`${KALSHI_DEMO_BASE_URL}/portfolio/events/orders`)
    const body = JSON.parse(String(capture.request?.init?.body))
    expect(body).toMatchObject({
      ticker: 'KXFED-26DEC-T4.50',
      side: 'bid', // buy YES = bid on the single YES book
      count: '10.00',
      price: '0.0100',
      client_order_id: 'sr-test-1',
      time_in_force: 'good_till_canceled',
      self_trade_prevention_type: 'taker_at_cross',
    })
  })

  it('createOrder normalizes uppercase side/action and rejects unknown directions before any network call', async () => {
    const client = new KalshiClient(creds())
    const capture: { request?: { url: string; init?: RequestInit } } = {}
    const restore = mockFetchOnce(CREATE_ORDER_RESPONSE, capture)
    await client.createOrder({
      ticker: 'KXNFLGAME-26DEC13NYGSEA-SEA',
      action: 'BUY' as 'buy',
      side: 'YES' as 'yes',
      type: 'limit',
      count: 3,
      priceDollars: 0.8,
    })
    restore()
    const body = JSON.parse(String(capture.request?.init?.body))
    expect(body).toMatchObject({ side: 'bid', price: '0.8000' })

    await expect(
      client.createOrder({ ticker: 'X', action: 'buy', side: 'bogus' as 'yes', type: 'limit', count: 1, priceDollars: 0.5 }),
    ).rejects.toThrow(/Order side must be "yes" or "no"/)
  })

  it('createOrder translates buy-NO into an ask at 1 − price (single-book model)', async () => {
    const client = new KalshiClient(creds())
    const capture: { request?: { url: string; init?: RequestInit } } = {}
    const restore = mockFetchOnce(CREATE_ORDER_RESPONSE, capture)
    await client.createOrder({
      ticker: 'KXFED-26DEC-T3.75',
      action: 'buy',
      side: 'no',
      type: 'limit',
      count: 5,
      priceDollars: 0.02,
    })
    restore()
    const body = JSON.parse(String(capture.request?.init?.body))
    expect(body.side).toBe('ask')
    expect(body.price).toBe('0.9800') // NO @ 0.02 ≡ sell YES @ 0.98
    expect(body.client_order_id).toBeTruthy() // generated when omitted
  })

  it('createOrder emulates market orders as marketable IOC limits', async () => {
    const client = new KalshiClient(creds())
    const capture: { request?: { url: string; init?: RequestInit } } = {}
    const restore = mockFetchOnce(CREATE_ORDER_RESPONSE, capture)
    await client.createOrder({
      ticker: 'X',
      action: 'buy',
      side: 'yes',
      type: 'market',
      count: 1,
      priceDollars: 0.95, // worst acceptable price
    })
    restore()
    const body = JSON.parse(String(capture.request?.init?.body))
    expect(body.time_in_force).toBe('immediate_or_cancel')
    expect(body.price).toBe('0.9500')
  })

  it('createOrder validates count and price before hitting the wire', async () => {
    const client = new KalshiClient(creds())
    await expect(
      client.createOrder({ ticker: 'X', action: 'buy', side: 'yes', type: 'limit', count: 0, priceDollars: 0.5 }),
    ).rejects.toThrow('positive integer')
    await expect(
      client.createOrder({ ticker: 'X', action: 'buy', side: 'yes', type: 'limit', count: 1, priceDollars: 1.5 }),
    ).rejects.toThrow('priceDollars')
  })

  it('cancelOrder issues DELETE to the V2 path with shard auto-routing', async () => {
    const client = new KalshiClient(creds())
    const capture: { request?: { url: string; init?: RequestInit } } = {}
    const restore = mockFetchOnce(
      { order_id: 'ord-123', client_order_id: 'sr-test-1', reduced_by: '10.00', ts_ms: 1715793660456 },
      capture,
    )
    const canceled = await client.cancelOrder('ord-123', { marketTicker: 'KXFED-26DEC-T4.50' })
    restore()
    expect(capture.request?.init?.method).toBe('DELETE')
    expect(capture.request?.url).toBe(
      `${KALSHI_DEMO_BASE_URL}/portfolio/events/orders/ord-123?market_ticker=KXFED-26DEC-T4.50&exchange_index=-1`,
    )
    expect(canceled).toMatchObject({ orderId: 'ord-123', reducedBy: 10 })
  })

  it('createOrder NEVER auto-retries on HTTP 500 (caller reconciles by client_order_id)', async () => {
    const client = new KalshiClient(creds())
    const original = globalThis.fetch
    const fetchMock = vi.fn(async () => new Response('upstream error', { status: 500 }))
    globalThis.fetch = fetchMock as typeof fetch
    try {
      await expect(
        client.createOrder({
          ticker: 'KXFED-26DEC-T4.50',
          action: 'buy',
          side: 'yes',
          type: 'limit',
          count: 2,
          priceDollars: 0.5,
          clientOrderId: 'sr-no-retry-1',
          timeInForce: 'IOC',
        }),
      ).rejects.toThrow(/500/)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.fetch = original
    }
  })

  it('portfolio methods refuse to run without credentials', async () => {
    const client = new KalshiClient({ baseUrl: KALSHI_DEMO_BASE_URL })
    await expect(client.getBalance()).rejects.toThrow('credentials required')
    await expect(
      client.createOrder({ ticker: 'X', action: 'buy', side: 'yes', type: 'market', count: 1, priceDollars: 0.95 }),
    ).rejects.toThrow('credentials required')
  })

  it('listFills passes filters and parses the fills envelope', async () => {
    const client = new KalshiClient(creds())
    const capture: { request?: { url: string; init?: RequestInit } } = {}
    const restore = mockFetchOnce(
      {
        fills: [
          {
            fill_id: 'fill-1',
            order_id: 'ord-123',
            ticker: 'KXFED-26DEC-T4.50',
            outcome_side: 'yes',
            book_side: 'bid',
            count_fp: '10.00',
            yes_price_dollars: '0.0100',
            no_price_dollars: '0.9900',
            is_taker: true,
            fee_cost: '0.0001',
            created_time: '2026-12-03T18:00:00Z',
          },
        ],
        cursor: '',
      },
      capture,
    )
    const fills = await client.listFills({ orderId: 'ord-123', minTs: 1733000000 })
    restore()
    expect(capture.request?.url).toBe(
      `${KALSHI_DEMO_BASE_URL}/portfolio/fills?order_id=ord-123&min_ts=1733000000&limit=200`,
    )
    expect(fills).toHaveLength(1)
    expect(fills[0]).toMatchObject({ fill_id: 'fill-1', order_id: 'ord-123', outcome_side: 'yes', count_fp: '10.00' })
  })

  it('listSettlements parses venue cost basis and payout', async () => {
    const client = new KalshiClient(creds())
    const capture: { request?: { url: string; init?: RequestInit } } = {}
    const restore = mockFetchOnce(
      {
        settlements: [
          {
            ticker: 'KXNFLGAME-26DEC03KCLAR-KC',
            event_ticker: 'KXNFLGAME-26DEC03KCLAR',
            market_result: 'yes',
            yes_count_fp: '10.00',
            yes_total_cost_dollars: '5.3000',
            no_count_fp: '0.00',
            no_total_cost_dollars: '0.0000',
            revenue_dollars: '10.0000',
            settled_time: '2026-12-04T03:00:00Z',
            fee_cost: '0.0000',
          },
        ],
        cursor: '',
      },
      capture,
    )
    const settlements = await client.listSettlements({ minTs: 1733000000 })
    restore()
    expect(capture.request?.url).toBe(`${KALSHI_DEMO_BASE_URL}/portfolio/settlements?min_ts=1733000000&limit=200`)
    expect(settlements).toHaveLength(1)
    expect(settlements[0]).toMatchObject({ market_result: 'yes', revenue_dollars: '10.0000', fee_cost: '0.0000' })
  })
})
