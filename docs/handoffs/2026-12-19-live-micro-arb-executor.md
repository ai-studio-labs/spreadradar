# Micro-Arb Live Executor (v0.75) — Kalshi × Polymarket US

**Date:** 2026-12-19 (Saturday morning PT)
**Author:** Calder
**Status:** Live execution engine built, unit-tested (226 tests green across 8 workspaces), and wired into `apps/executor/src/micro-arb/runner.ts` behind **three independent locks**. **Zero live orders have been placed.** Operator is funding $10–$20 on Polymarket US today (Kalshi cash balance verified at **$10.47**, 0 open positions).

## 1. What changed since v0.74

1. **`apps/executor/src/micro-arb/live.ts` — live execution state machine:**
   - **Pre-trade gates:** session halt flag, `KILL` / `ARB_KILL=1`, attempt cap (default 1, hard max 3), daily loss cap ($15), worst-case net edge ≥ 0.5%, and **sufficient cash on BOTH venues** (`KalshiClient.getBalance()` + PM US `getBalances().buyingPower`).
   - **Durable intent before writes:** `arb_attempt_start` (including deterministic `srk-<uuid>` Kalshi `clientOrderId` and `srp-<uuid>` PM US `Idempotency-Key`, full plan, balances, and PM US position baseline) is **awaited to disk** at `apps/executor/logs/micro-arb-live-ledger.jsonl` *before* either order is sent. If the disk write fails, zero orders are sent.
   - **Concurrent IOC submission:** both legs fire via `Promise.allSettled` (`kalshi.createOrder` + `pmUs.placeOrder`).
   - **Timeout reconciliation (never blind-retry writes):**
     - Kalshi: looks up `client_order_id` via `listOrders({ ticker })` + `listFills({ ticker, minTs })` (up to 2 read passes).
     - PM US: diffs `getPortfolioPositions()` (`qtyBought` / `qtySold` keyed by market slug) against the pre-trade baseline, and cancels any unexpectedly resting order via `cancelAllOrders([slug])`.
     - If writes fail AND reconciliation reads fail → `manual_intervention_required`, session **halts**, never guesses or retries the write.
   - **Automatic single-leg unwind (`buildUnwindOrder`):** whenever `kFilled !== pFilled` (including partial fills), the excess YES-equivalent exposure is immediately sold on the overfilled venue via marketable IOC at a 1¢ contract floor:
     - Excess YES on Kalshi → Kalshi `sell YES` @ `0.01`
     - Excess NO on Kalshi → Kalshi `sell NO` @ `0.01`
     - Excess YES on PM US → PM US `ORDER_INTENT_SELL_LONG` @ YES-side `'0.0100'`
     - Excess NO on PM US → PM US `ORDER_INTENT_SELL_SHORT` @ YES-side `'0.9900'` (buy YES ≤ $0.99 ⟺ sell NO ≥ $0.01)
     - Up to 2 unwind passes; any leftover residual halts the session for manual intervention.
   - **Realized P&L accounting:** hedged payout ($1/pair) minus actual fill notionals and actual per-order fees (Kalshi ceil-to-cent + PM US fee model), plus unwind exit proceeds/fees, accumulated into `state.realizedPnlUsd` (trips the $15 daily loss cap).

2. **`apps/executor/src/micro-arb/runner.ts` — `--live` wiring:**
   - Default remains **shadow** (zero live orders).
   - `--live` requires **all three**:
     1. `ARB_LIVE_ENABLED=true` in env
     2. Interactive TTY (`stdin` + `stdout`) + typing `LIVE $<clip>` (e.g. `LIVE $5`)
     3. Clear kill switch + attempt cap `--max-attempts` in `1..3` (default `1`)
   - Prints startup balances, backs off 45s on rejected attempts (e.g. deposit not arrived yet), and auto-stops after the attempt cap or any halt.

3. **Client hardening (verified against official `polymarket-us` SDK 0.1.1 types):**
   - `KalshiClient` (`packages/kalshi-client/src/client.ts`): `POST`/`DELETE` writes **no longer auto-retry** on 5xx/network errors (reads still retry up to 2×). Prevents a duplicate-`client_order_id` rejection from masking a timed-out fill.
   - `PolymarketUsClient`: added `getOrder(orderId)` (`GET /v1/order/{id}`); corrected `PmUsBalancesResponse` (`currentBalance`, `buyingPower`, `assetAvailable`) and `PmUsPositionsResponse` (`positions` is a **`Record<slug, UserPosition>`**, not an array).

4. **Tonight's slate curated & verbatim-audited (`packages/domain/src/matching.ts`):**
   - `NBA-ORL-ATL-2026-12-19-K-US` — 7:00 PM ET (4:00 PM PT). Kalshi `KXNBAGAME-26DEC19ORLATL-ORL` (Magic YES 0.39/0.40) ↔ PM US `aec-nba-orl-atl-2026-12-19` (`outcomes[0]="Magic"`, 0.39/0.40).
   - `NBA-LAL-DEN-2026-12-19-K-US` — 9:00 PM ET (6:00 PM PT). Kalshi `KXNBAGAME-26DEC19LALDEN-LAL` (Lakers YES 0.33/0.34, **619K** 24h vol) ↔ PM US `aec-nba-lal-den-2026-12-19` (`outcomes[0]="Lakers"`, 0.33/0.34).
   - **Audit trap avoided:** on both games Kalshi's main ticker (`-ATL`, `-DEN`) is the *home* team while PM US `outcomes[0]` is the *away* team. Pairing the wrong Kalshi side would double directional exposure instead of hedging it.
   - Also active tonight: `NFL-SEA-PHI-2026-12-19-K-US` (2:00 PM PT) and `NFL-CHI-BUF-2026-12-19-K-US` (5:20 PM PT). Pre-game books on all four were efficient (0 edge at audit).

## 2. How to run

**Shadow / preview (zero risk, run first during a live game):**
```bash
npx tsx apps/executor/src/micro-arb/runner.ts \
  --event NBA-ORL-ATL-2026-12-19-K-US \
  --duration 3600 --clip 10 --preview
```

**Live micro-arb (only after shadow review + operator go-ahead, once PM US deposit lands):**
```bash
ARB_LIVE_ENABLED=true npx tsx apps/executor/src/micro-arb/runner.ts \
  --event NBA-ORL-ATL-2026-12-19-K-US \
  --duration 3600 --clip 5 --max-attempts 1
# Prompts: Type "LIVE $5" to confirm
```

- Emergency stop anytime: `touch KILL` in repo root (or `ARB_KILL=1`), or `Ctrl+C`.
- With ~$10–$20 per venue, use `--clip 5` or `--clip 10`. Expected net profit is ~$0.05–$0.25 per trade at this size; the goal of trade #1 is verifying real fills + hedging mechanics.

## 3. Verification

- `npm run build` — clean (10 workspaces)
- `npm run typecheck` — clean
- `npm test` — **226 passed** across 8 workspaces (12 new live-executor tests + 2 new client tests)
- Offline `cdk synth --quiet` — clean
- CLI guardrails exercised: `--live` without env flag exits 1; `--live` without TTY exits 1; `--max-attempts 4` rejected.

## 4. Remaining before / during first live trade

1. Operator confirms PM US deposit arrived (`getBalances()` shows `buyingPower >= clip`).
2. Run shadow mode during a live competitive game (NBA preferred) and review tickets + PM US preview acceptance.
3. Operator explicitly approves go-live → run `--live --clip 5 --max-attempts 1` together, then inspect `micro-arb-live-ledger.jsonl` + both venue UIs to confirm matching positions.
