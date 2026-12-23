/**
 * Post a pre-written X thread from @ailabsitx using the alerter's XClient.
 * Sequential replies with a delay (the v0.68 anti-spam pattern — never burst).
 *
 *   eval $(aws secretsmanager get-secret-value --secret-id spreadradar/x-api \
 *            --query SecretString --output text | \
 *            jq -r '"export X_API_KEY=\(.apiKey|@sh) X_API_SECRET=\(.apiSecret|@sh) \
 *                     X_ACCESS_TOKEN=\(.accessToken|@sh) X_ACCESS_SECRET=\(.accessTokenSecret|@sh)"')
 *   npx tsx scripts/post-x-thread.ts tweets.json --yes
 *
 * Refuses to run without --yes. Validates every tweet ≤280 weighted chars BEFORE posting
 * (so a too-long tweet aborts the whole thread pre-post, never mid-thread).
 */
import { readFileSync } from 'node:fs'
import { XClient, weightedTweetLength } from '../apps/alerter/src/x.js'

const yes = process.argv.includes('--yes')
const fileIdx = process.argv.findIndex((a) => a.endsWith('.json'))
const file = fileIdx >= 0 ? process.argv[fileIdx] : undefined
if (!file) throw new Error('usage: npx tsx scripts/post-x-thread.ts tweets.json --yes')
if (!yes) throw new Error('refusing to post without --yes')

const tweets = JSON.parse(readFileSync(file, 'utf8')) as string[]
if (!Array.isArray(tweets) || tweets.length === 0) throw new Error('tweets.json must be a non-empty array of strings')

for (const [i, t] of tweets.entries()) {
  const len = weightedTweetLength(t)
  if (len > 280) throw new Error(`tweet ${i + 1} is ${len} chars (>280) — fix before posting`)
}

const creds = {
  apiKey: process.env.X_API_KEY ?? '',
  apiSecret: process.env.X_API_SECRET ?? '',
  accessToken: process.env.X_ACCESS_TOKEN ?? '',
  accessTokenSecret: process.env.X_ACCESS_SECRET ?? '',
}
if (!creds.apiKey || !creds.apiSecret || !creds.accessToken || !creds.accessTokenSecret) {
  throw new Error('set X_API_KEY / X_API_SECRET / X_ACCESS_TOKEN / X_ACCESS_SECRET')
}

const client = new XClient(creds)
const ids = await client.postThread(tweets)
console.log(JSON.stringify({ posted: ids.length, ids }, null, 2))
