import { describe, expect, it, vi } from 'vitest'
import type { ArbSignal } from '@spreadradar/domain'
import { newStoredSignal } from '@spreadradar/storage'
import type { StoredSignal, TickStore } from '@spreadradar/storage'
import { runAlertCycle } from '../src/cycle.js'
import type { PublicLog } from '../src/public-log.js'
import type { TelegramClient } from '../src/telegram.js'

const SIGNAL: ArbSignal = {
  signalId: 'sig_cycle1',
  eventKey: 'NFL-KC-LAR-2026-12-03',
  detectedAt: '2026-11-29T21:42:00.000Z',
  direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket', cheapYesAsk: 0.5, expensiveNoAsk: 0.46 },
  grossCost: 0.96,
  fees: 0.01,
  netCost: 0.97,
  grossEdgePct: 0.04,
  netEdgePct: 0.031,
  estContracts: 1030,
  pair: {
    eventKey: 'NFL-KC-LAR-2026-12-03',
    quotes: [
      {
        venue: 'kalshi', eventKey: 'X', marketId: 'K', marketQuestion: 'q', outcome: 'YES',
        bidPrice: 0.49, askPrice: 0.5, closeTime: '2026-12-06T01:15:00Z', resolutionSource: 'Official NFL result', asOf: '2026-11-29T21:42:00Z',
      },
      {
        venue: 'polymarket', eventKey: 'X', marketId: 'P', marketQuestion: 'q', outcome: 'YES',
        bidPrice: 0.53, askPrice: 0.54, closeTime: '2026-12-04T01:15:00Z', resolutionSource: 'Official NFL result', asOf: '2026-11-29T21:42:00Z',
      },
    ],
    resolutionAudit: { audited: true, auditor: 't', auditedAt: '2026-11-29T00:00:00Z', notes: 'ok' },
    active: true,
  },
}

const CONFIG = { paidChannel: 'paid', freeChannel: 'free', freeDelayMs: 30 * 60_000, freeDelayMinutes: 30 }

function mockStore(signals: StoredSignal[]) {
  const updates: Array<{ id: string; update: Record<string, string | null> }> = []
  const store = {
    listSignals: vi.fn(async () => signals),
    updateDissemination: vi.fn(async (id: string, update: Record<string, string | null>) => {
      updates.push({ id, update })
      for (const stored of signals) {
        if (stored.signalId === id) {
          stored.dissemination = { ...stored.dissemination, ...update }
        }
      }
    }),
  } as unknown as TickStore
  return { store, updates }
}

function mockTelegram() {
  const sent: Array<{ chatId: string; text: string }> = []
  const client = {
    sendMessage: vi.fn(async (chatId: string, text: string) => {
      sent.push({ chatId, text })
    }),
  } as unknown as TelegramClient
  return { client, sent }
}

describe('runAlertCycle', () => {
  it('delivers paid instantly, X instantly, free after the delay — and publishes the log', async () => {
    const stored = newStoredSignal(SIGNAL)
    stored.firstSeenAt = new Date(Date.now() - 60_000).toISOString() // 1 min ago: free not due yet
    const { store, updates } = mockStore([stored])
    const { client, sent } = mockTelegram()
    const tweets: string[] = []
    const logs: PublicLog[] = []

    const result = await runAlertCycle(store, client, CONFIG, {
      xClient: { postTweet: async (text) => (tweets.push(text), 'tweet-1') },
      logUrl: 'https://log.example.com',
      publishPublicLog: async (log) => void logs.push(log),
    })

    expect(result).toEqual({ paidSent: 1, freeSent: 0, xSent: 1, xSkipped: 0, pending: 1 })
    expect(sent.map((m) => m.chatId)).toEqual(['paid'])
    expect(tweets).toHaveLength(1)
    expect(tweets[0]).toContain('https://log.example.com')
    expect(updates.map((u) => Object.keys(u.update)[0]).sort()).toEqual(['telegramPaidSentAt', 'xPostedAt'])
    expect(logs).toHaveLength(1)
    expect(logs[0]?.totalSignals).toBe(1)
    expect(logs[0]?.signals[0]?.signalId).toBe('sig_cycle1')
  })

  it('sends the delayed free alert once the delay has elapsed', async () => {
    const stored = newStoredSignal(SIGNAL)
    stored.firstSeenAt = new Date(Date.now() - 31 * 60_000).toISOString()
    stored.dissemination.telegramPaidSentAt = new Date().toISOString()
    stored.dissemination.xPostedAt = new Date().toISOString()
    const { store } = mockStore([stored])
    const { client, sent } = mockTelegram()

    const result = await runAlertCycle(store, client, CONFIG)
    expect(result).toEqual({ paidSent: 0, freeSent: 1, xSent: 0, xSkipped: 0, pending: 1 })
    expect(sent.map((m) => m.chatId)).toEqual(['free'])
    expect(sent[0]?.text).toContain('Delayed 30 min')
  })

  it('an X failure does not block Telegram and is retried next cycle', async () => {
    const stored = newStoredSignal(SIGNAL)
    stored.firstSeenAt = new Date().toISOString()
    const { store, updates } = mockStore([stored])
    const { client, sent } = mockTelegram()

    const result = await runAlertCycle(store, client, CONFIG, {
      xClient: { postTweet: async () => Promise.reject(new Error('x api down')) },
    })

    expect(result.paidSent).toBe(1)
    expect(result.xSent).toBe(0)
    expect(sent).toHaveLength(1)
    expect(updates.map((u) => Object.keys(u.update)[0])).toEqual(['telegramPaidSentAt'])
    expect(stored.dissemination.xPostedAt).toBeNull()
  })

  it('cooldown suppresses a repeat alert for the same pair, then allows it after expiry', async () => {
    const alerted = newStoredSignal(SIGNAL)
    alerted.firstSeenAt = new Date(Date.now() - 2 * 60_000).toISOString()
    alerted.dissemination.telegramPaidSentAt = new Date(Date.now() - 10 * 60_000).toISOString()
    alerted.dissemination.telegramFreeSentAt = new Date(Date.now() - 10 * 60_000).toISOString()
    alerted.dissemination.xPostedAt = new Date(Date.now() - 10 * 60_000).toISOString()

    const repeat = newStoredSignal({ ...SIGNAL, signalId: 'sig_cycle2' })
    repeat.firstSeenAt = new Date().toISOString()

    const { store } = mockStore([alerted, repeat])
    const { client, sent } = mockTelegram()
    const tweets: string[] = []

    // 10 minutes since the last alert for this pair; cooldown 60 min -> suppressed
    const suppressed = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, {
      xClient: { postTweet: async (t) => (tweets.push(t), 'tw') },
    })
    expect(suppressed).toEqual({ paidSent: 0, freeSent: 0, xSent: 0, xSkipped: 0, pending: 0 })
    expect(sent).toHaveLength(0)
    expect(tweets).toHaveLength(0)

    // Backdate the previous alert beyond the cooldown -> the repeat goes out
    alerted.dissemination.telegramPaidSentAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    alerted.dissemination.telegramFreeSentAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    alerted.dissemination.xPostedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    const allowed = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, {
      xClient: { postTweet: async (t) => (tweets.push(t), 'tw') },
    })
    expect(allowed.paidSent).toBe(1)
    expect(allowed.xSent).toBe(1)
  })

  it('a delayed free-tier send does not mute an instant X receipt for a new signal on the same pair', async () => {
    // Regression for 2026-12-11 TNF: the 30-min delayed free alert reset the shared
    // 60-min pair cooldown and held back a fresh dislocation until after the game ended.
    const earlier = newStoredSignal(SIGNAL)
    earlier.firstSeenAt = new Date(Date.now() - 97 * 60_000).toISOString()
    earlier.dissemination.telegramPaidSentAt = new Date(Date.now() - 97 * 60_000).toISOString()
    earlier.dissemination.xPostedAt = new Date(Date.now() - 97 * 60_000).toISOString()
    earlier.dissemination.telegramFreeSentAt = new Date(Date.now() - 7 * 60_000).toISOString()

    const fresh = newStoredSignal({ ...SIGNAL, signalId: 'sig_fresh' })
    fresh.firstSeenAt = new Date(Date.now() - 60_000).toISOString()

    const { store } = mockStore([earlier, fresh])
    const { client } = mockTelegram()
    const tweets: string[] = []

    const result = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, {
      xClient: { postTweet: async (t) => (tweets.push(t), 'tw') },
    })

    expect(result.xSent).toBe(1)
    expect(result.xSkipped).toBe(0)
    expect(tweets).toHaveLength(1)
  })

  it('skips X for a stale in-game signal instead of tweeting after the window closed', async () => {
    // SIGNAL's earliest closeTime (Polymarket kickoff) is 2026-12-04T01:15:00Z — already past.
    const stored = newStoredSignal(SIGNAL)
    stored.firstSeenAt = new Date(Date.now() - 40 * 60_000).toISOString()
    stored.dissemination.telegramPaidSentAt = new Date(Date.now() - 40 * 60_000).toISOString()

    const { store } = mockStore([stored])
    const { client } = mockTelegram()
    const tweets: string[] = []
    const extras = { xClient: { postTweet: async (t: string) => (tweets.push(t), 'tw') } }

    const first = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, extras)
    expect(first).toEqual({ paidSent: 0, freeSent: 1, xSent: 0, xSkipped: 1, pending: 1 })
    expect(tweets).toHaveLength(0)
    expect(stored.dissemination.xSkippedAt).toBeTruthy()

    const second = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, extras)
    expect(second).toEqual({ paidSent: 0, freeSent: 0, xSent: 0, xSkipped: 0, pending: 0 })
  })
})
