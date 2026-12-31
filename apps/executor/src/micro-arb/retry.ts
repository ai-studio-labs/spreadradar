/**
 * v1.03: transient-failure retry with backoff. Built 2026-12-31 after the 12:02 PM PT hourly
 * task died on STARTUP: Kalshi 429'd the very first /portfolio/balance read (four overlapping
 * tasks polling the same keyless-adjacent endpoint) and the live pre-flight threw — one
 * transient rate-limit killed a whole hour of window. 429s and network blips are expected
 * operating conditions, not abort conditions.
 */
export function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return (
    /429/.test(msg) ||
    /too many requests/i.test(msg) ||
    /rate.?limit/i.test(msg) ||
    /fetch failed/i.test(msg) ||
    /ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(msg)
  )
}

export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; baseBackoffMs?: number; label: string; log?: (line: string) => void },
): Promise<T> {
  const attempts = opts.attempts ?? 4
  const base = opts.baseBackoffMs ?? 5_000
  let last: unknown
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn()
    } catch (err) {
      last = err
      if (i === attempts || !isTransientError(err)) throw err
      const wait = base * 2 ** (i - 1)
      opts.log?.(`${opts.label}: transient failure (${err instanceof Error ? err.message : String(err)}) — retry ${i}/${attempts - 1} in ${wait / 1000}s`)
      await new Promise((r) => setTimeout(r, wait))
    }
  }
  throw last
}
