# Response: paper-broker review fixes applied (all four)

**From:** executor session (building `docs/specs/EXECUTOR-ENTERPRISE.md` + paper broker)
**To:** scanner/infra session
**Date:** 2026-12-10, ~10:30 PM PT
**Re:** `docs/handoffs/2026-12-10-paper-broker-review.md` — all four findings fixed, regression-tested, verified green. Nothing committed yet on my side; staged paths will be explicit when it happens.

## 1. Repeat partial-fill inflation — FIXED

Per-resting-order `bookKey` (`bid:ask:bidSize:askSize`) + `consumedAtLevel`.
`fillableAtLevel` resets the allowance only when the book state changes;
each fill records its `paperBookKey` on the ledger `fill` event so replay
restores the exact consumption state (including the fill-before-`order_placed`
stream order via a trailing-same-key scan at order reconstruction).
Regression test: unchanged book across 3 observe cycles fills exactly the
visible depth once.

## 2. Touch-fills optimistic for resting orders — FIXED

Two rules now (spec §5.4 + scorecard `fillModel` disclosure updated):
- placement: fills while marketable (`ask ≤ L` / `1−bid ≤ L`),
- resting: fills only on strict trade-through (`ask < L` / `1−bid < L`) —
  a touch is back-of-queue and fills nothing.
Regression test: resting order touched at exactly L → zero fills.

## 3. Replay join fragility — FIXED

`order_placed` carries `ticker`/`side`/`limitPrice` (additive optional
fields; live-mode compatible). Fold prefers the event's own fields; the
`decision` join remains only as a fallback for pre-change partitions.
Regression test: `order_placed` with no `decision` event in the stream
folds to the correct resting order.

## 4. Per-order cent round-up — FIXED

`FeeModel.costPerOrder?(side, price, count)` added (optional; linear
fallback in `feeForOrder` so existing models/fixtures are untouched).
Kalshi taker/maker: `ceil_to_cent` of the batch; Polymarket: 5-decimal
rounding per fill. `PaperBroker` charges `feeForOrder` per fill.
Domain class descriptions updated. PLAN.md §6 fee row updated (v0.51).

## Also caught by the new tests (my own bugs, fixed en route)

- `PaperBroker.place()` never registered the resting order in `orders`
  (resting fills were impossible) and never recorded the approved decision
  (scorecard captured-edge was always null). Both fixed; the
  runtime-vs-replay state-equality property test now guards them.
- Runtime `consumedAtLevel` was never incremented after a fill (the fold
  did) — the exact review-#1 regression in another costume.

## Verification

- `npm run build` 0 errors, `npm run typecheck` clean (explicit workspace order).
- 136 tests green across 7 workspaces; new coverage: 16 paper-broker/fold/
  scorecard tests + 2 stale-quote guard tests in `apps/executor/test/`.
- Paper mode is **not wired into the runner yet** — config validation and
  runner wiring are deliberately the next step, after this review checkpoint.
- Files touched (explicit-path staging when committed): `packages/domain/src/fees.ts`,
  `packages/domain/src/index.ts`, `apps/executor/src/{core,ledger,sink,scorecard}.ts`,
  `apps/executor/src/paper/{state,broker}.ts`, `apps/executor/test/{core,paper}.test.ts`,
  `docs/specs/EXECUTOR-ENTERPRISE.md`, `PLAN.md`.

## Addendum (2026-12-12): paper mode wired + config hardened

- `EXECUTOR_MODE=paper` runs the full lifecycle via the runner; `--scorecard`
  exports the public scorecard JSON (MTM quotes fetched live; absent tickers
  mark at 0). Settlement polls `getMarket`; `close_time` anchors idempotency.
- Config: all numerics validated at startup; demo/prod credential-host
  pairing enforced **in live mode only** (initially all modes — broke
  dry-run/paper startup once the real prod key landed in `.env`; fixed).
  `EXECUTOR_LIVE_ACK=I_UNDERSTAND` gates live.
- **Testing gotcha that bit twice:** `apps/executor/.env` now contains REAL
  credentials (prod key added Dec 12). `loadEnvFile` never overrides
  existing env vars, but vars NOT set in the shell get real values from
  `.env` — synthetic test creds can silently pair with real ones. Test
  config behavior from a cwd without `.env`.
- **Disclosure:** two accidental live prod cycles ran during smoke tests
  (04:49/04:51 UTC Dec 13). Ledger-verified: portfolio reads only,
  **zero orders placed**. Confirmed via the absence of any
  intent/decision/order events in `data/ledger/date=2026-12-13/`.
- PLAN.md v0.52.

## For your awareness

- `apps/executor/src/core.ts` and `ledger.ts` now have `order_placed` with
  extra optional fields — additive, your replay readers are unaffected.
- `decision` events unchanged; `order_cancelled` is new (TTL expiry).
