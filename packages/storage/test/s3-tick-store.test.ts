import { beforeEach, describe, expect, it } from 'vitest'
import { GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'
import type { ArbSignal } from '@spreadradar/domain'
import { S3TickStore } from '../src/s3-tick-store.js'
import { newStoredSignal } from '../src/types.js'
import type { StoredSignal, TickRecord } from '../src/types.js'

const s3Mock = mockClient(S3Client)

beforeEach(() => {
  s3Mock.reset()
})

function tick(ts = '2026-11-29T15:30:00.000Z'): TickRecord {
  return {
    type: 'tick',
    ts,
    eventKey: 'NFL-KC-LAR-2026-12-03',
    kalshi: { marketId: 'K', bid: 0.53, ask: 0.54 },
    polymarket: { marketId: 'P', bid: 0.53, ask: 0.54 },
    signal: null,
  }
}

function storedSignal(signalId = 'sig_abc'): StoredSignal {
  return newStoredSignal({ signalId, eventKey: 'X' } as ArbSignal)
}

describe('S3TickStore.appendTicks', () => {
  it('writes one partitioned JSONL object per hour partition', async () => {
    s3Mock.on(PutObjectCommand).resolves({})
    const store = new S3TickStore({ bucket: 'lake', prefix: 'spreadradar' })

    await store.appendTicks([tick(), tick('2026-11-29T16:01:00.000Z'), tick()])

    const puts = s3Mock.commandCalls(PutObjectCommand)
    expect(puts).toHaveLength(2)
    const keys = puts.map((call) => call.args[0].input.Key as string).sort()
    expect(keys[0]).toMatch(/^spreadradar\/ticks\/date=2026-11-29\/hour=15\/part-\d+-[0-9a-f]{8}\.jsonl$/)
    expect(keys[1]).toMatch(/^spreadradar\/ticks\/date=2026-11-29\/hour=16\/part-\d+-[0-9a-f]{8}\.jsonl$/)
    const hour15Body = puts.find((c) => (c.args[0].input.Key as string).includes('hour=15'))?.args[0].input.Body as string
    expect(hour15Body.trim().split('\n')).toHaveLength(2)
  })

  it('is a no-op for an empty batch', async () => {
    const store = new S3TickStore({ bucket: 'lake' })
    await store.appendTicks([])
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0)
  })
})

describe('S3TickStore.writeSignal', () => {
  it('uses a conditional put and reports new vs duplicate', async () => {
    const store = new S3TickStore({ bucket: 'lake' })

    s3Mock.on(PutObjectCommand).resolves({})
    expect(await store.writeSignal(storedSignal())).toBe(true)
    const input = s3Mock.commandCalls(PutObjectCommand)[0].args[0].input
    expect(input.Key).toBe('signals/sig_abc.json')
    expect(input.IfNoneMatch).toBe('*')

    s3Mock.reset()
    s3Mock.on(PutObjectCommand).rejects({ name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } })
    expect(await store.writeSignal(storedSignal())).toBe(false)
  })
})

describe('S3TickStore.hasSignal / listSignals / updateDissemination', () => {
  it('hasSignal maps 404 to false', async () => {
    const store = new S3TickStore({ bucket: 'lake' })
    s3Mock.on(HeadObjectCommand).resolves({})
    expect(await store.hasSignal('sig_abc')).toBe(true)
    s3Mock.reset()
    s3Mock.on(HeadObjectCommand).rejects({ name: 'NotFound', $metadata: { httpStatusCode: 404 } })
    expect(await store.hasSignal('sig_abc')).toBe(false)
  })

  it('lists signals and merges dissemination updates', async () => {
    const store = new S3TickStore({ bucket: 'lake' })
    const stored = storedSignal()
    const json = JSON.stringify(stored)

    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'signals/sig_abc.json' }],
      IsTruncated: false,
    })
    s3Mock.on(GetObjectCommand).resolves({ Body: { transformToString: async () => json } as never })
    s3Mock.on(PutObjectCommand).resolves({})

    const listed = await store.listSignals()
    expect(listed.map((s) => s.signalId)).toEqual(['sig_abc'])

    await store.updateDissemination('sig_abc', { telegramPaidSentAt: '2026-11-29T16:00:00Z' })
    const put = s3Mock.commandCalls(PutObjectCommand)[0].args[0].input
    const written = JSON.parse(put.Body as string) as StoredSignal
    expect(written.dissemination.telegramPaidSentAt).toBe('2026-11-29T16:00:00Z')
    expect(written.dissemination.telegramFreeSentAt).toBeNull()
  })
})
