/**
 * v0.91.3 — single-writer ladder claims (SINGLE-WRITER COORDINATION, shadow-first rollout).
 *
 * Problem: overlapping cloud tasks (the 12:44 PM PT flagship × hourly fires) can arm the SAME
 * hourly ladder and trade it concurrently — 2× clip exposure, competing maker rests, risk
 * accounting that sees two half-sessions instead of one doubled session. Dec 26/27 receipts
 * show no collision yet, but the v0.91 overnight extension widens the overlap surface.
 *
 * Design (spec: docs/handoffs/2026-12-26-v091-package.md change 3): each live task claims the
 * ladders it will trade by a conditional S3 put (`If-None-Match: *`) under `runs/claims/`.
 * First writer leads. A claim blocks only while its writer could still be alive: expiresAt is
 * the ladder's settlement and a held claim from a run older than `maxWriterAgeMs` is treated
 * as dead (the writer crashed without cleanup) and reclaimed. SHADOW mode (the default for
 * this rollout) writes claims and logs `held-by-other` loudly while still trading everything —
 * one full day of shadow receipts verifies claim accuracy before enforcement flips.
 */
import { randomUUID } from 'node:crypto'
import { GetObjectCommand, PutObjectCommand, DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { CuratedUsPairEntry } from '@spreadradar/domain'
import { ladderKeyOf } from './session.js'

export interface ClaimRecord {
  /** Unique id of the claiming run (container start). */
  runId: string
  startedAt: string
  /** Claim dies at the ladder's settlement — afterwards any task may take the ladder. */
  expiresAt: string
}

export type ClaimPut = 'put' | 'exists'

/** Minimal store surface so tests can swap in memory while production uses S3. */
export interface ClaimStore {
  putIfAbsent(key: string, body: string): Promise<ClaimPut>
  get(key: string): Promise<string | undefined>
  remove(key: string): Promise<void>
}

export interface LadderClaimOutcome {
  ladderKey: string
  status: 'claimed' | 'held-by-other' | 'reclaimed-expired' | 'claim-error'
  holder?: ClaimRecord
  error?: string
  /** Pairs of this ladder in the local armed set (receipt context). */
  pairCount: number
}

export interface ClaimOptions {
  entries: CuratedUsPairEntry[]
  runId: string
  nowMs: number
  store: ClaimStore
  /** A held claim older than this (by start time) is presumed dead and reclaimed. */
  maxWriterAgeMs?: number
}

export function newRunId(): string {
  return randomUUID()
}

/** Group armed pairs into ladders (KXBTCD-26DEC2622-T49199.99 → KXBTCD-26DEC2622). */
export function groupEntriesByLadder(entries: CuratedUsPairEntry[]): Map<string, CuratedUsPairEntry[]> {
  const byLadder = new Map<string, CuratedUsPairEntry[]>()
  for (const e of entries) {
    const key = ladderKeyOf(e.eventKey)
    const list = byLadder.get(key)
    if (list) list.push(e)
    else byLadder.set(key, [e])
  }
  return byLadder
}

function parseClaim(body: string | undefined): ClaimRecord | undefined {
  if (!body) return undefined
  try {
    const parsed = JSON.parse(body) as ClaimRecord
    if (typeof parsed.runId === 'string' && typeof parsed.expiresAt === 'string') return parsed
  } catch {
    // unreadable claim body — treat as absent rather than blocking arming on bookkeeping
  }
  return undefined
}

/**
 * Claim every ladder in the armed set. Never throws: a broken claims store must not stop a
 * scheduled window (same doctrine as the day-PNL seed).
 */
export async function claimLadders(opts: ClaimOptions): Promise<LadderClaimOutcome[]> {
  const maxWriterAgeMs = opts.maxWriterAgeMs ?? 6 * 3_600_000
  const byLadder = groupEntriesByLadder(opts.entries)
  const outcomes: LadderClaimOutcome[] = []
  for (const [ladderKey, pairs] of byLadder) {
    const closesMs = Math.max(...pairs.map((p) => Date.parse(p.closeTime)))
    if (!Number.isFinite(closesMs)) continue
    const mine: ClaimRecord = {
      runId: opts.runId,
      startedAt: new Date(opts.nowMs).toISOString(),
      expiresAt: new Date(closesMs).toISOString(),
    }
    const key = `runs/claims/${ladderKey}.json`
    try {
      const put = await opts.store.putIfAbsent(key, JSON.stringify(mine))
      if (put === 'put') {
        outcomes.push({ ladderKey, status: 'claimed', pairCount: pairs.length })
        continue
      }
      const holder = parseClaim(await opts.store.get(key))
      const alive =
        holder !== undefined &&
        holder.runId !== opts.runId &&
        Date.parse(holder.expiresAt) > opts.nowMs &&
        opts.nowMs - Date.parse(holder.startedAt) < maxWriterAgeMs
      if (!alive) {
        // Dead writer (expired or crashed): take the ladder. Best-effort delete first so a
        // racing third writer still sees a clean race on the conditional put.
        await opts.store.remove(key).catch(() => undefined)
        const again = await opts.store.putIfAbsent(key, JSON.stringify(mine))
        outcomes.push({
          ladderKey,
          status: again === 'put' ? 'reclaimed-expired' : 'held-by-other',
          holder: parseClaim(await opts.store.get(key)) ?? holder,
          pairCount: pairs.length,
        })
      } else {
        outcomes.push({ ladderKey, status: 'held-by-other', holder, pairCount: pairs.length })
      }
    } catch (err) {
      // Claims are coordination, not a gate (shadow phase): receipt the failure and keep going —
      // a broken claims store must never stop a scheduled window.
      outcomes.push({
        ladderKey,
        status: 'claim-error',
        pairCount: pairs.length,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return outcomes
}

/** Ladders another live run holds — the pairs a future ENFORCE phase would drop. */
export function heldLadderKeys(outcomes: LadderClaimOutcome[]): string[] {
  return outcomes.filter((o) => o.status === 'held-by-other').map((o) => o.ladderKey)
}

/** S3-backed claim store (production). */
export function s3ClaimStore(bucket: string, s3: S3Client): ClaimStore {
  return {
    async putIfAbsent(key, body) {
      try {
        await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, IfNoneMatch: '*' }))
        return 'put'
      } catch (err) {
        if (typeof err === 'object' && err !== null && (err as { name?: string }).name === 'PreconditionFailed') {
          return 'exists'
        }
        throw err
      }
    },
    async get(key) {
      try {
        const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
        return await res.Body?.transformToString()
      } catch (err) {
        if (typeof err === 'object' && err !== null && (err as { name?: string }).name === 'NoSuchKey') return undefined
        throw err
      }
    },
    async remove(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    },
  }
}
