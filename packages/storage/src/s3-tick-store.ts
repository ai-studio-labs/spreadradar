import { randomUUID } from 'node:crypto'
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { partitionFor } from './partition.js'
import type { TickStore } from './tick-store.js'
import type { AnyTickRecord, Dissemination, StoredSignal } from './types.js'

export interface S3TickStoreOptions {
  bucket: string
  /** Optional key prefix, e.g. 'spreadradar' -> spreadradar/ticks/... */
  prefix?: string
  client?: S3Client
}

/**
 * S3-backed data lake (M2b). Same semantics as LocalJsonlTickStore:
 * ticks land as immutable partitioned JSONL objects; signals are write-once
 * via S3 conditional puts (If-None-Match: * -> 412 on duplicate), which is
 * the dedup mechanism. Layout matches the local lake exactly, so the local
 * history can be synced up with `aws s3 sync`.
 */
export class S3TickStore implements TickStore {
  private readonly client: S3Client
  private readonly bucket: string
  private readonly prefix: string

  constructor(options: S3TickStoreOptions) {
    this.bucket = options.bucket
    this.prefix = options.prefix ? `${options.prefix.replace(/\/+$/, '')}/` : ''
    this.client = options.client ?? new S3Client({})
  }

  async appendTicks(records: AnyTickRecord[]): Promise<void> {
    if (records.length === 0) return

    const byPartition = new Map<string, AnyTickRecord[]>()
    for (const record of records) {
      const key = partitionFor(record.ts)
      const batch = byPartition.get(key) ?? []
      batch.push(record)
      byPartition.set(key, batch)
    }

    await Promise.all(
      [...byPartition].map(([key, batch]) => {
        const body = batch.map((record) => JSON.stringify(record)).join('\n') + '\n'
        // S3 has no append: each flush is a new immutable part object.
        const objectKey = `${this.prefix}ticks/${key}/part-${Date.now()}-${randomUUID().slice(0, 8)}.jsonl`
        return this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: objectKey,
            Body: body,
            ContentType: 'application/x-ndjson',
          }),
        )
      }),
    )
  }

  async writeSignal(signal: StoredSignal): Promise<boolean> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: this.signalKey(signal.signalId),
          Body: JSON.stringify(signal, null, 2),
          ContentType: 'application/json',
          IfNoneMatch: '*',
        }),
      )
      return true
    } catch (error) {
      if (statusCodeOf(error) === 412) return false
      throw error
    }
  }

  async hasSignal(signalId: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: this.signalKey(signalId) }))
      return true
    } catch (error) {
      if (statusCodeOf(error) === 404 || nameOf(error) === 'NotFound') return false
      throw error
    }
  }

  async listSignals(): Promise<StoredSignal[]> {
    const keys: string[] = []
    let continuationToken: string | undefined
    do {
      const page = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: `${this.prefix}signals/`,
          ContinuationToken: continuationToken,
        }),
      )
      for (const object of page.Contents ?? []) {
        if (object.Key?.endsWith('.json')) keys.push(object.Key)
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (continuationToken)

    const signals: StoredSignal[] = []
    for (const key of keys.sort()) {
      signals.push(JSON.parse(await this.getString(key)) as StoredSignal)
    }
    return signals
  }

  async updateDissemination(signalId: string, update: Partial<Dissemination>): Promise<void> {
    const key = this.signalKey(signalId)
    const stored = JSON.parse(await this.getString(key)) as StoredSignal
    stored.dissemination = { ...stored.dissemination, ...update }
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: JSON.stringify(stored, null, 2),
        ContentType: 'application/json',
      }),
    )
  }

  /** Write a mutable JSON artifact (e.g. non-sports discovery report) under the store prefix. */
  async writeJson(relativeKey: string, value: unknown): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: `${this.prefix}${relativeKey.replace(/^\/+/, '')}`,
        Body: JSON.stringify(value, null, 2),
        ContentType: 'application/json',
        CacheControl: 'no-cache',
      }),
    )
  }

  private signalKey(signalId: string): string {
    return `${this.prefix}signals/${signalId}.json`
  }

  private async getString(key: string): Promise<string> {
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))
    if (!response.Body) throw new Error(`Empty body for s3://${this.bucket}/${key}`)
    return response.Body.transformToString()
  }
}

function statusCodeOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && '$metadata' in error) {
    return (error as { $metadata: { httpStatusCode?: number } }).$metadata.httpStatusCode
  }
  return undefined
}

function nameOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'name' in error
    ? (error as { name: string }).name
    : undefined
}
