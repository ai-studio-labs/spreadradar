import { appendFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { KalshiClient, marketToQuote } from '@spreadradar/kalshi-client'
import { bookToQuote, PolymarketClient } from '@spreadradar/polyclob-client'

/**
 * Read-only 3-way in-game spread probe (Kalshi vs Polymarket International vs Polymarket US).
 * Zero auth, zero orders — samples every N seconds (default 5s) and logs every cross-venue
 * combination's best gross + estimated net package cost.
 *
 *   npx tsx scripts/three-way-probe.ts --minutes 120 --interval 5
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

interface VenueQuote {
  yesBid: number
  yesAsk: number
  bidSize?: number
  askSize?: number
  rules?: string
}

const KALSHI_TICKER = process.env.KALSHI_TICKER ?? 'KXNFLGAME-26DEC14PITJAC-PIT'
const PM_INTL_CONDITION_ID =
  process.env.PM_INTL_CONDITION_ID ?? '0x49168bd0c3145638acec523f2c88d10e5ea64b6b07fcabb03ad75aa21da2632a'
const PM_US_SLUG = process.env.PM_US_SLUG ?? 'aec-nfl-pit-jax-2026-12-14'

async function fetchKalshi(client: KalshiClient): Promise<VenueQuote> {
  const m = await client.getMarket(KALSHI_TICKER)
  const q = marketToQuote(m, { eventKey: 'probe', side: 'YES', resolutionSource: 'NFL' })
  return { yesBid: q.bidPrice, yesAsk: q.askPrice, bidSize: q.bidSize, askSize: q.askSize, rules: m.rules_primary }
}

async function fetchPmIntl(client: PolymarketClient): Promise<VenueQuote> {
  const market = await client.getMarketByConditionId(PM_INTL_CONDITION_ID)
  if (!market) throw new Error(`PM Intl market not found: ${PM_INTL_CONDITION_ID}`)
  const tokenIds = JSON.parse(market.clobTokenIds as string) as string[]
  const yesTokenId = tokenIds[0]!
  const book = await client.getBook(yesTokenId)
  const q = bookToQuote(book, {
    eventKey: 'probe',
    market,
    yesTokenId,
    resolutionSource: 'NFL',
  })
  return { yesBid: q.bidPrice, yesAsk: q.askPrice, bidSize: q.bidSize, askSize: q.askSize, rules: market.description }
}

async function fetchPmUs(): Promise<VenueQuote> {
  const res = await fetch(`https://gateway.polymarket.us/v1/markets/${PM_US_SLUG}/book`)
  const body = (await res.json()) as {
    marketData?: {
      bids?: Array<{ px: { value: string }; qty: string }>
      offers?: Array<{ px: { value: string }; qty: string }>
    }
  }
  const md = body.marketData
  const bid = md?.bids?.[0]
  const ask = md?.offers?.[0]
  return {
    yesBid: bid ? Number(bid.px.value) : 0,
    yesAsk: ask ? Number(ask.px.value) : 1,
    bidSize: bid ? Number(bid.qty) : undefined,
    askSize: ask ? Number(ask.qty) : undefined,
  }
}

function kalshiTaker(p: number): number {
  return 0.07 * p * (1 - p)
}

function pmIntlTaker(p: number): number {
  return 0.05 * p * (1 - p)
}

/** Polymarket US API taker with the 70% rebate through Dec 31, 2026 (0.0695 * 0.30). */
function pmUsApiTakerNet(p: number): number {
  return 0.0695 * 0.3 * p * (1 - p)
}

/** Polymarket US app/web Tier 1 (<$10k trailing volume). */
function pmUsWebTier1(p: number): number {
  return 0.11 * p * (1 - p)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const minutes = Number(args[args.indexOf('--minutes') + 1] || 120)
  const intervalSec = Number(args[args.indexOf('--interval') + 1] || 5)
  const kalshi = new KalshiClient()
  const pmIntl = new PolymarketClient()

  const outDir = path.join(ROOT, 'apps', 'ingest', 'data', 'probes')
  await mkdir(outDir, { recursive: true })
  const outFile = path.join(outDir, `3way-${new Date().toISOString().slice(0, 10)}.jsonl`)

  console.log(`3-way probe: Kalshi (${KALSHI_TICKER}) × PM Intl (${PM_INTL_CONDITION_ID.slice(0, 12)}…) × PM US (${PM_US_SLUG})`)
  console.log(`Sampling every ${intervalSec}s for ${minutes} min → ${outFile}\n`)

  const start = Date.now()
  let tick = 0
  let bestSeen = { pair: '', netPct: -1 }

  while (Date.now() - start < minutes * 60_000) {
    const ts = new Date().toISOString()
    try {
      const [k, pi, pu] = await Promise.all([fetchKalshi(kalshi), fetchPmIntl(pmIntl), fetchPmUs()])
      tick += 1

      const quotes: Record<string, VenueQuote> = { kalshi: k, pmIntl: pi, pmUs: pu }
      const feeFns: Record<string, (p: number) => number> = {
        kalshi: kalshiTaker,
        pmIntl: pmIntlTaker,
        pmUs: pmUsApiTakerNet,
      }
      const venues = Object.keys(quotes)
      let bestThisTick = { pair: '', netPct: -999, cost: 2 }

      for (const a of venues) {
        for (const b of venues) {
          if (a === b) continue
          const yesPrice = quotes[a]!.yesAsk
          const noPrice = 1 - quotes[b]!.yesBid
          if (!(yesPrice > 0 && yesPrice < 1 && noPrice > 0 && noPrice < 1)) continue
          const grossCost = yesPrice + noPrice
          const netCost = grossCost + feeFns[a]!(yesPrice) + feeFns[b]!(noPrice)
          const netPct = 1 - netCost
          if (netPct > bestThisTick.netPct) {
            bestThisTick = { pair: `YES ${a} @ ${yesPrice.toFixed(4)} + NO ${b} @ ${noPrice.toFixed(4)}`, netPct, cost: netCost }
          }
        }
      }

      if (bestThisTick.netPct > bestSeen.netPct) {
        bestSeen = { pair: bestThisTick.pair, netPct: bestThisTick.netPct }
      }

      const line = [
        ts.slice(11, 19),
        `K ${k.yesBid.toFixed(4)}/${k.yesAsk.toFixed(4)}`,
        `PI ${pi.yesBid.toFixed(4)}/${pi.yesAsk.toFixed(4)}`,
        `PU ${pu.yesBid.toFixed(4)}/${pu.yesAsk.toFixed(4)}`,
        `| best: ${(bestThisTick.netPct * 100).toFixed(2)}% (${bestThisTick.pair})`,
      ].join('  ')
      console.log(line)

      await appendFile(
        outFile,
        JSON.stringify({
          ts,
          kalshi: k,
          pmIntl: pi,
          pmUs: pu,
          bestNetPct: bestThisTick.netPct,
          bestPair: bestThisTick.pair,
          pmUsWebTier1Best:
            1 -
            Math.min(
              ...venues.flatMap((a) =>
                venues.filter((b) => b !== a).map((b) => quotes[a]!.yesAsk + (1 - quotes[b]!.yesBid) + pmUsWebTier1(quotes[a]!.yesAsk) + kalshiTaker(1 - quotes[b]!.yesBid)),
              ),
            ),
        }) + '\n',
      )
    } catch (error) {
      console.error(`${ts} error:`, error instanceof Error ? error.message : error)
    }

    await new Promise((resolve) => setTimeout(resolve, intervalSec * 1000))
  }

  console.log(`\nDone (${tick} samples). Best net-of-API-fee edge seen: ${(bestSeen.netPct * 100).toFixed(2)}% — ${bestSeen.pair}`)
}

main().catch((error) => {
  console.error('probe failed:', error)
  process.exitCode = 1
})
