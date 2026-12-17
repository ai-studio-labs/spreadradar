import type { KeyObject } from 'node:crypto'
import { buildPmUsAuthHeaders, parsePmUsPrivateKey, type PolymarketUsCredentials } from './auth.js'
import type {
  PmUsBbo,
  PmUsBboResponse,
  PmUsBook,
  PmUsBookResponse,
  PmUsEvent,
  PmUsLeagueEventsResponse,
  PmUsOrderPreviewRequest,
  PmUsOrderPreviewResponse,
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
 * Public market-data client for the CFTC-regulated Polymarket US exchange.
 * Keyless against gateway.polymarket.us by default; when `credentials` are
 * supplied, requests are Ed25519-signed against api.polymarket.us (20 req/s
 * per-key budget + portfolio/order-preview endpoints). Never places orders —
 * the only write-shaped endpoint exposed here is the non-executing preview.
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
    if (path.startsWith('/v2/leagues/')) return PM_US_GATEWAY_BASE_URL
    if (this.credentials && (path.startsWith('/v1/portfolio/') || path.startsWith('/v1/order'))) {
      return PM_US_API_BASE_URL
    }
    return this.baseUrl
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

  private requireCredentials(): void {
    if (!this.credentials) throw new Error('Polymarket US credentials are required for this endpoint')
  }

  private async fetchJson<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const maxAttempts = 3
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const headers: Record<string, string> = {
        'user-agent': 'spreadradar/0.1 (+https://spreadradar.ailabs.it.com)',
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

      const retryable = response.status === 429 || response.status >= 500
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
