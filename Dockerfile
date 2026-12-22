# SpreadRadar cloud trader image (TraderStack — infra/src/trader-stack.ts).
# Entrypoint: apps/executor/src/micro-arb/cloud-entry.ts, started by EventBridge Scheduler.
# Build via scripts/deploy-trader.sh (linux/arm64 — Fargate runs Graviton; the tree has no
# native dependencies, so the ARM build is straightforward).
FROM node:22-alpine

ENV TZ=America/Los_Angeles
RUN apk add --no-cache tzdata

WORKDIR /app

# Workspace manifests first, so `npm ci` caches until a dependency actually changes.
# (Workspace symlinks dangle until the sources are copied — npm does not validate them.)
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/domain/package.json packages/domain/package.json
COPY packages/kalshi-client/package.json packages/kalshi-client/package.json
COPY packages/polymarket-us-client/package.json packages/polymarket-us-client/package.json
COPY packages/polyclob-client/package.json packages/polyclob-client/package.json
COPY packages/storage/package.json packages/storage/package.json
COPY packages/ws-codec/package.json packages/ws-codec/package.json
COPY apps/ingest/package.json apps/ingest/package.json
COPY apps/alerter/package.json apps/alerter/package.json
COPY apps/executor/package.json apps/executor/package.json
COPY infra/package.json infra/package.json
RUN npm ci --no-audit --no-fund

COPY packages packages
COPY apps apps

# Workspace packages resolve to compiled dist/ (same as the launchd daemons run).
# Infra is excluded — CDK never runs inside the trader image.
RUN npm run build --if-present -w @spreadradar/domain -w @spreadradar/ws-codec -w @spreadradar/kalshi-client -w @spreadradar/polyclob-client -w @spreadradar/polymarket-us-client -w @spreadradar/storage -w @spreadradar/ingest -w @spreadradar/alerter -w @spreadradar/executor

CMD ["npx", "tsx", "apps/executor/src/micro-arb/cloud-entry.ts"]
