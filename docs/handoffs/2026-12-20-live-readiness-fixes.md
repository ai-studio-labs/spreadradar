# Live Readiness: First Real Polymarket US Order, Executor Hardening, BTC Ladder Rollover (v0.77)

**Date:** 2026-12-20 (Sunday)
**Author:** Calder (ZCode executor session — took over from the Kimi Code sessions, which stopped 2026-12-19 at 12:11 PM PT, right after the v0.76b commit)
**Status:** Both operator accounts are funded and proven tradable. The live executor is hardened against five defects that real orders exposed. The Dec 20 and Dec 21 BTC ladders are loaded. **Zero live arbitrage orders have been placed.** The operator gave the go on 2026-12-20 to commit, push and deploy this revision — done: pushed, CI green, deployed 1:49:57 PM PT and verified (§6). The Dec 20 rehearsal found tradable gaps lasting ≤ 0.13 s (§6). Afternoon follow-up, operator-approved: finished Dec 16–19 sports pairs retired and deployed (cloud scan 20 pairs, 0 errors) and the public paper scorecard refreshed (§9).

---

## 1. Operator decisions (2026-12-20)

- **Real-money trading is non-sports only.** Sports pairs are scanned, alerted and shadow-tested, never traded with real money. The runner now refuses `--live` on any `nfl`/`nba`/`nhl` pair.
- Authorized today: start work; **one** tiny (~$1) Polymarket US test order; a Kalshi demo (fake-money) order check.
- The operator then asked to deploy ("why wouldn't we deploy?"), taken as the go for commit, push and cloud deploy of this revision (done, §6). Cloud deploys are not standing authorisation.
- Still the operator's call: the go for the first live arbitrage attempt (the operator types `LIVE $<clip>` in a real terminal — the runner will not arm otherwise). **Given 2026-12-21 (§12): "Yes, go — one attempt", as a hands-off go for that one session.**
- In the afternoon the operator approved two follow-ups and asked for guidance on a third: retire the finished sports pairs **with** the deploy it needs (done, §9); refresh the public paper scorecard (done, §9); and *"guide me"* on a resting-order strategy after trade #1 (no build authorised — see §9).
- **Funding decision (afternoon): the proof stage stays at about $10 per exchange.** No new funds until 3–5 two-legged live trades have completed with every fill matching the venues' records to the cent and at least one has gone through settlement. (Proposed, not decided: about $50 per exchange after that gate; above ~$150 only when there are enough daily opportunities to use it.) A successful trade at this size is worth cents (about $0.05–0.20).
- **Product direction (afternoon): the scanner is the product being promoted, and its first arbitrage customer is us.** The operator wants to act on the right alerts **automatically — "never by hand; trades have to be automatic"**. No manual order entry is to be offered as an option. Typing `LIVE $<clip>` is only the on-switch for the automatic trader; allowing it to switch itself on was a separate decision, taken for one session on 2026-12-21 (§12).
- The operator **received the 1:52 PM PT paid Telegram alert** (`CRYPTO-BTC-ABOVE-46250-12-20-K-US`, two `PAID alert sent`, one X post) — see §6.

## 2. State inherited from the Kimi sessions

- Agents stopped Sat 12:11 PM PT. The live executor was built and triple-locked, but the planned full-game shadow review never ran (only four 12–15 s smoke tests, zero signals).
- Funding, the stated blocker, was already done: Kalshi **$10.47**, Polymarket US **$10.00**, both flat, no open orders. The PM US account had never traded at all.
- The gaps showed up after the agents left (public receipts log, Sat): BTC ladder 1:11–1:55 PM PT (15 gaps, up to 14.95% net, but typically only ~2 contracts at the best price); Magic–Hawks, Bears–Bills, Seahawks–Eagles, Lakers–Nuggets (40 gaps, up to 19.35% net; Lakers–Nuggets median depth ~1,800 contracts).

## 3. First real Polymarket US order — what it proved

`scripts/pm-us-test-order.ts place --slug rdc-usfed-fomc-2027-01-27-hike25 --buy NO --limit 0.19 --quantity 5 --confirm`
Order **`EERC3DK016TC`** — non-sports, through the executor's own order shape and `resolvePmUsLeg`.

| Observation | Consequence |
|---|---|
| Placement returned only `{"id": "EERC3DK016TC", "executions": [], "pending": false}`; the fill (5 @ NO 0.18) was visible only on `GET /v1/order/{id}` | An immediate read can be `PENDING_NEW`. The executor now polls to a terminal `OrderState`, else reports `unknown` and halts. |
| The position books as `netPosition -5`, **`qtySold` 5**, `qtyBought` 0 | A NO buy (`BUY_SHORT`) raises `qtySold`. The executor's timeout recovery assumed `qtyBought` → would have read a filled NO leg as empty. **Fixed.** |
| Fee collected **$0.05** on 5 × 0.18 (raw $0.0512 = Θ 0.0695) | PM US collects the **standard** rate at match; the 70% promo rebate is a later credit, if any. Planner + executor now default to `api_standard`. |
| `marginRequirement` 5 ($1/share) while buying power only fell $0.95 | NO buys are short YES positions. NO-buy legs are now sized so margin + premium fit buying power (enforcement unverified — conservative). |
| `/v1/order/preview` passed 30 YES shares ($25.20) against $9.05 buying power | Preview is a **format check only**, never a funds check. |

Ledger: `apps/executor/logs/pm-us-test-order.jsonl` (append-only; the tool refuses a second `place` per day).
Leftover position: 5 NO on "Fed hikes 25 bp, Jan 2027" (cost $0.95). Left in place.

## 4. Kalshi demo exchange check (fake money)

`npx tsx scripts/kalshi-demo-ioc-check.ts` — IOC buy YES (fills), IOC buy NO (fills), IOC buy YES well below the bid (cancels), each placed with an `srk-<uuid>` client order id and then reconciled by the executor's own `resolveKalshiLeg` both as a normal confirmation and as a **lost confirmation**.

All three cases consistent. It exposed two more facts: `average_fill_price` is the **YES-side price even on a NO order** (a 0.45 NO came back as 0.55 — the executor used to book NO legs 10¢/contract too expensive), and venue fees are 4-decimal (0.0674 on a raw 0.06734 — no cent round-up).
Demo note: only ~98 of ~3,000 demo markets have two-sided books; page with `status=open`.

## 5. Changes (v0.77)

**`apps/executor/src/micro-arb/live.ts`**
- `pmUsIntentBucket`: BUY_LONG / SELL_SHORT → `qtyBought`; BUY_SHORT / SELL_LONG → `qtySold`.
- Unwinds diff against the post-entry baseline (`applyPmUsFill`), not zero.
- PM US fills polled up to 6 × 250 ms to a terminal state; otherwise `unknown` → halt.
- Venue-reported fees booked when available (PM US `commissionNotionalTotalCollected`, Kalshi `average_fee_paid`).
- Kalshi `average_fill_price` converted YES-side → contract price on NO legs.
- A malformed Kalshi fill count returns `unknown` instead of acting on NaN.
- Default `pmUsFeeProfile` is `api_standard`.
- Exported for the operator tools: `LegFill`, `resolveKalshiLeg`, `resolvePmUsLeg`, `pmUsIntentBucket`, `isTerminalPmUsOrderState`.

**`apps/executor/src/micro-arb/plan.ts`**
- Default `pmUsFeeProfile` is `api_standard`; `pmUsOrderFeeUsd` rounds the PM US fee **up** to whole cents.
- `polymarketUsShortCapacityUsd` caps NO-buy legs at `floor(capacity / (1 + limit))`.

**`apps/executor/src/micro-arb/runner.ts`**
- `--pm-fee-profile <api_standard|api_promo|api_base|web_tier1>` (default `api_standard`).
- Refreshes PM US buying power every 10 s to size NO-buy legs (`pmShortCap` in the stats line).
- Refuses any pair once closed — at `expiresAt` when it has one (daily ladder), else `closeTime + 4h`; refuses `--live` on sports pairs.

**Clients / domain**
- `packages/kalshi-client`: `PlacedOrder.averageFeePaidDollars` (+ doc that the average price is YES-side).
- `packages/polymarket-us-client`: `PmUsOrder.marketMetadata.subject`, `estimatedCommission`.
- `packages/domain/src/matching.ts`: `buildBtcDailyUsPairs` takes `auditor`, `active`, `retireReason`, and sets `expiresAt = closeTime`; `isUsPairPollable` drops a pair at `expiresAt` (the 56h grace is for multi-hour games — it left nine dead Dec 19 pairs erroring in the cloud for a day). Dec 19 ladder retired (settled, delisted). **Dec 20 ladder (12 pairs) and Dec 21 ladder (17 pairs) loaded**, every strike re-read verbatim on both venues — identical wording to the audited template.

**Tests:** domain matching tests updated (38 pass); executor planner +3 and live-executor +5 new cases (82 pass).

**Operator tools:** `scripts/pm-us-test-order.ts` (preview / place / reconcile), `scripts/kalshi-demo-ioc-check.ts`.

## 6. Zero-order rehearsal on the Dec 20 BTC ladder

**Run:** 12:56:37 → 1:59:38 PM PT (63 min). Six shadow watchers (`runner.ts --event CRYPTO-BTC-<strike>-12-20-K-US --duration 3780 --clip 5 --preview`), one per strike, started **before** the §5 fixes — so they screened on the promo fee. No order was sent: every ticket was a non-executing PM US preview. Three dual-WS recorders ran 1:34:19 → ~1:55 PM PT. Both feeds stayed connected throughout. Logs: `apps/executor/logs/micro-arb-shadow-2026-12-20T20-56-37-*.jsonl`, `logs/rehearsal/*.out`; recordings `data/ws-ticks/pm-us-ws-2026-12-20T21-34-18-{977,982}Z.jsonl` (two recorders shared `…977Z`; lines carry `eventKey`).

| Strike | Book updates | Tickets | Previews | Best gross seen |
|---|---|---|---|---|
| Above 46,500 | 290,943 | 2 | 2 accepted, 0 rejected | 11% |
| Above 46,750 | 157,780 | 0 | — | 2% |
| Above 47,000 | 29,246 | 0 | — | 0% |
| Range 46,250–46,500 | 98,578 | 0 | — | 2% |
| Range 46,500–46,750 | 87,000 | 1 | 1 accepted | 19% |
| Range 46,750–47,000 | 49,180 | 0 | — | 3% |

**Replay.** The recordings were fed tick by tick through the fixed planner as the runner now runs it ($5 clip, 1¢ protection requested, `api_standard`, NO-buy cap = $9.05 buying power):

| Recording | Usable ticks | Max gross | Ticks with gross ≥ 4% | Gross episodes ≥ 4% | Plan ticks: promo → standard |
|---|---|---|---|---|---|
| Above 46,500 | 118,892 | 9% | 0.2% | 2, longest 0.3 s | 425 → 367 |
| Above 46,750 | 18,091 | 0% | 0% | 0 | 0 → 0 |
| Range 46,500–46,750 | 34,986 | 19% | 0.0% | 1, one tick | 1 → 1 |

Every tradable episode at the standard fee (consecutive plan ticks grouped; "gone" = the first later tick with no plan):

| Time (PT) | Strike | Direction | Contracts | Detection | Worst case | Lasted |
|---|---|---|---|---|---|---|
| 1:37:35.324–.453 | Above 46,500 | YES Kalshi / NO PM US | 6 | 2.04% | 1.83% → +$0.11 | 0.13 s |
| 1:37:47.643 | Range 46,500–46,750 | YES Kalshi / NO PM US | 1 | 15.64% | 13.00% → +$0.13 | one tick, gone 4 ms later |
| 1:37:48.792–.798 | Above 46,500 | NO Kalshi / YES PM US | 8 | 2.64% | 0.50% → +$0.04 | 6 ms |
| 1:37:49.056–.057 | Above 46,500 | YES Kalshi / NO PM US | 5 | 6.25% | 4.00% → +$0.20 | 1 ms |

**What it says.**
- Gaps appear when BTC crosses a strike and vanish on the next book update: all four episodes sit inside 14 seconds (1:37:35–1:37:49 PM), none lasted longer than 0.13 s, and the best price held 1–8 contracts. The other five strikes produced nothing tradable in an hour.
- At the standard fee the planner drops price protection on these quotes (a 1¢ allowance fails the worst-case minimum), so a live order would sit exactly at the asking price. An IOC that arrives after the quote has moved cancels unfilled — safe, but the fill window is ~0.1 s against an order round trip of a few hundred ms.
- Value at a $5 clip: $0.04–$0.20 per episode. A first live trade on this ladder is a pipeline proof, not a profit.
- The promo assumption flatters the opportunity: 425 plan ticks against 367 (the 1:38:22 PM window of 5 contracts qualifies only with the rebate).

**The one gap the tick-level rehearsal could not see.** The cloud scanner (`us-burst`, ~12 s sampling 1:45–2:00 PM PT) flagged `CRYPTO-BTC-ABOVE-46250-12-20-K-US` twice — a strike none of the six shadow watchers or three recorders covered. Alert history (public `log.json`):

| Time (PT) | Trade | Alert's net edge (promo fee) | At `api_standard` | Depth | Max profit |
|---|---|---|---|---|---|
| 1:52:38 | PM US YES 0.85 + Kalshi NO 0.10 | 4.10% | ≈ 3.5% | 22 ct | $0.90 (≈ $0.72 real) |
| 1:52:51 | PM US YES 0.85 + Kalshi NO 0.09 | 5.16% | ≈ 4.5% | 6 ct | $0.31 (≈ $0.21 real) |

Flagged at two samples 13 s apart and at no later sample (how long it stayed open in between is not recorded — the scanner samples, it does not stream), so it lasted at least 13 s: the only gap on Dec 20 that a person alerted in time could have acted on. Two `PAID alert sent` + one X post in the alerter log; the operator confirmed receiving it. At a $5 clip it is worth up to about +$0.17 at the quoted prices.

**Deploy verification (v0.77).** `cdk deploy SpreadRadar-dev --profile personal` completed 1:49:57 PM PT: three Lambda code updates (PollerFn, UsPollerFn, AlerterFn), no IAM or destructive changes. CloudWatch (`UsPollerFn`): `us-burst` cycles every minute, 36 pairs, 0 new signals, 4 errors — exactly Saturday's four finished sports pairs — and no rate limiting. At the 22:00:00Z settlement the count fell **36 → 24** on the next burst (22:00:04Z), so `expiresAt` self-retirement works in production; the function then dropped to one cycle per invocation (`us-burst 1/1`). `best net -100.00%` is display only: the maximum `netEdgePct` over pairs that raised a signal, initialised at −1 (`apps/ingest/src/us-lambda.ts`). Both paper daemons were restarted on the new build at 1:56 PM PT (`npm run build && launchctl kickstart -k …`) and cycle cleanly.

## 7. How to run the next window (Dec 21, settles 2:00 PM PT)

```bash
cd /Users/dana/DANASZOVA/REPOSITORIES/CRYPTO/spreadradar
export PATH=/Users/dana/.nvm/versions/node/v26.15.0/bin:$PATH

# Keep the Mac from dozing off mid-session, then the trader. It covers every strike, so no strike is picked in advance.
# 75 minutes: a start anywhere from 12:45 PM runs through the 2:00 PM settlement (it also stops by itself once every strike has closed).
caffeinate -i npx tsx apps/executor/src/micro-arb/runner.ts \
  --ladder 2026-12-21 --duration 4500 --clip 5 --preview

# Live — ONE attempt in total across all 39 strikes (§11), $5 per leg, non-sports only.
# --live is REQUIRED (2026-12-21): without the flag the runner starts in SHADOW mode even with
# ARB_LIVE_ENABLED set — the first live session's launcher omitted it and had to be re-armed.
# Typed route (needs a real terminal): as below. Unattended route, on the operator's go for that session (§12):
#   ARB_LIVE_ENABLED=true ARB_LIVE_CONFIRM="LIVE $5 $(date +%F)" caffeinate -i npx tsx <same arguments> < /dev/null
ARB_LIVE_ENABLED=true caffeinate -i npx tsx apps/executor/src/micro-arb/runner.ts \
  --live --ladder 2026-12-21 --duration 4500 --clip 5 --max-attempts 1
# At the prompt (it says "Arm 1 live attempt(s) IN TOTAL across 39 pair(s)") type exactly:  LIVE $5
# Stop at any time: Ctrl+C, or `touch KILL` in the repo root. It also stops by itself at 2:00 PM PT.
# `caffeinate -i` only prevents idle sleep: keep the lid open and the charger plugged in.
# A line "⚠️ PRICE FEED DOWN" means an exchange's price feed dropped; nothing is traded until it is back.
# Before starting live, make sure no no-order run is still going: `pgrep -fl micro-arb/runner.ts` should print nothing.
# (The widened-ladder rehearsal of Dec 21 stops by itself at about 12:20 PM PT.)
```

Evidence after any live run: `apps/executor/logs/micro-arb-live-ledger.jsonl` + `micro-arb-live-*.jsonl`, then both venue UIs.

**Proof-stage goal (operator, 2026-12-20):** 3–5 completed trades, each reconciled to the cent against both venues' order and fill records, with at least one carried through the 22:00Z settlement. One arming covers up to `--max-attempts` trades (1–3, at least 15 s apart): start with 1 to see how the first real trade behaves, and use up to 3 in later sessions if it was clean.

**What to expect (from §6):** on six strikes over an hour, three gaps cleared the bar and none lasted longer than 0.13 s. One live attempt ends one of three ways: both legs fill for a few cents; one leg fills and the executor immediately sells it back at the best bid (a market-style unwind that accepts any price down to 1¢ — normally a 1–2¢ loss per contract plus fees, at most the $5 clip); or nothing happens. Every episode on Dec 20 sat on the strike BTC was crossing, so the trader now watches the whole ladder (§10) — no strike has to be picked in advance.

## 8. Open items

1. **Unverified rules:** PM US margin enforcement on NO buys; PM US minimum order size in practice (market field says 0.01). On the rebate: PM US's fee page lists the 70% API taker rebate through 2026-12-31, but its rebate table starts at $250k of qualifying taker volume — nothing below — which matches the test order being charged the full Θ = 0.0695. Keep pricing at `api_standard`; treat any credit as a bonus. (The `api_base` 0.095 profile in `fees.ts` does not match the current page, which says API traders pay a flat 0.0695 with no volume minimum — tidy the comment.)
2. `synchronousExecution: true` / `maxBlockTime` on PM US order placement would return fills in one round trip instead of polling — not yet used.
3. `macro-scorecard.json` has never been published — the macro paper lane has no trades yet; publishing is one command once it does (same publisher, `EXECUTOR_UNIVERSE=macro`).
4. Non-sports opportunity is narrow: Kalshi runs the BTC ladder **only at 5pm ET** (no hourly ladder). PM US has 5/15/60-minute "Up or Down" BTC markets on the same index; no matching Kalshi product was found in a quick look.
5. The Fed hike-25 pair sits 1–2¢ apart all day with deep books on both venues — below taker fees, profitable only with a resting (maker) leg. A maker-first entry model is the most promising non-sports strategy after trade #1.
6. Taker fills on the BTC ladder race a ~0.1 s window. None of the obvious levers is built: a resting leg on one venue; `synchronousExecution: true` to cut a round trip; several live watchers at once (the daily loss cap is per process).
7. The auto unwind is a sweep that accepts any price down to 1¢ — right for a $5 clip, too loose for larger ones. Set a tighter unwind floor before clips grow.
8. Two recorders started together wrote into one file (`…977Z.jsonl`). Replays must group by `eventKey`; better, put the event key in the recorder's file name.
9. **Public alerts price PM US at the promo fee.** The 1:52 PM alert said 4.10% / 5.16%; at the fee actually charged it is ≈ 3.5% / 4.5%. The promo ends 2026-12-31 regardless. As the product's own first customer the operator will meet this gap, so switch `defaultFeeModels()` to `api_standard` (code change + deploy — needs the operator's go).
10. **Hands-off operation.** The whole ladder runs in one process with one on-switch and one shared set of limits (§10), and since 2026-12-21 an unattended start can arm it (§12) — but only on the operator's explicit go for that session; a go never carries to the next one. Still needed for unattended *daily* operation: self-start for the 1–2 PM PT window on a machine that stays on, and a settled way to capture each day's fresh go. The cloud scanner's fast mode covers only 1:45–2:00 PM PT (`LIVE_WINDOW_PRE_START_MS`).
11. **Sleep stops everything.** The Mac went to sleep at 4:27 PM PT on Dec 20 and took every run with it. `caffeinate -i` stops idle sleep only; a closed lid still sleeps. Unattended operation needs the machine kept awake for the window.
12. **The day-ahead ladder is not listed in time to load it the evening before.** Kalshi returned `not_found` for the Dec 22 BTC events at 5:15 PM PT on Dec 20; re-checked 9:41 AM PT on Dec 21: the Kalshi events exist but list 0 markets and PM US has no `btc-above-day-2026-12-22`. The Dec 22 ladder must be audited and loaded on Dec 21 after the settlement (code change + deploy).
13. **The daily loadout must follow the price.** The Dec 21 strikes were chosen the evening before around $46,100; BTC fell to ~$45,005 overnight and all 17 were left behind (§11). Until the band is chosen by distance from the price, re-check every morning where the price sits against the loaded strikes, and widen + re-audit (+ deploy) when it has moved outside. The strike audit should move into `scripts/` taking the date and band as arguments, so each day's ladder is one command.
14. **Kalshi one-sided strikes are not watched, by design.** On Dec 21 the 16 far strikes had a 1¢ offer and no bid (or a 99¢ bid and no offer) on Kalshi while PM US quoted 2¢/3¢ — a 1¢ gap worth about $0.07 at the margin-capped size, with no Kalshi exit if the PM US leg failed (§11). Leave them ignored until an entry model can handle a one-sided book and its unwind.

## 9. Afternoon follow-up (operator-approved): sports-pair retirement + scorecard refresh

**Retired the finished Dec 16–19 sports pairs** (commit `5367d11`, deployed 2:18:41 PM PT). The four Saturday Kalshi × PM US pairs were still `active: true` after their games while PM US had delisted the events, so the cloud US poller logged `PM US event not found` four times per cycle. Seven entries switched off, each with the venue-recorded result (Kalshi market `status: finalized`, read 2026-12-20):

| Pair | Result |
|---|---|
| `NFL-SEA-PHI-2026-12-19-K-US` and `NFL-SEA-PHI-2026-12-19` | Seahawks won (SEA YES $1.00) |
| `NFL-CHI-BUF-2026-12-19-K-US` | Bills won (CHI YES $0.00) |
| `NBA-ORL-ATL-2026-12-19-K-US` | Hawks won (ORL YES $0.00) |
| `NBA-LAL-DEN-2026-12-19-K-US` | Lakers won (LAL YES $1.00) |
| `NHL-NYI-COL-2026-12-16-K-US`, `NHL-SJ-VGK-2026-12-16-K-US` | Avalanche and Sharks won — already aged out of the 56h grace; flagged off for consistency |

Flags and notes only; audit records retained. No paper position depended on them (settlement polls by ticker, not by flag).

- **Tests:** `apps/ingest/test/us-core.test.ts` runs a cycle against the real curated list and needed a live sports pair — none exists for long, since pairs are retired once final — so it now switches its Bears–Bills fixture on for that file only (`vi.mock('@spreadradar/domain')`). A new domain test keeps every finished sports pair retired. Build, typecheck, **245 tests**, offline `cdk synth` clean; CI green.
- **Verified in the cloud:** `us-burst 1/1: 24 pairs, 0 new signals, 4 errors` at 22:17:39Z → **`20 pairs, 0 errors`** from the first cycle after the deploy (22:18:41Z) onward.
- **Paper daemons** rebuilt and restarted 2:19:16 PM PT. The sports paper ledger had logged ~420 fetch errors on Dec 20 for the delisted SEA-PHI condition; zero since.

**Refreshed the public paper scorecard** (2:17:09 PM PT): `AWS_PROFILE=personal PUBLIC_BUCKET=spreadradar-dev-publiclogsite3c2486d1-3olvto1xope7 npm run scorecard:publish` in `apps/executor` — the one-shot publisher from `docs/handoffs/2026-12-15-scorecard-site-publish.md`; it reads the local ledger and writes `scorecard.json` only. `https://spreadradar.ailabs.it.com/scorecard.json` now shows **2 settled markets, 2 winners, equity $1,004.06** (Dec 18 +$1.79, Dec 20 +$2.27 — both single-leg Kalshi paper trades on NFL games; the "paper simulation, no real capital" disclosure is embedded in the JSON).

**Fees checked for the resting-order question** (primary sources, 2026-12-20): Kalshi series `KXFEDDECISION` is `quadratic_with_maker_fees` (multiplier 1) like the sports series — a resting order pays 0.0175·P·(1−P), a quarter of the 0.07 taker rate. PM US's fee page: API traders pay a flat taker Θ = 0.0695 with no volume minimum; makers pay nothing on standard markets; fees round to the cent. Kalshi book on `KXFEDDECISION-27JAN-H25` at 2:20 PM PT: YES 0.84 / 0.85, about 88,000 bid and 71,000 ask deep.

**What was advised after trade #1** (guidance only; nothing authorised or built): (1) measure before building — record the Fed pair for a day and replay "a resting bid at the best bid, hedged on the other venue when filled" to see fill frequency and how often a fill is immediately underwater; (2) in parallel, widen the set of paired non-sports markets, since the instant-order engine is already built and every new paired market adds opportunities; (3) build the resting-order executor as shadow/paper first, live only after review.

## 10. Whole-ladder trader (v0.78): one process, every strike, one set of limits

**Why.** The operator's direction (§1) is to act on the scanner's gaps automatically, and Dec 20 showed the single-strike trader could not: the one gap a person could have acted on (1:52 PM, `ABOVE-46250`, §6) sat on a strike nobody watched, and each live process covered one strike with its own on-switch and its own caps.

**What changed.**
- `apps/executor/src/micro-arb/session.ts` (new) holds every decision, for one or many pairs: routes each venue's book updates to its pair (by Kalshi ticker, by PM US slug), evaluates through the unchanged `planMicroArb`, one ticket per strike per cooldown, shadow previews, and the live gate — **one attempt in flight for the whole session and one shared `MicroArbSessionState`** (attempts, P&L, halt), a 45 s pause after a refused attempt, a balance re-read after every attempt before the next may start, and no evaluation while either feed is reconnecting. It does no I/O of its own: sockets, previews, `executeMicroArbAttempt`, logging and console output are handed in. `live.ts` is untouched.
- `apps/executor/src/micro-arb/runner.ts` is now a thin CLI: `--event <key>` (repeatable or comma-separated) and/or **`--ladder <YYYY-MM-DD>`** (every active strike of that day's BTC ladder), one Kalshi socket and one PM US socket for all pairs, the same three locks with the same wording, a per-strike table at the end, and it stops itself once every pair has closed.
- `selectSessionPairs` refuses unknown, retired, closed and (for live) sports pairs before anything connects.

**Verified.** 23 new tests (`test/micro-arb-session.test.ts`): routing, cooldown, stale-top and feed-down gating, previews, and every live gate (one in flight across strikes, shared attempt limit, halt, throw, reject back-off, failed balance refresh). Full project: build, typecheck, **268 tests** green. On live prices, a 3-minute shadow run over all 17 Dec 21 strikes received book updates on every strike from both venues (18,610 evaluations, 0 tickets), and the live locks refuse without the environment switch and without a real terminal.

**Afternoon shadow, 2:42–4:27 PM PT (until the Mac slept):** no qualifying gap on any of the 17 Dec 21 strikes — not in the whole-ladder trader (371,464 evaluations) and not in the five proven single-strike watchers on the strikes nearest spot (0 tickets, best gross 3%). They agree. Gaps on this ladder appear in the final hour before settlement, as on Dec 19 and 20.

**Found that evening — the trader could die silently.** The Mac slept 4:27–4:37 PM PT during the long shadow run. Both feeds dropped, and on wake the first reconnect attempt failed (`getaddrinfo ENOTFOUND`: the network was not back yet). The socket helpers report a failed connection attempt through `onError` only — `onClose` never fires — and the runner retried only on close. So it stayed disconnected from 4:27 PM to the end of the run at 5:40 PM, with nothing but `k_connected=false pm_connected=false` in a status line to show for it. The single-strike runner has the same defect.

**Fixed (v0.78b), each checked on the real feeds:**
- `apps/executor/src/micro-arb/feed-supervisor.ts` (new) keeps each feed up: retries after a close **and** after a failed attempt, one retry at a time, 1 s → 2 s → 4 s → 8 s → 10 s, starting over once connected. Run for 40 s against an unreachable feed address: seven retries, no give-up. 8 tests.
- A venue's prices are forgotten whenever its feed (re)connects (`session.clearKalshiBooks()` / `clearPmUsQuotes()`), so a fresh tick is never checked against a book from before a drop. Test.
- A `⚠️ PRICE FEED DOWN` line every 15 s while either feed is down.
- **Orders go out sooner.** Before sending, `executeMicroArbAttempt` asked both venues for balances and positions: 145 ms median, 523 ms worst of five reads (2026-12-20) — longer than most Dec 20 gaps lasted. The runner now reads all three every 5 s and after every attempt, and the executor uses that reading while it is at most 10 s old (`recentPreflight`). With no reading supplied the behaviour is unchanged, and a reading can only be wrong if someone else moved money in the account in those seconds. The `arb_attempt_start` record carries `preflightAgeMs`. 5 tests.
- The confirmation prompt names a whole ladder compactly; a prompt closed with Ctrl+D aborts plainly instead of as a failure.
- The run command is prefixed with `caffeinate -i`, which stops idle sleep only (lid open, charger in). Verified through it: both locks hold and the terminal check passes.

**Fallback.** The single-strike runner is unchanged in history: `git show 8d4c998:apps/executor/src/micro-arb/runner.ts > apps/executor/src/micro-arb/runner-single.ts`, then run that with `--event <key>` if the whole-ladder trader misbehaves.

## 11. Dec 21 morning: BTC moved overnight — today's ladder widened to 39 strikes (v0.78c)

**Status check at 9:41 AM PT ("is everything still working?").** All yes. The overnight no-order run of the whole-ladder trader (5:49 PM Dec 20 → 9:59 AM PT Dec 21, stopped by hand once the check was done) evaluated 4,840,862 price updates with 0 errors and 0 tickets; its feeds dropped 17 times (sleep/wake and routine reconnects) and every one recovered by itself, with 2 `⚠️ PRICE FEED DOWN` periods. The cloud scanner ran ~900 overnight cycles at 20 pairs, 0 new signals, 0 errors. Accounts unchanged (Kalshi $10.47; PM US buying power $9.05) and no live ledger exists. The Mac did not sleep overnight.

**Found.** BTC fell from ~$46,100 to ~$45,005 overnight. Every loaded Dec 21 strike (45,500–47,500, chosen the evening before) now sat above the price — the strikes actually being traded (`ABOVE-45000` 0.45/0.48, `RANGE-45000` 0.19/0.20, and 44,750–45,250 around them) were in nobody's list: not the trader's, not the cloud scanner's, so not the Telegram alerts' either. Both venues list the day's ladder far wider than we load: Kalshi 80 above strikes (36,000–55,750) + 80 range strikes (one of them a "$36,249.99 or below" bucket), PM US 75 above + 76 range markets.

**Fix.** Dec 21 ladder widened to **39 strikes, about ±5% around the price**: ABOVE 42,750–47,500 (20) + RANGE 42,750–47,250 (19); `auditedAt 2026-12-21T17:52:45Z`.

**Audit — redone from scratch as a saved file, strike by strike.** `/tmp/sr-audit-1221/audit.mjs` (read-only, keyless; scratch only, see open item 13). For each strike it reads the single Kalshi market (the call the cloud scanner makes) and the PM US event, and compares against expected text **built from the strike number alone**, never from an exchange's answer: Kalshi `status`/`result`, `strike_type` (`greater` / `between`), floor and cap strike, subtitle, the full `rules_primary` and `rules_secondary`, close time; PM US `outcomes`, active/closed/archived, tick size, category, question, end date, the full `description`, and the event's end date; plus a report of any field that differs between strikes. **PASS 39 of 39**, and with `--dist` the built package's 39 Dec 21 pairs are exactly the audited set (same tickers, slugs, close/expiry, audit flags). PM US's machine-readable `assetPriceTerms` (strike, or `rangeLower`/`rangeUpper`, `windowEnd` 22:00Z) agree with the rule text on every strike.

Honest note on the audit itself: the first, unsaved audit of the morning and the first run of the saved script each had a typo **in the expected text** (a doubled ", 2026"; a missing thousands separator in a Kalshi subtitle) and reported false failures — the exchanges' wording was right each time. The script prints the actual value beside the expected one, so such a mistake shows in one line. Keep audits as files, and do not trust a pass from a script that was not read.

**Also changed.** The scanner's 120 ms pause between pairs (`runUsTickCycle`) is now `deps.pairStaggerMs` (production default unchanged at 120). The ingest `us-core` test runs two whole cycles and was sleeping on that pause — about 2 s with 33 pollable pairs, 6.5 s with the wider ladder, over the 5 s test limit — so the test now passes 0.

**Tests.** Domain: BTC pairs 38 → 60 (9 + 12 + 39), with the lowest new strike and the at-the-money range pinned. Executor: `--ladder 2026-12-21` picks 39. Build + typecheck clean, **282 tests** green (same count: assertions were added inside existing tests).

**Effect on the cloud scanner (measured).** Yesterday's final-15-minute log: a 36-pair cycle took ≈2.7 s, giving 4 sweeps a minute (`us-burst 1/5 … 4/5`; the fifth never fits the 50 s budget). With 42 pollable pairs (39 + 3 Fed) a cycle is ≈3.2 s → 3–4 sweeps a minute, each now covering the strikes around the price; far inside the 58 s function limit. **Not deployed:** until the operator gives the go, the cloud scanner and the Telegram alerts still cover the old 17 strikes. The local trader runs on the built code and needs no deploy.

**Rehearsal on the widened list.** No-order run started 10:00 AM PT (`logs/rehearsal/wide-39.out`, ends by itself ≈12:20 PM PT): 39 pairs loaded, both feeds connected to 39 markets, about 180 updates/s in the first 15 s.

**Coverage check — is every strike really watched? (probe on the trader's own two feeds, 40 s and 60 s).** A 75-second no-order pass showed prices on the strikes near BTC and *none* on 16 far ones, so this was checked rather than assumed. PM US delivers a book for all 39 strikes (`MARKET_STATE_OPEN`, first picture within 0.8 s). Kalshi delivers **23**: every strike that has both a bid and an offer. The other 16 are one-sided on Kalshi — the far out-of-the-money ones have offers at 1–2¢ but no bids at all, the deep in-the-money ones have bids at 99¢ but no offers — and the feed helper reports a strike only when it has a bid, an offer, and the offer above the bid (`KalshiOrderBook.topOfBook`), so the trader never evaluates them. One strike did not fit at first (`ABOVE-43250`: two-sided on the public page, silent on the feed); watched on both at once, the feed delivered its picture while it was two-sided (bid 0.98 / offer 0.99) and went silent 3 s later when its only offer vanished. So the silent strikes are a property of the market, not a hole in the feed, and the watched set moves by itself with BTC (22 at 10:06 AM, 23 at 10:20 AM: ABOVE 43,250–46,000 and RANGE 43,500–46,000). Consequence, and the trade-off it exposes: no trade can use a strike whose Kalshi book has an empty side — the safe default for taker trades, since such a strike has no Kalshi exit if the other leg failed (open item 14).

## 12. Hands-off arming (v0.78d) — operator decision 2026-12-21; first live session run by ZCode

**Decision.** Asked on the morning of Dec 21 to start the first live trade from a terminal, the operator replied: "Can't you do this? This is what I thought we were working towards — our first automated successful arbitrage trade", and then chose explicitly: **"Yes, go — one attempt"** — ZCode arms and runs today's live trade itself: real money, 12:45–2:00 PM PT, one attempt, $5 per exchange. That is a go for **this one session**. It does not carry to any later one: every later real-money session still needs the operator's fresh, explicit go (the answer to open item 10, for one day only).

**What changed.** `--live` still needs `ARB_LIVE_ENABLED=true` and the operator's confirmation for the amount, in one of two forms:
- a terminal is attached → the typed `LIVE $<clip>`, exactly as before;
- no terminal (an unattended start) → the start itself must carry `ARB_LIVE_CONFIRM='LIVE $<clip> <YYYY-MM-DD>'`: the typed phrase plus the local calendar date (`session.ts`: `handsOffLivePhrase`, `isHandsOffLiveConfirmation`; exact match, no trimming). The date makes a go good for one amount on one day, so a value left in a shell profile or a launcher cannot arm the next day. The runner reads the variable once and deletes it at once, so nothing started later inherits it; a terminal with the variable set still asks for the typed line.

Everything after the confirmation is the same code as before. The session's `start` record and the mode line now carry `armed: hands-off` or `typed`.

**Verified.** 3 tests (`test/micro-arb-session.test.ts`: phrase shape, exact-match refusals, no carry-over to the next day); build + typecheck clean, **285 tests** green. Five real starts without a terminal (`< /dev/null`), each refused in 1–2 s with exit 1 and no live record created: no confirmation; confirmation without the date; yesterday's date; a valid confirmation with the live switch off; a valid confirmation for a retired sports pair (refused by pair selection before arming). **Not verifiable in advance:** the positive hands-off path, because an armed session is live by definition — its first run is today's.

**How today's session is run** (so another session can read or repeat it; from the repo root, after the `cd` and `PATH` lines of §7):
```bash
# --live is REQUIRED (flag + env gates together); without the flag the runner starts in SHADOW mode.
ARB_LIVE_ENABLED=true ARB_LIVE_CONFIRM="LIVE $5 $(date +%F)" \
  caffeinate -i npx tsx apps/executor/src/micro-arb/runner.ts \
  --live --ladder 2026-12-21 --duration 4500 --clip 5 --max-attempts 1 < /dev/null
```
ZCode starts it from a launcher that first waits for the window and refuses to start if the `KILL` file exists or another trader is still running; the whole wait and session run under `caffeinate -i`. Output: `logs/live/2026-12-21/trader.out`, milestones in `logs/live/2026-12-21/meta`, the trader's own records in `apps/executor/logs/micro-arb-live-*.jsonl` and `micro-arb-live-ledger.jsonl`. Stop it at any time with `touch KILL` in the repo root.

**Scheduled.** At 11:20 AM PT the launcher was started under `caffeinate -i` (waits for 12:45:00, then runs the trader once); it refuses to start if the `KILL` file exists or another trader is still running. **No other session should arm a trader for the Dec 21 window.** A check is read at 12:47 PM (started, armed, feeds up) and again at 2:03 PM (how it ended), and every fill is reconciled against both venues afterwards.
