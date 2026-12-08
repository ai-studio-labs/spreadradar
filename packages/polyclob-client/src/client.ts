import type { ClobBook, GammaMarket } from './types.js'

const DEFAULT_GAMMA_BASE_URL = 'https://gamma-api.polymarket.com'
const DEFAULT_CLOB_BASE_URL = 'https://clob.polymarket.com'
const REQUEST_TIMEOUT_MS = 10_000
const MAX_ATTEMPTS = 2

export interface PolymarketClientOptions {
  gammaBaseUrl?: string
  clobBaseUrl?: string
}

/** Read-only client for Polymarket's public Gamma (metadata) and CLOB (books) APIs. */
export class PolymarketClient {
  private readonly gammaBaseUrl: string
  private readonly clobBaseUrl: string

  constructor(options: PolymarketClientOptions = {}) {
    this.gammaBaseUrl = options.gammaBaseUrl ?? DEFAULT_GAMMA_BASE_URL
    this.clobBaseUrl = options.clobBaseUrl ?? DEFAULT_CLOB_BASE_URL
  }

  async getMarketBySlug(slug: string): Promise<GammaMarket | null> {
    const markets = await this.fetchJson<GammaMarket[]>(
      `${this.gammaBaseUrl}/markets?slug=${encodeURIComponent(slug)}`,
    )
    return markets[0] ?? null
  }

  async getMarketByConditionId(conditionId: string): Promise<GammaMarket | null> {
    const markets = await this.fetchJson<GammaMarket[]>(
      `${this.gammaBaseUrl}/markets?condition_ids=${encodeURIComponent(conditionId)}`,
    )
    return markets[0] ?? null
  }

  async listActiveMarkets(limit = 100): Promise<GammaMarket[]> {
    return this.fetchJson<GammaMarket[]>(
      `${this.gammaBaseUrl}/markets?active=true&closed=false&limit=${limit}&order=volume24hr&ascending=false`,
    )
  }

  async getBook(tokenId: string): Promise<ClobBook> {
    return this.fetchJson<ClobBook>(`${this.clobBaseUrl}/book?token_id=${encodeURIComponent(tokenId)}`)
  }

  async getBooks(tokenIds: string[]): Promise<ClobBook[]> {
    return this.fetchJson<ClobBook[]>(`${this.clobBaseUrl}/books`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(tokenIds.map((token_id) => ({ token_id }))),
    })
  }

  private async fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
    let lastError: unknown
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
        if (!response.ok) {
          throw new Error(`Polymarket ${response.status} ${response.statusText} for ${url}`)
        }
        return (await response.json()) as T
      } catch (error) {
        lastError = error
      }
    }
    throw lastError
  }
}
