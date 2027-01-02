import { describe, expect, it } from 'vitest'
import { CURATED_US_PAIRS } from '@spreadradar/domain'
import {
  complementPreviewOrder,
  createMicroArbSession,
  handsOffLivePhrase,
  isHandsOffLiveConfirmation,
  localDateIso,
  microArbPairClosesAt,
  selectSessionPairs,
  type MicroArbSessionDeps,
} from '../src/micro-arb/session.js'
import type { MicroArbAttemptResult, MicroArbSessionState } from '../src/micro-arb/live.js'
import type { TradeNotifyEvent } from '../src/micro-arb/notify.js'

// The CURRENT active daily ladder — self-updating so these tests never need a daily repin
// (lesson from the 2026-12-24 morning ritual: pinning pairA/pairB to a calendar date breaks
// the suite the moment that ladder retires).
const pairA = CURATED_US_PAIRS.find((e) => e.eventKey.startsWith('CRYPTO-BTC-ABOVE') && e.active)!
const pairB = CURATED_US_PAIRS.find((e) => e.eventKey.startsWith('CRYPTO-BTC-RANGE') && e.active)!
const LADDER_MM_DD = pairA.eventKey.match(/-(\d{2}-\d{2})-K-US$/)![1]!
const LADDER_DATE = `2026-${LADDER_MM_DD}`
const LADDER_CLOSE_MS = Date.parse(microArbPairClosesAt(pairA))
const SEA_PHI = CURATED_US_PAIRS.find((e) => e.eventKey === 'NFL-SEA-PHI-2026-12-19-K-US')!

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Lets the session's async attempt/preview handlers run to completion. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

interface HarnessOptions {
  live?: boolean
  maxAttempts?: number
  /** v0.91: per-ladder attempt budget. Undefined = session default (min(3, maxAttempts)). */
  maxAttemptsPerLadder?: number
  /** Pin the session clock (ms epoch). Defaults to one hour before the 12-23 daily close. */
  startNowMs?: number
  liveState?: MicroArbSessionState
  execute?: MicroArbSessionDeps['execute']
  afterAttempt?: MicroArbSessionDeps['afterAttempt']
  previewOrder?: MicroArbSessionDeps['previewOrder']
  feedsUp?: MicroArbSessionDeps['feedsUp']
  /** v0.94 balance tilt config (absent = gate off, exact v0.93 behavior). */
  tilt?: { imbalanceRatio: number; reserveMult: number }
  /** v0.96 fast-tape gate threshold in cents/10s (absent = off). */
  maxVelocityCentsPer10s?: number
  /** v0.97 minimum time-to-expiry in minutes (absent = off). */
  minMinutesToClose?: number
  /** Maker-completion thresholds so a plan qualifies as maker-eligible. */
  makerCompletion?: { minGrossEdgePct: number; minWorstCaseNetEdgePct: number }
  /** v1.00: PM depth gate factor (absent = off). */
  pmDepthFactor?: number
  /** v1.00: maker-side depth gate factor (absent = off). */
  makerDepthFactor?: number
  /** v1.00: convert depth-gate misses into smaller tickets. */
  sizeToDepth?: boolean
  /** v1.00: absolute spend floor for a sized-down ticket. */
  minTicketNotionalUsd?: number
}

function harness(options: HarnessOptions = {}) {
  const { live = false, maxAttempts = 1, maxAttemptsPerLadder, tilt, maxVelocityCentsPer10s, minMinutesToClose, makerCompletion, pmDepthFactor, makerDepthFactor, sizeToDepth, minTicketNotionalUsd, ...deps } = options
  let now = options.startNowMs ?? LADDER_CLOSE_MS - 3_600_000 // one hour before the active ladder closes
  const lines: string[] = []
  const errors: string[] = []
  const logs: Array<Record<string, unknown>> = []
  const session = createMicroArbSession({
    pairs: [pairA, pairB],
    config: {
      clipUsd: 5,
      priceProtectionCents: 1,
      pmFeeProfile: 'api_standard',
      cooldownMs: 15_000,
      live,
      maxAttempts,
      maxAttemptsPerLadder,
      tilt,
      maxVelocityCentsPer10s,
      minMinutesToClose,
      makerCompletion,
      pmDepthFactor,
      makerDepthFactor,
      sizeToDepth,
      minTicketNotionalUsd,
    },
    log: (obj) => logs.push(obj),
    emit: (line) => lines.push(line),
    emitError: (line) => errors.push(line),
    nowMs: () => now,
    ...deps,
  })
  session.setPmShortCapacityUsd(9.05)
  const iso = (): string => new Date(now).toISOString()
  return {
    session,
    lines,
    errors,
    logs,
    advance: (ms: number): void => {
      now += ms
    },
    kalshi: (pair: typeof pairA, yesBid: number, yesAsk: number, kalshiAgeMs = 0): void => {
      session.onKalshiBook({
        ticker: pair.kalshiTicker!,
        top: { yesBid, yesAsk, yesBidSize: 1000, yesAskSize: 150 },
        recvTs: new Date(now - kalshiAgeMs).toISOString(),
      })
    },
    pmUs: (pair: typeof pairA, bid: number, ask: number, bidQty = 224, askQty = 3): void => {
      session.onPmUsMessage(
        {
          marketData: {
            marketSlug: pair.polymarketUsSlug,
            state: 'MARKET_STATE_OPEN',
            bids: [{ px: { value: bid.toFixed(4), currency: 'USD' }, qty: String(bidQty) }],
            offers: [{ px: { value: ask.toFixed(4), currency: 'USD' }, qty: String(askQty) }],
          },
        },
        iso(),
      )
    },
  }
}

/** Kalshi YES 0.80/0.81 against PM US YES 0.85/0.88: buy YES on Kalshi, buy NO on PM US for 0.96. */
function gapA(h: ReturnType<typeof harness>): void {
  h.kalshi(pairA, 0.8, 0.81)
  h.pmUs(pairA, 0.85, 0.88)
}

/** Aligned books: 0.41 + 0.59 = 1.00, nothing to take. */
function flatB(h: ReturnType<typeof harness>): void {
  h.kalshi(pairB, 0.4, 0.41)
  h.pmUs(pairB, 0.41, 0.42)
}

/** Kalshi YES 0.30/0.31 against PM US YES 0.72/0.75: 0.31 + 0.28 = 0.59 gross cost. */
function gapB(h: ReturnType<typeof harness>): void {
  h.kalshi(pairB, 0.3, 0.31)
  h.pmUs(pairB, 0.72, 0.75)
}

const hedged = (pnl: number): MicroArbAttemptResult => ({
  outcome: 'hedged',
  attemptId: 'attempt-1',
  hedgedContracts: 6,
  residualContracts: 0,
  attemptPnlUsd: pnl,
})

describe('createMicroArbSession — routing', () => {
  it('tickets only the strike whose books have gapped and labels the ticket with that strike', () => {
    const h = harness()
    gapA(h)
    flatB(h)
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toContain('SHADOW ARB #1')
    expect(h.lines[0]).toContain(pairA.eventKey)
    expect(h.lines[0]).toContain('YES_KALSHI__NO_PMUS · 6 pairs · detection 2.04% net (PM US fee api_standard)')
    const stats = h.session.stats()
    // One evaluation per book update that arrives after both venues have quoted the strike.
    expect(stats).toMatchObject({ updates: 2, tickets: 1, previews: 0, pmShortCapacityUsd: 9.05 })
    expect(stats.pairs.map((p) => [p.eventKey, p.tickets])).toEqual([
      [pairA.eventKey, 1],
      [pairB.eventKey, 0],
    ])
    expect(stats.pairs[0]!.bestEdgeSeen).toBeCloseTo(0.04, 6)
    expect(h.logs.map((l) => l.kind)).toEqual(['shadow_ticket'])
  })

  it('ignores books for markets it was not started with', () => {
    const h = harness()
    h.session.onKalshiBook({
      ticker: 'KXBTCD-26DEC2117-T46999.99',
      top: { yesBid: 0.5, yesAsk: 0.51, yesBidSize: 10, yesAskSize: 10 },
      recvTs: new Date().toISOString(),
    })
    h.session.onPmUsMessage(
      { marketData: { marketSlug: 'cpc-btc-above-day-2026-12-21-47000', state: 'MARKET_STATE_OPEN' } },
      new Date().toISOString(),
    )
    expect(h.session.stats().updates).toBe(0)
    expect(h.lines).toHaveLength(0)
  })

  it('waits for both venues before evaluating a strike', () => {
    const h = harness()
    h.kalshi(pairA, 0.8, 0.81)
    expect(h.session.stats().updates).toBe(0)
    h.pmUs(pairA, 0.85, 0.88)
    expect(h.session.stats()).toMatchObject({ updates: 1, tickets: 1 })
    h.kalshi(pairA, 0.8, 0.81)
    // Evaluated again, but the strike's 15 s cooldown is still running from the first ticket.
    expect(h.session.stats()).toMatchObject({ updates: 2, tickets: 1 })
  })

  it('does not act on a Kalshi top older than two seconds', () => {
    const h = harness()
    h.kalshi(pairA, 0.8, 0.81, 2_001)
    h.pmUs(pairA, 0.85, 0.88)
    expect(h.session.stats()).toMatchObject({ updates: 1, tickets: 0 })
  })

  it('evaluates nothing while a price feed is down, then carries on', () => {
    let up = true
    const h = harness({ feedsUp: () => up })
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    h.advance(15_000)
    up = false
    gapA(h)
    expect(h.session.stats()).toMatchObject({ updates: 1, tickets: 1 })
    up = true
    gapA(h)
    // Both of the strike's book updates are evaluated again; the first is the ticket.
    expect(h.session.stats()).toMatchObject({ updates: 3, tickets: 2 })
  })

  it("forgets a venue's prices when its feed reconnects, until that venue quotes again", () => {
    const h = harness()
    gapA(h)
    h.advance(15_000)
    // PM US dropped and came back: a fresh Kalshi tick must not be checked against the old PM US book.
    h.session.clearPmUsQuotes()
    h.kalshi(pairA, 0.8, 0.81)
    expect(h.session.stats()).toMatchObject({ updates: 1, tickets: 1 })
    h.pmUs(pairA, 0.85, 0.88)
    expect(h.session.stats()).toMatchObject({ updates: 2, tickets: 2 })
    // Same for a Kalshi reconnect: PM US ticks alone are not evaluated either.
    h.advance(15_000)
    h.session.clearKalshiBooks()
    h.pmUs(pairA, 0.85, 0.88)
    expect(h.session.stats()).toMatchObject({ updates: 2, tickets: 2 })
    h.kalshi(pairA, 0.8, 0.81)
    expect(h.session.stats()).toMatchObject({ updates: 3, tickets: 3 })
  })
})

describe('createMicroArbSession — shadow', () => {
  it('issues one ticket per strike per cooldown, then another once the cooldown has passed', () => {
    const h = harness()
    gapA(h)
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    h.advance(15_000)
    gapA(h)
    expect(h.session.stats().tickets).toBe(2)
    expect(h.lines[1]).toContain('SHADOW ARB #2')
  })

  it('asks Polymarket US to check the order and its mirror, and never executes anything', async () => {
    const orders: Array<{ marketSlug: string; intent: string; price: string }> = []
    const h = harness({
      previewOrder: async (order) => {
        orders.push({ marketSlug: order.marketSlug, intent: order.intent, price: order.price.value })
        return { order: { state: 'ORDER_STATE_PENDING_NEW', marketMetadata: { outcome: 'No' } } }
      },
    })
    gapA(h)
    expect(orders).toHaveLength(2)
    expect(orders[0]).toMatchObject({ marketSlug: pairA.polymarketUsSlug, intent: 'ORDER_INTENT_BUY_SHORT', price: '0.8500' })
    expect(orders[1]).toMatchObject({ marketSlug: pairA.polymarketUsSlug, intent: 'ORDER_INTENT_BUY_LONG', price: '0.1500' })
    await flush()
    expect(h.session.stats()).toMatchObject({ tickets: 1, previews: 1 })
    expect(h.lines[1]).toContain('PM US non-executing preview accepted')
    expect(h.logs.map((l) => l.kind)).toEqual(['shadow_ticket', 'pm_us_preview'])
  })

  it('reports a refused preview without stopping the watch', async () => {
    const h = harness({ previewOrder: async () => { throw new Error('preview rejected by venue') } })
    gapA(h)
    await flush()
    expect(h.errors[0]).toContain('PM US preview rejected: preview rejected by venue')
    expect(h.session.stats()).toMatchObject({ tickets: 1, previews: 0 })
    expect(h.logs.at(-1)).toMatchObject({ kind: 'pm_us_preview_error' })
  })
})

describe('createMicroArbSession — live gating', () => {
  it('runs one attempt for the gapped strike and blocks every other strike until it finishes', async () => {
    const gate = deferred<MicroArbAttemptResult>()
    const calls: Array<{ eventKey: string; contracts: number }> = []
    const liveState: MicroArbSessionState = { attemptsUsed: 0, realizedPnlUsd: 0, halted: false }
    let afterAttemptCalls = 0
    const h = harness({
      live: true,
      maxAttempts: 3,
      liveState,
      execute: async (plan, eventKey) => {
        calls.push({ eventKey, contracts: plan.contracts })
        return gate.promise
      },
      afterAttempt: async () => {
        afterAttemptCalls += 1
      },
    })
    gapA(h)
    expect(calls).toEqual([{ eventKey: pairA.eventKey, contracts: 6 }])
    expect(h.lines[0]).toContain('LIVE SIGNAL #1')
    expect(h.session.isLiveInFlight()).toBe(true)

    // A second strike gaps while the first attempt is still working: no order may go out.
    gapB(h)
    expect(calls).toHaveLength(1)
    expect(h.lines.filter((l) => l.includes('LIVE SIGNAL'))).toHaveLength(1)

    liveState.attemptsUsed = 1
    liveState.realizedPnlUsd = 0.11
    gate.resolve(hedged(0.11))
    await flush()
    expect(afterAttemptCalls).toBe(1)
    expect(h.session.isLiveInFlight()).toBe(false)
    expect(h.session.isStopRequested()).toBe(false)
    expect(h.lines[1]).toContain('✅ Live result: hedged · hedged=6ct · residual=0ct · P&L=$0.1100')

    // The blocked strike is free to act now that the first attempt has settled.
    gapB(h)
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual({ eventKey: pairB.eventKey, contracts: expect.any(Number) })
  })

  it('keeps the attempt in flight until balances have been re-read after an attempt', async () => {
    const refresh = deferred<void>()
    const h = harness({
      live: true,
      liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
      execute: async () => hedged(0.05),
      afterAttempt: () => refresh.promise,
    })
    gapA(h)
    await flush()
    expect(h.session.isLiveInFlight()).toBe(true)
    h.advance(15_000)
    gapA(h)
    expect(h.lines.filter((l) => l.includes('LIVE SIGNAL'))).toHaveLength(1)
    refresh.resolve()
    await flush()
    expect(h.session.isLiveInFlight()).toBe(false)
  })

  it('stops the session once the shared attempt limit is used, across strikes', async () => {
    const liveState: MicroArbSessionState = { attemptsUsed: 0, realizedPnlUsd: 0, halted: false }
    let calls = 0
    const h = harness({
      live: true,
      maxAttempts: 1,
      liveState,
      execute: async () => {
        calls += 1
        liveState.attemptsUsed += 1
        return hedged(0.11)
      },
    })
    gapA(h)
    await flush()
    expect(calls).toBe(1)
    expect(h.session.isStopRequested()).toBe(true)
    h.advance(60_000)
    gapA(h)
    gapB(h)
    expect(calls).toBe(1)
  })

  it('stops the session when the executor reports a halt, even with attempts left', async () => {
    const liveState: MicroArbSessionState = { attemptsUsed: 0, realizedPnlUsd: 0, halted: false }
    const h = harness({
      live: true,
      maxAttempts: 3,
      liveState,
      execute: async () => {
        liveState.attemptsUsed = 1
        liveState.halted = true
        liveState.haltReason = 'unwind incomplete'
        return { outcome: 'manual_intervention_required', attemptId: 'a', hedgedContracts: 0, residualContracts: 6, attemptPnlUsd: -0.2 }
      },
    })
    gapA(h)
    await flush()
    expect(h.session.isStopRequested()).toBe(true)
    expect(h.lines[1]).toContain('⚠️ Live result: manual_intervention_required')
  })

  it('halts the whole session when an attempt throws', async () => {
    const liveState: MicroArbSessionState = { attemptsUsed: 0, realizedPnlUsd: 0, halted: false }
    let calls = 0
    const h = harness({
      live: true,
      maxAttempts: 3,
      liveState,
      execute: async () => {
        calls += 1
        throw new Error('venue timeout')
      },
    })
    gapA(h)
    await flush()
    expect(liveState).toMatchObject({ halted: true, haltReason: 'venue timeout' })
    expect(h.session.isStopRequested()).toBe(true)
    expect(h.session.isLiveInFlight()).toBe(false)
    expect(h.errors[0]).toContain('Live attempt threw — session halted: venue timeout')
    expect(h.logs.at(-1)).toMatchObject({ kind: 'live_error', eventKey: pairA.eventKey })
    h.advance(60_000)
    gapB(h)
    expect(calls).toBe(1)
  })

  it('pauses every strike for 45 seconds after the executor refuses an attempt', async () => {
    let calls = 0
    const h = harness({
      live: true,
      maxAttempts: 3,
      liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
      execute: async () => {
        calls += 1
        return { outcome: 'rejected', reason: 'insufficient Kalshi balance' }
      },
    })
    gapA(h)
    await flush()
    expect(h.lines[1]).toContain('⏭ Live attempt skipped: insufficient Kalshi balance')
    expect(h.session.isStopRequested()).toBe(false)
    h.advance(20_000)
    gapA(h)
    gapB(h)
    expect(calls).toBe(1)
    h.advance(25_000)
    gapB(h)
    expect(calls).toBe(2)
  })

  it('still refreshes balances and releases the gate when the post-attempt refresh fails', async () => {
    const h = harness({
      live: true,
      liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
      execute: async () => hedged(0.11),
      afterAttempt: async () => {
        throw new Error('balances endpoint down')
      },
    })
    gapA(h)
    await flush()
    expect(h.session.isLiveInFlight()).toBe(false)
    expect(h.errors[0]).toContain('Post-attempt balance refresh failed: balances endpoint down')
  })

  it('refuses to start a live session without its shared state or its executor', () => {
    const base = {
      pairs: [pairA],
      log: (): void => {},
      config: { clipUsd: 5, priceProtectionCents: 1, pmFeeProfile: 'api_standard' as const, cooldownMs: 15_000, live: true, maxAttempts: 1 },
    }
    expect(() => createMicroArbSession(base)).toThrow(/needs liveState and execute/)
    expect(() =>
      createMicroArbSession({ ...base, liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false } }),
    ).toThrow(/needs liveState and execute/)
    expect(() =>
      createMicroArbSession({
        ...base,
        liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
        execute: async () => ({ outcome: 'rejected', reason: 'x' }),
        config: { ...base.config, maxAttempts: 7 },
      }),
    ).toThrow(/maxAttempts must be an integer in 1\.\.6/)
    expect(() => createMicroArbSession({ ...base, pairs: [] })).toThrow(/at least one pair/)
  })
})

describe('createMicroArbSession — per-ladder attempt budgets (v0.91)', () => {
  it('caps one ladder at min(3, maxAttempts) attempts by default while other ladders still trade', async () => {
    const calls: string[] = []
    const h = harness({
      live: true,
      maxAttempts: 6,
      liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
      execute: async (_plan, eventKey) => {
        calls.push(eventKey)
        return hedged(0.05)
      },
    })
    // Three qualifying plans on pairA's ladder: all ticket (default per-ladder cap is 3).
    for (let i = 0; i < 3; i++) {
      gapA(h)
      await flush()
      h.advance(16_000)
    }
    expect(calls).toEqual([pairA.eventKey, pairA.eventKey, pairA.eventKey])
    // Fourth plan on the SAME ladder: rejected loudly, no order.
    gapA(h)
    await flush()
    expect(calls).toHaveLength(3)
    const reject = h.logs.find((l) => l.kind === 'ladder_budget_reject')
    expect(reject).toMatchObject({
      eventKey: pairA.eventKey,
      ladderKey: pairA.eventKey, // daily keys are their own ladder
      attemptsUsedOnLadder: 3,
      perLadderCap: 3,
    })
    expect(h.session.stats().ladderBudgetRejects).toBeGreaterThanOrEqual(1)
    // A different ladder is unaffected: pairB still tickets.
    gapB(h)
    await flush()
    expect(calls).toHaveLength(4)
    expect(calls[3]).toBe(pairB.eventKey)
  })

  it('honors an explicit maxAttemptsPerLadder below the default', async () => {
    const calls: string[] = []
    const h = harness({
      live: true,
      maxAttempts: 6,
      maxAttemptsPerLadder: 2,
      liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
      execute: async (_plan, eventKey) => {
        calls.push(eventKey)
        return hedged(0.05)
      },
    })
    for (let i = 0; i < 2; i++) {
      gapA(h)
      await flush()
      h.advance(16_000)
    }
    expect(calls).toHaveLength(2)
    gapA(h)
    await flush()
    expect(calls).toHaveLength(2)
    expect(h.logs.filter((l) => l.kind === 'ladder_budget_reject')).not.toHaveLength(0)
  })

  it('refuses a per-ladder cap above the session maxAttempts', () => {
    expect(() =>
      harness({
        live: true,
        maxAttempts: 3,
        maxAttemptsPerLadder: 4,
        liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
        execute: async () => hedged(0),
      }),
    ).toThrow(/maxAttemptsPerLadder must be an integer in 1\.\.maxAttempts/)
  })
})

describe('ladderKeyOf', () => {
  it('strips the strike suffix from an hourly Kalshi ticker', async () => {
    const { ladderKeyOf } = await import('../src/micro-arb/session.js')
    expect(ladderKeyOf('KXBTCD-26DEC2622-T49199.99')).toBe('KXBTCD-26DEC2622')
    expect(ladderKeyOf('KXBTCD-26DEC2700-T49299.99')).toBe('KXBTCD-26DEC2700')
  })

  it('leaves daily-style eventKeys as their own ladder', async () => {
    const { ladderKeyOf } = await import('../src/micro-arb/session.js')
    expect(ladderKeyOf('CRYPTO-BTC-ABOVE-49000-12-26-K-US')).toBe('CRYPTO-BTC-ABOVE-49000-12-26-K-US')
  })
})

describe('complementPreviewOrder', () => {
  it('mirrors the side and reflects the YES-side price', () => {
    expect(
      complementPreviewOrder({
        marketSlug: 'cpc-btc-above-day-2026-12-21-46500',
        type: 'ORDER_TYPE_LIMIT',
        price: { value: '0.8500', currency: 'USD' },
        quantity: 6,
        tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL',
        intent: 'ORDER_INTENT_BUY_SHORT',
      }),
    ).toMatchObject({ intent: 'ORDER_INTENT_BUY_LONG', price: { value: '0.1500', currency: 'USD' }, quantity: 6 })
    expect(
      complementPreviewOrder({
        marketSlug: 'cpc-btc-above-day-2026-12-21-46500',
        type: 'ORDER_TYPE_LIMIT',
        price: { value: '0.1800', currency: 'USD' },
        quantity: 6,
        tif: 'TIME_IN_FORCE_IMMEDIATE_OR_CANCEL',
        intent: 'ORDER_INTENT_BUY_LONG',
      }),
    ).toMatchObject({ intent: 'ORDER_INTENT_BUY_SHORT', price: { value: '0.8200' } })
  })
})

describe('selectSessionPairs', () => {
  // Before EVERY picked pair's close: the active ladder set can include an hourly whose close
  // precedes the daily's, so "1h before the daily" can already be past an hourly close.
  const beforeSettlement = new Date(LADDER_CLOSE_MS - 3 * 3_600_000)

  it('picks every active strike of the ladder that settles on the given day', () => {
    const picked = selectSessionPairs({ ladderDate: LADDER_DATE }, { live: true, now: beforeSettlement })
    const expected = CURATED_US_PAIRS.filter((e) => e.active && e.eventKey.endsWith(`-${LADDER_MM_DD}-K-US`))
    expect(picked).toHaveLength(expected.length)
    expect(new Set(picked.map((e) => e.eventKey)).size).toBe(expected.length)
    const keyRe = new RegExp(`^CRYPTO-BTC-(ABOVE|RANGE)(-HR\\d+)?-\\d+-${LADDER_MM_DD}-K-US$`)
    for (const entry of picked) {
      expect(entry.eventKey).toMatch(keyRe)
      expect(entry.active).toBe(true)
    }
    expect(picked.map((e) => e.eventKey)).toEqual(expected.map((e) => e.eventKey))
  })

  it('refuses the ladder once its settlement time has passed, or when its strikes are retired', () => {
    // Flags are still `active` at the settlement instant; the settlement time itself closes the pair.
    const closesAt = microArbPairClosesAt(pairA)
    expect(() => selectSessionPairs({ ladderDate: LADDER_DATE }, { live: true, now: new Date(LADDER_CLOSE_MS) })).toThrow(
      new RegExp(`closed at ${closesAt} — nothing left to arbitrage`),
    )
    // A day whose strikes were flagged off after settling has nothing to pick at any time.
    expect(() => selectSessionPairs({ ladderDate: '2026-12-21' }, { live: false, now: new Date('2026-12-21T21:00:00Z') })).toThrow(
      /No active BTC ladder pairs settle on 2026-12-21/,
    )
  })

  it('selects only the requested underlying', () => {
    const ethPair = { ...pairA, eventKey: pairA.eventKey.replace('CRYPTO-BTC-', 'CRYPTO-ETH-') }
    const picked = selectSessionPairs(
      { ladderDate: LADDER_DATE, underlying: 'ETH' },
      { live: false, now: beforeSettlement, pairs: [pairA, ethPair] },
    )
    expect(picked).toEqual([ethPair])
    expect(() => selectSessionPairs({ ladderDate: LADDER_DATE }, { live: false, now: beforeSettlement, pairs: [ethPair] })).toThrow(/No active BTC/)
    expect(() => selectSessionPairs({ ladderDate: LADDER_DATE, underlying: 'ETH' }, { live: true, now: beforeSettlement, pairs: [ethPair] })).toThrow(/TRADER_ALLOW_ETH_LIVE=1/)
    expect(selectSessionPairs({ ladderDate: LADDER_DATE, underlying: 'ETH' }, { live: true, now: beforeSettlement, pairs: [ethPair], allowEthLive: true })).toEqual([ethPair])
  })

  it('keeps explicit keys in order, splitting comma lists and dropping repeats', () => {
    const picked = selectSessionPairs(
      { eventKeys: [`${pairB.eventKey}, ${pairA.eventKey}`, pairB.eventKey] },
      { live: false, now: beforeSettlement },
    )
    expect(picked.map((e) => e.eventKey)).toEqual([pairB.eventKey, pairA.eventKey])
  })

  it('refuses unknown, retired and closed pairs', () => {
    expect(() => selectSessionPairs({ eventKeys: ['NO-SUCH-PAIR'] }, { live: false, now: beforeSettlement })).toThrow(/Unknown US pair/)
    expect(() => selectSessionPairs({ eventKeys: [SEA_PHI.eventKey] }, { live: false, now: beforeSettlement })).toThrow(/retired/)
    expect(() => selectSessionPairs({ eventKeys: [pairA.eventKey] }, { live: false, now: new Date(LADDER_CLOSE_MS) })).toThrow(
      new RegExp(`closed at ${microArbPairClosesAt(pairA)}`),
    )
    expect(() => selectSessionPairs({}, { live: false, now: beforeSettlement })).toThrow(/--event <eventKey>/)
    expect(() => selectSessionPairs({ ladderDate: 'tomorrow' }, { live: false, now: beforeSettlement })).toThrow(/YYYY-MM-DD/)
  })

  it('refuses sports pairs for a live session unless armed, and allows them in shadow', () => {
    const liveSports = { ...SEA_PHI, active: true, closeTime: '2027-01-19T22:00:00Z' }
    const pairs = [...CURATED_US_PAIRS.filter((e) => e.eventKey !== SEA_PHI.eventKey), liveSports]
    // Default (unarmed) live session still refuses — operator decision 2026-12-29 lifted the
    // non-sports constraint, but each sports window must arm explicitly.
    expect(() => selectSessionPairs({ eventKeys: [SEA_PHI.eventKey] }, { live: true, now: beforeSettlement, pairs })).toThrow(
      /Live sports pair 'NFL-SEA-PHI-2026-12-19-K-US' requires TRADER_ALLOW_SPORTS_LIVE=1/,
    )
    // Armed session (explicit opt-in) passes the gate like any other audited pair.
    expect(selectSessionPairs({ eventKeys: [SEA_PHI.eventKey] }, { live: true, now: beforeSettlement, pairs, allowSportsLive: true })).toEqual([liveSports])
    expect(selectSessionPairs({ eventKeys: [SEA_PHI.eventKey] }, { live: false, now: beforeSettlement, pairs })).toEqual([liveSports])
  })
})

describe('microArbPairClosesAt', () => {
  it('uses the daily ladder settlement where the pair has one, else one live window after close', () => {
    expect(microArbPairClosesAt(pairA)).toBe(pairA.expiresAt)
    const noExpiry = { ...SEA_PHI, expiresAt: undefined }
    expect(microArbPairClosesAt(noExpiry)).toBe(new Date(Date.parse(SEA_PHI.closeTime) + 4 * 3_600_000).toISOString())
  })
})

describe('hands-off arming', () => {
  // Built from local clock parts, so the calendar day is the same in every timezone.
  const now = new Date(2026, 11, 21, 12, 0, 0)

  it('is the typed phrase plus the local calendar date', () => {
    expect(handsOffLivePhrase(5, now)).toBe('LIVE $5 2026-12-21')
    expect(localDateIso(new Date(2026, 0, 5, 23, 59, 0))).toBe('2026-01-05')
  })

  it('accepts only the exact phrase for this amount on this day', () => {
    expect(isHandsOffLiveConfirmation('LIVE $5 2026-12-21', 5, now)).toBe(true)
    // Another amount, no date, extra characters, another case, or nothing at all.
    expect(isHandsOffLiveConfirmation('LIVE $10 2026-12-21', 5, now)).toBe(false)
    expect(isHandsOffLiveConfirmation('LIVE $5', 5, now)).toBe(false)
    expect(isHandsOffLiveConfirmation('LIVE $5 2026-12-21 ', 5, now)).toBe(false)
    expect(isHandsOffLiveConfirmation(' LIVE $5 2026-12-21', 5, now)).toBe(false)
    expect(isHandsOffLiveConfirmation('live $5 2026-12-21', 5, now)).toBe(false)
    expect(isHandsOffLiveConfirmation(undefined, 5, now)).toBe(false)
  })

  it("does not carry to the next day, so a go left in a launcher can't arm tomorrow", () => {
    expect(isHandsOffLiveConfirmation(handsOffLivePhrase(5, now), 5, new Date(2026, 11, 22, 12, 0, 0))).toBe(false)
  })
})

describe('mid-session pair expiry (extended window)', () => {
  it('never evaluates a pair at or past its closesAt — an expired hourly/daily book cannot ticket', () => {
    // One second after the active ladder's close: books still stream (venues delist lazily),
    // but the pair is expired and must produce zero tickets in shadow mode.
    const h = harness({ startNowMs: LADDER_CLOSE_MS + 1000 })
    h.kalshi(pairA, 0.5, 0.51)
    h.pmUs(pairA, 0.42, 0.44)
    h.session.clearKalshiBooks()
    h.kalshi(pairA, 0.5, 0.51)
    expect(h.session.stats().tickets).toBe(0)
    expect(h.lines.filter((l) => l.includes('SHADOW ARB'))).toHaveLength(0)
  })

  it('still evaluates a live pair when the clock is before its close', () => {
    const h = harness({ startNowMs: LADDER_CLOSE_MS - 1000 })
    h.kalshi(pairA, 0.8, 0.81)
    h.pmUs(pairA, 0.85, 0.88)
    h.session.clearKalshiBooks()
    h.kalshi(pairA, 0.8, 0.81)
    expect(h.session.stats().tickets).toBeGreaterThan(0)
  })
})

describe('live attempt Telegram notifier', () => {
  it('pings attempt_start before the attempt and attempt_result after it resolves', async () => {
    const events: TradeNotifyEvent[] = []
    const h = harness({
      live: true,
      liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
      execute: async () => hedged(0.05),
      notify: (e) => events.push(e),
    })
    gapA(h)
    await flush()
    expect(events.map((e) => e.kind)).toEqual(['attempt_start', 'attempt_result'])
    expect(events[0]).toMatchObject({
      kind: 'attempt_start',
      eventKey: pairA.eventKey,
      ticket: 1,
      clipUsdPerLeg: 5,
      contracts: expect.any(Number),
      detectionNetEdgePct: expect.any(Number),
      worstCaseNetEdgePct: expect.any(Number),
    })
    expect(events[1]).toMatchObject({ kind: 'attempt_result', eventKey: pairA.eventKey, outcome: 'hedged', attemptPnlUsd: 0.05 })
  })

  it('pings halt when the attempt throws', async () => {
    const events: TradeNotifyEvent[] = []
    const h = harness({
      live: true,
      liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
      execute: async () => {
        throw new Error('replica lag')
      },
      notify: (e) => events.push(e),
    })
    gapA(h)
    await flush()
    expect(events.map((e) => e.kind)).toEqual(['attempt_start', 'halt'])
    expect(events[1]).toMatchObject({ kind: 'halt', reason: 'replica lag' })
  })

  it('a throwing notifier never breaks the attempt or the feed', async () => {
    const h = harness({
      live: true,
      liveState: { attemptsUsed: 0, realizedPnlUsd: 0, halted: false },
      execute: async () => hedged(0.05),
      notify: () => {
        throw new Error('telegram down')
      },
    })
    gapA(h)
    await flush()
    expect(h.lines.some((l) => l.includes('Live result: hedged'))).toBe(true)
    expect(h.errors.some((l) => l.includes('trade notify failed'))).toBe(true)
  })

  it('stays silent in shadow mode', () => {
    const events: TradeNotifyEvent[] = []
    const h = harness({ notify: (e) => events.push(e) })
    gapA(h)
    expect(events).toHaveLength(0)
  })
})

describe('createMicroArbSession — balance-aware planner tilt (v0.94)', () => {
  const TILT = { imbalanceRatio: 1.8, reserveMult: 1 }
  /** Kalshi leg cheap (NO ~0.21), PM leg expensive (YES 0.58): expensive settles on PM US. */
  function cheapKalshiGap(h: ReturnType<typeof harness>): void {
    h.kalshi(pairB, 0.79, 0.81)
    h.pmUs(pairB, 0.55, 0.58)
  }

  it('heavy Kalshi: skips the Kalshi-expensive plan, keeps the Kalshi-cheap plan', () => {
    const h = harness({ tilt: TILT })
    h.session.setKalshiBalanceUsd(60)
    h.session.setPmShortCapacityUsd(20)
    gapA(h)
    expect(h.logs.map((l) => l.kind)).toEqual(['balance_tilt_skip'])
    expect(h.logs[0]).toMatchObject({
      reason: 'expensive_on_heavy',
      heavyVenue: 'kalshi',
      expensiveVenue: 'kalshi',
      kalshiBalanceUsd: 60,
      pmBuyingPowerUsd: 20,
    })
    expect(h.session.stats().tickets).toBe(0)
    cheapKalshiGap(h)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.logs.at(-1)).toMatchObject({ kind: 'shadow_ticket', eventKey: pairB.eventKey, tilt: 'refills_light' })
    expect(h.session.stats().balanceTiltSkips).toBe(1)
    expect(h.session.stats().kalshiBalanceUsd).toBe(60)
  })

  it('activates above the ratio, holds through the hysteresis band, deactivates below 1.5/1.8', () => {
    const h = harness({ tilt: TILT })
    h.session.setPmShortCapacityUsd(11)
    h.session.setKalshiBalanceUsd(18) // ratio 1.64 — below activation
    gapA(h)
    expect(h.session.stats().tickets).toBe(1) // inactive: tickets normally
    h.session.setKalshiBalanceUsd(22) // ratio 2.0 — activates
    h.advance(20_000)
    gapA(h)
    expect(h.logs.at(-1)).toMatchObject({ kind: 'balance_tilt_skip', reason: 'expensive_on_heavy' })
    h.session.setKalshiBalanceUsd(18.4) // ratio 1.67 — inside the band: still active
    h.advance(20_000)
    gapA(h)
    expect(h.logs.at(-1)).toMatchObject({ kind: 'balance_tilt_skip', reason: 'expensive_on_heavy' })
    h.session.setKalshiBalanceUsd(16) // ratio 1.45 ≤ 1.8×1.5/1.8 — deactivates
    h.advance(20_000)
    gapA(h)
    expect(h.session.stats().tickets).toBe(2)
    expect(h.logs.at(-1)).toMatchObject({ kind: 'shadow_ticket' })
  })

  it('reserve guard: expensive leg on the light venue needs ≥1 clip left after worst-case spend; a sub-clip light venue bypasses the gate', () => {
    const h = harness({ tilt: TILT })
    h.session.setPmShortCapacityUsd(100)
    h.session.setKalshiBalanceUsd(12) // heavy PM; Kalshi light, funds the leg with reserve
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    h.session.setKalshiBalanceUsd(9) // still active (11.1×) but the leg leaves < 1 clip
    h.advance(20_000)
    gapA(h)
    expect(h.logs.at(-1)).toMatchObject({ kind: 'balance_tilt_skip', reason: 'light_reserve' })
    h.session.setKalshiBalanceUsd(3) // below one clip: guard 3 — the gate gets out of the way
    h.advance(20_000)
    gapA(h)
    expect(h.session.stats().tickets).toBe(2)
    expect(h.logs.at(-1)).toMatchObject({ kind: 'shadow_ticket' })
  })

  it('gate off (no tilt config) preserves exact v0.93 behavior under wild imbalance', () => {
    const h = harness()
    h.session.setKalshiBalanceUsd(100)
    h.session.setPmShortCapacityUsd(5)
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.logs.map((l) => l.kind)).toEqual(['shadow_ticket'])
    expect(h.session.stats().balanceTiltSkips).toBe(0)
  })
})

describe('createMicroArbSession — fast-tape velocity gate (v0.96)', () => {
  const MAKER = { minGrossEdgePct: 0.04, minWorstCaseNetEdgePct: 0.0155 }

  it('rejects a maker-eligible plan while the near-50¢ mid is moving fast', () => {
    const h = harness({ makerCompletion: MAKER, maxVelocityCentsPer10s: 2 })
    // pairA is the only watch with a mid buffer → it is the BTC proxy. Whipsaw it 0.50→0.60.
    h.kalshi(pairA, 0.49, 0.51)
    h.advance(3_000)
    h.kalshi(pairA, 0.59, 0.61)
    h.advance(1_000)
    gapA(h) // PM update completes the plan → gate fires
    expect(h.logs.map((l) => l.kind)).toEqual(['velocity_reject'])
    expect(h.logs[0]).toMatchObject({ eventKey: pairA.eventKey, maxCentsPer10s: 2 })
    expect((h.logs[0].velocityCentsPer10s as number) > 2).toBe(true)
    expect(h.session.stats().tickets).toBe(0)
    expect(h.session.stats().velocityRejects).toBe(1)
    expect(h.session.stats().velocity).toMatchObject({ eventKey: pairA.eventKey })
  })

  it('tickets in quiet tape and receipts the measured velocity on the plan', () => {
    const h = harness({ makerCompletion: MAKER, maxVelocityCentsPer10s: 2 })
    h.kalshi(pairA, 0.8, 0.81)
    h.advance(3_000)
    h.kalshi(pairA, 0.8, 0.81)
    h.advance(1_000)
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.logs.at(-1)).toMatchObject({ kind: 'shadow_ticket', velocityCentsPer10s: 0 })
    expect(h.logs.at(-1).velocityProxy).toBe(pairA.eventKey)
    expect(h.session.stats().velocityRejects).toBe(0)
  })

  it('non-maker plans are not gated even under fast tape', () => {
    const h = harness({ maxVelocityCentsPer10s: 2 }) // no makerCompletion → plan is not maker-eligible
    h.kalshi(pairA, 0.49, 0.51)
    h.advance(3_000)
    h.kalshi(pairA, 0.59, 0.61)
    h.advance(1_000)
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.logs.map((l) => l.kind)).toEqual(['shadow_ticket'])
  })

  it('gate absent preserves exact v0.93 behavior', () => {
    const h = harness({ makerCompletion: MAKER }) // no threshold → off
    h.kalshi(pairA, 0.49, 0.51)
    h.advance(3_000)
    h.kalshi(pairA, 0.59, 0.61)
    h.advance(1_000)
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.session.stats().velocityRejects).toBe(0)
  })
})

describe('createMicroArbSession — sustained-velocity window (v0.96b)', () => {
  const MAKER = { minGrossEdgePct: 0.04, minWorstCaseNetEdgePct: 0.0155 }
  /** Crash −10¢ then a ~12s lull: the 10s window reads quiet, the 30s window still reads hot. */
  function crashThenLull(h: ReturnType<typeof harness>, lullMs: number): void {
    h.kalshi(pairA, 0.59, 0.6) // mid 0.595
    h.advance(4_000)
    h.kalshi(pairA, 0.49, 0.5) // mid 0.495 — the crash
    h.advance(lullMs)
    h.kalshi(pairA, 0.49, 0.5) // quiet breath
    h.advance(6_000)
    h.kalshi(pairA, 0.49, 0.5) // fresh proxy sample at the post-crash level
    h.pmUs(pairA, 0.56, 0.59) // completes a ~2.5%-net maker-eligible plan → gate evaluates
  }

  it('rejects on the 30s window when a crash pauses — the 2026-12-28 2:51 PM replay', () => {
    const h = harness({ makerCompletion: MAKER, maxVelocityCentsPer10s: 2 })
    crashThenLull(h, 6_000) // ~12s lull: c10 quiet, c30 ≈ 6¢/10s
    expect(h.logs.map((l) => l.kind)).toEqual(['velocity_reject'])
    expect(h.logs[0]).toMatchObject({ window: '30s', maxCentsPer10s: 2 })
    expect(h.logs[0].velocityCentsPer10s as number).toBeLessThanOrEqual(2) // 10s window quiet…
    expect(h.logs[0].velocityCentsPer10s30s as number).toBeGreaterThan(2) // …30s window hot
    expect(h.session.stats().tickets).toBe(0)
  })

  it('tickets when the same crash is more than 30s old and tape stayed quiet since', () => {
    const h = harness({ makerCompletion: MAKER, maxVelocityCentsPer10s: 2 })
    crashThenLull(h, 25_000) // crash falls out of the 30s window
    expect(h.session.stats().tickets).toBe(1)
    expect(h.logs.at(-1)).toMatchObject({ kind: 'shadow_ticket', velocityCentsPer10s: 0 })
    expect(h.session.stats().velocityRejects).toBe(0)
  })
})

describe('createMicroArbSession — minimum time-to-expiry gate (v0.97)', () => {
  it('tickets while more than the minimum remains, rejects once inside the window (receipt throttled to once per pair)', () => {
    const h = harness({ minMinutesToClose: 15, maxAttempts: 2 }) // starts T-60min
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.logs.map((l) => l.kind)).toEqual(['shadow_ticket'])
    h.advance(50 * 60_000) // now T-10min — inside the 15-minute window
    gapA(h) // Kalshi + PM update each evaluate → counters +2, but ONE throttled receipt
    expect(h.logs.map((l) => l.kind)).toEqual(['shadow_ticket', 'expiry_reject'])
    expect(h.logs[1]).toMatchObject({
      eventKey: pairA.eventKey,
      minMinutesToClose: 15,
    })
    expect((h.logs[1].minutesToClose as number) <= 10).toBe(true)
    expect((h.logs[1].minutesToClose as number) > 9).toBe(true)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.session.stats().expiryRejects).toBe(2)
    gapA(h) // still inside the window: counters keep counting, no second receipt line
    expect(h.session.stats().expiryRejects).toBe(4)
    expect(h.logs.map((l) => l.kind)).toEqual(['shadow_ticket', 'expiry_reject'])
  })

  it('gate off preserves exact v0.96 behavior inside the last minutes', () => {
    const h = harness({ maxAttempts: 2 }) // no minMinutesToClose
    h.advance(50 * 60_000) // T-10min
    gapA(h)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.logs.map((l) => l.kind)).toEqual(['shadow_ticket'])
    expect(h.session.stats().expiryRejects).toBe(0)
  })

  it('a settled pair still retires silently (closed check runs before the gate)', () => {
    const h = harness({ minMinutesToClose: 15, maxAttempts: 2 })
    h.advance(61 * 60_000) // past the close
    gapA(h)
    expect(h.session.stats().tickets).toBe(0)
    expect(h.logs).toHaveLength(0) // silent retirement — no reject receipt for an already-dead pair
    expect(h.session.stats().expiryRejects).toBe(0)
  })
})

describe('createMicroArbSession — live pair-close tracking (v0.96b)', () => {
  it('reports the last open pair close while pairs are live, zero once all have closed', () => {
    const h = harness()
    const open = h.session.lastOpenPairClosesAtMs()
    expect(open).toBeGreaterThan(0)
    h.advance(6 * 3_600_000) // 6h past the ladder close
    expect(h.session.lastOpenPairClosesAtMs()).toBe(0)
  })
})

describe('createMicroArbSession — v1.00 size-to-depth', () => {
  // gapA at clip $5 → 6 contracts (floor(5 / 0.81)); the PM leg is BUY_SHORT, so the PM depth
  // gate reads the displayed BID size. needed = ceil(6 × 1.5) = 9.
  it('downsizes a PM depth miss into a smaller ticket instead of rejecting', () => {
    const h = harness({ pmDepthFactor: 1.5, sizeToDepth: true, maxAttempts: 1 })
    h.kalshi(pairA, 0.8, 0.81)
    h.pmUs(pairA, 0.85, 0.88, /* bidQty */ 6) // floor(6/1.5)=4 contracts ≈ $3.84 ≥ $2 floor
    expect(h.session.stats().tickets).toBe(1)
    expect(h.session.stats().pmDepthSizedDown).toBe(1)
    const sized = h.logs.find((l) => l.kind === 'pm_depth_sized_down')
    expect(sized).toMatchObject({ outcome: 'resized', requestedContracts: 6, contracts: 4 })
    expect(h.logs.some((l) => l.kind === 'pm_depth_reject')).toBe(false)
    // Edge percentages are size-invariant: the resized plan keeps gapA's detection edge.
    expect(sized?.detectionNetEdgePct).toBeGreaterThan(0)
  })

  it('still rejects when the flag is off — exact pre-v1.00 behavior', () => {
    const h = harness({ pmDepthFactor: 1.5, maxAttempts: 1 })
    h.kalshi(pairA, 0.8, 0.81)
    h.pmUs(pairA, 0.85, 0.88, 6)
    expect(h.session.stats().tickets).toBe(0)
    expect(h.session.stats().depthRejects).toBe(1)
    expect(h.logs.map((l) => l.kind)).toEqual(['pm_depth_reject'])
  })

  it('rejects a resize that lands under the notional floor, with a receipt for both events', () => {
    const h = harness({ pmDepthFactor: 1.5, sizeToDepth: true, maxAttempts: 1 })
    h.kalshi(pairA, 0.8, 0.81)
    h.pmUs(pairA, 0.85, 0.88, /* bidQty */ 2) // floor(2/1.5)=1 contract ≈ $0.96 < $2 floor
    expect(h.session.stats().tickets).toBe(0)
    expect(h.session.stats().pmDepthSizedDown).toBe(0)
    const sized = h.logs.find((l) => l.kind === 'pm_depth_sized_down')
    expect(sized).toMatchObject({ outcome: 'reject', reason: 'below_floor' })
    expect(h.logs.some((l) => l.kind === 'pm_depth_reject')).toBe(true)
  })

  it('downsizes a maker-side depth miss when the plan qualifies for maker completion', () => {
    // Books shaped for a NO_KALSHI__YES_PMUS plan (PM leg BUY_LONG → maker rest quotes on the
    // ask side, default ask qty 3): NO Kalshi @ 0.15 + YES PM @ 0.43 → gross edge 42% ≥ 4%.
    const h = harness({
      makerCompletion: { minGrossEdgePct: 0.04, minWorstCaseNetEdgePct: 0.015 },
      makerDepthFactor: 1.5,
      // PM depth gate off so the maker gate is the one that fires.
      sizeToDepth: true,
      minTicketNotionalUsd: 1,
      maxAttempts: 1,
    })
    h.kalshi(pairA, 0.85, 0.86)
    // BUY_LONG rests as a BID → the maker gate reads bidSize; thin it to 3 so needed
    // (ceil(11×1.5)=17) misses and the resize offers floor(3/1.5)=2 contracts.
    h.pmUs(pairA, 0.4, 0.43, /* bidQty */ 3)
    expect(h.session.stats().tickets).toBe(1)
    expect(h.session.stats().makerDepthSizedDown).toBe(1)
    const sized = h.logs.find((l) => l.kind === 'maker_depth_sized_down')
    expect(sized).toMatchObject({ outcome: 'resized', contracts: 2 })
    expect(h.logs.some((l) => l.kind === 'maker_depth_reject')).toBe(false)
  })
})
