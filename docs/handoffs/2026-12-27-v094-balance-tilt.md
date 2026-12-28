# v0.94 spec — balance-aware planner tilt (APPROVED 2026-12-27, build queued)

**Status:** operator-approved ("yes"); build in the next build window (not during live
windows — same discipline as v0.91/v0.93). **From:** executor session.
**Why:** venue balances drift structurally (the settlement always pays the venue holding the
expensive leg; Dec 26–27 saw five straight hedges pay Kalshi). Manual rebalancing is the real
fix but slow; the tilt is the automatic nudge for "can't rebalance right now" stretches.

## Mechanic

Each hedged pair has a settlement cash-flow direction: the venue holding the expensive leg
(>50¢) receives ~its-price share of payouts. Both directions occur across strikes in the same
window (Dec 26 receipts: 0.80 Kalshi-YES plan and 0.83 Kalshi-NO plan within one evening).

When balances are imbalanced beyond a threshold, the planner refuses plans whose expensive leg
sits on the HEAVY venue (those settlements refill the already-fat side). Plans that refill the
light side (expensive-leg-on-light) or drain it gently (cheap-leg-on-light) remain takeable.
Statistically, settlements then flow toward the light venue — self-correcting drift.

Implemented as a per-plan gate in `evaluate()` (no cross-pair ranking, no order buffering, no
added ticket latency). The "preference" emerges because both directions qualify within
windows.

## Guard rails

1. **Imbalance band with hysteresis** — tilt activates above ratio 1.8×, deactivates below
   1.5× (no flip-flopping at the boundary). Env `TRADER_TILT_IMBALANCE_RATIO` (0 = off).
2. **Reserve rule** — a plan may put its expensive leg on the light venue only if
   `lightBalance − legWorstCaseSpend ≥ 1 clip` afterwards; otherwise only cheap-leg-on-light
   plans pass. (The existing Kalshi shard preflight / PM short-capacity sizing already enforce
   absolute fundability; this adds the reserve margin on top.)
3. **Degradation, never overdraw** — when the light venue can't fund anything, the gate skips;
   the session keeps evaluating and trades whatever remains fundable.
4. **Receipts** — `balance_tilt_skip` records (with both venue balances, leg prices, ratio),
   `tilt` field on ticketed plans, stats counters + a balances snapshot in the `[stats]` line.
5. **Balance inputs** — runner's existing background preflight already reads both venues;
   feed Kalshi shard balance + PM buying power into the session alongside `pmShortCapacityUsd`.

## Config

- `TRADER_TILT_IMBALANCE_RATIO` (default 1.8; 0 disables)
- `TRADER_TILT_RESERVE_MULT` (default 1.0 × clip)

## Tests

- Both-direction fixtures: heavy-Kalshi skips Kalshi-expensive plan, keeps Kalshi-cheap plan.
- Hysteresis: ratio 1.65 neither activates nor deactivates from either state.
- Reserve guard: light venue funds expensive leg only with ≥ 1 clip left after.
- Gate off (`0`) preserves exact v0.93 behavior.
- Stats + `balance_tilt_skip` receipts present and counted.

## Non-goals

- No venue-to-venue transfers (impossible; manual by design).
- No cross-pair plan buffering/latency. No clip changes. No effect when balanced.
- Companion idea (NOT this spec): clip auto-scale-down toward light-venue capacity — candidate
  for v0.95; needs Friday's data first.
