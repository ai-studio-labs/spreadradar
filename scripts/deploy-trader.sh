#!/usr/bin/env bash
# Build the cloud trader image (linux/arm64 — Fargate Graviton) and deploy TraderStack.
# The daily schedule deploys DISABLED; enable it with scripts/trader-cloud-pause.sh enable
# (or pass -c traderScheduleEnabled=1 through to this script) once the operator cuts
# cloud live over. Profile: personal only.
set -euo pipefail
cd "$(dirname "$0")/.."

ACCOUNT=904653451835
REGION=us-east-1
REPO=$ACCOUNT.dkr.ecr.$REGION.amazonaws.com/spreadradar-trader
SHA=$(git rev-parse --short HEAD)

echo "== building $REPO:$SHA (linux/arm64) =="
docker buildx build --platform linux/arm64 -t "$REPO:$SHA" -t "$REPO:latest" --load .

echo "== ensuring the stack (and ECR repo) exists — schedule stays as CDK context decides; default DISABLED =="
(cd infra && CDK_DEFAULT_ACCOUNT=$ACCOUNT CDK_DEFAULT_REGION=$REGION npx cdk deploy TraderStack --profile personal --require-approval never "$@")

echo "== pushing =="
aws ecr get-login-password --profile personal --region "$REGION" | docker login --username AWS --password-stdin "$ACCOUNT.dkr.ecr.$REGION.amazonaws.com" >/dev/null
docker push "$REPO:$SHA" >/dev/null
docker push "$REPO:latest" >/dev/null

echo "== done =="
echo "image: $REPO:$SHA (and :latest) — the task definition pins :latest, so no second deploy is needed"
echo "next: scripts/trader-shadow-run.sh  (validate), then scripts/trader-cloud-pause.sh enable  (operator go)"
