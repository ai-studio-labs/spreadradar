# First live attempt — 404 halt on PM US order read (2026-12-22)

**Status:** reconciled to the cent. No exposure anywhere. One executor defect found and fix-spec'd — blocking the Dec 23 window until fixed.

## What happened (all times PT, receipts in `s3://traderstack-traderruns7ed4cac6-umgzrqmizxme/runs/2026-12-22/1797972303011/`)

The cloud TraderStack ran its first scheduled live window (task started 12:45:01, armed cloud-scheduled, 39-strike BTC ladder, $5 clip, 1 attempt, phrase of record `LIVE $5 2026-12-22`). At **1:05:15 PM** the trader fired its **first live attempt ever**:

- Pair `CRYPTO-BTC-ABOVE-47000-12-22-K-US`, direction **NO on Kalshi @ 0.34 + YES on PM US @ 0.62**, 8 contracts ($5 clip)
- Detection: cost 0.972 → **net edge 2.8%**; worst-case (protection-clamped) cost 0.9938 → **worst-case net +0.62%**, worst-case spend $7.68, worst-case net profit $0.0496
- Trigger `kalshi_ws`, Kalshi lag 0ms

Sequence (from the receipt jsonl):

| Time (Z) | Event |
|---|---|
| 21:05:15.060 | `live_signal` |
| 21:05:15.062 | `arb_attempt_start` (durable, pre-write) |
| 21:05:15.149 | PM US order `EG1MHZ3017DJ` created at the venue |
| 21:05:15.193 | First `GET /v1/order/EG1MHZ3017DJ` → **404 Order not found** → thrown |
| 21:05:15.412 | `stop`: halted (`Live attempt threw`) — 702,787 updates, 1 attempt, P&L $0.00 |

## Venue truth (read-only reconciliation via `scripts/reconcile-live-attempt.ts`)

- **PM US `EG1MHZ3017DJ`: `ORDER_STATE_EXPIRED`, 0 filled, $0.00 commission.** The order existed — the 404 was read-after-write replica lag (<44ms). The IOC simply didn't fill (book moved; the receipt shows bestGrossSeen hit 7% seconds earlier — a closing gap).
- **PM US account:** buying power **$9.05** (unchanged), no position on the slug, no open orders.
- **Kalshi: balance $10.4679 (unchanged = $10.47), zero orders in every status (active/canceled/pending/processing/settled), zero fills on `KXBTCD-26DEC2217-T46999.99`.** The Kalshi leg never landed — its in-flight placement was abandoned when the PM leg's throw killed `Promise.all` (code path `live.ts:654`).

**Both venues reconcile to the cent against the pre-flight record. No money moved.**

## The defect (two parts, both in `apps/executor/src/micro-arb/live.ts`)

1. **`resolvePmUsLeg` has no retry tolerance for a just-placed order read** (`live.ts:462-466`): the first `getOrder` 404 throws straight out of the function. PM US's read path lags its write path by ≥44ms, so the *designed* poll-to-terminal-state logic never gets a chance to run.
2. **Leg resolution races via `Promise.all`** (`live.ts:654-657`): a throw from either leg discards the other leg's in-flight resolution and skips the ledger `arb_leg_result` appends, the no-fill accounting, **and the single-leg unwind path**. Today that was benign only because the Kalshi leg hadn't reached the venue. Had Kalshi filled, the session would have halted with an unhedged leg and no unwind.

## Fix (SHIPPED 2026-12-22 evening, commit `ca2b3a8`, operator: "we need the order to work next time")

1. **`resolvePmUsLeg` never throws** (`live.ts`): 404/5xx/network on a just-placed order's reads are retried inside the existing 7-read / ~1.5s poll budget — the EG1MHZ3017DJ replica lag now costs a few polls, not the session. Unreadable after the budget → the existing `unknown` halt path.
2. **Legs resolve via `Promise.allSettled`** + an unknown-fallback: one leg's error can never again skip the other leg's result, the `arb_leg_result` ledger records, or the unwind.
3. **Semantic change — flatten the known leg on ambiguity:** when one leg is `unknown` and the other filled, the known fill now unwinds through the standard path before the session halts. Pre-incident code returned early, leaving a naked filled leg until a human noticed — untenable for an unattended cloud session. The ambiguous leg itself is never traded against, and the session always halts for manual reconciliation.
4. Tests: 3 new regressions (404→FILLED hedges; 404→EXPIRED is `no_fill` without halt; persistently-dead PM reads → Kalshi leg flattened + both leg records + halt) and 2 existing tests updated to the flatten-on-ambiguity semantics. **298 tests green**, build + typecheck clean.
5. Trader image rebuilt from `ca2b3a8` and `TraderStack` redeployed **with `-c traderScheduleEnabled=1`** — a plain redeploy would have silently reset the schedule to DISABLED and disarmed tomorrow. Schedule re-verified ENABLED (`cron(44 12 * * ? *)`, America/Los_Angeles). Fargate shadow re-validation: the new image boots and cloud-entry's tripwire runs correctly — it refused the run because the Dec 22 ladder expired at 2:00 PM PT settlement ("nothing left to arbitrage"), which is the designed behavior; the feed/order path was exercised live by this morning's window on the prior image and the delta is confined to error paths covered by the 298-test suite. The Dec 23 12:44 PM PT scheduled window is the full end-to-end validation on the hardened image (the Dec 23 ladder must be loaded by the evening audit ritual — if it isn't, the tripwire retires the run and nothing trades, which is also safe). Ops note: `aws ecs list-task-definitions --family-prefix` silently stopped matching (AWS-side, reproduced with `--cli-input-json`) — `trader-shadow-run.sh` now picks the newest registered definition and waits for the log stream before tailing.

## Ops notes

- The runner's fail-safe instincts were otherwise right: durable pre-write ledger, no blind retries, halt on ambiguity. The failure was *granularity* — treating a transient read replica lag as terminal ambiguity.
- First live attempt is a real milestone for the proof stage: the edge detection fired on a genuine 2.8%-net dislocation with real depth, the plan was protection-clamped to a worst-case-positive $0.05, and pre-trade persistence worked. The pipeline up to the venues is now exercised end-to-end; only the fill didn't land (normal for IOCs on closing gaps).
- Reusable tool: `scripts/reconcile-live-attempt.ts` — read-only venue reconciliation (PM order state/balances/positions + Kalshi orders-by-status/fills/balance). GETs only; never places or cancels.
- Balance state after the window: Kalshi **$10.47**, PM US **$9.05** — unchanged since funding.
