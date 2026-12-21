import { describe, expect, it } from 'vitest'
import { createFeedSupervisor, reconnectDelay, type FeedEvents, type FeedHandle } from '../src/micro-arb/feed-supervisor.js'

interface FakeSocket extends FeedHandle {
  open: boolean
  closed: boolean
}

function harness(maxDelayMs?: number) {
  const timers: Array<{ fn: () => void; ms: number; state: 'pending' | 'fired' | 'cancelled' }> = []
  const events: FeedEvents[] = []
  const sockets: FakeSocket[] = []
  const lines = { log: [] as string[], warn: [] as string[], error: [] as string[] }
  const supervisor = createFeedSupervisor({
    name: 'test ws',
    maxDelayMs,
    connect: (event) => {
      events.push(event)
      const socket: FakeSocket = {
        open: false,
        closed: false,
        get connected() {
          return this.open && !this.closed
        },
        close() {
          this.closed = true
        },
      }
      sockets.push(socket)
      return socket
    },
    log: (line) => lines.log.push(line),
    warn: (line) => lines.warn.push(line),
    error: (line) => lines.error.push(line),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms, state: 'pending' })
      return timers.length - 1
    },
    clearTimer: (timer) => {
      timers[timer as number]!.state = 'cancelled'
    },
  })
  const latest = (): FeedEvents => events.at(-1)!
  /** Runs every pending retry once, in order. */
  const runRetries = (): void => {
    for (const timer of timers.filter((t) => t.state === 'pending')) {
      timer.state = 'fired'
      timer.fn()
    }
  }
  const delays = (): number[] => timers.map((t) => t.ms)
  /** The attempt just made succeeds and the socket is open. */
  const connectOk = (): void => {
    sockets.at(-1)!.open = true
    latest().onOpen()
  }
  return { supervisor, timers, events, sockets, lines, latest, runRetries, delays, connectOk }
}

describe('reconnectDelay', () => {
  it('doubles from one second up to a ten-second ceiling', () => {
    expect([1, 2, 3, 4, 5, 6, 40].map((n) => reconnectDelay(n))).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000, 10_000])
    expect(reconnectDelay(9, 2_000)).toBe(2_000)
  })
})

describe('createFeedSupervisor', () => {
  it('connects once on start and reports the socket state', () => {
    const h = harness()
    h.supervisor.start()
    h.supervisor.start()
    expect(h.events).toHaveLength(1)
    expect(h.supervisor.connected).toBe(false)
    h.connectOk()
    expect(h.supervisor.connected).toBe(true)
    expect(h.lines.log).toEqual(['[test ws] connected'])
    expect(h.timers).toHaveLength(0)
  })

  it('reconnects after a normal close', () => {
    const h = harness()
    h.supervisor.start()
    h.connectOk()
    h.sockets[0]!.closed = true
    h.latest().onClose(1001, 'max connection age')
    expect(h.supervisor.connected).toBe(false)
    expect(h.delays()).toEqual([1000])
    expect(h.lines.warn).toEqual(['[test ws] closed (1001 max connection age) — reconnecting in 1000ms'])
    h.runRetries()
    expect(h.events).toHaveLength(2)
    h.connectOk()
    expect(h.supervisor.reconnects).toBe(0)
  })

  it('keeps retrying after connection attempts that fail outright and report only an error', () => {
    const h = harness()
    h.supervisor.start()
    for (let attempt = 1; attempt <= 7; attempt++) {
      // DNS failure, timeout or a rejected upgrade: the helpers call onError and never onClose.
      h.latest().onError(new Error('getaddrinfo ENOTFOUND api.example.com'))
      expect(h.events).toHaveLength(attempt)
      h.runRetries()
      expect(h.events).toHaveLength(attempt + 1)
    }
    expect(h.delays()).toEqual([1000, 2000, 4000, 8000, 10_000, 10_000, 10_000])
    expect(h.lines.error).toHaveLength(7)
    expect(h.supervisor.connected).toBe(false)
    // The network comes back: the next attempt opens, the delay sequence starts over.
    h.connectOk()
    expect(h.supervisor.connected).toBe(true)
    expect(h.supervisor.reconnects).toBe(0)
    h.sockets.at(-1)!.closed = true
    h.latest().onClose(1006, 'socket closed')
    expect(h.delays().at(-1)).toBe(1000)
  })

  it('schedules a single retry when a failed attempt reports an error and then a close', () => {
    const h = harness()
    h.supervisor.start()
    h.latest().onError(new Error('WebSocket handshake timed out'))
    h.latest().onError(new Error('socket hang up'))
    h.latest().onClose(1006, 'socket closed')
    expect(h.timers).toHaveLength(1)
    h.runRetries()
    expect(h.events).toHaveLength(2)
  })

  it('leaves an error on an open socket to the close that follows it', () => {
    const h = harness()
    h.supervisor.start()
    h.connectOk()
    h.latest().onError(new Error('read ECONNRESET'))
    expect(h.timers).toHaveLength(0)
    expect(h.lines.error).toEqual(['[test ws] error: read ECONNRESET'])
    h.sockets[0]!.closed = true
    h.latest().onClose(1006, 'socket closed')
    expect(h.timers).toHaveLength(1)
  })

  it('honours a shorter delay ceiling', () => {
    const h = harness(1_500)
    h.supervisor.start()
    h.latest().onError(new Error('down'))
    h.runRetries()
    h.latest().onError(new Error('down'))
    h.runRetries()
    h.latest().onError(new Error('down'))
    expect(h.delays()).toEqual([1000, 1500, 1500])
  })

  it('stop() cancels the pending retry, closes the socket and makes later events harmless', () => {
    const h = harness()
    h.supervisor.start()
    h.connectOk()
    h.sockets[0]!.closed = true
    h.latest().onClose(1006, 'socket closed')
    expect(h.timers[0]!.state).toBe('pending')
    h.supervisor.stop()
    expect(h.timers[0]!.state).toBe('cancelled')
    expect(h.sockets[0]!.closed).toBe(true)
    h.runRetries()
    h.latest().onError(new Error('late error'))
    h.latest().onClose(1006, 'late close')
    expect(h.events).toHaveLength(1)
    expect(h.timers).toHaveLength(1)
    expect(h.supervisor.connected).toBe(false)
  })
})
