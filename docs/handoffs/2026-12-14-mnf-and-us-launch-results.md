# 2026-12-14 — MNF 3-way probe results, first-night PM US launch & alerter fixes

Author: Calder (scanner/infra session)

## 1. Receipts & settlement

- Public receipts (`https://spreadradar.ailabs.it.com/log.json`): **32 total** (up from 20 at kickoff).
- **12 new Kalshi × Polymarket US receipts** across `NBA-MIA-CHI-2026-12-14-K-US` (8) and `NBA-NYK-HOU-2026-12-14-K-US` (4). **All 12 settled at $1.00** (Heat won, Knicks won).
- Edges ranged from **2.85% to 10.48% net** (PM US `api_promo` fee profile disclosed on every row via `feeProfileNote`, rendered on the receipts page).
- Largest quoted depth: Knicks–Rockets **6.15% net** (`sig_1938a7f884cdf667`, 34,869 ct, ~$2,143 max profit) and **3.34% net** (`sig_886b87cfb2acd3aa`, 17,849 ct, ~$596 max profit).

## 2. Full-game MNF 5-second probe (3,796 samples, 21:49Z → 04:09Z)

| Pair | Pre-game best net | In-game best net | Distinct ≥2% net episodes (in-game) | Longest episode |
|---|---|---|---|---|
| Kalshi × PM Intl | −3.05% (0 ≥2%) | **3.88%** | 3 | 5s |
| Kalshi × PM US | −2.44% (0 ≥2%) | **6.28%** | 5 | single sample (<5s) |
| PM Intl × PM US | −1.49% (0 ≥2%) | **7.05%** (5.05% at PM US web tier-1) | 9 | 21s |

- Pre-game was perfectly efficient across all three venues for 3.4 hours straight (2,056 samples, zero ≥2% windows).
- Every in-game window was a 5–21 second post-play latency dislocation (PM US slowest to reprice). Our 10s `UsPollerFn` caught 0 MNF receipts because none of the 5 Kalshi × PM US episodes were active at a 10s sample boundary — confirming why sub-second WebSocket capture (`pm-us-ws-recorder.ts`) is the right research tool for NFL.

## 3. Alerter bugs found in tonight's audit & fixed

**Symptom:** 10 of the 12 new NBA signals did not alert at detection; at `04:15–04:17Z` (~50–60 min late, after both games ended), `AlerterFn` flushed 12 backlogged signals to paid Telegram + X, and 10 more to free Telegram at `04:45–04:47Z`.

**Root causes:**
1. **`kickoffMs` used `min(quote.closeTime)`** (`apps/alerter/src/decide.ts`). PM US sets market `endDate` to **tip + ~4h** (expected game end, e.g. `04:59Z` for a `01:00Z` tip) and Kalshi uses **tip + 48h**. So `min` evaluated to `04:59Z`, making `isStaleInGame` treat 56-minute-old signals as "pre-game" (`stale = false`) instead of skipping X.
2. **60-minute per-event cooldown on X** (`ALERT_COOLDOWN_MINUTES=60`) suppressed every follow-up signal for a game after the first tweet, banking a backlog that dumped when the hour elapsed.

**Fixes shipped & deployed:**
- `kickoffMs` now resolves the audited scheduled start time from `CURATED_US_PAIRS` / `CURATED_PAIRS` first (falling back to `min(closeTime)` for uncurated pairs).
- Added `inGameXCCooldownMs` (`IN_GAME_X_COOLDOWN_MINUTES=5` in `AlerterFn`): once a game has started, X posts per game are rate-limited to one per 5 minutes instead of 60; pre-game/macro keeps the 60-minute cooldown. Stale in-game signals (>15 min after true tip) are now reliably marked `xSkippedAt` and never tweeted.
- Regression tests added in `apps/alerter/test/decide.test.ts`. All **184 tests** pass.

**Note for Dana:** the 12 late X posts from `04:15–04:17Z` are still on `@ailabsitx` (timestamps inside each tweet match `log.json`, so the receipts are consistent, but the burst was late). Can be deleted manually if desired.

## 4. Infra health & cleanup

- `UsPollerFn`: 227 invocations tonight, max duration **45.82s** (58s timeout, no overlaps/timeouts).
- The 72 HTTP 429s all occurred before authenticated mode was wired; after deploying `PM_US_SECRET_ARN`, zero 429s.
- The 3 settled Monday pairs (`PIT-JAC`, `MIA-CHI`, `NYK-HOU`) were retired (`active: false`) after PM US delisted them from `/v2/leagues/*/events`. Future improvement: auto-skip (with a single info log, not an error every 10s) when a pollable pair past `closeTime` is no longer returned by PM US league events.
- Temporary `ProbeFn` + `ProbeSchedule` removed from `infra/src/stack.ts` and `apps/ingest/src/probe-lambda.ts` deleted (MNF already settled, so no reason to idle-poll until 06:00Z). Deployed `SpreadRadar-dev` cleanly.

## 5. Suggested `PLAN.md` revision entry (for executor session — do not edit `PLAN.md` here)

*v0.60: First-night Kalshi × PM US launch — 12 receipts (all settled $1.00, up to 10.48% net); full-game MNF 5s probe archived; fixed `kickoffMs` for PM US tip+4h `endDate` and added 5-min in-game X cooldown (`IN_GAME_X_COOLDOWN_MINUTES`); retired temporary `ProbeFn` and 3 settled Dec-14 pairs; added PM US Ed25519 auth + zero-dep WebSocket recorder (`pm-us-ws-recorder.ts`) + two-legged paper simulator for sub-second capture research.*
