import path from 'node:path'
import { KALSHI_DEMO_BASE_URL } from '@spreadradar/kalshi-client'
import { DEFAULT_LIMITS, type RiskLimits } from './risk.js'

/**
 * Executor config from apps/executor/.env (loaded if present) + process.env.
 * Imported only by the runnable entrypoints — never by tests or libraries.
 */
try {
  process.loadEnvFile(path.join(process.cwd(), '.env'))
} catch {
  // no .env file — rely on process.env
}

const mode = (process.env.EXECUTOR_MODE ?? 'dry-run') as 'dry-run' | 'live'
if (mode !== 'dry-run' && mode !== 'live') {
  throw new Error(`EXECUTOR_MODE must be 'dry-run' or 'live', got '${mode}'`)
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
if (mode === 'live' && (!keyId || !privateKeyPem)) {
  throw new Error(
    "live mode requires KALSHI_KEY_ID + KALSHI_PRIVATE_KEY_PEM (or the KALSHI_DEMO_* variants when targeting the demo environment)",
  )
}

export const config = {
  mode,
  /** Trading API host. Defaults to the DEMO environment — production requires an explicit override. */
  kalshiBaseUrl: process.env.KALSHI_BASE_URL ?? KALSHI_DEMO_BASE_URL,
  kalshiKeyId: keyId,
  kalshiPrivateKeyPem: privateKeyPem,
  dataDir: process.env.EXECUTOR_DATA_DIR ?? path.join(process.cwd(), 'data'),
  intervalMs: Number(process.env.EXECUTOR_INTERVAL_MS ?? 60_000),
  minEdgeDollars: Number(process.env.EXECUTOR_MIN_EDGE ?? 0.02),
  limits: {
    ...DEFAULT_LIMITS,
    maxContractsPerMarket: Number(process.env.MAX_CONTRACTS_PER_MARKET ?? DEFAULT_LIMITS.maxContractsPerMarket),
    maxContractsPerOrder: Number(process.env.MAX_CONTRACTS_PER_ORDER ?? DEFAULT_LIMITS.maxContractsPerOrder),
    maxTotalExposureDollars: Number(process.env.MAX_TOTAL_EXPOSURE_USD ?? DEFAULT_LIMITS.maxTotalExposureDollars),
    maxDailyLossDollars: Number(process.env.MAX_DAILY_LOSS_USD ?? DEFAULT_LIMITS.maxDailyLossDollars),
    notionalPerTradeDollars: Number(process.env.NOTIONAL_PER_TRADE_USD ?? DEFAULT_LIMITS.notionalPerTradeDollars),
  } satisfies RiskLimits,
  once: process.argv.includes('--once'),
} as const