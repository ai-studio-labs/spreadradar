#!/usr/bin/env bash
# The cloud kill switch: stop every running cloud trader task immediately.
# (Fargate sends SIGTERM; cloud-entry forwards it and the runner stops gracefully.)
set -euo pipefail
PROFILE=personal
REGION=us-east-1
CLUSTER=$(aws cloudformation describe-stacks --profile "$PROFILE" --region "$REGION" --stack-name TraderStack \
  --query "Stacks[0].Outputs[?OutputKey=='TraderCluster'].OutputValue" --output text)

TASKS=$(aws ecs list-tasks --profile "$PROFILE" --region "$REGION" --cluster "$CLUSTER" --desired-status RUNNING --query 'taskArns' --output text)
if [ -z "$TASKS" ]; then
  echo "no running trader tasks — nothing to stop."
  exit 0
fi
for t in $TASKS; do
  echo "stopping $t"
  aws ecs stop-task --profile "$PROFILE" --region "$REGION" --cluster "$CLUSTER" --task "$t" --reason "operator kill switch" >/dev/null
done
echo "stopped."
