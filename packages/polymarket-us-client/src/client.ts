import type { KeyObject } from 'node:crypto'
import { buildPmUsAuthHeaders, parsePmUsPrivateKey, type PolymarketUsCredentials } from './auth.js'
import type {
  PmUsBalancesResponse,
  PmUsBbo,
  PmUsBboResponse,
  PmUsBook,
  PmUsBookResponse,
  PmUsEvent,
  PmUsGetOrderResponse,
  PmUsLeagueEventsResponse,
  PmUsOpenOrdersResponse,
  PmUsOrder,
  PmUsOrderPreviewRequest,
  PmUsOrderPreviewResponse,
  PmUsOrderResponse,
  PmUsPositionsResponse,
} from './types.js'

export const PM_US_GATEWAY_BASE_URL = 'https://gateway.polymarket.us'
export const PM_US_API_BASE_URL = 'https://api.polymarket.us'
const REQUEST_TIMEOUT_MS = 10_000
const LEAGUE_EVENTS_PAGE_SIZE = 100

export interface PolymarketUsClientOptions {
  baseUrl?: string
  credentials?: PolymarketUsCredentials
}

/**
 * Client for the CFTC-regulated Polymarket US exchange. Keyless against
 * gateway.polymarket.us by default; with `credentials`, Ed25519-signed against
 * api.polymarket.us (20 req/s per-key budget + portfolio/order endpoints).
 *
 * Write safety: `previewOrder` never executes. `placeOrder` and
 * `cancelAllOrders` are explicit caller-invoked writes and NEVER auto-retry on
 * 429/5xx/network errors — the caller must reconcile via `getOpenOrders` and
 * reuse the same `Idempotency-Key` rather than risk a duplicate order.
 */
export class PolymarketUsClient {
  private readonly baseUrl: string
  private readonly credentials?: PolymarketUsCredentials
  private readonly privateKey?: KeyObject

  constructor(options: PolymarketUsClientOptions = {}) {
    this.credentials = options.credentials
    this.privateKey = options.credentials ? parsePmUsPrivateKey(options.credentials.secretKey) : undefined
    this.baseUrl = options.baseUrl ?? (options.credentials ? PM_US_API_BASE_URL : PM_US_GATEWAY_BASE_URL)
  }

  /**
   * Route paths to the host that actually serves them: /v2/leagues/* only
   * exists on gateway.polymarket.us (404 on api.polymarket.us); authenticated
   * /v1/markets/*, /v1/portfolio/*, and /v1/order/* live on api.polymarket.us.
   */
  private baseUrlFor(path: string): string {
    if (
      path.startsWith('/v2/leagues/') ||
      path.startsWith('/v1/events') ||
      path.startsWith('/v1/search')
    ) {
      return PM_US_GATEWAY_BASE_URL
    }
    if (this.credentials && (path.startsWith('/v1/portfolio/') || path.startsWith('/v1/order'))) {
      return PM_US_API_BASE_URL
    }
    return this.baseUrl
  }

  /** Fast keyless event+market search (~150ms) — used by the hourly non-sports watcher. */
  async searchEvents(query: string, limit = 20): Promise<PmUsEvent[]> {
    const response = await this.fetchJson<PmUsLeagueEventsResponse>(
      'GET',
      `/v1/search?query=${encodeURIComponent(query)}&limit=${limit}`,
    )
    return response.events ?? []
  }

  /** Keyless event+markets lookup by event slug (works for sports AND macro/crypto/politics). */
  async getEventBySlug(slug: string): Promise<PmUsEvent> {
    const response = await this.fetchJson<PmUsLeagueEventsResponse>(
      'GET',
      `/v1/events?slug=${encodeURIComponent(slug)}`,
    )
    const event = (response.events ?? []).find((e) => e.slug === slug) ?? response.events?.[0]
    if (!event) throw new Error(`Polymarket US event not found for slug: ${slug}`)
    return event
  }

  /** Public paginated event discovery across ALL categories (defaults to non-closed events). */
  async listEvents(params: { limit?: number; maxPages?: number; closed?: boolean } = {}): Promise<PmUsEvent[]> {
    const limit = params.limit ?? LEAGUE_EVENTS_PAGE_SIZE
    const maxPages = params.maxPages ?? 40
    const closedFilter = params.closed === undefined ? '&closed=false' : `&closed=${params.closed}`
    const events: PmUsEvent[] = []
    const seen = new Set<string>()
    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      const response = await this.fetchJson<PmUsLeagueEventsResponse>(
        'GET',
        `/v1/events?limit=${limit}&offset=${pageIdx * limit}${closedFilter}`,
      )
      const page = response.events ?? []
      for (const event of page) {
        if (seen.has(event.slug)) continue
        seen.add(event.slug)
        events.push(event)
      }
      if (page.length < limit) break
    }
    return events
  }

  async getLeagueEvents(leagueSlug: 'nfl' | 'nba' | 'nhl' | string): Promise<PmUsEvent[]> {
    const events: PmUsEvent[] = []
    const seen = new Set<string>()
    for (let offset = 0; ; offset += LEAGUE_EVENTS_PAGE_SIZE) {
      const response = await this.fetchJson<PmUsLeagueEventsResponse>(
        'GET',
        `/v2/leagues/${encodeURIComponent(leagueSlug)}/events?limit=${LEAGUE_EVENTS_PAGE_SIZE}&offset=${offset}`,
      )
      const page = response.events ?? []
      for (const event of page) {
        if (seen.has(event.slug)) continue
        seen.add(event.slug)
        events.push(event)
      }
      if (page.length < LEAGUE_EVENTS_PAGE_SIZE) break
    }
    return events
  }

  async getMarketBbo(slug: string): Promise<PmUsBbo> {
    const response = await this.fetchJson<PmUsBboResponse>(
      'GET',
      `/v1/markets/${encodeURIComponent(slug)}/bbo`,
    )
    if (!response.marketData) throw new Error(`Polymarket US BBO missing for ${slug}`)
    return response.marketData
  }

  async getMarketBbos(
    slugs: string[],
    concurrency = 8,
  ): Promise<Array<{ slug: string; bbo?: PmUsBbo; error?: string }>> {
    const out: Array<{ slug: string; bbo?: PmUsBbo; error?: string }> = new Array(slugs.length)
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < slugs.length) {
        const index = next++
        const slug = slugs[index]!
        try {
          out[index] = { slug, bbo: await this.getMarketBbo(slug) }
        } catch (err) {
          out[index] = { slug, error: err instanceof Error ? err.message : String(err) }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, slugs.length)) }, worker))
    return out
  }

  async getMarketBook(slug: string): Promise<PmUsBook> {
    const response = await this.fetchJson<PmUsBookResponse>(
      'GET',
      `/v1/markets/${encodeURIComponent(slug)}/book`,
    )
    if (!response.marketData) throw new Error(`Polymarket US book missing for ${slug}`)
    return response.marketData
  }

  /** Read-only account positions (requires credentials). */
  async getPortfolioPositions(): Promise<PmUsPositionsResponse> {
    this.requireCredentials()
    return this.fetchJson<PmUsPositionsResponse>('GET', '/v1/portfolio/positions')
  }

  /** Non-executing order validation + fee quote (requires credentials; never places an order). */
  async previewOrder(order: PmUsOrderPreviewRequest): Promise<PmUsOrderPreviewResponse> {
    this.requireCredentials()
    return this.fetchJson<PmUsOrderPreviewResponse>('POST', '/v1/order/preview', { request: order })
  }

  /** Read-only USD balances (requires credentials). */
  async getBalances(): Promise<PmUsBalancesResponse> {
    this.requireCredentials()
    return this.fetchJson<PmUsBalancesResponse>('GET', '/v1/account/balances')
  }

  /** Read-only open orders (requires credentials). */
  async getOpenOrders(): Promise<PmUsOpenOrdersResponse> {
    this.requireCredentials()
    return this.fetchJson<PmUsOpenOrdersResponse>('GET', '/v1/orders/open')
  }

  /** Read-only single-order lookup for fill/timeout reconciliation (requires credentials). */
  async getOrder(orderId: string): Promise<PmUsOrder> {
    this.requireCredentials()
    const response = await this.fetchJson<PmUsGetOrderResponse>(
      'GET',
      `/v1/order/${encodeURIComponent(orderId)}`,
    )
    return response.order
  }

  /**
   * Submit a live order (bare body per official SDK; `Idempotency-Key` header
   * dedupes retries for 24h). `price.value` is ALWAYS the YES-side price even
   * for `ORDER_INTENT_BUY_SHORT` (buy NO). Never auto-retried: on timeout/5xx,
   * reconcile via `getOpenOrders()` and reuse the SAME idempotencyKey.
   */
  async placeOrder(order: PmUsOrderPreviewRequest, idempotencyKey: string): Promise<PmUsOrderResponse> {
    this.requireCredentials()
    if (!idempotencyKey || Buffer.byteLength(idempotencyKey, 'utf8') > 255) {
      throw new Error('placeOrder requires a non-empty Idempotency-Key (<= 255 bytes)')
    }
    return this.fetchJson<PmUsOrderResponse>('POST', '/v1/orders', order, {
      extraHeaders: { 'Idempotency-Key': idempotencyKey },
      retry: false,
    })
  }

  /** Cancel all open orders (optionally scoped to `slugs`; empty/omitted = all). Never auto-retried. */
  async cancelAllOrders(slugs?: string[]): Promise<Record<string, unknown>> {
    this.requireCredentials()
    return this.fetchJson<Record<string, unknown>>(
      'POST',
      '/v1/orders/open/cancel',
      slugs && slugs.length > 0 ? { slugs } : {},
      { retry: false },
    )
  }

  private requireCredentials(): void {
    if (!this.credentials) throw new Error('Polymarket US credentials are required for this endpoint')
  }

  private async fetchJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    options: { extraHeaders?: Record<string, string>; retry?: boolean } = {},
  ): Promise<T> {
    const maxAttempts = options.retry === false ? 1 : 3
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const headers: Record<string, string> = {
        'user-agent': 'spreadradar/0.1 (+https://spreadradar.ailabs.it.com)',
        ...options.extraHeaders,
      }
      if (body !== undefined) headers['content-type'] = 'application/json'
      const baseUrl = this.baseUrlFor(path)
      if (this.credentials && this.privateKey && baseUrl === PM_US_API_BASE_URL) {
        Object.assign(headers, buildPmUsAuthHeaders(method, path, this.credentials, Date.now(), this.privateKey))
      }

      const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (response.ok) return (await response.json()) as T

      const retryable = options.retry !== false && (response.status === 429 || response.status >= 500)
      if (!retryable || attempt === maxAttempts - 1) {
        const detail = await response.text().catch(() => '')
        throw new Error(
          `Polymarket US ${method} ${path} failed: ${response.status}${detail ? ` ${detail.slice(0, 200)}` : ''}`,
        )
      }
      const backoffMs = 300 * 2 ** attempt + Math.floor(Math.random() * 200)
      await new Promise((resolve) => setTimeout(resolve, backoffMs))
    }
    throw new Error(`Polymarket US ${method} ${path} failed`)
  }
}
