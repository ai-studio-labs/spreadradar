#!/usr/bin/env bash
# Upsert the Secrets Manager values TraderStack's task definition references, from
# apps/executor/.env on this machine. Values are piped through temp files and are
# NEVER printed. The PM US secret is trader-dedicated: rotating it never touches the
# scanner poller's key. Profile: personal (904653451835) only — never work profiles.
set -euo pipefail
cd "$(dirname "$0")/.."

PROFILE=personal
REGION=us-east-1
ENV_FILE=apps/executor/.env

node -e '
  const fs = require("fs")
  const env = {}
  for (const line of fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/)) {
    const i = line.indexOf("=")
    if (i <= 0 || line.trimStart().startsWith("#")) continue
    const k = line.slice(0, i).trim()
    let v = line.slice(i + 1).trim()
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("\x27") && v.endsWith("\x27"))) v = v.slice(1, -1)
    env[k] = v
  }
  const need = ["KALSHI_KEY_ID", "KALSHI_PRIVATE_KEY_PEM", "POLYMARKET_US_KEY_ID", "POLYMARKET_US_SECRET_KEY"]
  const missing = need.filter((k) => !env[k])
  if (missing.length) { console.error("missing in " + process.argv[1] + ": " + missing.join(", ")); process.exit(1) }
  fs.writeFileSync("/tmp/sr-secret-kalshi.json", JSON.stringify({ SecretId: "spreadradar/trader-kalshi-api", SecretString: JSON.stringify({ keyId: env.KALSHI_KEY_ID, privateKeyPem: env.KALSHI_PRIVATE_KEY_PEM }) }))
  fs.writeFileSync("/tmp/sr-secret-pmus.json", JSON.stringify({ SecretId: "spreadradar/trader-pm-us-api", SecretString: JSON.stringify({ keyId: env.POLYMARKET_US_KEY_ID, secretKey: env.POLYMARKET_US_SECRET_KEY }) }))
' "$ENV_FILE"
trap 'rm -f /tmp/sr-secret-kalshi.json /tmp/sr-secret-pmus.json' EXIT

upsert() { # $1 = payload file ({SecretId, SecretString}), $2 = friendly name
  local id
  id=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).SecretId)' "$1")
  if aws secretsmanager describe-secret --profile "$PROFILE" --region "$REGION" --secret-id "$id" >/dev/null 2>&1; then
    aws secretsmanager put-secret-value --profile "$PROFILE" --region "$REGION" --cli-input-json "file://$1" >/dev/null
    echo "updated $id"
  else
    # create-secret takes Name (not SecretId) — same values, reshaped, still never printed.
    node -e '
      const fs = require("fs")
      const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      fs.writeFileSync(process.argv[2], JSON.stringify({ Name: p.SecretId, SecretString: p.SecretString }))
    ' "$1" /tmp/sr-secret-create.json
    aws secretsmanager create-secret --profile "$PROFILE" --region "$REGION" --cli-input-json file:///tmp/sr-secret-create.json >/dev/null
    rm -f /tmp/sr-secret-create.json
    echo "created $id"
  fi
}

upsert /tmp/sr-secret-kalshi.json kalshi
upsert /tmp/sr-secret-pmus.json polymarket-us
echo "done — no values were printed."
