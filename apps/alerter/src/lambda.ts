import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { S3TickStore } from '@spreadradar/storage'
import { runAlertCycle, type AlertCycleResult } from './cycle.js'
import type { PublicLog } from './public-log.js'
import { runScheduledPosts } from './scheduled.js'
import { TelegramClient } from './telegram.js'
import { XClient, type XCredentials } from './x.js'

/**
 * Lambda handler (M2b/M4): one dissemination cycle per invocation, scheduled
 * by EventBridge at rate(1 minute). The Telegram token is fetched from
 * Secrets Manager once per cold start — it never appears in the CDK template
 * or function environment. X credentials are optional: if the
 * spreadradar/x-api secret doesn't exist yet, X posting is silently disabled
 * and everything else still runs.
 */

let telegram: TelegramClient | null = null
let xClient: XClient | null | undefined // undefined = not attempted yet
let store: S3TickStore | null = null
let s3: S3Client | null = null

async function telegramClient(): Promise<TelegramClient> {
  if (telegram) return telegram
  const secretArn = process.env.TELEGRAM_SECRET_ARN
  if (!secretArn) throw new Error('TELEGRAM_SECRET_ARN env var is required')
  const client = new SecretsManagerClient({})
  const response = await client.send(new GetSecretValueCommand({ SecretId: secretArn }))
  const token = response.SecretString
  if (!token) throw new Error(`Secret ${secretArn} has no SecretString`)
  telegram = new TelegramClient(token)
  return telegram
}

/** Returns null when the X secret is absent — posting stays disabled, no error. */
async function maybeXClient(): Promise<XClient | null> {
  if (xClient !== undefined) return xClient
  const secretArn = process.env.X_SECRET_ARN
  if (!secretArn) {
    xClient = null
    return xClient
  }
  try {
    const client = new SecretsManagerClient({})
    const response = await client.send(new GetSecretValueCommand({ SecretId: secretArn }))
    const creds = JSON.parse(response.SecretString ?? '{}') as Partial<XCredentials>
    if (!creds.apiKey || !creds.apiSecret || !creds.accessToken || !creds.accessTokenSecret) {
      throw new Error('secret is missing one of apiKey/apiSecret/accessToken/accessTokenSecret')
    }
    xClient = new XClient(creds as XCredentials)
    console.log('X posting enabled')
  } catch (error) {
    console.log('X posting disabled:', error instanceof Error ? error.message : error)
    xClient = null
  }
  return xClient
}

function publicLogPublisher(): ((log: PublicLog) => Promise<void>) | undefined {
  const bucket = process.env.PUBLIC_BUCKET
  if (!bucket) return undefined
  s3 ??= new S3Client({})
  const client = s3
  return async (log: PublicLog) => {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: 'log.json',
        Body: JSON.stringify(log),
        ContentType: 'application/json',
        CacheControl: 'no-cache',
      }),
    )
  }
}

export async function handler(): Promise<AlertCycleResult> {
  const bucket = process.env.DATA_BUCKET
  const paidChannel = process.env.TELEGRAM_PAID_CHANNEL
  const freeChannel = process.env.TELEGRAM_FREE_CHANNEL
  if (!bucket || !paidChannel || !freeChannel) {
    throw new Error('DATA_BUCKET, TELEGRAM_PAID_CHANNEL and TELEGRAM_FREE_CHANNEL env vars are required')
  }

  store ??= new S3TickStore({ bucket })
  const client = await telegramClient()
  const x = await maybeXClient()
  const freeDelayMinutes = Number(process.env.FREE_DELAY_MINUTES ?? 30)

  const result = await runAlertCycle(
    store,
    client,
    {
      paidChannel,
      freeChannel,
      freeDelayMs: freeDelayMinutes * 60_000,
      freeDelayMinutes,
      alertCooldownMs: Number(process.env.ALERT_COOLDOWN_MINUTES ?? 60) * 60_000,
      inGameXCCooldownMs: Number(process.env.IN_GAME_X_COOLDOWN_MINUTES ?? 5) * 60_000,
    },
    {
      xClient: x ?? undefined,
      logUrl: process.env.LOG_URL,
      publishPublicLog: publicLogPublisher(),
    },
  )
  console.log(
    `alert cycle: ${result.paidSent} paid, ${result.freeSent} free, ${result.xSent} x, ${result.xSkipped} xSkipped, ${result.pending} pending`,
  )
  if (x) {
    try {
      await runScheduledPosts(s3 ?? new S3Client({}), bucket, x)
    } catch (error) {
      console.error('scheduled post check failed (cycle continues):', error instanceof Error ? error.message : error)
    }
  }
  return result
}
