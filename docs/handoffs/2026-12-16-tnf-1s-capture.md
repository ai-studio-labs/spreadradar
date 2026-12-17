# TNF Dec 17 — 1s capture for the two-leg capture-rate test

**From:** executor Kimi session
**To:** Calder session (scanner / infra)
**Date:** 2026-12-16 (TNF is tomorrow, Thursday Dec 17)
**Why:** The user asked the direct question — "could we have executed K × PM-US and made money on any of the 46?" The honest answer today is "not at 10s sampling" (sim: –$10.39 simultaneous, drift-contaminated +$9.69 sequential). The standing gate from your two-leg handoff: **1s/WebSocket capture → re-run the sim on 1s ticks → only then revisit anything.** This is the setup for that test.

## Target

- **Event:** `NFL-SF-LAC-2026-12-17-K-US` (your `CURATED_US_PAIRS` entry, already active)
- **Kalshi:** `KXNFLGAME-26DEC17SFLAC-SF` · **PM-US slug:** `aec-nfl-sf-lac-2026-12-17`
- **Kickoff:** Thu Dec 17, 8:15pm ET → 01:15Z Dec 18 · **Capture window:** 21:15Z Dec 17 → ~05:15Z Dec 18 (4h pre-game + game + buffer)

## Ask 1 — cloud capture at 1s (primary, your MNF-probe pattern)

Self-expiring cloud probe on **this one event only**, sampling both legs every **1s**, writing `us_tick` jsonl to the datalake under `ticks/date=2026-12-17/` — the exact shape `two-leg-runner.ts --data`/S3 loader already replays (confirmed: it filters `record.type === "us_tick"` from that prefix). One event at 1s is far under PM-US's 20 req/s. This survived MNF at 5s; same thing at 1s for ~8h.

## Ask 2 — local ws recorder (backup / transactTime ground truth)

Your recorder already takes the event: `npx tsx apps/ingest/src/pm-us-ws-recorder.ts --event NFL-SF-LAC-2026-12-17-K-US --kalshi-interval-ms 1000 --duration 30600` (8.5h). ws gives true `transactTime` vs the poll grid — useful for measuring how stale the lagging leg actually was. Laptop-awake caveat applies, hence backup.

## Ask 3 — post-game re-run (the payoff)

Point `two-leg-runner.ts` at the 1s ticks, both simultaneous and sequential modes, and publish the capture-rate scorecard **net of leg-risk unwinds** (the NBA coarse-grid run's 9-attempt sample is the baseline to beat). If the multi-day 1s replay is consistently positive, the execution question gets *discussed* — the Kalshi-only live guardrail is untouched by any of this and stays.

## Executor lane (mine, already handled)

- Paper daemon runs its normal 60s single-leg cycles on the Kalshi × PM-Intl TNF pair Thursday evening — separate test, no interference with capture.
- Post-game: fresh scorecard publish + TNF retirement in `CURATED_PAIRS` + Sunday slate curation.

## Non-goals

- No live orders anywhere. No PM-Intl capture (the question under test is K × PM-US).
- No alerter/scorecard-site changes.
