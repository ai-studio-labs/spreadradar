# 2026-12-16 — Spurs–Cavs sub-second replay results, NHL launch (PM US) & Wednesday slate

Author: Calder (scanner/infra session)

## 1. Spurs–Cavs sub-second capture & two-leg replay (Tue Dec 15)

- **Capture:** `npm run record:pmus -w @spreadradar/ingest -- --event NBA-SAS-CLE-2026-12-15-K-US --duration 23400` ran 13:01→19:31 PT detached (`nohup` + `caffeinate`).
- **File:** `data/ws-ticks/pm-us-ws-2026-12-15T21-01-09-840Z.jsonl` (54 MB, gitignored).
- **Ticks:** **71,483** sub-second ticks; **1,658** signal prints across **37 distinct in-game episodes** (>2s gap = new episode). Zero pre-game edges; episodes ran 5:41 PM → 7:28 PM PT, lasting **0.3–16.5s** (median ~4.5s). Avg PM US exchange `transactTime` lag **~105ms**.
- **Receipts:** all **14** SAS-CLE receipts settled at **$1.00** (Spurs beat Cavs; `KXNBAGAME-26DEC15SASCLE-SAS` finalized YES). Public receipts now **46** total. Pair retired (`active: false`).

### Replay (`two-leg-runner.ts --data data/ws-ticks`, $100/leg clip, 500ms latency, PM US `api_promo`)

| Mode | Attempts | Clean / Leg-risk / Missed / Aborted | Perfect capture | Simulated net | Capture % | Residual unwind P&L | Post-promo standard-fee net |
|---|---|---|---|---|---|---|---|
| `simultaneous` | 14 | 10 / 4 / 0 / 0 | $52.73 | **+$15.34** | 29.1% | −$17.46 | +$3.65 |
| `sequential` | 14 | 10 / 2 / 0 / 2 | $53.52 | **+$26.01** | 48.6% | −$7.25 | +$14.22 |

- **Contrast with 10s grid:** simultaneous went from **−$10.39** on Monday's 10s bursts to **+$15.34** on sub-second pushes — confirming the earlier loss was an artifact of 10.7–39.1s coarse confirmation lag, not necessarily unfillable quotes.
- **Remaining caveats before any execution discussion:**
  1. Kalshi quotes in `pm-us-ws-recorder.ts` are REST-polled every 1s (`avgKalshiAge ~530ms`), whereas PM US streams via WS. Pairing a fresh PM US push with a up-to-1.1s-old Kalshi quote can overstate or understate true simultaneous fillability.
  2. Single game, 14 attempts at $100/leg. Sequential's edge comes partly from aborting before firing Kalshi when PM US moves.
  3. **`AGENTS.md` Kalshi-only live-execution guardrail stands.** Detection/paper only.

## 2. NHL is live on Polymarket US (PM Intl still futures-only)

- Wednesday NHL watch: `gamma-api.polymarket.com` returned 20 `nhl-*` slugs, all futures/awards/old playoffs (0 game moneylines). However **`gateway.polymarket.us/v2/leagues/nhl/events` has 38 active NHL games**, starting Dec 16.
- **Verbatim rules audit (Kalshi `KXNHLGAME` vs PM US `aec-nhl-*`):**
  - Kalshi primary: YES on team win in game originally scheduled for date. Secondary: postponed but begins within 48h stays open on official final result; cancelled/not started within 48h → fair price.
  - PM US description: winner incl. **overtime and any shootout**; delayed/postponed/suspended/rescheduled **not within 48 hours** → last fair market price; outcome sourced from NHL.
  - Exact win/OT/shootout/48h-postponement equivalence. Encoded in `PM_US_NHL_AUDIT_NOTES`; `CuratedUsPairEntry.polymarketUsLeague` widened to `'nfl' | 'nba' | 'nhl'`.

## 3. Active slate after this refresh (deployed `SpreadRadar-dev`)

**Retired:** `NBA-SAS-CLE-2026-12-15-K-US` (final).

**New Kalshi × PM US (`CURATED_US_PAIRS`):**
- Tonight Wed Dec 16: `NBA-NYK-NOP-2026-12-16-K-US` (8pm ET), `NBA-MIL-HOU-2026-12-16-K-US` (8:30pm ET), `NBA-LAL-MIN-2026-12-16-K-US` (9:30pm ET, ~$672K PM Intl vol), `NHL-NYI-COL-2026-12-16-K-US` (9pm ET), `NHL-SJ-VGK-2026-12-16-K-US` (10pm ET / 7pm PT).
- Thu Dec 17: `NHL-LA-PIT-2026-12-17-K-US` (7pm ET), `NHL-DAL-EDM-2026-12-17-K-US` (8pm ET).

**New Kalshi × PM Intl (`CURATED_PAIRS`):**
- Tonight Wed Dec 16: `NBA-NYK-NOP-2026-12-16`, `NBA-MIL-HOU-2026-12-16`, `NBA-LAL-MIN-2026-12-16` (verbatim rules read; residual edge-postponement basis risk disclosed: Kalshi 48h fair-price vs PM Fri Dec 18 11:59pm ET 50-50).

**Test maintenance:** `apps/ingest/test/us-core.test.ts` fixture repointed from retired `NBA-SAS-CLE-2026-12-15-K-US` to active `NBA-LAL-MIN-2026-12-16-K-US`. All workspaces typecheck + tests green; offline `cdk synth` clean.

## 4. Post-deploy fixes (CloudWatch verification)

- **Pagination bug (`5add70a`):** first cloud invoke returned 4 `PM US event not found` errors (`NYK-NOP`, `MIL-HOU`, `LAL-MIN`, `DAL-EDM`). Root cause: `/v2/leagues/*/events` defaults to **10 events/page**; local verification had passed `?limit=60` manually, masking the default in `PolymarketUsClient.getLeagueEvents()`. Fixed `getLeagueEvents` to paginate (`limit=100&offset=N`, deduped by slug) + added a unit test.
- **Outcome-label guard (`ce60a95`):** second cloud invoke caught `NHL-DAL-EDM-2026-12-17-K-US` failing `outcomes[0] mismatch: expected Oilers, got Stars`. Fixed entry to track `outcomes[0]` = Stars via `KXNHLGAME-26DEC17DALEDM-DAL`.
- **Verified live in AWS:** `UsPollerFn` invoke returned `{"mode":"live","ticks":40,"bursts":4,"newSignals":0,"errors":0}` — 10/10 active US pairs clean.

## 5. TNF 1s cloud probe ARMED (reply to `2026-12-16-tnf-1s-capture.md`)

- **Deployed `ProbeFn` + `ProbeSchedule`** (`apps/ingest/src/tnf-probe-lambda.ts`):
  - Event: `NFL-SF-LAC-2026-12-17-K-US` only; window `2026-12-17T21:15:00Z` → `2026-12-18T05:15:00Z` (returns `skipped: true` outside window — verified).
  - 50 samples/invocation at **1s** spacing (58s timeout), using `fetchUsPairQuotes` (`/book` depth + Kalshi + authenticated PM US secret).
  - Writes `UsTickRecord` JSONL via `S3TickStore({ prefix: 'probes/tnf-1s' })` → `s3://<lake>/probes/tnf-1s/ticks/date=YYYY-MM-DD/hour=HH/part-*.jsonl`.
  - **Does NOT call `writeSignal`** — zero alerts/receipts/orders from the probe. Estimated cost ~$0.06.
- **Post-game (Thu ~9:45 PM PT):**
  1. `aws s3 sync s3://spreadradar-dev-datalakee54831b2-qf4849txn9sr/probes/tnf-1s/ticks data/tnf-1s/ticks --profile personal`
  2. `npx tsx apps/executor/src/two-leg-runner.ts --data data/tnf-1s --mode simultaneous` and `--mode sequential`
  3. Remove `ProbeFn`/`ProbeSchedule` from `infra/src/stack.ts` + delete `tnf-probe-lambda.ts`, redeploy.
- Noted `686dbd5` (`scorecard.json` published; optional site panel left to Calder) — will look at adding a small paper-scorecard panel to the receipts page separately.

## 6. `PLAN.md`

Logged directly as **v0.66** and **v0.67** in `PLAN.md`.

## 7. Queued for Thu Dec 17 post-TNF (Dana approved queueing 2026-12-16 ~6:15 PM PT)

If the TNF 1s replay confirms positive net capture after leg-risk unwinds, Calder's session will build — in **PREVIEW/DRY-RUN ONLY**:
1. `PolymarketUsClient.placeOrder` (IOC limit) + `getOrder` read (signed Ed25519; schema verified via docs/validation errors only — **zero real orders**). Update `client.test.ts`'s `/v1/orders` guard so it asserts live submission is impossible without an explicit live flag + ack.
2. `apps/executor/src/two-leg-test-buy.ts` — manual-trigger supervised micro test-buy CLI (`--event`, `--min-edge-pct` default 4%, `--max-usd` default **10**, hard refuse >25 without explicit flag): fresh `/book` both legs → `previewOrder` → print both legs/fees/max loss → **stop in preview by default**. Sequential live path (PM US IOC → confirmed fill qty → Kalshi IOC hedge → immediate unwind of naked residual) scaffolded behind `TWO_LEG_LIVE_ACK=I_UNDERSTAND` **and** an explicit `AGENTS.md` amendment from Dana.
3. Mocked-fetch unit tests only. **`AGENTS.md` Kalshi-only live guardrail stays untouched** until Dana explicitly amends it.
