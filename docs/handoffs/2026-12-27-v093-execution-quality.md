# v0.93 spec — execution quality: fill more rests, expire fewer (2026-12-27)

**Status:** APPROVED 2026-12-27 (operator: "yes i agree with all of this"). **From:** executor session.
**Binding constraint (operator):** today's trading must not be interrupted — all work is
repo-local until the scheduled tonight deploy (after the last window closes ~midnight PT).
Ships together with v0.91 (overnight schedule, per-ladder budgets, claims) in ONE deploy.

**Why now:** the Dec 26 unwind anatomy is unanimous — all four one-leg losses came from the
same shape: Kalshi taker leg filled → PM maker rest sat 25s unfilled → expiry → spread-crossing
unwind (−$0.07/−$0.18/−$0.54; one accidental +$0.07). Every rest that GOT HIT completed a
hedge (+$0.70 total). The edge is in rest fills; the tuition is in rest expiries. These changes
attack the expiry side with zero new capital.

Locks unchanged: non-sports, clip $10/leg, wall $30, ≤6 attempts/session, maker thresholds
(gross ≥4%, worst ≥1.5%), kill switch, receipts append-only.

---

## A. Front-of-queue rest pricing

**Problem.** The rest is priced at the deep completing price (e.g., PM NO @ 0.14 when 0.16
suffices — Dec 26 attempt 91ea6a7e rested BUY_SHORT at YES 0.86). A rest 2¢ from touch has a
near-zero fill probability in a 25s window; takers take the front of the book, not our depth.

**Design.** Price the PM rest at `min(completingPriceCap, pmBestBidOnOurSide + 1 tick)`,
still bounded above by the existing worst-case margin rule (net ≥ `TRADER_MAKER_MIN_MARGIN`
after the clamp — the 1.5% worst-case gate keeps it positive). We trade 1–2¢ of gross edge
(the plan has 4–5% to spare) for a large fill-probability multiplier. Tick = $0.01 (PM US
min tick on these books; read from market metadata where available).

**Receipts.** `arb_maker_rest_start` gains `restPxSource: 'front_plus_tick' | 'cap'` and the
best-bid snapshot. Post-hoc metric: fill rate of front-priced rests vs the Dec 26 deep rests
(4/4 fills when hit-path taken — baseline expiry rate from Dec 26 ledgers).

**Tests.** Pricing unit cases: deep gap → front price; thin gap → cap binds; margin rule
still rejects below-minimum worst case. Fixture shapes from the four Dec 26 unwinds.

## B. One re-rest before unwind (the "second chance")

**Problem.** A rest expiry currently flows straight to unwind. If the gap still exists at
expiry, the completing quote is still wanted — we just asked the wrong 25 seconds.

**Design.** On rest expiry (or cancel-on-TTL): re-evaluate the plan against the CURRENT books
once. If the gap still qualifies (gross ≥ threshold AND worst-case ≥ threshold at current
prices, freshness ok): place ONE more rest (fresh TTL, re-priced per A). If that expires →
standard unwind tail (unchanged). If the gap has closed → unwind immediately. Hard cap: one
re-rest per attempt (no loops). The re-rest is a maker order ($0 fee) — the retry costs only
the gamma we already hold; bounded by the existing unwind-drag breaker.

**Receipts.** `arb_maker_rest_start` #2 carries `retry: 1`; attempts that complete on retry
show outcome `hedged` with two rest records. Stats counter `restRetries`.

**Tests.** Expiry + live gap → second rest; expiry + closed gap → immediate unwind (no rest);
second expiry → unwind; retry counter caps at 1; P&L accounting flows through the shared tail
unchanged.

## C. Maker-side liquidity preflight gate

**Problem.** We gate the TAKER side depth (1.5×). Nothing checks whether anyone actually
trades near where we'd rest. In an empty book, the whole attempt is a Kalshi-leg trap: fill
the taker, rest into air, unwind into air.

**Design.** Before the Kalshi taker leg fires on a maker-completion plan, require displayed
PM US depth within 2¢ of the intended rest price (side-adjusted) ≥ `clip × 1.5` — same shape
as the taker gate, measured at the REST location. Reject = zero writes, loud counter
(`maker_side_depth_reject`), same pattern as existing gates. With A's front pricing this is
naturally the top-of-book depth (usually the thickest). Factor env-overridable:
`TRADER_MAKER_DEPTH_FACTOR` (default 1.5).

**Tests.** Thin near-rest depth → reject before any order; deep → passes; env override pins.

## D. Expectancy analytics (read-only, ships tonight)

**What.** `scripts/arb-expectancy.ts`: reads the day's S3 ledgers, emits per-hour and
per-strike expectancy tables (attempts, hedged rate, avg hedge P&L, unwind drag, net) as JSON
+ a one-screen text summary. Zero writes, no cloud changes — decision support for later
threshold/hour tuning (the v0.94 lever). First table after tonight's deploy uses Dec 26–27
receipts.

## Rollout (no interruption, per operator)

1. Build all changes + tests locally (now). Today's windows keep running v0.92 untouched.
2. Mid-afternoon: one Fargate SHADOW RunTask of the new image (existing trader-shadow-run.sh
   pattern) — boots, auto-ladders, prints, trades nothing. Validates the container path.
3. **Deploy window: after the 23:02 PT task's receipts upload (~00:05 PT)** — one deploy with
   `-c traderScheduleEnabled=1 -c traderHourlyScheduleEnabled=1`; verify both schedules
   ENABLED + task-def env. The v0.91 overnight schedule arms immediately: the first new-code
   runs are overnight windows in thin books (near-zero qualifying plans by construction —
   receipts will show behavior before any real size returns at 12:44 PM PT tomorrow).
4. Tomorrow: flagship is the first live window on v0.91+v0.93; watch rest-fill rate vs the
   Dec 26 baseline (the metric that pays for this package).

## Verification plan

- `npm run build && npm run typecheck`; `npm test` (new clusters per change).
- `cd infra && npx cdk synth` offline check.
- Shadow RunTask clean boot + auto-ladder receipt.
- Post-deploy: schedules ENABLED re-verified; first overnight ledgers sanity-checked in the
  morning (zero or gate-eaten attempts expected overnight).
