# SpreadRadar — Agent Guide & Coordination

## Active handoffs (read first)

- **Executor / paper-broker session:** single-leg paper mode WIRED (committed `f8fa24c`); Sunday slate pairs committed (`1875742`); PLAN.md caught up through v0.60 (committed). **Next: restart the stale Dec-4 executor daemon in paper mode (pending dana go-ahead) — TNF Dec 17 is the next live window.** Two-leg simulator is Calder's lane (`b9db5f7`); scorecard site integration still open.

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
