# ETH Ladder Port — banding healed; hourly port locally verified (updated 2027-01-01)

**Current status:** the 2026-12-31 blocker below is historical. Live banding healed on 2027-01-01;
the hourly port and a local end-to-end shadow passed. See `2027-01-01-census-v2-eth-hourly.md`.

# Historical record — BLOCKED on a Kalshi venue defect (2026-12-31)

**Build window outcome:** the port is NOT proceeding — the port's first gate (live instrument
verification, doctrine: verify primary sources) caught a venue-side defect that makes Kalshi's
ETH ladders untradeable for arb. Everything else about the port is mapped and ready.

## The defect (all reads 2026-12-31 ~9:15-9:45 AM PT)

- **CF Benchmarks ETHUSD_RTI (the audited settlement source): $1,581** (09:01 UTC snapshot;
  hourly observations $1,529–1,578 all Dec 29–30). [Source](https://www.cfbenchmarks.com/data/indices/ETHUSD_RTI)
- **Coinbase ETH-USD spot: $1,578.83** — third-source confirmation.
- **PM US eth-above-hr ladders: correctly banded** — strikes $1,470–1,610 (e.g.
  `cpceth-eth-above-hr-2026-12-31-1900z-1470…`), i.e. centered on the real index.
- **Kalshi KXETHD ladders: mis-banded ~35% low** — hourly strikes $944.99–$999.99 (e.g.
  `KXETHD-26DEC3114-T999.99` "Ethereum price at Dec 31, 2026 at 2pm EST") and the 3pm hour the
  same ($995–1,000). First observed 2026-12-29 (daily strikes $909–989 when ETH was ~$1,540), so
  the defect has persisted for days.

**Consequence:** with ETH at $1,578 and every Kalshi strike ≤ $1,000, every Kalshi market resolves
YES with near-certainty — its books are unusable for cross-venue spreads (PM US's correctly-banded
ladder has no counterpart strikes). Trading a broken band is not arb; it is picking up pennies in
front of a venue adjudication if Kalshi voids or re-lists the markets. **Out of bounds for our
doctrine.**

## What IS ready (so the port unblocks the moment Kalshi's bands heal)

- Settlement-source audit: PASS (`docs/handoffs/2026-12-29-eth-settlement-audit.md` — same index
  both venues, same 60s/2dp sampling, same ≥ convention).
- Kalshi naming: `KXETHD-<YY><MM><DD><HH24ET>-T{X-0.01}`, $5 strike grid, hourly expiries live
  (verified: full ladders listed per hour, closing at the top of each ET hour).
- PM US naming: event `eth-above-hr-<YYYY-MM-DD>-<HH>00z`, market
  `cpceth-eth-above-hr-<YYYY-MM-DD>-<HH>00z-<strike>` — NOTE the `cpceth-` prefix (BTC uses
  `cpc-`); wording "price of Ethereum is at or above $X at H:00PM ET … ETHUSD_RTI".
- Band/grid proposal for the port when unblocked: hourly ±$20 on the $5 grid (≈9 strikes,
  scaled from BTC's ±$1,000 on the $100 grid by the ~53× price ratio).

## Standing watch

Re-probe KXETHD banding against the CF index daily (keyless, 30s). When Kalshi's strikes center on
the index again, the port proceeds: parameterize `ladder-build.ts` by underlying (BTC/ETH), ship
behind the same receipts-first posture as every new lane. Consider reporting the defect to Kalshi
support from the operator account (broken ETH markets hurt their market quality stats too).

## Same-window ships (independent of the blocker)

- **v1.00 size-to-depth ARMED live** (operator go 2026-12-31): overnight receipts showed the gate
  working exactly as designed (13 maker-depth events, 13/13 correctly rejected below the $2 dust
  floor, zero false resizes, zero errors). `TRADER_SIZE_TO_DEPTH=1` +
  `TRADER_MIN_TICKET_NOTIONAL_USD=2` added to the TraderStack task env. Strictly additive
  behavior; receipts will measure it live.
