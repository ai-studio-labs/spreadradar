# FROZEN: legacy Fed test position on PM US (2026-12-27)

**STATUS: DO NOT TRADE. Hands-off until venue accounting is understood or the position expires (Jan 27 2027 FOMC).**

What happened, receipt-backed:
- Legacy position: short 5 NO on `rdc-usfed-fomc-2027-01-27-hike25` (Dec 13–20 manual test
  trades, pre-bot; basis $0.95).
- 2026-12-27 ~13:25 PT: operator's app tap intended as BUY-to-close **executed as a SELL** —
  short doubled to −10.08 (proceeds +$4.43, venue: qtySold 10.08, updateTime 21:25Z).
- 2026-12-27 13:32 PT: executor session placed an operator-authorized close via API
  (`ORDER_INTENT_BUY_SHORT`, YES-side 0.80 = NO ≤20¢, IOC, qty 10.08 — shape mirrors the bot's
  proven NO-buy orders). Venue: ORDER_STATE_FILLED, avgPx 0.88 YES (= NO 0.12), buying power
  −$1.28 (exactly 10.08 × 0.127 + fee — the buy executed), cash +$8.80, margin $10.08 → $20.16,
  position endpoint reports −20.16 short. **Position, cash, and buying-power effects do not
  reconcile under any model we have.**
- Read-only previews show BUY_SHORT ⇒ `side: SELL / action: BUY`, SELL_SHORT ⇒ `side: BUY /
  action: SELL` on this venue — yet the bot's 40+ BUY_SHORT arb legs produced long-NO positions
  on other markets with identical order shapes. This market/position behaves differently and we
  do not know why.

State at freeze (venue fields): currentBalance $33.61 · buyingPower $13.45 · marginRequirement
$20.16 · netPositionDecimal −20.16 NO @ costPerShare 0.135.

Rules:
1. No orders of any kind against this market or position — not from the app, not from scripts,
   not from agents. No exceptions without operator + receipts both in hand.
2. If it is left to expire: NO wins (no 25bp hike Jan 27) → account owes ~$20.16 minus the
   ~$14.2 total sale proceeds (net ≈ −$6); NO loses (hike) → keep the proceeds (net ≈ +$14).
   Market prices P(no hike) ≈ 12–15%.
3. The bot's arb order paths are UNAFFECTED — their shapes are proven by dozens of receipts on
   crypto markets. This freeze is specific to this legacy manual position/market.
4. Executor session defect recorded: hand-rolling an order outside the bot's tested paths
   caused a second unintended doubling. One-off scripts that place orders are banned; the
   preview endpoint (scripts/pm-us-preview-fed.ts) is the only sanctioned diagnostic.
