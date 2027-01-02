# v1.04 — Telegram retry + "Daylight" macro Fed shadow window (2027-01-01)

**Commit:** `1fb4cd7` (deploy in the 5:15 PM PT window; one-shot cron `01MB9FHMS0RZX6BV6KZ1FCP300` fires 5:13 PM PT as the deploy reminder).

## Why (operator directive 2027-01-01)

"More chances, more successful trades." The receipts diagnosis: BTC hourlies are the most-policed books
in the fleet (two venues' MM bots quoting the same CF Benchmarks index) — tradable gaps live ≤0.13 s,
and 36 h of tape (17 attempts, zero fills, one −12¢ unwind) showed both gate regimes (fast tape → 3,094
velocity rejects; calm tape → 320 depth rejects at a 9%-gross flash). **Gap persistence lives where
repricing is slow** — event/politics markets and sports in-game. v1.04 = the first slow-venue universe.

## What shipped

1. **notify.ts — network retry-once** (`sendWithNetworkRetry`): 3 s backoff, retries only
   network-level failures (`fetch failed`/timeout/DNS/socket — Fargate→api.telegram.org blipped 3× in
   2 days and silently ate attempt pings). Telegram 4xx never retries. +2 tests (263 executor green).
2. **infra TraderStack — third schedule `spreadradar-trader-macro-fed`** (CDK ids MacroTask /
   MacroFedWindow): fires 06:07 PT daily, 12 h duration (TRADER_DURATION_SEC=43200), container command
   `cloud-entry.ts --event FED-JAN-2027-NOCHANGE-K-US --event FED-JAN-2027-HIKE50-K-US [--shadow]`.
   - **Shadow-first per doctrine.** Live flip = `-c traderMacroLive=1` on a deploy (drops `--shadow`).
   - Env vs the BTC task def: `TRADER_CLIP_USD=5`, `TRADER_MIN_TICKET_NOTIONAL_USD=1.5` (slow books
     legitimately ticket 2 contracts of a ~80¢ Fed share), `TRADER_MAX_VELOCITY_CENTS_PER_10S=100` +
     `TRADER_TAKER_FALLBACK_MAX_VEL_C10=100` — **the velocity proxy is BTC-driven; gating event books
     on BTC tape wrongly rejects slow-venue plans.** vel is still logged in stats for review.
   - Same locks: $30 calendar-day wall (day-PNL seed is global), $2 unwind drag, maker-completion,
     size-to-depth, 15-min expiry gate, kill switch, receipts sync.
   - **FED-JAN-2027-HIKE25-K-US deliberately excluded** — the operator's frozen PM position
     (short 20 YES on the 25bp-increase market, margin $20.16) lives there; no inventory/baseline
     entanglement.

## Reconciliation (2027-01-01, read-only venue reads)

Kalshi $30.3042 (shard 2) · PM $39.01 cash = $18.85 buying power + $20.16 Fed margin. Books tie within
~$1.3 of venue-only fees: visible $69.31 vs ~$70 deposited (operator added ~$10 to PM on 2027-01-01 —
buying power went $9.51 → $18.85 in one hour with zero ledger events). Ledger −$16.54 + Fed short-sale
proceeds ~$17.14 reconciles the rest. **The Dec 29 "PM phantom −$5.09" open item is this same class:**
position proceeds hit venue cash without a ledger event — closed, no rogue orders.
**Do NOT re-add the "venue UI check before next capital add" gate as a blocker; the books are true.**

## Deploy + verify

```
bash scripts/deploy-trader.sh -c traderScheduleEnabled=1 -c traderHourlyScheduleEnabled=1 \
  -c traderMacroScheduleEnabled=1
```
(NEVER deploy without all three flags — a bare deploy resets every schedule DISABLED.)
Verify: `aws scheduler list-schedules` → 3 ENABLED; first macro task 2027-01-02 06:07 PT; shadow
receipts land under `runs/<date>/<ms>/micro-arb-shadow-*.jsonl` (streamPrefix `macro` in
/spreadradar/trader). Live macro flip requires the operator's explicit go after shadow receipts.

## Receipts to read tomorrow

- `bestGrossSeen` / tickets per pair — does NOCHANGE (liquid, ~80¢) produce qualifying gaps?
- `pm_depth_sized_down`/`maker_depth_sized_down` — does the $1.50 floor + 1.5× factor ticket real
  sizes, or dust-reject everything (HIKE50's 2–3¢ books almost certainly reject — that's correct)?
- If shadow tickets qualify cleanly ≥ a handful of times: ask the operator for the live flip.

## Open items

- **Sports first real-money game** (Friday protocol): re-shadow tonight's game → receipts → operator go
  → per-game `TRADER_ALLOW_SPORTS_LIVE=1` arm. Velocity threshold for sports from the 20–22¢/10s band
  measured on the Dec 30 PHI-PHX shadow.
- **BTC fleet**: unchanged, still the proof lane (operator decision 2027-01-01: keep, demote; revisit
  only on multi-universe receipts).
- **ETH port**: banding healed in the 2027-01-01 re-probe; hourly port + local shadow now pass.
  See `2027-01-01-census-v2-eth-hourly.md`. Cloud shadow remains the next gate.
- **Telegram heartbeat ping** — SHIPPED 2027-01-01 in v1.04b (`dd14ffe`): new `heartbeat` kind fires once daily at the macro task's 06:07 PT boot (explicit-selection tasks only — no stack/env change).

## Tomorrow's runbook (2027-01-02)

1. **06:07 AM PT** — macro task boots on `:latest` (`dd14ffe`): heartbeat ping (Telegram) + Fed shadow starts. Verify receipts land under `runs/2027-01-02/*/micro-arb-shadow-*.jsonl` (streamPrefix `macro`).
2. **Midday** — read macro receipts → if qualifying tickets are clean (no depth-dust everywhere), operator go → live flip: `bash scripts/deploy-trader.sh -c traderScheduleEnabled=1 -c traderHourlyScheduleEnabled=1 -c traderMacroScheduleEnabled=1 -c traderMacroLive=1`.
3. **~10:30 AM PT (pre-game)** — WAS-JAC shadow via run-task (sports velocity threshold ~24¢/10s from the Dec 30 PHI-PHX measurement):
   `aws ecs run-task --cluster spreadradar-trader --launch-type FARGATE --profile personal --region us-east-1 --network-configuration "awsvpcConfiguration={subnets=[<public subnet>],securityGroups=[sg-06973ffc83cef6c80],assignPublicIp=ENABLED}" --task-definition <BTC task def ARN> --overrides '{"containerOverrides":[{"name":"trader","command":["npx","tsx","apps/executor/src/micro-arb/cloud-entry.ts","--shadow","--event","NFL-WAS-JAC-2027-01-02-K-US"],"environment":[{"name":"TRADER_MAX_VELOCITY_CENTS_PER_10S","value":"24"},{"name":"TRADER_CLIP_USD","value":"5"},{"name":"TRADER_DURATION_SEC","value":"21600"}]}]}'`
   (BTC task def env already has the rest; the game runs 1:30 PM PT, so a 10:30 AM start covers pre-game + in-game.)
4. **Evening** — shadow receipts → operator go → first real-money sports game per the v0.99 gate (per-game arm, $5 clip).
