import { CURATED_PAIRS, type NormalizedQuote } from '@spreadradar/domain'
import { fetchPairQuotes, newTickDeps } from '@spreadradar/ingest'
import { PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import type { PaperBroker } from './paper/broker.js'
import { computeScorecard, type Scorecard } from './scorecard.js'

/**
 * Shared scorecard assembly (used by the runner's --scorecard and the
 * standalone site publisher) plus the S3 publish step.
 *
 * The publish path mirrors the alerter's publicLogPublisher
 * (apps/alerter/src/lambda.ts): same JSON content type and no-cache semantics —
 * the scorecard is a receipt, it must never be served stale.
 */

export const SCORECARD_SITE_KEY = 'scorecard.json'

/** Current Kalshi quotes by ticker, for the scorecard's mark-to-exit. */
async function fetchKalshiQuotesByTicker(): Promise<Map<string, NormalizedQuote>> {
  const quotes = new Map<string, NormalizedQuote>()
  const entries = CURATED_PAIRS.filter((entry) => entry.active)
  for (const entry of entries) {
    try {
      const { kalshiQuote } = await fetchPairQuotes(entry, newTickDeps())
      quotes.set(kalshiQuote.marketId, kalshiQuote)
    } catch {
      // stale/absent quote → that ticker's open positions mark at 0
    }
  }
  return quotes
}

export async function buildScorecard(
  broker: PaperBroker,
  startingBalanceDollars: number,
): Promise<Scorecard> {
  const state = await broker.sync()
  return computeScorecard({
    state,
    startingBalanceDollars,
    quotes: await fetchKalshiQuotesByTicker(),
  })
}

export async function publishScorecard(
  card: Scorecard,
  deps: { client: Pick<S3Client, 'send'>; bucket: string },
): Promise<void> {
  await deps.client.send(
    new PutObjectCommand({
      Bucket: deps.bucket,
      Key: SCORECARD_SITE_KEY,
      Body: JSON.stringify(card),
      ContentType: 'application/json',
      CacheControl: 'no-cache',
    }),
  )
}
