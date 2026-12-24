# Hourly BTC window extension (v0.86) — 2026-12-23

**Lane:** executor (apps/executor + packages/domain + infra TraderStack). **Operator decision 2026-12-23:**
"Build it — 6 attempts" — extend the daily cloud window through the 6/7/8 PM ET hourly BTC
settlements. The $15 daily-loss breaker is UNCHANGED and remains the real blast-radius control;
every attempt is still worst-case-positive by construction.

## Why

Proof stage = 3–5 two-legged fills; the daily 5pm ET ladder gives one settlement event per day.
Kalshi lists hourly BTC dailies (KXBTCD, exchange_index 2 — the funded shard) and PM US lists the
matching hourlies (`btc-above-hr-{utcDate}-{HHMM}z`, horizon "hourly", strikes every $100). One
window can now watch **four settlement events**: daily (5pm ET) + hourlies at 6/7/8 PM ET.

## Settlement-equivalence audit (done 2026-12-23, before any code)

Read verbatim on BOTH venues against the settled 10pm ET pair (KXBTCD-26DEC2322 ×
btc-above-hr-2026-12-24-0300z): identical index (CF Benchmarks BRTI), identical window (60 BRTI
prices in the last minute before the hour), identical statistic (simple average, cent rounding).
Boundary carries the daily-ladder equivalence: Kalshi "above X−0.01" ⟺ PM US "at or above $X
(exactly equal settles Yes)". `scripts/audit-btc-hourly-ladder.ts` encodes this as expected wording
built from the strike + hour alone — **dry-ran against the settled pair: PASS 30/30**.

## What shipped (all pushed; tests 305/305 green, build + typecheck + synth clean)

- `packages/domain/src/matching.ts` — `buildBtcHourlyUsPairs` (ABOVE-only; hourly RANGE pairs stay
  unaudited until their wording is verified per-event). eventKey `CRYPTO-BTC-ABOVE-HR{estHour}-…`
  keeps the ladder-date selection rule intact. Each ladder self-retires at its own settlement.
- `apps/executor/src/micro-arb/session.ts` — `evaluate()` now skips any pair at/past
  `microArbPairClosesAt` (mid-session expiry; previously only selection-time was checked and the
  runner died at the earliest close anyway). Covered by 2 new tests.
- `apps/executor/src/micro-arb/runner.ts` — stop timer `Math.min` → `Math.max` over pair closes:
  the session outlives the 5pm ET daily close (ends at the last hourly close instead).
- `apps/executor/src/micro-arb/live.ts` — `MICRO_ARB_MAX_ATTEMPTS_PER_SESSION` 3 → 6 (operator
  2026-12-23). `$15` daily-loss breaker unchanged.
- `infra/src/trader-stack.ts` — `TRADER_MAX_ATTEMPTS: '6'`, `TRADER_DURATION_SEC: '16260'`
  (12:44 PM PT + 16260s = 5:15 PM PT backstop; the runner self-stops at the 8pm ET hourly close
  = 5:00 PM PT first).
- `scripts/audit-btc-hourly-ladder.ts` — hourly verbatim auditor. Usage:
  `npx tsx scripts/audit-btc-hourly-ladder.ts --date 2026-12-24 --hour 18 --min 44000 --max 50000`
  (`--allow-settled` for dry-runs). EST hour → UTC close = hour+5 with date rollover (18→23:00Z
  same day; 19→00:00Z next; 20→01:00Z next) — the PM US slug carries the UTC instant.

## Morning ritual (before 12:44 PM PT)

1. Kalshi lists the hourlies (`KXBTCD-26DEC2418/19/20`) some hours ahead. Once listed, audit each:
   `--hour 18`, `--hour 19`, `--hour 20` over the strike band near spot (spot check first:
   `curl -s https://api.coinbase.com/v2/prices/BTC-USD/spot`). PASS = load pairs.
2. Append `buildBtcHourlyUsPairs({...})` entries (audited strikes only) to `CURATED_US_PAIRS`
   next to the daily ladder, **plus the daily ladder itself** (`buildBtcDailyUsPairs`, band around
   spot — yesterday's template: `scripts/audit-btc-ladder.ts --date 2026-12-24 --above-min …`).
3. Rebuild + redeploy the trader image (`./scripts/deploy-trader.sh -c traderScheduleEnabled=1` —
   MANDATORY flag) and verify the schedule ENABLED
   (`aws scheduler get-schedule --name spreadradar-trader-daily-btc-window --profile personal`).
4. The tripwire still requires ≥25 pairs from `--ladder <today>` (daily alone ≈ 37) — hourlies are
   opportunistic: if an hourly event never lists, the window runs daily-only.

## Known risks / honest caveats

- **Live hourly liquidity is unproven.** Kalshi hourly books may sit empty until minutes before
  each settlement (tonight's post-settlement zeros are not diagnostic). Worst case: no hourly
  attempt ever fires and tomorrow runs exactly like today. The gates make "thin book" a no-trade.
- Hourly strikes step $100 (PM US) — finer than the daily $250, so more pairs, thinner books each.
- FOMC lane probe (free by-catch): KXFEDDECISION markets trade on **exchange_index 0** ($3.47
  there) — that lane needs its own shard funding before it can arm.

## Verification crons

The executor session's standing 12:49 PM PT / 2:06 PM PT crons only cover the old window. Add a
~5:20 PM PT checkpoint for the extended window (task alive through 5:00 PM PT, hourly ladders
retired in order, exit 0, receipts uploaded).
