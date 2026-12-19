import { appendFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { CURATED_US_PAIRS } from '@spreadradar/domain'
import {
  connectKalshiOrderbookSocket,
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
import { planMicroArb, MICRO_ARB_DEFAULT_CLIP_USD, type MicroArbPlan } from './plan.js'

/**
 * Dual-WebSocket micro-arb SHADOW / PREVIEW runner (Kalshi × Polymarket US).
 *
 * Streams both venues' order books in real time and prints the exact IOC limit
 * orders `planMicroArb` would send when a net-of-fee gap opens. With `--preview`,
 * validates both legs against Polymarket US's NON-EXECUTING `/v1/order/preview`.
 *
 * v0.74 intentionally has NO live order-submission path: `--live` refuses to run.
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
}

function parseArgs(argv: string[]): RunnerArgs {
  const args: RunnerArgs = {
    eventKey: '',
    durationSec: 300,
    clipUsd: MICRO_ARB_DEFAULT_CLIP_USD,
    priceProtectionCents: 1,
    cooldownMs: 15_000,
    preview: false,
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
    } else if (flag === '--preview') {
      args.preview = true
    } else if (flag === '--live') {
      console.error(
        'REFUSED: --live is not armed in v0.74. Run shadow/--preview during a live game first, ' +
          'fund both accounts, and review the shadow ledger with the operator before enabling live orders.',
      )
      process.exit(1)
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`)
    }
  }
  if (!args.eventKey) throw new Error('--event <eventKey> is required')
  if (!(args.durationSec > 0) || !(args.cooldownMs >= 1000)) {
    throw new Error('--duration must be > 0 and --cooldown-ms must be >= 1000')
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
  const kalshiTicker = entry.kalshiTicker
  const logDir = path.join(HERE, '../../logs')
  await mkdir(logDir, { recursive: true })
  const logFile = path.join(logDir, `micro-arb-shadow-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`)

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
    if (stopped || killed() || !kalshiTop || !pmQuote) return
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

    const rawCost = kalshiTop.yesAsk + pmQuote.askPrice
    const altCost = 1 - kalshiTop.yesBid + (1 - pmQuote.bidPrice)
    bestEdgeSeen = Math.max(bestEdgeSeen, 1 - rawCost, 1 - altCost)
    if (!plan) return

    const now = Date.now()
    if (now - lastTicketAt < args.cooldownMs || previewInFlight) return
    lastTicketAt = now
    tickets += 1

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
    `Micro-arb SHADOW mode (${args.preview ? 'WITH non-executing PM US previews' : 'local math only'}) — ` +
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
        `k_connected=${kWsRef.current?.connected ?? false} pm_connected=${pmWsRef.current?.connected ?? false}`,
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
  record({ kind: 'stop', updates, tickets, previews, bestEdgeSeen })
  console.log(`\nDone: ${updates} dual-WS updates, ${tickets} shadow tickets, ${previews} PM US previews, 0 live orders.`)
}

main().catch((error) => {
  console.error('micro-arb shadow runner failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
