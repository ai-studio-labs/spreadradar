# 2026-12-14 — Polymarket US authenticated API + real-time WebSocket recorder

Author: Calder (scanner/infra session)

## Credentials (private — never commit)

- Operator created a Polymarket US Ed25519 API key at `polymarket.us/developer` (KYC private to the exchange).
- Stored in AWS Secrets Manager **`spreadradar/polymarket-us-api`** (`{"keyId","secretKey"}`, profile `personal`, `us-east-1`) and local gitignored **`apps/executor/.env`** as `POLYMARKET_US_KEY_ID` / `POLYMARKET_US_SECRET_KEY` (chmod 600). Secret is 64-byte NaCl layout (32-byte seed + 32-byte pubkey, base64).

## What shipped

- **`packages/polymarket-us-client/src/auth.ts`** — `parsePmUsPrivateKey` (32/64-byte base64 or PEM → PKCS8 Ed25519 `KeyObject`), `buildPmUsAuthHeaders` (`X-PM-Access-Key`, `X-PM-Timestamp`, `X-PM-Signature` over `${ts}${METHOD}${path}`), `pmUsCredentialsFromEnv`.
- **`client.ts`** — optional `credentials`; per-path host routing (verified live):
  - `/v2/leagues/*` → `https://gateway.polymarket.us` (404s on `api.polymarket.us`; unsigned).
  - `/v1/markets/*` → `https://api.polymarket.us` when authenticated (20 req/s per-key budget), else `gateway.polymarket.us`.
  - `/v1/portfolio/*` + `previewOrder` (`POST /v1/order/preview` wrapped as **`{"request": order}`**) → `https://api.polymarket.us`, signed. **No order-placement method exists on the client.**
- **`packages/polymarket-us-client/src/ws.ts`** — zero-dependency RFC 6455 WebSocket client over `node:https` (`connectPmUsMarketSocket`, `encodeWsFrame`, `createWsFrameDecoder`, `verifyWsAccept`) for `wss://api.polymarket.us/v1/ws/markets` (Node's built-in WebSocket cannot send `X-PM-*` handshake headers; no `ws` dependency added).
- **`apps/ingest/src/ws-core.ts` + `pm-us-ws-recorder.ts`** — real-time recorder pairing every pushed PM US `marketData` book update with a 1s Kalshi quote refresh into sub-second `UsTickRecord`s (`source: 'pm_us_ws'`, `pmUsTransactTime`, `exchangeLagMs`). Run from repo root:
  `npx tsx apps/ingest/src/pm-us-ws-recorder.ts --event NBA-SAS-CLE-2026-12-15-K-US --duration 3600`
  (or `npm run record:pmus -w @spreadradar/ingest -- --duration 3600`). Output JSONL replays directly in `two-leg-runner.ts --data <dir>`.
- **Cloud `UsPollerFn`** now reads `PM_US_SECRET_ARN` (`spreadradar/polymarket-us-api`) once per cold start and uses authenticated market-data reads, falling back to keyless if absent.
- **Retired 3 settled pairs** in `CURATED_US_PAIRS` (`NFL-PIT-JAC-2026-12-14-K-US`, `NBA-MIA-CHI-2026-12-14-K-US`, `NBA-NYK-HOU-2026-12-14-K-US`) — all three games went final and delisted from `/v2/leagues/*/events`. Active US pairs now: `NBA-SAS-CLE-2026-12-15-K-US`, `NFL-SF-LAC-2026-12-17-K-US`, `NFL-SEA-PHI-2026-12-19-K-US`, `NFL-CHI-BUF-2026-12-19-K-US`.

## Verified live

- Read-only `GET /v1/portfolio/positions` → **200 OK**.
- `POST /v1/order/preview` (1, 100, 153 ct IOC on `aec-nfl-sf-lac-2026-12-17`) → validated, `order.id: ""`, `estimatedCommission: null` on limit previews; **no order submitted**.
- Live WS capture on `NBA-SAS-CLE-2026-12-15-K-US` (25s): 7 book pushes received, 7 sub-second ticks written, replayed cleanly through `two-leg-runner.ts`. Pre-game books were synced (64¢/65¢ both venues); capture during a live game is needed to measure sub-second dislocations.
- All **180 tests** pass across 8 workspaces; strict typecheck + offline CDK synth clean.

## Next step / guardrails

- **Still detection-only / paper-only.** Live two-legged execution remains out of bounds under `AGENTS.md` unless Dana explicitly changes it after reviewing multi-game 1s/WebSocket paper results.
- Run the WS recorder through a full live NBA game (e.g. Tue Dec 15 Spurs–Cavs 8pm ET) or Thursday TNF (`NFL-SF-LAC-2026-12-17-K-US`, 8:15pm ET) and replay with `two-leg-runner.ts` (`simultaneous` + `sequential`) to get the first true sub-second capture-rate numbers.
- Suggested `PLAN.md` revision entry for executor session: *"v0.59: added PM US Ed25519 auth + host-routed client, zero-dep RFC 6455 market WebSocket client, and sub-second WS book recorder (`npm run record:pmus -w @spreadradar/ingest`) feeding `two-leg-runner.ts`; retired 3 settled Dec-14 US pairs; cloud `UsPollerFn` now uses authenticated 20 req/s budget."*
