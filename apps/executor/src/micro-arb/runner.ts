import { appendFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { CURATED_US_PAIRS } from '@spreadradar/domain'
import {
  connectKalshiOrderbookSocket,
  KalshiClient,
  KALSHI_PROD_BASE_URL,
  type KalshiOrderbookSocketHandle,
  type KalshiYesTopOfBook,
} from '@spreadradar/kalshi-client'
import {
  connectPmUsMarketSocket,
  pmUsBookToQuote,
  pmUsCredentialsFromEnv,
  PolymarketUsClient,
  type PmUsMarketSocketHandle,
} from '@spreadradar/polymarket-us-client'
import type { NormalizedQuote } from '@spreadradar/domain'
import { isActiveBookState, type PmUsWsEnvelope } from '@spreadradar/ingest'
import {
  bestGrossMicroArbEdge,
  planMicroArb,
  MICRO_ARB_DEFAULT_CLIP_USD,
  type MicroArbPlan,
} from './plan.js'
import {
  executeMicroArbAttempt,
  LocalMicroArbLiveLedger,
  MICRO_ARB_MAX_ATTEMPTS_PER_SESSION,
  MICRO_ARB_MAX_DAILY_LOSS_USD,
  pmUsBuyingPowerUsd,
  type MicroArbSessionState,
} from './live.js'

/**
 * Dual-WebSocket micro-arb runner (Kalshi × Polymarket US).
 *
 * Default is SHADOW mode: prints the exact IOC limit orders `planMicroArb` would
 * send when a net-of-fee gap opens. With `--preview`, validates both legs against
 * Polymarket US's NON-EXECUTING `/v1/order/preview`.
 *
 * `--live` submits real bounded IOC orders ONLY when ALL of these hold:
 *   1. `ARB_LIVE_ENABLED=true` in the environment.
 *   2. Interactive TTY + typed confirmation (`LIVE $<clip>`).
 *   3. Sufficient cash on BOTH venues (checked at startup and before each attempt).
 *   4. `--max-attempts` in 1..3 (default 1), $15 daily loss cap, kill switch clear.
 *
 * Usage:
 *   npx tsx apps/executor/src/micro-arb/runner.ts --event NFL-CHI-BUF-2026-12-19-K-US --duration 300 --preview
 *
 * Kill switch: `touch KILL` in the repo root (or `ARB_KILL=1`) stops immediately.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../../../..')

interface RunnerArgs {
  eventKey: string
  durationSec: number
  clipUsd: number
  priceProtectionCents: number
  cooldownMs: number
  preview: boolean
  live: boolean
  maxAttempts: number
}

function parseArgs(argv: string[]): RunnerArgs {
  const args: RunnerArgs = {
    eventKey: '',
    durationSec: 300,
    clipUsd: MICRO_ARB_DEFAULT_CLIP_USD,
    priceProtectionCents: 1,
    cooldownMs: 15_000,
    preview: false,
    live: false,
    maxAttempts: 1,
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const val = argv[i + 1]
    if (flag === '--event' && val) {
      args.eventKey = val
      i++
    } else if (flag === '--duration' && val) {
      args.durationSec = Number(val)
      i++
    } else if (flag === '--clip' && val) {
      args.clipUsd = Number(val)
      i++
    } else if (flag === '--price-protection-cents' && val) {
      args.priceProtectionCents = Number(val)
      i++
    } else if (flag === '--cooldown-ms' && val) {
      args.cooldownMs = Number(val)
      i++
    } else if (flag === '--max-attempts' && val) {
      args.maxAttempts = Number(val)
      i++
    } else if (flag === '--preview') {
      args.preview = true
    } else if (flag === '--live') {
      args.live = true
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`)
    }
  }
  if (!args.eventKey) throw new Error('--event <eventKey> is required')
  if (!(args.durationSec > 0) || !(args.cooldownMs >= 1000)) {
    throw new Error('--duration must be > 0 and --cooldown-ms must be >= 1000')
  }
  if (!Number.isInteger(args.maxAttempts) || args.maxAttempts < 1 || args.maxAttempts > MICRO_ARB_MAX_ATTEMPTS_PER_SESSION) {
    throw new Error(`--max-attempts must be an integer in 1..${MICRO_ARB_MAX_ATTEMPTS_PER_SESSION}`)
  }
  return args
}

function killed(): boolean {
  return process.env.ARB_KILL === '1' || existsSync(path.join(REPO_ROOT, 'KILL'))
}

function fmtPlan(plan: MicroArbPlan): string {
  const k = plan.kalshi
  const p = plan.polymarketUs
  return (
    `${plan.direction} · ${plan.contracts} pairs · detection ${(plan.detectionNetEdgePct * 100).toFixed(2)}% net · ` +
    `worst-case ${(plan.worstCaseNetEdgePct * 100).toFixed(2)}% net\n` +
    `   Kalshi ${k.outcome} ${k.contracts}ct @ ≤$${k.contractLimitPrice.toFixed(2)} ` +
    `(spend ≤$${k.worstCaseSpendUsd.toFixed(2)}, fee $${k.worstCaseFeeUsd.toFixed(2)}) [${k.order.ticker}]\n` +
    `   PM US  ${p.outcome} ${p.contracts}ct @ ≤$${p.contractLimitPrice.toFixed(2)} ` +
    `(spend ≤$${p.worstCaseSpendUsd.toFixed(2)}, fee $${p.worstCaseFeeUsd.toFixed(2)}) ` +
    `[${p.order.intent} price.value=${p.order.price.value} = YES-side]\n` +
    `   Worst-case double fill: spend $${plan.worstCaseSpendUsd.toFixed(2)} → payout $${(plan.contracts).toFixed(2)} ` +
    `→ +$${plan.worstCaseNetProfitUsd.toFixed(2)} net (post-promo Θ=0.095: +$${plan.postPromoBaseNetProfitUsd.toFixed(2)})`
  )
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(path.join(HERE, '../../.env'))
  } catch {
    // fall back to process.env
  }
  const args = parseArgs(process.argv.slice(2))
  if (killed()) {
    console.log('Kill switch active (KILL file or ARB_KILL=1) — exiting without connecting.')
    return
  }

  const entry = CURATED_US_PAIRS.find((e) => e.eventKey === args.eventKey)
  if (!entry) throw new Error(`Unknown US pair '${args.eventKey}'`)
  if (!entry.active) throw new Error(`Pair '${args.eventKey}' is retired (active: false)`)
  if (entry.legVenue !== 'kalshi' || !entry.kalshiTicker || entry.kalshiSide !== 'YES') {
    throw new Error(`Micro-arb planner requires a YES-side Kalshi leg on '${args.eventKey}'`)
  }

  const pmCreds = pmUsCredentialsFromEnv()
  if (!pmCreds) throw new Error('Set POLYMARKET_US_KEY_ID and POLYMARKET_US_SECRET_KEY')
  const kalshiKeyId = process.env.KALSHI_KEY_ID
  const kalshiPrivateKeyPem = process.env.KALSHI_PRIVATE_KEY_PEM?.replace(/\\n/g, '\n')
  if (!kalshiKeyId || !kalshiPrivateKeyPem) throw new Error('Set KALSHI_KEY_ID and KALSHI_PRIVATE_KEY_PEM')

  const pmUs = new PolymarketUsClient({ credentials: pmCreds })
  const kalshi = new KalshiClient({
    baseUrl: KALSHI_PROD_BASE_URL,
    keyId: kalshiKeyId,
    privateKeyPem: kalshiPrivateKeyPem,
  })
  const kalshiTicker = entry.kalshiTicker
  const logDir = path.join(HERE, '../../logs')
  await mkdir(logDir, { recursive: true })
  const logFile = path.join(
    logDir,
    `micro-arb-${args.live ? 'live' : 'shadow'}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  )

  let liveState: MicroArbSessionState | undefined
  let liveLedger: LocalMicroArbLiveLedger | undefined
  let liveInFlight = false
  let stopRequested = false

  if (args.live) {
    if (process.env.ARB_LIVE_ENABLED !== 'true') {
      console.error('REFUSED: --live requires ARB_LIVE_ENABLED=true in the environment.')
      process.exit(1)
    }
    if (!input.isTTY || !output.isTTY) {
      console.error('REFUSED: --live requires an interactive terminal for typed operator confirmation.')
      process.exit(1)
    }
    const [kBal, pBal] = await Promise.all([kalshi.getBalance(), pmUs.getBalances()])
    console.log(
      `LIVE pre-flight balances: Kalshi $${kBal.balanceDollars.toFixed(2)} · ` +
        `PM US buying power $${pmUsBuyingPowerUsd(pBal).toFixed(2)}`,
    )
    const rl = createInterface({ input, output })
    const phrase = `LIVE $${args.clipUsd}`
    const answer = await rl.question(
      `Arm ${args.maxAttempts} live attempt(s) on ${entry.eventKey} ($${args.clipUsd}/leg, ` +
        `$${MICRO_ARB_MAX_DAILY_LOSS_USD} daily loss cap)? Type "${phrase}" to confirm: `,
    )
    rl.close()
    if (answer.trim() !== phrase) {
      console.log('Aborted — confirmation did not match. ZERO live orders enabled.')
      return
    }
    liveState = { attemptsUsed: 0, realizedPnlUsd: 0, halted: false }
    liveLedger = new LocalMicroArbLiveLedger(logDir)
  }

  let kalshiTop: KalshiYesTopOfBook | undefined
  let kalshiAsOf = ''
  let pmQuote: NormalizedQuote | undefined
  let stopped = false
  let updates = 0
  let tickets = 0
  let previews = 0
  let bestEdgeSeen = 0
  let lastTicketAt = 0
  let previewInFlight = false
  let pmReconnects = 0
  let kReconnects = 0

  const record = (obj: Record<string, unknown>): void => {
    void appendFile(logFile, `${JSON.stringify({ ts: new Date().toISOString(), ...obj })}\n`, 'utf8').catch(
      (err) => console.error('[log] write failed:', err),
    )
  }

  const evaluate = (trigger: 'kalshi_ws' | 'pm_us_ws', recvTs: string): void => {
    if (stopped || stopRequested || killed() || !kalshiTop || !pmQuote) return
    if (pmQuote.bidSize === undefined || pmQuote.askSize === undefined) return
    updates += 1
    const kalshiLagMs = Date.parse(recvTs) - Date.parse(kalshiAsOf)
    if (kalshiLagMs > 2000) return

    const plan = planMicroArb(
      {
        kalshiTicker,
        pmUsSlug: entry.polymarketUsSlug,
        kalshi: {
          yesBid: kalshiTop.yesBid,
          yesAsk: kalshiTop.yesAsk,
          yesBidSize: kalshiTop.yesBidSize,
          yesAskSize: kalshiTop.yesAskSize,
          asOf: kalshiAsOf,
        },
        polymarketUs: {
          yesBid: pmQuote.bidPrice,
          yesAsk: pmQuote.askPrice,
          yesBidSize: pmQuote.bidSize,
          yesAskSize: pmQuote.askSize,
          asOf: pmQuote.asOf,
        },
      },
      { clipUsdPerLeg: args.clipUsd, priceProtectionCents: args.priceProtectionCents },
    )

    bestEdgeSeen = Math.max(
      bestEdgeSeen,
      bestGrossMicroArbEdge(
        {
          yesBid: kalshiTop.yesBid,
          yesAsk: kalshiTop.yesAsk,
          yesBidSize: kalshiTop.yesBidSize,
          yesAskSize: kalshiTop.yesAskSize,
          asOf: kalshiAsOf,
        },
        {
          yesBid: pmQuote.bidPrice,
          yesAsk: pmQuote.askPrice,
          yesBidSize: pmQuote.bidSize,
          yesAskSize: pmQuote.askSize,
          asOf: pmQuote.asOf,
        },
      ),
    )
    if (!plan) return

    const now = Date.now()
    if (now - lastTicketAt < args.cooldownMs || previewInFlight || liveInFlight) return
    lastTicketAt = now
    tickets += 1

    if (args.live && liveState && liveLedger) {
      liveInFlight = true
      console.log(`\n🎯 LIVE SIGNAL #${tickets} (${trigger}, kalshi age ${kalshiLagMs}ms)\n${fmtPlan(plan)}\n`)
      record({ kind: 'live_signal', ticket: tickets, trigger, kalshiLagMs, plan })
      void executeMicroArbAttempt(
        { kalshi, polymarketUs: pmUs },
        liveLedger,
        plan,
        liveState,
        { maxAttemptsPerSession: args.maxAttempts, maxDailyLossUsd: MICRO_ARB_MAX_DAILY_LOSS_USD },
      )
        .then((res) => {
          console.log(
            res.outcome === 'rejected'
              ? `   ⏭ Live attempt skipped: ${res.reason}`
              : `   ${res.outcome === 'hedged' ? '✅' : '⚠️'} Live result: ${res.outcome} · hedged=${res.hedgedContracts}ct · ` +
                  `residual=${res.residualContracts}ct · P&L=$${res.attemptPnlUsd.toFixed(4)}` +
                  `${res.reason ? ` · ${res.reason}` : ''}`,
          )
          record({ kind: 'live_result', ticket: tickets, result: res })
          if (res.outcome === 'rejected') {
            // e.g. deposit not arrived yet — back off before re-checking balances.
            lastTicketAt = Date.now() + 45_000
          } else if (liveState.halted || liveState.attemptsUsed >= args.maxAttempts) {
            stopRequested = true
          }
        })
        .catch((err) => {
          liveState.halted = true
          liveState.haltReason = err instanceof Error ? err.message : String(err)
          stopRequested = true
          console.error(`   ✗ Live attempt threw — session halted: ${liveState.haltReason}`)
          record({ kind: 'live_error', ticket: tickets, error: liveState.haltReason })
        })
        .finally(() => {
          liveInFlight = false
        })
      return
    }

    console.log(`\n🎯 SHADOW ARB #${tickets} (${trigger}, kalshi age ${kalshiLagMs}ms)\n${fmtPlan(plan)}\n`)
    record({ kind: 'shadow_ticket', ticket: tickets, trigger, kalshiLagMs, plan })

    if (args.preview && !previewInFlight) {
      previewInFlight = true
      void Promise.all([
        pmUs.previewOrder(plan.polymarketUs.order),
        Promise.resolve(
          pmUs.previewOrder({
            ...plan.polymarketUs.order,
            intent:
              plan.polymarketUs.order.intent === 'ORDER_INTENT_BUY_LONG'
                ? 'ORDER_INTENT_BUY_SHORT'
                : 'ORDER_INTENT_BUY_LONG',
            price: {
              value: (1 - Number(plan.polymarketUs.order.price.value)).toFixed(4),
              currency: 'USD',
            },
          }),
        ),
      ])
        .then(([primary, complement]) => {
          previews += 1
          const pState = primary.order?.state ?? 'unknown'
          const cState = complement.order?.state ?? 'unknown'
          console.log(
            `   ✓ PM US non-executing preview accepted: primary=${pState} (outcome=${primary.order?.marketMetadata?.outcome ?? '?'}), ` +
              `complement=${cState} — ZERO orders placed`,
          )
          record({ kind: 'pm_us_preview', ticket: tickets, primary, complement })
        })
        .catch((err) => {
          console.error(`   ✗ PM US preview rejected: ${err instanceof Error ? err.message : err}`)
          record({ kind: 'pm_us_preview_error', ticket: tickets, error: String(err) })
        })
        .finally(() => {
          previewInFlight = false
        })
    }
  }

  const pmWsRef: { current: PmUsMarketSocketHandle | null } = { current: null }
  const kWsRef: { current: KalshiOrderbookSocketHandle | null } = { current: null }

  const connectPm = (): void => {
    pmWsRef.current = connectPmUsMarketSocket({
      credentials: pmCreds,
      slugs: [entry.polymarketUsSlug],
      subscriptionType: 1,
      onOpen: () => {
        pmReconnects = 0
        console.log(`[pm-us ws] connected → ${entry.polymarketUsSlug}`)
      },
      onError: (err) => console.error(`[pm-us ws] error: ${err.message}`),
      onClose: (code, reason) => {
        if (stopped) return
        pmReconnects += 1
        const backoff = Math.min(10_000, 500 * 2 ** Math.min(pmReconnects, 5))
        console.warn(`[pm-us ws] closed (${code} ${reason}) — reconnecting in ${backoff}ms`)
        setTimeout(() => {
          if (!stopped) connectPm()
        }, backoff)
      },
      onMessage: (raw, recvTs) => {
        const msg = raw as PmUsWsEnvelope
        const book = msg.marketData
        if (!book || !isActiveBookState(book.state)) return
        pmQuote = pmUsBookToQuote(book, {
          eventKey: entry.eventKey,
          market: { slug: entry.polymarketUsSlug, question: entry.resolutionSource, description: entry.resolutionSource },
          resolutionSource: entry.resolutionSource,
          asOf: recvTs,
        })
        evaluate('pm_us_ws', recvTs)
      },
    })
  }

  const connectK = (): void => {
    kWsRef.current = connectKalshiOrderbookSocket({
      credentials: { keyId: kalshiKeyId, privateKeyPem: kalshiPrivateKeyPem },
      tickers: [kalshiTicker],
      url: process.env.KALSHI_WS_URL,
      onOpen: () => {
        kReconnects = 0
        console.log(`[kalshi ws] connected → ${kalshiTicker}`)
      },
      onError: (err) => console.error(`[kalshi ws] error: ${err.message}`),
      onClose: (code, reason) => {
        if (stopped) return
        kReconnects += 1
        const backoff = Math.min(10_000, 500 * 2 ** Math.min(kReconnects, 5))
        console.warn(`[kalshi ws] closed (${code} ${reason}) — reconnecting in ${backoff}ms`)
        setTimeout(() => {
          if (!stopped) connectK()
        }, backoff)
      },
      onBook: (update) => {
        kalshiTop = update.top
        kalshiAsOf = update.recvTs
        evaluate('kalshi_ws', update.recvTs)
      },
    })
  }

  console.log(
    args.live
      ? `Micro-arb LIVE mode (ARMED: max ${args.maxAttempts} attempt(s), $${MICRO_ARB_MAX_DAILY_LOSS_USD} daily loss cap) — ` +
          `${entry.eventKey} · clip $${args.clipUsd}/leg · ${args.priceProtectionCents}¢ protection · ${args.durationSec}s\n` +
          `Logging to ${logFile} + micro-arb-live-ledger.jsonl\n` +
          `Kill switch: touch KILL (or ARB_KILL=1).`
      : `Micro-arb SHADOW mode (${args.preview ? 'WITH non-executing PM US previews' : 'local math only'}) — ` +
          `${entry.eventKey} · clip $${args.clipUsd}/leg · ${args.priceProtectionCents}¢ protection · ${args.durationSec}s\n` +
          `Logging to ${logFile}\n` +
          `Kill switch: touch KILL (or ARB_KILL=1). ZERO live orders can be placed by this runner.`,
  )
  record({ kind: 'start', eventKey: entry.eventKey, args, sessionId: randomUUID() })

  connectPm()
  connectK()

  const statsTimer = setInterval(() => {
    console.log(
      `[stats] updates=${updates} tickets=${tickets} previews=${previews} bestGrossSeen=${(bestEdgeSeen * 100).toFixed(2)}% ` +
        `k_connected=${kWsRef.current?.connected ?? false} pm_connected=${pmWsRef.current?.connected ?? false}` +
        (liveState ? ` attempts=${liveState.attemptsUsed}/${args.maxAttempts} pnl=$${liveState.realizedPnlUsd.toFixed(4)}` : ''),
    )
  }, 15_000)

  await new Promise<void>((resolve) => {
    const stop = (): void => resolve()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    const timer = setInterval(() => {
      if (killed()) {
        console.log('\nKill switch tripped — stopping.')
        clearInterval(timer)
        resolve()
      } else if (stopRequested && !liveInFlight) {
        console.log('\nSession attempt/halt condition reached — stopping.')
        clearInterval(timer)
        resolve()
      }
    }, 500)
    setTimeout(() => {
      clearInterval(timer)
      resolve()
    }, args.durationSec * 1000)
  })

  stopped = true
  clearInterval(statsTimer)
  pmWsRef.current?.close()
  kWsRef.current?.close()
  record({ kind: 'stop', updates, tickets, previews, bestEdgeSeen, liveState })
  console.log(
    args.live
      ? `\nDone: ${updates} dual-WS updates, ${tickets} signals, ${liveState?.attemptsUsed ?? 0} live attempts, ` +
          `session P&L $${(liveState?.realizedPnlUsd ?? 0).toFixed(4)}${liveState?.halted ? ` (halted: ${liveState.haltReason})` : ''}.`
      : `\nDone: ${updates} dual-WS updates, ${tickets} shadow tickets, ${previews} PM US previews, 0 live orders.`,
  )
}

main().catch((error) => {
  console.error('micro-arb runner failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
