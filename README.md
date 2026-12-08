# SpreadRadar

Cross-venue arbitrage scanner for [Kalshi](https://kalshi.com) × [Polymarket](https://polymarket.com). Polls both venues' public APIs every minute, matches markets on the same event, and logs every net-of-fees price gap to a public, timestamped receipts page.

**Detection-only by design:** no execution, no venue keys, no custody, no wallet connection.

**Live receipts:** https://spreadradar.ailabs.it.com · **Free alerts:** https://t.me/spreadradarmonster_free

## Why it exists

The same event routinely trades at different prices on Kalshi (US-regulated, USD) and Polymarket (on-chain, USDC). Different user bases, different market makers, different liquidity pools. When YES on one venue plus NO on the other costs less than $1.00 combined, the difference is locked profit at resolution — exactly one side pays out.

This scanner watches for those moments and publishes receipts.

## Receipts (real, timestamped, public)

| Detected | Event | Net edge | Package | Depth |
|---|---|---|---|---|
| Dec 7, 6:18pm PT — live during MNF | Cowboys @ Seahawks | 2.6% | Kalshi DAL-YES @ 0.30 + Poly DAL-NO @ 0.67 = 97.4¢ → $1.00 | ~19,400 ct |
| Dec 6, late 4th Q | Eagles @ Cardinals | 18.6% | Kalshi YES @ 0.51 + Poly NO @ 0.30 = 81¢ → $1.00 | ~1,200 ct |
| Dec 6 (NFL Sunday) | 7 signals total | 2.6–18.6% | every one in the log, timestamped | — |

Every signal is written to an immutable S3 object before anything else touches it. The receipts page is rebuilt from the signal stream on every detection.

## The hard part is the rules, not the math

A price gap is only arbitrage if both venues resolve **the same way** — same source, same definitions. Every tracked pair is hand-audited against both venues' resolution criteria, verified against the primary source.

Build-in-public confession: the first Fed pair mapping was wrong, and the scanner logged 24 phantom "signals" before a book-depth sanity check caught it. The quarantined signals, the corrected mapping, and the same-day purge are preserved in [`quarantine/2026-12-04-phantom-fed-signals/`](./quarantine/2026-12-04-phantom-fed-signals/). The process rule that came out of it: **resolution audits verify facts against the primary source — never infer from prices.**

## How it works

```
EventBridge (1 min) → Poller Lambda → venue APIs (Kalshi + Polymarket)
                          │
                          ├─→ S3 data lake (immutable ticks + signals)
                          │
                          └─→ Alerter Lambda → Telegram (free: 30-min delay / paid: instant)
                                               → X (@ailabsitx)
                                               → receipts site rebuild (S3 + CloudFront)
```

- `packages/domain` — pure TypeScript core: spread engine, pluggable fee models, cross-venue matching, resolution-audit gate. Zero infra imports, fully unit-tested.
- `packages/kalshi-client`, `packages/polyclob-client` — typed venue API clients.
- `apps/ingest`, `apps/alerter` — polling + alert pipeline (NestJS standalone context in Lambda).
- `apps/executor` — Kalshi-only personal execution track (separate; detection product stays execution-free).
- `infra` — AWS CDK: Lambda, DynamoDB, versioned/encrypted S3 lake, EventBridge, receipts site.

## Run it locally

```bash
npm install && npm run build --workspaces && npm run test --workspaces

npm run tick  --workspace @spreadradar/ingest    # one live tick across all curated pairs
npm run poll  --workspace @spreadradar/ingest    # local polling loop
npm run alert --workspace @spreadradar/alerter   # Telegram alerter (needs apps/alerter/.env)
```

Copy `apps/executor/.env.example` for the config shape. Alerter/executor need their own `.env` files (never committed).

## Notes

- Written for the long game: the tick stream in S3 is the dataset. Detection is the product; the data is the moat.
- Not affiliated with or endorsed by Kalshi or Polymarket. Not financial advice. Detection-only — anyone acting on alerts does so at their own risk and must satisfy each venue's eligibility rules themselves.
- Built by [ailabs](https://ailabs.it.com) — a small technology house. Strategy, milestones, and open decisions: [`PLAN.md`](./PLAN.md).

## License

MIT
