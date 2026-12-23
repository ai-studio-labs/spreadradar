# Second live attempt — Kalshi shard rejection (2026-12-23)

**Status:** reconciled to the cent; no fills; session intentionally not halted. One new venue behavior discovered (Kalshi exchange indexes) that blocks further live attempts until funded. Operator decision needed: transfer funds to index 2 (real-money movement).

## The attempt (1:11:19 PM PT, receipts in `s3://traderstack-traderruns7ed4cac6-umgzrqmizxme/runs/2026-12-23/1798058713769/`)

First window on the hardened image (`ca2b3a8`), first run of the v0.83 frequency package (3 attempts/window, 37-strike Dec 23 ladder, armed 12:45:13 PT). At **1:11:19 PM** the trader fired its second live attempt:

- Pair `CRYPTO-BTC-ABOVE-46750-12-23-K-US`, direction **YES Kalshi @ 0.76 + NO PM US @ 0.21**, 6 contracts
- Detection net **2.58%**, protection-clamped worst case **+0.50%** ($0.03 min on $6.30 worst-case spend)

**How the hardened code behaved — exactly as designed:**
- PM US leg: order `EGPAGT9017S5` created; read loop resolved it cleanly to `ORDER_STATE_EXPIRED`, 0 filled, $0.00 fee — **no 404 halt** (yesterday's fix, working).
- Kalshi leg: order **rejected by the venue** — captured as a normal `arb_leg_result` with the venue error, not a crash.
- Both leg results recorded, `arb_attempt_end` outcome `no_fill`, **session not halted** — it kept watching and ran the full window: 962,211 dual-WS updates, exit 0 at 2:00 PM PT.

## Reconciliation (read-only, `scripts/reconcile-live-attempt.ts`)

PM US buying power **$9.05** — unchanged; order `EGPAGT9017S5` EXPIRED / 0 filled / $0 fee. Kalshi balance **$10.4679** — unchanged; zero orders. No money moved.

## The discovery: Kalshi exchange indexes ("shards")

The rejection (verbatim, from the ledger):

```
insufficient_shard_balance — "This account has no balance on the exchange index (shard) this
market trades on. API orders are not funded automatically: transfer funds to that exchange
index with POST /portfolio/intra_exchange_instance"
```

Read-only probe (`scripts/kalshi-shards.ts`) mapped it:

- `GET /portfolio/balance` now returns `balance_breakdown`: our **entire $10.4679 sits on exchange_index 0**; indexes 1–3 hold $0.
- The market object carries an **`exchange_index` field: KXBTCD (BTC daily) markets trade on index 2.** (The Dec 23 contract `KXBTCD-26DEC2317-T46749.99` settled/delisted post-window; the Dec 24 event `KXBTCD-26DEC2417` confirms `exchange_index: 2`.)
- Side observation: Kalshi now lists **hourly BTC dailies** (6pm/7pm/8pm EST events already open) — future frequency-expansion candidates for the scanner/trader lanes.

**Consequence until funded:** every Kalshi leg on KXBTCD will reject → attempts can no-fill (like today) or worse, fill PM-US-only and trigger a real (bounded) unwind loss. This must be fixed before the next window (tomorrow 12:44 PM PT).

## Fix package (executor lane — pending operator go for the fund move)

1. **Fund index 2:** new `KalshiClient` method + one-shot script for `POST /portfolio/intra_exchange_instance`. Proposed: move **$7** (funds 2+ attempts at the $5 clip worst-case with fees; leaves $3.47 on index 0). **Operator authorization required — this moves real funds** (within the same Kalshi account, no withdrawal). Open question: which index do the Jan-2027 FOMC (KXFEDDECISION) markets trade on — probe before the Fed lane goes live.
2. **Preflight shard check:** the attempt's balance gate passed because it reads the *total* balance; it must check `balance_breakdown[plan.kalshi.exchange_index] ≥ kCost` (the market's `exchange_index` is already in the market payload).
3. **v0.83 handed refinement (from the other session):** after poll-budget exhaustion where every read 404'd, fall back to position-delta reconciliation vs the pre-attempt baseline; if provably flat → `no_fill` + keep watching instead of halting. Implement conservatively: relax only when positions read cleanly AND delta is zero; otherwise stay on the halt path.
4. Bundle 1–3 into one image rebuild + `deploy-trader.sh -c traderScheduleEnabled=1` before tomorrow's window (schedule re-verified ENABLED after).

## Proof stage

Unchanged: **0 of 3–5** reconciled two-leg fills. Two live attempts placed (Dec 22 attempt died to the 404 bug; Dec 23 rejected by shard funding) — the pipeline's resilience is proven; the venues' plumbing is the current frontier.
