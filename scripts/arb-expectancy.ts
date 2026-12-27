#!/usr/bin/env tsx
/**
 * v0.93D — expectancy analytics (READ-ONLY).
 *
 * Reads a calendar day's session ledgers from the TraderRuns bucket and emits per-ladder and
 * per-hour expectancy tables: attempts, hedged rate, hedge/unwind P&L, net. The decision-support
 * layer for future threshold/hour tuning — the data that turns "which windows pay?" from
 * guesswork into arithmetic. Writes nothing; safe any time.
 *
 *   AWS_PROFILE=personal npx tsx scripts/arb-expectancy.ts [--date 2026-12-26] [--bucket <name>] [--json]
 */
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3'

const DEFAULT_BUCKET = 'traderstack-traderruns7ed4cac6-umgzrqmizxme'

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const date = arg('date') ?? new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
const bucket = arg('bucket') ?? DEFAULT_BUCKET
const asJson = process.argv.includes('--json')

const s3 = new S3Client({})

interface AttemptRow {
  ladderKey: string
  hourEt: string
  outcome: string
  pnl: number
  gross: number | undefined
  ts: string
}

function ladderKeyOf(eventKey: string): string {
  const m = /-T\d+(?:\.\d+)?$/.exec(eventKey)
  return m ? eventKey.slice(0, m.index) : eventKey
}

async function ledgersForDay(day: string): Promise<Array<{ session: string; body: string }>> {
  const keys: string[] = []
  let token: string | undefined
  do {
    const res = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: `runs/${day}/`, ContinuationToken: token }),
    )
    for (const obj of res.Contents ?? []) {
      if (obj.Key?.endsWith('micro-arb-live-ledger.jsonl')) keys.push(obj.Key)
    }
    token = res.NextContinuationToken
  } while (token)
  const out: Array<{ session: string; body: string }> = []
  for (const key of keys) {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
    const body = await res.Body?.transformToString()
    if (body) out.push({ session: key.split('/')[2]!, body })
  }
  return out
}

const rows: AttemptRow[] = []
const sessions: Array<{ session: string; attempts: number; netPnl: number }> = []
for (const { session, body } of await ledgersForDay(date)) {
  let attempts = 0
  let netPnl = 0
  const starts = new Map<string, { gross: number | undefined }>()
  for (const line of body.split('\n')) {
    if (!line.trim()) continue
    let rec: Record<string, unknown>
    try {
      rec = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (rec.kind === 'arb_attempt_start') {
      const plan = rec.plan as { detectionGrossEdgePct?: number } | undefined
      starts.set(String(rec.attemptId), {
        gross: plan?.detectionGrossEdgePct,
        eventKey: String(rec.eventKey ?? ''),
      })
    } else if (rec.kind === 'arb_attempt_end') {
      attempts += 1
      const pnl = Number(rec.attemptPnlUsd ?? 0)
      netPnl += pnl
      const ts = String(rec.ts ?? '')
      const hourEt = new Date(ts).toLocaleString('en-US', { timeZone: 'America/New_York', hour: '2-digit', hour12: false })
      const key = String(rec.attemptId)
      const start = starts.get(key)
      rows.push({
        ladderKey: key === 'rejected' ? '(rejected)' : ladderKeyOf(start?.eventKey ?? key),
        hourEt: `${hourEt} ET`,
        outcome: String(rec.outcome),
        pnl,
        gross: start?.gross,
        ts,
      })
    }
  }
  sessions.push({ session, attempts, netPnl })
}

interface Bucket {
  attempts: number
  hedged: number
  noFill: number
  unwound: number
  hedgePnl: number
  unwindPnl: number
  netPnl: number
}

function bucketize(keyFn: (r: AttemptRow) => string): Map<string, Bucket> {
  const map = new Map<string, Bucket>()
  for (const r of rows) {
    const k = keyFn(r)
    const b = map.get(k) ?? { attempts: 0, hedged: 0, noFill: 0, unwound: 0, hedgePnl: 0, unwindPnl: 0, netPnl: 0 }
    b.attempts += 1
    b.netPnl += r.pnl
    if (r.outcome === 'hedged') {
      b.hedged += 1
      b.hedgePnl += r.pnl
    } else if (r.outcome === 'unwound') {
      b.unwound += 1
      b.unwindPnl += r.pnl
    } else if (r.outcome === 'no_fill') {
      b.noFill += 1
    }
    map.set(k, b)
  }
  return map
}

function table(map: Map<string, Bucket>): Array<Record<string, unknown>> {
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, b]) => ({
      key,
      attempts: b.attempts,
      hedged: b.hedged,
      hedgedRate: b.attempts ? +(b.hedged / b.attempts).toFixed(2) : 0,
      noFill: b.noFill,
      unwound: b.unwound,
      hedgePnl: +b.hedgePnl.toFixed(4),
      unwindPnl: +b.unwindPnl.toFixed(4),
      netPnl: +b.netPnl.toFixed(4),
    }))
}

const byLadder = table(bucketize((r) => r.ladderKey))
const byHour = table(bucketize((r) => r.hourEt))
const dayRow = table(bucketize(() => 'DAY'))[0]

if (asJson) {
  console.log(JSON.stringify({ date, bucket, sessions, day: dayRow, byLadder, byHour }, null, 2))
} else {
  const f = (n: number): string => (n >= 0 ? `+$${n.toFixed(4)}` : `-$${Math.abs(n).toFixed(4)}`)
  console.log(`\n=== arb expectancy — ${date} (bucket ${bucket}) ===`)
  console.log(`day: ${dayRow?.attempts ?? 0} attempts | hedged ${dayRow?.hedged ?? 0} | unwound ${dayRow?.unwound ?? 0} | no_fill ${dayRow?.noFill ?? 0} | net ${f(dayRow?.netPnl ?? 0)}`)
  console.log(`    hedgePnl ${f(dayRow?.hedgePnl ?? 0)} · unwindPnl ${f(dayRow?.unwindPnl ?? 0)}`)
  console.log('\nper ladder:')
  for (const r of byLadder) {
    console.log(
      `  ${String(r.key).padEnd(28)} att ${String(r.attempts).padStart(2)} hedged ${String(r.hedged).padStart(2)} ` +
        `(${String(Math.round(Number(r.hedgedRate) * 100)).padStart(3)}%) unw ${String(r.unwound).padStart(2)} ` +
        `hedge ${f(Number(r.hedgePnl)).padStart(9)} unwind ${f(Number(r.unwindPnl)).padStart(9)} net ${f(Number(r.netPnl)).padStart(9)}`,
    )
  }
  console.log('\nper hour (ET):')
  for (const r of byHour) {
    console.log(
      `  ${String(r.key).padEnd(10)} att ${String(r.attempts).padStart(2)} hedged ${String(r.hedged).padStart(2)} ` +
        `unw ${String(r.unwound).padStart(2)} net ${f(Number(r.netPnl)).padStart(9)}`,
    )
  }
  console.log('')
}
