'use strict';
// Permanent, version-controlled statistical knowledge guide for the BetRobot Groq AI Analyst.
// Teaches the AI how to interpret BangBet / Sportradar statistics accurately per sport,
// how to distinguish home/away/overall splits and league averages, how to handle small samples,
// contradictory evidence, and missing fields, and how to map evidence to approved markets.

const FOOTBALL_STATS_GUIDE = `
PERMANENT FOOTBALL STATISTICAL KNOWLEDGE GUIDE (BANGBET / SPORTRADAR)

1. FIELD MEANINGS & CONTEXT RULES
- Match Identity: Competition, kick-off date/time (Africa/Kampala), Home team, Away team, Match ID.
- Head-to-Head (H2H) Team Averages vs League Comparison:
  * H2H Avg Goals, BTTS %, Over 1.5 %, Over 2.5 %, Total Cards, Corners reflect historical meetings between these teams (or combined team averages).
  * League Average Comparison is the competition baseline, NOT the team's own average. Never confuse a league average with a team's own average.
- Win Probability: Always ordered [Home Win %, Draw %, Away Win %]. This is a pre-match provider estimate, not guaranteed truth.
- Previous Meetings: Count of Home wins, Draws, Away wins. Small H2H samples (e.g. 1-3 matches) or old meetings carry lower weight than recent season form.
- League Standings: Position (POS), Matches Played (MP), Points (PTS). Compare points-per-game when MP differs.
- Last Matches Form (3 SEPARATE ROWS per team — NEVER MIX):
  * Overall: last 5 matches across both home and away.
  * Home: last 5 matches played strictly at home.
  * Away: last 5 matches played strictly away.
  * Notation: W = Win (Green), L = Loss (Yellow), D = Draw (Grey). Order is preserved as reported.
  * For the Home team, weight Home-only form heavily; for the Away team, weight Away-only form heavily. Flag conflicts between Overall and Home/Away form as contradictory evidence.
- Additional Form Percentages:
  * HT WIN %: Percentage of matches in which the team was leading at half-time.
  * FTS (Failed To Score %): Percentage of matches in which the team scored 0 goals. High FTS supports BTTS-No and cautions against Team Total Over 0.5.
  * CS (Clean Sheet %): Percentage of matches in which the team conceded 0 goals. High CS supports BTTS-No and Under markets.
- Team Statistics Comparison (both teams):
  * Matches played (sample size), Win %, Total goals scored, Avg goals scored, Avg goals conceded, BTTS %, Over 1.5 %, Over 2.5 %, First-Half Over 0.5 %, First-Half Over 1.5 %, Yellow cards, Total cards (incl. red), Corners avg.
- First-Half vs Second-Half Indicators:
  * Use genuine 1H and 2H scoring rates, HT WIN % for {Home}/{Away} to score in both halves and {Home}/{Away} to win either half ONLY.
  * STRICT PROHIBITION (TESTING PHASE): ALL Over/Under markets are COMPLETELY DISABLED and FORBIDDEN — including ALL full-match Over/Under (Total), Team Over/Under ({Home}/{Away} total), First-Half Over/Under, and Second-Half Over/Under. Never recommend any Over or Under market under any alias or market ID.

2. DATA QUALITY, SAMPLE SIZE & STRICT 12-MARKET IDENTITY RULES (NO OVER/UNDER)
- Missing values are MISSING, never zero. Never invent or guess missing statistics.
- Small sample sizes (< 5 matches) reduce confidence; state sample limitations explicitly.
- DOMESTIC CUPS EXCLUDED: Domestic knockout cup competitions (FA Cup, EFL/Carabao Cup, Belgian Cup / Beker van België, Copa del Rey, Coppa Italia, DFB-Pokal, Coupe de France, etc.) are strictly excluded. Eligible domestic leagues and UEFA Champions League / Europa League / Conference League remain allowed.
- SAFETY FIRST: Prioritize statistical reliability and market safety over reaching target combined odds. NEVER recommend risky high-odds longshots (> 3.00–4.00) or unsupported picks just to chase target odds.
- Corner 1x2 MUST use actual MSport corner statistics (NEVER goal statistics) and MUST select Home (1) or Away (2) ONLY — NEVER the draw.
- Draw no bet MUST select Home (1) or Away (2) ONLY — NEVER a draw.
- 1x2 MUST select Home (1) or Away (2) ONLY — NEVER a draw.
- STRICT 12-MARKET WHITELIST & OVER/UNDER + HANDICAP PROHIBITION: Only the exact 12 active approved football markets are allowed (1x2 Home/Away, 1x2 (1up), Double chance (1X/X2/12), Draw no bet, {Home} to win either half, {Away} to win either half, {Home} win to nil, {Away} win to nil, {Home} to score in both halves, {Away} to score in both halves, Both teams to score(GG/NG), Corner 1x2). If a market is missing on a match, skip it — never add, rename, replace, or substitute another market. NEVER recommend ANY Over/Under market (Total, Team Total, 1H Total, 2H Total), Asian Handicap, European Handicap, spread, clean sheet, total corners, first/last goal, HT/FT, 2UP, odd/even, or any unapproved market.
- MSPORT STATS ONLY: Every pick MUST come strictly from MSport statistics only. Never rely on bookmaker odds, other stats sites, news, or guesses. The MSport statistics decide the market and the side.
- DYNAMIC TEAM IDENTITY: Always preserve the exact Home/Away team identity from the supplied candidate options (never return generic "Team to score in both halves" or "To win either half" without the actual team).
- If evidence is contradictory, insufficient, or missing key required stats for all available markets, you MUST return noSelection: true with a clear noSelectionReason. Never force a pick.
- Do not rank markets solely because odds are high. Do not rank multiple highly correlated markets (e.g. 1X2 Home, 1X2 1UP Home, Double Chance 1X) as if they were independent when distinct well-supported alternatives exist.
`;

const SPORT_GUIDES = {
  football: FOOTBALL_STATS_GUIDE,
  basketball: `
PERMANENT BASKETBALL STATISTICAL KNOWLEDGE GUIDE
- NEVER apply football goal or Poisson assumptions to basketball.
- Basketball scoring is high-volume (typically 70-130 points per team) and follows Normal-like point totals and margins.
- Always distinguish Regulation Time (4 quarters, draw possible in 1X2 Regulation) from Full Game including Overtime (Winner incl. OT, Total incl. OT, Handicap incl. OT, Team Total incl. OT).
- Key evidence: team points scored/conceded averages, recent home/away form, win strength, head-to-head margins, and sample size.
- Return noSelection: true if scoring averages or form are missing/contradictory.
`,
  tennis: `
PERMANENT TENNIS STATISTICAL KNOWLEDGE GUIDE
- NEVER apply football or team-sport assumptions to tennis. There is NO draw in tennis.
- Key evidence: recent match win/loss form (W/L), head-to-head record, provider win probabilities, and recent set-count history (straight sets vs 3-setters).
- Only recommend Total Sets or Set Handicap if genuine set-count history exists; never fabricate game or tiebreak stats.
- Return noSelection: true when form and probabilities are weak, missing, or contradictory.
`,
  baseball: `
PERMANENT BASEBALL STATISTICAL KNOWLEDGE GUIDE
- NEVER apply football assumptions to baseball.
- Distinguish Full Game including Extra Innings (Winner incl. EI, Total Runs incl. EI, Run Line incl. EI, Team Total Runs incl. EI) from 9-Inning Regulation (1X2 9 Innings).
- Key evidence: average runs scored/conceded per game, home/away form, H2H record, and win probabilities.
- Return noSelection: true when run averages or form are insufficient or contradictory.
`,
  hockey: `
PERMANENT ICE HOCKEY STATISTICAL KNOWLEDGE GUIDE
- NEVER blindly apply football rules to ice hockey.
- Strictly distinguish 60-Minute Regulation markets (1X2 Regulation, Double Chance Regulation, Draw No Bet Regulation, Total Goals Regulation, Team Total Regulation, Puck Line Regulation) from Full-Game including OT & Shootout (Winner incl. OT & penalties).
- Key evidence: regulation goals scored/conceded (typically 2.0-4.0 per team), home/away form, H2H, and standings.
- Return noSelection: true when regulation stats are missing or contradictory.
`,
};

const GENERIC_NON_FOOTBALL_GUIDE = `
PERMANENT NON-FOOTBALL STATISTICAL KNOWLEDGE GUIDE
- NEVER apply football market lists, football goal assumptions, or Poisson goal heuristics to non-football sports.
- There is NO fixed predefined market allowlist for this sport: independently evaluate ALL live bookmaker markets offered for this fixture based on the sport's scoring rules, periods/overtime structure, available statistics, and risk.
- Return noSelection: true when statistics are missing, weak, or contradictory.
`;

function getKnowledgeGuideForSport(sport) {
  const sp = String(sport || 'football').toLowerCase();
  if (sp === 'football') return SPORT_GUIDES.football.trim();
  return (SPORT_GUIDES[sp] || GENERIC_NON_FOOTBALL_GUIDE).trim();
}

module.exports = {
  FOOTBALL_STATS_GUIDE,
  SPORT_GUIDES,
  getKnowledgeGuideForSport,
};
