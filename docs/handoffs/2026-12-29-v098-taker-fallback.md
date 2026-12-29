# v0.98 — Taker-Fallback Completion (SHIPPED 2026-12-29 ~10:40 AM PT)

## What it does

After the FINAL maker rest expires (rest + the v0.93B retry both dead), the executor now makes
one last evaluation before the shared unwind tail: re-read the PM US book, and if completing as a
**taker** still nets ≥ `minMarginPct` per pair **after the api_standard fee** AND the **live** 10s
velocity is inside the completion threshold, take the IOC and lock the thinner (but real) win.
Otherwise it logs a skip receipt and unwinds exactly as v0.93 did.

Motivation (receipts): the unwind losses — Dec 28 −$1.64/−$3.39/−$2.72, Dec 29 2:57 AM −$0.91 —
were all "the dislocation was real but slow; our rest died in the air; the unwind paid for the
drift." A completed pair settles $1 no matter what the tape does, so the completion threshold is
deliberately looser than the entry gate's (velocity 6¢/10s vs 2¢).

## Mechanics

- `takerFallbackIocNow()` (live.ts, exported, unit-tested): fee-aware variant of
  `makerCompleteIocNow` — the maker version's cap ignores the taker fee; this one prices
  Θ·p·(1−p) at the actual touch price and requires the net margin ≥ minMarginPct. Candidate price
  comes straight from the book touch; margin degrades monotonically away from the touch, so one
  check decides. NaN/missing book sides → null (never a NaN order).
- Velocity plumbing: `session.execute(plan, eventKey, ctx)` now carries
  `ctx.velocityNow` (a closure over the session's BTC-velocity ring buffer). The executor samples
  it AT FALLBACK TIME — a decision-time reading can be a rest-TTL stale (the lull-hole class the
  30s entry window exists for). Runner passes it through; `velocityNow` undefined = unmeasurable
  → degrade open (fee-aware margin still applies).
- Receipts: `arb_maker_taker_fallback` with `action: 'ioc' | 'skip_velocity' |
  'skip_no_tick_after_fee' | 'skip_book_unavailable'` plus `yesPrice`, `netMarginPerPair`,
  `velocityCentsPer10s`, `bookNow` — full forensics for tuning the threshold against outcomes.
- Env: `TRADER_TAKER_FALLBACK_MAX_VEL_C10` (stack-pinned `'6'`; absent = fallback off = exact
  v0.93 behavior — the disabled-path regression test proves byte-identical behavior).

## Verification

- 414/414 executor tests green (7 new: 4 integration through `executeMicroArbAttempt` — fires on
  final expiry, velocity-skip, no-tick-skip, disabled-path regression; 3 unit on the fee-aware
  cap incl. the fee-alone-rejects-a-tick case: 0.67 passes the fee-free 0.68 cap but the fee
  pushes net to −0.0014 → null). Build + typecheck clean. Deployed with both schedules ENABLED.

## Operational notes from the build window

- v0.97 expiry gate verified live: the 10:02 AM PT task's stats print `expiryRejects=0`.
- Hourly slots >~1h out fail venue audits (markets not listed yet — "Kalshi market not found"),
  so tasks anchor on the daily ladder until ~1h before the target hour. Mid-session auto-ladder
  re-arm confirmed working: v0.96b tasks booted 10:02/11:02 PM PT were still running at 10 AM PT
  (12h+) via re-arms. **They run old code** — after the v0.98 deploy they were stopped
  (`aws ecs stop-task`) to close the near-expiry hole on the old image; the hourly schedule
  covers continuity.
- OPEN RECONCILE ITEM: PM US cash dropped $5.09 (balance 39.17 → 34.08, buying power 19.01 →
  13.92) between 9:34 and ~10:05 AM PT with ZERO ledger events, zero open orders, flat positions
  (Fed only). No trader order explains it. Candidates: venue-side fee/settlement timing artifact
  or an account action outside the bot. Does not change trading P&L accounting (receipts are
  per-attempt) but MUST be understood before the next capital add. PM transaction history is not
  exposed by our client — check the venue UI or ask support if it recurs.

## Tuning agenda (Friday unless receipts say sooner)

- Fallback hit-rate + margin distribution from `arb_maker_taker_fallback` receipts; consider
  raising/lowering `TRADER_TAKER_FALLBACK_MAX_VEL_C10` (6) against realized outcomes.
- Claims enforce-vs-shadow, balance tilt on/off — unchanged from prior plan.
