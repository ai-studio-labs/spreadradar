/**
 * Raw Polymarket API shapes, as observed against the live APIs (2026-11).
 * Gamma double-encodes several array fields as JSON strings — parse them with
 * parseGammaJsonArray from normalize.ts, never directly.
 */

export interface GammaMarket {
  id: string
  question: string
  conditionId: string
  slug: string
  /** Full market rules text, including the resolution source. */
  description: string
  /** Often empty — the rules text in `description` is the reliable source. */
  resolutionSource: string
  endDate: string
  startDate: string
  /** JSON-string array, e.g. "[\"Yes\", \"No\"]". */
  outcomes: string | string[]
  /** JSON-string array of implied prices, aligned with `outcomes`. */
  outcomePrices: string | string[]
  /** JSON-string array of ERC-1155 token ids, aligned with `outcomes`. */
  clobTokenIds: string | string[]
  /** Parent event(s); the first event's slug is the canonical page URL. */
  events?: Array<{ slug?: string }>
  active: boolean
  closed: boolean
  enableOrderBook: boolean
  acceptingOrders: boolean
  volumeNum?: number
  liquidityNum?: number
  orderPriceMinTickSize?: number
  orderMinSize?: number
}

export interface ClobBookLevel {
  price: string
  size: string
}

export interface ClobBook {
  market: string // condition id
  asset_id: string // token id
  timestamp: string // ms epoch, as string
  hash: string
  bids: ClobBookLevel[]
  asks: ClobBookLevel[]
}
