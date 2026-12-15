/** Polymarket US public gateway shapes (https://gateway.polymarket.us, keyless). */

export interface PmUsMoney {
  value: string
  currency?: string
}

export interface PmUsMarket {
  slug: string
  question?: string
  description?: string
  /** Returned either as string[] or as a JSON-encoded string like '["Steelers","Jaguars"]'. */
  outcomes?: string[] | string
  outcomePrices?: string[]
  category?: string
  sportsMarketType?: string
  feeCoefficient?: number
  active?: boolean
  closed?: boolean
}

export interface PmUsEvent {
  id: string
  slug: string
  title: string
  startTime?: string
  startDate?: string
  endDate?: string
  category?: string
  markets?: PmUsMarket[]
}

export interface PmUsLeagueEventsResponse {
  events?: PmUsEvent[]
}

export interface PmUsBbo {
  marketSlug: string
  currentPx?: PmUsMoney | null
  lastTradePx?: PmUsMoney | null
  settlementPx?: PmUsMoney | null
  sharesTraded?: string
  openInterest?: string
  bestBid?: PmUsMoney | null
  bestAsk?: PmUsMoney | null
  bidDepth?: number
  askDepth?: number
  longQuote?: PmUsMoney | null
  shortQuote?: PmUsMoney | null
  state?: string
}

export interface PmUsBboResponse {
  marketData?: PmUsBbo
}

export interface PmUsBookLevel {
  px: PmUsMoney
  qty: string
}

export interface PmUsBook {
  marketSlug: string
  bids?: PmUsBookLevel[]
  offers?: PmUsBookLevel[]
  state?: string
  transactTime?: string
}

export interface PmUsBookResponse {
  marketData?: PmUsBook
}
