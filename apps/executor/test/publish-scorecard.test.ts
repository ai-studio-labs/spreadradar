import { describe, expect, it } from 'vitest'
import type { Scorecard } from '../src/scorecard.js'
import { publishScorecard, SCORECARD_SITE_KEY } from '../src/scorecard-report.js'

const CARD: Scorecard = {
  generatedAt: '2026-12-15T21:00:00.000Z',
  fillModel: 'disclosure',
  bankroll: {
    startingBalanceDollars: 1000,
    cashDollars: 1000,
    realizedPnlDollars: 0,
    unrealizedMtmDollars: 0,
    equityDollars: 1000,
  },
  settled: { markets: 0, winners: 0, winRate: null, realizedPnlDollars: 0 },
  fills: {
    ordersPlaced: 0,
    ordersFilled: 0,
    ordersExpired: 0,
    fillRate: null,
    totalContracts: 0,
    totalFeesDollars: 0,
    averageFillSize: null,
    averageEdgePerContractDollars: null,
  },
  open: { positions: 0, contracts: 0, costBasisDollars: 0, restingOrders: 0, restingOrderCostDollars: 0 },
  daily: [],
}

class FakeS3Client {
  calls: unknown[] = []
  async send(command: { input: Record<string, unknown> }): Promise<void> {
    this.calls.push(command.input)
  }
}

describe('publishScorecard', () => {
  it('writes scorecard.json to the site bucket with no-cache JSON semantics', async () => {
    const client = new FakeS3Client()
    await publishScorecard(CARD, { client, bucket: 'test-bucket' })
    expect(client.calls).toHaveLength(1)
    const input = client.calls[0] as Record<string, unknown>
    expect(input.Bucket).toBe('test-bucket')
    expect(input.Key).toBe(SCORECARD_SITE_KEY)
    expect(input.ContentType).toBe('application/json')
    expect(input.CacheControl).toBe('no-cache')
    expect(JSON.parse(String(input.Body))).toEqual(CARD)
  })

  it('never touches the receipts log key', async () => {
    const client = new FakeS3Client()
    await publishScorecard(CARD, { client, bucket: 'test-bucket' })
    const input = client.calls[0] as Record<string, unknown>
    expect(input.Key).not.toBe('log.json')
  })
})
