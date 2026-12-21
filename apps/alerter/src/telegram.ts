import type { ArbSignal } from '@spreadradar/domain'

const REQUEST_TIMEOUT_MS = 10_000

/** Minimal Telegram Bot API client — sendMessage is all the alerter needs. */
export class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly baseUrl = 'https://api.telegram.org',
  ) {}

  async sendMessage(chatId: string, html: string): Promise<void> {
    const response = await fetch(`${this.baseUrl}/bot${this.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: html,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const body = (await response.json()) as { ok: boolean; description?: string }
    if (!response.ok || !body.ok) {
      throw new Error(`Telegram sendMessage failed: ${response.status} ${body.description ?? ''}`.trim())
    }
  }
}

export type AlertVariant = 'instant' | 'delayed'

const VENUE_LABEL: Record<string, string> = {
  kalshi: 'Kalshi',
  polymarket: 'Polymarket',
  polymarket_us: 'Polymarket US',
}

/**
 * Format an arb signal as a Telegram HTML message. The delayed (free-channel)
 * variant appends the upsell footer — every free alert advertises the paid tier.
 */
export function formatAlert(
  signal: ArbSignal,
  options: { variant: AlertVariant; freeDelayMinutes?: number },
): string {
  const { direction } = signal
  const detectedUtc = signal.detectedAt.slice(11, 16)
  const lines = [
    `🚨 <b>${(signal.netEdgePct * 100).toFixed(1)}% cross-venue edge</b> — ${escapeHtml(signal.eventKey)}`,
    '',
    `Buy YES on <b>${VENUE_LABEL[direction.cheapVenue] ?? direction.cheapVenue}</b> @ ${direction.cheapYesAsk.toFixed(3)}`,
    `Buy NO on <b>${VENUE_LABEL[direction.expensiveVenue] ?? direction.expensiveVenue}</b> @ ${direction.expensiveNoAsk.toFixed(3)}`,
    `Cost $${signal.netCost.toFixed(3)} → pays $1.00`,
    `Net edge after fees: <b>${(signal.netEdgePct * 100).toFixed(1)}%</b> · ~${signal.estContracts.toLocaleString('en-US')} contracts per $1k`,
  ]
  if (signal.maxContracts !== undefined) {
    const profit =
      signal.maxProfitUsd !== undefined
        ? ` (~$${Math.round(signal.maxProfitUsd).toLocaleString('en-US')} max profit)`
        : ''
    lines.push(`Depth at quotes: ~${signal.maxContracts.toLocaleString('en-US')} contracts${profit}`)
  }
  const usesPmUs = direction.cheapVenue === 'polymarket_us' || direction.expensiveVenue === 'polymarket_us'
  lines.push(
    '',
    `Resolves: ${escapeHtml(signal.pair.quotes[0]?.resolutionSource ?? 'see venues')}`,
  )
  if (usesPmUs) {
    lines.push('PM US fees: API standard rate (Θ=0.0695, charged at match; promo rebate is credit-later if any). Web app tier-1 is 0.11.')
  }
  lines.push(`Detected ${detectedUtc} UTC · <code>${signal.signalId}</code>`)
  const links = signal.pair.quotes
    .filter((quote) => quote.marketUrl)
    .map(
      (quote) =>
        `<a href="${escapeHtml(quote.marketUrl as string)}">${VENUE_LABEL[quote.venue] ?? quote.venue}</a>`,
    )
  if (links.length > 0) {
    lines.push(`📈 Trade: ${links.join(' · ')}`)
  }
  if (options.variant === 'delayed') {
    const delay = options.freeDelayMinutes ?? 30
    lines.push('', `⏱ <i>Delayed ${delay} min — Pro members got this instantly.</i>`)
  }
  return lines.join('\n')
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
