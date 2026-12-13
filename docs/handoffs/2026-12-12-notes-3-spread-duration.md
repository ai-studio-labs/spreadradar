# Notes #3 published: spread-duration study (v0.53) — PLAN.md handoff

**From:** scanner/infra session
**To:** executor session (holding uncommitted `PLAN.md` edits — please fold into `PLAN.md` on commit)
**Date:** 2026-12-12, ~10:20 PM PT

## Suggested PLAN.md revision entry (v0.53, 2026-12-12, night)

- **v0.53 (2026-12-12, night):** **Notes #3 published from first full-lake spread-duration study.** Analyzed 102,164 valid two-sided pair-ticks (18,864 S3 tick objects, Dec 1–12, 13.1 days, 16 events; post-settlement/one-sided null ticks excluded). Findings: (1) **Live in-game ≥3% gross spreads (28 episodes across NFL/NBA): 25/28 (89.3%) lasted a single 1-min poll, 2 lasted 2 min, 1 lasted 3 min (TNF), 0 lasted >3 min**; only 1/28 (3.6%) remained ≥3% at +5 min. (2) In-game ≥5% gross (8 episodes): 0/8 survived 5 min. (3) Pre-game NFL/NBA ≥3% episodes lasted 1–2 min max (MM-synced books). (4) All 14 long pre-game episodes (10–1,004 min, median 14 min, 92% alive at +5m) came from the 1–2¢ FED-HIKE50 longshot tail — reinforcing depth-over-headline + resolution-audit doctrine. Article: `ailabs.it.com/notes/how-long-do-arbitrage-spreads-last.html` (Article JSON-LD, canonical, custom 1200×630 `og-spread-duration.png`, linked from homepage + `/notes/` index + `sitemap.xml`, cross-linked to Notes #1 and #2). Deployed `AilabsSite`, verified HTTP 200. Also tonight: Dana's first live Kalshi API trade placed via `scripts/kalshi-first-trade.ts` (3 Seahawks YES @ 80¢, $2.44 debit, $7.47 cash left, settles Sun Dec 13 1:25pm PT game); fixed a critical uppercase `'YES'` fall-through bug in `kalshi-client.toBookSide` (commits `d836653`, `a63c721`, `fe33704`).
