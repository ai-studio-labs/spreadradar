import type {
  PmUsBbo,
  PmUsBboResponse,
  PmUsBook,
  PmUsBookResponse,
  PmUsEvent,
  PmUsLeagueEventsResponse,
} from './types.js'

export const PM_US_GATEWAY_BASE_URL = 'https://gateway.polymarket.us'
const REQUEST_TIMEOUT_MS = 10_000

export interface PolymarketUsClientOptions {
  baseUrl?: string
}

/** Keyless public market-data client for the CFTC-regulated Polymarket US exchange. */
export class PolymarketUsClient {
  private readonly baseUrl: string

  constructor(options: PolymarketUsClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? PM_US_GATEWAY_BASE_URL
  }

  async getLeagueEvents(leagueSlug: 'nfl' | 'nba' | string): Promise<PmUsEvent[]> {
    const response = await this.fetchJson<PmUsLeagueEventsResponse>(
      `/v2/leagues/${encodeURIComponent(leagueSlug)}/events`,
    )
    return response.events ?? []
  }

  async getMarketBbo(slug: string): Promise<PmUsBbo> {
    const response = await this.fetchJson<PmUsBboResponse>(
      `/v1/markets/${encodeURIComponent(slug)}/bbo`,
    )
    if (!response.marketData) throw new Error(`Polymarket US BBO missing for ${slug}`)
    return response.marketData
  }

  async getMarketBook(slug: string): Promise<PmUsBook> {
    const response = await this.fetchJson<PmUsBookResponse>(
      `/v1/markets/${encodeURIComponent(slug)}/book`,
    )
    if (!response.marketData) throw new Error(`Polymarket US book missing for ${slug}`)
    return response.marketData
  }

  private async fetchJson<T>(path: string): Promise<T> {
    const maxAttempts = 3
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const response = await fetch(`${this.baseUrl}${path}`, {
        headers: { 'user-agent': 'spreadradar/0.1 (+https://spreadradar.ailabs.it.com)' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (response.ok) return (await response.json()) as T

      const retryable = response.status === 429 || response.status >= 500
      if (!retryable || attempt === maxAttempts - 1) {
        throw new Error(`Polymarket US GET ${path} failed: ${response.status}`)
      }
      const backoffMs = 300 * 2 ** attempt + Math.floor(Math.random() * 200)
      await new Promise((resolve) => setTimeout(resolve, backoffMs))
    }
    throw new Error(`Polymarket US GET ${path} failed`)
  }
}
