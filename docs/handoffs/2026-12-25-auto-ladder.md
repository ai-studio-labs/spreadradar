# Auto-ladder builder (v0.88) — the window arms itself

**Date:** 2026-12-25 (executor lane)
**Status:** SHIPPED — 348/348 tests green, live dry-run reproduced the manual Dec 26 curation exactly (49/49, zero diff), deployed + schedule verified ENABLED.
**Operator go:** "yes - we need to automate" (2026-12-25) — automating the morning pair-loading ritual.

## Why

The BTC window's pair set came ONLY from the hand-curated `CURATED_US_PAIRS` list, refreshed each
morning by an agent-run ritual (audit → append → test → deploy before 12:44 PM PT). When the ritual
slipped, the window died: **2026-12-25 the cloud run tripwired at 12:45:04 PM PT
(`No active BTC ladder pairs settle on 2026-12-25`) and the whole window exited in one second** —
while Kalshi sat there with the Dec 26 daily fully listed and quoting (created 10:01 UTC). Cron
delivery had proven unreliable (clock lag all week), so a third reminder was not a fix. The operator
called it: automate.

## What shipped

New module `apps/executor/src/micro-arb/ladder-build.ts`:

- **The manual ritual's audit, ported 1:1.** Expected settlement wording is built from the strike
  number ALONE (the exact templates of `scripts/audit-btc-ladder.ts` +
  `scripts/audit-btc-hourly-ladder.ts`) and compared verbatim against both venues' live keyless
  APIs: Kalshi status/close_time/rules_primary/rules_secondary, PM US outcomes/active/closed/
  description/tick. A strike failing ANY check is **dropped and recorded** (the ritual's "shrink
  the band until PASS"), never traded on a guess.
- **Same bands:** daily spot±$3k on the 250 grid; hourly spot±$1k on the 100 grid (the band that
  actually traded on 2026-12-24, 21 strikes). Edges round up to the grid.
- **Same entry shape:** entries are built by the domain's own `buildBtcDailyUsPairs` /
  `buildBtcHourlyUsPairs` — identical eventKey/ticker/slug conventions, substantive
  `resolutionAudit` naming `auto-ladder-builder` as auditor, `expiresAt = closeTime`.
- **Lazy-hourly probing:** 3 rounds at 5-minute intervals, a FRESH live fetch per round (a cached
  "not listed yet" must not survive into the next round). Worst-case added latency at window open:
  10 minutes of a 4.5-hour window.
- **Floors (the tripwire's doctrine, automated):** build is ok only when the daily above-core ≥ 10
  AND total entries ≥ 25 (`TRADER_MIN_LADDER_PAIRS`'s default). Below that → `ok: false`, nothing
  arms, the run still retires. Automation widens WHERE pairs come from, never WHETHER they were
  audited.

`cloud-entry.ts` (cloud wrapper):

- The static tripwire stays the PRIMARY path. When it passes, the builder still probes the hourlies
  and writes the merged set (curated + auto-top-up, dedup by eventKey, curated wins) to
  `logs/auto-ladder-<date>.json`; when it fails, the merged set is pure auto-built. Either way the
  runner gets `ARB_AUTO_LADDER_FILE`.
- If NEITHER static nor auto-build can arm the run, the container still exits 1 — now with the
  failed auto-audit as a receipt line instead of a bare tripwire message.
- `TRADER_AUTO_LADDER=0` disables the builder (static-only behavior, previous semantics).
- `planUploads` now mirrors `auto-ladder-*.json` to the runs bucket — the full per-strike audit
  receipt (every round, every pass/fail) lands in S3 beside the ledger.

`runner.ts`:

- When `ARB_AUTO_LADDER_FILE` is set, the runner loads it (15-minute freshness TTL, JSON shape
  check) and re-validates EVERY entry through the existing `selectSessionPairs` live gates
  (non-sports, not-closed, YES-side Kalshi). A stale/broken file falls back to curated selection
  with a loud stderr line. The start banner + jsonl record name the auto-ladder provenance.
- Trading/evaluation/execution logic is untouched — only the pair set's SOURCE changes.

## Verification

- 35 new tests (`apps/executor/test/ladder-build.test.ts`): band/naming math, per-check mutation
  tests on all three audit templates, drop-and-record, dark-venues refusal, lazy-hourly re-probe,
  floors, file freshness/validation, merge dedup, receipt upload patterns. **348/348 green.**
- **Live dry-run against real venues (2026-12-25 ~2:55 PM PT):** `autoBuildWindowLadder` for the
  Dec 26 ladder armed **exactly the 49 pairs curated manually this morning — zero diff either
  direction** (`common: 49`) at spot $49,819.90. Hourlies correctly NOT armed (not listed yet,
  21 failure lines each). The automated audit reproduces the human ritual bit-for-bit.
- **Cloud shadow run in the real container (2026-12-25 ~3:00 PM PT, image 70f548a):** the builder
  probed 3 rounds at exact 5-minute intervals inside Fargate, hit the dark-venues floor
  (`daily above-core 0 < floor 10` — the Dec 25 daily had settled at 22:00Z an hour before the
  manual run), and the run refused cleanly, exit 1. It also caught live behavior no unit test
  could: hourlies 18 and 19 (6/7pm ET) **activated mid-run** (19/21 strikes armed each, two band
  edges not yet listed — drop-and-record working) and hourly 16 was correctly rejected as settled
  (42 failure lines). Two defects found and fixed from it:
  1. **Refusal receipts were CloudWatch-only** — the receipt upload lived behind the runner spawn,
     so a refused run lost its audit trail. Fixed: the refusal receipt file is always written and
     the S3 upload now runs on the refused path too (container exits 1 as before).
  2. **Open decision (operator): hourly-only fallback.** Today the daily was already settled while
     two hourlies were alive and audited — and the build refused anyway (daily anchor required).
     The scheduled 12:44 PM PT run always finds the daily alive, so this only bites late/manual
     starts; if you want "≥2 hourlies armed ⇒ trade without the daily anchor," say so and I'll
     relax the floor with a test.

## Ops notes

- Deploy gotcha (unchanged): commit BEFORE `./scripts/deploy-trader.sh -c traderScheduleEnabled=1`
  (the image tags HEAD at build time; the task def pins `:latest`).
- Tomorrow (Dec 26) triple-armed: static daily (f4d72ca) + auto-ladder top-up at container start +
  the 9:53 AM cron ritual as backstop. Any one of the three suffices.
- Scanner-lane note (Calder): the auto-ladder's band is computed around spot at 12:44 PT, so the
  trader's near-money strikes can differ from the cloud scanner's ±5% band (decision #6 tracks the
  trader's ladder). Divergence is cosmetic for alerts but worth knowing when reading receipts.
- Christmas finding: both venues skipped Dec 25 hourlies entirely (Kalshi `initialized`, PM US
  `closed`) — the builder handles that shape by design (daily-only arm, hourlies recorded as
  not-armed).

## Next in this lane

- v0.89 design (operator-visible before build): per-ladder attempt budgets — Dec 24 burned all 6
  attempts on one hourly in 9 minutes; reserve per ladder (e.g. hourly ≤2, daily ≥3).
- Calder's profit-completion changes 2+3 (depth gate, maker-completion) shadow-proofing.
