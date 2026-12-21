/**
 * Keeps one venue's data feed connected for the life of a session.
 *
 * The socket helpers in the client packages report a connection attempt that fails before the
 * upgrade — DNS, timeout, rejected upgrade — through `onError` only; `onClose` never fires for it.
 * A supervisor that retried only on close therefore gave up for good after the first failed
 * attempt (seen 2026-12-20: the machine slept, woke before the network was back, and the session
 * stayed disconnected for hours while the network had long since returned).
 *
 * So this retries after a close AND after an error raised while not connected, never schedules
 * two retries at once, waits longer after each failure (up to `maxDelayMs`), and starts over from
 * the shortest delay once a connection is open. No I/O of its own: `connect` is handed in.
 */

export interface FeedHandle {
  close(): void
  readonly connected: boolean
}

export interface FeedEvents {
  onOpen(): void
  onError(error: Error): void
  onClose(code: number, reason: string): void
}

export interface FeedSupervisorOptions {
  /** Label for log lines, e.g. `kalshi ws`. */
  name: string
  connect: (events: FeedEvents) => FeedHandle
  log?: (line: string) => void
  warn?: (line: string) => void
  error?: (line: string) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
  maxDelayMs?: number
}

export interface FeedSupervisor {
  start(): void
  stop(): void
  readonly connected: boolean
  /** Retries scheduled since the last successful open. */
  readonly reconnects: number
}

const MIN_RETRY_MS = 500

/** 1 s, 2 s, 4 s, 8 s, then `maxDelayMs` for every later retry. */
export function reconnectDelay(reconnects: number, maxDelayMs = 10_000): number {
  return Math.min(maxDelayMs, MIN_RETRY_MS * 2 ** Math.min(reconnects, 5))
}

export function createFeedSupervisor(options: FeedSupervisorOptions): FeedSupervisor {
  const log = options.log ?? ((line: string) => console.log(line))
  const warn = options.warn ?? ((line: string) => console.warn(line))
  const error = options.error ?? ((line: string) => console.error(line))
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout))
  let handle: FeedHandle | null = null
  let retry: unknown
  let hasRetry = false
  let reconnects = 0
  let running = false

  const connect = (): void => {
    hasRetry = false
    retry = undefined
    if (!running) return
    handle = options.connect({
      onOpen: () => {
        reconnects = 0
        log(`[${options.name}] connected`)
      },
      onError: (err) => {
        error(`[${options.name}] error: ${err.message}`)
        // A failed attempt never reaches onClose; an error on an open socket is followed by its close.
        if (running && !handle?.connected) schedule('')
      },
      onClose: (code, reason) => {
        if (!running) return
        schedule(`closed (${code} ${reason}) — `)
      },
    })
  }

  const schedule = (prefix: string): void => {
    if (!running || hasRetry) return
    reconnects += 1
    const delay = reconnectDelay(reconnects, options.maxDelayMs)
    warn(`[${options.name}] ${prefix}reconnecting in ${delay}ms`)
    hasRetry = true
    retry = setTimer(connect, delay)
  }

  return {
    start() {
      if (running) return
      running = true
      connect()
    },
    stop() {
      running = false
      if (hasRetry) clearTimer(retry)
      hasRetry = false
      retry = undefined
      handle?.close()
      handle = null
    },
    get connected() {
      return handle?.connected ?? false
    },
    get reconnects() {
      return reconnects
    },
  }
}
