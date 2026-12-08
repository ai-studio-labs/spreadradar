import { S3TickStore } from '@spreadradar/storage'
import { formatTickLine, newTickDeps, runTickCycle, type TickDeps } from './core.js'

/**
 * Lambda handler (M2b): one tick cycle per invocation, scheduled by
 * EventBridge at rate(1 minute). Deps and the store are cached across warm
 * invocations so the Polymarket metadata cache survives between runs.
 */

let deps: TickDeps | null = null
let store: S3TickStore | null = null

export async function handler(): Promise<{ ticks: number; newSignals: number; errors: number }> {
  const bucket = process.env.DATA_BUCKET
  if (!bucket) throw new Error('DATA_BUCKET env var is required')

  deps ??= newTickDeps()
  store ??= new S3TickStore({ bucket })

  const { records, newSignals } = await runTickCycle(deps, store)

  for (const record of records) console.log(formatTickLine(record))
  for (const signal of newSignals) {
    console.log(`NEW SIGNAL ${signal.eventKey} net ${(signal.netEdgePct * 100).toFixed(2)}% (${signal.signalId})`)
  }

  const errors = records.filter((record) => record.note?.startsWith('error:')).length
  return { ticks: records.length, newSignals: newSignals.length, errors }
}
