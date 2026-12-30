# v1.00 — Size-to-Depth (2026-12-30)

**Author:** Executor session · **Operator go:** "yes" (2026-12-30 ~9:20 AM PT, after the overnight
anatomy briefing)
**Status:** SHIPPED `33c0976`, deployed with the flag OFF (`TRADER_SIZE_TO_DEPTH` unset in the
stack — live behavior identical to v0.99b). Shadow validation task running 10:07 AM–12:07 PM PT
with the flag on; operator go for arming live awaits its receipts.

## Why (the receipts that motivated it)

Overnight 2026-12-29→30 full-record anatomy (after 10 PM PT): **808 `pm_depth_reject` + 335
`maker_depth_reject`** vs only 6 ticketed plans (1 fill, +$0.3843). Velocity (23) and expiry
(136, throttled) were NOT the constraint. Detection finds the edges; a fixed $10 clip with a 1.5×
depth requirement is bigger than the quoted book during thin tapes. The v0.89-era gates reject
the whole plan rather than trade smaller — walking away from ~95% of detected edges.

## What changed

`apps/executor/src/micro-arb/session.ts`:

- The plan build became a `buildWithClip(clipUsd)` closure (same quotes/capacity), so a gate can
  rebuild the plan at a smaller size. `plan` is now `let`.
- New `resizeToDepth(gate, factor, displayedDepth, current)`: candidate size =
  `max(1, floor(displayedDepth / factor))` contracts; rejects with a receipt when it isn't a
  shrink, when the spend (`contracts × both limit prices`) is under the dust floor
  (`minTicketNotionalUsd`, default $2), or when the rebuild doesn't reproduce the target size.
  On success: rebuild via `planMicroArb` (edge percentages are size-invariant — margins
  unchanged), receipt `{kind: *_sized_down, outcome: 'resized', requestedContracts, contracts,
  sizedNotional, displayedDepth, factor, detectionNetEdgePct}`, counters
  `pmDepthSizedDown`/`makerDepthSizedDown` (session + per-pair + stats print).
- Both gates (PM depth, v0.93C maker depth) try the resize FIRST when armed; on failure they fall
  through to the exact pre-v1.00 reject path. Flag off = byte-identical v0.99b behavior.
- Runner env: `TRADER_SIZE_TO_DEPTH=1` arms, `TRADER_MIN_TICKET_NOTIONAL_USD` floors (default 2).

## Verification

- 4 new tests (resize success, flag-off unchanged, below-floor reject receipt, maker-side
  resize). Full suite **418/418** green. Build + typecheck clean.
- Deployed `33c0976`; both schedules ENABLED; flag verified ABSENT from the stack task def.
- Shadow validation: one-off Fargate task (`--shadow`, flag on, 2h cap) launched 10:07 AM PT —
  receipts reviewed ~11:07 AM; resize hit rate and sized contract distribution decide the live
  arming go.

## Safety notes

- The 1.5× mirage protection is preserved — it's 1.5× of the SMALLER size, and the smaller
  ticket still flows through every downstream gate (velocity, expiry, tilt, PM short capacity,
  cooldowns, attempt budgets) unchanged.
- Dust floor keeps out tickets whose gross profit would be noise (< ~$0.10); edge-percentage
  checks still apply, so a resized ticket must clear the same margin thresholds as any other.
- Rollout: shadow receipts → operator go → add `TRADER_SIZE_TO_DEPTH=1` (+ floor) to the stack
  env with the next deploy. Do NOT arm live before the receipts land.

## Overnight shadow (the validation that matters — daytime tapes produce zero candidates)

The 10:07 AM PT shadow (2h cap) logged a healthy `start` + throttled `expiry_reject`s and NOTHING
else — the live hourly tasks showed the same all morning. Daytime books produce no plan
candidates (consistent with every fill in project history landing 12 AM–7 AM PT), so depth-gate
traffic — and therefore the resize path — only exists on the overnight tape. Validation moved
there:

- **Launch 11:27 PM PT 2026-12-30** (cron `01MB45YD78DAQJG21C3XZDKJZS` in the executor session —
  crons die with a session; the command below is the durable record). One-off Fargate task, SHADOW
  (no orders), 8h cap covering 12 AM–7 AM PT:
  ```bash
  cd /Users/dana/DANASZOVA/REPOSITORIES/CRYPTO/spreadradar
  CLUSTER=$(AWS_PROFILE=personal aws cloudformation describe-stacks --stack-name TraderStack \
    --query "Stacks[0].Outputs[?OutputKey=='TraderCluster'].OutputValue" --output text)
  SUBNETS=$(AWS_PROFILE=personal aws cloudformation describe-stacks --stack-name TraderStack \
    --query "Stacks[0].Outputs[?OutputKey=='TraderPublicSubnets'].OutputValue" --output text)
  SG=$(AWS_PROFILE=personal aws cloudformation describe-stacks --stack-name TraderStack \
    --query "Stacks[0].Outputs[?OutputKey=='TraderSecurityGroup'].OutputValue" --output text)
  TASKDEF=$(AWS_PROFILE=personal aws ecs list-task-definitions --sort DESC --max-results 1 \
    --query 'taskDefinitionArns[0]' --output text)
  AWS_PROFILE=personal aws ecs run-task --cluster "$CLUSTER" --task-definition "$TASKDEF" \
    --launch-type FARGATE \
    --network-configuration "awsvpcConfiguration={subnets=[${SUBNETS}],securityGroups=[${SG}],assignPublicIp=ENABLED}" \
    --overrides '{"containerOverrides":[{"name":"trader","command":["npx","tsx","apps/executor/src/micro-arb/cloud-entry.ts","--shadow"],"environment":[{"name":"TRADER_SIZE_TO_DEPTH","value":"1"},{"name":"TRADER_MIN_TICKET_NOTIONAL_USD","value":"2"},{"name":"TRADER_DURATION_SEC","value":"28800"}]}]}' \
    --query 'tasks[0].taskArn' --output text
  ```
- **Tally 7:13 AM PT 2026-12-31** (cron `01MB45YF860ED01P8KCNV37PHE`): the run folder with a
  `micro-arb-shadow-*.jsonl` under `runs/2026-12-30/` (newest startedMs after the launch) or
  `runs/2026-12-31/`. Count `pm_depth_sized_down`/`maker_depth_sized_down` (resized vs
  reject+reason), resized-vs-requested contract distribution, sized-down `shadow_ticket`s, and
  compare to plain `pm_depth_reject`/`maker_depth_reject` counts.
- **Then:** operator report with a live-arming recommendation. Arming live = add
  `TRADER_SIZE_TO_DEPTH=1` (+ floor) to the TraderStack env at the next deploy — explicit
  operator go required; the receipts decide.
