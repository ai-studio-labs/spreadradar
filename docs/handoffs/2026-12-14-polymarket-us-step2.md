# 2026-12-14 — Polymarket US Step 2: live scanner + 10s in-game bursts

Author: Calder (scanner/infra session)

## What shipped

- **Domain (`packages/domain/src/matching.ts`):** added `CuratedUsPairEntry`, `CURATED_US_PAIRS` (7 Kalshi × PM US pairs, each audited verbatim against Kalshi `rules_primary`/`rules_secondary` and PM US market descriptions from `gateway.polymarket.us`), `isUsPairPollable`, and `isLiveGameWindow` (tip −15m through tip +4h). `CURATED_PAIRS` and the executor's Kalshi × PM Intl path are untouched.
  - PM US rules match Kalshi *more closely* than PM Intl: both settle ties to $0.50 and use a 48-hour postponement window with fair-price fallback (PM Intl uses fixed Tue/Wed 11:59pm ET 50-50).
  - PM US lists Thursday's `nfl-sf-lac-2026-12-17` (49ers @ Chargers) and Tuesday's `nba-sa-cle-2026-12-15` (Spurs @ Cavs) before PM Intl.
- **Storage (`packages/storage/src/types.ts`):** added `UsTickRecord` (`type: 'us_tick'`) and `AnyTickRecord = TickRecord | UsTickRecord`; `TickStore.appendTicks` accepts `AnyTickRecord[]`. `TickRecord` is unchanged so `apps/executor/src/backtest.ts` keeps compiling.
- **Ingest (`apps/ingest/src/us-core.ts`, `us-lambda.ts`):**
  - Reads PM US **`/book`** (not `/bbo`) because `/bbo`'s `bidShares`/`askShares` are whole-book totals, not top-of-book size.
  - Validates `parsePmUsOutcomes(market)[0] === entry.polymarketUsYesLabel` on every tick — PM US's `/v2/leagues/*/events` returns `outcomes` as a JSON-encoded string (`'["Steelers","Jaguars"]'`), handled in `parsePmUsOutcomes`.
  - Concurrency capped at 2 pairs with 120ms stagger + automatic 429/5xx retry with backoff in `PolymarketUsClient` (parallel bursts of 7 `/book` calls triggered PM US 429s in the first smoke test).
  - `UsPollerFn` runs on EventBridge `rate(1 minute)`: 1 tick when idle, 5 bursts spaced 10s apart (50s budget, 58s Lambda timeout) during live-game windows. Writes signals to the same S3 lake (`If-None-Match: *` dedupe).
- **Alerter & receipts:** Telegram, X, and `log.json` disclose the PM US `api_promo` fee profile (0.02085 effective coefficient through Dec 31, 2026; web tier-1 is 0.11). Receipts page FAQ updated for PM US availability and fees.

## Verified live

- `npm run build`, `npm run typecheck`, `npm test` (159 tests across 8 workspaces), and offline `cdk synth` all pass.
- Deployed `SpreadRadar-dev`; synchronous `UsPollerFn` invoke returned `{"mode":"live","ticks":28,"bursts":4,"newSignals":0,"errors":0}` and wrote real two-sided quotes + `/book` sizes for all 7 pairs to S3.
- Dana's first Kalshi trade settled: Seahawks beat Giants; cash balance **$10.47** (+$0.47 from $10.00).

## Open / next

- Temporary `ProbeFn` + `ProbeSchedule` (`apps/ingest/src/probe-lambda.ts`) is still deployed and self-expires at `2026-12-15T06:00:00Z` so tonight's full-game 5s dataset completes. Remove it from `infra/src/stack.ts` and delete `probe-lambda.ts` in the post-game cleanup.
- Operator live execution remains Kalshi-only per `AGENTS.md`; PM US is detection-only unless Dana explicitly changes that rule.
- `PLAN.md` and `AGENTS.md` hold the executor session's uncommitted edits — left untouched.
