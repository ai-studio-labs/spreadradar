# SpreadRadar — Agent Guide & Coordination

## Active handoffs (read first)

- **Executor / paper-broker session:** paper daemon live in paper mode, polling **6 pairs** (PIT-JAC retired post-settlement 2026-12-15; `b62d021` prod-settlement fix, `f2143db`/`93dfecf` TNF pair) — first live test is TNF Dec 17. Single-leg broker + scorecard committed (`f8fa24c`); two-leg simulator is Calder's lane. Scorecard is **public** at `spreadradar.ailabs.it.com/scorecard.json` (`docs/handoffs/2026-12-15-scorecard-site-publish.md` — executor-side publisher done; optional site panel + convention check are Calder's). Retirement is manual `active: false` + rebuild + restart — no auto-retire exists.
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
