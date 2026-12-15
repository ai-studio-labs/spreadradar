import { access, appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { partitionFor } from './partition.js'
import type { TickStore } from './tick-store.js'
import type { AnyTickRecord, Dissemination, StoredSignal } from './types.js'

/**
 * Local filesystem data lake. Directory layout deliberately mirrors the
 * future S3 bucket so deploying to AWS is a sync, not a migration:
 *
 *   <root>/ticks/date=YYYY-MM-DD/hour=HH/part.jsonl   (immutable history)
 *   <root>/signals/<signalId>.json                    (write-once receipts)
 */
export class LocalJsonlTickStore implements TickStore {
  constructor(private readonly rootDir: string) {}

  async appendTicks(records: AnyTickRecord[]): Promise<void> {
    if (records.length === 0) return

    const byPartition = new Map<string, AnyTickRecord[]>()
    for (const record of records) {
      const key = partitionFor(record.ts)
      const batch = byPartition.get(key) ?? []
      batch.push(record)
      byPartition.set(key, batch)
    }

    for (const [key, batch] of byPartition) {
      const dir = path.join(this.rootDir, 'ticks', key)
      await mkdir(dir, { recursive: true })
      const lines = batch.map((record) => JSON.stringify(record)).join('\n') + '\n'
      await appendFile(path.join(dir, 'part.jsonl'), lines, 'utf8')
    }
  }

  async writeSignal(signal: StoredSignal): Promise<boolean> {
    const dir = path.join(this.rootDir, 'signals')
    await mkdir(dir, { recursive: true })
    try {
      // 'wx' = write-once: fails if the file exists, which IS the dedup.
      await writeFile(this.signalPath(signal.signalId), JSON.stringify(signal, null, 2), {
        encoding: 'utf8',
        flag: 'wx',
      })
      return true
    } catch (error) {
      if (isAlreadyExists(error)) return false
      throw error
    }
  }

  async hasSignal(signalId: string): Promise<boolean> {
    try {
      await access(this.signalPath(signalId))
      return true
    } catch {
      return false
    }
  }

  async listSignals(): Promise<StoredSignal[]> {
    const dir = path.join(this.rootDir, 'signals')
    let files: string[]
    try {
      files = await readdir(dir)
    } catch {
      return []
    }
    const signals: StoredSignal[] = []
    for (const file of files.filter((name) => name.endsWith('.json')).sort()) {
      const raw = await readFile(path.join(dir, file), 'utf8')
      signals.push(JSON.parse(raw) as StoredSignal)
    }
    return signals
  }

  async updateDissemination(signalId: string, update: Partial<Dissemination>): Promise<void> {
    const filePath = this.signalPath(signalId)
    const stored = JSON.parse(await readFile(filePath, 'utf8')) as StoredSignal
    stored.dissemination = { ...stored.dissemination, ...update }
    await writeFile(filePath, JSON.stringify(stored, null, 2), 'utf8')
  }

  private signalPath(signalId: string): string {
    return path.join(this.rootDir, 'signals', `${signalId}.json`)
  }
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'EEXIST'
  )
}
