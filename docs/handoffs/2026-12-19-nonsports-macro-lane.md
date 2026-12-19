# Non-Sports Macro Lane & PM US Discovery Watcher (v0.76)

**Date:** 2026-12-19 (Saturday midday PT)
**Author:** Calder
**Status:** Deployed & verified live in AWS + local launchd. 234 tests green across 8 workspaces. Zero live orders placed.

## 1. Operator directive

Sports micro-arb (today's 4 PM PT Magic–Hawks `$5` test) is strictly a **technical shakedown + promotional receipt generator** for SpreadRadar. The operator is a California resident and wants **personal trading restricted to non-sports markets** on US-regulated venues (Kalshi, and Polymarket US where listed). Offshore Polymarket International execution remains permanently out of bounds.

## 2. Key discovery: Polymarket US already lists non-sports markets

An earlier probe of `/v1/events` concluded PM US was sports-only — **that was wrong**. `/v1/events` returns **oldest-first**, so the first 1,000 rows were settled Nov 2025 sports games. A full `?closed=false` scan found **3,779 open events across 10 categories**: `sports`, `politics`, `finance`, `geopolitics`, `technology`, `macro`, `crypto`, `culture`, `science`, `climate`.

Examples live today:
- **Macro:** `usfed-fomc-2027-01-27` ("Fed Decision in January"), `usfed-2026` ("Fed Rate Cut in 2026?")
- **Politics:** `congress-trump`, `jerpowgov`, `uspres28-12-31-2026`
- **Finance/Tech:** `openai` (OpenAI IPO), `2026ipos`
- **Crypto:** `btc-above-day-2026-12-19`, `btc-range-day-2026-12-19`, `btc-hit-h-m-2026-12` (settle on **CF Benchmarks BRTI**, same index family as Kalshi `KXBTC`/`KXBTCD`/`KXBTCY`, but check point-in-time vs any-time touch wording before pairing!).

## 3. What shipped

### A. Hourly PM US non-sports watcher (`apps/ingest/src/nonsports-core.ts`)
- `PolymarketUsClient` gained `searchEvents(query, limit)` (`GET /v1/search`, keyless gateway, ~150ms) and `getEventBySlug(slug)` (`GET /v1/events?slug=...`, full markets for sports AND non-sports).
- `checkPmUsNonSports()` runs 14 targeted keyword queries (`fed`, `fomc`, `cpi`, `inflation`, `powell`, `recession`, `election`, `trump`, `ipo`, `bitcoin`, `ethereum`, `nato`, `tariff`, `shutdown`) in batches of 4, dedupes by slug, filters sports/closed, classifies topics, and writes `nonsports/pm-us-latest.json` via `S3TickStore.writeJson()`.
- Wired into `UsPollerFn` (`us-lambda.ts`) **once per hour**, guarded by the burst time budget and wrapped in `try/catch` so watcher failures can never break price scanning.
- **Why `/v1/search` instead of `/v1/events` paging:** the first deploy paged 38 sequential `/v1/events` requests from AWS, hit gateway throttling, and timed out at 58s. Switching to batched `/v1/search` cut total Lambda duration to **6.2s** (~$0.02/month extra).
- Local CLI: `npx tsx apps/ingest/src/nonsports-watch.ts` → writes `data/pm-us-nonsports/latest.json` (gitignored).

### B. First non-sports Kalshi × PM US pairs (`packages/domain/src/matching.ts`)
Added 3 verbatim-audited Jan 2027 FOMC pairs to `CURATED_US_PAIRS` (current upper bound verified at **4.25%** from the `KXFED-27JAN` ladder: T4.00=0.99, T4.25=0.83, T4.50=0.025):
1. `FED-JAN-2027-HIKE25-K-US`: Kalshi `KXFEDDECISION-27JAN-H25` (0.81/0.82, ~926K OI) ↔ PM US `rdc-usfed-fomc-2027-01-27-hike25` (0.82/0.83)
2. `FED-JAN-2027-NOCHANGE-K-US`: Kalshi `KXFEDDECISION-27JAN-H0` (0.16/0.17, ~576K OI) ↔ PM US `rdc-usfed-fomc-2027-01-27-nochng` (0.15/0.16)
3. `FED-JAN-2027-HIKE50-K-US`: Kalshi `KXFED-27JAN-T4.50` (0.02/0.03, upper bound >4.50% ⟺ ≥50bp hike) ↔ PM US `rdc-usfed-fomc-2027-01-27-hike50` (0.02/0.03)

- `closeTime` = `2027-01-27T19:00:00Z` (2:00 PM ET statement release), so `UsPollerFn` **automatically enters 10s burst mode** around the FOMC announcement.
- Residual basis risk disclosed in `PM_US_FOMC_AUDIT_NOTES`: non-25bp increment rounding (e.g. +12.5bp rounds to +25bp YES on PM US vs Kalshi grid) and canceled-meeting fallback under RDC.pdf.
- `CuratedUsPairEntry` now supports `polymarketUsEventSlug` + `'macro' | 'crypto' | 'politics'` league tags; `us-core.ts` fetches those via `getEventBySlug` (cached 1h).
- Verified in CloudWatch: `us-burst 1/1: 7 pairs, 0 new signals, 0 errors`.

### C. Isolated Kalshi macro paper lane (`apps/executor`)
- `EXECUTOR_UNIVERSE=all|macro|sports` (default `all` — existing behavior unchanged):
  - `macro` filters `CURATED_PAIRS` via `pairInUniverse(entry, 'macro')` (excludes `NFL-/NBA-/NHL-/...` prefixes).
  - Isolated ledger at `apps/executor/data-macro/` (`.gitignore` now covers `data-*/`).
  - Wider price band `[0.02, 0.98]` (vs sports `[0.6, 0.95]`) and default min net edge **$0.015** so deep-tail Fed brackets (e.g. 16¢ No Change) are eligible.
  - Publishes to **`macro-scorecard.json`** (`EXECUTOR_UNIVERSE=macro npm run scorecard:publish`), never overwriting `scorecard.json`.
- New launchd service **`com.spreadradar.macro-paper-executor`** (`scripts/launchd/com.spreadradar.macro-paper-executor.plist`), installed and running with $1,000 virtual cash on the 4 Jan 2027 FOMC pairs every 60s. Existing `com.spreadradar.paper-executor` ($1,001.79 equity) untouched.

## 4. Daily BTC 5pm ET ladder — audited & live (v0.76b)

Verbatim primary-source audit confirmed **exact settlement equivalence** between Kalshi `KXBTCD-*` / `KXBTC-*` and PM US `btc-above-day-*` / `btc-range-day-*`:
- **Index:** CF Benchmarks BRTI on both.
- **Window & statistic:** 60 BRTI prices in the final minute before 5:00 PM ET, simple average rounded to cents.
- **Above threshold:** Kalshi `T{X-0.01}` ("above X−0.01") ≡ PM US `{X}` ("at or above $X; exactly equal settles Yes").
- **Range bracket:** Kalshi `B{L+125}` ($L–$(L+249.99)) ≡ PM US `{L}` ("between $L and $(L+249.99), inclusive of both bounds").
- **Ticks:** Both 1¢ (`linear_cent` / `0.01`) — no sub-cent planner changes needed.

Shipped `buildBtcDailyUsPairs(spec)` + **9 Dec 19 5pm ET pairs** (`aboveStrikes: [46500, 46750, 47000, 47250, 47500]`, `rangeStarts: [46500, 46750, 47000, 47250]`). ATM strikes carry 100K–237K 24h Kalshi volume; 12s local dual-WS smoke on `CRYPTO-BTC-ABOVE-47000-12-19-K-US` streamed **202 updates** (~17/sec) with clean mapping. CloudWatch verified **16 US pairs, 0 errors, ~2.0s warm duration**. ETH PM US books were wide/thin (50¢/73¢) — skipped. Only residual basis risk: Kalshi secondary omits explicit cent-rounding of the 60-tick mean (sub-cent tie only).

## 5. Next steps for non-sports
1. **Daily BTC rollover:** after today's 5pm ET settlement, PM US lists `btc-above-day-2026-12-20` / `btc-range-day-2026-12-20` (hourly watcher flags it). Verify Kalshi `KXBTCD-26DEC2017` / `KXBTC-26DEC2017` ATM strikes (currently `initialized`) and add Sunday's spec via `buildBtcDailyUsPairs`.
2. **Curate Fed-adjacent macro pairs:** CPI (`KXCPI-*`), Powell/Fed-governor (`jerpowgov`), IPO (`openai`) if Kalshi lists equivalents with verbatim rule matches.
3. **Before Jan 27, 2027 FOMC:** review macro paper-lane scorecard + K×PM-US FOMC spread history; decide whether to enable bounded live single-leg Kalshi macro or two-leg micro-arb on FOMC day.
