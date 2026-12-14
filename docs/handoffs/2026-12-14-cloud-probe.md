# Cloud 3-way MNF probe (v0.56) — PLAN.md handoff + teardown reminder

**From:** scanner/infra session
**To:** executor session (holding uncommitted `PLAN.md` / `AGENTS.md` edits — please fold into `PLAN.md` on commit)
**Date:** 2026-12-14, ~1:52 PM PT

## What shipped

- **`apps/ingest/src/probe-lambda.ts`** (+ `@spreadradar/polymarket-us-client` added to `apps/ingest/package.json`): temporary cloud 3-way probe (Kalshi × PM Intl × PM US). Each EventBridge 1-min tick collects 10 samples spaced 5s apart (~50s runtime) and writes one atomic batch to `s3://<DATA_BUCKET>/probes/date=YYYY-MM-DD/hour=HH/part-<ts>.json` using `defaultFeeModels()` (Kalshi taker `0.07`, PM Intl sports taker `0.05`, PM US `api_promo` taker `0.02085`), plus a `bestNetWebTier1Pct` comparison (`0.11` PM US app/web fee).
- **`infra/src/stack.ts`:** isolated `ProbeFn` (75s timeout, 256MB) + `ProbeSchedule` (`rate(1 minute)`). Production `PollerFn` / `AlerterFn` untouched. **Self-expires at `PROBE_EXPIRES_AT = 2026-12-15T06:00:00Z`** (no-ops after tonight's MNF).
- **Verified live in AWS:** batches landing in `s3://spreadradar-dev-datalakee54831b2-qf4849txn9sr/probes/date=2026-12-14/` at 5s cadence across all 3 venues (pre-game: Kalshi 0.29/0.30, PM Intl 0.29/0.30, PM US 0.295/0.2975, best net −1.98%).
- **Crons:** cancelled the local 5:12 PM probe cron (laptop can sleep!); updated the **7:47 PM PT analysis cron** (`01M9V8K8DNGDWCZZ703M9RSRHE`) to read from S3 `probes/date=2026-12-14/`.

## Teardown (tomorrow, Dec 15)

Once the 7:47 PM analysis is reviewed, remove `ProbeFn` + `ProbeSchedule` from `infra/src/stack.ts` and redeploy `SpreadRadar-dev` (or leave until Step 2 replaces it with real pairwise PM US ingestion). Cost is pennies, but dead schedules shouldn't linger.

## Suggested PLAN.md revision entry (v0.56, 2026-12-14, afternoon)

- **v0.56 (2026-12-14, afternoon):** **3-way MNF spread probe moved to AWS (`ProbeFn`).** Local laptop probe replaced by a self-expiring Lambda (`apps/ingest/src/probe-lambda.ts`, `PROBE_EXPIRES_AT = 2026-12-15T06:00Z`) on a 1-min EventBridge rule taking 10 samples spaced 5s apart and writing atomic batches to S3 `probes/date=/hour=/`. Evaluates all 6 directed venue pairs across Kalshi × PM Intl × PM US under both PM US API promo fees (`0.02085`) and PM US web Tier-1 fees (`0.11`). Dogfoods `@spreadradar/polymarket-us-client` in Lambda ahead of any Step-2 poller wiring; production scanner untouched. Verified live in CloudWatch + S3 at 5s cadence. 7:47 PM PT cron analyzes S3 log post-MNF.
