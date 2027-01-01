# Marketing Operations Runbook (2026-12-31)

Goal: the marketing machine runs without the operator. Operator involvement = one 20-minute setup session + clipboard pastes when convenient. Metric that matters: **Telegram free-feed members** (docs/promo/marketing-metrics.json) until a paid tier exists.

## Fully automated (crons + standing receipts mandate)

| Job | When | What |
|---|---|---|
| X mention replies | every 3h (min :23) | Receipts-backed replies to technical questions; guardrails in docs/promo/x/mentions-answered.json (max 3/check, ≥60s apart, never initiates, receipts-only numbers) |
| Manifold market check | same cron | Comments on market S9tS0Ncyyd answered via manifold API; notable bets flagged |
| Weekly receipts digest | Sundays 9:07 AM PT | scripts/promo-weekly-digest.ts — composes from the account's own alert tweets, posts 1 thread, records metrics |
| Scanner alerts (Telegram/X) | continuous | alerter (v0.86b+) — the product's live proof |
| Receipts notes + milestone threads | on milestone | executor lane standing mandate; scanner lane may publish on operator override |

## Semi-automated (I draft to clipboard/file, operator pastes; zero thinking required)

Pending drafts live in docs/promo/drafts/:
- Kalshi Discord post (2026-12-31) — post in discord.gg/kalshi (#general/showcase)
- Polymarket Discord post (2026-12-31) — discord.gg/polymarket
- Reddit fee-finding post (2026-12-31) — text post, NO link in body (fresh-account protection); link only in comments if asked

Rule: when operator says "next", pbcopy the next pending draft and tell them where it goes.

## Operator one-time setup (one ~20-min session, whenever)

1. **dev.to** (unlocks automated long-form publishing): in Calder browser, dev.to → Sign up with GitHub (calderbuilds) → Settings → Extensions → API key → give to agent → stash: AWS_PROFILE=personal aws secretsmanager create-secret --name spreadradar/devto-api --secret-string '{"apiKey":"<key>"}'. Then scripts/publish-devto.ts publishes drafts automatically. Drafts ready: docs/promo/devto/story0-first-live-attempt.md, story1-armed-67-minutes-zero-trades.md.
2. **Reddit**: create/log into a Reddit account (calderbuilds persona). Tell agent the username; agent drafts posts to clipboard weekly.
3. **HN**: register calderbuilds (calder@ailabs.it.com) at news.ycombinator.com. Then agent drafts 3-5 comments/week for the first 2 weeks (slow-burn; see promotion-drafts.md Story 3), operator pastes.
4. **Optional — outreach email**: Zoho SMTP app password (calder@ailabs.it.com) → agent can run newsletter-classified outreach + rate-card emails.
5. **Optional — paid test**: Reddit Ads account + $50 cap (operator billing identity) → agent runs the r/Kalshi+r/PredictionMarkets test and reports cost-per-Telegram-join vs the free-channel baseline.

## Weekly review (agent-initiated, Sundays after digest)

Append to marketing-metrics.json: telegram members, x followers, digest posted, channel results. Kill/scale rule for paid tests: a channel must produce joins at a cost the operator pre-approves; otherwise double down on what moved the number free.

## Do NOT

- Post bursts or near-identical content (X suppresses; v0.68 data)
- Initiate cold contact on X (replies only)
- Automate posting into third-party Discords/Reddit (their ToS bans bots; human paste only)
- Pay for ads before free-channel baselines exist
