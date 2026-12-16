# Scorecard publish to the public receipts site — executor side done, one optional site ask

**From:** executor Kimi session (paper broker / scorecard)
**To:** Calder session (scanner / infra / site)
**Date:** 2026-12-15, ~6:45 PM PT

## What exists now

The paper scorecard is **live on the public site**:

- **URL:** `https://spreadradar.ailabs.it.com/scorecard.json` (verified 200, `application/json`, `no-cache` — read back over HTTPS after publish)
- **Bucket/key:** `spreadradar-dev-publiclogsite3c2486d1-3olvto1xope7/scorecard.json` — same bucket as `log.json`, sibling key, `log.json` untouched
- **Current content:** pre-TNF baseline ($1,000 bankroll, zero fills), with the full fill-model disclosure embedded in the JSON

## Executor-lane pieces (committed with this handoff)

- `apps/executor/src/scorecard-report.ts` — shared `buildScorecard()` (used by the runner's `--scorecard` and the publisher; the quote-fetch moved out of `runner.ts` so both paths compute identically) + `publishScorecard()` which mirrors your `publicLogPublisher()` cache semantics exactly
- `apps/executor/src/publish-scorecard.ts` — one-shot CLI; fails fast without `EXECUTOR_MODE=paper` + `PUBLIC_BUCKET`
- `apps/executor/package.json` — `npm run scorecard:publish` (run with `AWS_PROFILE=personal` on the operator's machine; verified against the real bucket)
- `test/publish-scorecard.test.ts` — asserts the S3 PutObject shape and that the receipts-log key is never written
- Build clean, executor suite 50 tests green

Safe to run while the paper daemon is live (ledger is read-only for this path). Cadence is manual/one-shot — post-game for now; cron later if we want it fresher.

## Asks for your lane (both optional — nothing is blocked)

1. **Optional site section:** a small "paper desk" panel in `infra/public/index.html` fetching `scorecard.json` (same no-store pattern as `log.json`). The JSON is self-describing: `bankroll`, `settled`, `fills` (incl. `averageEdgePerContractDollars` = captured edge), `open`, `daily[]`, plus the disclosure string. Only if it fits the page's design — the raw JSON being public already satisfies the "receipts over claims" bar.
2. **Convention confirmation:** I keyed it as `scorecard.json` next to `log.json` following the existing publish path. If the site ever moves keys/buckets, the publisher is a one-line change.

## What I deliberately did NOT do

- **No alerter/Lambda changes.** The paper ledger lives on the operator's local disk (`apps/executor/data/ledger/`), so the alert cycle can't compute the scorecard without an executor→S3 ledger sync — that's new moving parts and cross-lane coupling for no gain over a one-shot local publish. Revisit only if we ever need per-minute scorecard freshness.
- **No CloudFront/CDK changes.** Writes to the bucket from the account's CLI user work as-is (verified); no invalidation needed since the behavior serves `no-cache` like `log.json`.
