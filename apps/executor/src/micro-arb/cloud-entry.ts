import { spawn } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { CuratedUsPairEntry } from '@spreadradar/domain'
import { localDateIso, selectSessionPairs } from './session.js'

/**
 * Cloud entrypoint for the scheduled Fargate trader (TraderStack — infra/src/trader-stack.ts).
 *
 * EventBridge Scheduler starts this container daily at 12:44 PM America/Los_Angeles. This wrapper:
 *   1. Tripwire: today's BTC ladder must be loaded and active (`selectSessionPairs` live:true
 *      throws on missing/retired/sports) and clear a minimum-strike count — a day-ahead ladder that
 *      was never loaded retires the run instead of trading a stale or empty book set.
 *   2. Spawns the micro-arb runner. Live mode carries the standing-approval env
 *      (`ARB_CLOUD_SCHEDULED=true`, operator decision 2026-12-21 #4 — the schedule itself is the
 *      daily go for the BTC window only); shadow mode (`--shadow`) sends no live switches.
 *   3. Forwards SIGTERM (Fargate stop-task / kill switch) to the runner, which stops gracefully.
 *   4. On exit, mirrors the live ledger + session jsonl to the TRADER_RUNS_BUCKET so receipts
 *      survive the container: s3://<bucket>/runs/<ladderDate>/<startEpochMs>/.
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
  clipUsd: number
  durationSec: number
  maxAttempts: number
}

/** Exact runner argv for a cloud run — one place that knows the live flag set. */
export function buildRunnerArgv(cfg: CloudRunConfig): string[] {
  const argv = [
    '--ladder',
    cfg.ladderDate,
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
 * Tripwire: resolve today's ladder the same way the runner will (live rules — non-sports,
 * active only). Throws when the ladder is missing/retired/thinner than the floor.
 */
export function assertLadderLoaded(
  ladderDate: string,
  now: Date = new Date(),
  pairs?: CuratedUsPairEntry[],
): number {
  const entries = selectSessionPairs({ ladderDate }, { live: true, now, pairs })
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
        ? name === 'micro-arb-live-ledger.jsonl' || /^micro-arb-live-.*\.jsonl$/.test(name)
        : /^micro-arb-shadow-.*\.jsonl$/.test(name)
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
  const shadow = process.argv.slice(2).includes('--shadow')
  const mode: CloudRunConfig['mode'] = shadow ? 'shadow' : 'live'
  const cfg: CloudRunConfig = {
    mode,
    ladderDate: todayLadderDate(),
    clipUsd: Number(process.env.TRADER_CLIP_USD ?? 5),
    durationSec: Number(process.env.TRADER_DURATION_SEC ?? 4500),
    maxAttempts: Number(process.env.TRADER_MAX_ATTEMPTS ?? 1),
  }

  // Tripwire before any credential is touched: a ladder that isn't loaded means a same-day
  // ops miss (the audit ritual didn't run), and the correct outcome is no session at all.
  const strikes = assertLadderLoaded(cfg.ladderDate)
  console.log(`CLOUD ENTRY: ${mode} run, ladder ${cfg.ladderDate}, ${strikes} strike(s) tripwire-passed.`)

  const childEnv = { ...process.env }
  if (mode === 'live') {
    // Standing approval (operator decision 2026-12-21 #4): the schedule IS the go, daily BTC
    // window only, with every other lock still enforced by the runner itself (caps, non-sports,
    // loss breaker, unwind, kill switch).
    childEnv.ARB_LIVE_ENABLED = 'true'
    childEnv.ARB_CLOUD_SCHEDULED = 'true'
    delete childEnv.ARB_LIVE_CONFIRM
  }

  const startedMs = Date.now()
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

  const code = await new Promise<number>((resolve) => {
    child.on('close', (c) => resolve(c ?? 1))
    child.on('error', (err) => {
      console.error('CLOUD ENTRY: runner failed to start:', err.message)
      resolve(1)
    })
  })
  console.log(`CLOUD ENTRY: runner exited ${code}.`)

  // Receipts outlive the container. Upload failures never mask the runner's own exit code.
  const bucket = process.env.TRADER_RUNS_BUCKET
  if (bucket) {
    const keyPrefix = `runs/${cfg.ladderDate}/${startedMs}/`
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
