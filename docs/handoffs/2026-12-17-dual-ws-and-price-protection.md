# Dual-WebSocket Recorder (Kalshi + PM US) & Limit-Price Protection

**Date:** 2026-12-17 (morning PT)
**Author:** Calder (scanner/infra session)
**Status:** Built, tested (203 tests green across 8 workspaces), CDK synth clean, live-verified against TNF books. Paper/simulation only — Kalshi-only live guardrail unchanged.

## What shipped

1. **`@spreadradar/ws-codec`** (`packages/ws-codec/`): extracted the RFC 6455 frame codec out of `polymarket-us-client` so both venue clients share one implementation. `polymarket-us-client/src/ws.ts` re-exports it for backwards compatibility. Root `package.json` builds/typechecks it right after `domain`.
2. **Kalshi WebSocket orderbook client** (`packages/kalshi-client/src/ws.ts`):
   - `connectKalshiOrderbookSocket({ credentials, tickers, url?, onBook, ... })` against `wss://external-api-ws.kalshi.com/trade-api/ws/v2` (RSA-PSS or Ed25519 handshake signing over `GET /trade-api/ws/v2`).
   - `KalshiOrderBook` maintains YES/NO bids from `orderbook_snapshot` (`yes_dollars_fp` / `no_dollars_fp`) + `orderbook_delta`, keyed by integer 1e-4 dollars (no float drift), derives `yesAsk = 1 - max(noBids)`, suppresses transient crossed books, and detects `seq` gaps → auto-requests `get_snapshot`.
   - 6 unit tests in `packages/kalshi-client/test/ws.test.ts`; live handshake + streaming verified.
3. **Dual-WebSocket recorder** (`apps/ingest/src/pm-us-ws-recorder.ts --kalshi-ws`):
   - Streams BOTH Kalshi and PM US over WebSockets and emits a `source: 'dual_ws'` tick on **every** update from **either** venue (`trigger: 'kalshi_ws' | 'pm_us_ws'`), paired with the latest cached quote from the other leg.
   - Records `kalshiLagMs` (age of Kalshi quote at tick time) + `exchangeLagMs` (PM US `transactTime` lag) and serializes file writes in arrival order.
   - Without `--kalshi-ws`, legacy PM-US-WS + 1s Kalshi REST behavior is unchanged.
   - Live 20s TNF smoke test (`data/ws-ticks/smoke/pm-us-ws-2026-12-17T18-02-57-616Z.jsonl`): both sockets connected, 19 ticks, **median `kalshiLagMs` = 0ms** (vs 520ms median / 53.9% >500ms on REST). Also observed PM US quoting in **0.25¢ increments** (`0.8325 / 0.835`).
4. **Limit-price protection in two-leg simulator** (`apps/executor/src/paper/two-leg.ts`):
   - New config: `priceProtectionCents` (default **1**) and `minWorstCaseNetEdgePct` (default **0.005**).
   - IOC limits = detection ask + up to `priceProtectionCents` per leg, clamped down so even a worst-case double fill clears `minWorstCaseNetEdgePct` after fees. Sizing uses the walk-away limits so spend never exceeds clip/bankroll.
   - Fills execute at `min(limit, confirmation ask)`; ledger records `cheapLimitPrice`, `expensiveLimitPrice`, `cheapFillPrice`, `expensiveFillPrice` (optional fields — old ledgers still fold).
   - Sequential hedge limit is capped by the *actual* first-leg fill price + `minWorstCaseNetEdgePct`.
   - `two-leg-runner.ts` new flags: `--bankroll`, `--price-protection-cents`, `--cooldown-ms`.

## Replay numbers (Spurs–Cavs 71,497 ticks, 500ms latency, simultaneous)

| Config | Attempts (clean / leg-risk) | Net P&L (promo) | Capture | Net @ post-promo std fees |
|---|---|---|---|---|
| Old default ($100 clip, $1k bankroll, 0¢, 60s cd) | 14 (10 / 4) | +$15.34 | 29.1% | +$3.65 |
| **New ($100 clip, $5k bankroll, 1¢, 5s cd)** | **43 (39 / 4)** | **+$162.64** | **81.4%** | **+$94.19** |
| **New ($1,000 clip, $25k bankroll, 1¢, 5s cd)** | **31 (27 / 4)** | **+$645.52** | **64.7%** | +$305.83 |
| New ($1,000 clip, $25k bankroll, 1¢, 5s cd, std fees entry) | 27 (23 / 4) | +$263.28 | 41.2% | +$238.05 |

Reproduce:
```bash
npx tsx apps/executor/src/two-leg-runner.ts --data data/ws-ticks --clip 100 --bankroll 5000 --cooldown-ms 5000 --price-protection-cents 1 --mode simultaneous
```

## TONIGHT'S TNF RUNBOOK (Dec 17)

- `ProbeFn` (cloud, 1s REST) is already armed for `2026-12-17T21:15:00Z` → `2026-12-18T05:15:00Z` (1:15 PM → 9:15 PM PT).
- **Optional but recommended before 1:15 PM PT:** start the dual-WebSocket recorder locally so tonight's game has *true dual-WS* ticks alongside the 1s cloud probe (keep laptop awake / `caffeinate`):
  ```bash
  caffeinate -dims npx tsx apps/ingest/src/pm-us-ws-recorder.ts --kalshi-ws --event NFL-SF-LAC-2026-12-17-K-US --duration 30600
  ```
- **Post-game (9:45 PM PT cron `01MA0WAJ36AB5HK56AZ1WBEDDY`):**
  - Sync `probes/tnf-1s` from S3 AND include the local `dual_ws` file in the replay.
  - Run `two-leg-runner.ts` with `--cooldown-ms 5000 --price-protection-cents 1` (both 0¢ and 1¢ for comparison) and report capture rate + unwind cost.
  - Remove `ProbeFn` / `ProbeSchedule` / `apps/ingest/src/tnf-probe-lambda.ts` and retire Thursday's finished pairs (`NFL-SF-LAC-2026-12-17`, `NFL-SF-LAC-2026-12-17-K-US`, `NHL-LA-PIT-2026-12-17-K-US`, `NHL-DAL-EDM-2026-12-17-K-US`) + Wednesday's finished NBA pairs in `CURATED_PAIRS` (currently spamming PM-Intl 404s in the paper daemon).
