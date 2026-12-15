import { mkdir, appendFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CURATED_US_PAIRS, defaultFeeModels, isUsPairPollable } from '@spreadradar/domain'
import { KalshiClient } from '@spreadradar/kalshi-client'
import { connectPmUsMarketSocket, pmUsCredentialsFromEnv, type PmUsMarketSocketHandle } from '@spreadradar/polymarket-us-client'
import type { NormalizedQuote } from '@spreadradar/domain'
import { buildHighFreqTick, fetchKalshiQuoteForPair, type PmUsWsEnvelope } from './ws-core.js'

/**
 * Real-time Polymarket US market WebSocket recorder.
 * Streams every order-book update for active US pairs and pairs each push with
 * a 1-second Kalshi quote refresh, writing sub-second `us_tick` JSONL records
 * (source: 'pm_us_ws') that two-leg-runner.ts can replay directly.
 *
 * Usage (from repo root):
 *   npx tsx apps/ingest/src/pm-us-ws-recorder.ts --duration 120
 *   npx tsx apps/ingest/src/pm-us-ws-recorder.ts --event NFL-SF-LAC-2026-12-17-K-US --duration 3600
 *
 * Credentials load from apps/executor/.env (or process.env). Never places orders.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))

interface RecorderArgs {
  durationSec: number
  kalshiIntervalMs: number
  eventFilter?: string
  outDir: string
}

function parseArgs(argv: string[]): RecorderArgs {
  const args: RecorderArgs = {
    durationSec: 120,
    kalshiIntervalMs: 1000,
    outDir: path.resolve(HERE, '../../../data/ws-ticks'),
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const val = argv[i + 1]
    if (flag === '--duration' && val) {
      args.durationSec = Number(val)
      i++
    } else if (flag === '--kalshi-interval-ms' && val) {
      args.kalshiIntervalMs = Number(val)
      i++
    } else if (flag === '--event' && val) {
      args.eventFilter = val
      i++
    } else if (flag === '--out-dir' && val) {
      args.outDir = val
      i++
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`)
    }
  }
  if (!(args.durationSec > 0) || !(args.kalshiIntervalMs >= 500)) {
    throw new Error('--duration must be > 0 and --kalshi-interval-ms must be >= 500')
  }
  return args
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(path.join(HERE, '../../executor/.env'))
  } catch {
    // fall back to process.env / Secrets Manager-injected env
  }
  const args = parseArgs(process.argv.slice(2))
  const credentials = pmUsCredentialsFromEnv()
  if (!credentials) throw new Error('Set POLYMARKET_US_KEY_ID and POLYMARKET_US_SECRET_KEY (or apps/executor/.env)')

  const entries = CURATED_US_PAIRS.filter(
    (e) => isUsPairPollable(e) && e.legVenue === 'kalshi' && (!args.eventFilter || e.eventKey === args.eventFilter),
  )
  if (entries.length === 0) throw new Error(`No pollable Kalshi × PM US pairs matched${args.eventFilter ? ` '${args.eventFilter}'` : ''}`)

  const bySlug = new Map(entries.map((e) => [e.polymarketUsSlug, e]))
  const kalshi = new KalshiClient()
  const feeModels = defaultFeeModels()
  const kalshiQuotes = new Map<string, NormalizedQuote>()

  await mkdir(args.outDir, { recursive: true })
  const outFile = path.join(args.outDir, `pm-us-ws-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`)

  let wsMessages = 0
  let bookUpdates = 0
  let ticksWritten = 0
  let signalsFound = 0
  let stopped = false
  const wsRef: { current: PmUsMarketSocketHandle | null } = { current: null }
  let reconnectAttempts = 0

  const writeTick = async (entry: (typeof entries)[number], book: NonNullable<PmUsWsEnvelope['marketData']>, recvTs: string): Promise<void> => {
    const tick = buildHighFreqTick({
      entry,
      pmUsBook: book,
      pmUsMarketQuestion: entry.resolutionSource,
      kalshiQuote: kalshiQuotes.get(entry.eventKey),
      recvTs,
      feeModels,
    })
    if (!tick) return
    await appendFile(outFile, `${JSON.stringify(tick)}\n`, 'utf8')
    ticksWritten += 1
    if (tick.signal) {
      signalsFound += 1
      console.log(
        `⚡ HF SIGNAL ${tick.eventKey} net ${(tick.signal.netEdgePct * 100).toFixed(2)}% ` +
          `(${tick.signal.direction.cheapVenue} YES @ ${tick.signal.direction.cheapYesAsk} + ` +
          `${tick.signal.direction.expensiveVenue} NO @ ${tick.signal.direction.expensiveNoAsk.toFixed(4)}) ` +
          `max ${tick.signal.maxContracts ?? '?'} ct · exchange lag ${tick.exchangeLagMs ?? '?'}ms`,
      )
    }
  }

  const connect = (): void => {
    wsRef.current = connectPmUsMarketSocket({
      credentials,
      slugs: [...bySlug.keys()],
      subscriptionType: 1,
      onOpen: () => {
        reconnectAttempts = 0
        console.log(`[ws] connected — streaming ${bySlug.size} PM US books`)
      },
      onError: (err) => console.error(`[ws] error: ${err.message}`),
      onClose: (code, reason) => {
        if (stopped) return
        reconnectAttempts += 1
        const backoff = Math.min(10_000, 500 * 2 ** Math.min(reconnectAttempts, 5))
        console.warn(`[ws] closed (${code} ${reason}) — reconnecting in ${backoff}ms`)
        setTimeout(() => {
          if (!stopped) connect()
        }, backoff)
      },
      onMessage: (raw, recvTs) => {
        wsMessages += 1
        const msg = raw as PmUsWsEnvelope
        if (msg.error) {
          console.error(`[ws] server error: ${msg.error}`)
          return
        }
        const book = msg.marketData
        if (!book?.marketSlug) return
        const entry = bySlug.get(book.marketSlug)
        if (!entry) return
        bookUpdates += 1
        void writeTick(entry, book, recvTs).catch((err) =>
          console.error('[ws] write failed:', err instanceof Error ? err.message : err),
        )
      },
    })
  }

  const refreshKalshi = async (): Promise<void> => {
    let idx = 0
    const worker = async (): Promise<void> => {
      while (idx < entries.length && !stopped) {
        const entry = entries[idx++]!
        try {
          kalshiQuotes.set(entry.eventKey, await fetchKalshiQuoteForPair(kalshi, entry))
        } catch (err) {
          console.error(`[kalshi] ${entry.eventKey}: ${err instanceof Error ? err.message : err}`)
        }
      }
    }
    await Promise.all([worker(), worker()])
  }

  console.log(`Recording ${entries.length} pairs for ${args.durationSec}s → ${outFile}`)
  await refreshKalshi()
  connect()

  const kalshiTimer = setInterval(() => {
    if (!stopped) void refreshKalshi()
  }, args.kalshiIntervalMs)

  const statsTimer = setInterval(() => {
    console.log(`[stats] ws_msgs=${wsMessages} book_updates=${bookUpdates} ticks=${ticksWritten} signals=${signalsFound} ws_connected=${wsRef.current?.connected ?? false}`)
  }, 15_000)

  await new Promise<void>((resolve) => {
    const onSignal = (): void => {
      console.log('\nStopping on signal…')
      resolve()
    }
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    setTimeout(resolve, args.durationSec * 1000)
  })

  stopped = true
  clearInterval(kalshiTimer)
  clearInterval(statsTimer)
  wsRef.current?.close()
  console.log(`Done: ${wsMessages} WS messages, ${ticksWritten} sub-second ticks, ${signalsFound} signals → ${outFile}`)
}

main().catch((error) => {
  console.error('recorder failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
