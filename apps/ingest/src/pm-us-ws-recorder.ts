import { mkdir, appendFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CURATED_US_PAIRS, defaultFeeModels, isUsPairPollable } from '@spreadradar/domain'
import {
  connectKalshiOrderbookSocket,
  KalshiClient,
  type KalshiOrderbookSocketHandle,
  type KalshiYesTopOfBook,
} from '@spreadradar/kalshi-client'
import {
  connectPmUsMarketSocket,
  pmUsBookToQuote,
  pmUsCredentialsFromEnv,
  type PmUsMarketSocketHandle,
} from '@spreadradar/polymarket-us-client'
import type { NormalizedQuote } from '@spreadradar/domain'
import {
  buildDualWsTick,
  buildHighFreqTick,
  fetchKalshiQuoteForPair,
  type DualWsTrigger,
  type PmUsWsEnvelope,
} from './ws-core.js'

/**
 * Real-time Polymarket US (+ optional Kalshi) market WebSocket recorder.
 *
 * Default mode: streams PM US order-book pushes and pairs them with a 1-second
 * REST-polled Kalshi quote.
 *
 * `--kalshi-ws` mode: streams BOTH venues over authenticated WebSockets and
 * emits a `dual_ws` tick on EVERY order-book update from EITHER venue, pairing
 * it with the latest cached quote from the other leg (sub-100ms staleness on
 * both sides instead of ~520ms median on Kalshi).
 *
 * Usage (from repo root):
 *   npx tsx apps/ingest/src/pm-us-ws-recorder.ts --kalshi-ws --duration 120
 *   npx tsx apps/ingest/src/pm-us-ws-recorder.ts --kalshi-ws --event NFL-SF-LAC-2026-12-17-K-US --duration 30600
 *
 * Credentials load from apps/executor/.env (or process.env). Never places orders.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))

interface RecorderArgs {
  durationSec: number
  kalshiIntervalMs: number
  kalshiWs: boolean
  eventFilter?: string
  outDir: string
}

function parseArgs(argv: string[]): RecorderArgs {
  const args: RecorderArgs = {
    durationSec: 120,
    kalshiIntervalMs: 1000,
    kalshiWs: false,
    outDir: path.resolve(HERE, '../../../data/ws-ticks'),
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const val = argv[i + 1]
    if (flag === '--kalshi-ws') {
      args.kalshiWs = true
    } else if (flag === '--duration' && val) {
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
    process.loadEnvFile(path.resolve(HERE, '../../executor/.env'))
  } catch {
    // fall back to process.env / Secrets Manager-injected env
  }
  const args = parseArgs(process.argv.slice(2))
  const credentials = pmUsCredentialsFromEnv()
  if (!credentials) throw new Error('Set POLYMARKET_US_KEY_ID and POLYMARKET_US_SECRET_KEY (or apps/executor/.env)')

  const kalshiKeyId = process.env.KALSHI_KEY_ID
  const kalshiPrivateKeyPem = process.env.KALSHI_PRIVATE_KEY_PEM?.replace(/\\n/g, '\n')
  if (args.kalshiWs && (!kalshiKeyId || !kalshiPrivateKeyPem)) {
    throw new Error('--kalshi-ws requires KALSHI_KEY_ID and KALSHI_PRIVATE_KEY_PEM (or apps/executor/.env)')
  }

  const entries = CURATED_US_PAIRS.filter(
    (e) => isUsPairPollable(e) && e.legVenue === 'kalshi' && (!args.eventFilter || e.eventKey === args.eventFilter),
  )
  if (entries.length === 0) throw new Error(`No pollable Kalshi × PM US pairs matched${args.eventFilter ? ` '${args.eventFilter}'` : ''}`)

  const bySlug = new Map(entries.map((e) => [e.polymarketUsSlug, e]))
  const byTicker = new Map(entries.map((e) => [e.kalshiTicker as string, e]))
  const kalshi = new KalshiClient()
  const feeModels = defaultFeeModels()
  const kalshiQuotes = new Map<string, NormalizedQuote>()
  const kalshiTops = new Map<string, KalshiYesTopOfBook>()
  const kalshiAsOf = new Map<string, string>()
  const kalshiExchangeTsMs = new Map<string, number | undefined>()
  const pmUsQuotes = new Map<string, NormalizedQuote>()
  const pmUsTransactTimes = new Map<string, string | undefined>()

  await mkdir(args.outDir, { recursive: true })
  const outFile = path.join(args.outDir, `pm-us-ws-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`)

  let wsMessages = 0
  let bookUpdates = 0
  let kalshiWsUpdates = 0
  let ticksWritten = 0
  let signalsFound = 0
  let stopped = false
  let writeQueue: Promise<void> = Promise.resolve()
  const pmUsWsRef: { current: PmUsMarketSocketHandle | null } = { current: null }
  const kalshiWsRef: { current: KalshiOrderbookSocketHandle | null } = { current: null }
  let pmUsReconnectAttempts = 0
  let kalshiReconnectAttempts = 0

  const logSignal = (tick: { eventKey: string; signal: NonNullable<ReturnType<typeof buildHighFreqTick>>['signal'] }, extra = ''): void => {
    if (!tick.signal) return
    signalsFound += 1
    console.log(
      `⚡ HF SIGNAL ${tick.eventKey} net ${(tick.signal.netEdgePct * 100).toFixed(2)}% ` +
        `(${tick.signal.direction.cheapVenue} YES @ ${tick.signal.direction.cheapYesAsk} + ` +
        `${tick.signal.direction.expensiveVenue} NO @ ${tick.signal.direction.expensiveNoAsk.toFixed(4)}) ` +
        `max ${tick.signal.maxContracts ?? '?'} ct ${extra}`,
    )
  }

  const enqueue = (line: string): void => {
    writeQueue = writeQueue.then(() => appendFile(outFile, line, 'utf8')).catch((err) => {
      console.error('[write] failed:', err instanceof Error ? err.message : err)
    })
  }

  const writeDualTick = (entry: (typeof entries)[number], trigger: DualWsTrigger, recvTs: string): void => {
    const tick = buildDualWsTick({
      entry,
      kalshiTop: kalshiTops.get(entry.kalshiTicker as string),
      kalshiAsOf: kalshiAsOf.get(entry.eventKey),
      kalshiExchangeTsMs: kalshiExchangeTsMs.get(entry.eventKey),
      pmUsQuote: pmUsQuotes.get(entry.eventKey),
      pmUsTransactTime: pmUsTransactTimes.get(entry.eventKey),
      trigger,
      recvTs,
      feeModels,
    })
    if (!tick) return
    ticksWritten += 1
    enqueue(`${JSON.stringify(tick)}\n`)
    logSignal(tick, `trigger ${trigger} · kalshi age ${tick.kalshiLagMs ?? '?'}ms · pm_us lag ${tick.exchangeLagMs ?? '?'}ms`)
  }

  const connectPmUs = (): void => {
    pmUsWsRef.current = connectPmUsMarketSocket({
      credentials,
      slugs: [...bySlug.keys()],
      subscriptionType: 1,
      onOpen: () => {
        pmUsReconnectAttempts = 0
        console.log(`[pm-us ws] connected — streaming ${bySlug.size} PM US books`)
      },
      onError: (err) => console.error(`[pm-us ws] error: ${err.message}`),
      onClose: (code, reason) => {
        if (stopped) return
        pmUsReconnectAttempts += 1
        const backoff = Math.min(10_000, 500 * 2 ** Math.min(pmUsReconnectAttempts, 5))
        console.warn(`[pm-us ws] closed (${code} ${reason}) — reconnecting in ${backoff}ms`)
        setTimeout(() => {
          if (!stopped) connectPmUs()
        }, backoff)
      },
      onMessage: (raw, recvTs) => {
        wsMessages += 1
        const msg = raw as PmUsWsEnvelope
        if (msg.error) {
          console.error(`[pm-us ws] server error: ${msg.error}`)
          return
        }
        const book = msg.marketData
        if (!book?.marketSlug) return
        const entry = bySlug.get(book.marketSlug)
        if (!entry) return
        bookUpdates += 1

        if (args.kalshiWs) {
          if (book.state && book.state !== 'MARKET_STATE_OPEN') return
          const quote = pmUsBookToQuote(book, {
            eventKey: entry.eventKey,
            market: { slug: entry.polymarketUsSlug, question: entry.resolutionSource, description: entry.resolutionSource },
            resolutionSource: entry.resolutionSource,
            asOf: recvTs,
          })
          pmUsQuotes.set(entry.eventKey, quote)
          pmUsTransactTimes.set(entry.eventKey, book.transactTime)
          writeDualTick(entry, 'pm_us_ws', recvTs)
          return
        }

        const tick = buildHighFreqTick({
          entry,
          pmUsBook: book,
          pmUsMarketQuestion: entry.resolutionSource,
          kalshiQuote: kalshiQuotes.get(entry.eventKey),
          recvTs,
          feeModels,
        })
        if (!tick) return
        ticksWritten += 1
        enqueue(`${JSON.stringify(tick)}\n`)
        logSignal(tick, `exchange lag ${tick.exchangeLagMs ?? '?'}ms`)
      },
    })
  }

  const connectKalshi = (): void => {
    if (!args.kalshiWs || !kalshiKeyId || !kalshiPrivateKeyPem) return
    kalshiWsRef.current = connectKalshiOrderbookSocket({
      credentials: { keyId: kalshiKeyId, privateKeyPem: kalshiPrivateKeyPem },
      tickers: [...byTicker.keys()],
      url: process.env.KALSHI_WS_URL,
      onOpen: () => {
        kalshiReconnectAttempts = 0
        console.log(`[kalshi ws] connected — streaming ${byTicker.size} Kalshi books`)
      },
      onError: (err) => console.error(`[kalshi ws] error: ${err.message}`),
      onClose: (code, reason) => {
        if (stopped) return
        kalshiReconnectAttempts += 1
        const backoff = Math.min(10_000, 500 * 2 ** Math.min(kalshiReconnectAttempts, 5))
        console.warn(`[kalshi ws] closed (${code} ${reason}) — reconnecting in ${backoff}ms`)
        setTimeout(() => {
          if (!stopped) connectKalshi()
        }, backoff)
      },
      onBook: (update) => {
        kalshiWsUpdates += 1
        const entry = byTicker.get(update.ticker)
        if (!entry) return
        kalshiTops.set(update.ticker, update.top)
        kalshiAsOf.set(entry.eventKey, update.recvTs)
        kalshiExchangeTsMs.set(entry.eventKey, update.exchangeTsMs)
        writeDualTick(entry, 'kalshi_ws', update.recvTs)
      },
    })
  }

  const refreshKalshiRest = async (): Promise<void> => {
    let idx = 0
    const worker = async (): Promise<void> => {
      while (idx < entries.length && !stopped) {
        const entry = entries[idx++]!
        try {
          kalshiQuotes.set(entry.eventKey, await fetchKalshiQuoteForPair(kalshi, entry))
        } catch (err) {
          console.error(`[kalshi rest] ${entry.eventKey}: ${err instanceof Error ? err.message : err}`)
        }
      }
    }
    await Promise.all([worker(), worker()])
  }

  console.log(
    `Recording ${entries.length} pairs for ${args.durationSec}s (${args.kalshiWs ? 'DUAL WebSocket' : 'PM US WS + 1s Kalshi REST'}) → ${outFile}`,
  )
  if (!args.kalshiWs) await refreshKalshiRest()
  connectPmUs()
  connectKalshi()

  const kalshiTimer = args.kalshiWs
    ? undefined
    : setInterval(() => {
        if (!stopped) void refreshKalshiRest()
      }, args.kalshiIntervalMs)

  const statsTimer = setInterval(() => {
    console.log(
      `[stats] pm_us_msgs=${wsMessages} pm_us_updates=${bookUpdates} kalshi_ws_updates=${kalshiWsUpdates} ` +
        `ticks=${ticksWritten} signals=${signalsFound} pm_us_connected=${pmUsWsRef.current?.connected ?? false} ` +
        `kalshi_connected=${kalshiWsRef.current?.connected ?? false}`,
    )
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
  if (kalshiTimer) clearInterval(kalshiTimer)
  clearInterval(statsTimer)
  pmUsWsRef.current?.close()
  kalshiWsRef.current?.close()
  await writeQueue
  console.log(
    `Done: ${wsMessages} PM US msgs, ${kalshiWsUpdates} Kalshi WS updates, ${ticksWritten} ticks, ${signalsFound} signals → ${outFile}`,
  )
}

main().catch((error) => {
  console.error('recorder failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
