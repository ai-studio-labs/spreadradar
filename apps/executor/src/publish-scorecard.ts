import path from 'node:path'
import { S3Client } from '@aws-sdk/client-s3'
import { config } from './config.js'
import { LocalJsonlLedgerStore } from './ledger.js'
import { PaperBroker } from './paper/broker.js'
import { buildScorecard, publishScorecard } from './scorecard-report.js'

/**
 * One-shot: build the paper scorecard and publish it next to the public
 * receipts log (same bucket, key scorecard.json). Credentials come from the
 * standard AWS chain — on the operator's machine that means
 * AWS_PROFILE=personal (the same profile CDK deploys use).
 *
 * Safe to run while the paper daemon is live: the ledger is append-only and
 * this process only reads it.
 */

async function main(): Promise<void> {
  if (config.mode !== 'paper') {
    throw new Error('scorecard publish requires EXECUTOR_MODE=paper')
  }
  const bucket = process.env.PUBLIC_BUCKET
  if (!bucket) {
    throw new Error('PUBLIC_BUCKET env var is required (the receipts-site bucket name)')
  }
  const ledger = new LocalJsonlLedgerStore(config.dataDir)
  const broker = new PaperBroker({
    ledger,
    ledgerDir: path.join(config.dataDir, 'ledger'),
    startingBalanceDollars: config.paper.startingBalanceDollars,
    orderTtlMs: config.paper.orderTtlMs,
  })
  const card = await buildScorecard(broker, config.paper.startingBalanceDollars, config.universe)
  await publishScorecard(card, { client: new S3Client({}), bucket, key: config.scorecardKey })
  console.log(`published s3://${bucket}/${config.scorecardKey} (universe=${config.universe})`)
}

main().catch((error) => {
  console.error('scorecard publish failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
