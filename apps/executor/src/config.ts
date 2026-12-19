import path from 'node:path'
import type { ExecutorUniverse } from '@spreadradar/domain'
import { KALSHI_DEMO_BASE_URL, KALSHI_PROD_BASE_URL } from '@spreadradar/kalshi-client'
import { DEFAULT_LIMITS, type RiskLimits } from './risk.js'

/**
 * Executor config from apps/executor/.env (loaded if present) + process.env.
 * Imported only by the runnable entrypoints — never by tests or libraries.
 *
 * Enterprise rule (spec §5.7): fail fast at startup. A NaN limit, an unknown
 * mode, or a live mode reached by typo must never reach the risk gate or the
 * venue. Every numeric is validated finite and in range before use.
 */
try {
  process.loadEnvFile(path.join(process.cwd(), '.env'))
} catch {
  // no .env file — rely on process.env
}

function envNumber(name: string, fallback: number, opts: { min: number; integer?: boolean }): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return assertNumber(name, fallback, opts)
  const value = Number(raw)
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got '${raw}'`)
  return assertNumber(name, value, opts)
}

function assertNumber(name: string, value: number, opts: { min: number; integer?: boolean }): number {
  if (!Number.isFinite(value) || value < opts.min) {
    throw new Error(`${name} must be a finite number >= ${opts.min}, got '${value}'`)
  }
  if (opts.integer && !Number.isInteger(value)) {
    throw new Error(`${name} must be an integer, got '${value}'`)
  }
  return value
}

const mode = process.env.EXECUTOR_MODE ?? 'dry-run'
if (mode !== 'dry-run' && mode !== 'paper' && mode !== 'live') {
  throw new Error(`EXECUTOR_MODE must be 'dry-run', 'paper', or 'live', got '${mode}'`)
}

// Credentials: explicit KALSHI_* names win; the *_DEMO_* variants (what we
// actually store for the demo environment) are the fallback. Live mode
// against the demo host therefore works out of the box, while production
// still demands an explicit KALSHI_KEY_ID + KALSHI_BASE_URL override.
const keyId = process.env.KALSHI_KEY_ID ?? process.env.KALSHI_DEMO_KEY_ID
const privateKeyPem = (process.env.KALSHI_PRIVATE_KEY_PEM ?? process.env.KALSHI_DEMO_PRIVATE_KEY_PEM)?.replace(
  /\\n/g,
  '\n',
)

const kalshiBaseUrl = process.env.KALSHI_BASE_URL ?? KALSHI_DEMO_BASE_URL
const credsPresent = Boolean(keyId && privateKeyPem)
if (mode === 'live' && !credsPresent) {
  throw new Error(
    "live mode requires KALSHI_KEY_ID + KALSHI_PRIVATE_KEY_PEM (or the KALSHI_DEMO_* variants when targeting the demo environment)",
  )
}
// Demo and production credentials are never interchangeable in LIVE mode
// (spec §8): an explicit prod URL with only demo-named creds (or the reverse)
// is refused. Only live mode is gated — dry-run/paper never touch creds.
if (mode === 'live' && credsPresent) {
  const expectsDemo = kalshiBaseUrl.includes('demo')
  const prodNamedOnly = Boolean(process.env.KALSHI_KEY_ID) && !process.env.KALSHI_DEMO_KEY_ID
  const demoNamedOnly = Boolean(process.env.KALSHI_DEMO_KEY_ID) && !process.env.KALSHI_KEY_ID
  if (expectsDemo && prodNamedOnly) {
    throw new Error('KALSHI_BASE_URL is the demo host but only production-named KALSHI_KEY_ID is set')
  }
  if (kalshiBaseUrl === KALSHI_PROD_BASE_URL && demoNamedOnly) {
    throw new Error('KALSHI_BASE_URL is production but only KALSHI_DEMO_KEY_ID is set')
  }
}
// Live trading requires an explicit acknowledgement beyond mode selection,
// so 'live' can never be reached by a typo (spec §8).
if (mode === 'live' && process.env.EXECUTOR_LIVE_ACK !== 'I_UNDERSTAND') {
  throw new Error("live mode requires EXECUTOR_LIVE_ACK=I_UNDERSTAND — read the risk limits first")
}

const universeRaw = process.env.EXECUTOR_UNIVERSE ?? 'all'
if (universeRaw !== 'all' && universeRaw !== 'macro' && universeRaw !== 'sports') {
  throw new Error(`EXECUTOR_UNIVERSE must be 'all', 'macro', or 'sports', got '${universeRaw}'`)
}
const universe = universeRaw as ExecutorUniverse

const limits: RiskLimits = {
  maxContractsPerMarket: envNumber('MAX_CONTRACTS_PER_MARKET', DEFAULT_LIMITS.maxContractsPerMarket, {
    min: 1,
    integer: true,
  }),
  maxContractsPerOrder: envNumber('MAX_CONTRACTS_PER_ORDER', DEFAULT_LIMITS.maxContractsPerOrder, {
    min: 1,
    integer: true,
  }),
  maxTotalExposureDollars: envNumber('MAX_TOTAL_EXPOSURE_USD', DEFAULT_LIMITS.maxTotalExposureDollars, { min: 1 }),
  maxDailyLossDollars: envNumber('MAX_DAILY_LOSS_USD', DEFAULT_LIMITS.maxDailyLossDollars, { min: 1 }),
  notionalPerTradeDollars: envNumber('NOTIONAL_PER_TRADE_USD', DEFAULT_LIMITS.notionalPerTradeDollars, { min: 1 }),
}

const priceBand = {
  min: envNumber('EXECUTOR_PRICE_BAND_MIN', universe === 'macro' ? 0.02 : 0.6, { min: 0.01 }),
  max: envNumber('EXECUTOR_PRICE_BAND_MAX', universe === 'macro' ? 0.98 : 0.95, { min: 0.02 }),
}
if (priceBand.min >= priceBand.max) {
  throw new Error(`EXECUTOR_PRICE_BAND_MIN (${priceBand.min}) must be < EXECUTOR_PRICE_BAND_MAX (${priceBand.max})`)
}

export const config = {
  mode: mode as 'dry-run' | 'paper' | 'live',
  /** 'all' (legacy), 'macro' (non-sports only, isolated data-macro ledger), or 'sports'. */
  universe,
  /** Trading/data API host. Defaults to the DEMO environment — production requires an explicit override. */
  kalshiBaseUrl,
  kalshiKeyId: keyId,
  kalshiPrivateKeyPem: privateKeyPem,
  dataDir:
    process.env.EXECUTOR_DATA_DIR ??
    path.join(process.cwd(), universe === 'all' ? 'data' : `data-${universe}`),
  intervalMs: envNumber('EXECUTOR_INTERVAL_MS', 60_000, { min: 5_000 }),
  minEdgeDollars: envNumber('EXECUTOR_MIN_EDGE', universe === 'macro' ? 0.015 : 0.02, { min: 0 }),
  priceBand,
  scorecardKey: universe === 'all' ? 'scorecard.json' : `${universe}-scorecard.json`,
  /** Refuse to trade on quotes older than this (ms). Always on (spec §2.4). */
  maxQuoteAgeMs: envNumber('MAX_QUOTE_AGE_MS', 90_000, { min: 5_000 }),
  paper: {
    startingBalanceDollars: envNumber('PAPER_STARTING_BALANCE_USD', 1000, { min: 1 }),
    orderTtlMs: envNumber('PAPER_ORDER_TTL_MS', 600_000, { min: 10_000 }),
  },
  limits,
  once: process.argv.includes('--once'),
  scorecard: process.argv.includes('--scorecard'),
} as const
