import path from 'node:path'
import { CURATED_PAIRS, isPairPollable } from '@spreadradar/domain'
import { LocalJsonlTickStore } from '@spreadradar/storage'
import { formatTickLine, newTickDeps, runTickCycle } from './core.js'

/**
 * 24/7 polling loop (local). Every TICK_INTERVAL_MS: one tick cycle against
 * the local data lake. Resilient by design: per-pair errors become tick
 * notes, loop errors back off exponentially, SIGINT/SIGTERM finish the
 * in-flight tick and exit cleanly.
 *
 * Config (env): TICK_INTERVAL_MS (default 30000), DATA_DIR (default ./data).
 */

const INTERVAL_MS = Number(process.env.TICK_INTERVAL_MS ?? 30_000)
const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), 'data')
const JITTER_PCT = 0.1
const MAX_BACKOFF_MULTIPLIER = 10

let running = true

async function main(): Promise<void> {
  const store = new LocalJsonlTickStore(DATA_DIR)
  const deps = newTickDeps()
  const pairCount = CURATED_PAIRS.filter((entry) => isPairPollable(entry)).length

  console.log(
    `SpreadRadar poller — ${pairCount} pairs, every ~${INTERVAL_MS / 1000}s (±${JITTER_PCT * 100}%), data: ${DATA_DIR}`,
  )
  console.log('Ctrl-C to stop.\n')

  process.on('SIGINT', () => (running = false))
  process.on('SIGTERM', () => (running = false))

  let tickCount = 0
  let signalCount = 0
  let consecutiveErrors = 0

  while (running) {
    const startedAt = Date.now()
    try {
      const { records, newSignals } = await runTickCycle(deps, store)

      for (const signal of newSignals) {
        signalCount += 1
        console.log(`\n*** NEW SIGNAL ${signal.eventKey} net ${(signal.netEdgePct * 100).toFixed(2)}% (${signal.signalId})\n`)
      }

      tickCount += 1
      consecutiveErrors = 0
      const errors = records.filter((record) => record.note?.startsWith('error:')).length
      console.log(
        `[${new Date().toISOString()}] tick #${tickCount} ok (${records.length} pairs, ${errors} errors, ${signalCount} signals total)`,
      )
      for (const record of records) {
        if (record.signal) console.log(`  ${formatTickLine(record)}`)
      }
    } catch (error) {
      consecutiveErrors += 1
      console.error(
        `[${new Date().toISOString()}] tick failed (${consecutiveErrors} in a row):`,
        error instanceof Error ? error.message : error,
      )
    }

    const backoff = Math.min(2 ** consecutiveErrors, MAX_BACKOFF_MULTIPLIER)
    const jitter = 1 + (Math.random() * 2 - 1) * JITTER_PCT
    const elapsed = Date.now() - startedAt
    await interruptibleSleep(Math.max(0, INTERVAL_MS * backoff * jitter - elapsed))
  }

  console.log(`\nStopped after ${tickCount} ticks, ${signalCount} signals. Data: ${DATA_DIR}`)
}

async function interruptibleSleep(ms: number): Promise<void> {
  const step = 250
  let remaining = ms
  while (running && remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(step, remaining)))
    remaining -= step
  }
}

main().catch((error) => {
  console.error('poller crashed:', error)
  process.exitCode = 1
})
