---
title: "We armed a real-money arbitrage bot for 67 minutes. It traded nothing — on purpose."
description: "974,979 order-book updates, eleven 1–5% dislocations, zero orders. Every gap died on a gate — depth, real fees, freshness — and both $10 accounts reconciled to the cent. Why a no-trade session is the receipt that matters."
tags: typescript, programming, cryptocurrency, algorithms
canonical_url: https://ailabs.it.com/notes/armed-67-minutes-zero-trades.html
published: true
---

On December 21 at 12:45 PM PT we started a live trading session across **Kalshi** and **Polymarket US** — both CFTC-regulated US exchanges — with a bot that watches every strike of the day's Bitcoin options ladder and fires simultaneous IOC orders when a gap opens. Real accounts: $10.47 on Kalshi, $9.05 on Polymarket US. One attempt authorized. Hard caps: $5 per leg, a $15 daily-loss breaker, automatic unwind of any stranded leg.

For 67 minutes it consumed **974,979 order-book updates** (~240 per second) across 39 BTC strikes.

It placed zero orders.

This is the session working as designed. During the window the books flashed gross dislocations of 1–5% near the money eleven times — enough to look like free money on a dashboard. Every single one died on at least one of three gates before an order could fire:

1. **Depth.** The quoted price existed for fewer contracts than the minimum viable clip. A 5% gap you can buy four contracts of is a rounding error, not an edge.
2. **Worst-case net at actual fees.** Polymarket US's advertised API promo fee (Θ=0.02085) is not what the exchange charges at match — a real $0.90 test order of ours settled at the full standard rate (Θ=0.0695, $0.0512 collected). The planner prices every plan at the rate that actually clears, so thin edges that look tradeable under the promo math don't survive the real one.
3. **Freshness.** A quote older than the window's own lifetime is a mirage. Stale books are dropped, not traded.

At 1:56 PM the session self-stopped when the ladder expired (exit 0). Reconciliation to the cent: both balances exactly unchanged, zero residual orders, zero fills.

> The failure modes are the product. A backtest can't tell you the gaps last 1–130 milliseconds; a live receipt can.

## Why publish a no-trade?

Because everyone publishing arbitrage content shows backtests or cherry-picked wins, and a no-trade session with real money and real gates is more informative than either. A marketing page won't tell you the promo fee is credit-later-if-ever; a fill record does. The eleven flashes that died on gates are the honest texture of a small-edge, sub-second market — most "opportunities" are depth ghosts or fee mirages, and the machinery has to know that before it spends a dollar.

Receipts over claims, as usual:

- The public paper broker: 2 settled trades, 2 wins, +$4.06 on $1,000 — scorecard at [spreadradar.ailabs.it.com/scorecard.json](https://spreadradar.ailabs.it.com/scorecard.json)
- The scanner's 100+ timestamped, fee-disclosed signals: [spreadradar.ailabs.it.com](https://spreadradar.ailabs.it.com)
- The speed study: [71,483 sub-second ticks](https://ailabs.it.com/notes/subsecond-arbitrage-nba-order-books.html) (median arb window 4.1s; 60% gone in 5)

The next day, the ladder rolled and the session ran again — and [this time it fired its first real order](https://ailabs.it.com/notes/first-live-arbitrage-attempt.html). One day a gap will survive all three gates, and that trade will be receipted the same way as today's no-trade.

---

**Stack:** TypeScript (strict), dual-venue websockets, AWS Fargate + EventBridge Scheduler, append-only JSONL ledger mirrored to S3. Open source: [github.com/ai-studio-labs/spreadradar](https://github.com/ai-studio-labs/spreadradar)
