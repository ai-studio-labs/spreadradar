# Census v2 + ETH hourly port — locally verified (2027-01-01)

**State:** SHIPPED `24ae9d1` after Dana's approval; image `24ae9d1` deployed in the 5:15 PM PT
quiet window with all three schedules ENABLED and macro live OFF. One-off ETH cloud SHADOW task
`b7e886917b174844851fb0b525a8ec3c` started 5:20 PM PT ($5 clip, 3,600s). Its first cloud audit
armed 9/9 strikes for 9 PM ET. All real-money ETH gates remain closed.

## Census v2

`npx tsx scripts/arb-universe-census.ts` now performs bounded-concurrency PM US BBO enrichment
(`getMarketBbos`) and records lifetime shares, open interest, top-of-book shares, price levels,
best bid/ask, and market state on every exact candidate.

The first enriched run exposed two v1 defects, fixed before the final output:

- Kalshi `volume_fp`/`open_interest_fp` are already decimal contracts; dividing by 1e6 made almost
  every Kalshi market appear empty.
- Family-only matching paired different Fed meetings/decisions, different crypto strikes, and
  unrelated sports/political titles. `universeMarketsMatch` now requires exact crypto strike +
  settlement, Fed meeting + decision, or sports league + date + title identity.

Final read-only run:

- Kalshi: 2,276 open markets across 13 targeted series.
- PM US: 4,659 events → 22,234 markets.
- Exact candidates: **249**; BBO enriched **249/249**, zero failures.
- Tiers on the weaker side's lifetime contract count: **S=16, A=9, B=10, C=214**.
- PM executed dollar volume is not reported by the list/BBO endpoints. Tiers use contracts traded
  as a $1 payout-notional proxy; current top-of-book shares and levels are separate fields.

Receipts: `docs/universe/arb-universe-2027-01-01.{json,md}`. Selected reads:

- WAS–JAC (`KXNFLGAME-27JAN02WASJAC-WAS` × `aec-nfl-was-jax-2027-01-02`): tier S;
  338,034 Kalshi / 225,462 PM lifetime contracts; already resolution-audited.
- Jan NOCHANGE: tier S; 2,475,186 Kalshi / 1,952,773 PM contracts; already audited.
- `KXFEDDECISION-27JAN-H26` is liquid but not the already-audited `KXFED-27JAN-T4.50` HIKE50
  instrument used by the macro shadow. Do not substitute it without a new resolution audit.
- HIKE25 remains permanently excluded from trading around the frozen operator position.

Focused verification: 18 domain/client tests green.

## ETH hourly port

The daily band probe passed: Coinbase ETH spot about $1,563; active Kalshi 6pm ET strikes bracketed
it at $1,559.99/$1,564.99; PM US's matching ladder was active. CF's ETHUSD_RTI page was reachable.
Kalshi series read: `KXETHD fee_type=quadratic`, `fee_multiplier=1`, matching `KXBTCD`.

Implementation:

- `buildEthHourlyUsPairs`: `CRYPTO-ETH-ABOVE-HR…` keys, `KXETHD-…-T{X−0.01}`,
  `cpceth-eth-above-hr-…-{X}`, close-time self-retirement, substantive audit notes.
- `ladder-build.ts`: `--underlying`-aware naming, Kraken spot, verbatim ERTI/ETHUSD_RTI wording,
  ±$20 on the $5 grid (9 strikes), one-hourly anchor with ≥5 audited strikes and ≥9 total pairs.
- `cloud-entry.ts` / `runner.ts`: explicit `--underlying ETH`; ETH auto-build failure cannot fall
  back to a BTC ladder. Auto-ladder filenames include the underlying.

Live read-only audit at the 8pm ET ladder: Kraken spot $1,534.13, **9/9 checked and armed, zero
failures**, settlement `2027-01-02T01:00:00Z`.

End-to-end local cloud shadow (`node apps/executor/dist/micro-arb/cloud-entry.js --shadow
--underlying ETH`, 90-second runner, S3 sync disabled):

- Auto-built 9 ETH pairs; Kalshi and PM US WebSockets both connected.
- **43,563 dual-WS updates; 0 shadow tickets; 0 previews; 0 live orders; clean exit 0.**
- Local receipt: `apps/executor/logs/micro-arb-shadow-2027-01-02T00-30-44-596Z.jsonl`.

Focused verification: 133 domain/executor tests green. Full root build + typecheck + **442/442
tests** and offline CDK synth all pass.

## Cloud shadow runbook and next gate

The initial one-off task is running; its final S3 receipts determine whether Dana gets a live-arm
choice. For a repeat shadow, use the then-current BTC task definition/network:

- command: `npx tsx apps/executor/src/micro-arb/cloud-entry.ts --shadow --underlying ETH`
- env overrides: `TRADER_DURATION_SEC=3600`, `TRADER_CLIP_USD=5`,
  `TRADER_ALLOW_SINGLE_HOURLY=1`.
- Keep `TRADER_ALLOW_SPORTS_LIVE` and `TRADER_ALLOW_ETH_LIVE` absent; do not pass `--live` or any
  live-confirmation env. ETH selection has its own live gate, so the BTC standing approval cannot arm it.
- Review cloud receipts before asking Dana for any live-money ETH arm.

Deploy command when authorized:

```bash
bash scripts/deploy-trader.sh -c traderScheduleEnabled=1 -c traderHourlyScheduleEnabled=1 \
  -c traderMacroScheduleEnabled=1
```
