#!/usr/bin/env bash
# Enable / disable / inspect the cloud trader's daily schedule without a redeploy.
#   scripts/trader-cloud-pause.sh status
#   scripts/trader-cloud-pause.sh disable   (before any manual local live session!)
#   scripts/trader-cloud-pause.sh enable    (after the operator's go for cloud live)
# NOTE: a later `cdk deploy TraderStack` without -c traderScheduleEnabled=1 resets the
# schedule to DISABLED (CDK remains the source of truth).
set -euo pipefail
PROFILE=personal
REGION=us-east-1
NAME=spreadradar-trader-daily-btc-window
GROUP=default
MODE=${1:-status}

if [ "$MODE" = "status" ]; then
  aws scheduler get-schedule --profile "$PROFILE" --region "$REGION" --name "$NAME" --group-name "$GROUP" \
    --query '{state:State, expression:ScheduleExpression, timezone:ScheduleExpressionTimezone}' --output json
  exit 0
fi
[ "$MODE" = "enable" ] || [ "$MODE" = "disable" ] || { echo "usage: $0 [enable|disable|status]"; exit 2; }

aws scheduler get-schedule --profile "$PROFILE" --region "$REGION" --name "$NAME" --group-name "$GROUP" > /tmp/sr-sched.json
trap 'rm -f /tmp/sr-sched.json /tmp/sr-sched-update.json' EXIT
node -e '
  const fs = require("fs")
  const s = JSON.parse(fs.readFileSync("/tmp/sr-sched.json", "utf8"))
  const payload = {
    Name: s.Name,
    GroupName: s.GroupName ?? "default",
    ScheduleExpression: s.ScheduleExpression,
    FlexibleTimeWindow: s.FlexibleTimeWindow,
    State: process.argv[1] === "enable" ? "ENABLED" : "DISABLED",
    Target: s.Target,
  }
  if (s.ScheduleExpressionTimezone) payload.ScheduleExpressionTimezone = s.ScheduleExpressionTimezone
  if (s.Description) payload.Description = s.Description
  fs.writeFileSync("/tmp/sr-sched-update.json", JSON.stringify(payload))
' "$MODE"
aws scheduler update-schedule --profile "$PROFILE" --region "$REGION" --cli-input-json file:///tmp/sr-sched-update.json >/dev/null
echo "schedule $NAME is now $MODE"
