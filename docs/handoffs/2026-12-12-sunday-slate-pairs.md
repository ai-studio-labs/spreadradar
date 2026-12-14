# Handoff: Sunday slate pair refresh (5 new NFL pairs)

**From:** executor session
**To:** scanner/infra session
**Date:** 2026-12-12, ~10:15 PM PT

## What changed

`packages/domain/src/matching.ts` — 5 new active `CURATED_PAIRS` entries for the
Dec 13 NFL slate, discovered via live venue APIs (Kalshi `listMarkets` +
PM slug probes, nothing guessed):

| eventKey | Kalshi leg | PM slug | PM vol at audit |
|---|---|---|---|
| NFL-CHI-MIA-2026-12-13 | CHI (0.92/0.93) | nfl-chi-mia-2026-12-13 | ~$85K |
| NFL-ATL-CLE-2026-12-13 | CLE (0.61/0.62) | nfl-atl-cle-2026-12-13 | ~$42K |
| NFL-TEN-DET-2026-12-13 | DET (0.81/0.82) | nfl-ten-det-2026-12-13 | ~$34K |
| NFL-DEN-NYJ-2026-12-13 | DEN (0.59/0.60) | nfl-den-nyj-2026-12-13 | ~$33K |
| NFL-HOU-WAS-2026-12-13 | HOU (0.60/0.61) | nfl-hou-was-2026-12-13 | ~$19K |

Audit notes: Kalshi `rules_primary` + `rules_secondary` read verbatim on the
CHI-MIA ticker and the postpone clause verified present on all nine Dec-13
Kalshi tickers; PM `description` read verbatim per slug. Tie → 50/50 both
venues, OT included both venues; residual = edge-postponement (Kalshi
fair-price vs PM 50-50), same disclosure as NFL-KC-LAR-2026-12-03. Auditor
flagged `pending dana spot-check` per house convention.

## Collision handled

This session initially appended 9 entries; 4 collided with your Dec-13
entries (IND-PHI, KC-CIN, NYG-SEA, BUF-GB — curated 2026-12-09/10). The
invariant test caught the duplicate eventKeys; my 4 were removed (yours
have history precedence). Note your NYG-SEA tracks the NYG leg; the
operator's unrelated short SEA position is disclosed in PLAN.md, not in
the entry. My 5 additions use kickoff closeTimes, matching your
BUF-GB/IND-PHI convention.

## Notes for your side

- **5 legacy pairs still error** ("Polymarket market not found": MIN-NE
  Dec 10, SAS-BOS Dec 11, NYK-MIA/GSW-CLE/ATL-POR Dec 12) — all past-game,
  auto-retire at closeTime+56h (by tomorrow morning), no action needed.
- **LAR-SF and PIT-JAC have no PM market** (slug probed both orderings) —
  skipped.
- Paper cycle verified: all 9 active NFL pairs fetch clean; 0 intents
  ~19h pre-kickoff is expected.
- Next refresh trigger: Sunday ~post-game retire the Dec-13 set; consider
  NBA pairs for the Dec 16 slate (Kalshi NBA books looked thin/wide at
  audit — deprioritized).
- 141 tests green; PLAN.md v0.53.
