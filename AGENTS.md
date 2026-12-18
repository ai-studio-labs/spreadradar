# SpreadRadar — Agent Guide & Coordination

## Active handoffs (read first)

- **Master session handoff (START HERE in a new session):** `docs/handoffs/2026-12-17-session-handoff.md` — full identity/privacy rules, architecture, TNF `ECONNRESET` fix + dataset inventory, tonight's 9:45 PM PT runbook, crons, prioritized backlog (incl. Calder GitHub + OSS plan), and a copy-paste bootstrap prompt.
- **Dual-WS recorder + 1¢ price protection (v0.71):** `docs/handoffs/2026-12-17-dual-ws-and-price-protection.md` — `pm-us-ws-recorder.ts --kalshi-ws` streams Kalshi + PM US WebSockets simultaneously (0ms median Kalshi age vs 520ms REST); `two-leg.ts` defaults to `priceProtectionCents: 1` (Spurs–Cavs $100 replay +$15.34 → +$162.64, 81.4% capture). Includes tonight's TNF dual-WS capture command + 9:45 PM cron steps.
- **Executor / paper-broker session:** paper daemon is **launchd-managed** (`com.spreadradar.paper-executor`; source `scripts/launchd/com.spreadradar.paper-executor.plist`) — runs compiled `dist/runner.js`, survives sessions. Restart after any domain/executor change: `npm run build && launchctl kickstart -k gui/$(id -u)/com.spreadradar.paper-executor`. Currently polling 9 pairs (incl. Calder's 3 Wednesday-NBA entries whose games are final — retirement pending, spamming PM-Intl 404s meanwhile). Scorecard is **public** at `spreadradar.ailabs.it.com/scorecard.json` (`docs/handoffs/2026-12-15-scorecard-site-publish.md`). Retirement convention: manual `active: false` + rebuild + kickstart — no auto-retire. Sub-second capture verdict published: `ailabs.it.com/notes/subsecond-arbitrage-nba-order-books.html` (37 in-game windows, median 4.1s; +$15–26 net per $100 clips at 500ms; Kalshi-only live guardrail stands).
- **TNF 1s capture (Calder's action, due Thu Dec 17):** `docs/handoffs/2026-12-16-tnf-1s-capture.md` — cloud probe at 1s on `NFL-SF-LAC-2026-12-17-K-US` + local ws-recorder backup; post-game re-run two-leg sim on 1s ticks for the capture-rate verdict. Gate: Kalshi-only live guardrail stands regardless.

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
- **Execution scope:** Kalshi-only for the operator's own account (demo-first, hard risk limits). Polymarket execution / two-legged live arb by the operator is permanently out of bounds; the public scanner stays detection-only.
- Update `PLAN.md` revision history on every meaningful change.
