import { describe, expect, it, vi } from 'vitest'
import type { S3Client } from '@aws-sdk/client-s3'
import { parseScheduleWhen, runScheduledPosts, SCHEDULED_PREFIX, type ScheduledPost } from '../src/scheduled.js'

const T0 = Date.parse('2026-12-12T20:00:00.000Z')

function mockS3(posts: ScheduledPost[]) {
  const objects = new Map<string, ScheduledPost>()
  for (const p of posts) objects.set(`${SCHEDULED_PREFIX}${p.postId}.json`, structuredClone(p))
  const s3 = {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (cmd.constructor.name === 'ListObjectsV2Command') {
        return { Contents: [...objects.keys()].map((Key) => ({ Key })) }
      }
      if (cmd.constructor.name === 'GetObjectCommand') {
        const post = objects.get(cmd.input.Key as string)
        return { Body: { transformToString: async () => JSON.stringify(post) } }
      }
      if (cmd.constructor.name === 'PutObjectCommand') {
        objects.set(cmd.input.Key as string, JSON.parse(cmd.input.Body as string) as ScheduledPost)
        return {}
      }
      throw new Error(`unexpected command ${cmd.constructor.name}`)
    }),
  } as unknown as S3Client
  return { s3, objects }
}

function post(id: string, overrides: Partial<ScheduledPost> = {}): ScheduledPost {
  return {
    postId: id,
    postAt: new Date(T0 - 60_000).toISOString(),
    scheduledAt: new Date(T0 - 3_600_000).toISOString(),
    tweets: ['hello', 'world'],
    status: 'pending',
    ...overrides,
  }
}

describe('runScheduledPosts', () => {
  it('posts due pending threads in a reply chain and records tweet ids', async () => {
    const { s3, objects } = mockS3([post('p1')])
    const calls: Array<[string, string | undefined]> = []
    const x = {
      postTweet: async (text: string, replyToId?: string) => {
        calls.push([text, replyToId])
        return `tw_${calls.length}`
      },
    }

    const result = await runScheduledPosts(s3, 'bucket', x, T0)
    expect(result).toEqual({ posted: 1, expired: 0, failed: 0 })
    expect(calls).toEqual([['hello', undefined], ['world', 'tw_1']])
    const saved = objects.get(`${SCHEDULED_PREFIX}p1.json`)!
    expect(saved.status).toBe('posted')
    expect(saved.tweetIds).toEqual(['tw_1', 'tw_2'])

    // Second cycle is a no-op (idempotent).
    const again = await runScheduledPosts(s3, 'bucket', x, T0 + 60_000)
    expect(again.posted).toBe(0)
    expect(calls).toHaveLength(2)
  })

  it('leaves future posts pending and expires posts >24h overdue without tweeting', async () => {
    const { s3, objects } = mockS3([
      post('future', { postAt: new Date(T0 + 60_000).toISOString() }),
      post('stale', { postAt: new Date(T0 - 25 * 3_600_000).toISOString() }),
    ])
    const x = { postTweet: vi.fn(async () => 'tw') }

    const result = await runScheduledPosts(s3, 'bucket', x, T0)
    expect(result).toEqual({ posted: 0, expired: 1, failed: 0 })
    expect(x.postTweet).not.toHaveBeenCalled()
    expect(objects.get(`${SCHEDULED_PREFIX}future.json`)?.status).toBe('pending')
    expect(objects.get(`${SCHEDULED_PREFIX}stale.json`)?.status).toBe('expired')
  })

  it('marks partial failures as failed (never auto-retried) and rejects over-length tweets', async () => {
    const { s3, objects } = mockS3([
      post('partial'),
      post('toolong', { tweets: ['x'.repeat(281)] }),
    ])
    const x = {
      postTweet: vi.fn(async (_text: string, replyToId?: string) => {
        if (replyToId) throw new Error('x api down')
        return 'tw_1'
      }),
    }

    const result = await runScheduledPosts(s3, 'bucket', x, T0)
    expect(result).toEqual({ posted: 0, expired: 0, failed: 2 })
    expect(objects.get(`${SCHEDULED_PREFIX}partial.json`)).toMatchObject({ status: 'failed', tweetIds: ['tw_1'] })
    expect(objects.get(`${SCHEDULED_PREFIX}toolong.json`)?.status).toBe('invalid')

    await runScheduledPosts(s3, 'bucket', x, T0 + 60_000)
    expect(x.postTweet).toHaveBeenCalledTimes(2)
  })
})

describe('parseScheduleWhen', () => {
  it('parses +Nm / +Nh offsets and ISO timestamps', () => {
    expect(parseScheduleWhen('+30m', T0)).toBe(T0 + 30 * 60_000)
    expect(parseScheduleWhen('+2h', T0)).toBe(T0 + 2 * 3_600_000)
    expect(parseScheduleWhen('2026-12-13T08:35:00-08:00', T0)).toBe(Date.parse('2026-12-13T16:35:00Z'))
    expect(() => parseScheduleWhen('tomorrow morning', T0)).toThrow()
  })
})
