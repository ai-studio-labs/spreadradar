import { createHmac, randomUUID } from 'node:crypto'
import { takerPackageCost, type ArbSignal } from '@spreadradar/domain'
import type { StoredSignal } from '@spreadradar/storage'

const REQUEST_TIMEOUT_MS = 10_000
const TWEET_LIMIT = 280

export interface XCredentials {
  apiKey: string
  apiSecret: string
  accessToken: string
  accessTokenSecret: string
}

/** Minimal X (Twitter) API v2 client — posting tweets is all we need. */
export class XClient {
  constructor(
    private readonly creds: XCredentials,
    private readonly baseUrl = 'https://api.x.com',
  ) {}

  /** Returns the created tweet id. Throws on any API error. */
  async postTweet(text: string, replyToId?: string): Promise<string> {
    const url = `${this.baseUrl}/2/tweets`
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: buildOAuth1Header('POST', url, this.creds),
        'content-type': 'application/json',
      },
      body: JSON.stringify(replyToId ? { text, reply: { in_reply_to_tweet_id: replyToId } } : { text }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const body = (await response.json()) as { data?: { id?: string }; title?: string; detail?: string }
    if (!response.ok || !body.data?.id) {
      throw new Error(`X postTweet failed: ${response.status} ${body.detail ?? body.title ?? ''}`.trim())
    }
    return body.data.id
  }

  /** Posts a chained reply thread sequentially; returns tweet ids in order. */
  async postThread(texts: string[], delayMs = 1500): Promise<string[]> {
    const ids: string[] = []
    for (const text of texts) {
      const id = await this.postTweet(text, ids[ids.length - 1])
      ids.push(id)
      if (delayMs > 0 && ids.length < texts.length) {
        await new Promise((resolve) => setTimeout(resolve, delayMs))
      }
    }
    return ids
  }
}

/** X counts every URL as 23 characters via t.co, regardless of raw length. */
export function weightedTweetLength(text: string): number {
  return text.replace(/https?:\/\/\S+/g, 'x'.repeat(23)).length
}

/**
 * OAuth 1.0a user-context Authorization header (HMAC-SHA1). X's free tier is
 * write-only posting, which is exactly our use case. Nonce/timestamp are
 * injectable for deterministic tests.
 */
export function buildOAuth1Header(
  method: string,
  url: string,
  creds: XCredentials,
  nonce: string = randomUUID(),
  timestamp: string = Math.floor(Date.now() / 1000).toString(),
): string {
  const params: Record<string, string> = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: timestamp,
    oauth_token: creds.accessToken,
    oauth_version: '1.0',
  }

  const baseUrl = url.split('?')[0] ?? url
  const paramString = Object.keys(params)
    .sort()
    .map((key) => `${pct(key)}=${pct(params[key] as string)}`)
    .join('&')
  const baseString = [method.toUpperCase(), pct(baseUrl), pct(paramString)].join('&')
  const signingKey = `${pct(creds.apiSecret)}&${pct(creds.accessTokenSecret)}`
  params['oauth_signature'] = createHmac('sha1', signingKey).update(baseString).digest('base64')

  return (
    'OAuth ' +
    Object.keys(params)
      .sort()
      .map((key) => `${pct(key)}="${pct(params[key] as string)}"`)
      .join(', ')
  )
}

/** RFC 3986 percent-encoding as OAuth 1.0a requires (encodeURIComponent leaves !'()* unescaped). */
function pct(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

const VENUE_LABEL: Record<string, string> = {
  kalshi: 'Kalshi',
  polymarket: 'Polymarket',
  polymarket_us: 'Polymarket US',
}

/** Compact signal announcement, always within X's 280-char limit. */
export function formatTweet(signal: ArbSignal, logUrl?: string): string {
  const edge = (signal.netEdgePct * 100).toFixed(1)
  const { direction } = signal
  const detectedUtc = signal.detectedAt.slice(11, 16)
  const depth = signal.maxContracts !== undefined ? ` · max ~${compact(signal.maxContracts)} ct` : ''
  const usesPmUs = direction.cheapVenue === 'polymarket_us' || direction.expensiveVenue === 'polymarket_us'
  const feeNote = usesPmUs ? ' (PM US API promo)' : ''
  const lines = [
    `🚨 ${edge}% cross-venue edge — ${signal.eventKey}`,
    `YES ${VENUE_LABEL[direction.cheapVenue] ?? direction.cheapVenue} @ ${direction.cheapYesAsk.toFixed(3)} + NO ${VENUE_LABEL[direction.expensiveVenue] ?? direction.expensiveVenue} @ ${direction.expensiveNoAsk.toFixed(3)} = $${signal.netCost.toFixed(3)} → $1.00`,
    `Detected ${detectedUtc} UTC · net of fees${feeNote}${depth}`,
  ]
  if (logUrl) lines.push(`📊 ${logUrl}`)

  let text = lines.join('\n')
  if (text.length > TWEET_LIMIT) {
    // Drop the log link first, then hard-truncate as a last resort.
    text = lines.slice(0, 3).join('\n')
  }
  if (text.length > TWEET_LIMIT) {
    text = `${text.slice(0, TWEET_LIMIT - 1)}…`
  }
  return text
}

/** One post-settlement summary per game — replaces the rapid-fire in-game repeat alerts X was suppressing. */
export function formatRecapTweet(gameKey: string, signals: StoredSignal[], logUrl?: string): string {
  const sorted = signals.slice().sort((a, b) => Date.parse(a.firstSeenAt) - Date.parse(b.firstSeenAt))
  const edges = sorted.map((s) => takerPackageCost(s.signal.direction).netEdgePct)
  const maxEdgeRaw = Math.max(...edges)
  const minEdge = Math.min(...edges) * 100
  const maxEdge = maxEdgeRaw * 100
  const usesPmUs = sorted.some(
    (s) => s.signal.direction.cheapVenue === 'polymarket_us' || s.signal.direction.expensiveVenue === 'polymarket_us',
  )
  const feeNote = usesPmUs ? ' (PM US promo fees)' : ''
  const best = sorted[edges.indexOf(maxEdgeRaw)]!
  const depth = best.signal.maxContracts !== undefined ? ` · ~${compact(best.signal.maxContracts)} ct` : ''
  const count = sorted.length
  const range = count === 1 ? `${maxEdge.toFixed(1)}% net` : `${minEdge.toFixed(1)}%–${maxEdge.toFixed(1)}% net`

  const lines = [
    `🏁 ${gameKey} — final receipts`,
    `${count} cross-venue edge${count === 1 ? '' : 's'} logged (${range} of fees${feeNote}). Every one paid $1.00 at settlement.`,
    `Largest: ${maxEdge.toFixed(1)}% net${depth}`,
  ]
  if (logUrl) lines.push(`📊 ${logUrl}`)

  let text = lines.join('\n')
  if (weightedTweetLength(text) > TWEET_LIMIT) text = lines.slice(0, 3).join('\n')
  if (weightedTweetLength(text) > TWEET_LIMIT) text = `${text.slice(0, TWEET_LIMIT - 1)}…`
  return text
}

/** 531069 -> "531k", 1200000 -> "1.2M" — tweet real estate is scarce. */
function compact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`
  return `${value}`
}
