# Arbitrage Deep-Dive: Five Quantified Levers Beyond the v0.66 Baseline

**Date:** 2026-12-17 (early AM PT, after Wednesday slate)
**Author:** Calder (scanner/infra session)
**Dataset:** `data/ws-ticks/pm-us-ws-2026-12-15T21-01-09-840Z.jsonl` (71,483 sub-second ticks, Spurs–Cavs; 60,751 in-game ticks, 1,658 signal ticks across 37 episodes) + live Polymarket US gateway probes.
**Guardrails:** Unchanged. Public scanner is detection-only; operator live execution remains Kalshi-only (`AGENTS.md`). All execution work below is paper/preview research.

## Baseline recap (v0.66)

On $100 clips, 500ms latency, simultaneous IOC at exact best ask: **+$15.34 net** (29.1% capture, -$17.46 leg-risk unwind). Sequential: **+$26.01 net** (48.6% capture).

The question Dana asked: *where is the rest of the potential?* Five measured answers, in order of impact:

---

## Lever 1 — Limit-price protection (biggest immediate execution fix, ~2x net)

`TwoLegPaperSimulator.buildConfirmedAttempt` currently sends IOC limit orders at the **exact detection best ask** (`qCheap.askPrice <= direction.cheapYesAsk`). Any 1¢ upward move during the 500ms round-trip scores a **0 fill** (either a missed opportunity or a one-legged residual that gets unwound at a loss).

In live trading, you send an IOC with a **walk-away limit** (e.g. best ask + 1–2¢) as long as the worst-case fill still clears your minimum net edge after fees.

**Measured on the same 37 episodes** (first tick per episode ≥2% net, 5s cooldown, 500ms confirmation, promo fees):

| Limit protection | Target clip | Paired fills | Unwinds | Both missed | Net P&L |
|---|---|---|---|---|---|
| 0¢ (current) | $100 | 17 | 9 | 0 | $42.96 |
| **1¢** | $100 | **23** | **3** | 0 | **$79.40** |
| 2¢ | $100 | 23 | 3 | 0 | $78.07 |
| 3¢ | $100 | 24 | 2 | 0 | $80.09 |
| 0¢ (current) | $1,000 | 17 | 10 | 0 | $92.49 |
| **1¢** | $1,000 | **23** | **4** | 0 | **$358.01** |

Takeaway: **1¢ of price protection** nearly doubled net P&L on $100 clips and cut unwinds from 9 → 3. Note: the ad-hoc sweep script above did not call `sim.settle()` (unlike `two-leg-runner.ts`, which settles retired pairs fine because `CURATED_US_PAIRS` retains `active: false` entries), so open packages locked up the default $1,000 paper bankroll — sizing clips against available cash *reduced* P&L at $500 (-$7.36) due to a single -$35.59 unwind. **Shipped in v0.71:** `two-leg.ts` now supports `priceProtectionCents` (default 1, clamped by `minWorstCaseNetEdgePct` = 0.5%) and `two-leg-runner.ts` adds `--bankroll`, `--price-protection-cents`, and `--cooldown-ms`. Re-running the full simulator on Spurs–Cavs ($100 clips, 1¢ protection, 5s cooldown, $5k bankroll): **43 attempts (39 clean / 4 leg-risk), +$162.64 net (81.4% capture)**, +$94.19 at post-promo standard fees; at $1,000 clips / $25k bankroll: **+$645.52 net**.

## Lever 2 — Stream Kalshi via WebSocket (kill the 1s REST staleness)

In Tuesday's capture, PM US was streamed over WebSocket (~105ms exchange lag) but Kalshi was REST-polled every 1s.
- **Median Kalshi quote age at signal: 520ms** (p75 781ms, p90 944ms, max 1,083ms).
- **53.9% of signal ticks (893 / 1,658) used a Kalshi quote >500ms old** — i.e. staler than our assumed round-trip execution latency.

Kalshi has an authenticated `orderbook_delta` WebSocket channel (`wss://external-api-ws.kalshi.com/trade-api/ws/v2`). Streaming both legs cuts Kalshi staleness from ~520ms to tens of ms and eliminates firing on stale Kalshi BBOs (a major source of the 4 leg-risk unwinds).

## Lever 3 — Maker-first entry beats the Dec 31 fee cliff (3.4x more qualifying episodes)

Verified in `packages/domain/src/fees.ts`:
- Kalshi taker: `0.07 * P * (1-P)` (ceil to cent). Kalshi maker: `0.0175 * P * (1-P)` (¼ the fee).
- PM US API taker (post-Dec 31 standard): `Θ = 0.0695 * P * (1-P)`. **PM US maker: 0 fees** (plus tiered maker rebates, not counted).

Post-promo (standard fees), counting episodes ≥1.5% net on Spurs–Cavs:
- Both taker: **24 episodes** (23 ≥2%).
- PM US maker + Kalshi taker: **52 episodes** (38 ≥2%).
- Both maker: **82 episodes** (70 ≥2%) — **3.4x** as many qualifying episodes, while paying a fraction of taker fees.

Trade-off: resting maker orders carry adverse-selection / non-fill risk (if the market moves against you, your maker leg fills and the hedge leg runs away). Worth modeling a hybrid: **maker on PM US + taker hedge on Kalshi** (or vice versa, whichever leg is lagging).

## Lever 4 — Depth is NOT the bottleneck; sizing & episode clustering are

Visible BBO depth on both Kalshi and PM US during live NBA games is deep (verified raw ticks, e.g. at `02:56:37Z`: Kalshi 49¢/50¢ with 29,797 bid / 23,221 ask; PM US 43¢/44¢ with 14,185 bid / 1,511 ask).
- Sum of best-tick P&L at 100 pairs/episode: **$122.44**.
- Sum of best-tick P&L at full visible depth (promo fees): **$10,419.79** across 30 episodes ≥$1 (at standard fees: **$7,083.31**) — an upper bound assuming zero market impact, not a realistic capture target.
- 33 of 37 episodes were still ≥2% net **500ms** after first signal; 29 after **1s**; 27 after **2s**; 15 after **5s**.
- Why did the baseline only fire 14 times? The default `cooldownMs: 60_000` + single-slot pending gate suppresses most clustered episodes (15 of 37 happened in an 8-minute stretch). Also `minNetEdgePct: 0.025` skips valid 2.0–2.5% windows.
- Caveat on depth: `pnlAt` used `bidSize`/`askSize` at the *best* tick of each episode; depth fluctuates tick-to-tick, so realistic sizing needs level-2 book walking, not BBO-only sizing.

## Lever 5 — Huge untapped league coverage on Polymarket US

We currently scan NFL, NBA, NHL. Live `GET https://gateway.polymarket.us/v2/sports` shows active moneyline markets in dozens of leagues overlapping Kalshi:

| PM US slug | Sport | Active mkts / events | Kalshi equivalent to audit |
|---|---|---|---|
| `cbb` | College basketball | 2,220 / 457 | `KXNCAABBGAME` (huge daily slate in Dec–Mar) |
| `wcbb` | Women's college basketball | 1,105 / 452 | `KXNCAAWBBGAME` |
| `cfb` | College football (bowl season starts Dec 18–19) | 8,680 / 49 | `KXNCAAFGAME` |
| `ufc` | MMA | 160 / 31 | `KXUFC` / `KXMMA` |
| `boxing` | Boxing | 161 / 24 | `KXBOXING` |
| `epl`, `lal`, `bun`, `sea`, `ucl` | Soccer | 1,407 / 1,017 / 818 / 848 / 227 | `KXEPLGAME`, `KXLALIGAGAME`, `KXUCLGAME` (3-way incl. draw — needs 3-leg audit!) |

Note: `/v2/sports` `activeMarketCount` appears to include series-level markets; `/v2/leagues/{slug}/events` returns `football_team_full_game_winner`, `basketball_team_full_game_winner`, `hockey_team_full_game_winner`, and 3-way soccer (`soccer_team_full_time_winner`, `atc-*` slugs). Spreads/totals on PM US are not exposed in the league-events list payload we checked.

---

## Recommended build order (all paper/preview first)

1. **Add 1¢ limit-price protection + per-episode cooldown fix + settlement fallback in `two-leg.ts` / `two-leg-runner.ts`** (use `CURATED_US_PAIRS` history or Kalshi ticker map that retains retired pairs so settled games release paper cash). Re-run Spurs–Cavs + tonight's Knicks–Pelicans / NHL receipts.
2. **Add Kalshi WebSocket streaming** (`orderbook_delta` + `orderbook_snapshot`) to the recorder and TNF probe so both legs are push-based. Run tonight's TNF (1s REST probe is already armed; add local Kalshi WS recorder for comparison).
3. **Curate Saturday bowl-game / CBB / UFC pairs** (`cfb` bowl games Dec 18–20, `cbb` high-volume matchups, `ufc`) with verbatim primary-source audits — expands receipt flow and SEO surface immediately.
4. **Model maker-first entry** (PM US resting limit + Kalshi IOC hedge) in the paper simulator to quantify post-promo economics before Dec 31.

*Analysis scripts run ad-hoc via `node --input-type=module` against compiled `packages/domain/dist` and `apps/executor/dist` (no repo files changed for the measurement).*
