/**
 * Raw Kalshi Trade API v2 shapes, as observed against the live API (2026-11).
 * Prices are dollar strings with 4 decimals ("0.5300"); sizes are
 * fixed-point strings. Parse via normalize.ts helpers.
 */

export interface KalshiMarket {
  ticker: string
  event_ticker: string
  title: string
  yes_sub_title?: string
  no_sub_title?: string
  status: string // 'active' | 'closed' | 'settled' | 'finalized' | ...
  /** 'yes' | 'no' once the market has finalized. */
  result?: string
  expiration_value?: string
  market_type: string // 'binary' | ...
  close_time: string
  expected_expiration_time?: string
  yes_bid_dollars: string
  yes_ask_dollars: string
  no_bid_dollars: string
  no_ask_dollars: string
  last_price_dollars?: string
  yes_bid_size_fp?: string
  yes_ask_size_fp?: string
  volume_fp?: string
  open_interest_fp?: string
  rules_primary?: string
  rules_secondary?: string
}

export interface KalshiEvent {
  event_ticker: string
  series_ticker: string
  title: string
  sub_title?: string
  category?: string
  strike_date?: string
  mutually_exclusive?: boolean
  settlement_sources?: Array<{ name: string; url: string }>
}

export interface KalshiOrderbookLevel {
  0: string // price dollars
  1: string // size fp
}

export interface KalshiOrderbook {
  orderbook_fp?: {
    yes_dollars?: KalshiOrderbookLevel[]
    no_dollars?: KalshiOrderbookLevel[]
  }
}

export interface KalshiListResponse<T> {
  cursor: string
  markets?: T[]
  events?: T[]
}

/* ---------- Portfolio / trading shapes (M6). ----------
 * Field names follow the fixed-point dollar convention observed on market
 * endpoints in 2026 (`*_dollars`, `*_fp`). Parsers accept the legacy integer
 * shapes too. VERIFY against the demo environment before production use. */

export interface KalshiBalanceResponse {
  /** Legacy integer cents. */
  balance?: number
  /** Fixed-point dollars (current convention). */
  balance_dollars?: string
  available_balance?: number
  available_balance_dollars?: string
  /** Per-exchange-index ("shard") balances. Kalshi routes markets to shards
   * (`exchange_index` on the market object) and does NOT auto-fund API orders:
   * an order rejects with `insufficient_shard_balance` unless its shard holds cash
   * (discovered live 2026-12-23). Fund shards via transferToExchangeIndex. */
  balance_breakdown?: Array<{ balance: string; exchange_index: number }>
}

export interface KalshiMarketPosition {
  ticker: string
  /** Signed net position in contracts (positive = long YES-equivalent). */
  position_fp?: string
  position?: number
  market_exposure_dollars?: string
  market_exposure?: number
  realized_pnl_dollars?: string
  realized_pnl?: number
}

export interface KalshiPositionsResponse {
  market_positions?: KalshiMarketPosition[]
  cursor?: string
}

export type OrderAction = 'buy' | 'sell'
export type OrderSide = 'yes' | 'no'
export type OrderType = 'limit' | 'market'
export type TimeInForce = 'GTC' | 'IOC' | 'FOK'

/* ---------- Order writes: V2 (single-book) shapes ----------
 * V1 write endpoints return 410 Gone (deprecated_v1_order_endpoint).
 * V2 quotes everything from the YES side: bid = buy YES, ask = sell YES
 * (≡ buy NO at 1 − price). */

export type BookSide = 'bid' | 'ask'
export type V2TimeInForce = 'fill_or_kill' | 'good_till_canceled' | 'immediate_or_cancel'
export type SelfTradePreventionType = 'taker_at_cross' | 'maker_at_cross'

export interface CreateOrderV2Response {
  order_id: string
  client_order_id?: string
  /** Contracts filled immediately upon placement. */
  fill_count: string
  /** Contracts still resting after placement. */
  remaining_count: string
  /** Volume-weighted average fill price; present only when fill_count > 0. */
  average_fill_price?: string
  average_fee_paid?: string
  ts_ms: number
}

export interface CancelOrderV2Response {
  order_id: string
  client_order_id?: string
  /** Contracts canceled (remaining at time of cancellation). */
  reduced_by: string
  ts_ms: number
}

/** Parsed, ergonomic result of placing an order. */
export interface PlacedOrder {
  orderId: string
  clientOrderId?: string
  fillCount: number
  remainingCount: number
  /**
   * Volume-weighted fill price on the YES side — for a NO order this is 1 − what each NO
   * contract cost (verified on the demo exchange 2026-12-20).
   */
  averageFillPriceDollars?: number
  /** Venue fee per filled contract (`average_fee_paid`), when reported. */
  averageFeePaidDollars?: number
  tsMs: number
}

/** Parsed result of canceling an order. */
export interface CancelledOrder {
  orderId: string
  clientOrderId?: string
  reducedBy: number
  tsMs: number
}

/** V1 order object — still the shape returned by GET /portfolio/orders (reads survived the V1 purge). */
export interface KalshiOrder {
  order_id: string
  client_order_id?: string
  ticker: string
  status: string // 'resting' | 'canceled' | 'executed' | 'pending' | ...
  action?: OrderAction
  side?: OrderSide
  type?: OrderType
  book_side?: BookSide
  outcome_side?: OrderSide
  exchange_index?: number
  count_fp?: string
  initial_count_fp?: string
  fill_count_fp?: string
  remaining_count_fp?: string
  yes_price_dollars?: string
  no_price_dollars?: string
}

/* ---------- Fill + settlement reads (realized-P&L accounting) ---------- */

/**
 * A matched trade. `outcome_side` is the direction the fill moved our net
 * position ('yes' = YES-ward), NOT a buy/sell flag — the legacy action/side
 * fields are deprecated venue-side. Per-fill cash attribution is therefore
 * ambiguous, which is fine in v1: the strategy only buys, and a settled
 * market's cost basis arrives on the Settlement record itself.
 */
export interface KalshiFill {
  fill_id: string
  order_id: string
  ticker: string
  outcome_side: OrderSide
  book_side?: BookSide
  action?: OrderAction
  count_fp: string
  yes_price_dollars: string
  no_price_dollars: string
  is_taker: boolean
  fee_cost: string
  created_time?: string
}

/** A market settlement with the venue's own cost basis — realized P&L = revenue − costs − fee. */
export interface KalshiSettlement {
  ticker: string
  event_ticker: string
  market_result: 'yes' | 'no' | 'scalar' | ''
  yes_count_fp: string
  yes_total_cost_dollars: string
  no_count_fp: string
  no_total_cost_dollars: string
  /** Deprecated integer cents, rounded down; revenue_dollars is exact. */
  revenue?: number
  revenue_dollars?: string
  settled_time: string
  fee_cost: string
}

export interface CreateOrderParams {
  ticker: string
  action: OrderAction
  side: OrderSide
  type: OrderType
  /** Whole contracts. */
  count: number
  /**
   * Limit price in dollars for the chosen side, in (0, 1). Required. For
   * 'market' orders this is the worst acceptable price — V2 has no native
   * market orders; they are emulated as marketable IOC limits.
   */
  priceDollars: number
  /** Idempotency key — retries with the same id never double-fill. Generated if omitted. */
  clientOrderId?: string
  timeInForce?: TimeInForce
  /** Passed through to the venue; defaults to 'taker_at_cross'. */
  selfTradePreventionType?: SelfTradePreventionType
  postOnly?: boolean
}
