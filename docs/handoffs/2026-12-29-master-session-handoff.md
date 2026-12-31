# MASTER SESSION HANDOFF — Executor Lane, 2026-12-29 late afternoon PT

**Purpose:** one document a brand-new agent session can read to run the trading operation without
missing a beat. Written because the session keeps compacting; this is the canonical on-disk state.
Companion to `AGENTS.md` (house rules + doctrines — READ IT FIRST) and the day's feature handoffs.

---

## 0. IF YOU ARE A NEW SESSION — DO THESE FIRST, IN ORDER

1. **Read `AGENTS.md`** at the repo root — doctrines, git discipline (never `git add -A`, check
   `git status --short` before touching shared files), build/test/deploy commands.
2. **Deploy: DONE 2026-12-29 5:17 PM PT** — image `:latest` = commit `479868a` (includes v0.99
   sports gate + v0.99b throttle). Both schedules verified ENABLED;
   `TRADER_ALLOW_SPORTS_LIVE` verified ABSENT from the task definition (default deploy refuses
   sports — correct). The 17:02 PT hourly task still runs pre-deploy code by design; the 18:02 PT
   hourly task boots the new image (`:latest` pin). **Throttle VERIFIED live 6:14 PM PT:** the
   18:02 task (taskDef rev :12, started 18:02:28) produced a 1,317-byte full-record log in its
   first 11 minutes containing exactly ONE receipt (`start`) — zero `expiry_reject` spam; the
   pre-fix image generated ~333 lines/sec in the same conditions (the 17:02 task's folder hit
   322 MB by 17:48). One `expiry_reject` line per pair appears only when pairs enter their final
   15 minutes (~45 min into each hourly task) — that's correct behavior, not spam. **If redeploying:** same
   command — `bash scripts/deploy-trader.sh -c traderScheduleEnabled=1 -c traderHourlyScheduleEnabled=1`
   (~30s), never a bare `cdk deploy TraderStack` (resets schedules to DISABLED).
3. Then continue with "Tonight" and "This week" below.

**Env traps:** every Bash call starts fresh in `/Users/dana/DANASZOVA/REPOSITORIES/CRYPTO` — `cd`
into `spreadradar` first. AWS = profile `personal`, account `904653451835`, us-east-1; prefix CLI
calls with `AWS_PROFILE=personal` inline. Git author is repo-local (Calder identity) — do not
"fix" it. Do not read `.env` or Secrets Manager creds into output; repo scripts load them.

## 1. Identity & mission

- **Repo:** `/Users/dana/DANASZOVA/REPOSITORIES/CRYPTO/spreadradar` →
  `git@github.com:ai-studio-labs/spreadradar.git`, branch `main`. ONE shared working tree with a
  second session ("Calder" — scanner/infra/promotions). Executor lane = the trader, the receipts,
  the publishing of receipt-worthy events (AGENTS.md #8, operator standing authorization).
- **Mission:** fully automatic cross-venue micro-arb on **Kalshi × Polymarket US** (the only
  CFTC-regulated pair with API access for this operator). A human only ever ARMS windows — never
  places orders. One-off order scripts are BANNED (Fed fiasco doctrine); manual orders are
  operator-only; preview-only diagnostics allowed. Receipts over claims — never assert what a
  ledger can't back.
- **Deploy discipline:** never interrupt a live window with a deploy; quiet build windows are
  ~5:15 PM–11 PM PT and mornings. Deploy MUST pass both `-c traderScheduleEnabled=1 -c
  traderHourlyScheduleEnabled=1` flags (a bare `cdk deploy TraderStack` resets schedules to
  DISABLED).

## 2. The books (reconciled hard-fought 2026-12-29 — do not re-litigate)

- Operator deposited **$60 total** (Kalshi 3×$10, PM US 3×$10). Operator's venue UIs showed
  Kalshi **$25.62** + PM US **$16.73** = **$42.35**.
- Math: $60.00 − $17.12 receipted all-time trading P&L = $42.88 expected; $0.53 gap = Kalshi
  $0.47 signup bonus + fee rounding. The earlier "you implied $74-80 deposits" fight came from
  reading PM's API `currentBalance` as equity — it includes $20.16 margin locked against the Fed
  position. **NEVER quote `currentBalance` as PM equity; the UI number (buying power + position
  mark) is the truth.**
- This morning's PM −$5.09 cash move (9:34–10:05 AM PT, no ledger events) = settlement lag on the
  3:14 AM hedge's losing leg; matched by Kalshi +$3.81 same window. Already counted in the
  receipted trade. NOT a new loss.
- **Milestone:** next $60 deposit unlocks when all-time trading P&L ≥ **+$1** (currently
  −$17.12). Fed position likely settles +$17 on Jan 27, 2027 (see §5) — nearly erases the losses
  by itself in the expected case.
- AWS bill: ~$5.87 for December (ECS $1.54, S3 $2.33, Secrets $1.56, VPC $0.39). S3 was creeping
  (receipt bloat — now fixed by v0.99b). Operator covers it; one arb/day already pays for it.

## 3. Ledger reading — READ THIS BEFORE ANY TALLY (a tally went wrong today)

- Receipt files on S3 `s3://traderstack-traderruns7ed4cac6-umgzrqmizxme/runs/<date>/<startedMs>/`:
  `micro-arb-live-ledger.jsonl` (attempt records ONLY) vs `micro-arb-live-<ts>.jsonl` (FULL
  record — the bloated one). Date folders follow **PT boot date** — overnight trades from a
  previous-evening-booted task land under the PRIOR day's prefix. Today's 3:14 AM arb lives in a
  `2026-12-28/` folder.
- **Schema:** records use **`kind`** (`arb_attempt_start` / `arb_leg_result` / `arb_attempt_end` /
  `arb_maker_rest_start` / `arb_unwind_*` / `arb_maker_taker_fallback`), and end records carry
  **`attemptPnlUsd`** (NOT `type`/`netUsd` — tallying on those silently returns zero and lies to
  you). The previous session's first afternoon tally missed a 1:35 PM attempt because of exactly
  this.
- Verify counts from `arb_attempt_end` records, never log greps (a "27 hedged" scare today was a
  grep artifact double-matching a `hedged=14ct` field).

## 4. Today (2026-12-29) — what happened, all committed & pushed

| Commit | What |
|---|---|
| `1fe37b0` | **v0.99 sports live gate** — operator decision LIFTS the 2026-12-20 non-sports-only constraint. `selectSessionPairs` admits live NFL/NBA/NHL pairs only when armed (`TRADER_ALLOW_SPORTS_LIVE=1` env or `allowSportsLive` option); default deploy still refuses. AGENTS.md/PLAN.md updated. Handoff: `docs/handoffs/2026-12-29-sports-live-gate.md` (includes first-game checklist). **No sports order implied by shipping this.** |
| `bbc7b37` | **v0.99b expiry_reject throttle** — counters per-evaluation, receipt log once per pair per window (396 MB/run-folder bloat killed). |
| `f99f4d0` | **ETH settlement-source audit: PASS** — Kalshi KXETHD/KXETH15M (ERTI/ETHUSDRTI) = PM US eth-* (ETHUSD_RTI) = the one CF Benchmarks Ether-Dollar RTI (administrator's page names Kalshi as settlement user). Identical 60-print/60s simple-average sampling, 2dp rounding, ≥ convention. Same equivalence standard BTC passed. Handoff: `docs/handoffs/2026-12-29-eth-settlement-audit.md`. |
| `2960fb7` | AGENTS.md links for both. |

- **Scorecard today (PT):** 17 attempts → net **+$0.3115**. Hedged arb 3:14 AM +$0.7672 (14ct);
  unwinds 2:58 AM −$0.91 / 3:49 AM **+$0.45** (a positive unwind); 14 no-fills (incl. 1:35 PM);
  quiet since 1:35 PM. All 9 lifetime completed arbs are profitable (+$4.93 gross); all historical
  bleed was the one-legged unwind path (v0.96–v0.98 machinery now addresses it).
- **Taker-fallback receipts: 0 so far** — no maker attempt reached final-rest-expiry today; first
  live exercise still pending a busy tape. Verify by tallying `arb_maker_taker_fallback` records.

## 5. Frozen Fed position (do not touch, do not trade around)

LONG 20 NO on "25 bps Increase" Jan 27 2027 FOMC (bought ~14.3¢, cost ~$2.86). PM displays it as
netPosition −20 because PM NO buys book to `qtySold` — the negative sign does NOT mean short.
NO ~13.1¢ → market implies ~87% no-hike. Jan 27 settlement: no hike → +$20 payout (~+$17 net,
nearly erases all arb losses); hike → −$2.86. EV ≈ +$14.50. Margin $20.16 is PM holding the
operator's own cash as NO-buy collateral — it returns at settlement; until then it locks $20 of
PM buying power (pmShortCapacityUsd auto-adapts, ~$13.92). FROZEN: no orders, ever.

## 6. The strategy map (operator-ratified direction — the "own the clock" pitch)

One venue pair, every hour covered by whichever tape is moving; goal = 2–4 funded attempts/day
instead of ~1. Layers, by time (all PT):

- **Overnight 12 AM–7 AM — BTC ladders, fully automatic** (proven: 9/9 wins overnight; continuous
  schedules already run this 24/7).
- **Daytime 7 AM–4 PM — ETH ladders** (next build: port BTC ladder templates by underlying; audit
  passed today) **+ politics when PM US lists any** (latent: PM US currently lists ZERO politics;
  the scanner watcher pattern-matches political keywords hourly and will surface candidates — zero
  build, activates on their listing decision).
- **Evenings 4–10 PM — select sports, in-game only.** Replay receipts: competitive NBA = 37
  episodes/game, 81.4% capture, 1–4s edges; one-sided NFL = 3 episodes. Discipline: scanner picks
  the game from live dislocation data; shadow every decent slate; trade only competitive games
  armed per game with `TRADER_ALLOW_SPORTS_LIVE=1` + the confirm phrase, $5/leg posture, v0.96
  velocity gate + v0.98 fallback engaged. Pre-game is dead (0 signals in 23k+ ticks of study).
- Venue research dead ends (don't re-probe): Kalshi has 356 crypto series but PM US's non-sports
  catalog is BTC/ETH only — XRP/ZEC/XLM/oil/gold/CPI have no counterpart. Third venue: nothing
  legal+API for this operator; not worth time.

## 7. Open items (priority order)

1. **Deploy** (§0.2) — then verify throttle + schedules.
2. **Tonight ~10 PM PT:** overnight tally from the ledgers (method §3) + look for first
   `arb_maker_taker_fallback` receipts + fresh venue balances (`scripts/pm-us-account.ts`,
   `scripts/kalshi-shards.ts` — the `balance_dollars` line is the truth). Telegram pings
   `@spreadradarmonster_free` automatically on any attempt.
3. **Next build window (morning/quiet): ETH ladder port.** Parameterize `ladder-build.ts` BTC
   templates by underlying (strike band, `T{X-0.01}` mapping, ≥ wording, 5pm ET daily anchor +
   hourly/15m slots). First: probe KXETHD hourly-shape listing during an active hour (lazy
   listing ~1h ahead, same as BTC hourlies). Check Kalshi ETH-market fee schedule at plan time.
   New lane posture: shadow receipts → small clip.
4. **Sports first game (operator said "lets do it" 2026-12-29 ~5:40 PM PT — SHADOW ONLY, no
   money without explicit per-game go):** slate recon 12-29/12-30 had two corrections: (a) the
   Kalshi "DEC29" 9-game slate played TUESDAY 12-29 evening with NO PM US counterparts — nothing
   tradeable; (b) **WEDNESDAY 12-30 is the shadow day** — the 6 overlapping games (Kalshi "DEC30"
   set == PM US 2026-12-30 set): BOS-CHI (8 PM ET / 5 PM PT, Celtics +16.5 underdog — AVOID per
   pair-selection data), HOU-GS (7 PM PT), NY-UTA, PHI-PHO, NO-DET, WAS-TOR. Moneyline family
   `aec-nba-<away>-<home>-2026-12-30-v2`. **12-30 2:07 PM PT (cron `01MB47JWW23DSTGVZ4F8T0JXG0`):**
   pick the tightest moneyline both venues → triple-read Kalshi close (replica hazard) →
   per-game resolution audit + curated pair + suite → launch SHADOW ~1h pre-tip (one-off Fargate,
   `--shadow --event NBA-<AWAY>-<HOME>-2026-12-30-K-US`, TRADER_DURATION_SEC=14400; NO live
   arming) → receipts to operator → operator decides on first real-money sports go.
5. **Friday tuning queue (from earlier handoffs):** taker-fallback threshold from receipts;
   balance-tilt on/off (`TRADER_TILT_IMBALANCE_RATIO`, built ships-off); claims enforce-vs-shadow;
   velocity calm-streak.
6. **Public alert fee model — AWAITING operator go:** cloud scanner public alerts still price the
   promo fee (`api_promo` θ=0.02085) while the venue collects `api_standard` (θ=0.0695); the
   trader prices reality. Proposed: switch public alert default to `api_standard` (small code
   change + deploy, decision #6 operator-visible). Asked 2026-12-29, NOT yet ratified.
7. Jan 27, 2027: Fed position settles (§5). No action before then.

## 8. Reconciliation & comms notes

- Operator comms style: plain-language, receipts-first, they hate grandiosity. They will check in
  with "any action?" — answer from the ledger (§3), with times in PT.
- Promotion (executor lane, AGENTS.md #8): publish only receipt-backed events via
  `scripts/post-x-thread.ts` (`--yes` required) from @ailabsitx; Calder owns other promotion and
  checks the drafts doc first. Nothing published that the ledger can't back.
- S3 receipt sync: incremental 60s (`TRADER_RECEIPT_SYNC_SEC`); ledger files land at task end.
  CloudWatch group `/spreadradar/trader`. Operator stop switch: `scripts/trader-cloud-pause.sh
  disable` (kills both schedules).
- Current limits posture (capital step 2026-12-27): clip $10/leg, calendar-day wall $30, unwind
  drag $2. Next capital consideration (~$50/exchange) awaits the +$1 all-time milestone or
  operator override.

## Morning-after scorecard (2026-12-30 9:00 AM PT)

- Overnight 12 AM–7 AM PT: 6 attempts → 1 hedged arb 6:30 AM **+$0.3843**, 5 no-fills, **zero
  unwinds**. Back-to-back positive days: Dec 29 +$0.3115 (17 attempts), Dec 30 +$0.3843 so far.
- All-time trading P&L: **−$16.42** (was −$17.12). Milestone for next $60 add: +$1.
- Balances 9:00 AM PT: Kalshi **$30.42** (crypto shard 2: $30.41); PM US buying power **$9.51**,
  margin $20.16 (frozen Fed NO position, settles Jan 27 2027 — expected +$17). Combined visible
  ≈ $42.7, consistent with the overnight win after cross-venue leg placement.
- Still zero `arb_maker_taker_fallback` receipts (path not yet exercised live — Friday tuning item
  stays open).
- Today's agenda: NBA 9-game slate tips 4:00–7:30 PM PT (books open this morning) → pick
  competitive game → per-game audit → curated pair → shadow ~4 PM PT. ETH ladder port in the
  build window if time allows.

## APPROVED PLAN 2026-12-30 evening (operator: "love it - approved")

- **Thu 12-31 build window: ETH LADDER PORT.** Settlement audit PASSED 12-29
  (`docs/handoffs/2026-12-29-eth-settlement-audit.md` — all 4 axes). Work, in order:
  1. Probe KXETHD hourly-shape listing during an active hour (lazy listing ~1h ahead, same as BTC
     hourlies; the 12-29 probe saw only daily-shape KXETHD markets + KXETH15M intraday).
  2. Parameterize `apps/executor/src/micro-arb/ladder-build.ts` BTC templates by underlying
     (BTC→ETH): strike band around spot, `T{X-0.01}` mapping, ≥ wording, 5pm ET daily anchor +
     hourly/15m slots. Expected near-zero new decision logic.
  3. Check Kalshi ETH-market fee schedule at plan time (planner prices actuals; verify no
     surprise category fee on KXETH*).
  4. Tests + suite green + deploy (both schedule flags). First ETH window runs SHADOW-postured:
     receipts first, small clip, operator go per the usual new-lane protocol.
- **Fri 1-1 tuning day:** arm v1.00 size-to-depth live IF the 12-31 7:13 AM overnight receipts
  pass; sports velocity threshold from the 12-30 game receipts → one re-shadow Friday evening;
  fold in standing Friday items (fallback thresholds, tilt decision).
- **First real-money sports game: Fri eve or Sat** — only if Friday's re-shadow validates;
  per-game operator go, $5 clip, armed tip−1h.
- Cron `01MB4C8N3K1VWC0G2Y6QD1V3ZS` fires 9:07 AM PT 12-31 to start the ETH port.
