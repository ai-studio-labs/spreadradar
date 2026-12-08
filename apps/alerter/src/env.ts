import path from 'node:path'

/**
 * Alerter config from apps/alerter/.env (loaded if present) + process.env.
 * Imported only by the runnable entrypoints — never by tests or libraries.
 */
try {
  process.loadEnvFile(path.join(process.cwd(), '.env'))
} catch {
  // no .env file — rely on process.env
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`Missing required env var ${name} — see apps/alerter/.env`)
  }
  return value
}

export const config = {
  telegramToken: required('TELEGRAM_BOT_TOKEN'),
  freeChannel: required('TELEGRAM_FREE_CHANNEL'),
  paidChannel: required('TELEGRAM_PAID_CHANNEL'),
  freeDelayMinutes: Number(process.env.FREE_DELAY_MINUTES ?? 30),
  freeDelayMs: Number(process.env.FREE_DELAY_MINUTES ?? 30) * 60_000,
  alertCooldownMs: Number(process.env.ALERT_COOLDOWN_MINUTES ?? 60) * 60_000,
  dataDir: process.env.DATA_DIR ?? path.join(process.cwd(), '..', 'ingest', 'data'),
  pollIntervalMs: Number(process.env.ALERT_POLL_INTERVAL_MS ?? 15_000),
} as const
