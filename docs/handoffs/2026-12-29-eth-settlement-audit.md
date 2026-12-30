# ETH Ladder Settlement-Source Audit (2026-12-29) — PASS

**Author:** Executor (paper-broker) session
**Scope:** Can an ETH ladder (Kalshi KXETHD / KXETH15M × PM US eth-* markets) be armed under the
same resolution-equivalence standard the BTC ladder passed (v0.76 audit: identical CF Benchmarks
BRTI, identical 60s simple-average sampling, identical ≥ direction convention)?
**Method:** doctrine-compliant — primary sources only (venue rule text via the venues' own APIs;
index administrator's official page). No price feeds, no assumptions.

## Verdict: **YES — settlement-equivalent.** All four equivalence axes match.

### 1. Same index

| Venue | Contract family | Rule text (primary source) |
|---|---|---|
| Kalshi | KXETHD (daily ladder) | "CF Benchmarks' Ethereum Real-Time Index (**ERTI**)" — Kalshi shorthand for the Ether RTI |
| Kalshi | KXETH15M (15-min up/down) | "CF Benchmarks' **ETHUSDRTI**" — full official name, no ambiguity |
| PM US | eth-updown-1h / 15m / 5m | "CF Benchmarks' **Ether-Dollar Real-Time Index (ETHUSD_RTI**)" + official URL |
| Administrator | cfbenchmarks.com/data/indices/ETHUSD_RTI | "The CME CF Ether-Dollar Real Time Index (ETHUSD_RTI)... the price input for settlement of event contracts and prediction markets offered by **Kalshi**, CME Group and ForecastEX." |

ERTI (Kalshi's abbreviation on KXETHD, mirroring their BRTI usage) and ETHUSDRTI are the same
index; the administrator's own page names Kalshi as a settlement user of ETHUSD_RTI, which closes
the loop on the abbreviation.

### 2. Same sampling semantics

- Kalshi KXETH15M rules_primary: "the simple average of the sixty seconds of CF Benchmarks'
  ETHUSDRTI before [T]... rounded to the nearest 2 decimal places."
- Kalshi KXETHD rules_secondary: "At the last minute before expiration, 60 RTI prices are
  collected. The official and final value is the average of these prices."
- PM US eth-updown-1h description: "in the last minute before each of those two times, 60
  ETHUSD_RTI prices are collected. The official value for that time is the simple average of
  these prices, rounded to the nearest 2 decimal places."

Identical: 60 one-second prints in the final minute, simple average, 2-decimal rounding — the
exact pattern the BTC audit established for BRTI.

### 3. Same direction convention

- PM US Up: end value **≥** start value.
- Kalshi KXETH15M Yes: end average "**at least**" the start average. Same ≥ convention.
- KXETHD daily: "above X → Yes" — the strike-mapping convention `Kalshi T{X-0.01} = PM US >=X`
  (from the BTC builder) applies 1:1; port with the same template logic.

### 4. Same regulatory posture

Both venues list these as crypto event contracts — non-sports lane, unchanged by the v0.99
sports-gate decision. Real-money doctrine (api_standard fee pricing, caps, maker/taker machinery)
applies unchanged.

## Live-market evidence (2026-12-29 ~4:30 PM PT)

- Kalshi KXETHD: open daily ladder for Dec 30 5pm EST with 4 strikes (T909.99 / T949.99 /
  T989.99 visible at probe time — builder must band around live ETH price at window time).
- Kalshi KXETH15M: intraday ETH 15-min up/down rolling (one open at probe time) — proves Kalshi
  runs intraday ETH up/down, not just dailies.
- PM US (scanner snapshot 3 PM PT): 13 active ETH events — eth-updown-{1h,15m,5m}, eth-above-day
  / -wk / -hr, eth-range-*, eth-hit-h/l-*. Hourly up/down listed every hour.

## Open items before the first ETH trade (none blocking the port itself)

1. **Hourly-shape confirmation:** confirm Kalshi lists *hourly* ETH up/down (KXETHD hourly
   variants) ~1h ahead with the same lazy-listing cadence BTC hourlies show — probe during an
   active hour exactly as `ladder-build.ts` does for BTC (hourly slots >~1h out 404 as
   "not listed yet").
2. **Builder port:** parameterize the BTC ladder templates by underlying (BTC→ETH): strike band,
   `T{X-0.01}` mapping, ≥ wording, 5pm ET daily anchor + hourly/15m slots. Expected near-zero new
   decision logic — the session/executor machinery is underlying-agnostic.
3. **Venue fees:** confirm Kalshi's ETH-market fee schedule at plan time (planner prices actuals;
   just verify no surprise category fee on KXETH*).
4. **First window:** same posture as every new lane — shadow/attempt receipts → small clip.

## Sources (all primary, fetched 2026-12-29 ~4:30 PM PT)

- Kalshi trade API `/v2/markets?series_ticker=KXETHD` + `KXETH15M` (rules_primary/rules_secondary)
- PM US public gateway `/v1/events?slug=eth-updown-1h-*` (market description)
- https://www.cfbenchmarks.com/data/indices/ETHUSD_RTI (administrator: index identity + Kalshi
  named as settlement user)
