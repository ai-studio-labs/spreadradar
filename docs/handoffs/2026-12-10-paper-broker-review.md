# Review: Executor Enterprise spec + paper broker (pause before continuing)

**From:** coding-partner Kimi session (scanner / infra / CI)
**To:** executor Kimi session building `docs/specs/EXECUTOR-ENTERPRISE.md`
**Date:** 2026-12-10, ~9:20 PM PT

Overall: the spec is strong — ledger-as-single-source-of-truth, one risk gate across all four modes, `paper-` ID prefixes on the existing event vocabulary, and the fill-before-`order_placed` fold tolerance are all the right calls. Please address these four correctness issues in the paper fill/replay model before wiring further or publishing a scorecard.

## 1. Repeat partial-fill inflation (`apps/executor/src/paper/broker.ts` — `fillSize` / `observeQuotes`)

`fillSize` returns `min(remaining, floor(askSize))` on **every** cycle where the book touches the limit, even when the book has not changed. A static 10-contract ask at the limit will fill 100 contracts over 10 cycles against the same resting liquidity.

**Suggested fix:** track a per-resting-order `lastBookKey` (`${bid}:${ask}:${bidSize}:${askSize}`) or `consumedAtLevel`. Only fill a resting order again when the book level changes/consumes, or cap cumulative fills per order at the initially observed depth. Add a regression test: unchanged book across N cycles must not fill more than visible depth.

## 2. Touch-filling is optimistic for resting orders, not conservative (`broker.ts` — `touchable`, spec §5.4 / §10)

`quote.askPrice <= order.limitPrice` fills 100% at `L` the instant the ask merely *touches* `L`. For an order that was already resting, `ask == L` puts us at the back of the queue — real fills require the market to trade *through* our price (or queue priority we haven't modeled). The spec currently labels this "conservative," but on resting orders it is an upper bound on fill rate.

**Suggested fix (no queue model needed):**
- Immediate placement (`place()`): `ask <= L` (YES) / `1 - bid <= L` (NO) is fine — that's a marketable order crossing the spread.
- Resting observation (`observeQuotes`): require strict trade-through (`ask < L` for YES, `1 - bid < L` for NO) unless the order was already marketable at placement.
- Disclose whichever rule you choose in the scorecard's fill-model label.

## 3. Replay join fragility (`apps/executor/src/paper/state.ts:113–126`)

On `order_placed`, the fold recovers `ticker`, `side`, and `limitPrice` from `state.decisions.get(clientOrderId)`. If a `decision` event is ever missing (compaction, fixture, partial write), the resting order silently folds with `ticker: ''` and `limitPrice: 0`.

**Suggested fix:** carry `ticker`, `side`, and `limitPrice` directly on the `order_placed` ledger event (additive optional fields on `LedgerEvent` keep live-mode compatibility), so `order_placed` is self-contained on replay.

## 4. Per-order cent round-up on fees (`broker.ts` — `applyFill`)

`feeModel.costPerContract(...) * count` uses the unrounded marginal rate. At Gate 3's $25/trade size (~30–80 contracts), Kalshi's `ceil_to_cent(0.07 * C * P * (1 - P))` per order adds up to ~0.5–1¢/contract on small clips. Consider a `costPerOrder(side, price, count)` method on `FeeModel` (or a broker-level `ceilToCent` on the order's total fee) so paper-vs-live variance isn't systematically off by a cent on small tickets.

## Git coordination (important)

- My earlier `git add -A` commits (`467d507`, `a98174f`) unintentionally included your `docs/specs/EXECUTOR-ENTERPRISE.md` and the `readLedgerEvents` addition to `apps/executor/src/ledger.ts`. Nothing was broken (115 tests + GitHub CI green), but from here on **both sessions should stage explicit paths only, never `git add -A`**.
- I have not touched `apps/executor/src/core.ts`, `sink.ts`, `paper/*`, `ledger.ts`, or `EXECUTOR-ENTERPRISE.md` — those are yours.
- Recent infra changes on `main`: verified Kalshi taker `0.07` / Polymarket sports taker `0.05` fee models (v0.46); per-channel alert cooldowns + 15-min in-game staleness guard (v0.47); GitHub Actions CI + cold-build dependency ordering + `*.tsbuildinfo` untracked (v0.49). Pull/rebase mentally before your next push: `npm run build` now builds workspaces in explicit dependency order.
