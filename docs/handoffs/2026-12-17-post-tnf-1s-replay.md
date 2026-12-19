# Post-TNF 1s Replay — Results & Cleanup Status (Dec 17, 2026, 9:45 PM PT)

**Author:** Calder (scanner/infra session)
**Dataset:** `data/tnf-1s/ticks/` — synced from `s3://spreadradar-dev-datalakee54831b2-qf4849txn9sr/probes/tnf-1s/ticks` (454 JSONL parts, 8.8 MB).

## Final scores (verified on Kalshi public API)

- **TNF:** 49ers beat Chargers — `KXNFLGAME-26DEC17SFLAC-SF` finalized `yes` ($1.00), closed `2026-12-18T04:25:22Z`.
- **NHL Thu:** Kings beat Penguins (`KXNHLGAME-26DEC17LAPIT-LA` `yes`, closed `02:53:40Z`); Oilers beat Stars (`KXNHLGAME-26DEC17DALEDM-EDM` `yes`, DAL `no`, closed `03:47:30Z`).
- **NHL Wed:** Avalanche beat Islanders (`NYI` `no`); Sharks beat Golden Knights (`SJ` `yes`).
- **NBA Wed:** Knicks beat Pelicans (`NYK` `yes`); Rockets beat Bucks (`MIL` `no`); Lakers beat Timberwolves (`LAL` `yes`).

## TNF 1s cloud capture stats

- **Window:** `2026-12-17T21:15:22.350Z` → `2026-12-18T04:41:24.020Z` (ticks stop when PM US closed its book post-settlement).
- **Total `us_tick` records:** **21,767**
  - Pre-game (`< 01:15Z`): **11,702 ticks → 0 signal ticks** (pre-game efficiency confirmed again, matching the NBA study).
  - In-game (`≥ 01:15Z`): **10,065 ticks → 3 signal ticks across 2 episodes**, both in the first 13 minutes after kickoff:
    1. `01:21:57.500Z` — 1 tick, **4.27%** net
    2. `01:27:58.699Z → 01:27:59.711Z` — 2 ticks (~1s), **5.58%** net (max of night)
  - Remaining ~3h05m of the game: **0 dislocations** on the 1s REST grid (49ers controlled the game; books stayed tight).

## Two-leg replay (`--clip 100 --bankroll 1000 --cooldown-ms 5000 --latency-ms 500`)

| Mode | Price protection | Attempts (clean / leg-risk / missed) | Perfect capture | Simulated net (promo) | Capture % | Unwind P&L | Net @ std fees |
|---|---|---|---|---|---|---|---|
| Simultaneous | **1¢** | 2 (1 / 1 / 0) | $11.90 | **+$5.50** | 46.3% | −$1.03 | **+$4.72** |
| Simultaneous | **0¢** | 2 (1 / 0 / 1) | $12.10 | **+$6.64** | 54.9% | $0.00 | **+$5.85** |
| Sequential | **1¢** | 2 (1 / 1 / 0) | $11.90 | **+$5.50** | 46.3% | −$1.03 | **+$4.72** |

*Note:* Sequential confirmation landed on the 1s REST poll grid (avg 2,058ms, max 2,092ms vs 500ms target), so sequential ≈ simultaneous here. A sub-second dual-WS capture is still required to evaluate true 500ms execution (the local dual-WS recorder died pre-kickoff on the `ECONNRESET` bug fixed in v0.72).

## Comparison vs Spurs–Cavs (dual-WS, 71,483 ticks)

| Metric | Spurs–Cavs (NBA, dual-WS) | TNF 49ers–Chargers (NFL, 1s cloud REST) |
|---|---|---|
| In-game signal ticks | 1,658 | 3 |
| Episodes | 37 | 2 |
| Median episode duration | 4.12s | ~1.0s |
| $100-clip net (1¢ protection) | **+$162.64** (43 attempts, 81.4% capture) | **+$5.50** (2 attempts, 46.3% capture) |
| $100-clip net (0¢ protection) | +$15.34 (old defaults, 60s cd) | **+$6.64** (2 attempts, 54.9% capture) |

**Takeaway:** Not all games are equal. NBA live betting produced 18× more in-game episodes than a one-sided TNF blowout. To get statistically meaningful replay samples (and promote the scanner to traders), pair selection should weight **competitive spreads / high-total NBA & CBB games** and fix the local dual-WS recorder's uptime (v0.72 `error` handler fix) so we capture in-game WebSocket ticks on the next competitive slate.

## Single-leg paper broker + X alerter

- **First live-market single-leg paper trade settled:** 10ct 49ers YES @ 0.81 filled `01:22Z`, **+$1.79 net** after $0.11 fees. Published to `https://spreadradar.ailabs.it.com/scorecard.json` (bankroll $1,001.79 equity, 1/1 winners, $0 open).
- **X anti-spam alerter verified in CloudWatch:**
  - `02:29:44Z` — **1 first-edge TNF tweet** (no burst spam)
  - `02:55:44Z` — 1 recap (LA-PIT)
  - `03:49:44Z` — 1 recap (DAL-EDM)
  - `04:31:44Z` — **1 TNF post-settlement recap**

## Coordination note (two concurrent sessions)

- The executor session concurrently removed `ProbeFn`/`ProbeSchedule` (`infra/src/stack.ts`), deleted `apps/ingest/src/tnf-probe-lambda.ts`, and retired the finished TNF/Wed-NBA/Thu-NHL pairs in `packages/domain/src/matching.ts`.
- This session added an optional `now` clock to `runUsTickCycle` (`apps/ingest/src/us-core.ts`) and repointed `us-core.test.ts` to `NFL-CHI-BUF-2026-12-19-K-US` with a pinned clock so retiring live fixture pairs never breaks the test suite again.
- **Still open:** `NHL-NYI-COL-2026-12-16-K-US` and `NHL-SJ-VGK-2026-12-16-K-US` remain `active: true` in `CURATED_US_PAIRS`, though `isUsPairPollable` already excludes them (`closeTime + grace < now`). Flip `active: false` in the next pair pass. Sunday Dec 20 NFL slate curation is still needed.
