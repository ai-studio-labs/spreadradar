import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { defaultFeeModels, type FeeModel, type Venue } from '@spreadradar/domain'
import { KalshiClient, marketToQuote } from '@spreadradar/kalshi-client'
import { bookToQuote, PolymarketClient } from '@spreadradar/polyclob-client'
import { PolymarketUsClient, pmUsBboToQuote } from '@spreadradar/polymarket-us-client'
import type { NormalizedQuote } from '@spreadradar/domain'

/**
 * Temporary cloud 3-way spread probe (Kalshi × Polymarket Intl × Polymarket US).
 * EventBridge fires every 1 minute; each invocation takes SAMPLES_PER_INVOCATION
 * snapshots spaced INTERVAL_MS apart (~50s total) and writes one atomic JSON
 * batch to s3://<DATA_BUCKET>/probes/date=YYYY-MM-DD/hour=HH/part-<ts>.json.
 *
 * Self-expires at PROBE_EXPIRES_AT so a forgotten schedule stops collecting
 * immediately after the target event without burning ongoing API calls.
 */

const s3 = new S3Client({})
const kalshi = new KalshiClient()
const pmIntl = new PolymarketClient()
const pmUs = new PolymarketUsClient()
const feeModels = defaultFeeModels()

export interface ProbeSample {
  ts: string
  quotes: Partial<Record<Venue, { bid: number; ask: number; bidSize?: number; askSize?: number }>>
  bestPair: string
  bestGrossPct: number
  bestNetPct: number
  bestNetWebTier1Pct: number
}

export async function collectSample(
  eventKey: string,
  kalshiTicker: string,
  pmIntlConditionId: string,
  pmUsSlug: string,
): Promise<ProbeSample> {
  const ts = new Date().toISOString()
  const [km, pmMarket, puEvents] = await Promise.all([
    kalshi.getMarket(kalshiTicker),
    pmIntl.getMarketByConditionId(pmIntlConditionId),
    pmUs.getLeagueEvents(pmUsSlug.startsWith('aec-nba-') ? 'nba' : 'nfl'),
  ])
  if (!pmMarket) throw new Error(`PM Intl market not found: ${pmIntlConditionId}`)
  const puEvent = puEvents.find((e) => e.markets?.some((m) => m.slug === pmUsSlug))
  const puMarket = puEvent?.markets?.find((m) => m.slug === pmUsSlug)
  if (!puEvent || !puMarket) throw new Error(`PM US market not found: ${pmUsSlug}`)

  const pmTokenIds = JSON.parse(pmMarket.clobTokenIds as string) as string[]
  const [pmBook, puBbo] = await Promise.all([
    pmIntl.getBook(pmTokenIds[0]!),
    pmUs.getMarketBbo(pmUsSlug),
  ])

  const kq = marketToQuote(km, { eventKey, side: 'YES', resolutionSource: 'probe' })
  const piq = bookToQuote(pmBook, {
    eventKey,
    market: pmMarket,
    yesTokenId: pmTokenIds[0]!,
    resolutionSource: 'probe',
  })
  const puq = pmUsBboToQuote(puBbo, { eventKey, market: puMarket, event: puEvent, resolutionSource: 'probe' })

  const quotes: Record<Venue, NormalizedQuote> = { kalshi: kq, polymarket: piq, polymarket_us: puq }
  const webTier1: FeeModel = {
    venue: 'polymarket_us',
    description: 'PM US web tier 1',
    costPerContract: (_side, p) => (p > 0 && p < 1 ? 0.11 * p * (1 - p) : 0),
  }

  let bestPair = ''
  let bestGrossPct = -1
  let bestNetPct = -1
  let bestNetWebTier1Pct = -1

  for (const a of Object.keys(quotes) as Venue[]) {
    for (const b of Object.keys(quotes) as Venue[]) {
      if (a === b) continue
      const yesAsk = quotes[a].askPrice
      const noAsk = 1 - quotes[b].bidPrice
      if (!(yesAsk > 0 && yesAsk < 1 && noAsk > 0 && noAsk < 1)) continue
      const grossCost = yesAsk + noAsk
      const netCost =
        grossCost + feeModels[a].costPerContract('YES', yesAsk) + feeModels[b].costPerContract('NO', noAsk)
      const webCost =
        a === 'polymarket_us' || b === 'polymarket_us'
          ? grossCost +
            (a === 'polymarket_us' ? webTier1 : feeModels[a]).costPerContract('YES', yesAsk) +
            (b === 'polymarket_us' ? webTier1 : feeModels[b]).costPerContract('NO', noAsk)
          : netCost
      if (1 - netCost > bestNetPct) {
        bestNetPct = 1 - netCost
        bestGrossPct = 1 - grossCost
        bestPair = `YES ${a} @ ${yesAsk.toFixed(4)} + NO ${b} @ ${noAsk.toFixed(4)}`
        bestNetWebTier1Pct = 1 - webCost
      }
    }
  }

  return {
    ts,
    quotes: Object.fromEntries(
      (Object.keys(quotes) as Venue[]).map((v) => [
        v,
        {
          bid: quotes[v].bidPrice,
          ask: quotes[v].askPrice,
          bidSize: quotes[v].bidSize,
          askSize: quotes[v].askSize,
        },
      ]),
    ),
    bestPair,
    bestGrossPct: Math.round(bestGrossPct * 10000) / 10000,
    bestNetPct: Math.round(bestNetPct * 10000) / 10000,
    bestNetWebTier1Pct: Math.round(bestNetWebTier1Pct * 10000) / 10000,
  }
}

export async function handler(): Promise<{ samples: number; skipped?: boolean }> {
  const bucket = process.env.DATA_BUCKET
  const eventKey = process.env.PROBE_EVENT_KEY ?? 'NFL-PIT-JAC-2026-12-14'
  const kalshiTicker = process.env.KALSHI_TICKER ?? 'KXNFLGAME-26DEC14PITJAC-PIT'
  const pmIntlConditionId =
    process.env.PM_INTL_CONDITION_ID ?? '0x49168bd0c3145638acec523f2c88d10e5ea64b6b07fcabb03ad75aa21da2632a'
  const pmUsSlug = process.env.PM_US_SLUG ?? 'aec-nfl-pit-jax-2026-12-14'
  const expiresAt = Date.parse(process.env.PROBE_EXPIRES_AT ?? '2026-12-15T06:00:00Z')
  const count = Number(process.env.SAMPLES_PER_INVOCATION ?? 10)
  const intervalMs = Number(process.env.INTERVAL_MS ?? 5000)

  if (!bucket) throw new Error('DATA_BUCKET is required')
  if (Date.now() > expiresAt) {
    console.log(`Probe expired at ${new Date(expiresAt).toISOString()} — skipping`)
    return { samples: 0, skipped: true }
  }

  const samples: ProbeSample[] = []
  for (let i = 0; i < count; i++) {
    try {
      const sample = await collectSample(eventKey, kalshiTicker, pmIntlConditionId, pmUsSlug)
      samples.push(sample)
      console.log(
        `${sample.ts.slice(11, 19)} best ${(sample.bestNetPct * 100).toFixed(2)}% (web ${(sample.bestNetWebTier1Pct * 100).toFixed(2)}%) — ${sample.bestPair}`,
      )
    } catch (error) {
      console.error('probe sample failed:', error instanceof Error ? error.message : error)
    }
    if (i < count - 1) await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }

  if (samples.length > 0) {
    const now = new Date()
    const date = now.toISOString().slice(0, 10)
    const hour = now.toISOString().slice(11, 13)
    const key = `probes/date=${date}/hour=${hour}/part-${Date.now()}.json`
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: JSON.stringify({ eventKey, kalshiTicker, pmIntlConditionId, pmUsSlug, samples }, null, 2),
        ContentType: 'application/json',
      }),
    )
    console.log(`Wrote ${samples.length} samples to s3://${bucket}/${key}`)
  }

  return { samples: samples.length }
}
