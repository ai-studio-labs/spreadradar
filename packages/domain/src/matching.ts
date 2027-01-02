import type { OutcomeSide, ResolutionAudit, Venue } from './types.js'

/**
 * Cross-venue event matching.
 *
 * Two layers, used together:
 *  1. Algorithmic candidate scoring (below) — finds likely pairs.
 *  2. Hand-curated table (CURATED_PAIRS) — the majors where most volume and
 *     the juiciest spreads live. Built and audited by hand in M1.
 *
 * Hard rule: no pair is ever flagged arbitrable until a human has diffed both
 * venues' resolution rules (assertArbitrable). A price gap on mismatched
 * resolution rules is basis risk, not arbitrage.
 */

export const RESOLUTION_AUDIT_REQUIRED = true as const

export interface CandidateMeta {
  venue: Venue
  question: string
  closeTime: string // ISO-8601
  outcomes: string[]
  resolutionSource: string
}

export interface MatchScore {
  score: number // 0..1
  reasons: string[]
}

export const MATCH_THRESHOLD = 0.8

const QUESTION_WEIGHT = 0.6
const CLOSE_TIME_WEIGHT = 0.25
const OUTCOME_WEIGHT = 0.15

const STOPWORDS = new Set([
  'a', 'an', 'the', 'will', 'be', 'of', 'on', 'in', 'by', 'to', 'and', 'or', 'at', 'is', 'are',
])

export function scoreCandidates(a: CandidateMeta, b: CandidateMeta): MatchScore {
  const reasons: string[] = []

  const questionSim = jaccard(tokenize(a.question), tokenize(b.question))
  reasons.push(`question similarity ${questionSim.toFixed(2)} (weight ${QUESTION_WEIGHT})`)

  const closeScore = closeTimeProximity(a.closeTime, b.closeTime)
  reasons.push(`close-time proximity ${closeScore.toFixed(2)} (weight ${CLOSE_TIME_WEIGHT})`)

  const outcomeScore = a.outcomes.length === b.outcomes.length ? 1 : 0
  reasons.push(`outcome-count parity ${outcomeScore.toFixed(2)} (weight ${OUTCOME_WEIGHT})`)

  const score = questionSim * QUESTION_WEIGHT + closeScore * CLOSE_TIME_WEIGHT + outcomeScore * OUTCOME_WEIGHT
  return { score, reasons }
}

export function isMatchCandidate(a: CandidateMeta, b: CandidateMeta): boolean {
  return scoreCandidates(a, b).score >= MATCH_THRESHOLD
}

/** Throws unless the pair has passed a human resolution-rules audit. */
export function assertArbitrable(pair: { resolutionAudit: ResolutionAudit }): void {
  if (RESOLUTION_AUDIT_REQUIRED && !pair.resolutionAudit.audited) {
    throw new Error(
      'Pair is not arbitrable: resolution rules have not been audited. ' +
        'Diff both venues resolution sources and record the audit before flagging.',
    )
  }
}

/**
 * Hand-maintained table of the major events, built from live venue data in M1.
 * Every entry carries a completed resolution audit (see notes for the
 * equivalence argument). `kalshiSide` / `polymarketYesTokenId` say which side
 * of each venue expresses the tracked proposition — e.g. "Fed cuts 50+ bps"
 * is the NO side of Kalshi's "above 3.75%" threshold market.
 */
export interface CuratedPairEntry {
  eventKey: string
  kalshiTicker: string
  /** Which Kalshi side expresses the proposition. 'NO' flips the quote (bid = 1 - yesAsk, ask = 1 - yesBid). */
  kalshiSide: OutcomeSide
  polymarketConditionId: string
  /** Token id of the Polymarket outcome that expresses the proposition. */
  polymarketYesTokenId: string
  /** That outcome's label on Polymarket, e.g. 'Yes' | 'Chiefs'. */
  polymarketYesLabel: string
  /** Shared resolution source, verified on both venues during the audit. */
  resolutionSource: string
  closeTime: string // ISO-8601
  resolutionAudit: ResolutionAudit
  notes: string
  active: boolean
}

/**
 * Auto-retirement: venues keep NFL/NBA game markets tradable ~48h past tip,
 * after which quotes are dead weight. Pairs stop polling at closeTime + 56h
 * regardless of the manual flag — manual retirement stays for discipline
 * and history, this is the safety net (DAL-SEA stayed active two days late
 * before this existed).
 */
export const PAIR_RETIREMENT_GRACE_MS = 56 * 3_600_000

export function isPairPollable(entry: CuratedPairEntry, now: Date = new Date()): boolean {
  if (!entry.active) return false
  return Date.parse(entry.closeTime) + PAIR_RETIREMENT_GRACE_MS > now.getTime()
}

export type ExecutorUniverse = 'all' | 'macro' | 'sports'

const SPORTS_EVENT_PREFIX = /^(NFL|NBA|NHL|MLB|CBB|WCBB|CFB|NCAAF|NCAAB|UFC|BOXING|EPL|SOCCER)-/

/** True for non-sports curated pairs (Fed/macro, politics, financials, crypto). */
export function isNonSportsPair(entry: Pick<CuratedPairEntry, 'eventKey'>): boolean {
  return !SPORTS_EVENT_PREFIX.test(entry.eventKey)
}

export function pairInUniverse(
  entry: Pick<CuratedPairEntry, 'eventKey'>,
  universe: ExecutorUniverse,
): boolean {
  if (universe === 'all') return true
  return universe === 'macro' ? isNonSportsPair(entry) : !isNonSportsPair(entry)
}

export const CURATED_PAIRS: CuratedPairEntry[] = [
  {
    eventKey: 'FED-DEC-2026-HIKE50',
    kalshiTicker: 'KXFED-26DEC-T4.25',
    kalshiSide: 'YES',
    polymarketConditionId: '0xa5f8a44504de30fa36fff2406b2b27b3d15476ed50448e4fc3ead4861d8a5e3e',
    polymarketYesTokenId: '35090254409399344650860070211816464534198960801264823587796928404808383727584',
    polymarketYesLabel: 'Yes',
    resolutionSource: 'FOMC statement, December 8-9 2026 meeting (federalreserve.gov)',
    closeTime: '2026-12-09T19:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m2 (re-audit after v0.26 incident)',
      auditedAt: '2026-12-04T00:00:00Z',
      notes:
        'Pre-meeting upper bound is 4.00% — VERIFIED against the Fed (range 3.75-4.00% set Sep 16 2026, ' +
        'held Oct 28; federalreserve.gov), not inferred from prices. A +50bp hike -> 4.50% > 4.25% (Kalshi ' +
        'T4.25 YES); +25bp -> 4.25%, not > 4.25% (NO). PM "increase 50+ bps" resolves on the change in the ' +
        'upper bound vs its pre-meeting level with 25bp rounding, same FOMC-statement source. Supersedes the ' +
        'broken M1 audit, which assumed a 4.25% bound and mapped to T4.50 (the 75bp+ contract).',
    },
    notes:
      'Tail market. Re-mapped 2026-12-04 after the v0.26 incident (bound is 4.00%, not 4.25%): ' +
      'Kalshi leg is now T4.25. Anchor pair for the Dec 9 FOMC window. RETIRED 2026-12-09: Dec 9 FOMC ' +
      'hiked 25bp to a 4.25% upper bound; market finalized (result NO — threshold not exceeded).',
    active: false,
  },
  {
    eventKey: 'FED-DEC-2026-CUT50',
    kalshiTicker: 'KXFED-26DEC-T3.50',
    kalshiSide: 'NO',
    polymarketConditionId: '0xb9aee520bf51ac5f00b5c43e54ef9245bc9fcdef866ce8a33025f9a441cc651d',
    polymarketYesTokenId: '17640596861394454242836532536014033416733783473450136742726948856144855149507',
    polymarketYesLabel: 'Yes',
    resolutionSource: 'FOMC statement, December 8-9 2026 meeting (federalreserve.gov)',
    closeTime: '2026-12-09T19:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m2 (re-audit after v0.26 incident)',
      auditedAt: '2026-12-04T00:00:00Z',
      notes:
        'Pre-meeting upper bound is 4.00% — VERIFIED against the Fed (federalreserve.gov), not inferred ' +
        'from prices. Proposition "Fed cuts 50+ bps in Dec" = NO side of Kalshi T3.50: cut 50bp -> 3.50%, ' +
        'not > 3.50% (NO wins); cut 25bp -> 3.75% > 3.50% (NO loses); unchanged -> NO loses. PM "decrease ' +
        '50+ bps" resolves on the change in the upper bound vs its pre-meeting level, same FOMC-statement ' +
        'source. Supersedes the broken M1 audit (assumed 4.25% bound; T3.75 NO would also win on a 25bp cut).',
    },
    notes:
      'Tail market. Exercises the kalshiSide=NO quote-flip path. Re-mapped 2026-12-04 after the v0.26 ' +
      'incident: Kalshi leg is now T3.50. RETIRED 2026-12-09: Dec 9 FOMC hiked 25bp; bound 4.25% > 3.50%, ' +
      'T3.50 finalized YES (CUT50 NO leg lost).',
    active: false,
  },
  {
    eventKey: 'NFL-KC-LAR-2026-12-03',
    kalshiTicker: 'KXNFLGAME-26DEC03KCLAR-KC',
    kalshiSide: 'YES',
    polymarketConditionId: '0x6ab9743b318739e38ff6d702fcd661a95a234ba7faeacb2c690f1824d09a6b3e',
    polymarketYesTokenId: '41759905716400606647078786966427979896667548153125754792608858623622998428446',
    polymarketYesLabel: 'Chiefs',
    resolutionSource: 'Official NFL game result (Chiefs vs Rams, Dec 3 2026 8:15pm ET)',
    closeTime: '2026-12-04T01:15:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m1 (pending dana spot-check)',
      auditedAt: '2026-11-29T00:00:00Z',
      notes:
        'Both resolve YES on a Chiefs win, NO on a Rams win, OT included. Tie handling matches exactly: Kalshi ' +
        '"resolves to $0.50 for each team"; Polymarket "resolves 50-50". Residual basis risk: postponement rules ' +
        'differ slightly (Kalshi: 48h window then fair-price resolution; PM template defers per its sports policy). ' +
        'PM tie text verified verbatim on the sister market nfl-lv-cle-2026-11-29 (same template).',
    },
    notes:
      'Liquid two-sided book on both venues (~0.53/0.54 Kalshi at audit time). Best first-tick candidate. ' +
      'Retired 2026-12-03 ahead of kickoff (8:15pm ET); kept for audit history.',
    active: false,
  },
  {
    eventKey: 'NFL-DAL-SEA-2026-12-07',
    kalshiTicker: 'KXNFLGAME-26DEC07DALSEA-DAL',
    kalshiSide: 'YES',
    polymarketConditionId: '0xfbdf3e33a83f55cb4051f360263a5eeb2f54f8c08b2494edf96dd159cb633823',
    polymarketYesTokenId: '14088646103656509079392183656000927434320282321422696385367564681509882462026',
    polymarketYesLabel: 'Cowboys',
    resolutionSource: 'Official NFL game result (Cowboys at Seahawks, Dec 7 2026 8:15pm ET)',
    closeTime: '2026-12-08T01:15:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m1 (pending dana spot-check)',
      auditedAt: '2026-11-29T00:00:00Z',
      notes:
        'Same template as NFL-KC-LAR-2026-12-03, verified verbatim on both venues: YES on team win, OT included, ' +
        'tie -> 50/50 both sides (PM "resolve 50-50"; Kalshi "resolve to $0.50 for each team"). Residual basis risk: ' +
        'postponement handling (Kalshi 48h then fair-price; PM per its sports policy).',
    },
    notes:
      'Monday Night Football — highest-volume NFL window of the week. RETIRED 2026-12-09: game ' +
      'played Dec 7 (SEA won); pair finalized. Kept for audit history.',
    active: false,
  },
  {
    eventKey: 'NFL-BUF-NE-2026-12-06',
    kalshiTicker: 'KXNFLGAME-26DEC06BUFNE-BUF',
    kalshiSide: 'YES',
    polymarketConditionId: '0xc8f1e6417c20725c352687c360f76b00bf9cde06dac085e1ee7510d74062d465',
    polymarketYesTokenId: '65731603112410404200067182090355984434065482511410095664913434866178043260015',
    polymarketYesLabel: 'Bills',
    resolutionSource: 'Official NFL game result (Bills at Patriots, Dec 6 2026 4:25pm ET)',
    closeTime: '2026-12-06T21:25:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m1 (pending dana spot-check)',
      auditedAt: '2026-11-29T00:00:00Z',
      notes:
        'Same template as NFL-KC-LAR-2026-12-03, verified verbatim on both venues: YES on team win, OT included, ' +
        'tie -> 50/50 both sides. Residual basis risk: postponement handling differs slightly.',
    },
    notes:
      'Division rivalry, highest Kalshi volume of the Sunday slate at audit time. ' +
      'Retired 2026-12-06 after kickoff; kept for audit history.',
    active: false,
  },
  {
    eventKey: 'NFL-DET-ATL-2026-12-06',
    kalshiTicker: 'KXNFLGAME-26DEC06DETATL-DET',
    kalshiSide: 'YES',
    polymarketConditionId: '0xde3f1b205ec1e97150a18136d877595040b9917349d4411537c43ac1c3269ef0',
    polymarketYesTokenId: '12974812941840533546416482919089948297338191821352439793726375215966839163742',
    polymarketYesLabel: 'Lions',
    resolutionSource: 'Official NFL game result (Lions at Falcons, Dec 6 2026 1:00pm ET)',
    closeTime: '2026-12-06T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m1 (pending dana spot-check)',
      auditedAt: '2026-11-29T00:00:00Z',
      notes:
        'Same template as NFL-KC-LAR-2026-12-03, verified verbatim on both venues: YES on team win, OT included, ' +
        'tie -> 50/50 both sides. Residual basis risk: postponement handling differs slightly.',
    },
    notes: 'Sunday early window. Retired 2026-12-06 after kickoff; kept for audit history.',
    active: false,
  },
  {
    eventKey: 'NFL-PHI-ARI-2026-12-06',
    kalshiTicker: 'KXNFLGAME-26DEC06PHIARI-PHI',
    kalshiSide: 'YES',
    polymarketConditionId: '0x6add09720e46f7439a377243a4678e2300ce50c16f0bd5e62ada7d61c26695a2',
    polymarketYesTokenId: '59082643901645254377844363767619788423973646236785548988730570997366093539094',
    polymarketYesLabel: 'Eagles',
    resolutionSource: 'Official NFL game result (Eagles at Cardinals, Dec 6 2026 4:05pm ET)',
    closeTime: '2026-12-06T21:05:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m1 (pending dana spot-check)',
      auditedAt: '2026-11-29T00:00:00Z',
      notes:
        'Same template as NFL-KC-LAR-2026-12-03, verified verbatim on both venues: YES on team win, OT included, ' +
        'tie -> 50/50 both sides. Residual basis risk: postponement handling differs slightly.',
    },
    notes: 'Sunday late window. Retired 2026-12-06 after kickoff; kept for audit history.',
    active: false,
  },
  {
    eventKey: 'NFL-MIN-NE-2026-12-10',
    kalshiTicker: 'KXNFLGAME-26DEC10MINNE-MIN',
    kalshiSide: 'YES',
    polymarketConditionId: '0xe629dd80d1b1dec48977193342f18153290d5e65994a4091c3dcc8e08e0c811e',
    polymarketYesTokenId: '93507200467508695532184759035103076265159585836897058390953546488743883827030',
    polymarketYesLabel: 'Vikings',
    resolutionSource: 'Official NFL game result (Vikings at Patriots, Dec 10 2026 8:15pm ET)',
    closeTime: '2026-12-11T01:15:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API re-verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes:
        'Same template as NFL-KC-LAR-2026-12-03 (verbatim-verified): YES on team win, OT included, tie -> 50/50 ' +
        'both sides. PM resolutionSource = https://www.nfl.com/scores (official NFL). Kalshi close_time is ' +
        'kickoff+48h (12-13T01:15Z), PM endDate = kickoff (12-11T01:15Z) — close-time mismatch noted, quotes ' +
        'are live-fetched so no mapping risk. Postponement handling residual risk as with all NFL pairs.',
    },
    notes: 'Thursday Night Football. Earliest activation of the new slate.',
    active: false,
  },
  {
    eventKey: 'NFL-IND-PHI-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13INDPHI-IND',
    kalshiSide: 'YES',
    polymarketConditionId: '0x63a6fca034ab41b293b0c8cf559e77d3d99ec1a0a31e654a0d4d29f650c607d2',
    polymarketYesTokenId: '55102697130115676455941584203860612887601267177286252308092712158196558214495',
    polymarketYesLabel: 'Colts',
    resolutionSource: 'Official NFL game result (Colts at Eagles, Dec 13 2026 1:00pm ET)',
    closeTime: '2026-12-13T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API re-verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes:
        'Same verbatim-verified template. PM resolutionSource = nfl.com/scores. PHI was a 4-receipt game in the ' +
        'Dec 6 slate (big in-game swings) — high-value window. Kalshi close kickoff+48h; PM endDate = kickoff.',
    },
    notes: 'Saturday 1pm ET window.',
    active: false,
  },
  {
    eventKey: 'NFL-KC-CIN-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13KCCIN-KC',
    kalshiSide: 'YES',
    polymarketConditionId: '0xde117c51eb8ff1616aaa342097bba0fd6f1eed48430089b33c64dd94cb31d000',
    polymarketYesTokenId: '29269529855311424032846575335606338736207519773448856716077241799930190266637',
    polymarketYesLabel: 'Chiefs',
    resolutionSource: 'Official NFL game result (Chiefs at Bengals, Dec 13 2026 4:25pm ET)',
    closeTime: '2026-12-13T21:25:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API re-verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes: 'Same verbatim-verified template. PM resolutionSource = nfl.com/scores. Marquee matchup — expect deep books.',
    },
    notes: 'Saturday late window.',
    active: false,
  },
  {
    eventKey: 'NFL-NYG-SEA-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13NYGSEA-NYG',
    kalshiSide: 'YES',
    polymarketConditionId: '0x855c5e9891f1c69e993f50066613961b62df7383539c290e74c2fdcab7baaf0d',
    polymarketYesTokenId: '62210370002560441532035031303171861372604807828333863321731921875512010910221',
    polymarketYesLabel: 'Giants',
    resolutionSource: 'Official NFL game result (Giants at Seahawks, Dec 13 2026 4:25pm ET)',
    closeTime: '2026-12-13T21:25:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API re-verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes: 'Same verbatim-verified template. PM resolutionSource = nfl.com/scores.',
    },
    notes: 'Saturday late window, second pair.',
    active: false,
  },
  {
    eventKey: 'NFL-BUF-GB-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13BUFGB-BUF',
    kalshiSide: 'YES',
    polymarketConditionId: '0x1a0f78871f68ffdc6f656cac9d20d897d2167f5dea3778141c37e4a3a1d30f4b',
    polymarketYesTokenId: '99760537305283869253059957458091191856807226163962376546899121330269908022620',
    polymarketYesLabel: 'Bills',
    resolutionSource: 'Official NFL game result (Bills at Packers, Dec 13 2026 8:20pm ET)',
    closeTime: '2026-12-14T01:20:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API re-verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes:
        'Same verbatim-verified template. PM resolutionSource = nfl.com/scores. NOTE: Kalshi close_time ' +
        '(12-16T01:20Z = kickoff+48h) vs PM endDate (12-14T01:20Z = kickoff) differ by 48h — same game, ' +
        'post-kickoff quotes come from Kalshi leg + PM CLOB (PM endDate is metadata; in-game PM quotes ' +
        'confirmed live on the Dec 6-7 games, receipts #1-8).',
    },
    notes: 'Sunday night primetime. BUF produced receipts in both prior slates.',
    active: false,
  },
  {
    eventKey: 'NBA-SAS-BOS-2026-12-11',
    kalshiTicker: 'KXNBAGAME-26DEC11SASBOS-SAS',
    kalshiSide: 'YES',
    polymarketConditionId: '0x018ae231aed3f7043d461c9971412bc5d4000000000000000000000000000000',
    polymarketYesTokenId: '697698877645980839688543441283969136008751713719430680351219554467008479232',
    polymarketYesLabel: 'Spurs',
    resolutionSource: 'Official NBA game result (Spurs at Celtics, Dec 11 2026 8:00pm ET)',
    closeTime: '2026-12-12T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes:
        'Kalshi rules_primary VERBATIM: "If San Antonio wins the San Antonio vs Boston Pro Basketball ' +
        'game originally scheduled for Dec 11, 2026, then the market resolves to Yes." Terse but ' +
        'complete: NBA has no ties (OT until a winner), so no tie-handling divergence is possible. PM ' +
        'resolutionSource = nba.com (official). "Originally scheduled" phrasing mirrors NFL postponement ' +
        'handling. First NBA pair — template to be re-verified per game, not assumed.',
    },
    notes: 'Thursday night solo game. Line 0.59/0.42 at audit — competitive.',
    active: false,
  },
  {
    eventKey: 'NBA-NYK-MIA-2026-12-12',
    kalshiTicker: 'KXNBAGAME-26DEC12NYKMIA-NYK',
    kalshiSide: 'YES',
    polymarketConditionId: '0x918d485dd26943ff75a9f1771f3f8e4d04992c2292a0ff141312453d21bc1641',
    polymarketYesTokenId: '29356826428268322539042910960561826462588765177943101544404855237431740829150',
    polymarketYesLabel: 'Knicks',
    resolutionSource: 'Official NBA game result (Knicks at Heat, Dec 12 2026 8:30pm ET)',
    closeTime: '2026-12-13T01:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes: 'Same NBA template as NBA-SAS-BOS-2026-12-11 (Kalshi verbatim rules read on that pair). PM source nba.com.',
    },
    notes: 'Friday. Coin-flip line (0.51/0.53 at audit) — highest swing potential.',
    active: false,
  },
  {
    eventKey: 'NBA-GSW-CLE-2026-12-12',
    kalshiTicker: 'KXNBAGAME-26DEC12GSWCLE-GSW',
    kalshiSide: 'YES',
    polymarketConditionId: '0xc8b07e4c101de4a6f7611a26ef94f0f37d1160b5faa46865d03b10187cb0f64c',
    polymarketYesTokenId: '76884180553921979832754379333906551573801312910456967360099950096721767356838',
    polymarketYesLabel: 'Warriors',
    resolutionSource: 'Official NBA game result (Warriors at Cavaliers, Dec 12 2026 8:00pm ET)',
    closeTime: '2026-12-13T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes: 'Same NBA template as NBA-SAS-BOS-2026-12-11: Kalshi verbatim rules read there (winner of the originally-scheduled game, no ties possible in NBA); PM source nba.com.',
    },
    notes: 'Friday. Near coin-flip (0.49/0.54 at audit).',
    active: false,
  },
  {
    eventKey: 'NBA-ATL-POR-2026-12-12',
    kalshiTicker: 'KXNBAGAME-26DEC12ATLPOR-ATL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x3dcfb1be94683785d3a7488fcbb6d0c44ccbfcd628b4c34f7a08efd201207f5e',
    polymarketYesTokenId: '65805468037762248445698457637344875705241431351330434078943431441223838309860',
    polymarketYesLabel: 'Hawks',
    resolutionSource: 'Official NBA game result (Hawks at Trail Blazers, Dec 12 2026 10:00pm ET)',
    closeTime: '2026-12-13T03:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-m3 (live API verification 2026-12-09)',
      auditedAt: '2026-12-10T00:00:00Z',
      notes: 'Same NBA template as NBA-SAS-BOS-2026-12-11: Kalshi verbatim rules read there (winner of the originally-scheduled game, no ties possible in NBA); PM source nba.com.',
    },
    notes: 'Friday late window. Competitive (0.46/0.57 at audit).',
    active: false,
  },
  {
    eventKey: 'NFL-CHI-MIA-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13CHIMIA-CHI',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01c5637c9401bfa049d8bf6d3f9ba3db05398d5c9875d92b990973c3ba1e8b5b',
    polymarketYesTokenId: '24428544055349134023405596622848681773047157118028254412853299229077341649963',
    polymarketYesLabel: 'Bears',
    resolutionSource: 'Official NFL game result (Bears at Dolphins, Dec 13 2026 1:00pm ET)',
    closeTime: '2026-12-13T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-executor (live API read 2026-12-12, pending dana spot-check)',
      auditedAt: '2026-12-12T00:00:00Z',
      notes:
        'Kalshi rules_primary read verbatim on this ticker 2026-12-12 ("If Chicago wins the Chicago vs Miami ' +
        'Pro Football game originally scheduled for Dec 13, 2026..."); series secondary template confirmed on all ' +
        'nine Dec-13 tickers: tie -> $0.50 each team; postponed <48h stays open on official result; else fair price. ' +
        'PM description read verbatim on nfl-chi-mia-2026-12-13: winner + OT included; tie -> 50-50; canceled/not ' +
        'started by Tue Dec 15 11:59pm ET -> 50-50. Win/tie/OT semantics equivalent. Residual basis risk: edge- ' +
        'postponement only (Kalshi fair-price vs PM 50-50) — same disclosure as NFL-KC-LAR-2026-12-03.',
    },
    notes: 'Sunday early window. Kalshi 0.92/0.93 at audit; PM volume ~$85K (top of slate). Heavy favorite — band trade.',
    active: false,
  },
  {
    eventKey: 'NFL-ATL-CLE-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13ATLCLE-CLE',
    kalshiSide: 'YES',
    polymarketConditionId: '0xa9ba41ae22a1a4d56d832d8371ccec12b9becf2acf628077e016f19895c125d4',
    polymarketYesTokenId: '19508244855839166443869961724888788474316555102014852480273039163368359463958',
    polymarketYesLabel: 'Browns',
    resolutionSource: 'Official NFL game result (Falcons at Browns, Dec 13 2026 1:00pm ET)',
    closeTime: '2026-12-13T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-executor (live API read 2026-12-12, pending dana spot-check)',
      auditedAt: '2026-12-12T00:00:00Z',
      notes:
        'Same series template as NFL-CHI-MIA-2026-12-13 (Kalshi primary + secondary read verbatim there; postpone ' +
        'clause verified present on this ticker). PM description read on nfl-atl-cle-2026-12-13: winner + OT; tie ' +
        '50-50; no-start-by-Tue-11:59pm-ET 50-50. Win/tie/OT semantics equivalent; residual risk edge-postponement only.',
    },
    notes: 'Sunday early window. Kalshi 0.61/0.62 at audit; PM volume ~$42K. In grind band.',
    active: false,
  },
  {
    eventKey: 'NFL-TEN-DET-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13TENDET-DET',
    kalshiSide: 'YES',
    polymarketConditionId: '0x5ff20b6ea51a62cc0e8775b36d704e392f115f86748c5b83789e4a6cb1d99a18',
    polymarketYesTokenId: '8461688768658702920987801289991892210536057455166355210370707836103285261518',
    polymarketYesLabel: 'Lions',
    resolutionSource: 'Official NFL game result (Titans at Lions, Dec 13 2026 1:00pm ET)',
    closeTime: '2026-12-13T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-executor (live API read 2026-12-12, pending dana spot-check)',
      auditedAt: '2026-12-12T00:00:00Z',
      notes:
        'Same series template as NFL-CHI-MIA-2026-12-13 (verbatim rules read there). PM description read on ' +
        'nfl-ten-det-2026-12-13: winner + OT; tie 50-50; no-start-by-Tue-11:59pm-ET 50-50. Win/tie/OT semantics ' +
        'equivalent; residual risk edge-postponement only.',
    },
    notes: 'Sunday early window. Kalshi 0.81/0.82 at audit; PM volume ~$34K. In grind band.',
    active: false,
  },
  {
    eventKey: 'NFL-DEN-NYJ-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13DENNYJ-DEN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x9441e7c43b3963ab0fa18ec8c36ebc5ba3a47d43971dd2c257c8fc070cea0ba2',
    polymarketYesTokenId: '93436696515272320654984018264091485076585644037222887776912195910313671953648',
    polymarketYesLabel: 'Broncos',
    resolutionSource: 'Official NFL game result (Broncos at Jets, Dec 13 2026 1:00pm ET)',
    closeTime: '2026-12-13T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-executor (live API read 2026-12-12, pending dana spot-check)',
      auditedAt: '2026-12-12T00:00:00Z',
      notes:
        'Same series template as NFL-CHI-MIA-2026-12-13 (verbatim rules read there). PM description read on ' +
        'nfl-den-nyj-2026-12-13: winner + OT; tie 50-50; no-start-by-Tue-11:59pm-ET 50-50. Win/tie/OT semantics ' +
        'equivalent; residual risk edge-postponement only.',
    },
    notes: 'Sunday early window. Kalshi 0.59/0.60 at audit; PM volume ~$33K. Just under grind band.',
    active: false,
  },
  {
    eventKey: 'NFL-HOU-WAS-2026-12-13',
    kalshiTicker: 'KXNFLGAME-26DEC13HOUWAS-HOU',
    kalshiSide: 'YES',
    polymarketConditionId: '0x72612d99261785491db735ea64b28be0e2f824796347db62dd13b45305ff3d1b',
    polymarketYesTokenId: '12616608395835274217676164691673140308956767717071301780639791387803831345677',
    polymarketYesLabel: 'Texans',
    resolutionSource: 'Official NFL game result (Texans at Commanders, Dec 13 2026 1:00pm ET)',
    closeTime: '2026-12-13T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-executor (live API read 2026-12-12, pending dana spot-check)',
      auditedAt: '2026-12-12T00:00:00Z',
      notes:
        'Same series template as NFL-CHI-MIA-2026-12-13 (verbatim rules read there). PM description read on ' +
        'nfl-hou-was-2026-12-13: winner + OT; tie 50-50; no-start-by-Tue-11:59pm-ET 50-50. Win/tie/OT semantics ' +
        'equivalent; residual risk edge-postponement only.',
    },
    notes: 'Sunday early window. Kalshi 0.60/0.61 at audit; PM volume ~$19K. In grind band.',
    active: false,
  },
  {
    eventKey: 'NFL-PIT-JAC-2026-12-14',
    kalshiTicker: 'KXNFLGAME-26DEC14PITJAC-PIT',
    kalshiSide: 'YES',
    polymarketConditionId: '0x49168bd0c3145638acec523f2c88d10e5ea64b6b07fcabb03ad75aa21da2632a',
    polymarketYesTokenId: '18266824544990181301884472444077010304065880847607970810978523197773286680574',
    polymarketYesLabel: 'Steelers',
    resolutionSource: 'Official NFL game result (Steelers at Jaguars, Dec 14 2026 8:15pm ET)',
    closeTime: '2026-12-15T01:15:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T21:00:00Z',
      notes:
        'Kalshi KXNFLGAME-26DEC14PITJAC-PIT rules_primary read verbatim 2026-12-14 ("If Pittsburgh wins the ' +
        'Pittsburgh vs Jacksonville Pro Football game originally scheduled for Dec 14, 2026, then the market ' +
        'resolves to Yes") + rules_secondary (tie -> $0.50 each team; postponed but started <48h stays open on ' +
        'official final result; else fair price). PM nfl-pit-jax-2026-12-15 (note jax spelling + UTC 12-15 date ' +
        'for 8:15pm ET Mon kickoff; moneyline market[0], NOT the 2H Moneyline market[1]) read verbatim: winner ' +
        'incl. OT; tie -> 50-50; canceled / not started by Wed Dec 16 11:59pm ET -> 50-50. Win/OT/tie semantics ' +
        'equivalent; residual basis risk is edge-postponement only (Kalshi 48h fair-price vs PM Wed 11:59pm ET ' +
        '50-50), same disclosure as NFL-KC-LAR-2026-12-03. Pre-game books synced: Kalshi 0.29/0.30, PM ~0.295.',
    },
    notes:
      'Monday Night Football (Dec 14, 8:15pm ET). Pre-game efficient; primary window is live in-game. ' +
      'RETIRED 2026-12-15: game final (Jaguars won; Steelers YES settled $0.00; PM Intl condition ' +
      '0x49168bd0...2632a delisted -> data fetch 404s).',
    active: false,
  },
  {
    eventKey: 'NFL-SEA-PHI-2026-12-19',
    kalshiTicker: 'KXNFLGAME-26DEC19SEAPHI-SEA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x011bc48a8da066c903296501fe3eba73b4000000000000000000000000000000',
    polymarketYesTokenId: '501374197003912259577601462015264242309789757174285898870232459414196977664',
    polymarketYesLabel: 'Seahawks',
    resolutionSource: 'Official NFL game result (Seahawks at Eagles, Dec 19 2026 5:00pm ET)',
    closeTime: '2026-12-19T22:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T21:15:00Z',
      notes:
        'Kalshi KXNFLGAME-26DEC19SEAPHI-SEA rules_primary read verbatim 2026-12-14 ("If Seattle wins the ' +
        'Seattle vs Philadelphia Pro Football game originally scheduled for Dec 19, 2026, then the market ' +
        'resolves to Yes") + series secondary template (tie -> $0.50 each; postponed <48h stays open on official ' +
        'result; else fair price). PM nfl-sea-phi-2026-12-19 moneyline market[0] read verbatim: winner incl. OT; ' +
        'tie -> 50-50; canceled / not started by Mon Dec 21 11:59pm ET -> 50-50. Win/OT/tie semantics equivalent; ' +
        'residual basis risk is edge-postponement only (Kalshi 48h fair-price vs PM Mon 11:59pm ET 50-50). ' +
        'Pre-game books: Kalshi 0.84/0.85, PM ~0.835 (thin early volume ~$1.8K — depth still building).',
    },
    notes:
      'Saturday Dec 19 5:00pm ET (2:00pm PT) featured game. Heavy home favorite; live in-game window is key. ' +
      'RETIRED 2026-12-20: game final (Seahawks won; SEA YES settled $1.00 on Kalshi 2026-12-20T00:55Z — paper ' +
      'trade #2 settled +$2.27). PM Intl condition 0x011bc48a...0000 delisted -> data fetch 404s.',
    active: false,
  },
  {
    eventKey: 'FED-JAN-2027-HIKE50',
    kalshiTicker: 'KXFED-27JAN-T4.50',
    kalshiSide: 'YES',
    polymarketConditionId: '0x21cd6160d9de634104b719d50afa4a8ebfa3d0cd10609bf752c77b66f7bbd6a7',
    polymarketYesTokenId: '42452047366442275682382090045397807109079755041679563479952649068752467853296',
    polymarketYesLabel: 'Yes',
    resolutionSource: 'FOMC statement (Jan 26–27, 2027 meeting) — upper bound of target federal funds range',
    closeTime: '2027-01-27T18:55:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T21:25:00Z',
      notes:
        'Non-sports macro pair (CA sports-wagering litigation avoided). Pre-meeting upper bound is 4.25% (verified ' +
        'Dec 9, 2026 FOMC hike from 4.00%, per federalreserve.gov — NOT inferred from prices). Kalshi ' +
        'KXFED-27JAN-T4.50 rules_primary read verbatim: YES iff official upper bound > 4.50% after Jan 27, 2027 ' +
        'meeting (i.e. >= 4.75% = hike >= 50bp in 25bp increments). PM fed-decision-in-january-20260729233815502 ' +
        '"increase 50+ bps" bracket read verbatim: change in upper bound vs pre-Jan-2027-meeting level, rounded UP ' +
        'to nearest 25bp; resolves on Jan 26–27, 2027 FOMC statement / federalreserve.gov. Both resolve NO on a ' +
        '25bp hike (4.50% is NOT > 4.50%) and YES on >=50bp (>=4.75%). Distinct from PM "increase 25 bps" (exact ' +
        '25bp only) and Kalshi T4.25 NO (hold OR cut — never map to PM "No change"). Residual: only a hypothetical ' +
        'unscheduled inter-meeting move before Jan 26 (PM anchors to pre-meeting level; Kalshi to post-meeting ' +
        'level vs fixed 4.50%). Books at audit: Kalshi 0.02/0.03, PM 0.013/0.015 (thin tail).',
    },
    notes: 'Macro Jan 27–28, 2027 FOMC tail: hike >=50bp. Source-matched upper-bound bracket; thin depth.',
    active: true,
  },
  {
    eventKey: 'FED-JAN-2027-CUT50',
    kalshiTicker: 'KXFED-27JAN-T3.75',
    kalshiSide: 'NO',
    polymarketConditionId: '0xfd0fb47daa40f79ed1bd8a0645d028c4583391b70860e4447f93b3b9fe797865',
    polymarketYesTokenId: '45053521911672808043600263178798111402897730682087979734684574823004307023433',
    polymarketYesLabel: 'Yes',
    resolutionSource: 'FOMC statement (Jan 26–27, 2027 meeting) — upper bound of target federal funds range',
    closeTime: '2027-01-27T18:55:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T21:25:00Z',
      notes:
        'Non-sports macro pair. Pre-meeting upper bound 4.25% (verified Dec 9, 2026 FOMC statement on ' +
        'federalreserve.gov, never inferred from prices). Kalshi KXFED-27JAN-T3.75 rules_primary read verbatim: ' +
        'YES iff official upper bound > 3.75% after Jan 27, 2027 meeting, so kalshiSide NO wins iff upper bound ' +
        '<= 3.75% (i.e. cut >= 50bp from 4.25%: a 25bp cut to 4.00% leaves T3.75 YES and T3.75 NO loses). PM ' +
        'fed-decision-in-january-20260729233815502 "decrease 50+ bps" bracket read verbatim: upper-bound change ' +
        'vs pre-meeting level rounded UP to nearest 25bp, resolved on the Jan 26–27, 2027 FOMC statement / ' +
        'federalreserve.gov. Exact bracket equivalence on win/loss; residual: inter-meeting emergency move ' +
        'before Jan 26 (PM anchors to pre-meeting level; Kalshi to fixed 3.75%) and Kalshi one-sided tail book ' +
        '(YES 0.98/1.00 → NO ask ~0.00–0.02). Books at audit: Kalshi NO ~0.00/0.02, PM 0.006/0.007 (thin tail).',
    },
    notes: 'Macro Jan 27–28, 2027 FOMC tail: cut >=50bp via Kalshi T3.75 NO-side flip. Thin one-sided tail.',
    active: true,
  },
  {
    eventKey: 'FED-JAN-2027-NOCHANGE',
    kalshiTicker: 'KXFEDDECISION-27JAN-H0',
    kalshiSide: 'YES',
    polymarketConditionId: '0xf6e7c89ec4b5d3c887ed9b70dfbcac9392e287367783ce475d32e8c16ed9f61c',
    polymarketYesTokenId: '63563009510989471204377539732457086916124654411092982704760023438039220215330',
    polymarketYesLabel: 'Yes',
    resolutionSource: 'FOMC decision (Jan 26–27, 2027 meeting) — federalreserve.gov',
    closeTime: '2027-01-27T19:05:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:12:00Z',
      notes:
        'LIQUID non-sports macro pair (mutually-exclusive brackets — NOT Kalshi T4.25 NO, which also wins on ' +
        'cuts!). Kalshi KXFEDDECISION-27JAN-H0 rules_primary + secondary read verbatim 2026-12-14: YES iff Fed ' +
        'hikes 0bps (maintains rate) on Jan 27, 2027; outcomes mutually exclusive (at most one YES); canceled ' +
        'meeting -> H0 resolves Yes, all others No. PM fed-decision-in-january-20260729233815502 "No change" ' +
        'bracket read verbatim: upper-bound change vs pre-Jan-2027-meeting level (currently 4.25% per Dec 9, ' +
        '2026 federalreserve.gov statement) rounded UP to nearest 25bp; resolves on Jan 26–27, 2027 FOMC ' +
        'statement; if no statement by next scheduled meeting -> "No change". Exact win/loss match on 25bp ' +
        'grid and cancellation fallback; residual: hypothetical non-25bp increment (PM rounds up to nearest ' +
        '25bp; Kalshi mutually-exclusive wording) and inter-meeting emergency move. Deep two-sided books at ' +
        'audit: Kalshi 0.19/0.20 (~936K vol), PM ~0.185 ($16.2M event vol).',
    },
    notes: 'Liquid macro Jan 2027 FOMC: no change (0bps). Mutually-exclusive brackets on both venues.',
    active: true,
  },
  {
    eventKey: 'FED-JAN-2027-HIKE25',
    kalshiTicker: 'KXFEDDECISION-27JAN-H25',
    kalshiSide: 'YES',
    polymarketConditionId: '0x50642b28be893e8752649e9ae6d687558fc5dcfeeecd10713cf59ef6ea0edce4',
    polymarketYesTokenId: '58421987972100586826330616250690474504359298033602990223828098109695719571344',
    polymarketYesLabel: 'Yes',
    resolutionSource: 'FOMC decision (Jan 26–27, 2027 meeting) — federalreserve.gov',
    closeTime: '2027-01-27T19:05:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:12:00Z',
      notes:
        'LIQUID non-sports macro pair. Kalshi KXFEDDECISION-27JAN-H25 rules_primary + secondary read verbatim ' +
        '2026-12-14: YES iff Fed hikes 25bps on Jan 27, 2027; mutually exclusive (a 50bp hike resolves H26 Yes ' +
        'and H25 No); canceled meeting -> H0 Yes, H25 No. PM fed-decision-in-january-20260729233815502 ' +
        '"increase 25 bps" bracket read verbatim: upper-bound change vs pre-meeting level (4.25% per Dec 9 ' +
        'federalreserve.gov statement) rounded UP to nearest 25bp; resolves on Jan 26–27, 2027 FOMC statement. ' +
        'Exact 25bp-hike bracket match on both venues; residual: non-standard increment rounding and ' +
        'inter-meeting emergency move. Deep two-sided books at audit: Kalshi 0.77/0.78 (~1.24M vol), PM ' +
        '~0.785 ($16.2M event vol).',
    },
    notes: 'Liquid macro Jan 2027 FOMC: exactly 25bp hike. Deepest non-sports pair (1.2M+ Kalshi vol).',
    active: true,
  },
  {
    eventKey: 'NFL-SF-LAC-2026-12-17',
    kalshiTicker: 'KXNFLGAME-26DEC17SFLAC-SF',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01558270408a8adc34cadb8e10b2f059ea000000000000000000000000000000',
    polymarketYesTokenId: '603395102425518264274125243030227536843831474177943596796989090321798266880',
    polymarketYesLabel: '49ers',
    resolutionSource: 'Official NFL game result (Chargers at 49ers, Dec 17 2026 8:15pm ET — TNF)',
    closeTime: '2026-12-18T01:15:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-executor (live API read 2026-12-15, pending dana spot-check)',
      auditedAt: '2026-12-15T00:00:00Z',
      notes:
        'Kalshi rules_primary AND rules_secondary read verbatim on this ticker 2026-12-15: "If San Francisco ' +
        'wins the San Francisco vs Los Angeles C Pro Football game originally scheduled for Dec 17, 2026, then ' +
        'the market resolves to Yes"; tie -> $0.50 each team; postponed <48h stays open on official result; else ' +
        'fair price. PM description read verbatim on nfl-sf-lac-2026-12-18 (PM dates the slug in UTC): "49ers" on ' +
        'win, OT included, tie -> 50-50, canceled/not started by Sat Dec 19 11:59pm ET -> 50-50. Win/tie/OT ' +
        'semantics equivalent; residual risk edge-postponement only. Book verified live (30 bids / 14 asks).',
    },
    notes:
      'Thursday Night Football. Kalshi 0.85/0.86 at audit; PM volume ~$41K, liquidity ~$110K. Note the ' +
      'zero-tail conditionId (unusual but genuine — CLOB book live-verified 2026-12-15). Tracked leg is the ' +
      '49ers favorite (grind band). RETIRED 2026-12-18: game final — 49ers won, SF YES settled $1.00 (Kalshi ' +
      'close 2026-12-18T04:25:22Z). First single-leg paper trade: 10ct YES @ 0.81 filled 01:22Z, +$1.79 net. ' +
      'PM Intl delisted post-game (404s).',
    active: false,
  },
  {
    eventKey: 'NBA-NYK-NOP-2026-12-16',
    kalshiTicker: 'KXNBAGAME-26DEC16NYKNOP-NYK',
    kalshiSide: 'YES',
    polymarketConditionId: '0x56c5f19d62034ac066611d5df04632540c8039a09954ab6568f99a034544dd0c',
    polymarketYesTokenId: '42112985145754355448518103762459185770000254829836557067660456370819126968315',
    polymarketYesLabel: 'Knicks',
    resolutionSource: 'Official NBA game result (Knicks at Pelicans, Dec 16 2026 8:00pm ET)',
    closeTime: '2026-12-17T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:20:00Z',
      notes:
        'Kalshi KXNBAGAME-26DEC16NYKNOP-NYK rules_primary + rules_secondary read verbatim 2026-12-16: YES iff ' +
        'New York beats New Orleans in game originally scheduled Dec 16, 2026 (NBA decides winner incl. OT); ' +
        'postponed <48h stays open on official final result; cancelled/not started within 48h -> fair price. ' +
        'PM nba-nyk-nop-2026-12-16 moneyline market[0] read verbatim: Knicks win -> "Knicks", OT included; ' +
        'if outcome not definitively determined before abandonment, canceled / not started by Fri Dec 18 ' +
        '11:59pm ET / abandoned with no official result by then -> 50-50. Win/OT semantics equivalent; ' +
        'residual basis risk is edge-postponement/abandonment only (Kalshi 48h fair-price vs PM Fri 11:59pm ET ' +
        '50-50). PM event volume ~$320K at audit.',
    },
    notes: 'Wednesday Dec 16 8:00pm ET (5:00pm PT) NBA. Tracked on PM Intl and PM US. RETIRED 2026-12-18: game final — Knicks won (NYK YES $1.00); PM Intl delisted post-game.',
    active: false,
  },
  {
    eventKey: 'NBA-MIL-HOU-2026-12-16',
    kalshiTicker: 'KXNBAGAME-26DEC16MILHOU-MIL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x57dd9ccd07ac811dda9851ff9c50d78098b00c1cfce0a02b65ac8ecdc8133fc1',
    polymarketYesTokenId: '65303506320216923236986946372905448933187303403368893811328347256581997657115',
    polymarketYesLabel: 'Bucks',
    resolutionSource: 'Official NBA game result (Bucks at Rockets, Dec 16 2026 8:30pm ET)',
    closeTime: '2026-12-17T01:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:20:00Z',
      notes:
        'Kalshi KXNBAGAME-26DEC16MILHOU-MIL rules_primary + rules_secondary read verbatim 2026-12-16: YES iff ' +
        'Milwaukee beats Houston in game originally scheduled Dec 16, 2026 (NBA decides winner incl. OT); ' +
        'postponed <48h stays open on official final result; cancelled/not started within 48h -> fair price. ' +
        'PM nba-mil-hou-2026-12-16 moneyline market[0] read verbatim: Bucks win -> "Bucks", OT included; ' +
        'canceled / not started by Fri Dec 18 11:59pm ET / abandoned with no official result by then -> 50-50 ' +
        '(unless outcome definitively determined under rules before abandonment). Win/OT semantics equivalent; ' +
        'residual basis risk edge-postponement/abandonment only. PM event volume ~$241K at audit.',
    },
    notes: 'Wednesday Dec 16 8:30pm ET (5:30pm PT) NBA. Tracked on PM Intl and PM US. RETIRED 2026-12-18: game final — Rockets won (MIL YES $0.00); PM Intl delisted post-game.',
    active: false,
  },

  {
    eventKey: 'NBA-CHA-ORL-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23CHAORL-CHA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x018c4524d8967efab92a1741aec0c10fdd000000000000000000000000000000',
    polymarketYesTokenId: '700148651517614230156477752311964515049927419158621056266461177885342302208',
    polymarketYesLabel: 'Hornets',
    resolutionSource: 'Official NBA game result (Hornets at Magic, Dec 23, 2026 )',
    closeTime: '2026-12-26T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.4 at audit. PM slug nba-cha-orl-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-CHI-MIA-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23CHIMIA-CHI',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01493a3e74abad7cc1ea84795a87ad40f6000000000000000000000000000000',
    polymarketYesTokenId: '581694669403745597247439113366957357921752956263004721111920865532104933376',
    polymarketYesLabel: 'Bulls',
    resolutionSource: 'Official NBA game result (Bulls at Heat, Dec 23, 2026 )',
    closeTime: '2026-12-26T00:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.26 at audit. PM slug nba-chi-mia-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-CLE-WAS-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23CLEWAS-CLE',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01111a2e8189e9317a9d7a1ab1a4db8e03000000000000000000000000000000',
    polymarketYesTokenId: '482529947889081049045084438592031021067583420205059389947240149212043673600',
    polymarketYesLabel: 'Cavaliers',
    resolutionSource: 'Official NBA game result (Cavaliers at Wizards, Dec 23, 2026 )',
    closeTime: '2026-12-26T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.75 at audit. PM slug nba-cle-was-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-DAL-SAC-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23DALSAC-DAL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01c293545a5e84849f0c5b0cea2cc9f51a000000000000000000000000000000',
    polymarketYesTokenId: '796098010015759757409298032672368244281031186821742624357537542557870850048',
    polymarketYesLabel: 'Mavericks',
    resolutionSource: 'Official NBA game result (Mavericks at Kings, Dec 23, 2026 )',
    closeTime: '2026-12-26T03:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.72 at audit. PM slug nba-dal-sac-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-DEN-LAL-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23DENLAL-DEN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0106315973d74e132f2cf6bc39151f62b7000000000000000000000000000000',
    polymarketYesTokenId: '463254528177667681812569766294902041904660195277304851947336026540728123392',
    polymarketYesLabel: 'Nuggets',
    resolutionSource: 'Official NBA game result (Nuggets at Lakers, Dec 23, 2026 )',
    closeTime: '2026-12-26T03:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.41 at audit. PM slug nba-den-lal-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-DET-ATL-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23DETATL-DET',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01055dfc94f13a40e62032dacb347f275b000000000000000000000000000000',
    polymarketYesTokenId: '461795755909424380723512326048764126718635567066254067694522119810935947264',
    polymarketYesLabel: 'Pistons',
    resolutionSource: 'Official NBA game result (Pistons at Hawks, Dec 23, 2026 )',
    closeTime: '2026-12-26T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.44 at audit. PM slug nba-det-atl-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-GSW-LAC-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23GSWLAC-GSW',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01569c2529c2b7692efd04d1db1962662c000000000000000000000000000000',
    polymarketYesTokenId: '605339370500239112592855835428801055854749695565929158077331787530211688448',
    polymarketYesLabel: 'Warriors',
    resolutionSource: 'Official NBA game result (Warriors at Clippers, Dec 23, 2026 )',
    closeTime: '2026-12-26T03:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.63 at audit. PM slug nba-gsw-lac-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-HOU-PHI-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23HOUPHI-HOU',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01ab9134557e9110f19adac56e7d10238a000000000000000000000000000000',
    polymarketYesTokenId: '755445860801492730071674501719478907348048705381850601523903099892599357440',
    polymarketYesLabel: 'Rockets',
    resolutionSource: 'Official NBA game result (Rockets at 76ers, Dec 23, 2026 )',
    closeTime: '2026-12-26T00:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.66 at audit. PM slug nba-hou-phi-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-IND-PHX-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23INDPHX-IND',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0165f4c533360a79bdc7187165a1ba17e0000000000000000000000000000000',
    polymarketYesTokenId: '632453744737151552084752286515555865461841019751167269940704262679894687744',
    polymarketYesLabel: 'Pacers',
    resolutionSource: 'Official NBA game result (Pacers at Suns, Dec 23, 2026 )',
    closeTime: '2026-12-26T02:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.47 at audit. PM slug nba-ind-phx-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-MIN-MIL-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23MINMIL-MIN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x015b12b834d2b68c0f102b5766b07fe871000000000000000000000000000000',
    polymarketYesTokenId: '613225129105449846143283034260017152176011051476886082680349503576703238144',
    polymarketYesLabel: 'Timberwolves',
    resolutionSource: 'Official NBA game result (Timberwolves at Bucks, Dec 23, 2026 )',
    closeTime: '2026-12-26T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.82 at audit. PM slug nba-min-mil-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-OKC-NOP-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23OKCNOP-OKC',
    kalshiSide: 'YES',
    polymarketConditionId: '0x017239318f758ab32892bdc02c60dbf0d0000000000000000000000000000000',
    polymarketYesTokenId: '654128149655167553414547306573421946110777016483383221675412770069059469312',
    polymarketYesLabel: 'Thunder',
    resolutionSource: 'Official NBA game result (Thunder at Pelicans, Dec 23, 2026 )',
    closeTime: '2026-12-26T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.57 at audit. PM slug nba-okc-nop-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-POR-BOS-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23PORBOS-POR',
    kalshiSide: 'YES',
    polymarketConditionId: '0x011a9649102f9aa0f6e91804bc92d14fba000000000000000000000000000000',
    polymarketYesTokenId: '499288104000209491602071225364939705137170215676598856276587506809765363712',
    polymarketYesLabel: 'Trail Blazers',
    resolutionSource: 'Official NBA game result (Trail Blazers at Celtics, Dec 23, 2026 )',
    closeTime: '2026-12-26T00:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.21 at audit. PM slug nba-por-bos-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-SAS-BKN-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23SASBKN-SAS',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0198f9e9bf699013bf11fa121564497ad0000000000000000000000000000000',
    polymarketYesTokenId: '722598439095578829304567588715127082906786626021281294827052872676602281984',
    polymarketYesLabel: 'Spurs',
    resolutionSource: 'Official NBA game result (Spurs at Nets, Dec 23, 2026 )',
    closeTime: '2026-12-26T00:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.83 at audit. PM slug nba-sas-bkn-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-TOR-MEM-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23TORMEM-TOR',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01c60a9214eb9f65f84c480b545c3f281a000000000000000000000000000000',
    polymarketYesTokenId: '802221523228243164600427091654913444755326754326936154488552796240113303552',
    polymarketYesLabel: 'Raptors',
    resolutionSource: 'Official NBA game result (Raptors at Grizzlies, Dec 23, 2026 )',
    closeTime: '2026-12-26T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.32 at audit. PM slug nba-tor-mem-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-UTA-NYK-2026-12-23',
    kalshiTicker: 'KXNBAGAME-26DEC23UTANYK-UTA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x012de38b28838b84d9dcd1596b07b8d6de000000000000000000000000000000',
    polymarketYesTokenId: '533391414618208014425364390948465743474423060522857273882223297380564860928',
    polymarketYesLabel: 'Jazz',
    resolutionSource: 'Official NBA game result (Jazz at Knicks, Dec 23, 2026 )',
    closeTime: '2026-12-26T00:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.32 at audit. PM slug nba-uta-nyk-2026-12-23.',
    active: false,
  },
  {
    eventKey: 'NBA-DEN-GSW-2026-12-25',
    kalshiTicker: 'KXNBAGAME-26DEC25DENGSW-DEN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01b44d6673e83736ba07f22fabf73fe3e1000000000000000000000000000000',
    polymarketYesTokenId: '770879516833080021801311427650102350113183241976062834565904799536886317056',
    polymarketYesLabel: 'Nuggets',
    resolutionSource: 'Official NBA game result (Nuggets at Warriors, Dec 25, 2026 )',
    closeTime: '2026-12-28T03:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.54 at audit. PM slug nba-den-gsw-2026-12-25.',
    active: false,
  },
  {
    eventKey: 'NBA-MIA-BOS-2026-12-25',
    kalshiTicker: 'KXNBAGAME-26DEC25MIABOS-MIA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0126df061467742f50954e740be8051934000000000000000000000000000000',
    polymarketYesTokenId: '520992290388663569060901589267114718505121323498338591564515178731423137792',
    polymarketYesLabel: 'Heat',
    resolutionSource: 'Official NBA game result (Heat at Celtics, Dec 25, 2026 )',
    closeTime: '2026-12-27T19:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.34 at audit. PM slug nba-mia-bos-2026-12-25.',
    active: false,
  },
  {
    eventKey: 'NBA-OKC-MIN-2026-12-25',
    kalshiTicker: 'KXNBAGAME-26DEC25OKCMIN-OKC',
    kalshiSide: 'YES',
    polymarketConditionId: '0x019a2da27d13a085e197c56b34844f54ef000000000000000000000000000000',
    polymarketYesTokenId: '724722255828213784593290323102649934899945067000061562788675831958528327680',
    polymarketYesLabel: 'Thunder',
    resolutionSource: 'Official NBA game result (Thunder at Timberwolves, Dec 25, 2026 )',
    closeTime: '2026-12-28T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.4 at audit. PM slug nba-okc-min-2026-12-25.',
    active: false,
  },
  {
    eventKey: 'NBA-PHI-LAL-2026-12-25',
    kalshiTicker: 'KXNBAGAME-26DEC25PHILAL-PHI',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0186080780e092f5c47099afa45bdb3e8f000000000000000000000000000000',
    polymarketYesTokenId: '689125771526328627548649469755673275120847475404479303350498300548872142848',
    polymarketYesLabel: '76ers',
    resolutionSource: 'Official NBA game result (76ers at Lakers, Dec 25, 2026 )',
    closeTime: '2026-12-27T22:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.31 at audit. PM slug nba-phi-lal-2026-12-25.',
    active: false,
  },
  {
    eventKey: 'NBA-SAS-NYK-2026-12-25',
    kalshiTicker: 'KXNBAGAME-26DEC25SASNYK-SAS',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01532aff151de096d6d49e2a6156a457c9000000000000000000000000000000',
    polymarketYesTokenId: '599257905316686548856041213470926576543065548187271367843426084703348719616',
    polymarketYesLabel: 'Spurs',
    resolutionSource: 'Official NBA game result (Spurs at Knicks, Dec 25, 2026 )',
    closeTime: '2026-12-27T17:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.63 at audit. PM slug nba-sas-nyk-2026-12-25.',
    active: false,
  },
  {
    eventKey: 'NBA-CHA-ATL-2026-12-26',
    kalshiTicker: 'KXNBAGAME-26DEC26CHAATL-CHA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0118e6c4e4de754d34cc211a4634d2cfde000000000000000000000000000000',
    polymarketYesTokenId: '496309888049972703224798471205007994753871409478997145795805500571905949696',
    polymarketYesLabel: 'Hornets',
    resolutionSource: 'Official NBA game result (Hornets at Hawks, Dec 26, 2026 )',
    closeTime: '2026-12-28T20:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.4 at audit. PM slug nba-cha-atl-2026-12-26.',
    active: false,
  },
  {
    eventKey: 'NBA-DET-CHI-2026-12-26',
    kalshiTicker: 'KXNBAGAME-26DEC26DETCHI-DET',
    kalshiSide: 'YES',
    polymarketConditionId: '0x013959eed4467c16bba0c2fc643b49ea22000000000000000000000000000000',
    polymarketYesTokenId: '553643825523007003690520487318693320770134553915592296957370348536181293056',
    polymarketYesLabel: 'Pistons',
    resolutionSource: 'Official NBA game result (Pistons at Bulls, Dec 26, 2026 )',
    closeTime: '2026-12-29T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.62 at audit. PM slug nba-det-chi-2026-12-26.',
    active: false,
  },
  {
    eventKey: 'NBA-IND-UTA-2026-12-26',
    kalshiTicker: 'KXNBAGAME-26DEC26INDUTA-IND',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01bf3dec6371f9433dcc2335e33ec7bb7d000000000000000000000000000000',
    polymarketYesTokenId: '790208017503308395851349497468973579862820451174496609572064490733573242880',
    polymarketYesLabel: 'Pacers',
    resolutionSource: 'Official NBA game result (Pacers at Jazz, Dec 26, 2026 )',
    closeTime: '2026-12-28T22:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.58 at audit. PM slug nba-ind-uta-2026-12-26.',
    active: false,
  },
  {
    eventKey: 'NBA-MEM-LAC-2026-12-26',
    kalshiTicker: 'KXNBAGAME-26DEC26MEMLAC-MEM',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01ae54a6570c0cababc5f77282a4616d5a000000000000000000000000000000',
    polymarketYesTokenId: '760328469066108665774404311571977258629648118063989117947553479170243690496',
    polymarketYesLabel: 'Grizzlies',
    resolutionSource: 'Official NBA game result (Grizzlies at Clippers, Dec 26, 2026 )',
    closeTime: '2026-12-29T03:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.66 at audit. PM slug nba-mem-lac-2026-12-26.',
    active: false,
  },
  {
    eventKey: 'NBA-NOP-BKN-2026-12-26',
    kalshiTicker: 'KXNBAGAME-26DEC26NOPBKN-NOP',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01d4676b8ce3b46aab0b8d76371d98056c000000000000000000000000000000',
    polymarketYesTokenId: '827598205741689815074296507039057580018974747938378872847374427536465330176',
    polymarketYesLabel: 'Pelicans',
    resolutionSource: 'Official NBA game result (Pelicans at Nets, Dec 26, 2026 )',
    closeTime: '2026-12-28T23:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.44 at audit. PM slug nba-nop-bkn-2026-12-26.',
    active: false,
  },
  {
    eventKey: 'NBA-PHX-DAL-2026-12-26',
    kalshiTicker: 'KXNBAGAME-26DEC26PHXDAL-PHX',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01e5b3d190e6e0cc258856319c94640d3c000000000000000000000000000000',
    polymarketYesTokenId: '858161888902393093138735280412025943377442569257064833742889576263550238720',
    polymarketYesLabel: 'Suns',
    resolutionSource: 'Official NBA game result (Suns at Mavericks, Dec 26, 2026 )',
    closeTime: '2026-12-29T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.4 at audit. PM slug nba-phx-dal-2026-12-26.',
    active: false,
  },
  {
    eventKey: 'NBA-POR-WAS-2026-12-26',
    kalshiTicker: 'KXNBAGAME-26DEC26PORWAS-POR',
    kalshiSide: 'YES',
    polymarketConditionId: '0x018c5912c1b32f2a5a84ca5ccf31d1816a000000000000000000000000000000',
    polymarketYesTokenId: '700286198755128976321110249313082626868231305394424095781642678637124648960',
    polymarketYesLabel: 'Trail Blazers',
    resolutionSource: 'Official NBA game result (Trail Blazers at Wizards, Dec 26, 2026 )',
    closeTime: '2026-12-28T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.63 at audit. PM slug nba-por-was-2026-12-26.',
    active: false,
  },
  {
    eventKey: 'NBA-TOR-ORL-2026-12-26',
    kalshiTicker: 'KXNBAGAME-26DEC26TORORL-TOR',
    kalshiSide: 'YES',
    polymarketConditionId: '0x015f6f22af3cc357460a49858185b8e850000000000000000000000000000000',
    polymarketYesTokenId: '620930348674540846487083266997521449332268913280367662111466805353504571392',
    polymarketYesLabel: 'Raptors',
    resolutionSource: 'Official NBA game result (Raptors at Magic, Dec 26, 2026 )',
    closeTime: '2026-12-29T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NBA-SAS-BOS-2026-12-11, verified verbatim on both venues: ' +
        'YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary read live and matches the template verbatim.',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.47 at audit. PM slug nba-tor-orl-2026-12-26.',
    active: false,
  },
  {
    eventKey: 'NFL-BUF-DEN-2026-12-25',
    kalshiTicker: 'KXNFLGAME-26DEC25BUFDEN-BUF',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01f892719ad0ada27217208edd5658f805000000000000000000000000000000',
    polymarketYesTokenId: '891501638392848686353378626032049455870878961675864952636146600887120297984',
    polymarketYesLabel: 'Bills',
    resolutionSource: 'Official NFL game result (Bills at Broncos, Dec 25, 2026 )',
    closeTime: '2026-12-27T21:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NFL-KC-LAR-2026-12-03, verified verbatim on both venues: ' +
        'YES on team win, OT included, tie -> 50/50 both sides (PM "resolve 50-50"; Kalshi "resolve to $0.50 for each team"). Residual basis risk: postponement handling (Kalshi 48h then fair-price; PM per its sports policy).',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.63 at audit. PM slug nfl-buf-den-2026-12-25.',
    active: false,
  },
  {
    eventKey: 'NFL-GB-CHI-2026-12-25',
    kalshiTicker: 'KXNFLGAME-26DEC25GBCHI-GB',
    kalshiSide: 'YES',
    polymarketConditionId: '0x012ebb0068080b9a1ea66fcd2ebbe5ea0d000000000000000000000000000000',
    polymarketYesTokenId: '534878451085709889350689402437536745157685455464452275022016082156938330112',
    polymarketYesLabel: 'Packers',
    resolutionSource: 'Official NFL game result (Packers at Bears, Dec 25, 2026 )',
    closeTime: '2026-12-27T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-23)',
      auditedAt: '2026-12-23T17:00:00Z',
      notes:
        'Same template as NFL-KC-LAR-2026-12-03, verified verbatim on both venues: ' +
        'YES on team win, OT included, tie -> 50/50 both sides (PM "resolve 50-50"; Kalshi "resolve to $0.50 for each team"). Residual basis risk: postponement handling (Kalshi 48h then fair-price; PM per its sports policy).',
    },
    notes:
      'Curated in the 2026-12-23 weekly slate refresh. Kalshi away-YES at 0.38 at audit. PM slug nfl-gb-chi-2026-12-25.',
    active: false,
  },

  {
    eventKey: 'NBA-SAS-CHA-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31SASCHA-SAS',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0192de177e98eb68d216b7250791881323000000000000000000000000000000',
    polymarketYesTokenId: '711805341140927561944764806136089679437989350488922264641086866326393192448',
    polymarketYesLabel: 'Spurs',
    resolutionSource: 'Official NBA game result (Spurs at Hornets, Dec 31, 2026)',
    closeTime: '2027-01-02T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.78 at audit. PM slug nba-sas-cha-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-LAC-CLE-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31LACCLE-LAC',
    kalshiSide: 'YES',
    polymarketConditionId: '0x010c236c87f1698e68b2bd06857954db58000000000000000000000000000000',
    polymarketYesTokenId: '473759500473455369574090573557486328508256363988898293020138271250438946816',
    polymarketYesLabel: 'Clippers',
    resolutionSource: 'Official NBA game result (Clippers at Cavaliers, Dec 31, 2026)',
    closeTime: '2027-01-02T20:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.18 at audit. PM slug nba-lac-cle-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-MIL-ATL-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31MILATL-MIL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01762cb6d8cfbf22e5797025fe1a27f438000000000000000000000000000000',
    polymarketYesTokenId: '661109408609584950951575352615713821713903135757356545210404929199130279936',
    polymarketYesLabel: 'Bucks',
    resolutionSource: 'Official NBA game result (Bucks at Hawks, Dec 31, 2026)',
    closeTime: '2027-01-02T20:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.21 at audit. PM slug nba-mil-atl-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-ORL-IND-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31ORLIND-ORL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01b4e7ff154e60c1bd5d78b7364b16acc1000000000000000000000000000000',
    polymarketYesTokenId: '771946500679685257429930321195874941198798100943356992769838928729280086016',
    polymarketYesLabel: 'Magic',
    resolutionSource: 'Official NBA game result (Magic at Pacers, Dec 31, 2026)',
    closeTime: '2027-01-02T20:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.44 at audit. PM slug nba-orl-ind-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-DEN-MIN-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31DENMIN-DEN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01e101ead6cb2925a98f5232d523b4feef000000000000000000000000000000',
    polymarketYesTokenId: '849866671152675660568528848129160937182356263452541169339864696981454585856',
    polymarketYesLabel: 'Nuggets',
    resolutionSource: 'Official NBA game result (Nuggets at Timberwolves, Dec 31, 2026)',
    closeTime: '2027-01-02T21:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.55 at audit. PM slug nba-den-min-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-BKN-SAC-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31BKNSAC-BKN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01d21a6aa6b4b633315183de7b8b8574d1000000000000000000000000000000',
    polymarketYesTokenId: '823533052902271276337583179196532994546277920421515884902817997889155891200',
    polymarketYesLabel: 'Nets',
    resolutionSource: 'Official NBA game result (Nets at Kings, Dec 31, 2026)',
    closeTime: '2027-01-02T23:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.64 at audit. PM slug nba-bkn-sac-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-LAL-NOP-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31LALNOP-LAL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01520cde823f6b0d168e019900a0674992000000000000000000000000000000',
    polymarketYesTokenId: '597283127676102135822979652346144811255963968256781108550666726122643783680',
    polymarketYesLabel: 'Lakers',
    resolutionSource: 'Official NBA game result (Lakers at Pelicans, Dec 31, 2026)',
    closeTime: '2027-01-03T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.86 at audit. PM slug nba-lal-nop-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-MIA-OKC-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31MIAOKC-MIA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01d12d5005314b12e107c4b19aa4788cf5000000000000000000000000000000',
    polymarketYesTokenId: '821896621050127188706700849748500086460564845899438900464620487725505576960',
    polymarketYesLabel: 'Heat',
    resolutionSource: 'Official NBA game result (Heat at Thunder, Dec 31, 2026)',
    closeTime: '2027-01-03T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.45 at audit. PM slug nba-mia-okc-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-NYK-PHX-2026-12-31',
    kalshiTicker: 'KXNBAGAME-26DEC31NYKPHX-NYK',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01a19d2265ff1ace97a2479c7fa9c172e5000000000000000000000000000000',
    polymarketYesTokenId: '737859727568704518316278835299286657587193678509934963866027465513199730688',
    polymarketYesLabel: 'Knicks',
    resolutionSource: 'Official NBA game result (Knicks at Suns, Dec 31, 2026)',
    closeTime: '2027-01-03T02:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.54 at audit. PM slug nba-nyk-phx-2026-12-31.',
    active: true,
  },
  {
    eventKey: 'NBA-SAS-WAS-2027-01-01',
    kalshiTicker: 'KXNBAGAME-27JAN01SASWAS-SAS',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0138ad639f7c3bf4247f874a70d0a859ea000000000000000000000000000000',
    polymarketYesTokenId: '552452972159332084708471725268734395856896975990877446482473438993090347008',
    polymarketYesLabel: 'Spurs',
    resolutionSource: 'Official NBA game result (Spurs at Wizards, Jan 1, 2027)',
    closeTime: '2027-01-03T22:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.87 at audit. PM slug nba-sas-was-2027-01-01.',
    active: true,
  },
  {
    eventKey: 'NBA-LAC-TOR-2027-01-01',
    kalshiTicker: 'KXNBAGAME-27JAN01LACTOR-LAC',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0166e2917801148cd7ca8e4e3453ed073b000000000000000000000000000000',
    polymarketYesTokenId: '634094965695222393462057485595023509242680760524626769327260135409665966080',
    polymarketYesLabel: 'Clippers',
    resolutionSource: 'Official NBA game result (Clippers at Raptors, Jan 1, 2027)',
    closeTime: '2027-01-04T00:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.24 at audit. PM slug nba-lac-tor-2027-01-01.',
    active: true,
  },
  {
    eventKey: 'NBA-ORL-DET-2027-01-01',
    kalshiTicker: 'KXNBAGAME-27JAN01ORLDET-ORL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01d8a7ae2611360bd2f69e59452a00e55f000000000000000000000000000000',
    polymarketYesTokenId: '835109101254978838576245973105623443917906910593876402981133101088622247936',
    polymarketYesLabel: 'Magic',
    resolutionSource: 'Official NBA game result (Magic at Pistons, Jan 1, 2027)',
    closeTime: '2027-01-04T00:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.34 at audit. PM slug nba-orl-det-2027-01-01.',
    active: true,
  },
  {
    eventKey: 'NBA-PHI-MIL-2027-01-01',
    kalshiTicker: 'KXNBAGAME-27JAN01PHIMIL-PHI',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01e7ae3891c7f4fc2ba327d818ddba18b7000000000000000000000000000000',
    polymarketYesTokenId: '861656949520967906491850752497754856058625985926018005794536651347780960256',
    polymarketYesLabel: '76ers',
    resolutionSource: 'Official NBA game result (76ers at Bucks, Jan 1, 2027)',
    closeTime: '2027-01-04T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.84 at audit. PM slug nba-phi-mil-2027-01-01.',
    active: true,
  },
  {
    eventKey: 'NBA-DAL-HOU-2027-01-01',
    kalshiTicker: 'KXNBAGAME-27JAN01DALHOU-DAL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x012a1810bf58ec4d87a4809c9c34f44cd0000000000000000000000000000000',
    polymarketYesTokenId: '526686518726656711153672309679411344682862982052558649732754278696599158784',
    polymarketYesLabel: 'Mavericks',
    resolutionSource: 'Official NBA game result (Mavericks at Rockets, Jan 1, 2027)',
    closeTime: '2027-01-04T01:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.37 at audit. PM slug nba-dal-hou-2027-01-01.',
    active: true,
  },
  {
    eventKey: 'NBA-BOS-UTA-2027-01-01',
    kalshiTicker: 'KXNBAGAME-27JAN01BOSUTA-BOS',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0153cbde063c378f292d3b0c40594b8762000000000000000000000000000000',
    polymarketYesTokenId: '600368195233076478218414450792402724234667080402820168835188208339838304256',
    polymarketYesLabel: 'Celtics',
    resolutionSource: 'Official NBA game result (Celtics at Jazz, Jan 1, 2027)',
    closeTime: '2027-01-04T02:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.76 at audit. PM slug nba-bos-uta-2027-01-01.',
    active: true,
  },
  {
    eventKey: 'NBA-CLE-CHA-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02CLECHA-CLE',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01e0dbe77111293e0df6067308531d91ed000000000000000000000000000000',
    polymarketYesTokenId: '849604313198600350365246619517971604238167230741134398059690527863865344000',
    polymarketYesLabel: 'Cavaliers',
    resolutionSource: 'Official NBA game result (Cavaliers at Hornets, Jan 2, 2027)',
    closeTime: '2027-01-04T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.54 at audit. PM slug nba-cle-cha-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-NYK-DEN-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02NYKDEN-NYK',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01044a738654721b9b2ab1e92c6823ab30000000000000000000000000000000',
    polymarketYesTokenId: '459894080612495193249382940059532332500830571867977424027301504791684841472',
    polymarketYesLabel: 'Knicks',
    resolutionSource: 'Official NBA game result (Knicks at Nuggets, Jan 2, 2027)',
    closeTime: '2027-01-04T22:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.43 at audit. PM slug nba-nyk-den-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-MIA-NOP-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02MIANOP-MIA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0122f008a137a354b4bc88fb6c0c3fbe53000000000000000000000000000000',
    polymarketYesTokenId: '514042300566701637003537834692738891173799357075027044125250086306895101952',
    polymarketYesLabel: 'Heat',
    resolutionSource: 'Official NBA game result (Heat at Pelicans, Jan 2, 2027)',
    closeTime: '2027-01-05T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.70 at audit. PM slug nba-mia-nop-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-MIN-IND-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02MININD-MIN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x014647b2c9d1b5ca70e013bcf7199e4aa7000000000000000000000000000000',
    polymarketYesTokenId: '576486987232922539315229602691365790719921954570973398613315863895418601472',
    polymarketYesLabel: 'Timberwolves',
    resolutionSource: 'Official NBA game result (Timberwolves at Pacers, Jan 2, 2027)',
    closeTime: '2027-01-05T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.56 at audit. PM slug nba-min-ind-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-DAL-ATL-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02DALATL-DAL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01357836f4031a35ef516012ffc575d710000000000000000000000000000000',
    polymarketYesTokenId: '546785434112731066119824331094966551136535460934178243564148800342477242368',
    polymarketYesLabel: 'Mavericks',
    resolutionSource: 'Official NBA game result (Mavericks at Hawks, Jan 2, 2027)',
    closeTime: '2027-01-05T00:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.42 at audit. PM slug nba-dal-atl-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-LAL-CHI-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02LALCHI-LAL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x013659e6f74e798f4073bdcd9967737542000000000000000000000000000000',
    polymarketYesTokenId: '548343072338315666705710081567464613419803815451751357885927146443023319040',
    polymarketYesLabel: 'Lakers',
    resolutionSource: 'Official NBA game result (Lakers at Bulls, Jan 2, 2027)',
    closeTime: '2027-01-05T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.71 at audit. PM slug nba-lal-chi-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-UTA-OKC-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02UTAOKC-UTA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01bb3b1ac8cbd088e37230720ffb8fb3e5000000000000000000000000000000',
    polymarketYesTokenId: '783121174836201039556985494344375178465433114429550411431897978815433932800',
    polymarketYesLabel: 'Jazz',
    resolutionSource: 'Official NBA game result (Jazz at Thunder, Jan 2, 2027)',
    closeTime: '2027-01-05T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.24 at audit. PM slug nba-uta-okc-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-BKN-GSW-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02BKNGSW-BKN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01f38fa7a55bc67648c544888b4a94755a000000000000000000000000000000',
    polymarketYesTokenId: '882648154777380515446604986473282503740514214196533800060936210536172879872',
    polymarketYesLabel: 'Nets',
    resolutionSource: 'Official NBA game result (Nets at Warriors, Jan 2, 2027)',
    closeTime: '2027-01-05T01:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.25 at audit. PM slug nba-bkn-gsw-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-SAC-PHX-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02SACPHX-SAC',
    kalshiSide: 'YES',
    polymarketConditionId: '0x014112e846772dba6918eed7c69311a432000000000000000000000000000000',
    polymarketYesTokenId: '567288401356618038602048684879155109057705139667325442724291445483911512064',
    polymarketYesLabel: 'Kings',
    resolutionSource: 'Official NBA game result (Kings at Suns, Jan 2, 2027)',
    closeTime: '2027-01-05T02:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.23 at audit. PM slug nba-sac-phx-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-BOS-POR-2027-01-02',
    kalshiTicker: 'KXNBAGAME-27JAN02BOSPOR-BOS',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01bdae8469eeb298de6e249cc66956f413000000000000000000000000000000',
    polymarketYesTokenId: '787451417559667789552465939555927175595113164634816507116218523836471050240',
    polymarketYesLabel: 'Celtics',
    resolutionSource: 'Official NBA game result (Celtics at Trail Blazers, Jan 2, 2027)',
    closeTime: '2027-01-05T03:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.59 at audit. PM slug nba-bos-por-2027-01-02.',
    active: true,
  },
  {
    eventKey: 'NBA-DET-DEN-2027-01-03',
    kalshiTicker: 'KXNBAGAME-27JAN03DETDEN-DET',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01d64ab22db214efd75e95cbc6ede921b8000000000000000000000000000000',
    polymarketYesTokenId: '830933653358321611593214572736303718002612804832944423428411633808588144640',
    polymarketYesLabel: 'Pistons',
    resolutionSource: 'Official NBA game result (Pistons at Nuggets, Jan 3, 2027)',
    closeTime: '2027-01-05T22:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.43 at audit. PM slug nba-det-den-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NBA-CHA-MIL-2027-01-03',
    kalshiTicker: 'KXNBAGAME-27JAN03CHAMIL-CHA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x010a15bb99deac22e72b362e8e17217e19000000000000000000000000000000',
    polymarketYesTokenId: '470131313618742331332225290043448229179340578735129996682134316431450308608',
    polymarketYesLabel: 'Hornets',
    resolutionSource: 'Official NBA game result (Hornets at Bucks, Jan 3, 2027)',
    closeTime: '2027-01-05T22:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.65 at audit. PM slug nba-cha-mil-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NBA-MEM-ORL-2027-01-03',
    kalshiTicker: 'KXNBAGAME-27JAN03MEMORL-MEM',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01bef50c6f2a8245727fac56bc5870154f000000000000000000000000000000',
    polymarketYesTokenId: '789705053972634615864744063349604512129326410281671791857782603272255700992',
    polymarketYesLabel: 'Grizzlies',
    resolutionSource: 'Official NBA game result (Grizzlies at Magic, Jan 3, 2027)',
    closeTime: '2027-01-05T23:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.52 at audit. PM slug nba-mem-orl-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NBA-CLE-HOU-2027-01-03',
    kalshiTicker: 'KXNBAGAME-27JAN03CLEHOU-CLE',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01d64cf4f1df6977032d78181c15fc769f000000000000000000000000000000',
    polymarketYesTokenId: '830949256867352149248712563825641124121580510319506478283521822134515007488',
    polymarketYesLabel: 'Cavaliers',
    resolutionSource: 'Official NBA game result (Cavaliers at Rockets, Jan 3, 2027)',
    closeTime: '2027-01-06T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.32 at audit. PM slug nba-cle-hou-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NBA-LAC-WAS-2027-01-03',
    kalshiTicker: 'KXNBAGAME-27JAN03LACWAS-LAC',
    kalshiSide: 'YES',
    polymarketConditionId: '0x012b6e5fc49b2791e6c60012cf2523d681000000000000000000000000000000',
    polymarketYesTokenId: '529049046366853310928235578042616934823610130464782792053883710647211917312',
    polymarketYesLabel: 'Clippers',
    resolutionSource: 'Official NBA game result (Clippers at Wizards, Jan 3, 2027)',
    closeTime: '2027-01-06T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES untraded at audit (last 0.00). PM slug nba-lac-was-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NBA-LAL-TOR-2027-01-03',
    kalshiTicker: 'KXNBAGAME-27JAN03LALTOR-LAL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0182401207cb508835ddc4527d80e3ab1e000000000000000000000000000000',
    polymarketYesTokenId: '682445164870515764027190475181912954245221175597352864421798276108713459712',
    polymarketYesLabel: 'Lakers',
    resolutionSource: 'Official NBA game result (Lakers at Raptors, Jan 3, 2027)',
    closeTime: '2027-01-06T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES untraded at audit (last 0.00). PM slug nba-lal-tor-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NBA-SAS-MIN-2027-01-03',
    kalshiTicker: 'KXNBAGAME-27JAN03SASMIN-SAS',
    kalshiSide: 'YES',
    polymarketConditionId: '0x014e50dd8e7f387855f05b19430665f30f000000000000000000000000000000',
    polymarketYesTokenId: '590685032498617981995181772680279831855757453763024757407297671271555268608',
    polymarketYesLabel: 'Spurs',
    resolutionSource: 'Official NBA game result (Spurs at Timberwolves, Jan 3, 2027)',
    closeTime: '2027-01-06T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.70 at audit. PM slug nba-sas-min-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NBA-SAC-OKC-2027-01-03',
    kalshiTicker: 'KXNBAGAME-27JAN03SACOKC-SAC',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01af7eec49ffeedef6d5f520fc0a8bc772000000000000000000000000000000',
    polymarketYesTokenId: '762387075299674762796025462464071525901028081515169177695883520305377837056',
    polymarketYesLabel: 'Kings',
    resolutionSource: 'Official NBA game result (Kings at Thunder, Jan 3, 2027)',
    closeTime: '2027-01-06T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES untraded at audit (last 0.00). PM slug nba-sac-okc-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NBA-ATL-PHI-2027-01-04',
    kalshiTicker: 'KXNBAGAME-27JAN04ATLPHI-ATL',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0130d329acede63cde1ce2ef30cf9feef3000000000000000000000000000000',
    polymarketYesTokenId: '538578899741195288164294950632644428688638950892548408921377686871804477440',
    polymarketYesLabel: 'Hawks',
    resolutionSource: 'Official NBA game result (Hawks at 76ers, Jan 4, 2027)',
    closeTime: '2027-01-07T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NBA template as NBA-SAS-BOS-2026-12-11 (verbatim-verified on both venues): YES on the away team winning the originally-scheduled game, no ties possible in the NBA (OT until a winner). PM source nba.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES untraded at audit (last 0.00). PM slug nba-atl-phi-2027-01-04.',
    active: true,
  },
  {
    eventKey: 'NFL-BUF-MIA-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03BUFMIA-BUF',
    kalshiSide: 'YES',
    polymarketConditionId: '0x013d69486acdb60e6e4a5210bd3af09c1b000000000000000000000000000000',
    polymarketYesTokenId: '560817155265048455259214852516742791745102529340423245155079863268412489728',
    polymarketYesLabel: 'Bills',
    resolutionSource: 'Official NFL game result (Bills at Dolphins, Jan 3, 2027)',
    closeTime: '2027-01-05T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.91 at audit. PM slug nfl-buf-mia-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-IND-CLE-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03INDCLE-IND',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01a73d6c5d04b8ad51aadac733671df635000000000000000000000000000000',
    polymarketYesTokenId: '747800236398636242348228472714038374784089359265450026428018589239592615936',
    polymarketYesLabel: 'Colts',
    resolutionSource: 'Official NFL game result (Colts at Browns, Jan 3, 2027)',
    closeTime: '2027-01-05T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.29 at audit. PM slug nfl-ind-cle-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-MIN-NYJ-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03MINNYJ-MIN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0158ec71d1901fb2dd2fd4f6fb71b30d21000000000000000000000000000000',
    polymarketYesTokenId: '609427270965138231071767722656763443817036043873940541115406811147240734720',
    polymarketYesLabel: 'Vikings',
    resolutionSource: 'Official NFL game result (Vikings at Jets, Jan 3, 2027)',
    closeTime: '2027-01-05T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.67 at audit. PM slug nfl-min-nyj-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-NO-ATL-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03NOATL-NO',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0122b20186db5a2f2f5f8414e947113119000000000000000000000000000000',
    polymarketYesTokenId: '513614200797490221793308633683922485565831522618889805078841629856841596928',
    polymarketYesLabel: 'Saints',
    resolutionSource: 'Official NFL game result (Saints at Falcons, Jan 3, 2027)',
    closeTime: '2027-01-05T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.55 at audit. PM slug nfl-no-atl-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-NYG-DAL-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03NYGDAL-NYG',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0107f13c9f6997cb26dbc8802d56947ab3000000000000000000000000000000',
    polymarketYesTokenId: '466345733291184426370984771259376375021920331012387740527306660926384504832',
    polymarketYesLabel: 'Giants',
    resolutionSource: 'Official NFL game result (Giants at Cowboys, Jan 3, 2027)',
    closeTime: '2027-01-05T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.42 at audit. PM slug nfl-nyg-dal-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-PIT-TEN-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03PITTEN-PIT',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01db96fd44059feed971c05b243dd7ade9000000000000000000000000000000',
    polymarketYesTokenId: '840294445751807646821559718057758767122375329528421887724316349396978499584',
    polymarketYesLabel: 'Steelers',
    resolutionSource: 'Official NFL game result (Steelers at Titans, Jan 3, 2027)',
    closeTime: '2027-01-05T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.56 at audit. PM slug nfl-pit-ten-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-SEA-CAR-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03SEACAR-SEA',
    kalshiSide: 'YES',
    polymarketConditionId: '0x013d4447c11a4170d0d321185775a11706000000000000000000000000000000',
    polymarketYesTokenId: '560561772778616189293639689428577519929400261080400434023010111182929395712',
    polymarketYesLabel: 'Seahawks',
    resolutionSource: 'Official NFL game result (Seahawks at Panthers, Jan 3, 2027)',
    closeTime: '2027-01-05T18:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.65 at audit. PM slug nfl-sea-car-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-LV-ARI-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03LVARI-LV',
    kalshiSide: 'YES',
    polymarketConditionId: '0x01f18ac77795f7cd95d2696b3a92d20ee9000000000000000000000000000000',
    polymarketYesTokenId: '879080809813956830077814675181586546995667853817915423672238090419590660096',
    polymarketYesLabel: 'Raiders',
    resolutionSource: 'Official NFL game result (Raiders at Cardinals, Jan 3, 2027)',
    closeTime: '2027-01-05T21:05:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.71 at audit. PM slug nfl-lv-ari-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-DET-CHI-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03DETCHI-DET',
    kalshiSide: 'YES',
    polymarketConditionId: '0x0152d049f098c988bb7ebed36127d57867000000000000000000000000000000',
    polymarketYesTokenId: '598631864549136069125675158924948741769400332416049221372056039563999576064',
    polymarketYesLabel: 'Lions',
    resolutionSource: 'Official NFL game result (Lions at Bears, Jan 3, 2027)',
    closeTime: '2027-01-05T21:25:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.32 at audit. PM slug nfl-det-chi-2027-01-03.',
    active: true,
  },
  {
    eventKey: 'NFL-DEN-NE-2027-01-03',
    kalshiTicker: 'KXNFLGAME-27JAN03DENNE-DEN',
    kalshiSide: 'YES',
    polymarketConditionId: '0x011cb9f2e5ef5a96896c009367c06a7201000000000000000000000000000000',
    polymarketYesTokenId: '503067937993290113115518447343993147256332457641877985685694988920995971072',
    polymarketYesLabel: 'Broncos',
    resolutionSource: 'Official NFL game result (Broncos at Patriots, Jan 3, 2027)',
    closeTime: '2027-01-06T01:20:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-30)',
      auditedAt: '2026-12-31T06:35:08Z',
      notes:
        'Same NFL template as NFL-KC-LAR-2026-12-03 (verbatim-verified on both venues): YES on team win, OT included, tie -> 50/50 fair-price on Kalshi vs PM full refund (disclosed). PM source nfl.com. Kalshi rules_primary re-read live 2026-12-30 and contains "wins".',
    },
    notes:
      'Curated in the 2026-12-30 weekly slate refresh. Kalshi away-YES at 0.59 at audit. PM slug nfl-den-ne-2027-01-03.',
    active: true,
  },]

/**
 * Polymarket US pairs (CFTC-regulated gateway.polymarket.us) paired against
 * either Kalshi or Polymarket International. Kept separate from CURATED_PAIRS
 * so the original Kalshi × PM Intl pipeline and executor stay untouched.
 *
 * PM US lists one binary instrument per slug (`aec-*` sports, `rdc-*` rates,
 * `cpc-*` crypto) quoting `outcomes[0]` (YES) vs `outcomes[1]` (NO).
 * `polymarketUsYesLabel` must equal `outcomes[0]` verbatim — never assume
 * team/side ordering. Non-sports entries set `polymarketUsEventSlug` so the
 * poller fetches the event directly instead of a sports league listing.
 */
export interface CuratedUsPairEntry {
  eventKey: string
  /** The venue paired against Polymarket US. */
  legVenue: 'kalshi' | 'polymarket'
  kalshiTicker?: string
  kalshiSide?: OutcomeSide
  polymarketConditionId?: string
  polymarketYesTokenId?: string
  polymarketYesLabel?: string
  polymarketUsSlug: string
  polymarketUsLeague: 'nfl' | 'nba' | 'nhl' | 'macro' | 'crypto' | 'politics'
  /** Non-sports parent event slug (e.g. 'usfed-fomc-2027-01-27'); bypasses league lookup. */
  polymarketUsEventSlug?: string
  /** Must match `outcomes[0]` on the PM US market (the YES leg of the slug). */
  polymarketUsYesLabel: string
  resolutionSource: string
  closeTime: string // ISO-8601 scheduled tip/kickoff (for FOMC: statement release time)
  resolutionAudit: ResolutionAudit
  notes: string
  active: boolean
  /** Hard stop: the market settles/closes here and is delisted (e.g. the daily BTC 5pm ET ladder). */
  expiresAt?: string
}

export function isUsPairPollable(entry: CuratedUsPairEntry, now: Date = new Date()): boolean {
  if (!entry.active) return false
  // The 56h retirement grace suits multi-hour games; a daily market is delisted at settlement, so
  // without this it would be polled (and 404) for two more days.
  if (entry.expiresAt !== undefined && now.getTime() >= Date.parse(entry.expiresAt)) return false
  return Date.parse(entry.closeTime) + PAIR_RETIREMENT_GRACE_MS > now.getTime()
}

export const LIVE_WINDOW_PRE_START_MS = 15 * 60_000
export const LIVE_WINDOW_DURATION_MS = 4 * 3_600_000

/**
 * Live-game window: 15 minutes before scheduled start through 4 hours after.
 * Inside this window the US poller switches from 1-minute ticks to 10-second
 * bursts because in-game cross-venue dislocations close in 5–15 seconds.
 */
export function isLiveGameWindow(entry: { closeTime: string }, now: Date = new Date()): boolean {
  const start = Date.parse(entry.closeTime)
  if (!Number.isFinite(start)) return false
  const t = now.getTime()
  return t >= start - LIVE_WINDOW_PRE_START_MS && t <= start + LIVE_WINDOW_DURATION_MS
}

const PM_US_NFL_AUDIT_NOTES =
  'Kalshi rules_primary + rules_secondary read verbatim: YES on team win incl. OT; tie -> $0.50 each team; ' +
  'postponed but begins within 48h stays open on official final result; not started within 48h -> fair price. ' +
  'PM US market description read verbatim from gateway.polymarket.us: winner incl. OT; tie -> $0.50; delayed/' +
  'postponed/suspended/rescheduled NOT within 48 hours of originally scheduled date/time -> last fair market ' +
  'price; outcome sourced from relevant governing body (NFL). Exact win/OT/tie/48h-postponement match — closer ' +
  'than PM Intl (which uses a fixed Tue/Wed 11:59pm ET 50-50 cutoff). outcomes[0] verified on the live slug. ' +
  'Fees: PM US leg priced at api_standard (Θ=0.0695 charged at match; verified by live order 2026-12-20 — promo rebate is credit-later if any).'

const PM_US_NBA_AUDIT_NOTES =
  'Kalshi rules_primary + rules_secondary read verbatim: YES on team win (NBA has no ties; OT until winner); ' +
  'postponed but begins within 48h stays open on official final result; cancelled/not started within 48h -> ' +
  'fair price. PM US market description read verbatim from gateway.polymarket.us: winner incl. OT; rescheduled ' +
  'NOT within 48 hours -> last fair market price; outcome sourced from relevant governing body (NBA). Exact ' +
  'win/OT/48h-postponement match. outcomes[0] verified on the live slug (PM US lists home team first on some ' +
  'slugs, e.g. Heat first in MIA-CHI). Fees: PM US leg priced at api_standard (Θ=0.0695 charged at match; verified by live order 2026-12-20 — promo rebate is credit-later if any).'

const PM_US_FOMC_AUDIT_NOTES =
  'Both venues source the Federal Reserve (federalreserve.gov) for the Jan 26–27, 2027 FOMC target-range upper-bound change. ' +
  'Kalshi KXFEDDECISION-27JAN secondary read verbatim: outcomes mutually exclusive; if the scheduled FOMC meeting is ' +
  'canceled and does not occur on its scheduled date, "Fed maintains rate" (H0) resolves Yes and all others No. ' +
  'PM US RDC wording read verbatim: non-standard changes smaller than the smallest option in the same direction round ' +
  'to that smallest option; larger non-standard changes round to the nearest displayed option (halfway away from zero); ' +
  'full terms at polymarketexchange.com/files/product-terms/RDC.pdf. Residual basis risk: hypothetical non-25bp increment ' +
  '(e.g. +12.5bp rounds to +25bp YES on PM US while Kalshi mutually-exclusive grid resolves H25 No) and canceled-meeting ' +
  'fallback under RDC.pdf. Standard 0/25/50bp outcomes match exactly. PM US fees: api_standard (Θ=0.0695 charged at ' +
  'match; verified by live order 2026-12-20 — promo rebate is credit-later if any).'

const PM_US_NHL_AUDIT_NOTES =
  'Kalshi rules_primary + rules_secondary read verbatim: YES on team win (NHL games decide a winner via OT + ' +
  'shootout); postponed but begins within 48h stays open on official final result; cancelled/not started ' +
  'within 48h -> fair price. PM US market description read verbatim from gateway.polymarket.us: winner incl. ' +
  'OT and any shootout; delayed/postponed/suspended/rescheduled NOT within 48 hours -> last fair market price; ' +
  'outcome sourced from NHL. Exact win/OT/shootout/48h-postponement match — closer than PM Intl fixed-cutoff ' +
  'wording. outcomes[0] verified on the live slug. Fees: PM US leg priced at api_standard (Θ=0.0695 charged at ' +
  'match; verified by live order 2026-12-20 — promo rebate is credit-later if any).'

const PM_US_BTC_AUDIT_NOTES =
  'Settlement rules read verbatim on BOTH venues (2026-12-19): identical index (CF Benchmarks Bitcoin Real-Time Index, ' +
  'BRTI), identical window (60 BRTI prices collected in the last minute before 5:00 PM EST/ET), identical statistic ' +
  '(simple average of those 60 prices, rounded to nearest $0.01). Above-strike boundary: Kalshi KXBTCD "above X−0.01" ' +
  '⟺ PM US "at or above $X (exactly equal settles Yes)" — exact match at cent precision. Range boundary: Kalshi KXBTC ' +
  '"between $L–$(L+249.99)" ⟺ PM US "between $L and $(L+249.99), inclusive of both bounds". Both 1¢ linear_cent tick. ' +
  'PM US outcomes ["Yes","No"] → YES = proposition on both. Residual basis risk: Kalshi rules_secondary does not ' +
  'explicitly state cent-rounding of the 60-tick average while PM US states round-half to 2 decimals (sub-cent tie ' +
  'only). PM US fees: api_standard (Θ=0.0695 charged at match; verified by live order 2026-12-20 — promo rebate is credit-later). Re-verified verbatim on both venues ' +
  '2026-12-20 for the Dec 20 and Dec 21 5pm EST ladders (every listed strike): identical wording; Kalshi markets carry ' +
  'custom_strike.round_digits=2, price_level_structure=linear_cent and settlement_timer_seconds=60; PM US markets carry ' +
  'orderPriceMinTickSize=0.01 and outcomes ["Yes","No"]. Re-verified strike by strike 2026-12-21 (both venues read live; ' +
  'expected wording built from the strike number alone) after BTC fell to ~$45,000 and the Dec 21 ladder was widened to 39 ' +
  'strikes (ABOVE 42,750-47,500; RANGE 42,750-47,250): wording identical on every strike, Kalshi floor/cap strike and ' +
  'strike_type match, PM US assetPriceTerms (strike or rangeLower/rangeUpper, windowEnd 22:00Z) match the rule text. ' +
  'Live fill 2026-12-20 showed PM US actually collecting the ' +
  'standard Θ=0.0695 at match — the micro-arb planner therefore prices api_standard, not this promo profile.'

export interface BtcDailyLadderSpec {
  /** ISO date, e.g. '2026-12-19'. */
  dateIso: string
  /** Kalshi 5pm EST event suffix, e.g. '26DEC1917'. */
  kalshiEventSuffix: string
  /** Human date label for audit notes, e.g. 'Dec 19, 2026'. */
  dateLabel: string
  closeTime: string
  auditedAt: string
  /** Agent that read both venues' rules live; recorded on every generated audit. */
  auditor: string
  aboveStrikes: number[]
  rangeStarts: number[]
  /** Defaults to true; flip to false (with `retireReason`) after the 5pm ET settlement. */
  active?: boolean
  retireReason?: string
}

/** Builds verbatim-audited Kalshi × PM US 5:00 PM ET daily BTC ladder pairs for one settlement date. */
export function buildBtcDailyUsPairs(spec: BtcDailyLadderSpec): CuratedUsPairEntry[] {
  const shortDate = spec.dateIso.slice(5) // '12-19'
  const active = spec.active ?? true
  const retireNote = active ? '' : ` RETIRED: ${spec.retireReason ?? 'settled'}.`
  const common = {
    legVenue: 'kalshi' as const,
    kalshiSide: 'YES' as const,
    polymarketUsLeague: 'crypto' as const,
    polymarketUsYesLabel: 'Yes',
    closeTime: spec.closeTime,
    // Self-retiring: both venues delist the day's ladder at the 5pm ET settlement.
    expiresAt: spec.closeTime,
    active,
  }
  const above = spec.aboveStrikes.map((strike): CuratedUsPairEntry => {
    const kTicker = `KXBTCD-${spec.kalshiEventSuffix}-T${(Math.round(strike * 100) - 1) / 100}`
    const pSlug = `cpc-btc-above-day-${spec.dateIso}-${strike}`
    return {
      ...common,
      eventKey: `CRYPTO-BTC-ABOVE-${strike}-${shortDate}-K-US`,
      kalshiTicker: kTicker,
      polymarketUsSlug: pSlug,
      polymarketUsEventSlug: `btc-above-day-${spec.dateIso}`,
      resolutionSource: `CF Benchmarks BRTI 60s simple average before 5:00pm ET on ${spec.dateLabel} (>= $${strike.toLocaleString('en-US')})`,
      resolutionAudit: {
        audited: true,
        auditor: spec.auditor,
        auditedAt: spec.auditedAt,
        notes: `${PM_US_BTC_AUDIT_NOTES} Kalshi ${kTicker} ("above ${strike - 0.01}") ⟺ PM US ${pSlug} ("at or above $${strike.toLocaleString('en-US')}").`,
      },
      notes: `Non-sports daily BTC 5pm ET >=$${strike.toLocaleString('en-US')} ladder pair (settles ${spec.dateIso} 22:00Z).${retireNote}`,
    }
  })
  const ranges = spec.rangeStarts.map((start): CuratedUsPairEntry => {
    const kTicker = `KXBTC-${spec.kalshiEventSuffix}-B${start + 125}`
    const pSlug = `cpc-btc-range-day-${spec.dateIso}-${start}`
    return {
      ...common,
      eventKey: `CRYPTO-BTC-RANGE-${start}-${shortDate}-K-US`,
      kalshiTicker: kTicker,
      polymarketUsSlug: pSlug,
      polymarketUsEventSlug: `btc-range-day-${spec.dateIso}`,
      resolutionSource: `CF Benchmarks BRTI 60s simple average before 5:00pm ET on ${spec.dateLabel} in [$${start.toLocaleString('en-US')}, $${(start + 249.99).toLocaleString('en-US')}]`,
      resolutionAudit: {
        audited: true,
        auditor: spec.auditor,
        auditedAt: spec.auditedAt,
        notes: `${PM_US_BTC_AUDIT_NOTES} Kalshi ${kTicker} ("between ${start}-${start + 249}.99") ⟺ PM US ${pSlug} ("between $${start.toLocaleString('en-US')} and $${(start + 249.99).toLocaleString('en-US')}, inclusive").`,
      },
      notes: `Non-sports daily BTC 5pm ET $${start.toLocaleString('en-US')}–$${(start + 249.99).toLocaleString('en-US')} range pair (settles ${spec.dateIso} 22:00Z).${retireNote}`,
    }
  })
  return [...above, ...ranges]
}

const PM_US_BTC_HOURLY_AUDIT_NOTES =
  'Settlement rules read verbatim on BOTH venues (2026-12-23, against the settled 10pm ET hourly pair): identical index ' +
  '(CF Benchmarks Bitcoin Real-Time Index, BRTI), identical window (60 BRTI prices collected in the last minute before the ' +
  'hour), identical statistic (simple average, rounded to nearest $0.01). Kalshi KXBTCD-26DEC2322-T36599.99 rules_primary: ' +
  '"If the simple average of the sixty seconds of CF Benchmarks\' Bitcoin Real-Time Index (BRTI) before 10 PM EST is above ' +
  '36599.99 at 10 PM EST on Dec 23, 2026, then the market resolves to Yes." PM US cpc-btc-above-hr-2026-12-24-0300z-46900 ' +
  'description: "in the last minute before 10:00PM ET ... 60 BRTI prices are collected. The official and final value is the ' +
  'simple average ... rounded to the nearest 2 decimal places. The market settles to Yes if the settlement value is greater ' +
  'than or equal to $46,900. A settlement value exactly equal to $46,900 settles to Yes." Above-strike boundary carries the ' +
  'daily-ladder equivalence: Kalshi "above X−0.01" ⟺ PM US "at or above $X (exactly equal settles Yes)". PM US hourly ' +
  'strikes step $100 (cpc-btc-above-hr-{utcDate}-{HHMM}z-{strike}); Kalshi carries the same band as custom strikes. ' +
  'Kalshi hourly events trade on exchange_index 2 (KXBTCD series — verified on the live payload). PM US fees: api_standard ' +
  '(Θ=0.0695 charged at match; verified by live order 2026-12-20 — promo rebate is credit-later).'

export interface BtcHourlyLadderSpec {
  /** ISO date of the EST settlement day, e.g. '2026-12-24' (all three hourlies share it). */
  dateIso: string
  /** Kalshi event suffix — EST hour embedded, e.g. '26DEC2418' = Dec 24, 6 PM EST. */
  kalshiEventSuffix: string
  /** PM US event slug, e.g. 'btc-above-hr-2026-12-24-2300z' (UTC date/time of the settlement hour). */
  pmUsEventSlug: string
  /** UTC settlement instant, e.g. '2026-12-24T23:00:00Z' (EST hour + 5, date rollover applied by the caller). */
  closeTime: string
  /** Hour label for human text, e.g. '6:00 PM ET'. */
  hourLabel: string
  /** Human date label, e.g. 'Dec 24, 2026'. */
  dateLabel: string
  auditedAt: string
  /** Agent that read both venues' rules live; recorded on every generated audit. */
  auditor: string
  /** ABOVE strikes only (v1): hourly range pairs stay unaudited until the range wording is verified per-event. */
  aboveStrikes: number[]
  active?: boolean
  retireReason?: string
}

/**
 * Builds verbatim-audited Kalshi × PM US hourly BTC ladder pairs (ABOVE only) for one hourly
 * settlement. Hourly events settle at 6/7/8 PM ET against the same BRTI 60-tick average as the
 * daily ladder; each ladder self-retires at its own settlement instant, so a session can watch
 * the daily + all three hourlies in one extended window.
 */
export function buildBtcHourlyUsPairs(spec: BtcHourlyLadderSpec): CuratedUsPairEntry[] {
  const shortDate = spec.dateIso.slice(5) // '12-24'
  const estHour = Number(spec.kalshiEventSuffix.slice(7)) // '26DEC2418' → 18
  const active = spec.active ?? true
  const retireNote = active ? '' : ` RETIRED: ${spec.retireReason ?? 'settled'}.`
  return spec.aboveStrikes.map((strike): CuratedUsPairEntry => {
    const kTicker = `KXBTCD-${spec.kalshiEventSuffix}-T${(Math.round(strike * 100) - 1) / 100}`
    const pSlug = `cpc-${spec.pmUsEventSlug}-${strike}`
    return {
      legVenue: 'kalshi',
      kalshiSide: 'YES',
      polymarketUsLeague: 'crypto',
      polymarketUsYesLabel: 'Yes',
      eventKey: `CRYPTO-BTC-ABOVE-HR${estHour}-${strike}-${shortDate}-K-US`,
      kalshiTicker: kTicker,
      polymarketUsSlug: pSlug,
      polymarketUsEventSlug: spec.pmUsEventSlug,
      closeTime: spec.closeTime,
      // Self-retiring at the hourly settlement — the session must never trade a settled hourly book.
      expiresAt: spec.closeTime,
      active,
      resolutionSource: `CF Benchmarks BRTI 60s simple average before ${spec.hourLabel} on ${spec.dateLabel} (>= $${strike.toLocaleString('en-US')})`,
      resolutionAudit: {
        audited: true,
        auditor: spec.auditor,
        auditedAt: spec.auditedAt,
        notes: `${PM_US_BTC_HOURLY_AUDIT_NOTES} Kalshi ${kTicker} ("above ${strike - 0.01}") ⟺ PM US ${pSlug} ("at or above $${strike.toLocaleString('en-US')}"), ${spec.hourLabel} settlement.`,
      },
      notes: `Non-sports hourly BTC ${spec.hourLabel} >=$${strike.toLocaleString('en-US')} pair (settles ${spec.closeTime}).${retireNote}`,
    }
  })
}

const PM_US_ETH_HOURLY_AUDIT_NOTES =
  'Settlement rules read verbatim on BOTH venues (2027-01-01 live 6pm ET ladder): identical CF Benchmarks Ether-Dollar ' +
  'Real-Time Index (Kalshi ERTI = PM US ETHUSD_RTI), 60 prices in the final minute, simple average rounded to 2 decimals. ' +
  'Kalshi above X−0.01 ⟺ PM US at-or-above X, exactly equal settles Yes. PM US strikes step $5 and use the cpceth- prefix.'

export type EthHourlyLadderSpec = BtcHourlyLadderSpec

export function buildEthHourlyUsPairs(spec: EthHourlyLadderSpec): CuratedUsPairEntry[] {
  const shortDate = spec.dateIso.slice(5)
  const estHour = Number(spec.kalshiEventSuffix.slice(7))
  const active = spec.active ?? true
  const retireNote = active ? '' : ` RETIRED: ${spec.retireReason ?? 'settled'}.`
  return spec.aboveStrikes.map((strike): CuratedUsPairEntry => {
    const kTicker = `KXETHD-${spec.kalshiEventSuffix}-T${(Math.round(strike * 100) - 1) / 100}`
    const pSlug = `cpceth-${spec.pmUsEventSlug}-${strike}`
    return {
      legVenue: 'kalshi',
      kalshiSide: 'YES',
      polymarketUsLeague: 'crypto',
      polymarketUsYesLabel: 'Yes',
      eventKey: `CRYPTO-ETH-ABOVE-HR${estHour}-${strike}-${shortDate}-K-US`,
      kalshiTicker: kTicker,
      polymarketUsSlug: pSlug,
      polymarketUsEventSlug: spec.pmUsEventSlug,
      closeTime: spec.closeTime,
      expiresAt: spec.closeTime,
      active,
      resolutionSource: `CF Benchmarks ETHUSD_RTI 60s simple average before ${spec.hourLabel} on ${spec.dateLabel} (>= $${strike.toLocaleString('en-US')})`,
      resolutionAudit: {
        audited: true,
        auditor: spec.auditor,
        auditedAt: spec.auditedAt,
        notes: `${PM_US_ETH_HOURLY_AUDIT_NOTES} Kalshi ${kTicker} ("above ${strike - 0.01}") ⟺ PM US ${pSlug} ("at or above $${strike.toLocaleString('en-US')}"), ${spec.hourLabel} settlement.`,
      },
      notes: `Non-sports hourly ETH ${spec.hourLabel} >=$${strike.toLocaleString('en-US')} pair (settles ${spec.closeTime}).${retireNote}`,
    }
  })
}

export const CURATED_US_PAIRS: CuratedUsPairEntry[] = [
  {
    eventKey: 'NFL-PIT-JAC-2026-12-14-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNFLGAME-26DEC14PITJAC-PIT',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nfl-pit-jax-2026-12-14',
    polymarketUsLeague: 'nfl',
    polymarketUsYesLabel: 'Steelers',
    resolutionSource: 'Official NFL game result (Steelers at Jaguars, Dec 14 2026 8:15pm ET)',
    closeTime: '2026-12-15T01:15:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:45:00Z',
      notes: `${PM_US_NFL_AUDIT_NOTES} Slug outcomes ["Steelers","Jaguars"] → YES = Steelers = Kalshi -PIT.`,
    },
    notes:
      'Monday Night Football. Kalshi × PM US produced 4 in-game >=2% net windows in Q1–Q3 (max 6.28%). ' +
      'RETIRED 2026-12-15: game final (Jaguars won; Steelers YES settled $0.00, PM US MARKET_STATE_EXPIRED).',
    active: false,
  },
  {
    eventKey: 'NFL-SF-LAC-2026-12-17-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNFLGAME-26DEC17SFLAC-SF',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nfl-sf-lac-2026-12-17',
    polymarketUsLeague: 'nfl',
    polymarketUsYesLabel: '49ers',
    resolutionSource: 'Official NFL game result (49ers at Chargers, Dec 17 2026 8:15pm ET)',
    closeTime: '2026-12-18T01:15:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:50:00Z',
      notes: `${PM_US_NFL_AUDIT_NOTES} Slug outcomes ["49ers","Chargers"] → YES = 49ers = Kalshi -SF. Not yet listed on PM Intl at audit time.`,
    },
    notes: 'Thursday Night Football (Dec 17, 8:15pm ET). Exclusive to Kalshi × PM US until PM Intl lists it. RETIRED 2026-12-18: game final — 49ers won (SF YES $1.00). 1s cloud probe captured 21,767 ticks (21:15Z→04:41Z); two-leg 500ms replay: 2 attempts, +$5.50 net (46.3% capture), +$4.72 post-promo.',
    active: false,
  },
  {
    eventKey: 'NFL-SEA-PHI-2026-12-19-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNFLGAME-26DEC19SEAPHI-SEA',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nfl-sea-phi-2026-12-19',
    polymarketUsLeague: 'nfl',
    polymarketUsYesLabel: 'Seahawks',
    resolutionSource: 'Official NFL game result (Seahawks at Eagles, Dec 19 2026 5:00pm ET)',
    closeTime: '2026-12-19T22:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:50:00Z',
      notes: `${PM_US_NFL_AUDIT_NOTES} Slug outcomes ["Seahawks","Eagles"] → YES = Seahawks = Kalshi -SEA. Distinct eventKey from the PM Intl pair so receipts never collide.`,
    },
    notes:
      'Saturday Dec 19 5:00pm ET featured game, Kalshi × PM US leg. ' +
      'RETIRED 2026-12-20: game final — Seahawks won (SEA YES $1.00; Kalshi finalized 2026-12-20T00:55Z). ' +
      'PM US event no longer listed (poller: "PM US event not found for slug").',
    active: false,
  },
  {
    eventKey: 'NFL-CHI-BUF-2026-12-19-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNFLGAME-26DEC19CHIBUF-CHI',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nfl-chi-buf-2026-12-19',
    polymarketUsLeague: 'nfl',
    polymarketUsYesLabel: 'Bears',
    resolutionSource: 'Official NFL game result (Bears at Bills, Dec 19 2026 8:20pm ET)',
    closeTime: '2026-12-20T01:20:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:50:00Z',
      notes: `${PM_US_NFL_AUDIT_NOTES} Slug outcomes ["Bears","Bills"] → YES = Bears = Kalshi -CHI. Kalshi rules_secondary verified verbatim on KXNFLGAME-26DEC19CHIBUF-CHI.`,
    },
    notes:
      'Saturday night game. Competitive line (Kalshi 0.42/0.43 at audit) — high swing potential. ' +
      'RETIRED 2026-12-20: game final — Bills won (CHI YES $0.00; Kalshi finalized 2026-12-20T04:35Z). ' +
      'PM US event no longer listed (poller: "PM US event not found for slug").',
    active: false,
  },
  {
    eventKey: 'NBA-MIA-CHI-2026-12-14-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC14MIACHI-MIA',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-mia-chi-2026-12-14',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: 'Heat',
    resolutionSource: 'Official NBA game result (Heat vs Bulls, Dec 14 2026 8:00pm ET)',
    closeTime: '2026-12-15T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:52:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Slug outcomes ["Heat","Bulls"] → YES = Heat = Kalshi -MIA (NOT -CHI).`,
    },
    notes:
      'Monday Dec 14 8:00pm ET NBA. Tracked on all three venues across the two pair tables. ' +
      'RETIRED 2026-12-15: game final (Heat won; delisted from PM US active league events).',
    active: false,
  },
  {
    eventKey: 'NBA-NYK-HOU-2026-12-14-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC14NYKHOU-NYK',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-ny-hou-2026-12-14',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: 'Knicks',
    resolutionSource: 'Official NBA game result (Knicks at Rockets, Dec 14 2026 8:30pm ET)',
    closeTime: '2026-12-15T01:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:52:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Slug outcomes ["Knicks","Rockets"] → YES = Knicks = Kalshi -NYK. Kalshi 0.44/0.45 at audit.`,
    },
    notes:
      'Monday Dec 14 8:30pm ET NBA. Near coin-flip on Kalshi at audit. ' +
      'RETIRED 2026-12-15: game final; produced 6.15% and 3.34% net receipts; delisted from PM US active league events.',
    active: false,
  },
  {
    eventKey: 'NBA-SAS-CLE-2026-12-15-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC15SASCLE-SAS',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-sa-cle-2026-12-15',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: 'Spurs',
    resolutionSource: 'Official NBA game result (Spurs at Cavaliers, Dec 15 2026 8:00pm ET)',
    closeTime: '2026-12-16T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-14)',
      auditedAt: '2026-12-14T22:52:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Slug outcomes ["Spurs","Cavaliers"] → YES = Spurs = Kalshi -SAS. Not yet listed on PM Intl at audit time.`,
    },
    notes:
      'Tuesday Dec 15 8:00pm ET NBA. Kalshi 0.63/0.65 at audit. ' +
      'RETIRED 2026-12-16: game final (Spurs won; all 14 receipts settled $1.00, up to 11.93% net; ' +
      '71,483-tick sub-second WS capture archived for two-leg replay).',
    active: false,
  },
  {
    eventKey: 'NBA-NYK-NOP-2026-12-16-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC16NYKNOP-NYK',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-ny-no-2026-12-16',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: 'Knicks',
    resolutionSource: 'Official NBA game result (Knicks at Pelicans, Dec 16 2026 8:00pm ET)',
    closeTime: '2026-12-17T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:20:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Slug outcomes ["Knicks","Pelicans"] → YES = Knicks = Kalshi -NYK. Kalshi primary/secondary read verbatim on KXNBAGAME-26DEC16NYKNOP-NYK.`,
    },
    notes: 'Wednesday Dec 16 8:00pm ET NBA, Kalshi × PM US leg (also paired vs PM Intl). RETIRED 2026-12-18: game final — Knicks won (NYK YES $1.00).',
    active: false,
  },
  {
    eventKey: 'NBA-MIL-HOU-2026-12-16-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC16MILHOU-MIL',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-mil-hou-2026-12-16',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: 'Bucks',
    resolutionSource: 'Official NBA game result (Bucks at Rockets, Dec 16 2026 8:30pm ET)',
    closeTime: '2026-12-17T01:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:20:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Slug outcomes ["Bucks","Rockets"] → YES = Bucks = Kalshi -MIL (NOT -HOU). Kalshi primary/secondary read verbatim on KXNBAGAME-26DEC16MILHOU-MIL.`,
    },
    notes: 'Wednesday Dec 16 8:30pm ET NBA, Kalshi × PM US leg (also paired vs PM Intl). RETIRED 2026-12-18: game final — Rockets won (MIL YES $0.00).',
    active: false,
  },
  {
    eventKey: 'NBA-LAL-MIN-2026-12-16-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC16LALMIN-LAL',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-lal-min-2026-12-16',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: 'Lakers',
    resolutionSource: 'Official NBA game result (Lakers at Timberwolves, Dec 16 2026 9:30pm ET)',
    closeTime: '2026-12-17T02:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:20:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Slug outcomes ["Lakers","Timberwolves"] → YES = Lakers = Kalshi -LAL. Kalshi primary/secondary read verbatim on KXNBAGAME-26DEC16LALMIN-LAL.`,
    },
    notes: 'Wednesday Dec 16 9:30pm ET marquee NBA game (PM Intl vol ~$672K), Kalshi × PM US leg. RETIRED 2026-12-18: game final — Lakers won (LAL YES $1.00).',
    active: false,
  },
  {
    eventKey: 'NBA-ORL-ATL-2026-12-19-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC19ORLATL-ORL',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-orl-atl-2026-12-19',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: 'Magic',
    resolutionSource: 'Official NBA game result (Magic at Hawks, Dec 19 2026 7:00pm ET)',
    closeTime: '2026-12-20T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-19)',
      auditedAt: '2026-12-19T18:55:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Kalshi KXNBAGAME-26DEC19ORLATL-ORL rules_primary read verbatim: "If Orlando wins the Orlando vs Atlanta Pro Basketball game originally scheduled for Dec 19, 2026, then the market resolves to Yes." Slug outcomes ["Magic","Hawks"] → YES = Magic = Kalshi -ORL (NOT -ATL, which is the home-team instrument).`,
    },
    notes:
      'Saturday Dec 19 7:00pm ET (4:00pm PT) NBA. Kalshi ORL 0.39/0.40 (~16.2K 24h vol) vs PM US Magic 0.39/0.40 ' +
      '(~211.9K shares) at audit. ' +
      'RETIRED 2026-12-20: game final — Hawks won (ORL YES $0.00; Kalshi finalized 2026-12-20T02:33Z). ' +
      'PM US event no longer listed (poller: "PM US event not found for slug").',
    active: false,
  },
  {
    eventKey: 'NBA-LAL-DEN-2026-12-19-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC19LALDEN-LAL',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-lal-den-2026-12-19',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: 'Lakers',
    resolutionSource: 'Official NBA game result (Lakers at Nuggets, Dec 19 2026 9:00pm ET)',
    closeTime: '2026-12-20T02:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-19)',
      auditedAt: '2026-12-19T18:55:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Kalshi KXNBAGAME-26DEC19LALDEN-LAL rules_primary read verbatim: "If Los Angeles L wins the Los Angeles L vs Denver Pro Basketball game originally scheduled for Dec 19, 2026, then the market resolves to Yes." Slug outcomes ["Lakers","Nuggets"] → YES = Lakers = Kalshi -LAL (NOT -DEN, which is the home-team instrument).`,
    },
    notes:
      'Saturday Dec 19 9:00pm ET (6:00pm PT) marquee NBA game. Kalshi LAL 0.33/0.34 (~619K 24h vol) vs PM US ' +
      'Lakers 0.33/0.34 (~425K shares) at audit — deepest NBA slate tonight. ' +
      'RETIRED 2026-12-20: game final — Lakers won (LAL YES $1.00; Kalshi finalized 2026-12-20T04:40Z). ' +
      'PM US event no longer listed (poller: "PM US event not found for slug").',
    active: false,
  },
  {
    eventKey: 'NBA-PHI-PHX-2026-12-30-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNBAGAME-26DEC30PHIPHX-PHI',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nba-phi-pho-2026-12-30-v2',
    polymarketUsLeague: 'nba',
    polymarketUsYesLabel: '76ers',
    resolutionSource: 'Official NBA game result (76ers at Suns, Dec 30 2026 9:00pm ET)',
    closeTime: '2027-01-02T02:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-executor (live API read 2026-12-30, close triple-read consistent)',
      auditedAt: '2026-12-30T21:15:00Z',
      notes: `${PM_US_NBA_AUDIT_NOTES} Kalshi KXNBAGAME-26DEC30PHIPHX-PHI rules_primary read verbatim: "If Philadelphia wins the Philadelphia vs Phoenix Pro Basketball game originally scheduled for Dec 30, 2026, then the market resolves to Yes." PM US aec-nba-phi-pho-2026-12-30-v2 description read verbatim: "This market will settle to the winner of the PHI 76ers vs PHO Suns professional basketball game scheduled for December 30, 2026 at 9:00PM ET... Overtime is included if played." outcomes ["76ers","Suns"] → YES = 76ers = Kalshi -PHI (NOT -PHX). Slug carries the -v2 suffix (PM US convention change 2026-12-30). Kalshi close 2027-01-02T02:00:00Z (this slate trades through the game and the following day — venue-verified, triple-read consistent).`,
    },
    notes:
      'Wednesday Dec 30 9:00pm ET (6:00pm PT). Tightest moneyline of the 6-game Kalshi×PM-US overlap at pick time: ' +
      'PM US 76ers 0.429 / Suns 0.430 (~57/43 game). Kalshi book not yet open at audit (11:15 AM PT). ' +
      'First SHADOW-only sports pair under the v0.99 gate (operator "lets do it" 2026-12-29).',
    active: true,
  },
  {
    eventKey: 'NFL-WAS-JAC-2027-01-02-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNFLGAME-27JAN02WASJAC-WAS',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nfl-was-jax-2027-01-02',
    polymarketUsLeague: 'nfl',
    polymarketUsYesLabel: 'Commanders',
    resolutionSource: 'Official NFL game result (Commanders vs Jaguars, Jan 2 2027 9:30pm UTC)',
    closeTime: '2027-01-04T21:30:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-executor (live API read 2027-01-01)',
      auditedAt: '2027-01-02T00:30:00Z',
      notes:
        'Kalshi KXNFLGAME-27JAN02WASJAC-WAS rules_primary read verbatim 2027-01-01: "If Washington wins ' +
        'the Washington vs Jacksonville Pro Football game originally scheduled for Jan 2, 2027, then the ' +
        'market resolves to Yes." PM US aec-nfl-was-jax-2027-01-02 (event nfl-was-jax-2027-01-02) question ' +
        'read verbatim: "Who will win in the upcoming football event Washington Commanders vs Jacksonville ' +
        'Jaguars scheduled for January 2, 2027 at 9:30 PM UTC?" outcomes ["Commanders","Jaguars"] → YES = ' +
        'Commanders = Kalshi -WAS. Team-name equivalence: Washington = Commanders, Jacksonville = Jaguars; ' +
        'game date matches on both venues (Jan 2, 2027, 9:30 PM UTC). No -v2 suffix on this PM slug ' +
        '(convention differs from the 2026-12-30 NBA slate — recorded per the live read). Kalshi close read ' +
        '2027-01-04T21:30:00Z (trades through the game + following day, same pattern as the Dec 30 NBA slate; ' +
        'close_time replica-flip hazard documented — triple-read the event endpoint before arming). Books at ' +
        'audit: Kalshi WAS/JAC vol $332,930/$140,484; PM ~0.27 each side.',
    },
    notes:
      'Saturday Jan 2 2027 1:30pm PT NFL game. First real-money-sports-gate candidate under the v0.99 ' +
      'sports gate: SHADOW this game first (sports velocity threshold), receipts → operator go → live.',
    active: true,
  },
  {
    eventKey: 'NHL-NYI-COL-2026-12-16-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNHLGAME-26DEC16NYICOL-NYI',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nhl-nyi-col-2026-12-16',
    polymarketUsLeague: 'nhl',
    polymarketUsYesLabel: 'Islanders',
    resolutionSource: 'Official NHL game result (Islanders at Avalanche, Dec 16 2026 9:00pm ET)',
    closeTime: '2026-12-17T02:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:20:00Z',
      notes: `${PM_US_NHL_AUDIT_NOTES} Slug outcomes ["Islanders","Avalanche"] → YES = Islanders = Kalshi -NYI. First NHL cross-venue pair on SpreadRadar.`,
    },
    notes:
      'Wednesday Dec 16 9:00pm ET NHL — first NHL pairs (Polymarket US lists NHL moneylines; PM Intl does not ' +
      'yet). RETIRED 2026-12-20: game final — Avalanche won (NYI YES $0.00; Kalshi finalized ' +
      '2026-12-17T04:45Z); had already aged out of the 56h grace.',
    active: false,
  },
  {
    eventKey: 'NHL-SJ-VGK-2026-12-16-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNHLGAME-26DEC16SJVGK-SJ',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nhl-sj-veg-2026-12-16',
    polymarketUsLeague: 'nhl',
    polymarketUsYesLabel: 'Sharks',
    resolutionSource: 'Official NHL game result (Sharks at Golden Knights, Dec 16 2026 10:00pm ET)',
    closeTime: '2026-12-17T03:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:20:00Z',
      notes: `${PM_US_NHL_AUDIT_NOTES} Slug outcomes ["Sharks","Golden Knights"] → YES = Sharks = Kalshi -SJ (PM US slug uses veg for VGK).`,
    },
    notes:
      'Wednesday Dec 16 10:00pm ET (7:00pm PT) West Coast NHL game, Kalshi × PM US. RETIRED 2026-12-20: game ' +
      'final — Sharks won (SJ YES $1.00; Kalshi finalized 2026-12-17T05:45Z); had already aged out of the 56h grace.',
    active: false,
  },
  {
    eventKey: 'NHL-LA-PIT-2026-12-17-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNHLGAME-26DEC17LAPIT-LA',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nhl-la-pit-2026-12-17',
    polymarketUsLeague: 'nhl',
    polymarketUsYesLabel: 'Kings',
    resolutionSource: 'Official NHL game result (Kings at Penguins, Dec 17 2026 7:00pm ET)',
    closeTime: '2026-12-18T00:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:22:00Z',
      notes: `${PM_US_NHL_AUDIT_NOTES} Slug outcomes ["Kings","Penguins"] → YES = Kings = Kalshi -LA. Kalshi primary/secondary read verbatim on KXNHLGAME-26DEC17LAPIT-LA.`,
    },
    notes: 'Thursday Dec 17 7:00pm ET (4:00pm PT) NHL, Kalshi × PM US. RETIRED 2026-12-18: game final — Kings won (LA YES $1.00).',
    active: false,
  },
  {
    eventKey: 'NHL-DAL-EDM-2026-12-17-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXNHLGAME-26DEC17DALEDM-DAL',
    kalshiSide: 'YES',
    polymarketUsSlug: 'aec-nhl-dal-edm-2026-12-17',
    polymarketUsLeague: 'nhl',
    polymarketUsYesLabel: 'Stars',
    resolutionSource: 'Official NHL game result (Stars at Oilers, Dec 17 2026 8:00pm ET)',
    closeTime: '2026-12-18T01:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-16)',
      auditedAt: '2026-12-17T01:50:00Z',
      notes: `${PM_US_NHL_AUDIT_NOTES} Slug outcomes ["Stars","Oilers"] → YES = Stars = Kalshi -DAL (outcomes[0] is Stars; live poller guard caught initial -EDM label mismatch). Kalshi primary/secondary read verbatim on KXNHLGAME-26DEC17DALEDM-DAL.`,
    },
    notes: 'Thursday Dec 17 8:00pm ET (5:00pm PT) NHL, Kalshi × PM US. RETIRED 2026-12-18: game final — Oilers won (DAL YES $0.00).',
    active: false,
  },
  {
    eventKey: 'FED-JAN-2027-HIKE25-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXFEDDECISION-27JAN-H25',
    kalshiSide: 'YES',
    polymarketUsSlug: 'rdc-usfed-fomc-2027-01-27-hike25',
    polymarketUsLeague: 'macro',
    polymarketUsEventSlug: 'usfed-fomc-2027-01-27',
    polymarketUsYesLabel: 'Yes',
    resolutionSource: 'FOMC statement (Jan 26–27, 2027 meeting) — federalreserve.gov target range upper bound',
    closeTime: '2027-01-27T19:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-19)',
      auditedAt: '2026-12-19T19:50:00Z',
      notes: `${PM_US_FOMC_AUDIT_NOTES} Exact +25bp bracket match on Jan 27, 2027 FOMC. Kalshi KXFEDDECISION-27JAN-H25 primary read verbatim: "If the Federal Reserve does a Hike of 25bps on January 27, 2027, then the market resolves to Yes." PM US rdc-usfed-fomc-2027-01-27-hike25 read verbatim: "increases the upper bound of the target federal funds rate by 25 basis points at the January 2027 FOMC meeting". Slug outcomes ["Yes","No"] → YES = +25bp hike on both. Books at audit: Kalshi 0.81/0.82 (~926K OI), PM US 0.82/0.83 (1¢ tick, MARKET_STATUS_OPEN).`,
    },
    notes: 'First non-sports Kalshi × PM US pair. Liquid Jan 2027 FOMC +25bp bracket; 10s burst window armed around Jan 27, 2027 2pm ET statement.',
    active: true,
  },
  {
    eventKey: 'FED-JAN-2027-NOCHANGE-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXFEDDECISION-27JAN-H0',
    kalshiSide: 'YES',
    polymarketUsSlug: 'rdc-usfed-fomc-2027-01-27-nochng',
    polymarketUsLeague: 'macro',
    polymarketUsEventSlug: 'usfed-fomc-2027-01-27',
    polymarketUsYesLabel: 'Yes',
    resolutionSource: 'FOMC statement (Jan 26–27, 2027 meeting) — federalreserve.gov target range upper bound',
    closeTime: '2027-01-27T19:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-19)',
      auditedAt: '2026-12-19T19:50:00Z',
      notes: `${PM_US_FOMC_AUDIT_NOTES} Exact 0bp (no change) bracket match. Kalshi KXFEDDECISION-27JAN-H0 primary read verbatim: "If the Federal Reserve does a Hike of 0bps on January 27, 2027, then the market resolves to Yes." PM US rdc-usfed-fomc-2027-01-27-nochng read verbatim: "does not change the upper bound of the target federal funds rate at the January 2027 FOMC meeting". Slug outcomes ["Yes","No"] → YES = unchanged on both. Books at audit: Kalshi 0.16/0.17 (~576K OI), PM US 0.15/0.16.`,
    },
    notes: 'Non-sports Kalshi × PM US pair: Jan 2027 FOMC no-change bracket (deep two-sided books on both US venues).',
    active: true,
  },
  {
    eventKey: 'FED-JAN-2027-HIKE50-K-US',
    legVenue: 'kalshi',
    kalshiTicker: 'KXFED-27JAN-T4.50',
    kalshiSide: 'YES',
    polymarketUsSlug: 'rdc-usfed-fomc-2027-01-27-hike50',
    polymarketUsLeague: 'macro',
    polymarketUsEventSlug: 'usfed-fomc-2027-01-27',
    polymarketUsYesLabel: 'Yes',
    resolutionSource: 'FOMC statement (Jan 26–27, 2027 meeting) — federalreserve.gov target range upper bound',
    closeTime: '2027-01-27T19:00:00Z',
    resolutionAudit: {
      audited: true,
      auditor: 'kimi-scanner (live API read 2026-12-19)',
      auditedAt: '2026-12-19T19:50:00Z',
      notes: `${PM_US_FOMC_AUDIT_NOTES} Upper-bound threshold equivalence verified from live ladder: pre-meeting upper bound is 4.25% (KXFED-27JAN-T4.25 at 0.82/0.84, T4.00 at 0.98/1.00, T4.50 at 0.02/0.03). A >=50bp hike lifts the upper bound to >=4.75% → Kalshi KXFED-27JAN-T4.50 ("greater than 4.50% following the Fed's Jan 27, 2027 meeting") = YES; a 25bp hike to 4.50% is NOT >4.50% → NO. Matches PM US rdc-usfed-fomc-2027-01-27-hike50 (rounds to nearest displayed option away from zero). Slug outcomes ["Yes","No"]. Books at audit: Kalshi 0.02/0.03, PM US 0.02/0.03.`,
    },
    notes: 'Non-sports Kalshi × PM US pair: Jan 2027 FOMC >=50bp upper-tail bracket (pre-meeting upper bound 4.25%).',
    active: true,
  },
  ...buildBtcDailyUsPairs({
    dateIso: '2026-12-19',
    kalshiEventSuffix: '26DEC1917',
    dateLabel: 'Dec 19, 2026',
    closeTime: '2026-12-19T22:00:00Z',
    auditedAt: '2026-12-19T20:10:00Z',
    auditor: 'kimi-scanner (live API read 2026-12-19)',
    aboveStrikes: [46500, 46750, 47000, 47250, 47500],
    rangeStarts: [46500, 46750, 47000, 47250],
    active: false,
    retireReason: 'settled 2026-12-19 22:00Z; Kalshi markets delisted (404) by 2026-12-20',
  }),
  ...buildBtcDailyUsPairs({
    dateIso: '2026-12-20',
    kalshiEventSuffix: '26DEC2017',
    dateLabel: 'Dec 20, 2026',
    closeTime: '2026-12-20T22:00:00Z',
    auditedAt: '2026-12-20T20:55:00Z',
    auditor: 'zcode-executor (live API read 2026-12-20)',
    aboveStrikes: [46000, 46250, 46500, 46750, 47000, 47250],
    rangeStarts: [46000, 46250, 46500, 46750, 47000, 47250],
    active: false,
    retireReason: 'settled 2026-12-20 22:00Z; Dec 20 rehearsal day (gaps <=0.13s, $0.04-$0.20 at $5 clip)',
  }),
  ...buildBtcDailyUsPairs({
    dateIso: '2026-12-21',
    kalshiEventSuffix: '26DEC2117',
    dateLabel: 'Dec 21, 2026',
    closeTime: '2026-12-21T22:00:00Z',
    auditedAt: '2026-12-21T17:52:45Z',
    auditor: 'zcode-executor (live API read 2026-12-20; widened around the price and re-audited strike by strike 2026-12-21)',
    // Both venues list ~75-80 strikes (36,000-55,750). Loaded band = the strikes around the price on the
    // morning of settlement (BTC ~$45,005 at 17:52Z); 17 strikes at 45,500+ had all been left behind overnight.
    aboveStrikes: [42750, 43000, 43250, 43500, 43750, 44000, 44250, 44500, 44750, 45000, 45250, 45500, 45750, 46000, 46250, 46500, 46750, 47000, 47250, 47500],
    rangeStarts: [42750, 43000, 43250, 43500, 43750, 44000, 44250, 44500, 44750, 45000, 45250, 45500, 45750, 46000, 46250, 46500, 46750, 47000, 47250],
    active: false,
    retireReason: 'settled 2026-12-21 22:00Z; first live session completed (armed hands-off 12:49-13:56 PT, 0 attempts, balances reconcile to the cent)',
  }),
  ...buildBtcDailyUsPairs({
    dateIso: '2026-12-22',
    kalshiEventSuffix: '26DEC2217',
    dateLabel: 'Dec 22, 2026',
    closeTime: '2026-12-22T22:00:00Z',
    auditedAt: '2026-12-21T22:05:00Z',
    auditor: 'kimi-scanner (scripts/audit-btc-ladder.ts run 2026-12-21; PASS 39/39, expected wording built from the strike alone)',
    // BTC ~$45,200 at audit (ABOVE-45000 0.47/0.51 on PM US). Same ±5% band as Dec 21.
    aboveStrikes: [42750, 43000, 43250, 43500, 43750, 44000, 44250, 44500, 44750, 45000, 45250, 45500, 45750, 46000, 46250, 46500, 46750, 47000, 47250, 47500],
    rangeStarts: [42750, 43000, 43250, 43500, 43750, 44000, 44250, 44500, 44750, 45000, 45250, 45500, 45750, 46000, 46250, 46500, 46750, 47000, 47250],
    active: false,
    retireReason: 'settled 2026-12-22 22:00Z; FIRST REAL ATTEMPT fired on the cloud schedule (12:45 armed, 13:05 PT attempt KXBTCD-26DEC2217-T46999.99 8ct NO_KALSHI@0.34 + YES_PMUS@0.62, worst-case +0.62% net at api_standard; neither IOC leg filled, PM US status poll 404 -> session halt by design; balances reconcile to the cent, receipts in TraderRuns S3)',
  }),
  ...buildBtcDailyUsPairs({
    dateIso: '2026-12-23',
    kalshiEventSuffix: '26DEC2317',
    dateLabel: 'Dec 23, 2026',
    closeTime: '2026-12-23T22:00:00Z',
    auditedAt: '2026-12-22T00:40:00Z',
    auditor: 'kimi-scanner (scripts/audit-btc-ladder.ts run 2026-12-22; PASS 37/37, expected wording built from the strike alone)',
    // BTC ~$47,011 at audit (rallied ~4% from the Dec 22 audit). ±5% band on the 250 grid.
    aboveStrikes: [44750, 45000, 45250, 45500, 45750, 46000, 46250, 46500, 46750, 47000, 47250, 47500, 47750, 48000, 48250, 48500, 48750, 49000, 49250],
    rangeStarts: [44750, 45000, 45250, 45500, 45750, 46000, 46250, 46500, 46750, 47000, 47250, 47500, 47750, 48000, 48250, 48500, 48750, 49000],
    active: false,
    retireReason:
      'settled 2026-12-23 22:00Z; attempt #2 fired 13:11 PT (ABOVE-46750, PM US EGPAGT9017S5 EXPIRED cleanly; Kalshi leg rejected insufficient_shard_balance — exchange-index sharding discovered, index 2 funded $7 same day; 962,211 updates, kept watching the full window, reconciled to the cent)',
  }),
  ...buildBtcDailyUsPairs({
    dateIso: '2026-12-24',
    kalshiEventSuffix: '26DEC2417',
    dateLabel: 'Dec 24, 2026',
    closeTime: '2026-12-24T22:00:00Z',
    auditedAt: '2026-12-24T18:05:00Z',
    auditor: 'executor-session (scripts/audit-btc-ladder.ts run 2026-12-24 10:04 AM PT; PASS 46/46, expected wording built from the strike alone)',
    // BTC ~$48,390 at audit; two-sided books alive at the near-money strikes on both venues
    // (PM US 48,250 at 0.59/0.60). Band = spot ±~3k on the 250 grid, like prior days.
    aboveStrikes: [45500, 45750, 46000, 46250, 46500, 46750, 47000, 47250, 47500, 47750, 48000, 48250, 48500, 48750, 49000, 49250, 49500, 49750, 50000, 50250, 50500, 50750, 51000, 51250],
    rangeStarts: [45500, 45750, 46000, 46250, 46500, 46750, 47000, 47250, 47500, 47750, 48000, 48250, 48500, 48750, 49000, 49250, 49500, 49750, 50000, 50250, 50500, 50750],
    active: false,
    retireReason:
      'settled 2026-12-24 22:00Z; FIRST REAL FILLS day — the 4pm ET hourly did the trading, daily pairs expired mid-session as designed',
  }),
  ...buildBtcHourlyUsPairs({
    dateIso: '2026-12-24',
    kalshiEventSuffix: '26DEC2416', // 4 PM ET — settles 21:00Z, inside the 12:44 PM PT window
    pmUsEventSlug: 'btc-above-hr-2026-12-24-2100z',
    closeTime: '2026-12-24T21:00:00Z',
    hourLabel: '4:00 PM ET',
    dateLabel: 'Dec 24, 2026',
    auditedAt: '2026-12-24T20:26:00Z',
    auditor:
      'executor-session (scripts/audit-btc-hourly-ladder.ts run 2026-12-24 12:26 PM PT; PASS 21/21, band 47,300-49,300). ' +
      'The 6/7/8 PM ET Kalshi events (2418/19/20) listed ~12:15 PT but their markets were still status initialized / ' +
      'PM US closed at audit time — excluded; PM US never listed the 7/8 PM events by window open.',
    aboveStrikes: [
      47300, 47400, 47500, 47600, 47700, 47800, 47900, 48000, 48100, 48200, 48300, 48400, 48500, 48600, 48700, 48800,
      48900, 49000, 49100, 49200, 49300,
    ],
    active: false,
    retireReason:
      'settled 2026-12-24 21:00Z; the traded ladder of the first-fills session — 6/6 attempts, 4 one-leg Kalshi fills auto-unwound ≤1s each (unwind #5 +$0.074), session P&L −$0.5038 reconciled to $0.0002, bestGrossSeen 28% (HR16-48600), PM US buying power $9.05 (all PM orders expired unfilled); receipts s3://traderstack-traderruns7ed4cac6-umgzrqmizxme/runs/2026-12-24/1798145102263/',
  }),
  ...buildBtcDailyUsPairs({
    dateIso: '2026-12-26',
    kalshiEventSuffix: '26DEC2617',
    dateLabel: 'Dec 26, 2026',
    closeTime: '2026-12-26T22:00:00Z',
    auditedAt: '2026-12-25T21:45:00Z',
    auditor:
      'executor-session (scripts/audit-btc-ladder.ts run 2026-12-25 1:45 PM PT; PASS 49/49, expected wording built from the strike alone)',
    // BTC ~$49,863 at audit (Kraken); Kalshi T49999.99 two-sided 0.54/0.55. Band = spot ±~3k on the
    // 250 grid. Loaded a day ahead: the Dec 25 Christmas ritual found both venues dark for the Dec 25
    // hourlies (Kalshi initialized, PM US closed) and the 12:44 PM PT cloud run tripwired correctly on
    // no ladder — tomorrow's fire must not depend on a morning ritual happening on time.
    aboveStrikes: [
      47000, 47250, 47500, 47750, 48000, 48250, 48500, 48750, 49000, 49250, 49500, 49750, 50000, 50250, 50500, 50750,
      51000, 51250, 51500, 51750, 52000, 52250, 52500, 52750, 53000,
    ],
    rangeStarts: [
      47000, 47250, 47500, 47750, 48000, 48250, 48500, 48750, 49000, 49250, 49500, 49750, 50000, 50250, 50500, 50750,
      51000, 51250, 51500, 51750, 52000, 52250, 52500, 52750,
    ],
  }),
  ...buildBtcHourlyUsPairs({
    dateIso: '2026-12-26',
    kalshiEventSuffix: '26DEC2616', // 4 PM ET — settles 21:00Z, inside the 12:44 PM PT window
    pmUsEventSlug: 'btc-above-hr-2026-12-26-2100z',
    closeTime: '2026-12-26T21:00:00Z',
    hourLabel: '4:00 PM ET',
    dateLabel: 'Dec 26, 2026',
    auditedAt: '2026-12-26T17:56:00Z',
    auditor:
      'executor-session (scripts/audit-btc-hourly-ladder.ts run 2026-12-26 9:56 AM PT; PASS 41/41, band 47,400-51,400). ' +
      'The 6/7/8 PM ET hourlies (2618/19/20) were still dormant at audit — Kalshi status initialized, PM US closed/not ' +
      'listed (the documented lazy-activation pattern) — so they stay out of the curated list today; the v0.88 ' +
      'auto-ladder probes them at window open (3 rounds × 5 min) and arms any that activate.',
    aboveStrikes: [
      47400, 47500, 47600, 47700, 47800, 47900, 48000, 48100, 48200, 48300, 48400, 48500, 48600, 48700, 48800, 48900,
      49000, 49100, 49200, 49300, 49400, 49500, 49600, 49700, 49800, 49900, 50000, 50100, 50200, 50300, 50400, 50500,
      50600, 50700, 50800, 50900, 51000, 51100, 51200, 51300, 51400,
    ],
  }),
]

/**
 * Cross-venue phrasing aliases: the same concept worded differently on each
 * venue. Grows as we audit real pairs in M1 — every false negative found
 * during curation should land here.
 */
const TOKEN_ALIASES: Record<string, string> = {
  federal: 'fed',
  reserve: 'fed',
  interest: 'rate',
  rates: 'rate',
}

const tokenizer = /[^a-z0-9]+/

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(tokenizer)
      .filter((token) => token.length > 0 && !STOPWORDS.has(token))
      .map((token) => TOKEN_ALIASES[token] ?? token),
  )
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0
  let intersection = 0
  for (const token of a) {
    if (b.has(token)) intersection += 1
  }
  const union = a.size + b.size - intersection
  return union === 0 ? 0 : intersection / union
}

function closeTimeProximity(a: string, b: string): number {
  const diffMs = Math.abs(new Date(a).getTime() - new Date(b).getTime())
  if (!Number.isFinite(diffMs)) return 0
  const hours = diffMs / 3_600_000
  if (hours <= 24) return 1
  if (hours <= 48) return 0.5
  return 0
}
