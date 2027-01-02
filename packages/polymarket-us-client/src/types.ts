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
  description?: string
  startTime?: string
  startDate?: string
  endDate?: string
  category?: string
  active?: boolean
  closed?: boolean
  volume?: string | number
  liquidity?: string | number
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
  bidShares?: string
  askShares?: string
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

export interface PmUsUserPosition {
  netPosition: string
  qtyBought: string
  qtySold: string
  cost?: PmUsMoney
  realized?: PmUsMoney
  bodPosition?: string
  expired?: boolean
  updateTime?: string
  marketMetadata?: { slug?: string; title?: string; outcome?: string; eventSlug?: string }
  [key: string]: unknown
}

export interface PmUsPositionsResponse {
  /** Keyed by market slug per official SDK (`Record<slug, UserPosition>`). */
  positions?: Record<string, PmUsUserPosition>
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

export type PmUsOrderIntent =
  | 'ORDER_INTENT_BUY_LONG'
  | 'ORDER_INTENT_SELL_LONG'
  | 'ORDER_INTENT_BUY_SHORT'
  | 'ORDER_INTENT_SELL_SHORT'

export interface PmUsOrder {
  id: string
  marketSlug: string
  side?: 'ORDER_SIDE_BUY' | 'ORDER_SIDE_SELL' | string
  type?: string
  price?: PmUsMoney
  quantity?: number
  cumQuantity?: number
  leavesQuantity?: number
  tif?: string
  intent?: PmUsOrderIntent
  state?: string
  outcomeSide?: 'OUTCOME_SIDE_YES' | 'OUTCOME_SIDE_NO' | string
  action?: string
  avgPx?: PmUsMoney
  commissionNotionalTotalCollected?: PmUsMoney
  marketMetadata?: {
    slug?: string
    title?: string
    outcome?: string
    eventSlug?: string
    subject?: { id?: number; name?: string; subjectType?: string }
  }
  estimatedCommission?: PmUsMoney | null
}

/** Preview returns { order }; retained index signature covers gateway version drift. */
export interface PmUsOrderPreviewResponse {
  order?: PmUsOrder
  orderId?: string
  state?: number | string
  executions?: PmUsExecution[]
  [key: string]: unknown
}

export interface PmUsExecution {
  id?: string
  order?: PmUsOrder
  lastShares?: string
  lastPx?: PmUsMoney
  type?: string
  text?: string
  orderRejectReason?: string
  tradeId?: string
  aggressor?: boolean
  transactTime?: string
}

export interface PmUsOrderResponse {
  id: string
  executions?: PmUsExecution[]
}

export interface PmUsOpenOrdersResponse {
  orders?: PmUsOrder[]
  nextCursor?: string
  eof?: boolean
}

export interface PmUsBalancesResponse {
  balances?: Array<{
    currency?: string
    currentBalance?: number
    buyingPower?: number
    assetNotional?: number
    assetAvailable?: number
    openOrders?: number
    unsettledFunds?: number
    balance?: PmUsMoney
    available?: PmUsMoney
    [key: string]: unknown
  }>
}

export interface PmUsGetOrderResponse {
  order: PmUsOrder
}
