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

export interface PmUsPositionsResponse {
  positions?: Array<Record<string, unknown>>
  availablePositions?: Array<Record<string, unknown>>
  nextCursor?: string
  eof?: boolean
}

export interface PmUsOrderPreviewRequest {
  marketSlug: string
  type: 'ORDER_TYPE_LIMIT' | 'ORDER_TYPE_MARKET'
  price: PmUsMoney
  quantity: number
  tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL' | 'TIME_IN_FORCE_FILL_OR_KILL' | 'TIME_IN_FORCE_GOOD_TILL_CANCEL'
  intent: 'ORDER_INTENT_BUY_LONG' | 'ORDER_INTENT_SELL_LONG' | 'ORDER_INTENT_BUY_SHORT' | 'ORDER_INTENT_SELL_SHORT'
  manualOrderIndicator?: 'MANUAL_ORDER_INDICATOR_AUTOMATIC' | 'MANUAL_ORDER_INDICATOR_MANUAL'
}

/** Preview response shape varies by gateway version; keep known fields optional and retain raw payload. */
export interface PmUsOrderPreviewResponse {
  orderId?: string
  state?: number | string
  executions?: Array<Record<string, unknown>>
  [key: string]: unknown
}
