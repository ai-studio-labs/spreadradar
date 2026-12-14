# 🔭 SpreadRadar

<div align="center">

**Cross-venue arbitrage scanner for [Kalshi](https://kalshi.com) × [Polymarket](https://polymarket.com)**

[![CI](https://github.com/ai-studio-labs/spreadradar/actions/workflows/ci.yml/badge.svg)](https://github.com/ai-studio-labs/spreadradar/actions/workflows/ci.yml)
[![Live Receipts](https://img.shields.io/badge/Receipts-Live-e84142.svg?style=flat-square)](https://spreadradar.ailabs.it.com)
[![Telegram](https://img.shields.io/badge/Telegram-Free%20Alerts-26A5E4.svg?style=flat-square&logo=telegram)](https://t.me/spreadradarmonster_free)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6.svg?style=flat-square)](./tsconfig.base.json)

<br/>

<a href="https://spreadradar.ailabs.it.com"><img src="assets/receipts-preview.png" width="780" alt="SpreadRadar live receipts log" /></a>

<br/>

<sub>The public receipts log — every entry detected live and timestamped. <a href="https://spreadradar.ailabs.it.com">See it live →</a></sub>

</div>

Polls both venues' public APIs **every minute**, matches markets on the same event, and publishes every
net-of-fees price gap to a **public, timestamped receipts page**. Detection-only by design: no execution,
no venue keys, no custody, no wallet connection.

---

## 🧾 Live receipts

Every detection lands in an immutable S3 object **before** anything else touches it — then the receipts
site rebuilds. No curation, no cherry-picking: the log is the product.

| Detected | Event | Net edge | Package | Depth |
|---|---|---|---|---|
| Dec 7 · 6:18pm PT — **live during MNF** | Cowboys @ Seahawks | 2.6% | Kalshi DAL-YES @ 0.30 + Poly DAL-NO @ 0.67 = 97.4¢ → $1.00 | ~19,400 ct |
| Dec 6 · late 4th quarter | Eagles @ Cardinals | 18.6% | Kalshi YES @ 0.51 + Poly NO @ 0.30 = 81¢ → $1.00 | ~1,200 ct |
| Dec 6 · NFL Sunday | 7 signals total | 2.6–18.6% | every one logged, timestamped | — |

👉 **The full, auto-updating log: [spreadradar.ailabs.it.com](https://spreadradar.ailabs.it.com)**

## ⚠️ The hard part is the rules, not the math

A price gap is only arbitrage if both venues resolve **the same way** — same source, same definitions.
Every tracked pair is hand-audited against both venues' resolution criteria.

Build-in-public confession: the first Fed pair mapping was wrong, and the scanner logged **24 phantom
"signals"** before a book-depth sanity check caught it. The quarantined signals, the corrected mapping,
and the same-day purge are preserved in
[`quarantine/2026-12-04-phantom-fed-signals/`](./quarantine/2026-12-04-phantom-fed-signals/).
The process rule that came out of it:

> **Resolution audits verify facts against the primary source — never infer from prices.**

## 🏗️ How it works

```
EventBridge (1 min)          ┌─→ S3 data lake ──── immutable ticks + signals (the dataset)
      │                      │
      ▼                      └─→ Alerter Lambda ──→ Telegram (free: 30-min delay / paid: instant)
 Poller Lambda                                                  → X (@ailabsitx)
      │                                                          → receipts site rebuild (S3 + CloudFront)
 venue APIs
 (Kalshi + Polymarket)
```

| Layer | What lives there |
|---|---|
| `packages/domain` | Pure TypeScript core: spread engine, pluggable fee models, cross-venue matching, **resolution-audit gate**. Zero infra imports, fully unit-tested. |
| `packages/kalshi-client` · `packages/polyclob-client` | Typed venue API clients. |
| `apps/ingest` · `apps/alerter` | Polling + alert pipeline (NestJS standalone context inside Lambda). |
| `apps/executor` | Kalshi-only personal execution track — separate; the detection product stays execution-free. |
| `infra` | AWS CDK: Lambda, DynamoDB, versioned/encrypted S3 lake, EventBridge, receipts site. |

## 🚀 Run it locally

```bash
npm install && npm run build --workspaces && npm run test --workspaces

npm run tick  --workspace @spreadradar/ingest    # one live tick across all curated pairs
npm run poll  --workspace @spreadradar/ingest    # local polling loop
npm run alert --workspace @spreadradar/alerter   # Telegram alerter (needs apps/alerter/.env)
```

Config shape: copy `apps/executor/.env.example`. Alerter/executor `.env` files are git-ignored — never committed.

## 🔗 Links

**[Live receipts](https://spreadradar.ailabs.it.com)** · **[Free Telegram alerts](https://t.me/spreadradarmonster_free)** · **[X / @ailabsitx](https://x.com/ailabsitx)** · **[ailabs.it.com](https://ailabs.it.com)** · Strategy, milestones & open decisions: [`PLAN.md`](./PLAN.md)

## ⚖️ Disclaimer

Detection-only tooling. Not affiliated with or endorsed by Kalshi or Polymarket. Not financial advice.
Anyone acting on alerts does so at their own risk and must satisfy each venue's eligibility rules themselves.

---

<div align="center">

Built by **[ailabs](https://ailabs.it.com)** — a small technology house. *Receipts over claims.*

</div>
