# SpreadRadar — Master Session Handoff (Dec 17, 2026)

**Purpose:** Single onboarding document for any fresh Kimi Code session, collaborator, or Calder GitHub work. Read this together with `AGENTS.md` before touching code, infra, or public channels.
**Canonical repo:** `/Users/dana/DANASZOVA/REPOSITORIES/CRYPTO/spreadradar` → `git@github.com:ai-studio-labs/spreadradar.git` (`main`).
**Current revision:** v0.72 (see `PLAN.md` revision history for full chronological detail).

---

## 1. Identity, privacy & public presence

- **Public pen name:** **Calder** (`calder@ailabs.it.com`, Zoho Mail free tier).
- **GitHub org:** `ai-studio-labs`. Repo-local git author in `spreadradar` is `Calder <calder@ailabs.it.com>`.
- **Manifold:** `@calderbuilds` (API key in `apps/executor/.env` / local env; profile display name had a typo `Caldor` — fix to `Calder` if still present). Manifold `GET /v0/comments` returns ProseMirror `content` JSON, not flat text.
- **X (Twitter):** `@ailabsitx` ("SpreadRadar · Kalshi×Polymarket scanner"), bio links `spreadradar.ailabs.it.com` and Telegram `@spreadradarmonster_free`. X API OAuth1 creds live in `apps/executor/.env` (never commit).
- **Labs site:** `https://ailabs.it.com` (+ `/notes/` research articles). **Receipts site:** `https://spreadradar.ailabs.it.com` (+ `/scorecard.json` for the single-leg paper broker).
- **Hacker News:** account `danaszova` (karma 1; new-account Show HN submissions are temporarily restricted, and comments were rate-limited/ghosted — parked/lurking only, no mod contact yet).
- **Reddit:** account suspended sitewide (new-account link spam filter); appeal submitted, parked — do not create ban-evasion accounts.
- **HARD PRIVACY RULE:** Never put the operator's real name, personal Gmail, or employer name in commits, docs, code comments, issues, PRs, or posts. Calder is a builder persona; never claim to be a large team or fabricate credentials.

---

## 2. Non-negotiable doctrines (from `AGENTS.md`)

1. **Multi-session git discipline:** Two concurrent agent sessions share this repo (scanner/infra/SEO/WS lane vs. single-leg paper-executor lane). **Never `git add -A` or `git add .`** — stage explicit paths only. Run `git status --short` before editing shared files (`PLAN.md`, `AGENTS.md`, `packages/domain/*`, `apps/executor/*`). Never commit `*.tsbuildinfo`, `.env`, `data/`, or `cdk.out`.
2. **Resolution audits verify primary sources, never prices** (v0.26 phantom-Fed-arb incident; artifacts preserved in `quarantine/`). Every pair requires a substantive verbatim `resolutionAudit` against both venues' official rules before activation.
3. **Receipts are append-only.** Never rewrite historical signal numbers; annotate recomputations additively.
4. **Execution scope:** Public scanner is **detection-only**. Operator single-leg live execution is **Kalshi-only** (demo-first, tuition-sized hard caps). Per explicit operator approval (2026-12-17, v0.74), **bounded Kalshi × Polymarket US micro-arb** is permitted under `docs/handoffs/2026-12-18-micro-arb-shadow-runner.md` (shadow/preview first, $10 default / $25 max per leg, $15 daily loss, ≤3 attempts, no live mode armed until shadow logs are reviewed). **Offshore Polymarket International execution is permanently out of bounds.**
5. **Build order:** root `package.json` builds in explicit dependency order: `domain → ws-codec → kalshi-client → polyclob-client → polymarket-us-client → storage → ingest → alerter → executor → infra`. Never use `--workspaces` for cold builds.
6. **Paper daemon:** launchd service `com.spreadradar.paper-executor` runs compiled `dist/runner.js`. After any domain/executor change: `npm run build && launchctl kickstart -k gui/$(id -u)/com.spreadradar.paper-executor`.
7. **AWS:** profile `personal` (acct `904653451835`), `us-east-1` only. Never use work profiles (`default`, `onspot`, `dana-staging`, `devops-production`). Budget-conscious: total AWS spend target ~$2.50/mo.

---

## 3. What SpreadRadar is today

- **Three-venue detection:** Kalshi (US), Polymarket International (CLOB + Gamma), and Polymarket US (`gateway.polymarket.us`, Ed25519 auth, `api_promo` fee profile disclosed per receipt).
- **Cloud pipeline (`SpreadRadar-dev` CDK stack):** EventBridge → `PollerFn` (60s K × PM-Intl) + `UsPollerFn` (60s, 10s live-game bursts on K × PM-US) → domain spread engine + audit gate → S3 versioned lake (`raw/`, `signals/`) + DynamoDB hot state → `AlerterFn` (Telegram instant/delayed + X poster + site publisher).
- **X anti-spam policy (v0.68):** X suppressed rapid-fire near-identical template alerts (1st alert 484 impressions, next 13 got 0). Alerter now posts **at most 1 first-edge tweet per game** (deduped across K×PM-Intl and K×PM-US legs via `gameKeyOf`) + **1 post-settlement recap** (`xRecapPostedAt`). Do not re-enable burst tweeting.
- **Sub-second research:** `pm-us-ws-recorder.ts` streams PM US WebSocket (and with `--kalshi-ws`, Kalshi WebSocket too) into `data/ws-ticks/*.jsonl`. Published study: `https://ailabs.it.com/notes/subsecond-arbitrage-nba-order-books.html` (71,483 ticks, Spurs–Cavs; 37 in-game episodes, median 4.1s).
- **Two-leg IOC paper simulator (v0.71):** `apps/executor/src/paper/two-leg.ts` + `two-leg-runner.ts` — simultaneous & sequential modes, 500ms confirmation latency, depth-walked sizing, leg-risk unwind, **1¢ limit-price protection** (clamped so worst-case double fill stays ≥ `minWorstCaseNetEdgePct`), `--bankroll` / `--cooldown-ms` / `--price-protection-cents`. Spurs–Cavs $100-clip replay: **+$162.64 net (81.4% capture)** at promo fees, **+$94.19** at post-promo standard fees.

---

## 4. Incident & fix (Dec 17 evening): WebSocket `ECONNRESET` killed local TNF recorders

- **What happened:** Both local TNF recorders (`--kalshi-ws` dual-WS started 10:07 AM PT, and the 1s REST backup started ~1:10 PM PT) stopped at **1:59 PM PT**, before the 5:15 PM PT kickoff. `logs/tnf-dual-ws.out` ended with an unhandled `Error: read ECONNRESET` on `TLSSocket`.
- **Root cause:** In `packages/kalshi-client/src/ws.ts` and `packages/polymarket-us-client/src/ws.ts`, the upgraded TCP socket had `data` and `close` listeners but **no `error` listener**. In Node, an `error` event on a stream with no listener throws uncaught and terminates the process.
- **Fix shipped (v0.72):** Added `socket.on('error', ...)` in both clients (reports via `onError`, then `socket.destroy()`, which fires `close` → existing exponential-backoff reconnect in `pm-us-ws-recorder.ts`), guarded `send`/`sendJson` with `socket.writable`, and added regression tests simulating `ECONNRESET` in `packages/kalshi-client/test/ws.test.ts` and `packages/polymarket-us-client/test/ws.test.ts`.
- **TNF data inventory (do not mix grids blindly):**
  - **In-game + pre-game 1s cloud capture (COMPLETE GAME COVERAGE):** `SpreadRadar-dev-ProbeFn` ran `2026-12-17T21:15Z → 2026-12-18T05:15Z` (1:15 PM → 9:15 PM PT), writing ~423+ JSONL objects (~8.4 MB) to `s3://spreadradar-dev-datalakee54831b2-qf4849txn9sr/probes/tnf-1s/ticks/date=2026-12-17/` and `date=2026-12-18/`. **This is the primary dataset for tonight's TNF replay.**
  - **Local dual-WS (PRE-GAME ONLY):** `data/ws-ticks/pm-us-ws-2026-12-17T18-07-34-898Z.jsonl` — 22,849 ticks, 10:07 AM → 1:59 PM PT. Useful for pre-game efficiency / 0ms `kalshiLagMs` validation, **not** in-game.
  - **Local 1s REST backup (PRE-GAME ONLY):** `data/ws-ticks/pm-us-ws-2026-12-17T21-10-07-526Z.jsonl` — 1:10 PM → 1:59 PM PT.
  - Never replay `data/ws-ticks/` wholesale (mixes Spurs–Cavs 500ms, TNF pre-game dual-WS, and 1s REST).

---

## 5. Post-TNF runbook — ✅ COMPLETED (see `docs/handoffs/2026-12-17-post-tnf-1s-replay.md`)

**Result summary:** 21,767 1s ticks (11,702 pre-game / 0 signals; 10,065 in-game / 2 episodes, max 5.58% net). Two-leg $100 replay: **+$5.50 net (1¢, 46.3% capture)** / **+$6.64 net (0¢, 54.9% capture)**, +$4.72 / +$5.85 at post-promo standard fees. Single-leg paper broker won its first trade (+$1.79 net on 10ct SF YES) and published `scorecard.json`. X alerter fired 1 first-edge tweet + 1 recap. Next: Sunday Dec 20 NFL slate curation + competitive-game pair weighting.

<details><summary>Original runbook (archived for reference)</summary>

One-shot cron fired at 9:45 PM PT:

1. **Confirm game final on Kalshi** (`KXNFLGAME-26DEC17SFLAC-SF`) and `ProbeFn` window ended (`05:15Z` / 9:15 PM PT).
2. **Sync cloud 1s ticks to an isolated dir:**
   ```bash
   mkdir -p data/tnf-1s/ticks
   aws s3 sync s3://spreadradar-dev-datalakee54831b2-qf4849txn9sr/probes/tnf-1s/ticks data/tnf-1s/ticks --profile personal --region us-east-1
   ```
3. **Replay TNF 1s ticks (both modes + fee sensitivity):**
   ```bash
   npx tsx apps/executor/src/two-leg-runner.ts --data data/tnf-1s/ticks --mode simultaneous --cooldown-ms 5000 --price-protection-cents 1
   npx tsx apps/executor/src/two-leg-runner.ts --data data/tnf-1s/ticks --mode simultaneous --cooldown-ms 5000 --price-protection-cents 0
   npx tsx apps/executor/src/two-leg-runner.ts --data data/tnf-1s/ticks --mode sequential   --cooldown-ms 5000 --price-protection-cents 1
   ```
   Report: tick count, episodes, median duration, capture % vs zero-latency, leg-risk unwind cost, promo vs standard-fee net, and comparison against the Spurs–Cavs dual-WS replay.
4. **Publish single-leg paper scorecard + TNF recap:** check `launchctl` daemon ledger, run `EXECUTOR_MODE=paper AWS_PROFILE=personal npm run scorecard:publish -w @spreadradar/executor` (verify `https://spreadradar.ailabs.it.com/scorecard.json` updated); verify the TNF post-settlement recap tweet fired once.
5. **Tear down temporary probe:** remove `ProbeFn` / `ProbeSchedule` from `infra/src/stack.ts`, delete `apps/ingest/src/tnf-probe-lambda.ts`, deploy `SpreadRadar-dev`, and optionally archive/delete the S3 `probes/tnf-1s/` prefix once replay outputs are recorded.
6. **Retire finished pairs (`active: false` + RETIRED note):** in `CURATED_US_PAIRS`: `NFL-SF-LAC-2026-12-17-K-US`, `NHL-LA-PIT-2026-12-17-K-US`, `NHL-DAL-EDM-2026-12-17-K-US`, plus expired Wednesday NBA pairs (`NYK-NOP`, `MIL-HOU`, `LAL-MIN`); in `CURATED_PAIRS`: `NFL-SF-LAC-2026-12-17`, `NFL-LA-PIT-2026-12-17`, `NHL-DAL-EDM-2026-12-17` (check exact keys with `grep`), and Wednesday's 3 NBA pairs (currently spamming PM-Intl 404s in the daemon). Rebuild + `launchctl kickstart -k gui/$(id -u)/com.spreadradar.paper-executor`.
7. **Verify + ship:** `npm run build && npm run typecheck && npm test` + offline `cdk synth`; explicit-path `git add` + commit as Calder + push.

</details>

---

## 6. Scheduled jobs (crons)

- ~~`01MA3NRYVPDAR8C068CASA54HW`~~ — **spent** (post-TNF workflow completed Dec 17, 9:45 PM PT).
- `01M9V6PY8B21S4XB97JS1HK2HN` — **Wednesdays 8:47 AM PT (recurring):** weekly NFL/NBA slate refresh (pair discovery + verbatim audits).
- `01M9F5G54VCCVZX6A0T7E1NVAV` — **Wednesdays 9:23 AM PT (recurring):** Polymarket-NHL watch. Both recurring crons are session-bound and auto-expire after 7 days — recreate in a new session if still wanted.

---

## 7. Prioritized backlog

1. ~~**Post-TNF analysis & cleanup:**~~ ✅ **Done** (`docs/handoffs/2026-12-17-post-tnf-1s-replay.md`). Next pair ops: flip `NHL-NYI-COL-2026-12-16-K-US` and `NHL-SJ-VGK-2026-12-16-K-US` to `active: false` (already aged out of polling) and curate the Sunday Dec 20 NFL slate with verbatim audits, weighting competitive games (TNF blowout produced only 2 episodes vs 37 in Spurs–Cavs).
2. **Pair expansion into untapped PM US leagues (Lever #5):** `gateway.polymarket.us/v2/sports` shows `cfb` bowls (8,680 mkts — started Dec 18), `cbb` (2,220 mkts / 457 events), `ufc` (160 / 31), `boxing` (161 / 24). Add league mappings + verbatim rule audits (note soccer 3-way draw markets need mutually-exclusive/complete-set handling, not binary YES+NO).
3. **Maker-first entry model in two-leg simulator (Lever #3):** PM US maker = **0 fees** (promo taker Θ=0.02085; standard taker Θ=0.0695 after **Dec 31 promo cliff**); Kalshi maker = 0.0175 vs 0.07 taker. Model resting PM US limit + Kalshi IOC hedge; post-promo replay on Spurs–Cavs showed 52 episodes ≥1.5% net (PM-maker/K-taker) and 82 (both-maker) vs 24 both-taker.
4. **Calder GitHub account & open-source reputation (agreed with operator Dec 17):**
   - Operator is creating a separate GitHub login `calderbuilds` under `calder@ailabs.it.com` in a dedicated browser profile (noted: GitHub ToS allows 1 free personal account per person; upgrading either account to Pro ~$4/mo avoids duplicate-free-account risk).
   - Invite `calderbuilds` to `ai-studio-labs` as **Member** (not Owner) with **Write** on `spreadradar`.
   - Wire a dedicated SSH key + `~/.ssh/config` host alias on this machine so pushes authenticate as `calderbuilds` without touching personal/work git credentials.
   - **OSS strategy:** give before asking — small, tested bug fixes / docs / type improvements in `Polymarket/clob-client`, `Polymarket/py-clob-client`, Kalshi community SDKs, `manifoldmarkets/manifold`, and awesome-lists (2 PRs already open: `aarora4/Awesome-Prediction-Market-Tools#359`, `aland4747/awesome-prediction-markets#18`). Never pitch SpreadRadar in unrelated issues/PRs; promote only in Show & Tell / launch threads.
5. **First live $10 micro-arb trade (operator goal, v0.74 shadow runner ready):** PM US `placeOrder`/`cancelAllOrders`/`getBalances` + pure `planMicroArb` + dual-WS shadow CLI (`apps/executor/src/micro-arb/runner.ts`) shipped in v0.74. Next: (a) operator funds $50–$100 on Kalshi + $50–$100 on PM US; (b) run shadow `--preview` during a competitive NBA/CBB game (`npx tsx apps/executor/src/micro-arb/runner.ts --event <KEY> --duration 3600 --clip 10 --preview`); (c) review `apps/executor/logs/micro-arb-shadow-*.jsonl` with operator; (d) only then arm live IOC + auto-unwind behind `--live` + `ARB_LIVE_ENABLED=true` + typed confirmation. Offshore PM Intl stays permanently banned.
6. **Promotion / SEO:** submit IndieHackers draft (awaiting operator paste); continue 1–2 high-signal X replies/day (no links in fresh threads); keep `/notes/` research cadence (linkable original data > generic posts); optional Google/Bing sitemap monitoring (both verified).

---

## 8. Copy-paste prompt to start a fresh session

```text
Work in /Users/dana/DANASZOVA/REPOSITORIES/CRYPTO/spreadradar (GitHub: ai-studio-labs/spreadradar).
First read AGENTS.md and docs/handoffs/2026-12-17-session-handoff.md in full, then check `git status --short` and `git log --oneline -5` so you don't overwrite the other concurrent session's work. Never run `git add -A` or `git add .`; stage explicit paths only. Public identity is Calder (calder@ailabs.it.com); never include personal/employer identifiers. Public scanner is detection-only; operator single-leg execution is Kalshi-only, and bounded Kalshi × Polymarket US micro-arb follows docs/handoffs/2026-12-18-micro-arb-shadow-runner.md (shadow-first; live not yet armed; offshore PM Intl permanently banned).
Then tell me: (1) the latest committed state, and (2) what the highest-leverage next task is toward our first live $10 micro-arb trade.
```
