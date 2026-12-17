import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { CURATED_US_PAIRS, type PolymarketUsFeeProfile } from '@spreadradar/domain'
import { KalshiClient } from '@spreadradar/kalshi-client'
import type { UsTickRecord } from '@spreadradar/storage'
import {
  DEFAULT_TWO_LEG_CONFIG,
  MemoryTwoLegLedgerStore,
  TwoLegPaperSimulator,
  type TwoLegEvent,
  type TwoLegExecutionMode,
} from './paper/two-leg.js'
import { computeTwoLegScorecard } from './two-leg-scorecard.js'

/**
 * Replay UsTickRecords through the two-legged IOC paper simulator, settle any
 * resolved packages against Kalshi, and emit (optionally publish) the scorecard.
 *
 * Usage:
 *   npx tsx src/two-leg-runner.ts --data <dir-with-jsonl> [--out scorecard.json]
 *   DATA_BUCKET=<lake> npx tsx src/two-leg-runner.ts --s3 [--since 2026-12-15] [--publish-bucket <publicSite>] [--out scorecard.json]
 * Flags: --clip 100 --bankroll 1000 --latency-ms 500 --price-protection-cents 1 --fee-profile api_promo|api_standard|web_tier1
 */

interface Args {
  dataDir?: string
  s3: boolean
  since?: string
  out?: string
  publishBucket?: string
  clipUsdPerLeg: number
  bankrollUsd: number
  latencyMs: number
  priceProtectionCents: number
  cooldownMs: number
  feeProfile: PolymarketUsFeeProfile
  mode: TwoLegExecutionMode
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    s3: false,
    clipUsdPerLeg: DEFAULT_TWO_LEG_CONFIG.clipUsdPerLeg,
    bankrollUsd: DEFAULT_TWO_LEG_CONFIG.startingBalanceDollars,
    latencyMs: DEFAULT_TWO_LEG_CONFIG.latencyMs,
    priceProtectionCents: DEFAULT_TWO_LEG_CONFIG.priceProtectionCents,
    cooldownMs: DEFAULT_TWO_LEG_CONFIG.cooldownMs,
    feeProfile: DEFAULT_TWO_LEG_CONFIG.pmUsFeeProfile,
    mode: DEFAULT_TWO_LEG_CONFIG.executionMode,
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const val = argv[i + 1]
    if (flag === '--data' && val) {
      args.dataDir = val
      i++
    } else if (flag === '--s3') {
      args.s3 = true
    } else if (flag === '--since' && val) {
      args.since = val
      i++
    } else if (flag === '--out' && val) {
      args.out = val
      i++
    } else if (flag === '--publish-bucket' && val) {
      args.publishBucket = val
      i++
    } else if (flag === '--clip' && val) {
      args.clipUsdPerLeg = Number(val)
      i++
    } else if (flag === '--bankroll' && val) {
      args.bankrollUsd = Number(val)
      i++
    } else if (flag === '--latency-ms' && val) {
      args.latencyMs = Number(val)
      i++
    } else if (flag === '--price-protection-cents' && val) {
      args.priceProtectionCents = Number(val)
      i++
    } else if (flag === '--cooldown-ms' && val) {
      args.cooldownMs = Number(val)
      i++
    } else if (flag === '--fee-profile' && val) {
      if (val !== 'api_promo' && val !== 'api_standard' && val !== 'web_tier1') {
        throw new Error(`Unknown --fee-profile: ${val}`)
      }
      args.feeProfile = val
      i++
    } else if (flag === '--mode' && val) {
      if (val !== 'simultaneous' && val !== 'sequential') throw new Error(`Unknown --mode: ${val}`)
      args.mode = val
      i++
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`)
    }
  }
  if (!args.dataDir && !args.s3) throw new Error('Provide --data <dir> or --s3 (with DATA_BUCKET)')
  return args
}

async function loadLocalTicks(dir: string): Promise<UsTickRecord[]> {
  const files: string[] = []
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.name.endsWith('.jsonl')) files.push(full)
    }
  }
  await walk(dir)
  const ticks: UsTickRecord[] = []
  for (const file of files) {
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line) as { type?: string }
        if (record.type === 'us_tick') ticks.push(record as UsTickRecord)
      } catch {
        continue
      }
    }
  }
  return ticks
}

async function loadS3Ticks(s3: S3Client, bucket: string, since?: string): Promise<UsTickRecord[]> {
  const ticks: UsTickRecord[] = []
  let token: string | undefined
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: 'ticks/date=', ContinuationToken: token }),
    )
    for (const obj of page.Contents ?? []) {
      const key = obj.Key
      if (!key?.endsWith('.jsonl')) continue
      const dateMatch = /ticks\/date=(\d{4}-\d{2}-\d{2})\//.exec(key)
      if (since && dateMatch && dateMatch[1]! < since) continue
      const body = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
      if (!body.Body) continue
      const text = await body.Body.transformToString()
      for (const line of text.split('\n')) {
        if (!line.includes('"us_tick"')) continue
        try {
          ticks.push(JSON.parse(line) as UsTickRecord)
        } catch {
          continue
        }
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (token)
  return ticks
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const s3 = new S3Client({})
  const ticks = args.s3
    ? await loadS3Ticks(s3, process.env.DATA_BUCKET ?? (() => { throw new Error('DATA_BUCKET required with --s3') })(), args.since)
    : await loadLocalTicks(args.dataDir as string)

  ticks.sort((a, b) => a.ts.localeCompare(b.ts))
  const ledger = new MemoryTwoLegLedgerStore()
  const sim = new TwoLegPaperSimulator({
    ledger,
    config: {
      startingBalanceDollars: args.bankrollUsd,
      clipUsdPerLeg: args.clipUsdPerLeg,
      latencyMs: args.latencyMs,
      priceProtectionCents: args.priceProtectionCents,
      cooldownMs: args.cooldownMs,
      pmUsFeeProfile: args.feeProfile,
      executionMode: args.mode,
    },
  })

  for (const tick of ticks) {
    await sim.onTick(tick)
  }
  if (ticks.length > 0) await sim.flushEndOfData(ticks[ticks.length - 1]!.ts)

  // Settle any open packages whose Kalshi leg has finalized.
  const kalshi = new KalshiClient()
  const kalshiTickerByEvent = new Map(CURATED_US_PAIRS.map((e) => [e.eventKey, e.kalshiTicker]))
  for (const pkg of [...sim.getState().openPackages.values()]) {
    const ticker = kalshiTickerByEvent.get(pkg.eventKey)
    if (!ticker) continue
    try {
      const market = await kalshi.getMarket(ticker)
      if ((market.status === 'finalized' || market.status === 'settled') && (market.result === 'yes' || market.result === 'no')) {
        await sim.settle(pkg.eventKey, market.result, market.close_time)
      }
    } catch {
      // leave open — retried on next run
    }
  }

  const scorecard = computeTwoLegScorecard(sim.getState(), sim.config)
  const events: TwoLegEvent[] = ledger.events
  const payload = JSON.stringify({ scorecard, events }, null, 2)

  if (args.out) await writeFile(args.out, payload, 'utf8')
  if (args.publishBucket) {
    await s3.send(
      new PutObjectCommand({
        Bucket: args.publishBucket,
        Key: 'two-leg-scorecard.json',
        Body: payload,
        ContentType: 'application/json',
        CacheControl: 'no-cache',
      }),
    )
  }

  const s = scorecard
  console.log(`Two-leg paper replay — ${ticks.length} us_ticks (${ticks[0]?.ts ?? '–'} → ${ticks[ticks.length - 1]?.ts ?? '–'})`)
  console.log(
    `  clip $${s.config.clipUsdPerLeg}/leg · bankroll $${s.config.startingBalanceDollars} · latency ${s.config.latencyMs}ms · ` +
      `price protection ${s.config.priceProtectionCents}c · PM US profile ${s.config.pmUsFeeProfile}`,
  )
  console.log(
    `  attempts ${s.attempts.total}: clean ${s.attempts.bothFilled}, leg-risk ${s.attempts.legRiskUnwound}, missed ${s.attempts.bothMissed}, aborted-first ${s.attempts.abortedFirstMissed}, unverified ${s.attempts.unverifiedGap}`,
  )
  console.log(
    `  perfect-capture $${s.capture.perfectCapturePnlDollars.toFixed(2)} → simulated net $${s.capture.simulatedNetPnlDollars.toFixed(2)} (capture ${s.capture.captureRate !== null ? (s.capture.captureRate * 100).toFixed(1) + '%' : '–'})`,
  )
  console.log(
    `  residual unwind P&L $${s.bankroll.residualUnwindPnlDollars.toFixed(2)} · open locked $${s.bankroll.openLockedEdgeDollars.toFixed(2)} (${s.open.pairedContracts} ct) · settled $${s.settled.pnlDollars.toFixed(2)}`,
  )
  console.log(`  standard-fee (post-promo) net would be $${s.capture.standardFeeNetPnlDollars.toFixed(2)}`)
  if (s.attempts.coarseConfirmations > 0) {
    console.log(
      `  WARNING: ${s.attempts.coarseConfirmations}/${s.attempts.total - s.attempts.unverifiedGap} confirmations landed on a coarse tick grid ` +
        `(avg ${s.attempts.averageConfirmLagMs}ms, max ${s.attempts.maxConfirmLagMs}ms vs ${s.config.latencyMs}ms target). ` +
        `Results reflect multi-second quote survival + drift, not true ${s.config.latencyMs}ms execution.`,
    )
  }
}

main().catch((error) => {
  console.error('two-leg replay failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
