# Cloud trader stack — TraderStack (2026-12-21, night)

**Why:** the laptop is unreliable infrastructure (lid/sleep kills sessions) and every live window costs the operator a Kimi session + cron + token burn. The cloud trader runs the identical daily BTC 5pm-ET window on Fargate — no laptop, no session, receipts in S3.

**Status:** built, tested (294 green), container smoke-tested end-to-end locally, deployed, **cloud-live ENABLED on the operator's 2026-12-21 "we better put it on the cloud"** — the Dec 22 window is the cloud schedule's first live session. The local laptop launcher was stood down the same night.

## What exists now

- `infra/src/trader-stack.ts` (+ registered in `app.ts`): public-only 2-AZ VPC (no NAT — free), ECS cluster `spreadradar-trader`, ECR `spreadradar-trader`, ARM64 Fargate task (0.5 vCPU/1 GB), versioned RETAIN bucket for receipts, CloudWatch `/spreadradar/trader` (1-week), EventBridge Scheduler schedule `spreadradar-trader-daily-btc-window` = `cron(44 12 * * ? *)` **America/Los_Angeles** (DST-safe) → `EcsRunFargateTask` (public IP, outbound-only SG).
- `apps/executor/src/micro-arb/cloud-entry.ts`: today's ladder (container TZ=PT) → tripwire (`selectSessionPairs` live rules + ≥25-strike floor; a missing day-ahead ladder retires the run) → spawn runner (live sets `ARB_CLOUD_SCHEDULED=true` + `ARB_LIVE_ENABLED=true`) → SIGTERM forwarding → on exit mirror ledger + session jsonl to `s3://<TraderRunsBucket>/runs/<date>/<epoch>/` (mode-filtered; upload failures never mask the exit code).
- Runner third arming form (decision #4): `ARB_CLOUD_SCHEDULED=true` → `armedHow: 'cloud-scheduled'`, logs the day's phrase of record (`handsOffLivePhrase(clip)`). All other locks unchanged (non-sports, $5 clip, ≤3 attempts, $15 loss breaker, preflight, auto-unwind).
- `Dockerfile` (root) + `.dockerignore` (excludes all `.env*`, node_modules, logs): node:22-alpine + tzdata; workspace manifests before `npm ci`; in-image `npm run build` of runtime workspaces only (packages resolve to dist/); infra excluded.
- Scripts (all `--profile personal`, account 904653451835, never work profiles):
  - `scripts/push-trader-secrets.sh` — .env → Secrets Manager `spreadradar/trader-kalshi-api` {keyId, privateKeyPem} + `spreadradar/trader-pm-us-api` {keyId, secretKey}; values never printed. **Trader-dedicated — rotating never touches the scanner poller's key.**
  - `scripts/deploy-trader.sh` — buildx linux/arm64 → ECR `:<sha>` + `:latest` → `cdk deploy TraderStack` (pass `-c traderScheduleEnabled=1` through to enable at deploy time).
  - `scripts/trader-shadow-run.sh` — one manual SHADOW RunTask (no orders) + log tail. Validation path.
  - `scripts/trader-kill.sh` — stop all running trader tasks (the cloud kill switch; Fargate stop → SIGTERM → graceful runner exit).
  - `scripts/trader-cloud-pause.sh enable|disable|status` — toggle the schedule without redeploy. **A plain `cdk deploy TraderStack` resets it to DISABLED** (CDK context is the source of truth).

## Validation already done

- 294 tests green (9 new cloud-entry tests: argv shape, tripwire pass/refuse/retired, upload planning incl. mode filter). Offline synth clean (own VPC — no lookups).
- Local container smoke (shadow, TZ=Auckland to reach the Dec 22 ladder): tripwire 39 strikes → both feeds connected → 8,818 dual-WS updates in 75 s → exit 0 → correct upload skip. Also verified the tripwire REFUSES correctly on a retired day ("No active BTC ladder pairs settle on 2026-12-21").
- Runner PEM handling hardened: tolerates dotenv-style quoted values (docker `--env-file` passes quotes literally; Node `loadEnvFile` strips them).
- Template verified: `State: DISABLED`, ARM64, LA timezone, both trader secrets referenced by the execution role.

## Cutover — DONE 2026-12-21 night (operator: "we better put it on the cloud")

1. Cloud shadow validation on real Fargate: **PASS** (task exit 0, 10,674 dual-WS updates, receipt at `s3://traderstack-traderruns7ed4cac6-umgzrqmizxme/runs/2026-12-22/…/micro-arb-shadow-….jsonl`) — secrets injection, feeds, tripwire, and the S3 receipt path all proven on AWS.
2. `scripts/trader-cloud-pause.sh enable` → schedule ENABLED (verified: `cron(44 12 * * ? *)`, America/Los_Angeles).
3. Local launcher stood down (background task killed; `logs/live/2026-12-22/launch.sh` inert). Checkpoint cron recreated for 12:49 PM PT Dec 22 against the cloud task.
4. First live cloud session: **Dec 22, 12:44 PM PT** — verify arming in CloudWatch, reconcile ~2:06 PM PT.
5. Standing rules from here: the daily ladder ritual implicitly arms the cloud window; **before any manual local live session run `scripts/trader-cloud-pause.sh disable`**; any future `cdk deploy TraderStack` must pass `-c traderScheduleEnabled=1` or the schedule resets to DISABLED.

## Cost / expectations

- Fargate ~1.5 h/day × 0.5 vCPU/1 GB ≈ **$1.30/mo** + logs/ECR pennies; total stack impact ≈ $1.50–2/mo on top of the existing ~$1.50.
- No-trade windows remain the normal outcome (tradable gaps ≤0.13 s, worth $0.04–$0.20 at $5 clip) — the cloud trader is the same disciplined runner, just awake.

## Known gaps (next stages)

- **Telegram notification on cloud attempts is not built** (same gap as local; the S3 ledger + CloudWatch are the record). A tiny post-run notifier Lambda is the natural follow-up — the runs-bucket PUT could trigger it.
- The executor lane's queued **ledger→S3 durability mirror** overlaps with cloud-entry's upload; when that lands, keep one path (likely the executor's own, written per-event rather than at exit).
- No auto-retry if the scheduled task fails to start (Scheduler invokes RunTask once). Missed day = re-run manually or wait for tomorrow; losses are bounded by design regardless.
