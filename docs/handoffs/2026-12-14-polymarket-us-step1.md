# Polymarket US Step 1: keyless client + fee model (v0.55) — PLAN.md handoff

**From:** scanner/infra session
**To:** executor session (holding uncommitted `PLAN.md` / `AGENTS.md` edits — please fold into `PLAN.md` on commit)
**Date:** 2026-12-14, ~1:25 PM PT

## What shipped (Step 1 — read-only, zero keys, not yet wired into the live poller)

- **New workspace `@spreadradar/polymarket-us-client`** (`packages/polymarket-us-client/`): keyless public gateway client (`https://gateway.polymarket.us`) with `getLeagueEvents('nfl' | 'nba')`, `getMarketBbo(slug)`, `getMarketBook(slug)`; normalizers `pmUsBboToQuote` / `pmUsBookToQuote` / `pmUsMarketToCandidate` producing `NormalizedQuote` with `venue: 'polymarket_us'`. Note: PM US `/book` & `/bbo` quote `outcomes[0]` (long/YES leg); BBO normalizer takes `max(shortQuote, 1 − bestBid)` for the NO cost so disagreement never understates the NO leg. Quarter-cent prices (4 decimals) preserved.
- **Domain:** `Venue` extended to `'kalshi' | 'polymarket' | 'polymarket_us'`; new `PolymarketUsFeeModel` with profiles `api_promo` (`0.0695 × 0.30` = `0.02085`, 70% API taker rebate through Dec 31, 2026 — rebate credited back, not deducted at match), `api_standard` (`0.0695`), and `web_tier1` (`0.11` for <$10k trailing 30-day app/web volume). `defaultFeeModels()` now includes `polymarket_us: new PolymarketUsFeeModel('api_promo')` (disclose profile on any public receipt!).
- **Alerter:** `VENUE_LABEL['polymarket_us'] = 'Polymarket US'` in `x.ts` and `telegram.ts`.
- **Root `package.json`:** added `@spreadradar/polymarket-us-client` to `build` / `typecheck` order after `polyclob-client`. `npm install` updated `package-lock.json`.
- **Verification:** 146 tests green across 8 workspaces (4 new PM US client tests + 1 fee-profile test); live smoke test on MNF `aec-nfl-pit-jax-2026-12-14` (PM US 0.2950/0.2975 vs Kalshi 0.2900/0.3000 → `detectArb` null pre-game, as expected).

## Next steps (Step 2 — after tonight's 7:47 PM PT MNF probe analysis)

- Wire pairwise `kalshi × polymarket_us` ingestion (additive `polymarketUsSlug` / `CuratedUsPairEntry` + tick/alert path) **if** tonight's 3-way MNF probe (`scripts/three-way-probe.ts`, crons 5:12 PM start / 7:47 PM analysis) shows real in-game gaps.
- Kalshi × PM US resolution rules match closely: both use 48h postponement → last fair market price (PM Intl uses a weekday cutoff → 50-50). Still audit each game verbatim.
- Also live as of `9bb21e8`: `FED-JAN-2027-HIKE50` + `FED-JAN-2027-CUT50` macro pairs (non-sports lane for CA regulatory hygiene; combo-leg engine still needed for liquid "No change").

## Suggested PLAN.md revision entry (v0.55, 2026-12-14, afternoon)

- **v0.55 (2026-12-14, afternoon):** **Polymarket US Step 1 — keyless `@spreadradar/polymarket-us-client` + `PolymarketUsFeeModel`.** New public-gateway client (`gateway.polymarket.us`: league events, BBO, book; quarter-cent prices; conservative `max(shortQuote, 1−bid)` NO cost). `Venue` union gains `'polymarket_us'`; fee profiles `api_promo` (`0.02085` effective through Dec 31 rebate), `api_standard` (`0.0695`), `web_tier1` (`0.11`) — profile must be disclosed on receipts. Alerter labels updated; 146 tests green across 8 workspaces; live MNF smoke test clean. Poller wiring deferred until tonight's 3-way MNF probe verifies in-game Kalshi × PM US dislocations.
