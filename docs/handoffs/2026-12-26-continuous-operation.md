# Continuous operation — the "go until I say stop" architecture (v0.90 plan)

**Date:** 2026-12-26 (operator-approved: "I like your opinion - lets do that")
**Status:** APPROVED, build order below. Cutover to the new schedule requires the standing-approval
widening to be recorded at deploy time (same style as decision #4, 2026-12-21).
**Trigger:** the afternoon session couldn't arm — hours 19/20 activated *after* the day's only
window. Operator asked what it takes to stop arming/re-arming and trade continuously.

## The architecture: ladder-per-task, not one immortal process

EventBridge kicks a **fresh Fargate task every hour on the hour**. Each task:
1. Auto-ladders (v0.88) — arms whatever is real at that moment: the live hourly(s), the daily
   near settlement, later hourlies as they activate (3 probe rounds still fit inside an hour).
2. Lives only until its last armed pair's settlement — then exits, uploads receipts.
3. Inherits every existing lock: $5 clip, auto-unwind, kill switch, non-sports only, maker mode.

Why this shape: it matches the venues' own market lifecycle (hourly ladders are born and die
hourly), bounds every task's blast radius, needs NO mid-session hot-add machinery, and produces a
clean per-ladder receipt. Coverage ≈ 23/7 with minute gaps — effectively continuous.

## Build order (executor lane)

1. **Hourly scheduler** — new EventBridge schedule (or a small "dispatcher" rule) firing
   `cron(0 * * * ? *)` with the same container; cloud-entry already tripwires/falls-forward.
   The 12:44 PM PT window schedule STAYS as the flagship session until the new model proves out.
2. **Anchor relaxation for continuous mode** — an hourly task that finds exactly ONE live hourly
   should trade it (a normal window for that ladder), unlike the extended window which expects
   daily+hourlies. New env `TRADER_ALLOW_SINGLE_HOURLY=1` set by the hourly schedule only.
3. **Persistent daily breaker** — realizedPnl ledger mirrored to S3 and read at task start, so
   "daily loss" means the calendar day across N tasks; enables raising the attempt cap per task.
4. **Auto-pause circuit breakers** — stop-and-page conditions: N consecutive unwind losses,
   any unknown-order halt, venue error storms, balance drift vs ledger. "Until I say stop" must
   also mean "it stops itself when it shouldn't trade."
5. **Cutover + standing approval record** — flip primacy to the hourly model, document the
   widened approval, keep `scripts/trader-cloud-pause.sh` as the operator's stop button.

## The economics (operator's framing, confirmed)

Proving "small capital grows X% compounded" at $5 clips DOES scale — the percentage holds while
our size is small relative to the mispriced book's depth. The scaling ceiling is **gap
liquidity, not strategy**: each mispricing has a finite number of wrong-priced contracts, and
at large clips our own orders become the closing force. We already measure displayed depth on
every signal (the v0.89 depth gate), so clip-scaling becomes a data exercise, not guesswork.
Also noted: returns cluster around settlements (lumpy daily, smooth weekly). Scale path stays:
proof (3–5 reconciled two-legged fills) → $50/exchange → $250 as receipts accumulate.

## Non-goals

- Sports real-money: permanently out of scope (operator doctrine, CA resident).
- PM-International execution: permanently out of scope.
- Mid-session hot-add: deliberately rejected (ladder-per-task replaces it).
