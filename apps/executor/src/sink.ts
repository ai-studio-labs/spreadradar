import type { KalshiClient, PlacedOrder } from '@spreadradar/kalshi-client'
import type { NormalizedQuote, TradeIntent } from '@spreadradar/domain'
import type { PaperBroker } from './paper/broker.js'

/**
 * Where approved orders go. LiveOrderSink talks to the venue (demo or
 * production by client config); DryRunOrderSink fabricates a plausible
 * result so the full decision pipeline can run against real market data
 * with zero orders; PaperOrderSink runs the simulated lifecycle against
 * the paper broker.
 */
export interface OrderSink {
  place(input: {
    intent: TradeIntent
    count: number
    clientOrderId: string
    /** The Kalshi book the strategy saw — paper mode fills against it immediately. */
    kalshiQuote?: NormalizedQuote
  }): Promise<PlacedOrder>
}

export class LiveOrderSink implements OrderSink {
  constructor(private readonly client: KalshiClient) {}

  async place({ intent, count, clientOrderId }: { intent: TradeIntent; count: number; clientOrderId: string }): Promise<PlacedOrder> {
    return this.client.createOrder({
      ticker: intent.marketId,
      action: intent.action,
      side: intent.side === 'YES' ? 'yes' : 'no',
      type: 'limit',
      count,
      priceDollars: intent.limitPrice,
      clientOrderId,
    })
  }
}

export class DryRunOrderSink implements OrderSink {
  async place({ count, clientOrderId }: { intent: TradeIntent; count: number; clientOrderId: string }): Promise<PlacedOrder> {
    return {
      orderId: `dry-${clientOrderId}`,
      clientOrderId,
      fillCount: 0,
      remainingCount: count,
      tsMs: Date.now(),
    }
  }
}

export class PaperOrderSink implements OrderSink {
  constructor(private readonly broker: PaperBroker) {}

  async place(input: { intent: TradeIntent; count: number; clientOrderId: string; kalshiQuote?: NormalizedQuote }): Promise<PlacedOrder> {
    return this.broker.place(input)
  }
}