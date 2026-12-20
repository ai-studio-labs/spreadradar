# Live Readiness: First Real Polymarket US Order, Executor Hardening, BTC Ladder Rollover (v0.77)

**Date:** 2026-12-20 (Sunday)
**Author:** Calder (ZCode executor session — took over from the Kimi Code sessions, which stopped 2026-12-19 at 12:11 PM PT, right after the v0.76b commit)
**Status:** Both operator accounts are funded and proven tradable. The live executor is hardened against five defects that real orders exposed. The Dec 20 and Dec 21 BTC ladders are loaded. **Zero live arbitrage orders have been placed.** The operator gave the go on 2026-12-20 to commit, push and deploy this revision.

---

## 1. Operator decisions (2026-12-20)

- **Real-money trading is non-sports only.** Sports pairs are scanned, alerted and shadow-tested, never traded with real money. The runner now refuses `--live` on any `nfl`/`nba`/`nhl` pair.
- Authorized today: start work; **one** tiny (~$1) Polymarket US test order; a Kalshi demo (fake-money) order check.
- Still the operator's call: commit/push, cloud deploy, and the go for the first live arbitrage attempt (the operator types `LIVE $<clip>` in a real terminal — the runner will not arm otherwise).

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

RESULTS_PLACEHOLDER

## 7. How to run the next window (Dec 21, settles 2:00 PM PT)

```bash
cd /Users/dana/DANASZOVA/REPOSITORIES/CRYPTO/spreadradar
export PATH=/Users/dana/.nvm/versions/node/v26.15.0/bin:$PATH

# Rehearsal — no orders can be placed. Run one watcher per strike from ~1:00 PM PT.
npx tsx apps/executor/src/micro-arb/runner.ts --event CRYPTO-BTC-ABOVE-46750-12-21-K-US --duration 3300 --clip 5 --preview

# Live — ONE attempt, $5 per leg, non-sports pair only. Requires a real terminal.
ARB_LIVE_ENABLED=true npx tsx apps/executor/src/micro-arb/runner.ts \
  --event CRYPTO-BTC-ABOVE-46750-12-21-K-US --duration 2400 --clip 5 --max-attempts 1
# At the prompt type exactly:  LIVE $5
# Stop at any time: Ctrl+C, or `touch KILL` in the repo root.
```

Evidence after any live run: `apps/executor/logs/micro-arb-live-ledger.jsonl` + `micro-arb-live-*.jsonl`, then both venue UIs.

## 8. Open items

1. **Unverified rules:** PM US margin enforcement on NO buys; whether the promo rebate is ever credited; PM US minimum order size in practice (market field says 0.01).
2. `synchronousExecution: true` / `maxBlockTime` on PM US order placement would return fills in one round trip instead of polling — not yet used.
3. Saturday's finished **sports** pairs are still `active: true` (they rely on the 56h grace + manual retirement; only the daily BTC ladder self-retires). CloudWatch shows the resulting errors until they are retired or age out.
4. Housekeeping not done: Saturday's finished sports pairs still `active: true` (PM Intl 404 noise in the paper daemon); public `scorecard.json` stale (2nd paper trade +$2.27 unpublished); `macro-scorecard.json` never published.
5. Non-sports opportunity is narrow: Kalshi runs the BTC ladder **only at 5pm ET** (no hourly ladder). PM US has 5/15/60-minute "Up or Down" BTC markets on the same index; no matching Kalshi product was found in a quick look.
6. The Fed hike-25 pair sits 1–2¢ apart all day with deep books on both venues — below taker fees, profitable only with a resting (maker) leg. A maker-first entry model is the most promising non-sports strategy after trade #1.
