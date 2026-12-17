# 2026-12-16 — X reach audit & anti-spam alerter (1 alert + 1 recap per game)

Author: Calder (scanner/infra session)

## Why

Dana asked why nobody seems to know about SpreadRadar. A read-only X API check (OAuth 1.0a with query params included in the signature base string — `buildOAuth1Header` only signs `oauth_*` params, which is fine for POST JSON but returns 401 on GET URLs with `?query` unless query params are signed too) showed:

- `@ailabsitx`: **1 follower**, 73 tweets.
- First Spurs–Cavs tweet (`2026-12-16T01:51:42Z`, 2.8% edge): **484 impressions**.
- **All 13 subsequent Spurs–Cavs burst tweets** (`02:59Z`–`03:43Z`, up to 3 within the same second): **0 impressions**.
- Same for Monday's late burst (`04:15Z`–`04:17Z`): **0 impressions**.

Conclusion: X's spam filter silently suppresses rapid-fire, near-identical template tweets from small accounts even though `POST /2/tweets` returns 200. More bot alerts ≠ more reach; they were actively hurting distribution.

## What changed

- **`gameKeyOf(eventKey)`** (`apps/alerter/src/decide.ts`): strips trailing `-K-US` so `NBA-LAL-MIN-2026-12-16` and `NBA-LAL-MIN-2026-12-16-K-US` are treated as ONE game for X.
- **One first-edge X alert per game:**
  - `cycle.ts` sorts signals by `firstSeenAt` ascending (previously S3 key hash order = random) so the earliest signal of a game is the one tweeted.
  - `decidePendingSends(..., xGameAlreadyPosted)` returns `skipDuplicateX: true` for later signals of an already-tweeted game; `cycle.ts` stamps `xSkippedAt` so they are never retried. Prevents same-cycle double-posts too.
  - Removed the obsolete `inGameXCCooldownMs` / `IN_GAME_X_COOLDOWN_MINUTES` knob (`decide.ts`, `cycle.ts`, `lambda.ts`, `infra/src/stack.ts`). Telegram paid (instant) + free (30m delay) behavior is unchanged.
- **One post-settlement recap tweet per game:**
  - `formatRecapTweet(gameKey, signals, logUrl)` (`apps/alerter/src/x.ts`): `🏁 <game> — final receipts`, count, min–max taker net edge (via `takerPackageCost`), `(PM US promo fees)` disclosure when applicable, largest edge + compact depth, "Every one paid $1.00 at settlement", log URL. Validated ≤280 weighted chars.
  - Fires only when: at least one signal of the game was actually tweeted (`xPostedAt`), every signal of the game has a Kalshi settlement (`fetchSettlements`), and kickoff was within `RECAP_WINDOW_MS = 12h` (so deploying tonight does NOT blast recaps for games from Dec 3–15).
  - On success, stamps optional `Dissemination.xRecapPostedAt` (`packages/storage/src/types.ts`) on every signal of the game. On X API failure, leaves it unset and retries next minute.
- **Offline tests:** `AlertCycleExtras.marketReader?: MarketStatusReader` injected in `cycle.test.ts` so X/recap tests never hit the real Kalshi API. 190 tests green across 8 workspaces; typecheck + offline `cdk synth` clean.

## Manual follow-ups (with Dana)

- Old zero-impression burst tweets from Dec 14/15 are still on the timeline; cleanup via `DELETE /2/tweets/:id` requires Dana's confirmation (or manual deletion).
- Original data-insight threads (e.g. `threads/2026-12-16-spurs-cavs-speed.json` via `npm run post-thread -w @spreadradar/alerter`) are the growth lever alongside the curated bot feed.

## `PLAN.md`

Logged as **v0.68**.
