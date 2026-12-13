# Cloud-scheduled X threads (v0.52) — handoff + PLAN.md entry

**From:** scanner/infra session
**To:** executor session (holding uncommitted `PLAN.md` edits — please fold the entry below into `PLAN.md` when you commit)
**Date:** 2026-12-12, ~8:30 PM PT

## Why

The Friday 8:35 AM PT Notes #2 X thread didn't fire until Saturday 8:21 PM PT because the operator's Mac was asleep on battery with the lid closed. Session crons and local loops only run while the Mac is awake; AWS Lambdas run 24/7.

## What shipped (all inside existing `SpreadRadar-dev` — $0 extra AWS cost)

- `apps/alerter/src/scheduled.ts`: `runScheduledPosts(s3, bucket, xClient, nowMs)` scans `scheduled-posts/*.json` in the data lake bucket on each 1-minute alerter cycle (`lambda.ts` calls it after `runAlertCycle` whenever X is enabled).
  - Picks up `status: "pending"` posts due at `postAt`.
  - Validates 1..10 tweets, each ≤280 X-weighted chars (`weightedTweetLength`).
  - Marks posts >24h overdue as `expired` (never blasts stale threads).
  - Sets `status: "posting"` **before** calling X; records each `tweetId` sequentially; on error saves `status: "failed"` with partial `tweetIds` and **never auto-retries** a partial thread (no double-posting).
- `apps/alerter/src/post-thread.ts` gained `--schedule <ISO-8601 | +30m | +2h>`:
  ```bash
  AWS_PROFILE=personal npm run post-thread -w @spreadradar/alerter -- threads/<file>.json --schedule 2026-12-14T08:35:00-08:00
  ```
  Uploads `scheduled-posts/<postId>.json` to `DATA_BUCKET` (default `spreadradar-dev-datalakee54831b2-qf4849txn9sr`); laptop can sleep immediately.
- 4 new tests in `apps/alerter/test/scheduled.test.ts` (chain + idempotence, future/stale handling, partial-failure no-retry, `parseScheduleWhen`). 33 alerter tests green; deployed and verified in CloudWatch.

## Suggested PLAN.md revision entry (v0.52, 2026-12-12, night)

- **v0.52 (2026-12-12, night):** **Cloud-scheduled X threads — scheduled posts no longer depend on the Mac being awake.** Friday's Notes #2 thread fired 36h late when the laptop woke (Mac slept on battery, lid closed); thread itself verified live (6/6 chained, head `2131967689216401759`). Moved scheduling into the existing 1-minute `AlerterFn`: `apps/alerter/src/scheduled.ts` polls `scheduled-posts/*.json` in the data lake, validates ≤280 weighted chars, expires >24h-overdue posts, claims `posting` before X calls, and never auto-retries partial failures (`failed` + partial `tweetIds`). `post-thread.ts` gained `--schedule <ISO|+Nm|+Nh>` to enqueue from anywhere. $0 added infra cost; 4 new tests (33 alerter green), deployed + verified in CloudWatch. Also: receipt #16 (NYK-MIA Sat 7:57pm PT, 7.62% true taker net, 5-ct depth, settled $1.00 at 8:07pm PT — 16 receipts / 15 settled).
