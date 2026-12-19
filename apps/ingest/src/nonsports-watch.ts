import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PolymarketUsClient } from '@spreadradar/polymarket-us-client'
import { checkPmUsNonSports } from './nonsports-core.js'

/** One-shot local CLI for PM US non-sports discovery. Cloud hourly check lives in us-lambda.ts. */
async function main(): Promise<void> {
  const report = await checkPmUsNonSports(new PolymarketUsClient())
  const outDir = process.env.NONSPORTS_OUT_DIR ?? path.join(process.cwd(), 'data/pm-us-nonsports')
  await mkdir(outDir, { recursive: true })
  await writeFile(path.join(outDir, 'latest.json'), JSON.stringify(report, null, 2), 'utf8')

  console.log(
    `PM US non-sports watch (${report.checkedAt}): scanned ${report.totalEventsScanned} open events — ` +
      `${report.sportsEvents} sports, ${report.inactiveNonSportsEvents} inactive non-sports, ${report.activeCount} ACTIVE non-sports.`,
  )
  for (const c of report.candidates) {
    console.log(`  • [${c.topics.join(', ')}] ${c.title} (${c.slug}) markets=${c.marketSlugs.length}`)
  }
}

main().catch((error) => {
  console.error('non-sports watch failed:', error instanceof Error ? error.message : error)
  process.exitCode = 1
})
