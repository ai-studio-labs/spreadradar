/**
 * Post a single reply from @ailabsitx using the alerter's XClient.
 *
 *   eval $(aws secretsmanager get-secret-value --secret-id spreadradar/x-api \
 *            --query SecretString --output text | \
 *            jq -r '"export X_API_KEY=\(.apiKey|@sh) X_API_SECRET=\(.apiSecret|@sh) \
 *                     X_ACCESS_TOKEN=\(.accessToken|@sh) X_ACCESS_SECRET=\(.accessTokenSecret|@sh)"')
 *   npx tsx scripts/post-x-reply.ts --to <tweet-id> --text "..." --yes
 *
 * Refuses to run without --yes. Validates the reply ≤280 weighted chars BEFORE posting.
 */
import { XClient, weightedTweetLength } from '../apps/alerter/src/x.js'

const yes = process.argv.includes('--yes')
const toIdx = process.argv.indexOf('--to')
const textIdx = process.argv.indexOf('--text')
const replyToId = toIdx >= 0 ? process.argv[toIdx + 1] : undefined
const text = textIdx >= 0 ? process.argv[textIdx + 1] : undefined
if (!replyToId || !text) throw new Error('usage: npx tsx scripts/post-x-reply.ts --to <tweet-id> --text "..." --yes')
if (!yes) throw new Error('refusing to post without --yes')

const len = weightedTweetLength(text)
if (len > 280) throw new Error(`reply is ${len} chars (>280) — fix before posting`)

const creds = {
  apiKey: process.env.X_API_KEY ?? '',
  apiSecret: process.env.X_API_SECRET ?? '',
  accessToken: process.env.X_ACCESS_TOKEN ?? '',
  accessTokenSecret: process.env.X_ACCESS_SECRET ?? '',
}
if (!creds.apiKey || !creds.apiSecret || !creds.accessToken || !creds.accessTokenSecret) {
  throw new Error('set X_API_KEY / X_API_SECRET / X_ACCESS_TOKEN / X_ACCESS_SECRET')
}

const id = await new XClient(creds).postTweet(text, replyToId)
console.log(JSON.stringify({ posted: 1, replyTo: replyToId, id }, null, 2))
