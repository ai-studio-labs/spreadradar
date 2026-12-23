import { constants, createPrivateKey, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import type {
  BookSide,
  CancelledOrder,
  CancelOrderV2Response,
  CreateOrderParams,
  CreateOrderV2Response,
  KalshiBalanceResponse,
  KalshiEvent,
  KalshiFill,
  KalshiListResponse,
  KalshiMarket,
  KalshiMarketPosition,
  KalshiOrder,
  KalshiOrderbook,
  KalshiPositionsResponse,
  KalshiSettlement,
  OrderAction,
  OrderSide,
  PlacedOrder,
  TimeInForce,
  V2TimeInForce,
} from './types.js'

const DEFAULT_BASE_URL = 'https://api.elections.kalshi.com/trade-api/v2'
/** Kalshi's recommended trading host (production portfolio/order traffic). */
export const KALSHI_PROD_BASE_URL = 'https://external-api.kalshi.com/trade-api/v2'
/** Demo environment: fake money, near-identical endpoints, separate keys. */
export const KALSHI_DEMO_BASE_URL = 'https://external-api.demo.kalshi.co/trade-api/v2'
const REQUEST_TIMEOUT_MS = 10_000
const MAX_ATTEMPTS = 2

export interface KalshiClientOptions {
  baseUrl?: string
  /** Optional API credentials. Market data reads work without them. */
  keyId?: string
  privateKeyPem?: string
}

export interface KalshiShardBalance {
  exchangeIndex: number
  balanceDollars: number
}

interface ParsedBalance {
  balanceDollars: number
  /** Per-shard balances when the venue reports them (Kalshi exchange indexes). */
  balanceBreakdown?: KalshiShardBalance[]
  raw: KalshiBalanceResponse
}

interface ParsedPosition {
  ticker: string
  positionContracts: number
  exposureDollars: number
  raw: KalshiMarketPosition
}

/**
 * Kalshi Trade API v2 client. Market data reads are unauthenticated; portfolio
 * and order endpoints sign every request (RSA-PSS or Ed25519 — auto-detected
 * from the private key, since Kalshi issues both key types in 2026).
 *
 * Signing base string: `${timestampMs}${METHOD}${path}` where path INCLUDES
 * the /trade-api/v2 prefix and EXCLUDES the query string (test-verified).
 */
export class KalshiClient {
  private readonly baseUrl: string
  private readonly keyId?: string
  private readonly privateKey?: KeyObject
  private readonly signingAlgorithm?: 'rsa-pss' | 'ed25519'

  constructor(options: KalshiClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL
    this.keyId = options.keyId
    if (options.privateKeyPem) {
      this.privateKey = createPrivateKey(options.privateKeyPem)
      const keyType = this.privateKey.asymmetricKeyType
      if (keyType === 'rsa') this.signingAlgorithm = 'rsa-pss'
      else if (keyType === 'ed25519') this.signingAlgorithm = 'ed25519'
      else throw new Error(`Unsupported Kalshi key type: ${keyType} (expected RSA or Ed25519)`)
    }
  }

  /* ---------- public market data ---------- */

  async getMarket(ticker: string): Promise<KalshiMarket> {
    const response = await this.fetchJson<{ market: KalshiMarket }>(
      `${this.baseUrl}/markets/${encodeURIComponent(ticker)}`,
    )
    return response.market
  }

  async listMarkets(params: { eventTicker?: string; seriesTicker?: string; limit?: number } = {}): Promise<KalshiMarket[]> {
    const query = new URLSearchParams()
    if (params.eventTicker) query.set('event_ticker', params.eventTicker)
    if (params.seriesTicker) query.set('series_ticker', params.seriesTicker)
    query.set('limit', String(params.limit ?? 100))
    const response = await this.fetchJson<KalshiListResponse<KalshiMarket>>(`${this.baseUrl}/markets?${query}`)
    return response.markets ?? []
  }

  async listEvents(params: { seriesTicker: string; status?: string; limit?: number }): Promise<KalshiEvent[]> {
    const query = new URLSearchParams({ series_ticker: params.seriesTicker, limit: String(params.limit ?? 50) })
    if (params.status) query.set('status', params.status)
    const response = await this.fetchJson<KalshiListResponse<KalshiEvent>>(`${this.baseUrl}/events?${query}`)
    return response.events ?? []
  }

  async getOrderbook(ticker: string): Promise<KalshiOrderbook> {
    return this.fetchJson<KalshiOrderbook>(
      `${this.baseUrl}/markets/${encodeURIComponent(ticker)}/orderbook`,
    )
  }

  /* ---------- portfolio (authenticated) ---------- */

  async getBalance(): Promise<ParsedBalance> {
    const raw = await this.request<KalshiBalanceResponse>('GET', `${this.baseUrl}/portfolio/balance`)
    const balanceDollars =
      raw.balance_dollars !== undefined ? Number(raw.balance_dollars) : (raw.balance ?? 0) / 100
    const balanceBreakdown = Array.isArray(raw.balance_breakdown)
      ? raw.balance_breakdown.map((row) => ({
          exchangeIndex: Number(row.exchange_index),
          balanceDollars: Number(row.balance),
        }))
      : undefined
    return { balanceDollars, balanceBreakdown, raw }
  }

  /**
   * Move cash between exchange indexes ("shards") within this account. Required since
   * Kalshi stopped auto-funding API orders: a market's `exchange_index` (on its payload)
   * must hold balance or orders reject with `insufficient_shard_balance` (live 2026-12-23).
   * Endpoint + schema verified live against the venue's validation errors:
   * POST /portfolio/intra_exchange_instance_transfer
   * { amount (CENTICENTS — hundredths of a cent), source/destination ("event_contract" |
   *   "margined"), source_exchange_shard, destination_exchange_shard }.
   */
  async transferToExchangeIndex(params: {
    exchangeIndex: number
    amountDollars: number
    sourceExchangeIndex?: number
  }): Promise<{ exchangeIndex: number; amountDollars: number; raw: Record<string, unknown> }> {
    const amountCenticents = Math.round(params.amountDollars * 10_000)
    const sourceIndex = params.sourceExchangeIndex ?? 0
    if (!Number.isInteger(params.exchangeIndex) || params.exchangeIndex < 0) {
      throw new Error(`exchangeIndex must be a non-negative integer, got ${params.exchangeIndex}`)
    }
    if (!Number.isInteger(sourceIndex) || sourceIndex < 0) {
      throw new Error(`sourceExchangeIndex must be a non-negative integer, got ${sourceIndex}`)
    }
    if (!Number.isFinite(amountCenticents) || amountCenticents <= 0) {
      throw new Error(`amountDollars must be positive, got ${params.amountDollars}`)
    }
    const raw = await this.request<Record<string, unknown>>(
      'POST',
      `${this.baseUrl}/portfolio/intra_exchange_instance_transfer`,
      {
        amount: amountCenticents,
        source: 'event_contract',
        destination: 'event_contract',
        source_exchange_shard: sourceIndex,
        destination_exchange_shard: params.exchangeIndex,
      },
    )
    return { exchangeIndex: params.exchangeIndex, amountDollars: amountCenticents / 10_000, raw }
  }

  async getPositions(): Promise<ParsedPosition[]> {
    const raw = await this.request<KalshiPositionsResponse>('GET', `${this.baseUrl}/portfolio/positions`)
    return (raw.market_positions ?? []).map((position) => ({
      ticker: position.ticker,
      positionContracts: Number(position.position_fp ?? position.position ?? 0),
      exposureDollars: Number(position.market_exposure_dollars ?? (position.market_exposure ?? 0) / 100),
      raw: position,
    }))
  }

  async listOrders(params: { ticker?: string; status?: string } = {}): Promise<KalshiOrder[]> {
    const query = new URLSearchParams()
    if (params.ticker) query.set('ticker', params.ticker)
    if (params.status) query.set('status', params.status)
    const suffix = query.size > 0 ? `?${query}` : ''
    const raw = await this.request<{ orders?: KalshiOrder[] }>(
      'GET',
      `${this.baseUrl}/portfolio/orders${suffix}`,
    )
    return raw.orders ?? []
  }

  /**
   * Fills (matched trades) for this account. `outcome_side` on each fill is
   * directional exposure, not buy/sell — see KalshiFill. minTs is unix seconds.
   */
  async listFills(
    params: { ticker?: string; orderId?: string; minTs?: number; limit?: number; cursor?: string } = {},
  ): Promise<KalshiFill[]> {
    const query = new URLSearchParams()
    if (params.ticker) query.set('ticker', params.ticker)
    if (params.orderId) query.set('order_id', params.orderId)
    if (params.minTs) query.set('min_ts', String(params.minTs))
    query.set('limit', String(params.limit ?? 200))
    if (params.cursor) query.set('cursor', params.cursor)
    const raw = await this.request<{ fills?: KalshiFill[] }>('GET', `${this.baseUrl}/portfolio/fills?${query}`)
    return raw.fills ?? []
  }

  /** Settlement records with the venue's cost basis — the realized-P&L source. */
  async listSettlements(
    params: { ticker?: string; minTs?: number; limit?: number; cursor?: string } = {},
  ): Promise<KalshiSettlement[]> {
    const query = new URLSearchParams()
    if (params.ticker) query.set('ticker', params.ticker)
    if (params.minTs) query.set('min_ts', String(params.minTs))
    query.set('limit', String(params.limit ?? 200))
    if (params.cursor) query.set('cursor', params.cursor)
    const raw = await this.request<{ settlements?: KalshiSettlement[] }>(
      'GET',
      `${this.baseUrl}/portfolio/settlements?${query}`,
    )
    return raw.settlements ?? []
  }

  /**
   * Place an order via the V2 single-book endpoint. Our ergonomic
   * action/side/price params are translated to BookSide + YES-side price:
   * buy YES → bid @ p; buy NO → ask @ (1 − p); sell YES → ask @ p;
   * sell NO → bid @ (1 − p).
   *
   * Idempotent by client_order_id: a retry with the same id is rejected by
   * the venue instead of double-filling — always supply a deterministic id
   * from the caller's state machine in production.
   */
  async createOrder(params: CreateOrderParams): Promise<PlacedOrder> {
    if (!Number.isInteger(params.count) || params.count <= 0) {
      throw new Error(`Order count must be a positive integer, got ${params.count}`)
    }
    if (!(params.priceDollars > 0 && params.priceDollars < 1)) {
      throw new Error(`Orders require priceDollars in (0, 1), got ${params.priceDollars}`)
    }
    const action = String(params.action).toLowerCase()
    const side = String(params.side).toLowerCase()
    if (action !== 'buy' && action !== 'sell') {
      throw new Error(`Order action must be "buy" or "sell", got ${String(params.action)}`)
    }
    if (side !== 'yes' && side !== 'no') {
      throw new Error(`Order side must be "yes" or "no", got ${String(params.side)}`)
    }
    const { bookSide, yesPrice } = toBookSide(action, side, params.priceDollars)
    const timeInForce: V2TimeInForce =
      params.type === 'market'
        ? 'immediate_or_cancel'
        : toV2TimeInForce(params.timeInForce ?? 'GTC')
    const body: Record<string, unknown> = {
      ticker: params.ticker,
      side: bookSide,
      count: params.count.toFixed(2),
      price: yesPrice.toFixed(4),
      time_in_force: timeInForce,
      self_trade_prevention_type: params.selfTradePreventionType ?? 'taker_at_cross',
      client_order_id: params.clientOrderId ?? randomUUID(),
    }
    if (params.postOnly !== undefined) body.post_only = params.postOnly
    const raw = await this.request<CreateOrderV2Response>('POST', `${this.baseUrl}/portfolio/events/orders`, body)
    return {
      orderId: raw.order_id,
      clientOrderId: raw.client_order_id,
      fillCount: Number(raw.fill_count),
      remainingCount: Number(raw.remaining_count),
      averageFillPriceDollars:
        raw.average_fill_price !== undefined ? Number(raw.average_fill_price) : undefined,
      averageFeePaidDollars: raw.average_fee_paid !== undefined ? Number(raw.average_fee_paid) : undefined,
      tsMs: raw.ts_ms,
    }
  }

  /**
   * Cancel an order. Pass marketTicker when known: cancellations are routed
   * to the exchange shard the order rests on, and a mis-routed cancel 404s
   * even though the order is still live.
   */
  async cancelOrder(orderId: string, options: { marketTicker?: string } = {}): Promise<CancelledOrder> {
    const query = new URLSearchParams()
    if (options.marketTicker) {
      query.set('market_ticker', options.marketTicker)
      query.set('exchange_index', '-1') // require auto-routing to the resting shard
    }
    const suffix = query.size > 0 ? `?${query}` : ''
    const raw = await this.request<CancelOrderV2Response>(
      'DELETE',
      `${this.baseUrl}/portfolio/events/orders/${encodeURIComponent(orderId)}${suffix}`,
    )
    return {
      orderId: raw.order_id,
      clientOrderId: raw.client_order_id,
      reducedBy: Number(raw.reduced_by),
      tsMs: raw.ts_ms,
    }
  }

  /* ---------- plumbing ---------- */

  private authHeaders(method: string, pathWithQuery: string): Record<string, string> {
    if (!this.keyId || !this.privateKey || !this.signingAlgorithm) return {}
    const timestampMs = Date.now().toString()
    const pathOnly = pathWithQuery.split('?')[0] ?? pathWithQuery
    const message = Buffer.from(`${timestampMs}${method.toUpperCase()}${pathOnly}`)
    const signature =
      this.signingAlgorithm === 'ed25519'
        ? cryptoSign(null, message, this.privateKey)
        : cryptoSign('sha256', message, {
            key: this.privateKey,
            padding: constants.RSA_PKCS1_PSS_PADDING,
            saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
          })
    return {
      'KALSHI-ACCESS-KEY': this.keyId,
      'KALSHI-ACCESS-TIMESTAMP': timestampMs,
      'KALSHI-ACCESS-SIGNATURE': signature.toString('base64'),
    }
  }

  private async request<T>(method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown): Promise<T> {
    if (!this.keyId || !this.privateKey) {
      throw new Error('Kalshi credentials required for portfolio endpoints (keyId + privateKeyPem)')
    }
    return this.fetchJson<T>(url, method, body)
  }

  private async fetchJson<T>(url: string, method: 'GET' | 'POST' | 'DELETE' = 'GET', body?: unknown): Promise<T> {
    // Kalshi's signing base string uses the full request path, including the
    // /trade-api/v2 prefix — derive it from the URL, not by stripping baseUrl.
    const parsed = new URL(url)
    const pathWithQuery = parsed.pathname + parsed.search
    const headers: Record<string, string> = {
      ...this.authHeaders(method, pathWithQuery),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    }
    // Never blind-retry order/cancel writes: a timed-out POST may have filled,
    // and an immediate retry would surface a duplicate-client_order_id error
    // that masks the real fill. Callers reconcile writes via listOrders/listFills.
    const maxAttempts = method === 'GET' ? MAX_ATTEMPTS : 1
    let lastError: unknown
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await fetch(url, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
        if (!response.ok) {
          const detail = await response.text().catch(() => '')
          throw new Error(`Kalshi ${response.status} ${response.statusText} for ${method} ${url}: ${detail.slice(0, 300)}`)
        }
        return (await response.json()) as T
      } catch (error) {
        lastError = error
      }
    }
    throw lastError
  }
}

/**
 * V2 quotes everything from the YES side of a single book: bid buys YES,
 * ask sells YES. Buying NO at price p is economically selling YES at 1 − p
 * (and requires no YES inventory — it opens a NO position).
 */
function toBookSide(action: OrderAction, side: OrderSide, priceDollars: number): { bookSide: BookSide; yesPrice: number } {
  if (action === 'buy') {
    if (side === 'yes') return { bookSide: 'bid', yesPrice: priceDollars }
    if (side === 'no') return { bookSide: 'ask', yesPrice: 1 - priceDollars }
  } else if (action === 'sell') {
    if (side === 'yes') return { bookSide: 'ask', yesPrice: priceDollars }
    if (side === 'no') return { bookSide: 'bid', yesPrice: 1 - priceDollars }
  }
  throw new Error(`Invalid order direction: action=${String(action)} side=${String(side)}`)
}

function toV2TimeInForce(value: TimeInForce): V2TimeInForce {
  switch (value) {
    case 'GTC':
      return 'good_till_canceled'
    case 'IOC':
      return 'immediate_or_cancel'
    case 'FOK':
      return 'fill_or_kill'
  }
}
