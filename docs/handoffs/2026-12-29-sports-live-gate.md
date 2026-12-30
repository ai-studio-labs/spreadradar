# v0.99 — Sports Live Gate (operator decision 2026-12-29)

**Author:** Executor (paper-broker) session
**Date:** 2026-12-29, afternoon PT
**Status:** CODE SHIPPED (tests green), deploy batched with the quiet-window window (~5:15 PM PT) alongside the expiry_reject throttle fix. `TRADER_ALLOW_SPORTS_LIVE` is **not set** in the TraderStack — a default deploy still refuses sports.

## The decision

Operator (2026-12-29): "lets remove our self imposed sports constraint - we need to make the best venue choices based on the data."

This supersedes the 2026-12-20 non-sports-only real-money constraint (itself an operator decision). Context the operator weighed:

- Kalshi's sports event contracts are CFTC-regulated products served to the operator's account; access was never the blocker. (Caveat flagged once, not adjudicated: a handful of state gambling regulators — NJ/NV among them — have contested Kalshi sports contracts in court; Kalshi's federal-preemption position has prevailed so far. California was not among the challengers. Operator's call.)
- Receipts from the replay lane: Spurs–Cavs NBA dual-WS replay (71,483 ticks) produced 1,658 in-game signal ticks / 37 episodes / median 4.12s, +$162.64 at a $100 clip (81.4% capture). TNF NFL 1s capture: 3 signal ticks / 2 episodes, +$5.50 (46.3% capture). Pre-game is dead in both studies (0 signals in 23k+ ticks). Sports edges are larger in absolute dollars and ~30× longer-lived than crypto's ≤0.13s gaps.
- Comparative live crypto picture: 9 completed arbs / ~8 days, +$4.93 gross total, ~1 fill/day.

## What changed

`apps/executor/src/micro-arb/session.ts`:

- New exported module const `MICRO_ARB_ALLOW_SPORTS_LIVE` = `process.env.TRADER_ALLOW_SPORTS_LIVE === '1'` (module-level env read, same idiom as `MICRO_ARB_MAX_DAILY_LOSS_USD` in `live.ts`).
- `selectSessionPairs` options gain `allowSportsLive?: boolean`; resolution is `options.allowSportsLive ?? MICRO_ARB_ALLOW_SPORTS_LIVE`.
- Live + sports league + not armed → throws with an explicit message naming the env flag. Armed (or shadow mode) → sports pairs pass every other gate unchanged (active, not closed, YES-side Kalshi leg, resolution audit status comes from the curated pair entry itself).
- Callers needed no signature changes — the env default flows through the existing options object.

Comments updated in `cloud-entry.ts` (BTC tripwire note: the sports gate is a no-op for ladders since the filter only selects `CRYPTO-BTC-` pairs). Test updated in `apps/executor/test/micro-arb-session.test.ts` (refusal regex + new positive case for the armed session).

**Verification:** `npx vitest run` at repo root — 39 files / 414 tests green (same count as the v0.98 ship).

## Doctrine updates

- AGENTS.md decision #2 rewritten (data-driven venue choice; per-session arm; first sports window per game still follows micro-arb protocol: shadow/preview → explicit per-game go → small clip).
- Decision #4, micro-arb pilot bullet, v0.76 lane bullet, and the non-negotiable doctrines line all annotated with the supersession (history preserved, not rewritten).
- PLAN.md revision history entry added.

## Deliberately NOT done

- **No real sports order is implied by this change.** Arming is per-session via env; the TraderStack does not set the flag, so the two BTC schedules keep their exact current behavior.
- **No sports schedule/window automation yet.** The existing schedules are BTC-ladder-specific (`--ladder` filters `CRYPTO-BTC-`). A sports window = curated audited pair + `ARB_LIVE_CONFIRM` phrase + `TRADER_ALLOW_SPORTS_LIVE=1` at task launch. Per-game resolution audit is doctrine: every new game market needs its own audit before arming (wording both venues, primary resolution source).
- Next scheduled BTC windows (hourly ladder, flagship 12:44 PM PT) are untouched.

## First sports live trade — checklist when the operator green-lights a game

1. Pick the game from replay data: competitive NBA (high-total, tight spread) ≫ one-sided NFL. Avoid blowout risk (TNF produced 3 signal ticks in 3h).
2. Curate + resolution-audit the exact pair both venues (`CURATED_US_PAIRS` entry with substantive audit; expected wording from templates).
3. Shadow/preview session on the live game → receipts.
4. Operator go for that game → arm with small clip ($5/leg posture, not the crypto $10 — sports in-game velocity is the magnified unwind class; v0.96 velocity gate + v0.98 taker fallback apply).
5. Telegram ping on attempt_start/result per existing route.

## Related queued work

- ETH resolution audit (both venues' ETH settlement source) — gates the ETH ladder port; same quiet-window/next-day slot.
- `expiry_reject` receipt-log throttling (S3/CloudWatch bloat — a single hourly run folder produced a 396 MB full-record file today).

## Addendum 2026-12-30 (slate recon corrections)

- **Kalshi close_time replica instability (ARMING HAZARD):** the KXNBAGAME close times flip-flopped
  between API reads on 2026-12-30 (e.g., CHIATL read 2027-01-01T00:00Z at 9 AM and
  2026-12-30T02:33Z at 11:15 — a 46-hour swing; the event endpoint and a triple-read finally
  agreed on TONIGHT). Rule: **triple-read close_time (event endpoint) before arming any window;
  never arm from a single read.**
- **Kalshi DEC30-slate close convention differs from Dec 19:** BOSCHI/NOPDET close
  2027-01-02T01:00Z — ~49h AFTER tipoff (markets trade through the game and the next day). Use
  the venue's close_time verbatim in the pair entry; the in-game window is what the arb needs.
- **PM US NBA slug convention changed:** game moneylines now `aec-nba-<away>-<home>-<YYYY-MM-DD>
  -v2` (Dec 19 era was `aec-nba-<away>-<home>-<date>` no suffix; search-index slugs dropped the
  aec- prefix). The moneyline market is the single `aec` instrument inside a ~749-market event
  (spreads/quarters/player props) — always select by description "settle to the winner", never by
  position.
- **Tomorrow's (Wed 12-30) 6-game overlapping slate:** BOS@CHI 8:00 PM ET (5:00 PM PT) + HOU@GS,
  NY@UTA, PHI@PHO, NO@DET, WAS@TOR (times per PM US event pages). Plan: AM moneyline prices both
  venues → pick tightest → midday per-game audit + curated pair → shadow from ~1h before tip.
