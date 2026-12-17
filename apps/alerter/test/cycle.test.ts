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
const OPEN_MARKET_READER = { getMarket: async () => ({ status: 'open', close_time: '2026-12-06T01:15:00Z' }) }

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
      marketReader: OPEN_MARKET_READER,
    })

    expect(result).toEqual({ paidSent: 1, freeSent: 0, xSent: 1, xSkipped: 0, xRecapsSent: 0, pending: 1 })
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
    expect(result).toEqual({ paidSent: 0, freeSent: 1, xSent: 0, xSkipped: 0, xRecapsSent: 0, pending: 1 })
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
      marketReader: OPEN_MARKET_READER,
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
      marketReader: OPEN_MARKET_READER,
    })
    expect(suppressed).toEqual({ paidSent: 0, freeSent: 0, xSent: 0, xSkipped: 1, xRecapsSent: 0, pending: 1 })
    expect(sent).toHaveLength(0)
    expect(tweets).toHaveLength(0)

    // Backdate the previous alert beyond the cooldown -> Telegram goes out, X stays skipped (already marked).
    alerted.dissemination.telegramPaidSentAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    alerted.dissemination.telegramFreeSentAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    alerted.dissemination.xPostedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    const allowed = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, {
      xClient: { postTweet: async (t) => (tweets.push(t), 'tw') },
      marketReader: OPEN_MARKET_READER,
    })
    expect(allowed.paidSent).toBe(1)
    expect(allowed.xSent).toBe(0)
    expect(allowed.xSkipped).toBe(0)
    expect(tweets).toHaveLength(0)
  })

  it('a delayed free-tier send does not mute an instant X receipt for a new game', async () => {
    const earlier = newStoredSignal(SIGNAL)
    earlier.firstSeenAt = new Date(Date.now() - 97 * 60_000).toISOString()
    earlier.dissemination.telegramPaidSentAt = new Date(Date.now() - 97 * 60_000).toISOString()
    earlier.dissemination.xPostedAt = new Date(Date.now() - 97 * 60_000).toISOString()
    earlier.dissemination.telegramFreeSentAt = new Date(Date.now() - 7 * 60_000).toISOString()

    const fresh = newStoredSignal({
      ...SIGNAL,
      signalId: 'sig_fresh',
      eventKey: 'NFL-BUF-MIA-2026-12-06',
      pair: {
        ...SIGNAL.pair,
        eventKey: 'NFL-BUF-MIA-2026-12-06',
        quotes: SIGNAL.pair.quotes.map((q) => ({ ...q, closeTime: new Date(Date.now() + 3 * 60 * 60_000).toISOString() })),
      },
    })
    fresh.firstSeenAt = new Date(Date.now() - 60_000).toISOString()

    const { store } = mockStore([earlier, fresh])
    const { client } = mockTelegram()
    const tweets: string[] = []

    const result = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, {
      xClient: { postTweet: async (t) => (tweets.push(t), 'tw') },
      marketReader: OPEN_MARKET_READER,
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
    const extras = {
      xClient: { postTweet: async (t: string) => (tweets.push(t), 'tw') },
      marketReader: OPEN_MARKET_READER,
    }

    const first = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, extras)
    expect(first).toEqual({ paidSent: 0, freeSent: 1, xSent: 0, xSkipped: 1, xRecapsSent: 0, pending: 1 })
    expect(tweets).toHaveLength(0)
    expect(stored.dissemination.xSkippedAt).toBeTruthy()

    const second = await runAlertCycle(store, client, { ...CONFIG, alertCooldownMs: 60 * 60_000 }, extras)
    expect(second).toEqual({ paidSent: 0, freeSent: 0, xSent: 0, xSkipped: 0, xRecapsSent: 0, pending: 0 })
  })

  it('tweets only the earliest signal per game across K×PM-Intl and K×PM-US pairs in the same cycle', async () => {
    const futureTip = new Date(Date.now() + 2 * 60 * 60_000).toISOString()
    const mkGameSignal = (id: string, eventKey: string, minutesAgo: number): StoredSignal => {
      const s = newStoredSignal({
        ...SIGNAL,
        signalId: id,
        eventKey,
        pair: {
          ...SIGNAL.pair,
          eventKey,
          quotes: [
            { ...SIGNAL.pair.quotes[0]!, marketId: `KX-${eventKey}`, closeTime: futureTip },
            { ...SIGNAL.pair.quotes[1]!, closeTime: futureTip },
          ],
        },
      })
      s.firstSeenAt = new Date(Date.now() - minutesAgo * 60_000).toISOString()
      return s
    }
    // Listed newest-first in storage; cycle sorts by firstSeenAt so the 5-min-ago PM-Intl leg wins.
    const usLeg = mkGameSignal('sig_us', 'NBA-LAL-MIN-2026-12-16-K-US', 1)
    const intlLeg = mkGameSignal('sig_intl', 'NBA-LAL-MIN-2026-12-16', 5)
    const { store } = mockStore([usLeg, intlLeg])
    const { client } = mockTelegram()
    const tweets: string[] = []

    const result = await runAlertCycle(store, client, CONFIG, {
      xClient: { postTweet: async (t) => (tweets.push(t), 'tw') },
      marketReader: OPEN_MARKET_READER,
    })

    expect(result.xSent).toBe(1)
    expect(result.xSkipped).toBe(1)
    expect(tweets).toHaveLength(1)
    expect(tweets[0]).toContain('NBA-LAL-MIN-2026-12-16')
    expect(intlLeg.dissemination.xPostedAt).toBeTruthy()
    expect(usLeg.dissemination.xPostedAt).toBeNull()
    expect(usLeg.dissemination.xSkippedAt).toBeTruthy()
  })

  it('posts exactly one final recap tweet once a tweeted game settles, and marks all receipts', async () => {
    const tip = new Date(Date.now() - 2 * 60 * 60_000).toISOString()
    const mkSettled = (id: string, eventKey: string, edgeAsk: number): StoredSignal => {
      const s = newStoredSignal({
        ...SIGNAL,
        signalId: id,
        eventKey,
        direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket_us', cheapYesAsk: edgeAsk, expensiveNoAsk: 0.3 },
        pair: {
          ...SIGNAL.pair,
          eventKey,
          quotes: [
            { ...SIGNAL.pair.quotes[0]!, marketId: `KX-${eventKey}`, closeTime: tip },
            { ...SIGNAL.pair.quotes[1]!, venue: 'polymarket_us', closeTime: tip },
          ],
        },
      })
      s.firstSeenAt = tip
      s.dissemination.xPostedAt = tip
      s.dissemination.xSkippedAt = id === 'sig_r2' ? tip : null
      return s
    }
    const a = mkSettled('sig_r1', 'NBA-AAA-BBB-2099-01-01-K-US', 0.55)
    const b = mkSettled('sig_r2', 'NBA-AAA-BBB-2099-01-01-K-US', 0.33)
    const { store } = mockStore([a, b])
    const { client } = mockTelegram()
    const tweets: string[] = []
    const extras = {
      xClient: { postTweet: async (t: string) => (tweets.push(t), 'tw') },
      logUrl: 'https://spreadradar.ailabs.it.com',
      marketReader: { getMarket: async () => ({ status: 'finalized', result: 'yes', close_time: new Date().toISOString() }) },
    }

    const first = await runAlertCycle(store, client, CONFIG, extras)
    expect(first.xRecapsSent).toBe(1)
    expect(tweets).toHaveLength(1)
    expect(tweets[0]).toContain('🏁 NBA-AAA-BBB-2099-01-01 — final receipts')
    expect(tweets[0]).toContain('2 cross-venue edges logged')
    expect(tweets[0]).toContain('Every one paid $1.00 at settlement.')
    expect(a.dissemination.xRecapPostedAt).toBeTruthy()
    expect(b.dissemination.xRecapPostedAt).toBeTruthy()

    const second = await runAlertCycle(store, client, CONFIG, extras)
    expect(second.xRecapsSent).toBe(0)
    expect(tweets).toHaveLength(1)
  })

  it('does not retroactively recap old games (>12h past kickoff) on first deploy', async () => {
    const old = newStoredSignal(SIGNAL)
    old.firstSeenAt = '2026-12-03T01:00:00.000Z'
    old.dissemination.xPostedAt = '2026-12-03T01:00:00.000Z'
    old.dissemination.telegramPaidSentAt = '2026-12-03T01:00:00.000Z'
    old.dissemination.telegramFreeSentAt = '2026-12-03T01:30:00.000Z'
    const { store } = mockStore([old])
    const { client } = mockTelegram()
    const tweets: string[] = []

    const result = await runAlertCycle(store, client, CONFIG, {
      xClient: { postTweet: async (t) => (tweets.push(t), 'tw') },
      marketReader: { getMarket: async () => ({ status: 'finalized', result: 'yes', close_time: '2026-12-03T04:00:00Z' }) },
    })
    expect(result.xRecapsSent).toBe(0)
    expect(tweets).toHaveLength(0)
  })
})
