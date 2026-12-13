import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { parseScheduleWhen, SCHEDULED_PREFIX, validateScheduledPost, type ScheduledPost } from './scheduled.js'
import { weightedTweetLength, XClient, type XCredentials } from './x.js'

/**
 * Post (or cloud-schedule) a chained X thread from a JSON file of tweet strings.
 *   npm run post-thread --workspace @spreadradar/alerter -- threads/2026-12-11-fees.json --dry-run
 *   AWS_PROFILE=personal npm run post-thread --workspace @spreadradar/alerter -- threads/2026-12-11-fees.json
 *   AWS_PROFILE=personal npm run post-thread --workspace @spreadradar/alerter -- threads/2026-12-11-fees.json --schedule 2026-12-13T08:35:00-08:00
 *   AWS_PROFILE=personal npm run post-thread --workspace @spreadradar/alerter -- threads/2026-12-11-fees.json --schedule +2h
 *
 * --schedule uploads to S3; the 1-minute AWS alerter posts it on time even if this Mac sleeps.
 */

const DEFAULT_DATA_BUCKET = 'spreadradar-dev-datalakee54831b2-qf4849txn9sr'

async function main(): Promise<void> {
  const file = process.argv[2]
  const dryRun = process.argv.includes('--dry-run')
  if (!file) throw new Error('usage: post-thread <thread.json> [--dry-run]')

  const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((t) => typeof t === 'string')) {
    throw new Error('thread file must be a non-empty JSON array of strings')
  }
  const tweets = parsed as string[]
  for (const [i, text] of tweets.entries()) {
    const len = weightedTweetLength(text)
    if (len > 280) throw new Error(`tweet ${i + 1} is ${len} weighted chars (max 280)`)
  }

  const scheduleIdx = process.argv.indexOf('--schedule')
  const scheduleRaw = scheduleIdx >= 0 ? process.argv[scheduleIdx + 1] : undefined
  if (scheduleIdx >= 0 && !scheduleRaw) throw new Error('--schedule requires an ISO timestamp or +30m / +2h')

  if (dryRun) {
    console.log(`DRY RUN — ${tweets.length} tweets valid:`)
    for (const [i, text] of tweets.entries()) {
      console.log(`\n--- ${i + 1}/${tweets.length} (${weightedTweetLength(text)} chars) ---\n${text}`)
    }
    return
  }

  if (scheduleRaw) {
    const nowMs = Date.now()
    const postAtMs = parseScheduleWhen(scheduleRaw, nowMs)
    if (postAtMs <= nowMs) throw new Error('--schedule time must be in the future')
    const postId = `${new Date(postAtMs).toISOString().replace(/[:.]/g, '-')}-${path.basename(file, '.json')}`.slice(0, 120)
    const post: ScheduledPost = {
      postId,
      postAt: new Date(postAtMs).toISOString(),
      scheduledAt: new Date(nowMs).toISOString(),
      tweets,
      status: 'pending',
    }
    const invalid = validateScheduledPost(post)
    if (invalid) throw new Error(invalid)

    const bucket = process.env.DATA_BUCKET ?? DEFAULT_DATA_BUCKET
    const s3 = new S3Client({})
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: `${SCHEDULED_PREFIX}${postId}.json`,
        Body: JSON.stringify(post, null, 2),
        ContentType: 'application/json',
      }),
    )
    console.log(`Scheduled "${postId}" for ${post.postAt} (${new Date(postAtMs).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })} PT)`)
    console.log('AWS alerter will post it within 1 minute of that time — laptop can sleep.')
    return
  }

  const secretId = process.env.X_SECRET_ARN ?? 'spreadradar/x-api'
  const sm = new SecretsManagerClient({})
  const secret = await sm.send(new GetSecretValueCommand({ SecretId: secretId }))
  const creds = JSON.parse(secret.SecretString ?? '{}') as XCredentials
  const client = new XClient(creds)

  const ids = await client.postThread(tweets)
  const receipt = {
    postedAt: new Date().toISOString(),
    file,
    headId: ids[0],
    urls: ids.map((id) => `https://x.com/ailabsitx/status/${id}`),
  }
  const outDir = path.resolve(process.cwd(), 'data')
  await mkdir(outDir, { recursive: true })
  const outFile = path.join(outDir, `thread-${Date.now()}.json`)
  await writeFile(outFile, JSON.stringify(receipt, null, 2))
  console.log(`Thread posted (${ids.length} tweets). Head: ${receipt.urls[0]}`)
  console.log(`Receipt saved: ${outFile}`)
}

main().catch((error) => {
  console.error('post-thread failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
