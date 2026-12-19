# Micro-Arb Pilot (Kalshi × Polymarket US) — Guardrail & Shadow Runner

**Date:** 2026-12-18 (late night PT, following TNF)
**Author:** Calder (scanner/infra session)
**Status:** Shadow/preview mode built, tested (212 tests green across 8 workspaces), live-verified against Bears–Bills WebSockets. **Live order submission is NOT armed.** Offshore/crypto Polymarket International execution remains permanently out of bounds.

## 1. Operator authorization (what changed in `AGENTS.md`)

The operator's stated goal: *"actually successfully make an arbitrage trade."* Because the original guardrail ("Kalshi-only live; Polymarket execution out of bounds") predated **Polymarket US** (a CFTC-regulated US exchange, same regulator as Kalshi), the operator explicitly authorized a narrow amendment on 2026-12-17:

- **Public scanner:** remains **detection-only** (no venue keys, no execution).
- **Operator single-leg:** remains **Kalshi-only** (demo-first, hard risk limits).
- **Operator two-legged micro-arb:** permitted on **Kalshi × Polymarket US only**, subject to:
  1. Shadow/preview validation on live games first; explicit operator go-live after reviewing shadow logs.
  2. Hard caps: **$10 default / $25 max per leg**, **$15 max daily loss**, **≤3 attempts per session**.
  3. IOC limit orders only, with limits clamped so a **worst-case double fill stays net-positive after fees at the actual contract count**.
  4. Idempotency keys on every write; **no blind automatic retries** on order placement/cancel writes.
  5. Automatic unwind of any single filled leg when its hedge misses.
  6. Append-only local ledger + file/env kill switch (`KILL` file or `ARB_KILL=1`).
- **Polymarket International (offshore/crypto):** operator execution remains **permanently out of bounds**.

## 2. Verified Polymarket US order conventions (primary sources)

Checked against the official [`polymarket-us` SDK 0.1.1](https://www.npmjs.com/package/polymarket-us), [official docs](https://docs.polymarket.us/api-reference/orders/create-order), and a **live non-executing `POST /v1/order/preview`** with the operator's credentials:

- **YES-side pricing always:** `price.value` is the YES (long) price even when buying NO. Buying NO uses `intent: 'ORDER_INTENT_BUY_SHORT'` (exchange `side: ORDER_SIDE_SELL`, `outcomeSide: OUTCOME_SIDE_NO`) at `price.value = 1 - noContractLimit`. Example verified live: buying Bills NO at $0.99 sends `price.value: "0.0100"`.
- **Required bot field:** `manualOrderIndicator: 'MANUAL_ORDER_INDICATOR_AUTOMATIC'`.
- **Endpoints:**
  - Preview (non-executing): `POST https://api.polymarket.us/v1/order/preview`, body `{ request: order }`.
  - Create (live): `POST https://api.polymarket.us/v1/orders`, **bare order body** (not wrapped), plus `Idempotency-Key: <key>` header (≤255 bytes; exact spelling — `idempotencyKey` is ignored).
  - Open orders: `GET /v1/orders/open`; Order lookup: `GET /v1/order/{id}`.
  - Cancel all: `POST /v1/orders/open/cancel` with `{}` (or `{ slugs: [...] }`).
  - Balances: `GET /v1/account/balances`.
- **No retail demo exchange:** zero-risk validation = local shadow ledger + `/v1/order/preview`.
- **Fees:** taker `Θ × C × P × (1 − P)`, rounded to cents per fill. Promo through **Dec 31, 2026**: API taker Θ=0.0695 with 70% rebate (effective 0.02085). Post-promo API tiers: **0.095** (<$10k 30d taker vol), 0.085, 0.075, 0.0695 (>$250k / first 7 days). Added `'api_base'` (Θ=0.095) to `PolymarketUsFeeProfile` as the conservative post-promo profile.
- **Kalshi small-clip rounding:** Kalshi taker fee = `ceil_to_cent(0.07 × C × P × (1 − P))` **per order**. On tiny clips (e.g. 4 contracts), the cent round-up is material (~$0.02/contract on 1ct), so `planMicroArb` evaluates `feeForOrder(..., actualCount) / actualCount` rather than amortizing over 100 lots.

## 3. What shipped in v0.74

1. **`packages/polymarket-us-client`:** added `placeOrder(order, idempotencyKey)` (bare body + `Idempotency-Key`, `retry: false`), `cancelAllOrders(slugs?)`, `getOpenOrders()`, `getBalances()`, and full order/execution/balance types. 3 new unit tests (bare body, header spelling, no-retry on HTTP 500).
2. **`packages/domain/src/fees.ts`:** additive `'api_base'` profile (Θ=0.095).
3. **`apps/executor/src/micro-arb/plan.ts` (pure, zero I/O):** `planMicroArb(quotes, config)` evaluates both directions (`YES_KALSHI__NO_PMUS` and `NO_KALSHI__YES_PMUS`), enforces the $25 hard clip ceiling, sizes at walk-away limits so each leg's spend ≤ clip, steps price protection down from 1¢ → 0¢ so worst-case net edge ≥ 0.5%, and emits ready-to-sign Kalshi `CreateOrderParams` + PM US `PmUsOrderPreviewRequest` payloads. 5 unit tests.
4. **`apps/executor/src/micro-arb/runner.ts` (CLI):** dual-WebSocket (Kalshi + PM US, with v0.72 `ECONNRESET` reconnect fix) real-time shadow runner. Skips Kalshi quotes >2s old, enforces a 15s cooldown, writes JSONL shadow tickets to `apps/executor/logs/micro-arb-shadow-*.jsonl`, optionally calls non-executing `/v1/order/preview` on both PM US outcomes, and **hard-refuses `--live`**. Honors `touch KILL` / `ARB_KILL=1`.

## 4. How to run shadow mode on a live game

Pick an **active, competitive** US pair (NBA/CBB preferred — TNF blowout had only 2 windows all game vs 37 in Spurs–Cavs):

```bash
npx tsx apps/executor/src/micro-arb/runner.ts \
  --event NFL-CHI-BUF-2026-12-19-K-US \
  --duration 3600 \
  --clip 10 \
  --preview
```

- Default is local shadow math only; `--preview` also validates both PM US legs against the exchange without placing anything.
- Emergency stop: `touch KILL` in the repo root (or `ARB_KILL=1`).

## 5. Remaining steps before the operator's first live $10 trade

1. **Operator funds both accounts:** $50–$100 USD on Kalshi + $50–$100 USD on Polymarket US.
2. **Curate competitive slates:** Saturday CHI-BUF (Dec 19) + Sunday NFL / NBA / CBB pairs with verbatim primary-source audits; weight competitive spreads.
3. **Run shadow mode live during a competitive game** and review `micro-arb-shadow-*.jsonl` together (verify preview acceptance, quote survival, and expected net P&L).
4. **Arm live mode (separate commit, after shadow review):** implement simultaneous IOC submission via `kalshi.createOrder` + `pmUs.placeOrder` with deterministic `clientOrderId`/`Idempotency-Key` persisted *before* sending, fill confirmation, immediate IOC unwind of any unhedged leg, daily-loss circuit breaker ($15), and interactive typed confirmation (`--live` + `ARB_LIVE_ENABLED=true`).
