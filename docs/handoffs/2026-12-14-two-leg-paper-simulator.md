# 2026-12-14 — Two-legged IOC paper simulator + fillability audit

Author: Calder (scanner/infra session). Implements and extends spec §5.6 (`EXECUTOR-ENTERPRISE.md`) without modifying any single-leg executor files (`broker.ts`, `state.ts`, `core.ts`, `runner.ts`, `ledger.ts`, `scorecard.ts` untouched).

## New files (all in `apps/executor`)

- `src/paper/two-leg.ts` — deterministic two-legged cross-venue paper simulator (`TwoLegPaperSimulator`), self-contained ledger events (`two_leg_attempt`, `two_leg_settlement`) under `two-leg-ledger/date=YYYY-MM-DD/part.jsonl`, pure `applyTwoLegEvent` / `foldTwoLegEvents` replay.
- `src/two-leg-scorecard.ts` — pure `computeTwoLegScorecard(state, config)` projection (cash, equity-at-par, residual unwind P&L, capture rate vs zero-latency benchmark, post-promo standard-fee sensitivity, coarse-sampling guardrail).
- `src/two-leg-runner.ts` — CLI replay over local `--data <dir>` or `--s3` (`DATA_BUCKET`), settles open packages against Kalshi, optional `--publish-bucket` writes `two-leg-scorecard.json`.
- `test/two-leg.test.ts` — 11 unit tests (clean fill, latency gate, leg-risk unwind, both missed, partial depth + residual unwind, unverified gap, cooldown, sequential abort/hedge, coarse-grid guardrail, replay idempotence).
- `package.json` — added `@spreadradar/storage: *` and `@aws-sdk/client-s3: ^3.700.0`.

## Execution model (conservative, $0 real orders)

- **Simultaneous mode:** fires both IOC limits at detection asks; confirms on first tick ≥ `detectedAt + latencyMs`. A leg whose ask moved above limit fills 0; still-marketable legs fill up to visible depth. Matched pairs lock $1.00 at settlement; unmatched residual is unwound immediately at the confirmation exit bid, paying taker fees twice.
- **Sequential mode (`--mode sequential`):** fires only at the lagging leg (default PM US), waits one `latencyMs` hop for fill confirmation, then sends the hedge IOC sized to the confirmed fill on the next hop. Avoids firing Kalshi into a sniped PM US quote.
- Self-contained `pairedCostWithFeesDollars` on each attempt event eliminates per-order fee proration drift on replay.

## Empirical findings from tonight's NBA replay (1,540 `us_tick`s, 03:02–03:55 UTC)

1. **Quotes are live matching-engine books, not stale read-cache:** PM US `/book` `transactTime` is the exchange's last book-update time; during Knicks–Rockets (6.15% net) PM US sat at 64/65¢ while Kalshi jumped to 73/74¢, then PM US repriced to 77/78¢ 28s later. Heat–Bulls showed 10.48% and 10.24% net windows closing 11s later.
2. **Fee math survives Kalshi per-order cent round-up at $100/leg clips:** promo ROI ~2.9–11.7% across the 9 detected windows; standard (post-Dec-31) PM US rates cut ROI by ~0.4–1.1 pts but the larger windows remain positive.
3. **Coarse-grid warning (critical):** `UsPollerFn` samples every 10s, so "500ms confirmation" actually lands **10.7–39.1s later** (`coarseConfirmations` flagged in scorecard + CLI warning). On that grid:
   - Simultaneous $100/leg: 9 attempts (1 clean, 3 leg-risk, 3 missed, 2 unverified) → **-$10.39 net** vs +$42.79 zero-latency benchmark (double Kalshi taker fees on 121–153 ct naked unwinds cost $4.34–$10.14 each).
   - Sequential PM US-first: 5 aborted-first ($0 loss), 2 leg-risk, 2 unverified → +$9.69, **but contaminated by 10–39s of directional price drift** (residual "unwinds" landed 28–39s later at higher prices). Neither number is a valid sub-second execution backtest.
4. **Conclusion:** 10s scanner bursts prove *quoted* cross-venue edges exist and are frequent in NBA, but **cannot validate sub-second execution**. Do NOT amend the `AGENTS.md` Kalshi-only live-execution guardrail on the basis of 10s replays.

## Recommended next step (before any live-execution discussion)

Build a **sub-second capture mode** for 1–2 live NBA/NFL games (e.g. Thursday TNF `NFL-SF-LAC-2026-12-17-K-US` or Tuesday NBA): 1s REST sampling on just those 2 pairs (staying well under PM US's 20 req/s limit) or a WebSocket book recorder persisting `transactTime` + top-of-book, then re-run this simulator on 1s ticks. Only after a multi-day 1s replay shows positive net P&L after leg-risk unwinds should Dana consider changing the repo's live-execution rule.

## Coordination

- `AGENTS.md` and `PLAN.md` still hold the executor session's uncommitted edits — untouched.
- Suggested `PLAN.md` revision entry for the executor session: *"v0.58: added two-legged IOC paper simulator + scorecard (`apps/executor/src/paper/two-leg.ts`, `two-leg-scorecard.ts`, `two-leg-runner.ts`) implementing §5.6 with latency, partial fills, residual unwind, and sequential hedge-on-confirm; flagged 10s tick-grid sampling limit and spec'd 1s/WebSocket capture as the gate for any execution decision."*
