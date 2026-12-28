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

## v0.96 FOLLOW-ON (SHIPPED 2026-12-28 ~10:55 PT, `8e9aa6d`) — operator-directed, no Friday wait

Operator call: "at the rate we are losing money we won't have much left by then — analyze last
night now." Done the same morning.

- **Fast-tape gate (session.ts):** BTC proxy = the watch whose latest Kalshi mid is closest to
  50¢ (binary delta ≈ spot at the money); trailing-10s absolute mid move in cents. Maker-
  eligible plans above `TRADER_MAX_VELOCITY_CENTS_PER_10S` (runner default **2¢/10s**, 0=off)
  die pre-ticket with `velocity_reject` receipts; every ticketed maker plan receipts
  `velocityCentsPer10s`/`velocityProxy` so Friday tunes the threshold against realized
  outcomes. Gate is maker-path-only (IOC path holds ~1s); degrades open when unmeasurable.
  Default rationale: the two big Dec 28 unwind losers ran ≥2¢/10s sustained drift; quiet tape
  sits far below. A unit bug (per-ms vs per-10s) was caught by the new tests before ship.
- **Halved rest TTL:** `TRADER_MAKER_TTL_SEC: '15'` in trader-stack (was 25s+25s retry → the
  naked Kalshi leg was exposed ~52s through the 6:50 AM crash). Now ~15s+15s.
- One old-code hourly task (started 10:02 PT on `ab53b20`) runs out its ladder without the gate;
  its $30 day wall + $2 drag breakers are intact. All tasks from 11:02 PT on run v0.96.
- Suite 401 green. Deploy verified: schedules ENABLED, image `8e9aa6d`.

## Taker-fallback completion — SPEC ONLY, build decision after flagship receipts

When the maker rest (+retry) expires, instead of immediately unwinding the Kalshi leg, re-read
the PM book and, if completing as a TAKER still nets ≥ break-even after the api_standard fee
(gap persisted > 2×TTL), take the IOC and lock the smaller profit; unwind only if the gap has
closed. Converts phantom-book unwinds into thin wins exactly when the dislocation was real but
slow. Risks: taker-fee drag if it misfires on still-moving books (mitigate: require net ≥
minMarginPct AND velocity below a higher "completion" threshold at fallback time). Touch point:
`executeMicroArbAttempt` maker branch in live.ts after rest expiry, before `unwindNow`.

## Operator sequencing decisions (2026-12-28 PM)

- **Capital-add milestone:** next $60 deposit unlocks when all-time trading P&L reaches ≥ +$1
  (combined balances ≈ $61) — receipts-exact number, current −$6.89. No new money while losing.
- **Fed position tail (−20.16 NO on the Jan 27 FOMC, frozen):** treated as a SEPARATE issue from
  the trading ledger. If it loses (no hike → ~$6 net owed), the loss gets covered from trading
  winnings AFTER the capital add — a future condition, not a reserve set-aside now. If it wins
  (~85–89% implied), nothing to cover. Position stays frozen (no orders) until it settles.
