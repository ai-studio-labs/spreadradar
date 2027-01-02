import { appendFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import type { CuratedUsPairEntry, PolymarketUsFeeProfile } from '@spreadradar/domain'
import {
  connectKalshiOrderbookSocket,
  KalshiClient,
  KALSHI_PROD_BASE_URL,
} from '@spreadradar/kalshi-client'
import { connectPmUsMarketSocket, pmUsCredentialsFromEnv, PolymarketUsClient } from '@spreadradar/polymarket-us-client'
import { MICRO_ARB_DEFAULT_CLIP_USD } from './plan.js'
import {
  executeMicroArbAttempt,
  LocalMicroArbLiveLedger,
  MAKER_COMPLETION_DEFAULTS,
  MICRO_ARB_MAX_DAILY_LOSS_USD,
  MICRO_ARB_PREFLIGHT_MAX_AGE_MS,
  pmUsBuyingPowerUsd,
  type MakerCompletionConfig,
  type MicroArbPreflight,
  type MicroArbSessionState,
} from './live.js'
import { createFeedSupervisor, type FeedSupervisor } from './feed-supervisor.js'
import { createTraderNotifier } from './notify.js'
import { withTransientRetry } from './retry.js'
import {
  createMicroArbSession,
  handsOffLivePhrase,
  isHandsOffLiveConfirmation,
  MICRO_ARB_PM_FEE_PROFILES,
  selectSessionPairs,
  type MicroArbSession,
  type MicroArbSessionStats,
} from './session.js'
import { loadAutoLadderFile } from './ladder-build.js'

/**
 * Dual-WebSocket micro-arb runner (Kalshi × Polymarket US), one process for one or many pairs.
 *
 * Default is SHADOW mode: prints the exact IOC limit orders `planMicroArb` would
 * send when a net-of-fee gap opens. With `--preview`, validates both legs against
 * Polymarket US's NON-EXECUTING `/v1/order/preview`.
 *
 * Pick pairs with `--event <eventKey>` (repeatable, or comma-separated) and/or
 * `--ladder <YYYY-MM-DD>` (every active strike of that day's BTC ladder; add
 * `--underlying ETH` for ETH). One process, two sockets, one shared set of limits —
 * see `session.ts` for the rules.
 *
 * Both price feeds are kept up by `feed-supervisor.ts`: after a drop, and after a connection
 * attempt that fails outright (it used to give up for good after one). While either feed is down
 * nothing is evaluated, and a venue's prices are forgotten the moment its feed comes back, so a
 * fresh tick is never checked against a stale book.
 *
 * `--live` submits real bounded IOC orders ONLY when ALL of these hold:
 *   1. `ARB_LIVE_ENABLED=true` in the environment.
 *   2. The operator's confirmation for this amount, in one of three forms:
 *      - an interactive terminal, with `LIVE $<clip>` typed; or
 *      - no terminal attached (an unattended start), with `ARB_LIVE_CONFIRM='LIVE $<clip> <YYYY-MM-DD>'`
 *        at start — hands-off arming, operator decision 2026-12-21. The date makes it good for that
 *        amount on that local date only: it is given per start and never lives in a shell profile; or
 *      - `ARB_CLOUD_SCHEDULED=true` at start (cloud-entry.ts) — the standing daily-BTC-window approval
 *        (operator decision 2026-12-21 #4). The schedule itself is the go; the day's phrase of record
 *        is logged, and every other lock below still applies.
 *   3. Sufficient cash on BOTH venues (read at startup, re-read in the background every few
 *      seconds and after every attempt; an order still waits for a fresh reading if the latest
 *      one is older than ten seconds).
 *   4. `--max-attempts` in 1..3 in total (default 1), $15 daily loss cap, kill switch clear.
 *
 * Usage (prefix `caffeinate -i` so the machine cannot doze off mid-session):
 *   caffeinate -i npx tsx apps/executor/src/micro-arb/runner.ts --ladder 2026-12-21 --duration 3900 --preview
 *   npx tsx apps/executor/src/micro-arb/runner.ts --event CRYPTO-BTC-ABOVE-46000-12-21-K-US --event CRYPTO-BTC-RANGE-46000-12-21-K-US --duration 300
 *
 * Kill switch: `touch KILL` in the repo root (or `ARB_KILL=1`) stops immediately.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../../../..')

interface RunnerArgs {
  eventKeys: string[]
  ladderDate?: string
  underlying?: 'BTC' | 'ETH'
  durationSec: number
  clipUsd: number
  priceProtectionCents: number
  cooldownMs: number
  preview: boolean
  live: boolean
  maxAttempts: number
  /** v0.91: per-ladder attempt budget (default min(3, maxAttempts); 0/undefined = default). */
  maxAttemptsPerLadder?: number
  pmFeeProfile: PolymarketUsFeeProfile
  /** PM US depth gate multiple (change 2): displayed depth at the quote must cover this × the clip. */
  pmDepthFactor: number
}

function parseArgs(argv: string[]): RunnerArgs {
  const args: RunnerArgs = {
    eventKeys: [],
    durationSec: 300,
    clipUsd: MICRO_ARB_DEFAULT_CLIP_USD,
    priceProtectionCents: 1,
    cooldownMs: 15_000,
    preview: false,
    live: false,
    maxAttempts: 1,
    maxAttemptsPerLadder: Number(process.env.TRADER_MAX_ATTEMPTS_PER_LADDER ?? 0) || undefined,
    pmFeeProfile: 'api_standard',
    pmDepthFactor: Number(process.env.TRADER_PM_DEPTH_FACTOR ?? 1.5),
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const val = argv[i + 1]
    if (flag === '--event' && val) {
      args.eventKeys.push(val)
      i++
    } else if (flag === '--ladder' && val) {
      args.ladderDate = val
      i++
    } else if (flag === '--underlying' && (val === 'BTC' || val === 'ETH')) {
      args.underlying = val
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
    } else if (flag === '--pm-fee-profile' && val) {
      args.pmFeeProfile = val as PolymarketUsFeeProfile
      i++
    } else if (flag === '--pm-depth-factor' && val) {
      args.pmDepthFactor = Number(val)
      i++
    } else if (flag === '--preview') {
      args.preview = true
    } else if (flag === '--live') {
      args.live = true
    } else {
      throw new Error(`Unknown or incomplete argument: ${flag}`)
    }
  }
  if (!(args.durationSec > 0) || !(args.cooldownMs >= 1000)) {
    throw new Error('--duration must be > 0 and --cooldown-ms must be >= 1000')
  }
  if (!Number.isInteger(args.maxAttempts) || args.maxAttempts < 1) {
    throw new Error('--max-attempts must be an integer in 1..3')
  }
  if (!MICRO_ARB_PM_FEE_PROFILES.includes(args.pmFeeProfile)) {
    throw new Error(`--pm-fee-profile must be one of ${MICRO_ARB_PM_FEE_PROFILES.join(', ')}`)
  }
  if (!(args.pmDepthFactor >= 0)) {
    throw new Error('--pm-depth-factor must be >= 0 (0 disables the gate)')
  }
  return args
}

function killed(): boolean {
  return process.env.ARB_KILL === '1' || existsSync(path.join(REPO_ROOT, 'KILL'))
}

/** `CRYPTO-BTC-ABOVE-46000-12-21-K-US` → `ABOVE-46000`; anything else is left as is. */
function shortKey(eventKey: string): string {
  return eventKey.replace(/^CRYPTO-BTC-/, '').replace(/-\d{2}-\d{2}-K-US$/, '')
}

/** Every strike by name for a handful of pairs; first few, last one and the count for a whole ladder. */
function describePairs(entries: CuratedUsPairEntry[]): string {
  const names = entries.map((e) => shortKey(e.eventKey))
  return names.length <= 6 ? names.join(', ') : `${names.slice(0, 3).join(', ')} … ${names.at(-1)} (${names.length} strikes)`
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

  // Change 3 (maker-completion / the shout trade): env-gated, OFF by default until a full
  // shadow window proves it (rollout step 2 of the profit-completion spec). When on, plans whose
  // detection gross edge AND worst-case net edge clear the thresholds take the Kalshi-first
  // resting-PM path instead of fragile-first IOCs.
  const makerCompletion: MakerCompletionConfig | undefined =
    process.env.TRADER_MAKER_COMPLETION === '1'
      ? (() => {
          const fallbackVel = process.env.TRADER_TAKER_FALLBACK_MAX_VEL_C10
          const cfg: MakerCompletionConfig = {
            minGrossEdgePct: Number(process.env.TRADER_MAKER_MIN_GROSS ?? MAKER_COMPLETION_DEFAULTS.minGrossEdgePct),
            minWorstCaseNetEdgePct: Number(
              process.env.TRADER_MAKER_MIN_WORST ?? MAKER_COMPLETION_DEFAULTS.minWorstCaseNetEdgePct,
            ),
            ttlMs: Math.round(Number(process.env.TRADER_MAKER_TTL_SEC ?? MAKER_COMPLETION_DEFAULTS.ttlMs / 1000)) * 1000,
            minMarginPct: Number(process.env.TRADER_MAKER_MIN_MARGIN ?? MAKER_COMPLETION_DEFAULTS.minMarginPct),
            maxRestRetries: Math.max(0, Math.round(Number(process.env.TRADER_MAKER_RETRY ?? 1))),
            // v0.98 taker-fallback: absent = off (v0.93 unwind behavior). When set, the final
            // rest expiry gets one fee-aware taker completion attempt inside this velocity.
            takerFallback: fallbackVel !== undefined ? { maxVelocityCentsPer10s: Number(fallbackVel) } : undefined,
          }
          for (const [key, value] of Object.entries(cfg)) {
            if (key === 'takerFallback') continue
            if (!Number.isFinite(value)) throw new Error(`TRADER_MAKER_* env for ${key} is not a number`)
          }
          if (cfg.takerFallback && !Number.isFinite(cfg.takerFallback.maxVelocityCentsPer10s)) {
            throw new Error('TRADER_TAKER_FALLBACK_MAX_VEL_C10 is not a number')
          }
          if (cfg.ttlMs < 5_000 || cfg.ttlMs > 120_000) throw new Error('TRADER_MAKER_TTL_SEC must be in 5..120')
          if (cfg.minMarginPct <= 0 || cfg.minMarginPct > 0.05) throw new Error('TRADER_MAKER_MIN_MARGIN must be in (0, 0.05]')
          return cfg
        })()
      : undefined

  // Pair source (v0.88): when the cloud entrypoint armed an auto-ladder (the static tripwire
  // failed, or it topped up lazily-listed hourlies), that fresh, pre-validated file wins. Every
  // entry re-passes the full live gating (non-sports, not-closed, YES-side Kalshi) inside
  // loadAutoLadderFile; a stale/broken file falls back to the curated selection below.
  let entries: CuratedUsPairEntry[] | undefined
  let autoLadderNote: string | undefined
  const autoFile = process.env.ARB_AUTO_LADDER_FILE
  if (autoFile) {
    try {
      const loaded = await loadAutoLadderFile(autoFile, { live: args.live })
      entries = loaded.entries
      autoLadderNote = `${loaded.entries.length} pair(s), ${loaded.tripwire}, built ${loaded.builtAt}`
    } catch (err) {
      console.error(
        `AUTO-LADDER: ${autoFile} unusable (${err instanceof Error ? err.message : String(err)}) — ` +
          'falling back to curated ladder selection.',
      )
    }
  }
  entries ??= selectSessionPairs(
    { eventKeys: args.eventKeys, ladderDate: args.ladderDate, underlying: args.underlying },
    { live: args.live, now: new Date() },
  )

  const pmCreds = pmUsCredentialsFromEnv()
  if (!pmCreds) throw new Error('Set POLYMARKET_US_KEY_ID and POLYMARKET_US_SECRET_KEY')
  const kalshiKeyId = process.env.KALSHI_KEY_ID
  // Tolerate a quoted value: dotenv-style files (and `docker --env-file`) may carry the PEM
  // wrapped in quotes with literal `\n` escapes; Secrets Manager injection arrives bare.
  const kalshiPrivateKeyPem = process.env.KALSHI_PRIVATE_KEY_PEM?.replace(/^(["'])([\s\S]*)\1$/, '$2').replace(
    /\\n/g,
    '\n',
  )
  if (!kalshiKeyId || !kalshiPrivateKeyPem) throw new Error('Set KALSHI_KEY_ID and KALSHI_PRIVATE_KEY_PEM')

  const pmUs = new PolymarketUsClient({ credentials: pmCreds })
  const kalshi = new KalshiClient({
    baseUrl: KALSHI_PROD_BASE_URL,
    keyId: kalshiKeyId,
    privateKeyPem: kalshiPrivateKeyPem,
  })
  const logDir = path.join(HERE, '../../logs')
  await mkdir(logDir, { recursive: true })
  const logFile = path.join(
    logDir,
    `micro-arb-${args.live ? 'live' : 'shadow'}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
  )

  let liveState: MicroArbSessionState | undefined
  let liveLedger: LocalMicroArbLiveLedger | undefined
  let armedHow: 'typed' | 'hands-off' | 'cloud-scheduled' | undefined
  /** Kalshi ticker → exchange index ("shard"), resolved once at startup for live runs. */
  const kalshiShardIndex = new Map<string, number>()

  if (args.live) {
    if (process.env.ARB_LIVE_ENABLED !== 'true') {
      console.error('REFUSED: --live requires ARB_LIVE_ENABLED=true in the environment.')
      process.exit(1)
    }
    const phrase = `LIVE $${args.clipUsd}`
    const armScope =
      `Arm ${args.maxAttempts} live attempt(s) IN TOTAL across ${entries.length} pair(s) [${describePairs(entries)}] — ` +
      `$${args.clipUsd}/leg, $${MICRO_ARB_MAX_DAILY_LOSS_USD} daily loss cap.`
    const handsOff = !input.isTTY || !output.isTTY
    const cloudScheduled = process.env.ARB_CLOUD_SCHEDULED === 'true'
    // Read once and removed at once, so nothing started later inherits the operator's go.
    const supplied = process.env.ARB_LIVE_CONFIRM
    delete process.env.ARB_LIVE_CONFIRM
    if (handsOff && !cloudScheduled && !isHandsOffLiveConfirmation(supplied, args.clipUsd)) {
      console.error(
        "REFUSED: --live without an interactive terminal needs the operator's go at start: " +
          `ARB_LIVE_CONFIRM must read exactly "${handsOffLivePhrase(args.clipUsd)}". ZERO live orders enabled.`,
      )
      process.exit(1)
    }
    // v1.03: the startup balance read must survive transient 429s/network blips — a whole
    // hourly window died 2026-12-31 12:12 PM PT when Kalshi rate-limited this very first call
    // (four overlapping tasks poll the same endpoint). Retry backoff; a persistent failure
    // still aborts, as before.
    const [kBal, pBal] = await withTransientRetry(
      () => Promise.all([kalshi.getBalance(), pmUs.getBalances()]),
      { label: 'startup balance pre-flight', log: (line) => console.log(line) },
    )
    const shardNote = kBal.balanceBreakdown?.length
      ? ` [shards: ${kBal.balanceBreakdown.map((s) => `${s.exchangeIndex}:$${s.balanceDollars.toFixed(2)}`).join(' · ')}]`
      : ''
    console.log(
      `LIVE pre-flight balances: Kalshi $${kBal.balanceDollars.toFixed(2)}${shardNote} · ` +
        `PM US buying power $${pmUsBuyingPowerUsd(pBal).toFixed(2)}`,
    )
    // Kalshi shards: an order draws on the market's exchange index, not the account total
    // (insufficient_shard_balance, live 2026-12-23). Resolve each ticker's index once so the
    // per-attempt gate can check the right shard; unknowns fall back to the total.
    for (const entry of entries) {
      const ticker = entry.kalshiTicker
      if (!ticker) continue
      try {
        const m = (await kalshi.getMarket(ticker)) as { exchange_index?: number }
        if (typeof m.exchange_index === 'number') kalshiShardIndex.set(ticker, m.exchange_index)
      } catch {
        // Unknown shard for this ticker — the gate falls back to the account total.
      }
    }
    if (kalshiShardIndex.size > 0) {
      const shards = [...new Set(kalshiShardIndex.values())].sort().join(', ')
      console.log(`Kalshi exchange indexes resolved: ${kalshiShardIndex.size} market(s) on shard(s) ${shards}`)
    }
    if (cloudScheduled) {
      // Standing approval (decision #4): the daily BTC-window schedule is the go. Log the phrase of
      // record so the session receipt names the exact human-language approval it ran under.
      console.log(
        `LIVE ARMED cloud-scheduled (standing approval: daily BTC window only) — ` +
          `phrase of record "${handsOffLivePhrase(args.clipUsd)}" — ${armScope}`,
      )
      armedHow = 'cloud-scheduled'
    } else if (handsOff) {
      console.log(`LIVE ARMED hands-off (confirmation carried at start) — ${armScope}`)
      armedHow = 'hands-off'
    } else {
      const rl = createInterface({ input, output })
      let answer: string | null
      try {
        answer = await rl.question(`${armScope} Type "${phrase}" to confirm: `)
      } catch {
        // Ctrl+D or a closed terminal is not a confirmation.
        answer = null
      } finally {
        rl.close()
      }
      if (answer === null || answer.trim() !== phrase) {
        console.log('Aborted — confirmation did not match. ZERO live orders enabled.')
        return
      }
      armedHow = 'typed'
    }
    liveState = {
      attemptsUsed: 0,
      // v0.90: cloud-entry seeds the day's realized P&L from prior tasks' receipts, so the $15
      // breaker covers the calendar day across the flagship + hourly sessions.
      realizedPnlUsd: Number(process.env.ARB_DAY_PNL_START ?? 0) || 0,
      halted: false,
    }
    liveLedger = new LocalMicroArbLiveLedger(logDir)
  }

  const record = (obj: Record<string, unknown>): void => {
    void appendFile(logFile, `${JSON.stringify({ ts: new Date().toISOString(), ...obj })}\n`, 'utf8').catch(
      (err) => console.error('[log] write failed:', err),
    )
  }

  // Gaps last as little as 0.1 s and the executor's own balance check costs ~145 ms, so both
  // accounts are read in the background every few seconds and handed over while fresh. The same
  // reading sizes PM US NO-buy legs: PM US books a NO buy (BUY_SHORT) as a short YES position with
  // $1/share of margin, so margin + premium must fit the buying power; 0 (unknown) plans none.
  let preflight: MicroArbPreflight | undefined
  let preflightInFlight = false
  const refreshPreflight = async (): Promise<void> => {
    if (preflightInFlight) return
    preflightInFlight = true
    try {
      const [kBal, pBal, pPositions] = await Promise.all([
        kalshi.getBalance(),
        pmUs.getBalances(),
        pmUs.getPortfolioPositions(),
      ])
      const buyingPower = pmUsBuyingPowerUsd(pBal)
      preflight = {
        kalshiBalanceDollars: kBal.balanceDollars,
        kalshiBalanceBreakdown: kBal.balanceBreakdown,
        pmUsBuyingPowerUsd: buyingPower,
        pmUsPositions: pPositions,
        readAtMs: Date.now(),
      }
      session.setPmShortCapacityUsd(buyingPower)
      session.setKalshiBalanceUsd(kBal.balanceDollars)
    } catch {
      // Unknown buying power plans no NO-buy leg; an older reading simply expires.
      session.setPmShortCapacityUsd(0)
    } finally {
      preflightInFlight = false
    }
  }

  let pmFeed: FeedSupervisor
  let kalshiFeed: FeedSupervisor
  const session: MicroArbSession = createMicroArbSession({
    pairs: entries,
    config: {
      clipUsd: args.clipUsd,
      priceProtectionCents: args.priceProtectionCents,
      pmFeeProfile: args.pmFeeProfile,
      cooldownMs: args.cooldownMs,
      live: args.live,
      maxAttempts: args.maxAttempts,
      maxAttemptsPerLadder: args.maxAttemptsPerLadder,
      pmDepthFactor: args.pmDepthFactor,
      // v0.93C: the session's maker-side liquidity gate needs the same thresholds the executor
      // uses, plus the gate factor (env-overridable, runner default 1.5; 0 disables).
      makerCompletion: makerCompletion
        ? {
            minGrossEdgePct: makerCompletion.minGrossEdgePct,
            minWorstCaseNetEdgePct: makerCompletion.minWorstCaseNetEdgePct,
          }
        : undefined,
      makerDepthFactor: Number(process.env.TRADER_MAKER_DEPTH_FACTOR ?? 1.5),
      // v1.00 size-to-depth (operator go 2026-12-30): convert depth-gate misses into smaller
      // tickets instead of walking away (overnight anatomy: 808 pm + 335 maker rejects vs 6
      // tickets). Default OFF until the shadow night receipts land; the dust floor (spend per
      // ticket) keeps out sub-$2 noise.
      sizeToDepth: process.env.TRADER_SIZE_TO_DEPTH === '1',
      minTicketNotionalUsd: Number(process.env.TRADER_MIN_TICKET_NOTIONAL_USD ?? 2),
      // v0.94 balance-aware planner tilt (spec 2026-12-27). SHIPS OFF (ratio 0): the Friday
      // judgment turns it on via the task env once the Dec 26–28 imbalance data is reviewed.
      tilt: {
        imbalanceRatio: Number(process.env.TRADER_TILT_IMBALANCE_RATIO ?? 0),
        reserveMult: Number(process.env.TRADER_TILT_RESERVE_MULT ?? 1),
      },
      // v0.96 fast-tape gate (operator-directed, 2026-12-28: analyze now, don't wait for Friday).
      // Default ON at 2¢/10s: both big Dec 28 unwind losers ran ≥2¢/10s sustained drift; quiet
      // tape sits far below. Every ticketed maker plan receipts its measured velocity so the
      // threshold gets tuned against realized outcomes. 0 disables.
      maxVelocityCentsPer10s: Number(process.env.TRADER_MAX_VELOCITY_CENTS_PER_10S ?? 2),
      // v0.97 minimum time-to-expiry gate (built from the 2026-12-28 8:57/9:57 PM PT near-expiry
      // losses). Default 15 min: a market closer to settlement than that gets phantom books and
      // no time to complete/unwind — the planner's edge model cannot price resolution risk. 0 disables.
      minMinutesToClose: Number(process.env.TRADER_MIN_MINUTES_TO_CLOSE ?? 15),
    },
    log: record,
    isKilled: killed,
    // Live-attempt Telegram pings (decision #4): undefined without TELEGRAM_BOT_TOKEN/TELEGRAM_CHAT_ID.
    notify: createTraderNotifier(process.env),
    // While a feed is down or reconnecting, the other venue's updates must not be traded against
    // its last book.
    feedsUp: () => pmFeed.connected && kalshiFeed.connected,
    liveState,
    execute:
      args.live && liveState && liveLedger
        ? (plan, _eventKey, ctx) =>
            executeMicroArbAttempt({ kalshi, polymarketUs: pmUs }, liveLedger, plan, liveState, {
              maxAttemptsPerSession: args.maxAttempts,
              maxDailyLossUsd: MICRO_ARB_MAX_DAILY_LOSS_USD,
              pmUsFeeProfile: args.pmFeeProfile,
              // Fragile leg first: PM US misses far more often than Kalshi (0/6 vs 4/4 on
              // 2026-12-24); a PM miss aborts before the Kalshi order exists — $0, no unwind.
              // Wide gaps (makerCompletion enabled) instead take Kalshi first and REST the PM
              // completing quote — the shout trade; see live.ts change 3.
              legOrder: 'fragile_first',
              makerCompletion,
              // v0.90 circuit breakers: unwind-loss chain + day drag cap (env-tunable).
              maxConsecutiveUnwindLosses: Number(process.env.TRADER_MAX_UNWIND_LOSSES ?? 3),
              maxUnwindDragUsd: Number(process.env.TRADER_MAX_UNWIND_DRAG_USD ?? 1),
              recentPreflight: () => preflight,
              preflightMaxAgeMs: MICRO_ARB_PREFLIGHT_MAX_AGE_MS,
              // v0.98: session ring-buffer velocity, sampled at fallback time (not decision time).
              velocityNow: ctx?.velocityNow,
              kalshiShardBalance: (ticker) => {
                const index = kalshiShardIndex.get(ticker)
                if (index === undefined) return undefined
                return preflight?.kalshiBalanceBreakdown?.find((b) => b.exchangeIndex === index)?.balanceDollars
              },
            })
        : undefined,
    // An attempt changes both balances; re-read before the next pair may act.
    afterAttempt: refreshPreflight,
    previewOrder: args.preview ? (order) => pmUs.previewOrder(order) : undefined,
  })

  const slugs = entries.map((e) => e.polymarketUsSlug)
  const tickers = entries.map((e) => e.kalshiTicker ?? '')
  kalshiFeed = createFeedSupervisor({
    name: 'kalshi ws',
    connect: (events) =>
      connectKalshiOrderbookSocket({
        credentials: { keyId: kalshiKeyId, privateKeyPem: kalshiPrivateKeyPem },
        tickers,
        url: process.env.KALSHI_WS_URL,
        onOpen: () => {
          session.clearKalshiBooks()
          events.onOpen()
        },
        onError: events.onError,
        onClose: events.onClose,
        onBook: (update) => session.onKalshiBook(update),
      }),
    log: (line) => console.log(`${line} → ${tickers.length} market(s)`),
  })
  pmFeed = createFeedSupervisor({
    name: 'pm-us ws',
    connect: (events) =>
      connectPmUsMarketSocket({
        credentials: pmCreds,
        slugs,
        subscriptionType: 1,
        onOpen: () => {
          session.clearPmUsQuotes()
          events.onOpen()
        },
        onError: events.onError,
        onClose: events.onClose,
        onMessage: (raw, recvTs) => session.onPmUsMessage(raw, recvTs),
      }),
    log: (line) => console.log(`${line} → ${slugs.length} market(s)`),
  })

  const scope = `${entries.length} pair(s): ${describePairs(entries)}`
  if (autoLadderNote) console.log(`AUTO-LADDER: running on ${autoLadderNote}`)
  console.log(
    args.live
      ? `Micro-arb LIVE mode (ARMED${armedHow ? ` ${armedHow}` : ''}: max ${args.maxAttempts} attempt(s) in total, $${MICRO_ARB_MAX_DAILY_LOSS_USD} daily loss cap) — ` +
          `${scope} · clip $${args.clipUsd}/leg · ${args.priceProtectionCents}¢ protection · PM US fee ${args.pmFeeProfile} · ` +
          `PM depth ≥ ${args.pmDepthFactor}× clip` +
          (makerCompletion
            ? ` · MAKER-COMPLETION on (gross ≥ ${(makerCompletion.minGrossEdgePct * 100).toFixed(1)}%, ` +
              `worst ≥ ${(makerCompletion.minWorstCaseNetEdgePct * 100).toFixed(1)}%, TTL ${makerCompletion.ttlMs / 1000}s)`
            : '') +
          ` · ${args.durationSec}s\n` +
          `Logging to ${logFile} + micro-arb-live-ledger.jsonl\n` +
          `Feeds reconnect on their own; while one is down nothing is traded.\n` +
          `Kill switch: touch KILL (or ARB_KILL=1).`
      : `Micro-arb SHADOW mode (${args.preview ? 'WITH non-executing PM US previews' : 'local math only'}) — ` +
          `${scope} · clip $${args.clipUsd}/leg · ${args.priceProtectionCents}¢ protection · PM US fee ${args.pmFeeProfile} · ` +
          `PM depth ≥ ${args.pmDepthFactor}× clip · ${args.durationSec}s\n` +
          `Logging to ${logFile}\n` +
          `Kill switch: touch KILL (or ARB_KILL=1). ZERO live orders can be placed by this runner.`,
  )
  record({ kind: 'start', eventKeys: entries.map((e) => e.eventKey), args, sessionId: randomUUID(), armed: armedHow, autoLadder: autoLadderNote })

  await refreshPreflight()
  kalshiFeed.start()
  pmFeed.start()
  // Buying power moves with every fill; keep the background reading young enough to be used.
  const preflightTimer = setInterval(() => {
    void refreshPreflight()
  }, 5_000)

  const statsLines = (s: MicroArbSessionStats): string[] => {
    const best = s.pairs.reduce((a, b) => (b.bestEdgeSeen > a.bestEdgeSeen ? b : a))
    const kalshiUp = kalshiFeed.connected
    const pmUp = pmFeed.connected
    const lines = [
      `[stats] updates=${s.updates} tickets=${s.tickets} previews=${s.previews} ` +
        `bestGrossSeen=${(s.bestEdgeSeen * 100).toFixed(2)}% (${shortKey(best.eventKey)}) ` +
        `depthRejects=${s.depthRejects} ` +
        `ladderBudgetRejects=${s.ladderBudgetRejects} ` +
        `makerDepthRejects=${s.makerDepthRejects} ` +
        `balanceTiltSkips=${s.balanceTiltSkips} ` +
        `velRejects=${s.velocityRejects} ` +
        `expiryRejects=${s.expiryRejects} ` +
        (s.velocity ? `vel=${s.velocity.c10.toFixed(2)}¢/10s` + (s.velocity.c30 !== undefined ? `/${s.velocity.c30.toFixed(2)}¢30s ` : ' ') : '') +
        `kBal=$${s.kalshiBalanceUsd.toFixed(2)} ` +
        `k_connected=${kalshiUp} pm_connected=${pmUp} pmShortCap=$${s.pmShortCapacityUsd.toFixed(2)}` +
        (s.liveState
          ? ` attempts=${s.liveState.attemptsUsed}/${args.maxAttempts} pnl=$${s.liveState.realizedPnlUsd.toFixed(4)}`
          : ''),
    ]
    const ticketed = s.pairs.filter((p) => p.tickets > 0)
    if (ticketed.length > 0) {
      lines.push(`[tickets] ${ticketed.map((p) => `${shortKey(p.eventKey)}×${p.tickets}`).join(' · ')}`)
    }
    if (!kalshiUp || !pmUp) {
      lines.push(
        `⚠️ PRICE FEED DOWN — kalshi=${kalshiUp} pm_us=${pmUp} — nothing is traded until both are back; ` +
          `retrying automatically.`,
      )
    }
    return lines
  }

  const statsTimer = setInterval(() => {
    for (const line of statsLines(session.stats())) console.log(line)
  }, 15_000)

  await new Promise<void>((resolve) => {
    const stop = (): void => resolve()
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    // Stop when every watched pair has closed — checked LIVE each tick via the session (a run
    // that picks up later-settling hourly ladders mid-session must not die at the earliest
    // close: the Dec 28 flagship exited at the 5pm ET daily close with 6/6 attempts unused
    // because this was computed once from the boot-time entries). Math.max at boot would still
    // end a run early the moment a later ladder arms after boot.
    const hadPairs = entries.length > 0
    const timer = setInterval(() => {
      if (killed()) {
        console.log('\nKill switch tripped — stopping.')
        clearInterval(timer)
        resolve()
      } else if (hadPairs && session.lastOpenPairClosesAtMs() === 0) {
        console.log('\nEvery watched pair has closed — stopping.')
        clearInterval(timer)
        resolve()
      } else if (session.isStopRequested() && !session.isLiveInFlight()) {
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

  session.stop()
  clearInterval(statsTimer)
  clearInterval(preflightTimer)
  kalshiFeed.stop()
  pmFeed.stop()
  // v0.87: hard-exit fallback. Graceful ws close() waits for the peer's close frame, and quiet
  // post-settlement venues can leave sockets open ~20 min (seen 2026-12-22 and 2026-12-24),
  // which held cloud containers alive past session end and delayed the S3 receipt upload until
  // venue delisting. If the event loop hasn't drained within 2s of the stops, exit with the
  // recorded code. Unref'd: a clean drain still exits naturally, earlier.
  const forceExit = setTimeout(() => process.exit(process.exitCode ?? 0), 2_000)
  forceExit.unref()
  const final = session.stats()
  record({ kind: 'stop', stats: final, feedReconnects: { kalshi: kalshiFeed.reconnects, pmUs: pmFeed.reconnects } })
  console.log(`\n${'Pair'.padEnd(24)}${'updates'.padStart(10)}${'tickets'.padStart(9)}${'previews'.padStart(10)}${'best gross'.padStart(12)}`)
  for (const p of final.pairs) {
    console.log(
      `${shortKey(p.eventKey).padEnd(24)}${String(p.updates).padStart(10)}${String(p.tickets).padStart(9)}` +
        `${String(p.previews).padStart(10)}${`${(p.bestEdgeSeen * 100).toFixed(2)}%`.padStart(12)}`,
    )
  }
  console.log(
    args.live
      ? `\nDone: ${final.updates} dual-WS updates, ${final.tickets} signals, ${liveState?.attemptsUsed ?? 0} live attempts, ` +
          `session P&L $${(liveState?.realizedPnlUsd ?? 0).toFixed(4)}${liveState?.halted ? ` (halted: ${liveState.haltReason})` : ''}.`
      : `\nDone: ${final.updates} dual-WS updates, ${final.tickets} shadow tickets, ${final.previews} PM US previews, 0 live orders.`,
  )
}

main().catch((error) => {
  console.error('micro-arb runner failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
