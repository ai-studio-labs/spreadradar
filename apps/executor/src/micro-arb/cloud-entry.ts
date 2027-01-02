import { spawn } from 'node:child_process'
import { createTraderNotifier } from './notify.js'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { CuratedUsPairEntry } from '@spreadradar/domain'
import { localDateIso, ladderKeyOf, selectSessionPairs } from './session.js'
import { autoBuildWindowLadder, fetchDayRealizedPnl, mergeAutoLadderEntries, type LadderUnderlying } from './ladder-build.js'
import { claimLadders, heldLadderKeys, newRunId, s3ClaimStore } from './claims.js'

/**
 * Cloud entrypoint for the scheduled Fargate trader (TraderStack — infra/src/trader-stack.ts).
 *
 * EventBridge Scheduler starts this container daily at 12:44 PM America/Los_Angeles. This wrapper:
 *   1. Tripwire: today's BTC ladder must be loaded and active (`selectSessionPairs` live:true
 *      throws on missing/retired/sports) and clear a minimum-strike count — a day-ahead ladder that
 *      was never loaded retires the run instead of trading a stale or empty book set. Since v0.88
 *      a failed (or hourlies-only) tripwire falls forward to the auto-ladder builder
 *      (ladder-build.ts): the same verbatim audit templates as the manual morning ritual, run
 *      against both venues minutes before trading. The run still retires when NEITHER the curated
 *      ladder nor a fresh auto-audit can arm it — and the refusal receipt (the failed audit,
 *      round by round) uploads to S3 exactly like a traded session's ledger.
 *   2. Spawns the micro-arb runner. Live mode carries the standing-approval env
 *      (`ARB_CLOUD_SCHEDULED=true`, operator decision 2026-12-21 #4 — the schedule itself is the
 *      daily go for the BTC window only); shadow mode (`--shadow`) sends no live switches. When an
 *      auto-ladder file was written, its path goes to the runner in `ARB_AUTO_LADDER_FILE`.
 *   3. Forwards SIGTERM (Fargate stop-task / kill switch) to the runner, which stops gracefully.
 *   4. On exit, mirrors the live ledger + session jsonl + auto-ladder receipt to the
 *      TRADER_RUNS_BUCKET so receipts survive the container:
 *      s3://<bucket>/runs/<ladderDate>/<startEpochMs>/.
 *
 * The container sets TZ=America/Los_Angeles, so "today" here is always PT like the local launcher.
 *
 * Usage:
 *   npx tsx apps/executor/src/micro-arb/cloud-entry.ts            # live, today's ladder
 *   npx tsx apps/executor/src/micro-arb/cloud-entry.ts --shadow   # no live orders
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../../../..')
const RUNNER_REL = 'apps/executor/src/micro-arb/runner.ts'
const LOG_DIR = path.resolve(HERE, '../../logs')

/** Ladders run ~39 strikes; anything far below that means the ladder is only half-loaded. */
const DEFAULT_MIN_LADDER_PAIRS = 25

export interface CloudRunConfig {
  mode: 'live' | 'shadow'
  ladderDate: string
  underlying?: LadderUnderlying
  clipUsd: number
  durationSec: number
  maxAttempts: number
  /**
   * v1.00b: explicit curated-pair selection (--event <eventKey>, repeatable) — sports/one-off
   * shadows. When set, the BTC ladder tripwire, auto-ladder builder, and ladder claims are all
   * skipped; the runner watches exactly these pairs.
   */
  events?: string[]
}

/** Exact runner argv for a cloud run — one place that knows the live flag set. */
export function buildRunnerArgv(cfg: CloudRunConfig): string[] {
  const selection =
    cfg.events !== undefined && cfg.events.length > 0
      ? cfg.events.flatMap((eventKey) => ['--event', eventKey])
      : ['--ladder', cfg.ladderDate]
  const argv = [
    ...selection,
    ...(cfg.underlying ? ['--underlying', cfg.underlying] : []),
    '--duration',
    String(cfg.durationSec),
    '--clip',
    String(cfg.clipUsd),
    '--max-attempts',
    String(cfg.maxAttempts),
    '--pm-fee-profile',
    'api_standard',
  ]
  return cfg.mode === 'live' ? ['--live', ...argv] : argv
}

/** Today's ladder date. The container pins TZ=America/Los_Angeles, so local IS PT. */
export function todayLadderDate(now: Date = new Date()): string {
  return localDateIso(now)
}

/**
 * Tripwire: resolve today's ladder the same way the runner will (live rules — active,
 * not-closed). Throws when the ladder is missing/retired/thinner than the floor. (The sports
 * gate is a no-op here: the ladder filter only ever selects CRYPTO-BTC- pairs.)
 */
export function assertLadderLoaded(
  ladderDate: string,
  now: Date = new Date(),
  pairs?: CuratedUsPairEntry[],
  underlying: LadderUnderlying = 'BTC',
): number {
  const entries = selectSessionPairs({ ladderDate, underlying }, { live: true, now, pairs })
  const min = Number(process.env.TRADER_MIN_LADDER_PAIRS ?? DEFAULT_MIN_LADDER_PAIRS)
  if (entries.length < min) {
    throw new Error(
      `TRIPWIRE: ${entries.length} active ladder pair(s) for ${ladderDate} — below the ${min}-strike ` +
        'floor. The day-ahead ladder was probably never loaded; refusing to run.',
    )
  }
  return entries.length
}

export interface PlannedUpload {
  absPath: string
  key: string
}

/** Session logs written since `sinceMs`: this run's jsonl, plus the live ledger in live mode only. */
export async function planUploads(
  logDir: string,
  sinceMs: number,
  keyPrefix: string,
  mode: 'live' | 'shadow',
  listDir: (dir: string) => Promise<string[]> = (dir) => readdir(dir),
  statFile: (p: string) => Promise<{ mtimeMs: number }> = (p) => stat(p),
): Promise<PlannedUpload[]> {
  let names: string[]
  try {
    names = await listDir(logDir)
  } catch {
    return []
  }
  const out: PlannedUpload[] = []
  for (const name of names) {
    const matches =
      mode === 'live'
        ? name === 'micro-arb-live-ledger.jsonl' ||
          /^micro-arb-live-.*\.jsonl$/.test(name) ||
          /^auto-ladder-.*\.json$/.test(name)
        : /^micro-arb-shadow-.*\.jsonl$/.test(name) || /^auto-ladder-.*\.json$/.test(name)
    if (!matches) continue
    const { mtimeMs } = await statFile(path.join(logDir, name))
    if (mtimeMs < sinceMs) continue
    out.push({ absPath: path.join(logDir, name), key: `${keyPrefix}${name}` })
  }
  return out
}

async function uploadAll(bucket: string, files: PlannedUpload[], s3: S3Client): Promise<string[]> {
  const uploaded: string[] = []
  for (const f of files) {
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: f.key, Body: await readFile(f.absPath) }))
    uploaded.push(`s3://${bucket}/${f.key}`)
  }
  return uploaded
}

async function main(): Promise<void> {
  const rest = process.argv.slice(2)
  const shadow = rest.includes('--shadow')
  const mode: CloudRunConfig['mode'] = shadow ? 'shadow' : 'live'
  const events: string[] = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--event' && rest[i + 1]) {
      events.push(rest[i + 1])
      i++
    }
  }
  const underlyingFlag = rest.indexOf('--underlying')
  const underlyingArg = underlyingFlag >= 0 ? rest[underlyingFlag + 1] : undefined
  if (underlyingFlag >= 0 && underlyingArg !== 'BTC' && underlyingArg !== 'ETH') {
    throw new Error(`--underlying expects BTC or ETH, got '${underlyingArg ?? ''}'`)
  }
  const underlying: LadderUnderlying = underlyingArg === 'ETH' ? 'ETH' : 'BTC'
  const explicitSelection = events.length > 0
  const cfg: CloudRunConfig = {
    mode,
    ladderDate: todayLadderDate(),
    underlying,
    clipUsd: Number(process.env.TRADER_CLIP_USD ?? 5),
    durationSec: Number(process.env.TRADER_DURATION_SEC ?? 4500),
    maxAttempts: Number(process.env.TRADER_MAX_ATTEMPTS ?? 1),
    events: explicitSelection ? events : undefined,
  }

  // Tripwire before any credential is touched. v0.88: a failed tripwire (or a passing daily with
  // hourlies still unlisted) falls forward to the auto-ladder builder — the manual ritual's audit
  // templates run against both venues right now. The curated list stays primary; auto only adds
  // what passes the same verbatim audit. The run still retires when neither can arm it.
  // v1.00b: an explicit --event selection (sports/one-off) skips the ladder machinery entirely.
  let staticStrikes = 0
  let tripwireErr: Error | undefined
  const autoLadderEnabled = !explicitSelection && (process.env.TRADER_AUTO_LADDER ?? '1') !== '0'
  if (!explicitSelection && underlying === 'BTC') {
    try {
      staticStrikes = assertLadderLoaded(cfg.ladderDate, new Date(), undefined, underlying)
    } catch (err) {
      tripwireErr = err instanceof Error ? err : new Error(String(err))
    }
  }
  let autoFile: string | undefined
  if (autoLadderEnabled) {
    try {
      const built = await autoBuildWindowLadder({
        underlying,
        // Continuous mode: an hourly task may anchor on ONE real hourly (its window is the ladder).
        allowSingleHourly: process.env.TRADER_ALLOW_SINGLE_HOURLY === '1',
        log: (line) => console.log(`CLOUD ENTRY: auto-ladder ${line}`),
      })
      if (built.ok) {
        const staticEntries =
          staticStrikes > 0
            ? selectSessionPairs({ ladderDate: cfg.ladderDate, underlying }, { live: mode === 'live', now: new Date() })
            : []
        const merged = mergeAutoLadderEntries(staticEntries, built.entries)
        await mkdir(LOG_DIR, { recursive: true })
        const file = path.join(LOG_DIR, `auto-ladder-${underlying.toLowerCase()}-${cfg.ladderDate}.json`)
        await writeFile(
          file,
          JSON.stringify(
            {
              builtAt: new Date().toISOString(),
              tripwire: staticStrikes > 0 ? 'static-pass-plus-auto' : 'auto-built',
              receipt: built.receipt,
              entries: merged,
            },
            null,
            2,
          ),
        )
        autoFile = file
        console.log(
          `CLOUD ENTRY: auto-ladder armed ${merged.length} pair(s) ` +
            `(${staticEntries.length} curated + ${merged.length - staticEntries.length} auto) → ${path.basename(file)}`,
        )
      } else {
        // A refusal is receipt-worthy: persist the failed audit (rounds, pass/fail per ladder) so
        // the runs bucket holds it even though no runner ever starts.
        await mkdir(LOG_DIR, { recursive: true })
        const file = path.join(LOG_DIR, `auto-ladder-${underlying.toLowerCase()}-${cfg.ladderDate}.json`)
        await writeFile(
          file,
          JSON.stringify(
            {
              builtAt: new Date().toISOString(),
              tripwire: 'refused',
              receipt: built.receipt,
              entries: [],
            },
            null,
            2,
          ),
        )
        console.log(`CLOUD ENTRY: auto-ladder build refused: ${built.reason ?? 'insufficient audited pairs'} (receipt → ${path.basename(file)})`)
      }
    } catch (err) {
      console.error(
        `CLOUD ENTRY: auto-ladder threw (${err instanceof Error ? err.message : String(err)}) — falling back to the static tripwire`,
      )
    }
  }
  const refused = explicitSelection ? (cfg.events ?? []).length === 0 : staticStrikes === 0 && !autoFile
  if (refused) {
    console.log(`CLOUD ENTRY: refusing run — ${tripwireErr?.message ?? 'no ladder, no auto-build'}`)
  } else if (explicitSelection) {
    console.log(`CLOUD ENTRY: ${mode} run, explicit selection — ${(cfg.events ?? []).join(', ')}`)
    // v1.04b heartbeat: an explicit-selection task is the macro Fed window (the only scheduled
    // --event run) — one startup ping so the operator gets a daily "fleet alive" signal without
    // asking. Fire-and-forget; failures log inside the notifier.
    createTraderNotifier(process.env)?.({
      kind: 'heartbeat',
      eventKey: `heartbeat · ${mode} · ${(cfg.events ?? []).join(' + ')}`,
      ticket: 0,
      reason: `day seed ${process.env.ARB_DAY_PNL_START ?? '0'} · clip $${cfg.clipUsd} · receipts → runs bucket`,
    })
  } else {
    console.log(
      `CLOUD ENTRY: ${mode} run, ladder ${cfg.ladderDate} — ` +
        (staticStrikes > 0
          ? `${staticStrikes} curated strike(s) tripwire-passed${autoFile ? ' + auto-ladder file (hourlies topped up)' : ''}`
          : underlying === 'ETH'
            ? 'ETH auto-ladder — running on the auto-ladder file'
            : `static tripwire FAILED (${tripwireErr?.message}) — running on the auto-ladder file`) +
        '.',
    )
  }

  const startedMs = Date.now()
  let code = 1
  let claimsRefused = false
  const bucket = process.env.TRADER_RUNS_BUCKET
  const keyPrefix = `runs/${cfg.ladderDate}/${startedMs}/`

  // v0.95b/v0.96b: incremental receipt sync — session ledgers used to reach S3 only when the
  // task exited, so an hourly task booting mid-day seeded the calendar-day breaker from
  // hours-old ledgers (Dec 28: a drag-halt evaded ~10 min after tripping). Mirror the session
  // logs to the runs bucket every N seconds (full-file overwrite of this run's own keys; two
  // tasks never share a keyPrefix). Started BEFORE the claims/runner phases so the auto-ladder
  // receipt (written ~2 min in) uploads while the task is still booting, not after it. Failures
  // log and retry next tick; the final upload still runs over everything at exit.
  const syncSec = Number(process.env.TRADER_RECEIPT_SYNC_SEC ?? 60)
  let lastSync: Promise<unknown> = Promise.resolve()
  const syncTimer =
    bucket && syncSec > 0
      ? setInterval(() => {
          lastSync = lastSync
            .catch(() => undefined)
            .then(async () => {
              const files = await planUploads(LOG_DIR, startedMs - 60_000, keyPrefix, mode)
              if (files.length > 0) await uploadAll(bucket, files, new S3Client({}))
            })
            .catch((err) =>
              console.error(`CLOUD ENTRY: receipt sync failed (${err instanceof Error ? err.message : err})`),
            )
        }, syncSec * 1000)
      : undefined
  syncTimer?.unref()


  // v0.91.3 — single-writer ladder claims (SHADOW phase: write + log, never drop). Coordinates
  // overlapping tasks (flagship × hourly) so two writers never trade the same ladder; enforcement
  // (dropping held ladders) comes after a full shadow day verifies claim accuracy.
  const claimsMode = process.env.TRADER_CLAIMS_MODE ?? 'shadow'
  const bucketForClaims = process.env.TRADER_RUNS_BUCKET
  if (!refused && mode === 'live' && bucketForClaims && claimsMode !== 'off') {
    try {
      const armedEntries: CuratedUsPairEntry[] = autoFile
        ? (JSON.parse(await readFile(autoFile, 'utf8')) as { entries: CuratedUsPairEntry[] }).entries
        : staticStrikes > 0
          ? selectSessionPairs({ ladderDate: cfg.ladderDate }, { live: true, now: new Date() })
          : []
      if (armedEntries.length > 0) {
        const runId = newRunId()
        const outcomes = await claimLadders({
          entries: armedEntries,
          runId,
          nowMs: startedMs,
          store: s3ClaimStore(bucketForClaims, new S3Client({})),
        })
        for (const o of outcomes) {
          const line =
            `CLAIMS: ${o.ladderKey} ${o.status}` +
            (o.holder ? ` (holder ${o.holder.runId.slice(0, 8)}, expires ${o.holder.expiresAt})` : '') +
            (o.error ? ` (${o.error})` : '') +
            ` — ${o.pairCount} pair(s)`
          console.log(claimsMode === 'shadow' && o.status === 'held-by-other' ? `${line} [shadow: still trading]` : line)
        }
        await mkdir(LOG_DIR, { recursive: true })
        await writeFile(
          path.join(LOG_DIR, `claims-${cfg.ladderDate}.json`),
          JSON.stringify({ runId, mode: claimsMode, startedAt: new Date(startedMs).toISOString(), outcomes }, null, 2),
        )
        if (claimsMode === 'enforce') {
          const held = new Set(heldLadderKeys(outcomes))
          if (held.size > 0) {
            const remaining = armedEntries.filter((e) => !held.has(ladderKeyOf(e.eventKey)))
            console.log(`CLAIMS: enforce dropped ${armedEntries.length - remaining.length} pair(s) on ${held.size} held ladder(s)`)
            if (autoFile) {
              const parsed = JSON.parse(await readFile(autoFile, 'utf8')) as { entries: unknown[] }
              parsed.entries = remaining
              await writeFile(autoFile, JSON.stringify(parsed, null, 2))
            }
            if (remaining.length === 0) {
              console.log('CLAIMS: every armed ladder is held by another live task — refusing run')
              claimsRefused = true
            }
          }
        }
      }
    } catch (err) {
      console.error(`CLOUD ENTRY: claims phase failed (${err instanceof Error ? err.message : String(err)}) — continuing uncoordinated`)
    }
  }

  if (!refused && !claimsRefused) {
    const childEnv = { ...process.env }
    if (autoFile) childEnv.ARB_AUTO_LADDER_FILE = autoFile
    if (mode === 'live') {
      // Standing approval (operator decision 2026-12-21 #4): the schedule IS the go, daily BTC
      // window only, with every other lock still enforced by the runner itself (caps, sports
      // gate unless TRADER_ALLOW_SPORTS_LIVE=1, loss breaker, unwind, kill switch).
      childEnv.ARB_LIVE_ENABLED = 'true'
      childEnv.ARB_CLOUD_SCHEDULED = 'true'
      delete childEnv.ARB_LIVE_CONFIRM
      // v0.90 persistent daily breaker: seed the session with the day's realized P&L summed from
      // every prior live ledger this calendar day (fresh within ~2× the v0.95b sync interval), so
      // the daily wall means the DAY across any number of tasks (flagship + hourly). Read failures
      // leave the seed unset — never block arming on bookkeeping.
      if (bucket) {
        try {
          const dayPnl = await fetchDayRealizedPnl(bucket, cfg.ladderDate, new S3Client({}))
          childEnv.ARB_DAY_PNL_START = String(dayPnl)
          console.log(`CLOUD ENTRY: day P&L seed $${dayPnl.toFixed(4)} — the $${process.env.TRADER_MAX_DAILY_LOSS_USD ?? 15} breaker covers the calendar day`)
        } catch (err) {
          console.error(`CLOUD ENTRY: day-PNL seed failed (${err instanceof Error ? err.message : String(err)}) — starting at $0`)
        }
      }
    }

    const child = spawn('npx', ['tsx', RUNNER_REL, ...buildRunnerArgv(cfg)], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: 'inherit',
    })
    const forward = (sig: 'SIGTERM' | 'SIGINT'): void => {
      if (child.exitCode === null && child.signalCode === null) child.kill(sig)
    }
    process.on('SIGTERM', () => forward('SIGTERM'))
    process.on('SIGINT', () => forward('SIGINT'))

    code = await new Promise<number>((resolve) => {
      child.on('close', (c) => resolve(c ?? 1))
      child.on('error', (err) => {
        console.error('CLOUD ENTRY: runner failed to start:', err.message)
        resolve(1)
      })
    })
    if (syncTimer) clearInterval(syncTimer)
    await lastSync.catch(() => undefined)
    console.log(`CLOUD ENTRY: runner exited ${code}.`)
  }

  // Receipts outlive the container — including a REFUSED run: the auto-ladder refusal receipt
  // (every probe round, every pass/fail) uploads just like a session ledger. Upload failures
  // never mask the runner's own exit code. (bucket/keyPrefix hoisted above; v0.95b periodic
  // sync used the same values.)
  if (bucket) {
    try {
      const files = await planUploads(LOG_DIR, startedMs - 60_000, keyPrefix, mode)
      const uploaded = await uploadAll(bucket, files, new S3Client({}))
      for (const uri of uploaded) console.log(`CLOUD ENTRY: receipt → ${uri}`)
      if (uploaded.length === 0) console.log('CLOUD ENTRY: no session logs to upload.')
    } catch (err) {
      console.error(`CLOUD ENTRY: receipt upload failed (${err instanceof Error ? err.message : err}) — logs remain in CloudWatch.`)
    }
  } else {
    console.log('CLOUD ENTRY: TRADER_RUNS_BUCKET not set — skipping receipt upload.')
  }
  process.exit(code)
}

// Run as a script (tsx/cloud-entry) but stay importable for tests.
const invokedAsScript =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedAsScript) {
  main().catch((err) => {
    console.error('CLOUD ENTRY: fatal:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
