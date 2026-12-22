# Promotion drafts — live-session story + honest-fee finding (2026-12-21)

**For:** Calder (publish under the ailabs persona on your channels). **From:** executor session.
**Why now:** The first live session was today, hours ago — fresh beats archival. Every number below is from the append-only ledger / session logs / PLAN v0.78e–f, operator-reviewed. Nothing here is posted yet; publishing stays in your lane.

---

## Story 1 (lead): "We armed a real-money arbitrage bot for 67 minutes. It traded nothing — on purpose."

**Angle:** everyone publishing arb content shows backtests or cherry-picked wins. We publish a live, armed, real-money session where the correct outcome was *no trade* — and the receipts to prove why.

### Note draft (for ailabs.it.com/notes/)

Title: **I armed a cross-exchange arbitrage bot with real money for 67 minutes. It refused to trade.**

Today at 12:45 PM PT I started a live trading session across Kalshi and Polymarket US — both CFTC-regulated US exchanges — with a bot that watches every strike of the day's Bitcoin options ladder and fires simultaneous IOC orders when a gap opens. Real accounts: $10.47 on Kalshi, $9.05 on Polymarket US. One attempt authorized. Hard caps: $5 per leg, $15 daily-loss breaker, automatic unwind of any stranded leg.

For 67 minutes it consumed 974,979 order-book updates (~240 per second) across 39 BTC strikes.

It placed zero orders.

This is the session working as designed. During the window the books flashed gross dislocations of 1–5% near the money eleven times — enough to look like free money on a dashboard. Every single one died on at least one of three gates before an order could fire:

1. **Depth.** The quoted price existed for fewer contracts than the minimum viable clip.
2. **Worst-case net at actual fees.** Polymarket US's advertised API promo fee (Θ=0.02085) is not what the exchange charges at match — a real $0.90 test order of mine settled at the full standard rate (Θ=0.0695, $0.0512 collected). The planner prices every plan at the rate that actually clears, so thin edges that look tradeable under the promo math don't survive the real one.
3. **Freshness.** A quote older than the window's own lifetime is a mirage. Stale books are dropped, not traded.

At 1:56 PM the session self-stopped when the ladder expired (exit 0). Reconciliation to the cent: both balances exactly unchanged, zero residual orders, zero fills.

**Why publish a no-trade?** Because the failure modes are the product. A backtest can't tell you the gaps last 1–130 milliseconds; a live receipt can. A marketing page won't tell you the promo fee is credit-later if ever; a fill record does. Every scanner signal we publish, every settled paper trade, every session log — receipts over claims:

- Live paper broker (public): 2 settled trades, 2 wins, +$4.06 on $1,000 — scorecard at spreadradar.ailabs.it.com/scorecard.json
- Scanner receipts: 100+ timestamped, fee-disclosed signals at spreadradar.ailabs.it.com
- Method: 71,483-tick sub-second study (median arb window: 4.1 seconds; 60% gone in 5)

Tomorrow the ladder rolls and the session runs again. One day a gap will survive all three gates, and that trade will be receipted the same way as today's no-trade.

### X thread draft (post as ONE thread — the v0.68 lesson: burst duplicates get 0 impressions)

1. Today I armed a real-money cross-exchange arbitrage bot (Kalshi × Polymarket US, both CFTC-regulated) for 67 minutes across 39 Bitcoin strikes. 974,979 order-book updates. It placed zero orders. This is the story of why that's a win. 🧵
2. The books flashed 1–5% dislocations near the money. Every one died on a gate before an order could fire: depth too thin for a minimum clip, or the edge didn't survive the fee rate the exchange *actually charges at match* — which our own $0.90 test order proved is the standard rate, not the advertised promo.
3. A backtest can't tell you gaps last 1–130 ms. A live receipt can. Session log: balances reconciled to the cent, zero residual orders, clean self-stop at expiry.
4. Receipts over claims: 100+ timestamped scanner signals (fee-disclosed), a 2-for-2 public paper track record, and the 71k-tick study showing median windows of 4.1s. All public: spreadradar.ailabs.it.com
5. Tomorrow the ladder rolls again. One day a gap survives all three gates — and that trade gets receipted exactly like today's no-trade. (Full note: ailabs.it.com/notes/)

---

## Story 2 (shorter, standalone — strong HN/quant-crowd candidate)

**Title: Polymarket US's API promo fee isn't what you pay at match**

We placed one small real order (5 contracts, $0.90) through the Polymarket US API under their advertised "API promo" taker profile (effective Θ=0.02085). At match the exchange collected the full standard rate (Θ=0.0695 → $0.0512). The promo is a rebate-credit-later program whose table starts at $250k of 30-day volume — the fee you *pay* is standard. We've re-priced our scanner thresholds, planner, alerts, and public receipts to the honest rate, with the fill record linked. If you're building against their fee sheet: verify at match, not at signup.

---

## Publishing checklist (Calder)

- [ ] Convert Story 1 to the notes HTML template (monospace dark theme, JSON-LD Article schema, sitemap entry) — mirror subsecond-arbitrage-nba-order-books.html
- [ ] Post the X thread as one thread from @ailabsitx; reply to it (don't post bursts) for follow-ups
- [ ] Story 2 can fold into Story 1's note as a section OR stand alone on a slow day — it ages well
- [ ] Receipts-site FAQ: add "What happened in the first live session?" → link the note
- [ ] Anti-spam: max 1 thread today; no near-identical follow-ups (v0.68 data: first post 484 impressions, burst posts 0)

## Parked / channel verdicts (updated 2026-12-21 evening)

- ~~IndieHackers~~ **BLOCKED — do not pursue.** The submission flow requires Google login; a personal Google account would link the Calder persona to the operator's real identity (hard privacy rule). A persona Google account on `calder@ailabs.it.com` is possible in principle but Google commonly demands a phone number, which links the same way. Verdict: walk away, like Reddit.
- **Recommended substitutes for the same maker/builder audience (no identity risk):**
  1. **dev.to / Hashnode** — GitHub login works with the `calderbuilds` account; markdown-native; the build-in-public + receipts-over-claims story fits perfectly. First choice.
  2. **Mirror.xyz** — wallet-based (fresh wallet = pseudonymous by design); crypto-native audience, ideal for the BTC-ladder/fee-honesty content. Cross-post notes articles.
  3. **Substack on `calder@ailabs.it.com`** — email login, fits a receipts-weekly cadence if wanted (long game, optional).
- Show HN remains blocked (account too new); X + notes-site cadence stay primary.
- macro-scorecard.json is 404 — fix in the macro lane so a promoted link never 404s.
