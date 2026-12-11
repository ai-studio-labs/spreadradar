import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { weightedTweetLength, XClient, type XCredentials } from './x.js'

/**
 * Post a chained X thread from a JSON file of tweet strings.
 *   npm run post-thread --workspace @spreadradar/alerter -- threads/2026-12-11-fees.json --dry-run
 *   AWS_PROFILE=personal npm run post-thread --workspace @spreadradar/alerter -- threads/2026-12-11-fees.json
 */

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

  if (dryRun) {
    console.log(`DRY RUN — ${tweets.length} tweets valid:`)
    for (const [i, text] of tweets.entries()) {
      console.log(`\n--- ${i + 1}/${tweets.length} (${weightedTweetLength(text)} chars) ---\n${text}`)
    }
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
