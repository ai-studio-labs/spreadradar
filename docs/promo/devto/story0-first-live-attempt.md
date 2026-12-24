---
title: "The first live trade our arbitrage bot ever attempted — and the 44ms bug that stopped it"
description: "A scheduled cloud task holding real money on two CFTC-regulated exchanges placed its first live order: a 2.8% net dislocation on BTC above $47,000. Forty-four milliseconds later a read-replica 404 killed the session. Full receipt, reconciliation to the cent, and the same-day fix."
tags: typescript, programming, cryptocurrency, algorithms
canonical_url: https://ailabs.it.com/notes/first-live-arbitrage-attempt.html
published: true
---

Every automated-trading project I'd built until last week was measurement: scanner receipts, paper portfolios, sub-second studies. On December 22 the loop closed — a scheduled cloud task, holding real money on both **Kalshi** and **Polymarket US** (both CFTC-regulated US exchanges), placed its first live order. This is the receipt, including the bug that came with it.

## 1:05:15 PM — the dislocation was real

The trader — an ARM64 Fargate task that watches every strike of the daily Bitcoin ladder over dual websockets — started its window at 12:45:01 PM PT. Twenty minutes and **702,787 order-book updates** later, it found a genuine gap: on *BTC above $47,000* (settling at 5:00 PM ET against the CF Benchmarks BRTI print), the two venues' books summed to **97.2¢ for a guaranteed $1.00** — 2.8% net of the fees the venues actually charge.

The plan it computed was deliberately boring. Eight contracts, $5 per leg, priced at the standard fee rate we verified with a real fill the week before — not the advertised promo rate. After 1¢ price-protection clamping, the *worst case* still locked in **+0.62% net**: a minimum profit even if both legs filled at the walk-away price. A durable ledger record was written before any order left the building. One attempt was authorized for the session; this was it.

## 1:05:15.149 PM — a real order, and a 44-millisecond mistake

The Polymarket US order was created at the venue at `21:05:15.149Z`. Forty-four milliseconds later, the trader's first read of that order returned `404 — Order not found`.

The order existed. The exchange's read path simply hadn't caught up to its own write path — a read-after-write replica lag measured, on this incident, at under 44 milliseconds. But the executor's fail-safe couldn't know that. It treats "the order I just placed cannot be read" as fatal — correctly, in spirit: never guess at fills — and in this case the implementation was too blunt. The thrown error raced through the leg-resolution join and halted the entire session on the spot, abandoning the Kalshi leg mid-flight and skipping the reconciliation records.

The order expired unfilled — IOCs don't wait, and the gap was already closing (the books had flashed 7% gross seconds earlier). Nothing traded. Then came the part that matters more than the bug: **reconciliation**.

## Reconciliation to the cent

Against both venues' live records, read-only:

- Polymarket US order `EG1MHZ3017DJ` — state `EXPIRED`, zero filled, $0.00 commission. Buying power **$9.05 — unchanged**.
- Kalshi — balance **$10.4679 — unchanged**, zero orders in any state, zero fills on the ticker.

**No money moved anywhere.**

> The failure modes are the product. A backtest can't tell you the gaps last 1–130 milliseconds; a live receipt can.

## The same-day fix

We shipped the fix before the next scheduled window:

1. **Retry, don't die.** A just-placed order's reads (404 replica lag, 5xx, network blips) retry inside the existing ~1.5s poll budget. The incident would have cost two polls, not the session.
2. **Independent legs.** The two legs resolve independently via `Promise.allSettled` — one leg's error can never again skip the other leg's result, the ledger records, or the unwind.
3. **No naked inventory.** If one leg is ever unreadable while the other filled, the known fill is flattened automatically before the session halts. An unattended robot doesn't get to hold an unhedged position waiting for a human to wake up.

**298 automated tests** at the time, including three regression tests of exactly this failure shape. Image rebuilt, stack redeployed, the daily schedule verified still armed.

## Why publish the trade that didn't fill?

Because this is what honest automated-trading infrastructure looks like from the inside. Every gate receipts. Every failure is bounded by construction. And the bug you find with $5 clips is the bug that doesn't cost you $5,000. Nobody shows you the near-miss; we'd rather show the near-miss than a backtest.

Receipts over claims, as usual: the paper broker's public track record is 2-for-2 (+$4.06 on $1,000), the scanner's 100+ signals all disclose the fee the venue actually charges, and the full session receipt is archived.

---

**Stack:** TypeScript (strict), dual-venue websockets, AWS Fargate + EventBridge Scheduler, append-only JSONL ledger mirrored to S3. The scanner and executor are open source: [github.com/ai-studio-labs/spreadradar](https://github.com/ai-studio-labs/spreadradar)

**Receipts & data:**

- Live scanner log & scorecard: [spreadradar.ailabs.it.com](https://spreadradar.ailabs.it.com)
- The day before this attempt — 67 minutes armed, zero trades: [the no-trade receipt](https://ailabs.it.com/notes/armed-67-minutes-zero-trades.html)
- How fast arbitrage windows close: [71,483 sub-second ticks](https://ailabs.it.com/notes/subsecond-arbitrage-nba-order-books.html)
- The fee story: [what 15 live spreads actually net](https://ailabs.it.com/notes/kalshi-vs-polymarket-fees.html)

*The next day the window fired again — and Kalshi's new exchange-index balance sharding rejected the order. That receipt is the sequel. We publish those too.*
