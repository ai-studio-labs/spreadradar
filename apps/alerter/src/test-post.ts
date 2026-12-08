import type { ArbSignal } from '@spreadradar/domain'
import { config } from './env.js'
import { formatAlert, TelegramClient } from './telegram.js'

/**
 * Wiring check: sends one clearly-marked SAMPLE alert to both channels.
 * Run after creating the channels and adding the bot as admin:
 *   npm run test-post --workspace @spreadradar/alerter
 */

const SAMPLE: ArbSignal = {
  signalId: 'sig_sample0000000',
  eventKey: 'SAMPLE-NFL-KC-LAR',
  detectedAt: new Date().toISOString(),
  direction: { cheapVenue: 'kalshi', expensiveVenue: 'polymarket', cheapYesAsk: 0.5, expensiveNoAsk: 0.46 },
  grossCost: 0.96,
  fees: 0.01,
  netCost: 0.97,
  grossEdgePct: 0.04,
  netEdgePct: 0.031,
  estContracts: 1030,
  pair: {
    eventKey: 'SAMPLE-NFL-KC-LAR',
    quotes: [
      {
        venue: 'kalshi',
        eventKey: 'SAMPLE-NFL-KC-LAR',
        marketId: 'SAMPLE',
        marketQuestion: 'SAMPLE',
        outcome: 'YES',
        bidPrice: 0.49,
        askPrice: 0.5,
        closeTime: '2026-12-06T01:15:00Z',
        resolutionSource: 'Official NFL result',
        asOf: new Date().toISOString(),
      },
      {
        venue: 'polymarket',
        eventKey: 'SAMPLE-NFL-KC-LAR',
        marketId: 'SAMPLE',
        marketQuestion: 'SAMPLE',
        outcome: 'YES',
        bidPrice: 0.53,
        askPrice: 0.54,
        closeTime: '2026-12-04T01:15:00Z',
        resolutionSource: 'Official NFL result',
        asOf: new Date().toISOString(),
      },
    ],
    resolutionAudit: { audited: true, auditor: 'test-post', auditedAt: new Date().toISOString(), notes: 'sample' },
    active: true,
  },
}

async function main(): Promise<void> {
  const telegram = new TelegramClient(config.telegramToken)
  const header = '🧪 <b>TEST — SpreadRadar wiring check</b> 🧪\n\n'

  await telegram.sendMessage(config.paidChannel, header + formatAlert(SAMPLE, { variant: 'instant' }))
  console.log(`sample instant alert sent to paid channel (${config.paidChannel})`)

  await telegram.sendMessage(
    config.freeChannel,
    header + formatAlert(SAMPLE, { variant: 'delayed', freeDelayMinutes: config.freeDelayMinutes }),
  )
  console.log(`sample delayed alert sent to free channel (${config.freeChannel})`)
}

main().catch((error) => {
  console.error('test-post failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
