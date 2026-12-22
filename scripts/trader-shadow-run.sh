#!/usr/bin/env bash
# Start ONE cloud trader task right now in SHADOW mode (no live switches, no orders).
# Validates the whole path — secrets injection, feeds, tripwire, receipt upload — without
# risking a cent. Watches the CloudWatch log stream until it exits.
set -euo pipefail
cd "$(dirname "$0")/.."

PROFILE=personal
REGION=us-east-1
STACK=TraderStack

out() {
  aws cloudformation describe-stacks --profile "$PROFILE" --region "$REGION" --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

CLUSTER=$(out TraderCluster)
SUBNETS=$(out TraderPublicSubnets)
SG=$(out TraderSecurityGroup)
# 2026-12-22: ECS ListTaskDefinitions' familyPrefix filter silently stopped matching
# (AWS-side behavior change — reproduced with --cli-input-json; unfiltered list is fine).
# The newest registered definition is the right one anyway, so select it directly.
TASKDEF=$(aws ecs list-task-definitions --profile "$PROFILE" --region "$REGION" \
  --sort DESC --max-results 1 \
  --query 'taskDefinitionArns[0]' --output text)
[ "$TASKDEF" != "None" ] && [ -n "$TASKDEF" ] || { echo "no task definition found — deploy TraderStack first"; exit 1; }

echo "cluster=$CLUSTER"
echo "taskdef=$TASKDEF"
TASK_ARN=$(aws ecs run-task --profile "$PROFILE" --region "$REGION" \
  --cluster "$CLUSTER" --task-definition "$TASKDEF" --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[${SUBNETS}],securityGroups=[${SG}],assignPublicIp=ENABLED}" \
  --overrides '{"containerOverrides":[{"name":"trader","command":["npx","tsx","apps/executor/src/micro-arb/cloud-entry.ts","--shadow"]}]}' \
  --query 'tasks[0].taskArn' --output text)
echo "started shadow task: $TASK_ARN"

TASK_ID=${TASK_ARN##*/}
echo "== logs (Ctrl-C stops following; the task keeps running) =="
# Fargate only creates the log stream once the container emits (~30-90s of pull/boot);
# tailing a not-yet-existing stream exits immediately (hit 2026-12-22), so wait for it.
STREAM="daily/trader/$TASK_ID"
for _ in $(seq 1 24); do
  if aws logs describe-log-streams --profile "$PROFILE" --region "$REGION" \
      --log-group-name "/spreadradar/trader" --log-stream-names "$STREAM" \
      --query 'logStreams[0].logStreamName' --output text 2>/dev/null | grep -qF "$STREAM"; then
    break
  fi
  sleep 10
done
exec aws logs tail "/spreadradar/trader" --profile "$PROFILE" --region "$REGION" \
  --log-stream-names "$STREAM" --since 5m --follow --format short
