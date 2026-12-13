import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3'
import { weightedTweetLength, type XClient } from './x.js'

/**
 * Cloud-scheduled X threads, checked by the existing 1-minute alerter Lambda.
 * Dropping a JSON file at scheduled-posts/<postId>.json in the data lake lets
 * posts fire on time even when the operator's laptop is asleep — $0 extra infra.
 *
 * Safety rules:
 * - Only `status: "pending"` posts are picked up.
 * - Tweets are validated (1..10 tweets, each <= 280 X-weighted chars).
 * - Posts > 24h overdue are marked `expired`, never blasted late.
 * - Status moves to `posting` BEFORE calling X, and partial progress is saved
 *   on failure as `failed` (never blindly retried, so a half-posted thread
 *   never double-posts its opening tweets).
 */

export const SCHEDULED_PREFIX = 'scheduled-posts/'
export const MAX_SCHEDULED_AGE_MS = 24 * 60 * 60 * 1000

/** Accepts an ISO-8601 timestamp with timezone, or a relative +30m / +2h offset. */
export function parseScheduleWhen(raw: string, nowMs: number = Date.now()): number {
  const rel = /^\+(\d+)(m|h)$/.exec(raw.trim())
  if (rel) {
    const amount = Number(rel[1])
    const unitMs = rel[2] === 'h' ? 3_600_000 : 60_000
    return nowMs + amount * unitMs
  }
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) {
    throw new Error(`unrecognized --schedule "${raw}" (use ISO-8601 with timezone, or +30m / +2h)`)
  }
  return parsed
}

export interface ScheduledPost {
  postId: string
  postAt: string
  scheduledAt: string
  tweets: string[]
  status: 'pending' | 'posting' | 'posted' | 'failed' | 'expired' | 'invalid'
  postedAt?: string
  tweetIds?: string[]
  error?: string
}

export function validateScheduledPost(post: ScheduledPost): string | null {
  if (!post.postId || !Number.isFinite(Date.parse(post.postAt))) return 'invalid postId or postAt'
  if (!Array.isArray(post.tweets) || post.tweets.length < 1 || post.tweets.length > 10) {
    return 'tweets must contain 1..10 items'
  }
  for (const [i, text] of post.tweets.entries()) {
    if (typeof text !== 'string' || text.trim().length === 0) return `tweet ${i + 1} is empty`
    if (weightedTweetLength(text) > 280) return `tweet ${i + 1} exceeds 280 weighted chars`
  }
  return null
}

async function putPost(s3: S3Client, bucket: string, post: ScheduledPost): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: `${SCHEDULED_PREFIX}${post.postId}.json`,
      Body: JSON.stringify(post, null, 2),
      ContentType: 'application/json',
      CacheControl: 'no-cache',
    }),
  )
}

export async function runScheduledPosts(
  s3: S3Client,
  bucket: string,
  xClient: Pick<XClient, 'postTweet'>,
  nowMs: number = Date.now(),
): Promise<{ posted: number; expired: number; failed: number }> {
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: SCHEDULED_PREFIX }))
  let posted = 0
  let expired = 0
  let failed = 0

  for (const item of listed.Contents ?? []) {
    if (!item.Key?.endsWith('.json')) continue
    const raw = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: item.Key }))
    const post = JSON.parse((await raw.Body?.transformToString()) ?? '{}') as ScheduledPost
    if (post.status !== 'pending') continue

    const invalid = validateScheduledPost(post)
    if (invalid) {
      await putPost(s3, bucket, { ...post, status: 'invalid', error: invalid })
      console.error(`Scheduled post ${post.postId} invalid: ${invalid}`)
      failed += 1
      continue
    }

    const dueMs = Date.parse(post.postAt)
    if (nowMs < dueMs) continue
    if (nowMs - dueMs > MAX_SCHEDULED_AGE_MS) {
      await putPost(s3, bucket, { ...post, status: 'expired' })
      console.log(`Scheduled post ${post.postId} expired (>24h overdue)`)
      expired += 1
      continue
    }

    await putPost(s3, bucket, { ...post, status: 'posting' })
    const tweetIds: string[] = []
    try {
      for (const text of post.tweets) {
        const id = await xClient.postTweet(text, tweetIds[tweetIds.length - 1])
        tweetIds.push(id)
      }
      await putPost(s3, bucket, {
        ...post,
        status: 'posted',
        postedAt: new Date(nowMs).toISOString(),
        tweetIds,
      })
      posted += 1
      console.log(`Scheduled thread posted: ${post.postId} (${tweetIds.length} tweets, head ${tweetIds[0]})`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await putPost(s3, bucket, { ...post, status: 'failed', tweetIds, error: message })
      console.error(`Scheduled thread ${post.postId} failed after ${tweetIds.length} tweets: ${message}`)
      failed += 1
    }
  }

  return { posted, expired, failed }
}
