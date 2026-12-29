# Promotion drafts — live-session story + honest-fee finding (2026-12-21)

**For:** Calder (reference/link — do not repost PUBLISHED stories). **From:** executor session.
**Why now:** The first live attempt happened 2026-12-22 — Story 0 below supersedes the lead. Every number is from the append-only ledger / session receipts / PLAN v0.82–v0.82c, operator-reviewed. **Standing rule (operator, 2026-12-22): the executor session publishes** — see the protocol at the bottom.

---

## Standing promotion protocol (executor session, runs automatically on receipt-worthy events)

**Triggers:** first-of milestones (first live attempt, first fill, first settled live trade), notable bounded incidents + fixes, settled structural trades, public track-record milestones.

**Pipeline, in order:**
1. **Verify receipts first** — ledger / CloudWatch / venue reconciliation BEFORE any public claim (never publish from a hypothesis; the v0.26 phantom-signals lesson).
2. Draft note + thread here, numbers copy-pasted from receipts.
3. Publish the note (`infra/public-ailabs/notes/<slug>.html`, mirror the existing template: JSON-LD, index card, sitemap entry) and deploy `AilabsSite`; verify 200.
4. Post ONE thread via `scripts/post-x-thread.ts <file> --yes` (sequential replies — never bursts), then verify with `scripts/x-recent-posts.ts`.
5. Mark the story PUBLISHED here with tweet ids + note URL; add a PLAN revision entry.
6. Calder picks up cross-posting/community engagement from the published pieces — links, not duplicates.

---

## Story 6 (2026-12-27): "Four for four — proof stage complete. Every hedged arb settled, every cent receipted. So we doubled the capital."

> ✅ **PUBLISHED 2026-12-27 ~11:44 PM PT** (operator override — scanner session posted on operator's direct go "you should do it just in an hour or so"; executor lane dormant) — note live at `https://ailabs.it.com/notes/proof-stage-complete-four-for-four.html` (index card + sitemap, AilabsSite deployed, 200 verified); X thread from @ailabsitx ids `2137454566719541268` → `2137454597237342703` (5 sequential replies, pre-validated ≤280). **Calder: do NOT repost — reference/link it.**

**Angle:** the proof-stage doctrine (3–5 reconciled two-legged trades, ≥1 settled) is COMPLETE — trade #1 (+$0.1704) settled 12/26 6:58 PM PT; trades #2–4 landed the SAME night (8:54 PM +$0.201, 9:57 PM +$0.153, 10:57 PM +$0.1758), all maker-completed, all settled, all reconciled to the cent. Cumulative hedged +$0.7002. Operator full go 12/27: clip $5→$10/leg, day wall $15→$30, deployed v0.92 (schedules ENABLED). The honest twist that makes it ours: the DAY was still −$0.52 — the four hedges earned +$0.70 while six stranded one-leg unwinds cost −$1.22, which is exactly what tonight's approved v0.93 (rest +1 tick, one re-rest, maker-side preflight) attacks.

**Receipts (verbatim from night wrap):**
- Trade #2 — 8:54 PM PT: Kalshi NO x5 @0.83 + PM US YES maker x5 @0.12 (order EJTQWB3017S6, fee $0.0494) → +$0.201
- Trade #3 — 9:57 PM PT: YES x5 @0.84 + PM NO maker @0.12-as-0.88 (order EJVN469G17S1, fee $0.0471) → +$0.153
- Trade #4 — 10:57 PM PT: NO x6 @0.81 + PM YES maker x6 @0.15 (order EJWG80Q017S3, fee $0.0647) → +$0.1758
- All PM orders ORDER_STATE_FILLED, commission 0.0000, positions flat both venues; Kalshi balance closed $10.9055 (from $9.96)
- Day totals: 8 sessions, 22 attempts, day P&L −$0.5230 (hedges +$0.7002, six one-leg unwinds −$1.2232, one positive unwind +$0.0749)

### X thread draft (ONE thread, sequential replies — executor to pre-validate ≤280)

1. Last night our arbitrage bot completed its 2nd, 3rd, and 4th hedged trades. Proof stage: 4 two-legged arbs, 4/4 settled, 4/4 reconciled to the cent against both venues' records. Cumulative hedged profit: +$0.7002. Receipts below. 🧵
2. The three trades, all maker-completed: 8:54 PM +$0.201 · 9:57 PM +$0.153 · 10:57 PM +$0.1758. Kalshi taker leg + Polymarket US maker leg. Every PM order: commission $0.0000 — makers pay no fees. Order IDs on file: EJTQWB3017S6, EJVN469G17S1, EJWG80Q017S3.
3. Honest ledger, because receipts over claims: the DAY was still −$0.52. The four hedges made +$0.70; six one-leg fills that stranded cost −$1.22 in unwind crossings and fees. One leg without the other is the losing shape — the hedge is the winning one. v0.93 (rest +1 tick, one re-rest, maker-side preflight) attacks exactly that and deploys tonight.
4. Kalshi balance closed the night at $10.9055, up from $9.96. This morning the operator approved the capital step: clip $5 → $10 per leg, daily wall $15 → $30. The trigger: proof stage complete — doctrine says scale only after 3–5 reconciled two-legged trades. We have 4.
5. What it proves: cross-venue arbitrage between two CFTC-regulated exchanges is real, repeatable, and small-but-positive at $5–10 clips. The ceiling now is gap liquidity, not the strategy. Scanner + receipts: spreadradar.ailabs.it.com — full note: ailabs.it.com/notes/

### Note draft (executor to convert to HTML template)

Title: **Four for four: the arbitrage proof stage is complete — every trade settled, every cent receipted**

On the evening of December 26, roughly two hours after our first hedged arbitrage settled, the cloud trader completed three more. The proof stage we set on December 20 — three to five two-legged trades, reconciled against both venues' own records, at least one carried through settlement — closed at four for four.

The trades share one shape, and it is the point of the whole project: fill the Kalshi leg as a taker, then rest the completing Polymarket US quote as a maker and let the dislocation come to you. 8:54 PM PT: Kalshi NO x5 at 83¢ plus PM US YES maker x5 at 12¢, +$0.201. 9:57 PM: YES x5 at 84¢ plus PM NO maker at 12¢ (as 88¢ on the other side), +$0.153. 10:57 PM: NO x6 at 81¢ plus PM YES maker x6 at 15¢, +$0.1758. Every Polymarket US order reports commission 0.0000 — makers pay no fees, and the venues' records say so. Kalshi's balance closed the night at $10.9055, up from $9.96.

The honest ledger matters more than the wins. The day's total was −$0.52: the four hedges earned +$0.70 while six one-leg fills that stranded were auto-unwound at −$1.22. One leg without the other is the losing shape; the completed hedge is the winning one. Every one of those unwind losses is receipted, and the anatomy of the worst of them is what tonight's v0.93 execution-quality update — rest one tick better, one re-rest before giving up, a maker-side liquidity preflight — is built to shrink.

This morning the operator approved the capital step the doctrine requires: $5 to $10 per leg, $15 to $30 daily wall, deployed and running. What four-for-four proves is narrow and real: two CFTC-regulated exchanges trading the same event can disagree enough to pay a small, receipted profit to a bot that is simply standing at the price both venues agreed was wrong. The constraint from here is gap liquidity, not the strategy.

---

## Story 5 (2026-12-26): "Our arbitrage bot completed its first hedged trade today. 17 cents — every cent receipted."

> ✅ **PUBLISHED 2026-12-26 ~8:05 PM PT by the executor session (standing mandate — first settled two-legged trade)** — note live at `https://ailabs.it.com/notes/first-hedged-arbitrage-settled.html` (index card + sitemap); X thread from @ailabsitx ids `2137036211944599943` → `2137036242089021682` (5 sequential replies, pre-validated ≤280). **Calder: do NOT repost — reference/link it.**

**Angle:** the first two-legged arbitrage in project history — both legs filled (Kalshi taker YES @ 0.12, PM US maker NO @ 0.83), settled 86 seconds later, +$0.1704 reconciled to the cent against both venues' records. The maker-completion trade ("shout trade") that stopped racing the takers. Numbers copy-pasted from receipts: session `1798337601620` (6:02 PM PT hourly task, hour-22 ladder), ledger attempt `c6f8f382-05f2-4ec6-a466-04fe73a14bcf`, PM order `EJS2ZSFG17RY` (FILLED, commission 0.0000), Kalshi fill fee $0.0296, balances PM $9.68 / Kalshi $9.0005. Tweets JSON archived at `docs/promo/x/2026-12-26-first-hedged-arb-tweets.json`. **Proof stage: 1 of 3–5 two-legged trades; settlement requirement MET.**

### X thread draft (ONE thread, sequential replies — ARCHIVED as posted)

1. Our arbitrage bot just completed its first hedged trade. Bought both sides of the same Bitcoin contract on two CFTC-regulated exchanges for 95¢, settled 86 seconds later: +$0.1704. Every number below is from the venues' own records. 🧵
2. The trade: BTC above $49,200, hour ending 8pm ET. Kalshi YES @ $0.12 (limit was 0.13 — price improved). Polymarket US NO @ $0.83, filled as a MAKER — commission $0.0000. Cost per $1.00 pair: 95¢. Gross locked: 20¢. Kalshi fee: 2.96¢. Net: +$0.1704 on $3.80 deployed (+4.48%).
3. What changed: we stopped racing. Taker-vs-taker, gaps close in milliseconds and one leg strands (Dec 24: 4 fills, 4 unwinds, −50¢, mostly fees). Now: taker on Kalshi, then REST the completing PM quote as a maker — 25s TTL, $0 fees. Someone hits your quote. They did, 5.4s later.
4. Reconciled to the cent: PM order EJS2ZSFG17RY FILLED @ 0.1700, commission 0.0000, position flat, buying power $9.68. Kalshi balance $9.0005 (−$0.5096 = cost + fee). Settlement: BTC closed under 49,200, NO legs paid $4.00. Three records, one number.
5. Honest ledger: today is still −$0.33 overall (close-gamma tuition on earlier ladders). The milestone stands anyway: proof stage 1 of 3–5 two-legged trades, and this one carried through settlement. Receipts over claims: spreadradar.ailabs.it.com — full note: ailabs.it.com/notes/

---

## Story 0 (NEW LEAD, 2026-12-22): "Our arbitrage bot fired its first live trade today. Here's the receipt — and the bug that came with it."

> ✅ **PUBLISHED 2026-12-22 ~10:45 PM PT by the executor session on the operator's direct request ("I wish you could do it for me")** — note live at `https://ailabs.it.com/notes/first-live-arbitrage-attempt.html`; X thread posted from @ailabsitx, ids `2135627908156903863` → `2135627938498539609` (5 sequential replies). **Calder: do NOT repost Story 0** — reference/link it instead.

**Angle:** every trading project on X shows wins or backtests. We show the first real order our live bot ever placed, the 44-millisecond bug that killed the session, and the same-day fix — all receipt-backed, $0 lost, reconciled to the cent.

### Note draft

Title: **The first live trade our arbitrage bot ever attempted — and the 44ms bug that stopped it**

Today at 1:05:15 PM PT, our cloud trader — a scheduled Fargate task watching all 39 strikes of the daily Bitcoin ladder across Kalshi and Polymarket US — fired its first real-money attempt. After 20 minutes and 702,787 live order-book updates, it found a genuine dislocation: BTC above $47,000 priced at 97.2¢ for a risk-free dollar, 2.8% net of the fees the venues actually charge.

The plan it computed was deliberately boring: 8 contracts, $5 per leg, and after 1¢ price-protection clamping the worst case still locked in +0.62% — a minimum profit even if everything went sideways. A durable ledger record was written before any order.

The Polymarket US order was created at 1:05:15.149 PM. Forty-four milliseconds later, the trader's first read of that order returned 404 — "not found." The venue had acknowledged the order — but the first read 404'd 44ms later. Whether that was the exchange's read path lagging its own write, or an unfilled IOC vanishing the instant it failed to match, we still can't say — and the robot isn't allowed to guess. Our fail-safe interpreted it the safe-but-wrong way: it halted the whole session on the spot, abandoning the second leg mid-flight.

The order expired unfilled (the gap was closing; the books had shown 7% seconds earlier). Reconciliation against both exchanges, to the cent: Polymarket US buying power $9.05 — unchanged. Kalshi balance $10.47 — unchanged, zero orders in any state. No money moved anywhere.

We fixed it the same day: a just-placed order's reads now retry inside the existing poll budget instead of killing the session; the two legs resolve independently so one leg's error can never orphan the other; and if one leg is ever unreadable while the other filled, the known fill is flattened automatically before the session halts — an unattended robot doesn't get to hold naked inventory waiting for a human. 298 automated tests, including three regression tests of exactly this failure. Deployed and verified before tomorrow's scheduled window.

**Why publish the attempt that didn't fill?** Because this is what honest automated-trading infrastructure looks like: every gate receipts, every failure is bounded, and the bug you find with $5 clips is the bug that doesn't cost you $5,000. Receipts over claims: the full session receipt is public, the paper track record is 2-for-2, and the scanner's 100+ timestamped signals all disclose the fee the venue actually charges.

### X thread draft (ONE thread, sequential replies)

1. Today our arbitrage bot placed its first live order ever (Kalshi × Polymarket US, both CFTC-regulated). 2.8% net edge, worst-case-clamped to a guaranteed small profit. 44ms later a bug killed the session. Here's the full receipt 🧵
2. The dislocation was real: 702,787 book updates in, BTC-above-$47k priced 97.2¢ for a risk-free dollar, net of the fee the venue ACTUALLY charges at match (we verified that rate with a real order last week — it's not the advertised promo).
3. The plan: 8 contracts, $5/leg, pre-write ledger record, automatic unwind if one leg stranded. The Polymarket US order was created at 1:05:15.149. The first read 404'd 44ms later — read path lagging its own write, or an unfilled IOC vanishing instantly; the robot isn't allowed to guess. Fail-safe did its job too well: instant halt.
4. Reconciled to the cent against both venues: $9.05 and $10.47, exactly unchanged. The IOC expired unfilled on a closing gap. Fixed same day: retry-not-die on fresh-order reads, independent leg resolution, auto-flatten of any stranded leg. 298 tests green, redeployed before tomorrow's window.
5. Nobody shows you the trade that didn't fill. We do — the session receipt is public, the paper track record is 2-for-2, and every scanner signal discloses real fees. Receipts over claims: spreadradar.ailabs.it.com (full note: ailabs.it.com/notes/)

---

## Story 1 (2026-12-21, now secondary context): "We armed a real-money arbitrage bot for 67 minutes. It traded nothing — on purpose."

> ✅ **PUBLISHED 2026-12-23 ~7:00 PM PT by the executor session** (SEO/content-cadence pass on the operator's "what can you do in the meantime — seo?") — note live at `https://ailabs.it.com/notes/armed-67-minutes-zero-trades.html` (index card added, sitemap entry, two-way cross-link with Story 0); X thread posted from @ailabsitx, ids `2135926400603590737` → `2135926431163314548`. **Calder: do NOT repost Story 1** — reference/link it.

**Angle:** everyone publishing arb content shows backtests or cherry-picked wins. We publish a live, armed, real-money session where the correct outcome was *no trade* — and the receipts to prove why.

### Note draft (for ailabs.it.com/notes/)

Title: **I armed a cross-exchange arbitrage bot with real money for 67 minutes. It refused to trade.**

Today at 12:45 PM PT I started a live trading session across Kalshi and Polymarket US — both CFTC-regulated US exchanges — with a bot that watches every strike of the day's Bitcoin options ladder and fires simultaneous IOC orders when a gap opens. Real accounts: $10.47 on Kalshi, $9.05 on Polymarket US. One attempt authorized. Hard caps: $5 per leg, $15 daily-loss breaker, automatic unwind of any stranded leg.

For 67 minutes it consumed 974,979 order-book updates (~240 per second) across 39 BTC strikes.

It placed zero orders.

This is the session working as designed. During the window the books flashed gross dislocations of 1–5% near the money eleven times — enough to look like free money on a dashboard. Every single one died on at least one of three gates before an order could fire:

1. **Depth.** The quoted price existed for fewer contracts than the minimum viable clip.
2. **Worst-case net at actual fees.** Polymarket US's advertised API promo fee (Θ=0.02085) is not what the exchange charges at match — a real $0.90 test order of mine settled at the full standard rate (Θ=0.0695, $0.0512 collected). The planner prices every plan at the rate that actually clears, so thin edges that look tradeable under the promo math don't survive the real one.
3. **Freshness.** A quote older than the window's own lifetime is a mirage. Stale books are dropped, not traded.

At 1:56 PM the session self-stopped when the ladder expired (exit 0). Reconciliation to the cent: both balances exactly unchanged, zero residual orders, zero fills.

**Why publish a no-trade?** Because the failure modes are the product. A backtest can't tell you the gaps last 1–130 milliseconds; a live receipt can. A marketing page won't tell you the promo fee is credit-later if ever; a fill record does. Every scanner signal we publish, every settled paper trade, every session log — receipts over claims:

- Live paper broker (public): 2 settled trades, 2 wins, +$4.06 on $1,000 — scorecard at spreadradar.ailabs.it.com/scorecard.json
- Scanner receipts: 100+ timestamped, fee-disclosed signals at spreadradar.ailabs.it.com
- Method: 71,483-tick sub-second study (median arb window: 4.1 seconds; 60% gone in 5)

Tomorrow the ladder rolls and the session runs again. One day a gap will survive all three gates, and that trade will be receipted the same way as today's no-trade.

### X thread draft (post as ONE thread — the v0.68 lesson: burst duplicates get 0 impressions)

1. Today I armed a real-money cross-exchange arbitrage bot (Kalshi × Polymarket US, both CFTC-regulated) for 67 minutes across 39 Bitcoin strikes. 974,979 order-book updates. It placed zero orders. This is the story of why that's a win. 🧵
2. The books flashed 1–5% dislocations near the money. Every one died on a gate before an order could fire: depth too thin for a minimum clip, or the edge didn't survive the fee rate the exchange *actually charges at match* — which our own $0.90 test order proved is the standard rate, not the advertised promo.
3. A backtest can't tell you gaps last 1–130 ms. A live receipt can. Session log: balances reconciled to the cent, zero residual orders, clean self-stop at expiry.
4. Receipts over claims: 100+ timestamped scanner signals (fee-disclosed), a 2-for-2 public paper track record, and the 71k-tick study showing median windows of 4.1s. All public: spreadradar.ailabs.it.com
5. Tomorrow the ladder rolls again. One day a gap survives all three gates — and that trade gets receipted exactly like today's no-trade. (Full note: ailabs.it.com/notes/)

---

## Story 2 (shorter, standalone — strong HN/quant-crowd candidate)

**Title: Polymarket US's API promo fee isn't what you pay at match**

We placed one small real order (5 contracts, $0.90) through the Polymarket US API under their advertised "API promo" taker profile (effective Θ=0.02085). At match the exchange collected the full standard rate (Θ=0.0695 → $0.0512). The promo is a rebate-credit-later program whose table starts at $250k of 30-day volume — the fee you *pay* is standard. We've re-priced our scanner thresholds, planner, alerts, and public receipts to the honest rate, with the fill record linked. If you're building against their fee sheet: verify at match, not at signup.

---

## Story 4 (2026-12-24): "Our arbitrage bot got filled today. Four times. It lost 50 cents — and every cent is receipted."

> ✅ **PUBLISHED 2026-12-24 ~2:45 PM PT by the executor session (standing mandate — first real fills)** — note live at `https://ailabs.it.com/notes/first-real-fills-50-cents-of-tuition.html` (index card + sitemap); X thread from @ailabsitx ids `2136321393281441952` → `2136321423010578903` (5 tweets). **Calder: do NOT repost — reference/link it.**

**Angle:** the first real venue fills in project history — 4 one-leg Kalshi fills on the 4pm ET hourly ladder, auto-unwound by design, −$0.5038 session P&L reconciled to $0.0002 across three independent records (8 fills + fees / session ledger / exchange balance). The tuition: $0.70 of the loss was venue fees + unwind crossings — the two-legged fill is the only profitable shape. Receipts over claims, including losses. Full receipts: `docs/handoffs/2026-12-24-first-real-fills.md`.

---

## Story 3 (Show HN — **STRATEGY PIVOTED 2026-12-29: danaszova penalty box, calderbuilds slow-burn**)

**What happened 2026-12-29:** danaszova posted the Show HN (story 51111058, live, score 2) but the first comment was auto-killed — **5/5 dead comments** on that account. Operator decision: no mod chase on danaszova; the live post is left untouched (no delete/repost/comments — touching it further reads spammy). **New vehicle: `calderbuilds`, aging account, slow-burn plan** (registered 2026-12-29, email calder@ailabs.it.com, about: "Market-infrastructure engineer. Building in public, receipts over claims.").

**Slow-burn plan (operator-approved):** Weeks 1–2: lurk, 3–5 substantive comments/week max on front-page threads in our zones (prediction markets, market microstructure, crypto infra, cloud, others' Show HNs — the mcelia-reply voice; shrug at early ghosts). Weeks 3–4: if comments survive, ONE non-promotional technical submission (fee-honesty note or staleness measurement, framed as technical content). Month 2: Show HN the SpreadRadar repo with the receipts package once the account has age + karma. **Hard rule: self-promotion ≤10% of activity.** The full 4/4 receipts package below stays queued for that month-2 Show HN — every week the trader banks trades, the story gets stronger. danaszova stays dormant (its live post may sink or self-revive; no further action).

**The queued month-2 package (UPDATED 2026-12-29 with 4/4 receipts):**

**URL:** `https://github.com/ai-studio-labs/spreadradar` (public, 200; old `danaszova/spreadradar` path 301-redirects to it).

**Title (DECIDED):** `Show HN: SpreadRadar – the scanner found a real spread and traded it itself` (76)

**First comment (post immediately after submitting — receipt-filled 2026-12-26):**

> I built SpreadRadar to answer one question: do Kalshi and Polymarket US — two CFTC-regulated exchanges trading the same events — actually diverge enough to arbitrage, and can a small bot do it with real money, automatically, with every step receipt-backed?
>
> It did — four times in one evening. The bot bought both sides of the same Bitcoin contracts on both venues for 95¢ of a guaranteed dollar and let them settle. Four trades, four settlements, every one reconciled to the cent against both venues' own records (order IDs in the receipts). Cumulative: +$0.7002.
>
> The trick that made it work: it stopped racing. Taker-vs-taker, the gap closes in milliseconds and one leg strands (four days earlier it lost 50¢ that way, mostly fees). Now it fills one leg as a taker and rests the completing quote as a maker — zero fees — and if the dislocation is real, someone hits the quote. First time, they did 5.4 seconds later.
>
> Where it stands:
> - The scanner watches the BTC ladders on both venues (~1M order-book updates per session) and alerts only on spreads that survive the fees the venues actually charge at match (we proved with a real test order that PM US collects the standard rate, not the advertised promo).
> - The trader is a scheduled Fargate task running continuous hourly windows; it auto-discovers ladders, fires when a spread survives the gates (depth, worst-case net, freshness), and receipts everything to an append-only ledger mirrored to S3.
> - Honest state: 4 hedged two-legged trades settled (+$0.7002 cumulative), plus several one-leg fills auto-unwound at small bounded losses — the worst day was −$0.52 and every cent of it is receipted. Proof stage complete; capital stepped $5 → $10 per leg on the evidence, hard caps and automatic unwind intact, everything reconciled to the cent. Full writeup: ailabs.it.com/notes/proof-stage-complete-four-for-four.html
>
> Repo has the scanner, the executor, the reconciliation scripts, and the receipt format. Happy to dig into the execution mechanics.

**Timing rule:** weekday 7–9 AM PT, Tue–Thu best. **DECIDED 2026-12-26 (trigger fired): first two-legged fill landed Dec 26 6:58 PM PT** — post the receipt-filled package the next weekday morning 7–9 AM PT. **MISSED: Mon 12/28 + Tue 12/29 morning windows both passed (operator availability); package UPDATED 2026-12-29 with the 4/4 proof-stage receipts above. Next fire: Wednesday 2026-12-30, 7–9 AM PT.** **Posting itself is manual** (HN has no API): operator submits + posts the first comment from the `danaszova` account.

---

## Publishing checklist (Calder)

- [ ] **Story 0 first** — convert to the notes HTML template (monospace dark theme, JSON-LD Article schema, sitemap entry) — mirror subsecond-arbitrage-nba-order-books.html; post the X thread as ONE thread from @ailabsitx
- [ ] Story 1 becomes follow-up context (link it inside Story 0's note as "the day before")
- [ ] Post the X thread as one thread from @ailabsitx; reply to it (don't post bursts) for follow-ups
- [ ] Story 2 can fold into Story 0/1's note as a section OR stand alone on a slow day — it ages well
- [ ] Ops note: the alerter posted ~12 near-identical BTC-strike settlement recaps in 3s on 2026-12-22 (per-strike gameKeys bypass the v0.68 per-game recap dedupe) — expect ~0 impressions on all but the first; a ladder-aware recap grouping is worth an alerter-lane fix
- [ ] Receipts-site FAQ: add "What happened in the first live session?" → link the note
- [ ] Anti-spam: max 1 thread today; no near-identical follow-ups (v0.68 data: first post 484 impressions, burst posts 0)

## Parked / channel verdicts (updated 2026-12-21 evening)

- ~~IndieHackers~~ **BLOCKED — do not pursue.** The submission flow requires Google login; a personal Google account would link the Calder persona to the operator's real identity (hard privacy rule). A persona Google account on `calder@ailabs.it.com` is possible in principle but Google commonly demands a phone number, which links the same way. Verdict: walk away, like Reddit.
- **Recommended substitutes for the same maker/builder audience (no identity risk):**
  1. **dev.to / Hashnode** — GitHub login works with the `calderbuilds` account; markdown-native; the build-in-public + receipts-over-claims story fits perfectly. First choice.
     - **STATUS 2026-12-23 (executor session):** `dev.to/calderbuilds` returns **404 — the account was never created** (the Dec 17 note was a plan, not a done deal). No API key exists anywhere. **Unblock path (operator, ~10 min, one-time):** (a) in the Calder browser profile, dev.to → "Sign up with GitHub" with the `calderbuilds` GitHub account; (b) Settings → Extensions → copy the API key; (c) stash it: `AWS_PROFILE=personal aws secretsmanager create-secret --name spreadradar/devto-api --secret-string '{"apiKey":"<key>"}'`. Then the executor session publishes via `scripts/publish-devto.ts` (draft-first by default; `--yes` to go live; max 4 tags; canonical_url set to the ailabs note). **Drafts READY:** `docs/promo/devto/story0-first-live-attempt.md` (lead) + `docs/promo/devto/story1-armed-67-minutes-zero-trades.md`. Sequence when unblocked: publish Story 0 first (draft → verify → live), Story 1 a day later.
  2. **Mirror.xyz** — wallet-based (fresh wallet = pseudonymous by design); crypto-native audience, ideal for the BTC-ladder/fee-honesty content. Cross-post notes articles.
  3. **Substack on `calder@ailabs.it.com`** — email login, fits a receipts-weekly cadence if wanted (long game, optional).
- Show HN **UNBLOCKED 2026-12-23** (account age passed the gate — Dec 9 + Dec 11 submissions went live; see Story 3 package above for title/first-comment/timing; comments still ghost) — but both prior submissions scored 1 (dead-hours timing); X + notes-site cadence stay primary.
- **Reach study (executor session, 2026-12-23, from public_metrics on every account tweet):** raw bot scanner alerts sit at 0–3 impressions. The only two outliers — Dec 16 (1,273👁, NBA sports alert, quote_count 1) and Dec 13 (1,229👁, the "Polymarket isn't fee-free anymore" educational thread, quote+reply) — share a shape: **educational/contrarian hooks and sports keywords reach ~600× further than raw alerts, and both outliers were quoted by another account**. Calder: lead with educational angles; raw alerts are receipt furniture, not reach content.
- macro-scorecard.json is 404 — fix in the macro lane so a promoted link never 404s.
