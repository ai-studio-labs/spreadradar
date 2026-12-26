# Profit-completion spec — from "leg 1 fills, leg 2 misses" to "both legs fill" (2026-12-24)

**For:** executor session (implements). **From:** scanner/infra session, on the operator's direction ("whatever it takes").
**Why now:** the 2026-12-24 hourly session produced the project's first FILLED legs — and a perfect failure signature. 6 attempts, 6 signals (KXBTCD-26DEC2416 hourlies): **Kalshi filled 4/4, PM US filled 0/6**, 4 auto-unwinds, session P&L **−$0.5038**, Kalshi cash −$0.5054 (a 0.16¢ ledger-vs-cash gap to also reconcile — likely unwind fee accounting). The arb math was right in every attempt; completion is the whole game. Operator's goal: the first receipted PROFIT — "yes, we made money with arbitrage" — then shout it.

Today's ledger (`s3://traderstack-traderruns7ed4cac6-umgzrqmizxme/runs/2026-12-24/…/micro-arb-live-ledger.jsonl`) is the fixture set: T48299.99 / T48399.99 (YES_KALSHI__NO_PMUS, K filled @0.81/@0.49, PM missed @0.86/@0.55) and T48599.99 ×2 (NO_KALSHI__YES_PMUS, K filled @0.87/@0.62, PM missed @0.09/@0.34). Two no-fills both-legs-missed. Use these shapes in tests.

## Change 1 — fragile-leg-first with abort (stop the bleed)

PM US is the miss-prone venue (0-for-6), Kalshi is the reliable one (4-for-4 at our limits). Fire **PM US first**, await its reconciled result, and only on a confirmed fill send the Kalshi leg. On PM no-fill: **abort — no Kalshi order at all**, cost $0.00, session keeps watching. This alone converts today's −$0.50 into ≈$0.00 on identical signals.

- Today's concurrency (allSettled both legs, ca2b3a8) becomes Mode A sequencing: PM IOC → reconcile → (filled ? Kalshi IOC : done).
- Stranded-side flip: if Kalshi misses AFTER PM filled, unwind the PM leg with the existing single-leg machinery (verify the unwind path is venue-agnostic; it was built Kalshi-first).
- Serialize cost ≈ +100ms on leg 2; Kalshi depth absorbs it. Measure detection→fill latency in the ledger (`preflightAgeMs` style) to confirm.
- Keep the durable pre-order ledger write and idempotency keys exactly as they are.

## Change 2 — PM depth gate (quality filter)

From the session's WS book cache, require PM displayed depth at the quoted price ≥ the clip (suggest ≥1.5× clip) before a plan may fire. Mirage quotes for 1–2 lots must die at the gate, not at the order endpoint. Log rejected-by-depth as a new ledger/record line so we can measure how many attempts the gate eats.

## Change 3 — maker-completion mode (the profit-locker)

For **wide gaps only** (suggest worst-case net ≥ 1.5–2% AND gross ≥ 4%), stop racing PM takers entirely:

1. Take the Kalshi leg (taker — the deep, reliable book).
2. **Rest a PM US limit order at the price that completes the arb** (combined cost ≤ $1.00 minus fees with ≥0.5% worst-case margin) with a TTL (suggest 20–30s), cancel-on-expiry.
3. PM US makers pay **zero fees** (verified 2026-12-20: makers 0, taker Θ=0.0695) — completion is cheaper than today's taker math and the planner's fee gate loosens accordingly (recompute: Kalshi taker fee only).
4. PM fill → pair locked, settles $1.00, profit = $1.00 − combined − Kalshi fee. **That's the shout trade.**
5. PM no-fill by TTL → cancel, unwind Kalshi (existing backstop). Bounded cost ≈ one unwind round-trip.

Mode selection: config flag (`--maker-completion`) + gap thresholds; default off until shadow-proven. The resting order must respect the same session caps (it IS an attempt once placed). Adverse-selection note for the design: a PM maker fill without the Kalshi leg is the mirror of today's failure — same instant-unwind applies; keep total attempts bounded so worst-case day stays inside the $15 breaker.

## Guardrails (all unchanged)

Non-sports only, $5 clip, session attempt caps, $15 daily loss breaker, pre-write ledger, idempotency keys, no blind write retries, auto single-leg unwind, kill switch. Every new path gets regression tests from today's fixtures (PM-first abort on miss; PM-fill-then-Kalshi-miss unwind; maker fill completion; maker TTL expiry unwind; depth-gate rejection). Full suite green to a file with exit-code checked before commit.

## Rollout

1. Implement 1+2, shadow-verify, then live with the operator's go (his standing posture: ship it — but confirm in-session).
2. Implement 3, shadow a full window on hourlies (they flash often — today 6 signals in 9 minutes), then live on his go.
3. On the FIRST completed arb: message the operator immediately with the receipt (both fills, fees, net cents, settled or pending-settlement). The scanner/infra lane handles the shout post.

## Also while in live.ts

Reconcile the 0.16¢ gap: ledger realizedP&L vs Kalshi cash delta after unwinds — likely unwind leg fee accounting (Kalshi taker fee on the unwind sell, venue-reported `average_fee_paid` should already flow in per v0.77 — check the unwind path books it).

## Status

- **Change 1 (fragile-first): IMPLEMENTED on branch `feat/profit-completion` (a52bdd1)** by the scanner/infra session — ready for executor-lane review/merge. Composes with the executor lane's v0.83 position-reconciliation refinement (flat-positions + unreadable order = confirmed no-fill → abort, no halt). 4 regression tests; 313 total green. The attempt_start receipt carries `legOrder`. **Merged to main 2026-12-24 (e0dea3d) and live.**
- **Change 2 (PM depth gate): IMPLEMENTED 2026-12-25 (executor lane, main).** Gate lives in `session.evaluate()`: displayed PM US depth at the quoted price, on the side the plan would hit (BUY_LONG → YES ask size, BUY_SHORT → YES bid size), must cover `pmDepthFactor` × contracts before a plan may ticket (runner default 1.5, `--pm-depth-factor` / `TRADER_PM_DEPTH_FACTOR`, 0 = off). Rejects are counted in stats (`depthRejects`) and logged per pair (`pm_depth_reject` records). **Live with the next window — it only ever eats mirage attempts.**
- **Change 3 (maker-completion): IMPLEMENTED 2026-12-25 (executor lane, main), OFF by default until shadow-proven.** Env-gated: `TRADER_MAKER_COMPLETION=1` (+ `TRADER_MAKER_MIN_GROSS` 0.04, `TRADER_MAKER_MIN_WORST` 0.015, `TRADER_MAKER_TTL_SEC` 25, `TRADER_MAKER_MIN_MARGIN` 0.005). Qualifying plans take Kalshi taker first, then REST the PM US completing quote (price = min(margin cap rounded down to the tick, plan limit), GTC, TTL, cancel-on-expiry + two final reads for the fill race; maker fee booked from venue commission, $0 when absent). Kalshi miss = $0; every other shape (rejected/expired/partial rest, kill mid-rest) flows through the SAME shared tail as the IOC paths — residual unwind, P&L, attempt_end, halts. 12 new tests. **Rollout step 2 remains: shadow a full window on hourlies, then the operator's go for live.**
