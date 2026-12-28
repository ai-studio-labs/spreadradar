# v0.95 overnight-fixes bundle (SHIPPED 2026-12-28 ~09:45 PT)

**Status:** committed `fdefcfa`, deployed midday 2026-12-28 (before the 12:44 PM PT flagship),
schedules verified ENABLED. **From:** executor session. **Suite:** 397 green (+7).

## What broke overnight (first full 0–23 hourly coverage on v0.93 code)

Dec 28 PT-day receipts (all in `runs/2026-12-28/`, verified): 18 attempt outcomes, day P&L
**−$2.63** — hedges +$0.8528 (00:50) / +$1.2828 (02:52), a +$0.6039 unwind that *gained*,
unwinds −$1.6416 (00:46) / −$0.3430 / −$3.3866 (06:50). The −$3.39 unwind tripped the $2
drag breaker at 06:57 PT and correctly halted that task. v0.93B retry fired in both
directions again (one save: PM filled 4s after re-rest → +$1.28).

Three structural defects, two fixed in this bundle:

1. **Telegram notifier 400'd every ping since Dec 27 ~6:43 PM PT** — `parse_mode: HTML`
   rejects a bare `<`, and reject reasons contain comparisons like `1.2x < 1.5x`.
   The operator's phone was silent all night. **Fixed:** `notify.ts` escapes `& < >` in all
   dynamic text; `notify.test.ts` pins it (bare-angle-bracket regex over every message shape).
2. **Day-breaker seed staleness → drag-halt evasion.** Session ledgers only reached S3 when a
   task exited (~4.5h after start — the ladder's last-pair-close + grace), so the hourly task
   booting 07:12 PT seeded `+$0.4940` while the true day P&L was already −$2.63 with the drag
   breaker tripped — it kept trading on a halted day. **Fixed:** cloud-entry now mirrors the
   session logs to the runs bucket every 60s (`TRADER_RECEIPT_SYNC_SEC`, 0=off; full-file
   overwrite of this run's own keyPrefix, so no cross-task clobber). Next task's seed is
   fresh within ~2 min. Bonus: receipts are now near-real-time for analytics.
3. **NOT fixed — overlapping hourly tasks.** Every hourly task lives until its ladder's last
   pair close (~4.5h), so ~5 tasks run concurrently, each scanning all remaining slots of its
   window with a per-SESSION attempt budget (3-of-6) — two tasks can double-arm the same
   ladder. No double-arm seen in Dec 28 receipts, but it is a live risk. The v0.91.3 S3
   claims system (shadow mode, accuracy verified tonight — claims logs in every session
   folder) exists exactly for this: **enforce-vs-shadow decision goes to Friday's judgment**.

## v0.94 balance tilt — BUILT, SHIPS OFF

Per the approved spec (`2026-12-27-v094-balance-tilt.md`): gate in `evaluate()`, activates at
`TRADER_TILT_IMBALANCE_RATIO` (hysteresis ×1.5/1.8), skips plans whose expensive leg (>50¢)
settles on the heavy venue; expensive-on-light needs ≥ `TRADER_TILT_RESERVE_MULT` × clip left
after worst-case spend; a light venue under one clip bypasses the gate (fundability gates
rule); `balance_tilt_skip` receipts + `tilt` field on ticketed plans + stats counters and a
`kBal=` snapshot in `[stats]`. 4 new tests (both directions, hysteresis, reserve + bypass,
gate-off exact-v0.93). **Env: `TRADER_TILT_IMBALANCE_RATIO` unset = 0 = off** — Friday's
judgment turns it on (PM $27.96 BP vs Kalshi $23.21 = 1.6× — inside the band but close).

## Operator-visible

- Telegram pings work again — first live attempt after deploy should ping the channel.
- `[stats]` lines gained `balanceTiltSkips=` and `kBal=$`.
- CloudWatch entry logs gained periodic receipt sync (silent when nothing changes).
- Fed position: still frozen, unchanged (−20.16 NO, margin $20.16, settles Jan 27 2027 FOMC).

## Friday judgment inputs now queued

Rest-fill rate old vs v0.93 retry code (receipts: `arb_maker_retry` lines), per-hour unwind
clusters (`scripts/arb-expectancy.ts --date 2026-12-26..28`), clip step-up decision,
claims enforce-vs-shadow, tilt on/off. Day P&L history: Dec 26 −$0.52 · Dec 27 −$2.34 ·
Dec 28 (in progress, −$2.63 at 09:15 PT) — all-time −$2.86 + today's drift.

## Deferred idea — directional momentum trading (operator hunch, 2026-12-28 AM)

**Note, not a commitment:** when fast tape is detected, is there a buy-low-sell-high directional
play in front of us? Executor's position: fast tape is where our *structural* edge (cross-venue
lag) is biggest — the monetizable version is faster completion (taker-on-both-legs when gap >
fees), not direction bets. The venues' books reflect a move only after informed flow has acted,
round-trip taker fees (~7% PM) destroy scalps at $10 clip, and hourly binaries add a settlement
clock — a 2-minute hold is a settlement bet, not a scalp. If revisited: SHADOW MODE FIRST
(receipts over ≥1 week, expectancy after fees), doctrine 3–5 proofs before any real money.
