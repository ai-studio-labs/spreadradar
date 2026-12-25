# First real fills (v0.87) — 2026-12-24

**Lane:** executor. **What happened:** the Dec 24 window produced the project's first real venue
fills — 4 one-leg Kalshi fills on the 4pm ET hourly ladder (KXBTCD-26DEC2416), each auto-unwound
within seconds. No two-legged fill yet (proof stage unchanged: 0/3–5).

## Receipts (all venue-side, GET-only)

- Session 12:45:06–12:56 PT (cloud task 98ae19d0), 296,920 dual-WS updates, 67 pairs
  (46 daily + 21 HR16 hourly), 6/6 attempts, bestGrossSeen 28% (HR16-48600).
- 8 Kalshi fills (all taker): legs srk-* filled YES@0.76×6, YES@0.49×6, NO@0.86-cost×5,
  NO@0.62-cost×8; unwinds sru-* flattened each within ≤1s. Sums: fills+fees −$0.5052;
  ledger −$0.5038; shard-2 balance loss −$0.5054 → **reconciled to $0.0002** (fee rounding).
- PM US: buying power exactly $9.05 before/after; all 6 PM orders expired unfilled; zero positions.
- S3 receipts: `s3://traderstack-traderruns7ed4cac6-umgzrqmizxme/runs/2026-12-24/1798145102263/`
  (jsonl + ledger, uploaded on natural exit ~13:16 PT).
- Telegram notifier: 6 attempt pings, 0 failures.

## Lessons (drives v0.88 planning)

1. **Fees dominate at $5 clips:** $0.70 fees + unwind crossings vs $0.19 gross captured. Unpaired
   one-leg fill ≈ −12¢. Only the two-legged fill profits; closing the last-millisecond gap is a
   SPEED problem now, not detection.
2. **Attempt-cap burnout:** 6 attempts consumed in 9 min on the hourly; session self-stopped at
   12:56, an hour before the daily it was built for. Next: per-ladder attempt budgets (e.g.
   hourly ≤2, daily ≥3) so one hot ladder can't spend the whole day.
3. **Socket-linger recurred (v0.82 follow-up never shipped):** the runner kept the container alive
   ~20 min after session end on live WS connections; receipts uploaded only after venues delisted.
   Fix: close feed sockets hard + `process.exit` on session end in cloud-entry/runner.
4. Kalshi hourly markets activate lazily: the 6/7/8 PM events listed ~12:15 PT with 188 markets
   each but most strikes sat `initialized`/PM-US-closed until much later. The 4pm event (listed
   ~2h ahead) was fully activated. Morning-audits must re-check activation near window time; a
   listed-but-unactivated event fails the verbatim audit correctly.
5. Hourly liquidity is REAL near settlement (28% gross flashes) — the v0.86 hourly thesis is
   confirmed; it needs attempt budgeting + speed, not more detection.

## Published

Note `ailabs.it.com/notes/first-real-fills-50-cents-of-tuition.html` (index card + sitemap),
X thread ids `2136321393281441952`…`2136321423010578903`. Show HN remains gated on the first
TWO-LEGGED fill (operator decision).
