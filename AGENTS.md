# SpreadRadar — Agent Guide & Coordination

## Active handoffs (read first)

- **Master session handoff (START HERE in a new session):** `docs/handoffs/2026-12-17-session-handoff.md` — full identity/privacy rules, architecture, TNF `ECONNRESET` fix + dataset inventory, tonight's 9:45 PM PT runbook, crons, prioritized backlog (incl. Calder GitHub + OSS plan), and a copy-paste bootstrap prompt.
- **Dual-WS recorder + 1¢ price protection (v0.71):** `docs/handoffs/2026-12-17-dual-ws-and-price-protection.md` — `pm-us-ws-recorder.ts --kalshi-ws` streams Kalshi + PM US WebSockets simultaneously (0ms median Kalshi age vs 520ms REST); `two-leg.ts` defaults to `priceProtectionCents: 1` (Spurs–Cavs $100 replay +$15.34 → +$162.64, 81.4% capture). Includes tonight's TNF dual-WS capture command + 9:45 PM cron steps.
- **Executor / paper-broker session:** paper daemon is **launchd-managed** (`com.spreadradar.paper-executor`; source `scripts/launchd/com.spreadradar.paper-executor.plist`) — runs compiled `dist/runner.js`, survives sessions. Restart after any domain/executor change: `npm run build && launchctl kickstart -k gui/$(id -u)/com.spreadradar.paper-executor`. Post-TNF state (v0.73): polling **5 pairs** (SEA-PHI Sat + 4×Jan FOMC) after 10 retirements; **first paper trade settled +$1.79** — public scorecard at `spreadradar.ailabs.it.com/scorecard.json` shows equity $1,001.79, 1/1 winners, 2.42¢ avg captured edge. TNF 1s capture replayed: 2 windows/game, +$5.50 net (46% capture) — NFL edge density far below NBA. Weekend slate curation next. Retirement convention: manual `active: false` + rebuild + kickstart.
- **Micro-arb pilot (operator-authorized 2026-12-17, Calder's lane):** shadow/preview + live executor built (`apps/executor/src/micro-arb/`, handoffs `docs/handoffs/2026-12-18-micro-arb-shadow-runner.md` and `docs/handoffs/2026-12-19-live-micro-arb-executor.md`); **`--live` triple-locked** (`ARB_LIVE_ENABLED=true` + interactive TTY typed `LIVE $<clip>` + balance/cap checks; default max 1 attempt, hard max 3, $10/$25 per leg, $15 daily loss, IOC-only, auto single-leg unwind, kill switch). Zero live orders placed so far — operator funding $10–$20 PM US (Kalshi has $10.47) + shadow review before go-live; PM-Intl execution permanently out of bounds. Audited Sat Dec 19 pairs: `NBA-ORL-ATL-2026-12-19-K-US` (4pm PT), `NFL-CHI-BUF-2026-12-19-K-US` (5:20pm PT), `NBA-LAL-DEN-2026-12-19-K-US` (6pm PT).

- **Non-sports macro lane + PM US watcher (v0.76):** `docs/handoffs/2026-12-19-nonsports-macro-lane.md` — PM US lists non-sports (`macro`/`politics`/`finance`/`crypto`, 3,779 open events; `/v1/events` is oldest-first so use `/v1/search` + `getEventBySlug`). Hourly watcher in `UsPollerFn` writes `nonsports/pm-us-latest.json`. Three audited Jan 2027 FOMC K×PM-US pairs (`FED-JAN-2027-{HIKE25,NOCHANGE,HIKE50}-K-US`) + 9 audited daily BTC 5pm ET ladder pairs via `buildBtcDailyUsPairs` (`CRYPTO-BTC-{ABOVE,RANGE}-*-12-19-K-US`; identical CF Benchmarks BRTI 60s simple average before 5pm ET; Kalshi `T{X-0.01}` = PM US `>=X`). Isolated macro paper daemon `com.spreadradar.macro-paper-executor` (`EXECUTOR_UNIVERSE=macro`, `apps/executor/data-macro/`, publishes `macro-scorecard.json`). Operator personal trading is **non-sports only** (CA resident); sports micro-arb is shakedown/promo only.

## Multi-agent git discipline

Two Kimi Code sessions work in this repo concurrently (scanner/infra/SEO and executor).
- **Never `git add -A` or `git add .`** — stage explicit file paths only so you never commit another session's half-finished work.
- Before editing a shared file (`PLAN.md`, `packages/domain/*`, `apps/executor/*`), check `git status --short` for uncommitted changes from the other session.
- Leave session handoff notes in `docs/handoffs/YYYY-MM-DD-<topic>.md` and link active ones above.

## Build, test, deploy

- **Cold build / typecheck:** `npm run build && npm run typecheck` (root scripts build workspaces in explicit dependency order: domain → clients/storage → ingest → alerter/executor → infra; never reorder to `--workspaces`, and never commit `*.tsbuildinfo`).
- **Tests:** `npm test` at root runs Vitest across all workspaces that define tests.
- **CDK synth check:** `cd infra && CDK_DEFAULT_ACCOUNT=123456789012 CDK_DEFAULT_REGION=us-east-1 npx cdk synth --quiet` (offline-safe).
- **Deploy:** `cd infra && npx cdk deploy <StackName> --profile personal --require-approval never` — **personal AWS profile `904653451835` only**; never use work profiles (`default`, `onspot`, `dana-staging`, `devops-production`).
- **CI:** `.github/workflows/ci.yml` must stay green on `main`.

## Non-negotiable doctrines

- **Resolution audits verify primary sources, never prices** (v0.26 phantom-arb incident; see `quarantine/`). Every `CURATED_PAIRS` entry requires a substantive completed `resolutionAudit`.
- **Receipts are append-only.** Never rewrite historical signal numbers; annotate recomputations additively (e.g. `takerNetEdgePct`).
- **Execution scope:** The public scanner stays **detection-only**. For the operator's own accounts: (a) single-leg execution is **Kalshi-only** (demo-first, hard risk limits); (b) per explicit operator authorization (2026-12-17), **bounded two-legged micro-arb on Kalshi × Polymarket US only** (both CFTC-regulated US venues) is permitted under `docs/handoffs/2026-12-18-micro-arb-shadow-runner.md`: shadow/preview mode first, hard caps ($10 default / $25 max per leg, $15 daily loss, ≤3 attempts/session), IOC limits clamped so worst-case double fill stays net-positive at actual clip count, idempotency keys on every write, no blind retries on order writes, and explicit operator go-live after reviewing shadow logs. **Offshore/crypto Polymarket International execution by the operator remains permanently out of bounds.**
- Update `PLAN.md` revision history on every meaningful change.
