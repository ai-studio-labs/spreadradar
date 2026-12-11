import path from 'node:path'
import { CURATED_PAIRS, isPairPollable } from '@spreadradar/domain'
import { LocalJsonlTickStore } from '@spreadradar/storage'
import { formatTickLine, newTickDeps, runTickCycle } from './core.js'

/** One-shot tick across all curated pairs. For the continuous loop see poller.ts. */

const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), 'data')

async function main(): Promise<void> {
  const store = new LocalJsonlTickStore(DATA_DIR)
  const deps = newTickDeps()

  const activePairs = CURATED_PAIRS.filter((entry) => isPairPollable(entry))
  console.log(`SpreadRadar tick — ${activePairs.length} active curated pairs\n`)

  const { records, newSignals } = await runTickCycle(deps, store)
  for (const record of records) {
    console.log(formatTickLine(record))
  }

  console.log(`\n${records.length} ticks logged, ${newSignals.length} new signal(s). Data: ${DATA_DIR}`)
}

main().catch((error) => {
  console.error('tick failed:', error)
  process.exitCode = 1
})
