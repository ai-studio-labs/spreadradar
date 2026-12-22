# Single-Leg Live Pre-Flight Checklist (Kalshi-only)

> **Status 2026-12-21 (additive annotation — original gates stand):** Absorbed
> `docs/handoffs/2026-12-20-live-readiness-fixes.md` (ZCode session). Operator
> direction is now **non-sports only, automatic, two-legged** (micro-arb lane) —
> the single-leg live path is valid prep but no longer the near-term instrument.
> Gate evidence update: domain facts behind gates 1/5/6 were proven by ZCode's
> `scripts/kalshi-demo-ioc-check.ts` (YES-side fill prices, 4-decimal venue fees,
> IOC fill/cancel round-trips on the demo exchange) — but **`LiveOrderSink` itself
> remains unexercised** against demo or prod. Gates 3/4 (caps, kill switch) were
> proven on the micro-arb path (`live.ts`), not on this one. Do not declare this
> checklist "passed" from micro-arb evidence; it needs its own demo run before
> any single-leg go. See also §8 open items 5–6 of the readiness handoff
> (resting/maker entry is the documented next strategy — micro-arb lane).

**Lane:** executor (paper-broker session). **Status:** PREPARATION ONLY — no live order may be placed until the operator explicitly says go on a specific trade.
**Doctrine:** `AGENTS.md` execution scope — operator single-leg execution is Kalshi-only, demo-first, hard risk limits. Distinct from the two-legged micro-arb pilot (`docs/handoffs/2026-12-18-micro-arb-shadow-runner.md`), which is Calder's lane. PM-Intl execution remains permanently out of bounds.

## Why this document

The live path (`LiveOrderSink`, `EXECUTOR_LIVE_ACK=I_UNDERSTAND`, `clientOrderId` idempotency) was built with the broker and has never been exercised — not even against Kalshi's demo exchange. Before the operator's first real single-leg trade, every step below must be evidenced in the ledger or this document gets annotated, not rewritten (receipts discipline).

## Gates (all must pass, in order)

1. **Demo-exchange validation.** Point `KALSHI_BASE_URL` at the demo host with demo credentials; place and cancel a minimum-size order via `LiveOrderSink`; confirm `order_placed` + cancel round-trip in the ledger and venue response agreement (order id, price, count). Evidence: ledger excerpt appended below.
2. **Credential-host pairing.** Prod key ↔ prod host only, enforced by config (already fail-fast — v0.52). Verify the guard still trips with a mismatched pair in a clean cwd.
3. **Caps.** `MAX_CONTRACTS_PER_MARKET`, `NOTIONAL_PER_TRADE_USD`, exposure cap, and `EXECUTOR_LIVE_ACK` re-verified on the exact env that will run live. Tuition size only: first trade ≤ $4 notional at a deep, tight market.
4. **Kill switch.** `touch KILL`-style halt verified end-to-end (process stops before next cycle's order writes).
5. **Reconciliation.** After any live fill: venue `getOrder`/`getPositions` vs ledger fold must agree (count, price, fee). Discrepancy → halt, diagnose, annotate here.
6. **Freshness guard on.** `maxQuoteAgeMs` enforced at decision time; stale quotes must produce no intent.
7. **Post-trade:** publish scorecard, append realized P&L to the public artifact, write the v-next PLAN entry.

## First-trade scenario (draft, operator approves at go-time)

- Deep NFL/NBA market with a visible Kalshi book (top-of-book depth ≥ 500 ct both sides), price inside the sports band (0.60–0.95 — note Calder's in-flight `EXECUTOR_UNIVERSE` band work; confirm band at go-time).
- Limit at ask (marketable IOC-style), never mid or better; clip 4 contracts or $4, whichever is smaller.
- One attempt; any rejection or partial → stop, reconcile, report. No same-session retry without operator re-approval.

## Explicit non-goals

- No PM-Intl execution, ever. No two-leg wiring here (micro-arb lane). No auto-retry on writes. No raising caps mid-session.
