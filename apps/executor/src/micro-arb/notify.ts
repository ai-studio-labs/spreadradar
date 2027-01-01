/**
 * Trade-attempt Telegram notifier for the live micro-arb session (decision #4's missing piece:
 * "Telegram/X notification on any attempt"). Posts to the project's public free channel — the
 * same venue as the scanner alerts — with the attempt class only (pair, edges, outcome class).
 * Balances and order IDs stay in the append-only ledger; receipts are published after
 * reconciliation, not mid-flight.
 *
 * Failure discipline: every send is fire-and-forget with its own catch — a Telegram outage must
 * never delay, block, or fail a trade. `createTraderNotifier` returns undefined when the env is
 * absent (local runs, tests) and the session then makes no calls at all.
 */

const REQUEST_TIMEOUT_MS = 8_000

export type TradeNotifyEvent =
  | {
      kind: 'attempt_start'
      eventKey: string
      ticket: number
      detectionNetEdgePct: number
      worstCaseNetEdgePct: number
      contracts: number
      clipUsdPerLeg: number
    }
  | {
      kind: 'attempt_result'
      eventKey: string
      ticket: number
      outcome: string
      hedgedContracts: number
      residualContracts: number
      attemptPnlUsd: number
      reason?: string
    }
  | { kind: 'halt'; eventKey: string; ticket: number; reason: string }
  | { kind: 'heartbeat'; eventKey: string; ticket: number; reason: string }

// v0.95a: Telegram rejects the whole sendMessage when the HTML contains a bare `<` (e.g. a
// reason like "depth 1.2x < 1.5x required") — every ping since ~Dec 27 6:43 PM PT 400'd.
// Escape all dynamic text; the only markup is the <b> tags written here.
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function formatTradeNotify(event: TradeNotifyEvent): string {
  switch (event.kind) {
    case 'heartbeat':
      return `💓 <b>spreadradar · heartbeat</b> — ${escapeHtml(event.eventKey)}\n${escapeHtml(event.reason)}`
    case 'attempt_start':
      return (
        `🎯 <b>spreadradar · LIVE attempt</b> — ${escapeHtml(event.eventKey)}\n` +
        `detection ${(event.detectionNetEdgePct * 100).toFixed(2)}% net · worst-case ${(event.worstCaseNetEdgePct * 100).toFixed(2)}% net · ` +
        `${event.contracts}ct × $${event.clipUsdPerLeg}/leg · PM US std fee`
      )
    case 'attempt_result': {
      const icon = event.outcome === 'hedged' ? '✅' : event.outcome === 'rejected' ? '⏭' : '⚠️'
      return (
        `${icon} <b>LIVE result</b> — ${escapeHtml(event.eventKey)}\n` +
        `outcome ${escapeHtml(event.outcome)} · hedged ${event.hedgedContracts}ct · residual ${event.residualContracts}ct · ` +
        `P&L $${event.attemptPnlUsd.toFixed(4)}${event.reason ? ` · ${escapeHtml(event.reason)}` : ''}`
      )
    }
    case 'halt':
      return `🛑 <b>spreadradar · trader HALTED</b> — ${escapeHtml(event.eventKey)}\n${escapeHtml(event.reason)}`
  }
}

class TelegramClient {
  constructor(
    private readonly token: string,
    private readonly baseUrl = 'https://api.telegram.org',
  ) {}

  async sendMessage(chatId: string, html: string): Promise<void> {
    const response = await fetch(`${this.baseUrl}/bot${this.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const body = (await response.json()) as { ok: boolean; description?: string }
    if (!response.ok || !body.ok) {
      throw new Error(`Telegram sendMessage failed: ${response.status} ${body.description ?? ''}`.trim())
    }
  }
}

const RETRY_DELAY_MS = 3_000

/**
 * v1.04: one retry after a short backoff on network-level failures only (fetch failed / timeout /
 * DNS / socket). Fargate → api.telegram.org blipped 3× in 2 days (2026-12-31 ×2, 2027-01-01) and
 * silently ate attempt pings. Telegram 4xx (bad token, blocked chat) never retries — those are
 * permanent.
 */
async function sendWithNetworkRetry(client: TelegramClient, chatId: string, html: string): Promise<void> {
  try {
    await client.sendMessage(chatId, html)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!/fetch failed|timeout|network|econn|eai_again|socket/i.test(msg)) throw err
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    await client.sendMessage(chatId, html)
  }
}

/**
 * Fire-and-forget notifier from the process env. Returns undefined when TELEGRAM_BOT_TOKEN or
 * TELEGRAM_CHAT_ID is missing. Send failures log to stderr and never propagate.
 */
export function createTraderNotifier(env: NodeJS.ProcessEnv): ((event: TradeNotifyEvent) => void) | undefined {
  const token = env.TELEGRAM_BOT_TOKEN
  const chatId = env.TELEGRAM_CHAT_ID
  if (!token || !chatId) return undefined
  const client = new TelegramClient(token)
  return (event) => {
    void sendWithNetworkRetry(client, chatId, formatTradeNotify(event)).catch((err: unknown) => {
      console.error(`trade notify failed (${event.kind}): ${err instanceof Error ? err.message : String(err)}`)
    })
  }
}
