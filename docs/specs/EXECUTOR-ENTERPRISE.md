# SpreadRadar Executor — Enterprise Architecture Spec

**Status:** draft v2 · 2026-12-10
**Changelog:** v2 — paper fill model corrected after review (strict
trade-through for resting orders, per-book-state depth consumption,
self-contained `order_placed` replay fields, per-order fee rounding).
v1 — initial draft.
**Scope:** turn the executor from a Kalshi single-leg order placer into a
verifiable, enterprise-grade autonomous trading system: full paper-trading
lifecycle, public scorecard, hardened risk, staged path to live capital.

---

## 1. Product thesis

SpreadRadar's brand is **verifiability** — the public receipts log is the
product. The executor must inherit that principle: every decision, fill, and
settlement is written to an append-only ledger before anything else happens,
and the public scorecard is a pure projection of that ledger. If a number on
the scorecard can't be traced to a ledger event, the number doesn't ship.

Strategy: the **consensus-gap grind** (packages/domain/src/grind.ts) — buy a
side on Kalshi when it trades cheap vs the Polymarket reference mid, net of
fees. Positive-EV across many trades, never riskless per trade.

## 2. Hard constraints (non-negotiable)

1. **Kalshi is the only executable venue.** The operator trades legally on
   Kalshi (US-regulated). No Polymarket execution, no two-legged live arb.
   Two-legged packages are *scored on paper only* (see §5.6).
2. **Ledger is the single source of truth.** All state (portfolio, P&L,
   broker state) is a replayable projection of ledger events. No hidden
   mutable state that can't survive a process restart.
3. **The risk gate runs in every mode** — dry-run, paper, live. Identical
   code path. A rejection in dry-run is a real rejection.
4. **Kill switches are defaults, not config suggestions.** Daily-loss halt,
   exposure caps, stale-quote refusal are always on; only the thresholds
   are configurable.
5. **Paper trading must be honest.** Fills are simulated conservatively
   (fill at limit, never better; depth-capped partials). The scorecard
   discloses the fill model next to every metric.

## 3. Operating modes

| Mode | Market data | Orders | Portfolio | Purpose |
|---|---|---|---|---|
| `dry-run` | real | none (intent audit only) | static synthetic | Strategy/R&D |
| `paper` | real | simulated full lifecycle | persistent paper broker | Public scorecard, pre-live validation |
| `live` (demo) | real | real, demo environment | venue + ledger projection | Execution-path validation with small size |
| `live` (prod) | real | real, production | venue + ledger projection | Real capital, gated rollout (§9) |

Mode is `EXECUTOR_MODE`. Anything not in the table is a startup error.

## 4. System architecture

```
ingest (quotes, both venues)
   │
   ▼
domain: detectGrindIntent ──► executor/core (cycle orchestration)
                                 │
                                 ▼
                           risk gate ──► OrderSink (dry | paper | live)
                                 │            │
                                 ▼            ▼
                           LedgerStore ◄── fills / settlements
                                 │
                                 ▼
                    scorecard (pure projection) ──► public receipts page
```

Existing modules (`core`, `risk`, `ledger`, `sink`, `fills`) keep their
roles. New: **paper broker** (§5.4), **scorecard** (§5.5), hardened
config (§5.7).

## 5. Module specs

### 5.1 Cycle orchestration (`core.ts`)

One cycle = quotes → intents → risk gate → sink → ledger. Additions:

- **Stale-quote guard:** skip any entry whose quote `asOf` is older than
  `maxQuoteAgeMs` (default 90s). Logged as an `error` event with reason
  `stale_quote`. You never trade on a quote you wouldn't have been able
  to see.
- Quote fetch, intent detection, and (in paper mode) broker observation
  happen in one pass so the fill model sees the same book the strategy did.

### 5.2 Risk gate (`risk.ts`)

Existing limits stay: per-market contracts, per-order contracts, total
exposure, daily-loss kill switch, notional sizing. Hardening:

- **All config numbers validated at startup** (finite, > 0 where required).
  A NaN limit must never reach the gate.
- Kill-switch input (`realizedPnlTodayDollars`) in paper mode comes from
  the broker's settled positions, in live mode from `PnlTracker` — same
  field, different projection, one gate.

### 5.3 Ledger (`ledger.ts`)

Append-only JSONL, partitioned by UTC date (unchanged). Reused event
vocabulary — deliberately no parallel "paper" schema:

| Event | Producer | Meaning |
|---|---|---|
| `cycle_start` / `cycle_summary` | core | cycle bookends |
| `portfolio` | core | portfolio snapshot per cycle |
| `intent` / `decision` | core | what the strategy wanted, what risk allowed |
| `order_placed` | sink | order accepted (venue id or `paper-<clientOrderId>`) |
| `order_cancelled` | broker/venue | resting order canceled or expired |
| `fill` | broker / PnlTracker | execution |
| `settlement` | broker / PnlTracker | market resolution → realized P&L |
| `error` | all | any failure, incl. `stale_quote` |

Idempotency keys: fills dedupe by `fillId`, settlements by `key`,
orders by `clientOrderId` (in-memory set is the fast path; venue-side
`client_order_id` is the backstop). A torn final JSONL line must never
kill a replay (established behavior — keep it).

### 5.4 Paper broker (`paper/`)

The heart of the enterprise build. A deterministic, ledger-replayable
simulation of the full trading lifecycle.

**State (projection of ledger):**
- cash balance, starting at `PAPER_STARTING_BALANCE_USD` (default 1000)
- resting orders: `{ clientOrderId, ticker, side, limitPrice, remaining, placedAt, expiresAt }`
- positions per ticker: `{ side, contracts, costDollars, feeDollars }`
- settled P&L per UTC day (kill-switch input)

**Fill model (conservative — corrected 2026-12-10 after review):**
- Fills happen at the limit price exactly, never better.
- Placement: fills immediately while the book is marketable at the limit
  (YES ask ≤ L; NO 1 − bid ≤ L), up to visible depth.
- Resting: fills only on strict trade-through (YES ask < L; NO 1 − bid < L).
  A mere touch puts us at the back of an unmodeled queue — treating it as a
  fill would be an upper bound on fill rate, not conservative.
- Depth is consumed once per book state (`bid:ask:bidSize:askSize` key):
  an unchanged book never fills the same liquidity twice across cycles;
  a changed book resets the allowance. Consumption is recorded per fill
  (`paperBookKey`) so replay restores it exactly.
- Fees use the venue's per-order rounding (`FeeModel.costPerOrder`):
  Kalshi `ceil_to_cent(0.07·C·P·(1−P))`, Polymarket 5-decimal per fill —
  so paper accounting matches the invoice down to the cent.
- Absent size data means "assume deep" (disclosed on the scorecard).
- Resting orders expire after orderTtlMs — no infinite inventory.

**Order lifecycle:**
- TTL expiry (`PAPER_ORDER_TTL_MS`, default 10 min) → `order_cancelled`
  with reason `expired`. No infinite resting inventory.
- Rejected/canceled orders free no state — they never held any.

**Settlement:**
- Resolution source: Kalshi market status (`getMarket(ticker)` →
  `status: 'settled' | 'finalized'`, `result`). On resolution:
  YES contracts pay $1 on `result: 'yes'`, NO contracts pay $1 on
  `result: 'no'`.
- Realized P&L = payout − cost basis − fees → `settlement` event with
  `key = paper-<ticker>|<settledTime-ish>` for idempotent replay.
- Until the venue reports a result, open positions are marked to market
  from current quotes (scorecard only; never ledgered).

**Replay:** on startup the broker re-reads all ledger partitions and folds
`order_placed` / `order_cancelled` / `fill` / `settlement` events with
`paper-` prefixed ids into state. Restart at any point = identical state.
(Snapshot optimization is a later concern; ledger volume makes replay cheap.)

### 5.5 Scorecard (`scorecard.ts`)

Pure function of ledger events + current quotes. No side effects.

Metrics (all disclosed with the fill model):
- **Realized P&L** (settled markets, $ and per-day series)
- **Unrealized MTM** (open positions vs current quotes, before fees)
- **Equity curve** and **max drawdown** (cash + MTM, cycle-granular)
- **Fill statistics:** orders placed / filled / expired, fill rate,
  average edge per filled contract (from the intent at placement),
  average contracts per fill
- **Settled market win rate** (share of settled markets with P&L > 0)
- **Quote staleness at decision** (p95 age of quotes that produced intents)

The public page renders exactly these numbers — nothing hand-curated.

### 5.6 Two-legged package scoreboard (paper only)

`detectArb` already produces `ArbSignal`s (netCost, maxContracts,
maxProfitUsd). A paper projection tracks, per signal: was the package
fillable at detection size, and what did each leg's price do afterward
(tick store is the input). Output: "package capture rate" — the % of
detected net edge a perfect two-legged executor would have kept, after
fees and depth. This quantifies the value of future execution capability
without pretending we can trade Polymarket. **Out of implementation
scope for v1** — spec'd here so the paper ledger events don't need
retrofitting later.

### 5.7 Config (`config.ts`)

- Fail fast at startup: unknown mode, missing live creds, non-numeric or
  non-positive numeric limits, TTL/interval out of sane bounds.
- `.env` loading stays local-only; no secrets in code, logs, or ledger.

### 5.8 Observability

- Structured per-cycle log line (exists) + error events in ledger (exists).
- Scorecard export as JSON for the receipts site build (same pattern as
  tick receipts → S3 → static site).
- Health: process liveness via the cycle log heartbeat; `cycle_summary`
  errors field is the first alert source (Telegram alerter can consume it).

## 6. Testing strategy

- **Unit:** fill model (touch fill, depth-capped partial, no-fill, TTL
  expiry), settlement P&L (win/loss, fee handling), broker replay
  idempotence, scorecard math, config validation.
- **Property-style:** replaying a shuffled ledger twice yields identical
  broker state.
- **Replay:** captured tick JSONL through a full cycle → deterministic
  intents (backtest harness exists and stays the harness for strategy
  changes).
- **Gate:** risk decisions in paper mode byte-identical to live mode for
  the same inputs (same gate code — enforced by construction, tested by
  running both modes against the same synthetic portfolio).

## 7. Failure modes & responses

| Failure | Response |
|---|---|
| Venue API down / rate-limited | Cycle error event, exponential backoff (exists) |
| Stale quote (> 90s) | Skip entry, `stale_quote` error event |
| Venue rejects order | `order_error`, dedupe key stays set (no retry storm) |
| Daily loss limit hit | Kill switch: all intents rejected, reason logged |
| Process crash mid-cycle | Torn ledger line tolerated; replay resumes idempotently |
| Fill model too optimistic vs live | Scorecard-vs-live variance report is a live-mode gate (§9) |

## 8. Security

- Kalshi keys: env only, demo keys never valid for prod base URL and
  vice versa (explicit host/key pairing check at startup).
- Live trading requires an explicit `EXECUTOR_LIVE_ACK=I_UNDERSTAND`
  beyond mode selection, so `live` can never be reached by a typo.
- No private key material ever reaches the ledger or logs.

## 9. Rollout gates

1. **Paper (now):** ≥ 2 weeks of paper cycles, public scorecard live,
   fill model disclosed. Go if scorecard shows positive realized P&L
   and the error rate is < 5% of cycles.
2. **Demo live:** same config against Kalshi demo with $50 notional.
   Go if paper-vs-live decision variance ≈ 0 and execution slippage
   within one tick of the paper model for ≥ 100 orders.
3. **Production live:** notional ≤ $25/trade, exposure caps at spec
   defaults, daily-loss $50. Size only after 30 clean days.

## 10. Non-goals (v1)

- Polymarket execution or any two-legged live trading (legal constraint)
- External user capital / vault contracts (separate spec when paper
  proves the edge)
- Polymarket-side fills in the package scoreboard
- Order-book queue-position modeling beyond the strict trade-through rule
  (the v1 honesty boundary: placement fills when marketable, resting fills
  only when the market trades through — a model that can only make paper
  worse, never better)
