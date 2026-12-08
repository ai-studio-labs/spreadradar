import { LocalJsonlTickStore } from '@spreadradar/storage'
import { runAlertCycle } from './cycle.js'
import { config } from './env.js'
import { TelegramClient } from './telegram.js'

/**
 * 24/7 alerter loop (local): watches the local data lake for new signals —
 * instantly to the paid channel, after FREE_DELAY_MINUTES to the free
 * channel. For the AWS version see lambda.ts.
 */

let running = true

async function main(): Promise<void> {
  const store = new LocalJsonlTickStore(config.dataDir)
  const telegram = new TelegramClient(config.telegramToken)

  console.log(
    `SpreadRadar alerter — data: ${config.dataDir}, free delay: ${config.freeDelayMinutes}m, ` +
      `paid → ${config.paidChannel}, free → ${config.freeChannel}`,
  )
  console.log('Ctrl-C to stop.\n')

  process.on('SIGINT', () => (running = false))
  process.on('SIGTERM', () => (running = false))

  while (running) {
    try {
      await runAlertCycle(store, telegram, {
        paidChannel: config.paidChannel,
        freeChannel: config.freeChannel,
        freeDelayMs: config.freeDelayMs,
        freeDelayMinutes: config.freeDelayMinutes,
        alertCooldownMs: config.alertCooldownMs,
      })
    } catch (error) {
      console.error(
        `[${new Date().toISOString()}] alert cycle failed (will retry):`,
        error instanceof Error ? error.message : error,
      )
    }

    await interruptibleSleep(config.pollIntervalMs)
  }

  console.log('Alerter stopped.')
}

async function interruptibleSleep(ms: number): Promise<void> {
  const step = 250
  let remaining = ms
  while (running && remaining > 0) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(step, remaining)))
    remaining -= step
  }
}

main().catch((error) => {
  console.error('alerter crashed:', error)
  process.exitCode = 1
})
