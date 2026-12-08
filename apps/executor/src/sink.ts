import type { KalshiClient, PlacedOrder } from '@spreadradar/kalshi-client'
import type { TradeIntent } from '@spreadradar/domain'

/**
 * Where approved orders go. LiveOrderSink talks to the venue (demo or
 * production by client config); DryRunOrderSink fabricates a plausible
 * result so the full decision pipeline can run against real market data
 * with zero orders.
 */
export interface OrderSink {
  place(input: { intent: TradeIntent; count: number; clientOrderId: string }): Promise<PlacedOrder>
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