#!/usr/bin/env tsx
/**
 * Weekly receipts digest — posts ONE thread every Sunday summarizing the week's
 * cross-venue spread receipts straight from the account's own alert log
 * (the alerts ARE the receipts). Auto-posts under the standing receipts mandate;
 * every number is verifiable from the timeline. Max 1 thread/week.
 *
 *   eval $(aws secretsmanager get-secret-value --secret-id spreadradar/x-api ... )
 *   npx tsx scripts/promo-weekly-digest.ts [--yes]
 *
 * Without --yes it prints the composed thread without posting.
 */
import { createHmac, randomUUID } from 'node:crypto'
import { execSync } from 'node:child_process'

const ME = '2127259898035781632'
const creds = {
  apiKey: process.env.X_API_KEY!, apiSecret: process.env.X_API_SECRET!,
  accessToken: process.env.X_ACCESS_TOKEN!, accessTokenSecret: process.env.X_ACCESS_SECRET!,
}
if (!creds.apiKey) {
  console.error('X creds missing — eval the secretsmanager export first')
  process.exit(2)
}

const pct = (v: string) => encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
function oauthHeader(method: string, url: string): string {
  const u = new URL(url)
  const params: Record<string, string> = {
    oauth_consumer_key: creds.apiKey, oauth_nonce: randomUUID(), oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(), oauth_token: creds.accessToken, oauth_version: '1.0',
  }
  for (const [k, v] of u.searchParams) params[k] = v
  const ps = Object.keys(params).sort().map((k) => `${pct(k)}=${pct(params[k] as string)}`).join('&')
  const sig = createHmac('sha1', `${pct(creds.apiSecret)}&${pct(creds.accessTokenSecret)}`)
    .update([method.toUpperCase(), pct(u.origin + u.pathname), pct(ps)].join('&')).digest('base64')
  return `OAuth ${Object.entries({ ...params, oauth_signature: sig }).map(([k, v]) => `${pct(k)}="${pct(v)}"`).join(', ')}`
}

async function get(url: string): Promise<any> {
  const r = await fetch(url, { headers: { authorization: oauthHeader('GET', url) } })
  const d = (await r.json()) as any
  if (!r.ok) throw new Error(`GET -> ${r.status}: ${JSON.stringify(d).slice(0, 200)}`)
  return d
}

const weekAgo = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString()
// Paginate the timeline until we pass the week boundary (max 5 pages of 100).
const alerts: Array<{ text: string; created_at: string }> = []
let token: string | undefined
for (let page = 0; page < 5; page++) {
  let url = `https://api.x.com/2/users/${ME}/tweets?max_results=100&tweet.fields=created_at`
  if (token) url += `&pagination_token=${encodeURIComponent(token)}`
  const d = await get(url)
  const batch = (d.data ?? []) as Array<{ text: string; created_at: string }>
  const fresh = batch.filter((t) => t.created_at >= weekAgo)
  alerts.push(...fresh.filter((t) => t.text.includes('🚨') && t.text.includes('cross-venue edge')))
  if (batch.length === 0 || batch[batch.length - 1].created_at < weekAgo) break
  token = d.meta?.next_token
  if (!token) break
}

if (alerts.length === 0) {
  console.log('no alerts this week — skipping digest (no thread posted)')
  process.exit(0)
}

// Extract edges: "X.X% cross-venue edge"
const edges = alerts
  .map((a) => {
    const m = a.text.match(/([\d.]+)% cross-venue edge/)
    return m ? Number(m[1]) : null
  })
  .filter((x): x is number => x !== null)
const max = edges.length ? Math.max(...edges) : null
const weekLabel = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' })

const tweets = [
  `Weekly receipts digest (${weekLabel}): our cross-venue scanner logged ${alerts.length} Kalshi × Polymarket spread${alerts.length === 1 ? '' : 's'} this week${max !== null ? `, biggest ${max}% net of the fees the venues actually charge` : ''}. Every one timestamped and fee-disclosed. 🧵`,
  `The signals aren't the product — they're the proof. The bot trading them runs continuous BTC-ladder windows with hard caps and automatic unwinds, and every completed trade is receipted to the cent against both venues' records.`,
  `Receipts over claims: the full signal log + the four-for-four settled-arb writeup: spreadradar.ailabs.it.com · ailabs.it.com/notes/proof-stage-complete-four-for-four.html — free live alerts: t.me/spreadradarmonster_free`,
]
for (const [i, t] of tweets.entries()) console.log(`${i + 1} (${t.length})`, t.length <= 280 ? 'OK' : 'TOO LONG')

if (!process.argv.includes('--yes')) {
  console.log('dry run — pass --yes to post')
  process.exit(0)
}
const { writeFileSync } = await import('node:fs')
writeFileSync('/tmp/digest-thread.json', JSON.stringify(tweets, null, 1))
execSync('npx tsx scripts/post-x-thread.ts /tmp/digest-thread.json --yes', { stdio: 'inherit' })
console.log('digest posted:', alerts.length, 'alerts, max edge', max)
