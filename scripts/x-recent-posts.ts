/**
 * Read-only recent-posts check for the @ailabsitx X account (GETs only — never posts).
 * Answers "what did our account actually publish lately?" for promo verification.
 *
 *   eval $(aws secretsmanager get-secret-value --secret-id spreadradar/x-api \
 *            --query SecretString --output text | \
 *            jq -r '"export X_API_KEY=\(.apiKey|@sh) X_API_SECRET=\(.apiSecret|@sh) \
 *                     X_ACCESS_TOKEN=\(.accessToken|@sh) X_ACCESS_SECRET=\(.accessTokenSecret|@sh)"')
 *   npx tsx scripts/x-recent-posts.ts [--limit 10]
 */
import { createHmac, randomUUID } from 'node:crypto'

interface XCredentials {
  apiKey: string
  apiSecret: string
  accessToken: string
  accessTokenSecret: string
}

function pct(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** OAuth 1.0a header for GET — unlike the alerter's POST-only helper, query params are signed. */
function oauthHeader(method: string, url: string, creds: XCredentials): string {
  const u = new URL(url)
  const params: Record<string, string> = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: randomUUID(),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: creds.accessToken,
    oauth_version: '1.0',
  }
  for (const [k, v] of u.searchParams) params[k] = v
  const paramString = Object.keys(params)
    .sort()
    .map((k) => `${pct(k)}=${pct(params[k] as string)}`)
    .join('&')
  const baseString = [method.toUpperCase(), pct(u.origin + u.pathname), pct(paramString)].join('&')
  const signingKey = `${pct(creds.apiSecret)}&${pct(creds.accessTokenSecret)}`
  params['oauth_signature'] = createHmac('sha1', signingKey).update(baseString).digest('base64')
  return (
    'OAuth ' +
    Object.keys(params)
      .sort()
      .map((k) => `${pct(k)}="${pct(params[k] as string)}"`)
      .join(', ')
  )
}

const creds: XCredentials = {
  apiKey: process.env.X_API_KEY ?? '',
  apiSecret: process.env.X_API_SECRET ?? '',
  accessToken: process.env.X_ACCESS_TOKEN ?? '',
  accessTokenSecret: process.env.X_ACCESS_SECRET ?? '',
}
if (!creds.apiKey || !creds.apiSecret || !creds.accessToken || !creds.accessTokenSecret) {
  throw new Error('set X_API_KEY / X_API_SECRET / X_ACCESS_TOKEN / X_ACCESS_SECRET')
}
const limitIdx = process.argv.indexOf('--limit')
const limit = limitIdx >= 0 ? Number(process.argv[limitIdx + 1]) : 10

async function get(url: string): Promise<Record<string, any>> {
  const res = await fetch(url, { headers: { authorization: oauthHeader('GET', url, creds) } })
  const body = (await res.json()) as Record<string, any>
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}: ${JSON.stringify(body).slice(0, 300)}`)
  return body
}

const me = await get('https://api.x.com/2/users/me')
const user = me.data as { id: string; username: string }
const tweets = await get(
  `https://api.x.com/2/users/${user.id}/tweets?max_results=${limit}&tweet.fields=created_at`,
)
const rows = (tweets.data ?? []) as Array<{ id: string; created_at?: string; text?: string }>

// Engagement per tweet — impressions may be gated on our tier; fetch what we can.
let metrics = new Map<string, Record<string, number>>()
try {
  const ids = rows.map((t) => t.id).join(',')
  const m = await get(
    `https://api.x.com/2/tweets?ids=${ids}&tweet.fields=public_metrics`,
  )
  for (const t of (m.data ?? []) as Array<{ id: string; public_metrics?: Record<string, number> }>) {
    if (t.public_metrics) metrics.set(t.id, t.public_metrics)
  }
} catch (e) {
  console.log(`(public_metrics unavailable: ${e instanceof Error ? e.message.split(':').slice(-1)[0] : e})`)
}

console.log(`@${user.username} (${user.id}) — ${rows.length} most recent tweets:`)
for (const t of rows) {
  const text = String(t.text ?? '').replace(/\s+/g, ' ').trim()
  const pm = metrics.get(t.id)
  const m = pm
    ? ` ❤${pm.like_count ?? 0} ↩${pm.retweet_count ?? 0} 💬${pm.reply_count ?? 0} 🔖${pm.bookmark_count ?? 0} 👁${pm.impression_count ?? '?'}`
    : ''
  console.log(`${t.created_at ?? '?'}  ${t.id}  ${text.slice(0, 120)}${m}`)
}
