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

## Fix spec (next build, before the Dec 23 window — the schedule fires 12:44 PM PT daily)

1. Wrap the placed-order read in `resolvePmUsLeg`: 404/not-found on a just-placed id is retried inside the existing poll budget (e.g. tolerate up to ~2-3s across `PM_US_ORDER_STATE_POLLS`), then falls back to the existing `unknown` → halt path. The function never throws.
2. Resolve legs with `Promise.allSettled` (or a try/catch around the pair) so one leg's error cannot skip the other leg's result or the unwind: if leg A errored and leg B filled → unwind B exactly as today's missed-hedge path does.
3. Regression tests: (a) first `getOrder` 404, second returns `ORDER_STATE_EXPIRED`/filled → leg resolves from the venue state, no halt; (b) PM leg error + Kalshi leg filled → unwind runs, halt reason names the error leg; (c) `arb_leg_result` records appear for both legs even on error.
4. Rebuild, full test suite, then `scripts/deploy-trader.sh` so tomorrow's scheduled window runs the hardened image (schedule stays ENABLED; no infra change).

## Ops notes

- The runner's fail-safe instincts were otherwise right: durable pre-write ledger, no blind retries, halt on ambiguity. The failure was *granularity* — treating a transient read replica lag as terminal ambiguity.
- First live attempt is a real milestone for the proof stage: the edge detection fired on a genuine 2.8%-net dislocation with real depth, the plan was protection-clamped to a worst-case-positive $0.05, and pre-trade persistence worked. The pipeline up to the venues is now exercised end-to-end; only the fill didn't land (normal for IOCs on closing gaps).
- Reusable tool: `scripts/reconcile-live-attempt.ts` — read-only venue reconciliation (PM order state/balances/positions + Kalshi orders-by-status/fills/balance). GETs only; never places or cancels.
- Balance state after the window: Kalshi **$10.47**, PM US **$9.05** — unchanged since funding.
