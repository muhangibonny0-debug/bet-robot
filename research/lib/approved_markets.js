'use strict';
// =============================================================================
// AUTHORITATIVE APPROVED FOOTBALL MARKET CATALOGUE — STRICTLY 30 MARKETS
// =============================================================================
// Single deterministic source of truth for football market eligibility,
// explicit reviewed source-label aliases, dynamic {Home}/{Away} team resolution,
// period & numeric line identity, settlement rules, AI output validation,
// and BangBet live market / betslip verification.
//
// STRICT RULES:
// 1. Exclusively for football (non-football sports use sport_markets.js).
// 2. Exactly 30 approved football markets — no additions, no fallbacks.
// 3. STRICT HANDICAP PROHIBITION: Asian handicap, European handicap, spreads,
//    and virtual goal advantages/disadvantages are NEVER approved and are
//    deterministically rejected. No generic handicap field is stored.
// 4. {Home} and {Away} placeholders MUST resolve to the actual fixture teams.
//    Generic team predictions without team identity are rejected.
// 5. Exact period ('ft', '1h', '2h') and exact numeric line (e.g. 2.5 != 3.5)
//    are part of market identity and are never interchangeable.
// =============================================================================

const { norm, sameTeam, toks } = require('./util');
const mkLib = require('./market_knowledge');

const APPROVED_MARKET_IDS = Object.freeze([
  // 1-6: Full-match core markets
  'match_result_1x2',            // 1. 1X2
  'double_chance',               // 2. Double chance
  'draw_no_bet',                 // 3. Draw no bet
  'match_result_1x2_1up',        // 4. 1X2 (1UP)
  'total_goals',                 // 5. Total
  'btts',                        // 6. Both teams to score (GG/NG)
  // 7-14: Full-match team-specific markets
  'home_team_total',             // 7. Home team total
  'away_team_total',             // 8. Away team total
  'home_clean_sheet',            // 9. Home clean sheet
  'away_clean_sheet',            // 10. Away clean sheet
  'home_score_both_halves',      // 11. Home team to score in both halves
  'away_score_both_halves',      // 12. Away team to score in both halves
  'home_win_to_nil',             // 13. Home win to nil
  'away_win_to_nil',             // 14. Away win to nil
  // 15-20: First-half markets
  'first_half_1x2',              // 15. First-half 1X2
  'first_half_double_chance',    // 16. First-half double chance
  'first_half_total',            // 17. First-half total
  'first_half_btts',             // 18. First-half both teams to score
  'first_half_home_team_total',  // 19. First-half home team total
  'first_half_away_team_total',  // 20. First-half away team total
  // 21-26: Second-half markets
  'second_half_1x2',             // 21. Second-half 1X2
  'second_half_double_chance',   // 22. Second-half double chance
  'second_half_total',           // 23. Second-half total
  'second_half_btts',            // 24. Second-half both teams to score
  'second_half_home_team_total', // 25. Second-half home team total
  'second_half_away_team_total', // 26. Second-half away team total
  // 27-30: Corners markets
  'total_corners',               // 27. Total corners
  'corner_1x2',                  // 28. Corner 1X2
  'home_team_total_corners',     // 29. Home team total corners
  'away_team_total_corners',     // 30. Away team total corners
]);

// -----------------------------------------------------------------------------
// EXACT SETTLEMENT FUNCTIONS FOR ALL 30 APPROVED FOOTBALL MARKETS
// -----------------------------------------------------------------------------

function settle1x2(homeScore, awayScore, outcome) {
  const o = String(outcome || '').trim().toUpperCase();
  const s = o === '1' || o === 'HOME' ? 'H' : (o === '2' || o === 'AWAY' ? 'A' : (o === 'X' || o === 'DRAW' ? 'X' : o));
  if (s === 'H') return { outcome: homeScore > awayScore ? 'win' : 'loss', payoutFactor: homeScore > awayScore ? 1 : 0 };
  if (s === 'X') return { outcome: homeScore === awayScore ? 'win' : 'loss', payoutFactor: homeScore === awayScore ? 1 : 0 };
  if (s === 'A') return { outcome: awayScore > homeScore ? 'win' : 'loss', payoutFactor: awayScore > homeScore ? 1 : 0 };
  return { outcome: 'invalid', payoutFactor: 0 };
}

function settleDoubleChance(homeScore, awayScore, side) {
  const s = String(side || '').toUpperCase().replace(/\s+/g, '');
  let wins = false;
  if (s === '1X' || s === 'HOMEORDRAW') wins = homeScore >= awayScore;
  else if (s === 'X2' || s === 'DRAWORAWAY') wins = awayScore >= homeScore;
  else if (s === '12' || s === 'HOMEORAWAY') wins = homeScore !== awayScore;
  else return { outcome: 'invalid', payoutFactor: 0 };
  return { outcome: wins ? 'win' : 'loss', payoutFactor: wins ? 1 : 0 };
}

function settleDrawNoBet(homeGoals, awayGoals, side) {
  const o = String(side || '').trim().toUpperCase();
  const s = o === '1' || o === 'HOME' ? 'H' : (o === '2' || o === 'AWAY' ? 'A' : o);
  if (s !== 'H' && s !== 'A') return { outcome: 'invalid', payoutFactor: 0 };
  if (homeGoals === awayGoals) return { outcome: 'push', payoutFactor: 1 };
  const wins = s === 'H' ? homeGoals > awayGoals : awayGoals > homeGoals;
  return { outcome: wins ? 'win' : 'loss', payoutFactor: wins ? 1 : 0 };
}

function settle1x2EarlyPayout(homeGoals, awayGoals, outcome, leadThreshold = 1, leadState = {}) {
  const o = String(outcome || '').trim().toUpperCase();
  const s = o === '1' || o === 'HOME' ? 'H' : (o === '2' || o === 'AWAY' ? 'A' : (o === 'X' || o === 'DRAW' ? 'X' : o));
  const maxHomeLead = Number.isFinite(leadState.maxHomeLead) ? leadState.maxHomeLead : Math.max(0, homeGoals - awayGoals);
  const maxAwayLead = Number.isFinite(leadState.maxAwayLead) ? leadState.maxAwayLead : Math.max(0, awayGoals - homeGoals);

  if (s === 'X') {
    const wins = homeGoals === awayGoals;
    return { outcome: wins ? 'win' : 'loss', payoutFactor: wins ? 1 : 0, earlyPayoutTriggered: false };
  }
  if (s === 'H') {
    const early = maxHomeLead >= leadThreshold;
    const wins = early || homeGoals > awayGoals;
    return { outcome: wins ? 'win' : 'loss', payoutFactor: wins ? 1 : 0, earlyPayoutTriggered: early };
  }
  if (s === 'A') {
    const early = maxAwayLead >= leadThreshold;
    const wins = early || awayGoals > homeGoals;
    return { outcome: wins ? 'win' : 'loss', payoutFactor: wins ? 1 : 0, earlyPayoutTriggered: early };
  }
  return { outcome: 'invalid', payoutFactor: 0, earlyPayoutTriggered: false };
}

function settleTotal(homeCount, awayCount, line, dir) {
  const d = String(dir || '').trim().toUpperCase().startsWith('U') ? 'U' : 'O';
  return mkLib.settleOverUnder(Number(homeCount) + Number(awayCount), Number(line), d);
}

function settleTeamTotal(teamCount, line, dir) {
  const d = String(dir || '').trim().toUpperCase().startsWith('U') ? 'U' : 'O';
  return mkLib.settleOverUnder(Number(teamCount), Number(line), d);
}

function settleBtts(homeGoals, awayGoals, yesNo) {
  const yn = String(yesNo || '').trim().toUpperCase();
  const bothScored = Number(homeGoals) >= 1 && Number(awayGoals) >= 1;
  if (yn === 'Y' || yn === 'YES' || yn === 'GG') {
    return { outcome: bothScored ? 'win' : 'loss', payoutFactor: bothScored ? 1 : 0 };
  }
  if (yn === 'N' || yn === 'NO' || yn === 'NG') {
    return { outcome: !bothScored ? 'win' : 'loss', payoutFactor: !bothScored ? 1 : 0 };
  }
  return { outcome: 'invalid', payoutFactor: 0 };
}

function settleCleanSheet(opponentGoals, yesNo = 'Y') {
  const yn = String(yesNo || 'Y').trim().toUpperCase();
  const keptCleanSheet = Number(opponentGoals) === 0;
  if (yn === 'Y' || yn === 'YES') return { outcome: keptCleanSheet ? 'win' : 'loss', payoutFactor: keptCleanSheet ? 1 : 0 };
  if (yn === 'N' || yn === 'NO') return { outcome: !keptCleanSheet ? 'win' : 'loss', payoutFactor: !keptCleanSheet ? 1 : 0 };
  return { outcome: 'invalid', payoutFactor: 0 };
}

function settleScoreInBothHalves(teamGoals1H, teamGoals2H, yesNo = 'Y') {
  const yn = String(yesNo || 'Y').trim().toUpperCase();
  const scoredBoth = Number(teamGoals1H) >= 1 && Number(teamGoals2H) >= 1;
  if (yn === 'Y' || yn === 'YES') return { outcome: scoredBoth ? 'win' : 'loss', payoutFactor: scoredBoth ? 1 : 0 };
  if (yn === 'N' || yn === 'NO') return { outcome: !scoredBoth ? 'win' : 'loss', payoutFactor: !scoredBoth ? 1 : 0 };
  return { outcome: 'invalid', payoutFactor: 0 };
}

function settleWinToNil(teamGoals, opponentGoals, yesNo = 'Y') {
  const yn = String(yesNo || 'Y').trim().toUpperCase();
  const wonToNil = Number(teamGoals) > 0 && Number(opponentGoals) === 0;
  if (yn === 'Y' || yn === 'YES') return { outcome: wonToNil ? 'win' : 'loss', payoutFactor: wonToNil ? 1 : 0 };
  if (yn === 'N' || yn === 'NO') return { outcome: !wonToNil ? 'win' : 'loss', payoutFactor: !wonToNil ? 1 : 0 };
  return { outcome: 'invalid', payoutFactor: 0 };
}

function settleCorner1x2(homeCorners, awayCorners, side) {
  return settle1x2(homeCorners, awayCorners, side);
}

// -----------------------------------------------------------------------------
// EXACT CENTRAL MARKET DICTIONARY (ALL 30 APPROVED FOOTBALL MARKETS)
// -----------------------------------------------------------------------------

const APPROVED_MARKETS = Object.freeze({
  // 1. 1X2
  match_result_1x2: {
    id: 'match_result_1x2',
    index: 1,
    name: '1X2',
    shortName: '1X2',
    sport: 'football',
    marketFamily: 'result',
    period: 'ft',
    teamSpecific: false,
    hasLine: false,
    aliases: ['1x2', 'match result', 'full time result', 'match winner', 'regular time', '3 way', '3-way', 'ft result'],
    outcomes: ['H', 'X', 'A'],
    requiredParams: ['side'],
    relevantStats: ['team_form', 'home_away_form', 'h2h', 'goals_scored_conceded', 'standings', 'win_probabilities'],
    settlementRules: 'Full-match regular-time result: 1 = Home win, X = Draw, 2 = Away win.',
    settle: settle1x2,
  },
  // 2. Double chance
  double_chance: {
    id: 'double_chance',
    index: 2,
    name: 'Double Chance',
    shortName: 'Double Chance',
    sport: 'football',
    marketFamily: 'result',
    period: 'ft',
    teamSpecific: false,
    hasLine: false,
    aliases: ['double chance', 'dc'],
    outcomes: ['1X', 'X2', '12'],
    requiredParams: ['side'],
    relevantStats: ['team_form', 'home_away_form', 'h2h', 'goals_scored_conceded', 'win_probabilities', 'draw_rate'],
    settlementRules: 'Full-match two-outcome coverage: 1X = Home or Draw, X2 = Draw or Away, 12 = Home or Away.',
    settle: settleDoubleChance,
  },
  // 3. Draw no bet
  draw_no_bet: {
    id: 'draw_no_bet',
    index: 3,
    name: 'Draw No Bet',
    shortName: 'Draw No Bet',
    sport: 'football',
    marketFamily: 'result',
    period: 'ft',
    teamSpecific: false,
    hasLine: false,
    aliases: ['draw no bet', 'dnb'],
    outcomes: ['H', 'A'],
    requiredParams: ['side'],
    relevantStats: ['team_form', 'home_away_form', 'h2h', 'goals_scored_conceded', 'standings', 'win_probabilities'],
    settlementRules: 'Full-match winner: Home or Away wins; stake returned (push at 1.00) if match ends in a draw.',
    settle: settleDrawNoBet,
  },
  // 4. 1X2 (1UP)
  match_result_1x2_1up: {
    id: 'match_result_1x2_1up',
    index: 4,
    name: '1X2 (1UP)',
    shortName: '1X2 (1UP)',
    sport: 'football',
    marketFamily: 'result',
    period: 'ft',
    earlyWinRule: '1UP',
    leadThreshold: 1,
    teamSpecific: false,
    hasLine: false,
    aliases: ['1x2 (1up)', '1x2 1up', '1x2 - 1up', '1up', '1x2 early payout 1up', '1 goal ahead early payout'],
    outcomes: ['H', 'X', 'A'],
    requiredParams: ['side'],
    relevantStats: ['goals_scored_conceded', 'scoring_first_ability', 'team_form', 'h2h', 'win_probabilities'],
    settlementRules: 'Preserves BangBet 1UP early-win rule: Home (1) or Away (2) settles as won if backed team leads by 1+ goals in regular time OR wins at full time; Draw (X) settles on full-time draw.',
    settle: (h, a, o, ls) => settle1x2EarlyPayout(h, a, o, 1, ls),
  },
  // 5. Total
  total_goals: {
    id: 'total_goals',
    index: 5,
    name: 'Total',
    shortName: 'Total',
    sport: 'football',
    marketFamily: 'goals_total',
    period: 'ft',
    teamSpecific: false,
    hasLine: true,
    aliases: ['total', 'total goals', 'over/under', 'over under', 'goals over/under', 'match goals', 'goals total'],
    outcomes: ['O', 'U'],
    requiredParams: ['line', 'dir'],
    relevantStats: ['goals_scored_conceded', 'season_over_under_rates', 'recent_match_totals', 'h2h_goals'],
    settlementRules: 'Full-match total goals Over/Under against the exact numeric bookmaker line.',
    settle: settleTotal,
  },
  // 6. Both teams to score (GG/NG)
  btts: {
    id: 'btts',
    index: 6,
    name: 'Both Teams To Score (GG/NG)',
    shortName: 'BTTS (GG/NG)',
    sport: 'football',
    marketFamily: 'btts',
    period: 'ft',
    teamSpecific: false,
    hasLine: false,
    aliases: ['both teams to score', 'both teams to score (gg/ng)', 'btts', 'gg/ng', 'gg ng'],
    outcomes: ['Y', 'N'],
    requiredParams: ['yesNo'],
    relevantStats: ['btts_pct', 'clean_sheet_rate', 'failed_to_score_rate', 'goals_scored_conceded', 'h2h_btts'],
    settlementRules: 'Full-match Both Teams To Score: Yes (GG) wins if both teams score >= 1 goal; No (NG) wins if at least one team scores 0.',
    settle: settleBtts,
  },
  // 7. Home team total
  home_team_total: {
    id: 'home_team_total',
    index: 7,
    name: 'Home Team Total',
    shortName: 'Home Total',
    sport: 'football',
    marketFamily: 'team_total',
    period: 'ft',
    teamSpecific: true,
    expectedTeamSide: 'H',
    hasLine: true,
    aliases: ['home team total', 'home total', 'home team goals', 'total home', '{home} total', '{home} goals'],
    outcomes: ['O', 'U'],
    requiredParams: ['teamSide', 'selectedTeam', 'line', 'dir'],
    relevantStats: ['home_goals_scored_avg', 'away_goals_conceded_avg', 'failed_to_score_rate', 'away_clean_sheet_rate'],
    settlementRules: 'Full-match goals scored by the actual Home team Over/Under the exact numeric line.',
    settle: settleTeamTotal,
  },
  // 8. Away team total
  away_team_total: {
    id: 'away_team_total',
    index: 8,
    name: 'Away Team Total',
    shortName: 'Away Total',
    sport: 'football',
    marketFamily: 'team_total',
    period: 'ft',
    teamSpecific: true,
    expectedTeamSide: 'A',
    hasLine: true,
    aliases: ['away team total', 'away total', 'away team goals', 'total away', '{away} total', '{away} goals'],
    outcomes: ['O', 'U'],
    requiredParams: ['teamSide', 'selectedTeam', 'line', 'dir'],
    relevantStats: ['away_goals_scored_avg', 'home_goals_conceded_avg', 'failed_to_score_rate', 'home_clean_sheet_rate'],
    settlementRules: 'Full-match goals scored by the actual Away team Over/Under the exact numeric line.',
    settle: settleTeamTotal,
  },
  // 9. Home clean sheet
  home_clean_sheet: {
    id: 'home_clean_sheet',
    index: 9,
    name: 'Home Clean Sheet',
    shortName: 'Home Clean Sheet',
    sport: 'football',
    marketFamily: 'clean_sheet',
    period: 'ft',
    teamSpecific: true,
    expectedTeamSide: 'H',
    hasLine: false,
    aliases: ['home clean sheet', 'clean sheet - home', '{home} clean sheet', 'clean sheet {home}'],
    outcomes: ['Y', 'N'],
    requiredParams: ['teamSide', 'selectedTeam', 'yesNo'],
    relevantStats: ['home_clean_sheet_rate', 'away_failed_to_score_rate', 'away_goals_scored_avg', 'home_goals_conceded_avg'],
    settlementRules: 'Whether the actual Home team prevents the Away team from scoring in regular time (Yes: awayGoals == 0; No: awayGoals >= 1).',
    settle: settleCleanSheet,
  },
  // 10. Away clean sheet
  away_clean_sheet: {
    id: 'away_clean_sheet',
    index: 10,
    name: 'Away Clean Sheet',
    shortName: 'Away Clean Sheet',
    sport: 'football',
    marketFamily: 'clean_sheet',
    period: 'ft',
    teamSpecific: true,
    expectedTeamSide: 'A',
    hasLine: false,
    aliases: ['away clean sheet', 'clean sheet - away', '{away} clean sheet', 'clean sheet {away}'],
    outcomes: ['Y', 'N'],
    requiredParams: ['teamSide', 'selectedTeam', 'yesNo'],
    relevantStats: ['away_clean_sheet_rate', 'home_failed_to_score_rate', 'home_goals_scored_avg', 'away_goals_conceded_avg'],
    settlementRules: 'Whether the actual Away team prevents the Home team from scoring in regular time (Yes: homeGoals == 0; No: homeGoals >= 1).',
    settle: settleCleanSheet,
  },
  // 11. Home team to score in both halves
  home_score_both_halves: {
    id: 'home_score_both_halves',
    index: 11,
    name: 'Home Team To Score In Both Halves',
    shortName: 'Home Score Both Halves',
    sport: 'football',
    marketFamily: 'team_both_halves',
    period: 'ft',
    requiresHalfStats: true,
    teamSpecific: true,
    expectedTeamSide: 'H',
    hasLine: false,
    aliases: ['home team to score in both halves', 'home to score in both halves', '{home} to score in both halves'],
    outcomes: ['Y', 'N'],
    requiredParams: ['teamSide', 'selectedTeam', 'yesNo'],
    relevantStats: ['first_half_home_goals', 'second_half_home_goals', 'home_goals_scored_avg', 'away_goals_conceded_avg'],
    settlementRules: 'Whether the actual Home team scores >= 1 goal in the 1st half AND >= 1 goal in the 2nd half.',
    settle: settleScoreInBothHalves,
  },
  // 12. Away team to score in both halves
  away_score_both_halves: {
    id: 'away_score_both_halves',
    index: 12,
    name: 'Away Team To Score In Both Halves',
    shortName: 'Away Score Both Halves',
    sport: 'football',
    marketFamily: 'team_both_halves',
    period: 'ft',
    requiresHalfStats: true,
    teamSpecific: true,
    expectedTeamSide: 'A',
    hasLine: false,
    aliases: ['away team to score in both halves', 'away to score in both halves', '{away} to score in both halves'],
    outcomes: ['Y', 'N'],
    requiredParams: ['teamSide', 'selectedTeam', 'yesNo'],
    relevantStats: ['first_half_away_goals', 'second_half_away_goals', 'away_goals_scored_avg', 'home_goals_conceded_avg'],
    settlementRules: 'Whether the actual Away team scores >= 1 goal in the 1st half AND >= 1 goal in the 2nd half.',
    settle: settleScoreInBothHalves,
  },
  // 13. Home win to nil
  home_win_to_nil: {
    id: 'home_win_to_nil',
    index: 13,
    name: 'Home Win To Nil',
    shortName: 'Home Win To Nil',
    sport: 'football',
    marketFamily: 'win_to_nil',
    period: 'ft',
    teamSpecific: true,
    expectedTeamSide: 'H',
    hasLine: false,
    aliases: ['home win to nil', 'home team win to nil', 'home to win to nil', '{home} win to nil', '{home} to win to nil'],
    outcomes: ['Y', 'N'],
    requiredParams: ['teamSide', 'selectedTeam', 'yesNo'],
    relevantStats: ['home_win_rate', 'home_clean_sheet_rate', 'goals_scored_conceded', 'win_probabilities'],
    settlementRules: 'Actual Home team wins full-time without conceding (homeGoals > 0 and awayGoals == 0).',
    settle: settleWinToNil,
  },
  // 14. Away win to nil
  away_win_to_nil: {
    id: 'away_win_to_nil',
    index: 14,
    name: 'Away Win To Nil',
    shortName: 'Away Win To Nil',
    sport: 'football',
    marketFamily: 'win_to_nil',
    period: 'ft',
    teamSpecific: true,
    expectedTeamSide: 'A',
    hasLine: false,
    aliases: ['away win to nil', 'away team win to nil', 'away to win to nil', '{away} win to nil', '{away} to win to nil'],
    outcomes: ['Y', 'N'],
    requiredParams: ['teamSide', 'selectedTeam', 'yesNo'],
    relevantStats: ['away_win_rate', 'away_clean_sheet_rate', 'goals_scored_conceded', 'win_probabilities'],
    settlementRules: 'Actual Away team wins full-time without conceding (awayGoals > 0 and homeGoals == 0).',
    settle: settleWinToNil,
  },
  // 15. First-half 1X2
  first_half_1x2: {
    id: 'first_half_1x2',
    index: 15,
    name: 'First-Half 1X2',
    shortName: '1H 1X2',
    sport: 'football',
    marketFamily: 'first_half',
    period: '1h',
    teamSpecific: false,
    hasLine: false,
    aliases: ['1st half - 1x2', '1st half 1x2', 'first half 1x2', 'first-half 1x2', '1st half result', 'half time result', 'ht 1x2', '1h 1x2'],
    outcomes: ['H', 'X', 'A'],
    requiredParams: ['side'],
    relevantStats: ['first_half_goals_scored_conceded', 'ht_win_pct', 'first_half_1x2_probs'],
    settlementRules: 'First-half result only (45 min + stoppage): 1 = Home leads at HT, X = Level at HT, 2 = Away leads at HT.',
    settle: settle1x2,
  },
  // 16. First-half double chance
  first_half_double_chance: {
    id: 'first_half_double_chance',
    index: 16,
    name: 'First-Half Double Chance',
    shortName: '1H Double Chance',
    sport: 'football',
    marketFamily: 'first_half',
    period: '1h',
    teamSpecific: false,
    hasLine: false,
    aliases: ['1st half - double chance', '1st half double chance', 'first half double chance', 'first-half double chance', 'ht double chance', '1h double chance'],
    outcomes: ['1X', 'X2', '12'],
    requiredParams: ['side'],
    relevantStats: ['first_half_goals_scored_conceded', 'ht_win_pct', 'first_half_1x2_probs'],
    settlementRules: 'First-half two-outcome coverage: 1X = Home or Draw at HT, X2 = Draw or Away at HT, 12 = Home or Away at HT.',
    settle: settleDoubleChance,
  },
  // 17. First-half total
  first_half_total: {
    id: 'first_half_total',
    index: 17,
    name: 'First-Half Total',
    shortName: '1H Total',
    sport: 'football',
    marketFamily: 'first_half',
    period: '1h',
    teamSpecific: false,
    hasLine: true,
    aliases: ['1st half - total', '1st half total', 'first half total', 'first-half total', '1st half goals', 'first half goals', '1st half over/under', 'ht total'],
    outcomes: ['O', 'U'],
    requiredParams: ['line', 'dir'],
    relevantStats: ['first_half_goals_scored_conceded', 'ht_over_0_5_pct', 'ht_over_1_5_pct'],
    settlementRules: 'First-half combined goals Over/Under the exact numeric line.',
    settle: settleTotal,
  },
  // 18. First-half both teams to score
  first_half_btts: {
    id: 'first_half_btts',
    index: 18,
    name: 'First-Half Both Teams To Score',
    shortName: '1H BTTS',
    sport: 'football',
    marketFamily: 'first_half',
    period: '1h',
    teamSpecific: false,
    hasLine: false,
    aliases: ['1st half - both teams to score', '1st half both teams to score', 'first half both teams to score', 'first-half both teams to score', '1st half btts', '1st half gg/ng', '1h btts'],
    outcomes: ['Y', 'N'],
    requiredParams: ['yesNo'],
    relevantStats: ['first_half_goals_scored_conceded', 'ht_over_1_5_pct', 'first_half_scoring_splits'],
    settlementRules: 'Both teams score at least 1 goal each during the 1st half (Yes / No).',
    settle: settleBtts,
  },
  // 19. First-half home team total
  first_half_home_team_total: {
    id: 'first_half_home_team_total',
    index: 19,
    name: 'First-Half Home Team Total',
    shortName: '1H Home Total',
    sport: 'football',
    marketFamily: 'first_half',
    period: '1h',
    teamSpecific: true,
    expectedTeamSide: 'H',
    hasLine: true,
    aliases: ['1st half - home team total', '1st half - home total', 'first-half home team total', 'first half home team total', '1st half - {home} total', 'first-half {home} total'],
    outcomes: ['O', 'U'],
    requiredParams: ['teamSide', 'selectedTeam', 'line', 'dir'],
    relevantStats: ['first_half_home_goals', 'first_half_away_conceded', 'ht_win_pct'],
    settlementRules: 'First-half goals scored by the actual Home team Over/Under the exact numeric line.',
    settle: settleTeamTotal,
  },
  // 20. First-half away team total
  first_half_away_team_total: {
    id: 'first_half_away_team_total',
    index: 20,
    name: 'First-Half Away Team Total',
    shortName: '1H Away Total',
    sport: 'football',
    marketFamily: 'first_half',
    period: '1h',
    teamSpecific: true,
    expectedTeamSide: 'A',
    hasLine: true,
    aliases: ['1st half - away team total', '1st half - away total', 'first-half away team total', 'first half away team total', '1st half - {away} total', 'first-half {away} total'],
    outcomes: ['O', 'U'],
    requiredParams: ['teamSide', 'selectedTeam', 'line', 'dir'],
    relevantStats: ['first_half_away_goals', 'first_half_home_conceded'],
    settlementRules: 'First-half goals scored by the actual Away team Over/Under the exact numeric line.',
    settle: settleTeamTotal,
  },
  // 21. Second-half 1X2
  second_half_1x2: {
    id: 'second_half_1x2',
    index: 21,
    name: 'Second-Half 1X2',
    shortName: '2H 1X2',
    sport: 'football',
    marketFamily: 'second_half',
    period: '2h',
    teamSpecific: false,
    hasLine: false,
    aliases: ['2nd half - 1x2', '2nd half 1x2', 'second half 1x2', 'second-half 1x2', '2nd half result', '2h 1x2'],
    outcomes: ['H', 'X', 'A'],
    requiredParams: ['side'],
    relevantStats: ['second_half_goals_scored_conceded', 'second_half_scoring_splits'],
    settlementRules: 'Second-half standalone result only (goals scored in 2nd half only, 0-0 reset at HT): 1 = Home, X = Draw, 2 = Away.',
    settle: settle1x2,
  },
  // 22. Second-half double chance
  second_half_double_chance: {
    id: 'second_half_double_chance',
    index: 22,
    name: 'Second-Half Double Chance',
    shortName: '2H Double Chance',
    sport: 'football',
    marketFamily: 'second_half',
    period: '2h',
    teamSpecific: false,
    hasLine: false,
    aliases: ['2nd half - double chance', '2nd half double chance', 'second half double chance', 'second-half double chance', '2h double chance'],
    outcomes: ['1X', 'X2', '12'],
    requiredParams: ['side'],
    relevantStats: ['second_half_goals_scored_conceded', 'second_half_scoring_splits'],
    settlementRules: 'Second-half standalone two-outcome coverage: 1X, X2, 12.',
    settle: settleDoubleChance,
  },
  // 23. Second-half total
  second_half_total: {
    id: 'second_half_total',
    index: 23,
    name: 'Second-Half Total',
    shortName: '2H Total',
    sport: 'football',
    marketFamily: 'second_half',
    period: '2h',
    teamSpecific: false,
    hasLine: true,
    aliases: ['2nd half - total', '2nd half total', 'second half total', 'second-half total', '2nd half goals', 'second half goals', '2nd half over/under', '2h total'],
    outcomes: ['O', 'U'],
    requiredParams: ['line', 'dir'],
    relevantStats: ['second_half_goals_scored_conceded', 'second_half_scoring_splits'],
    settlementRules: 'Second-half combined goals Over/Under the exact numeric line.',
    settle: settleTotal,
  },
  // 24. Second-half both teams to score
  second_half_btts: {
    id: 'second_half_btts',
    index: 24,
    name: 'Second-Half Both Teams To Score',
    shortName: '2H BTTS',
    sport: 'football',
    marketFamily: 'second_half',
    period: '2h',
    teamSpecific: false,
    hasLine: false,
    aliases: ['2nd half - both teams to score', '2nd half both teams to score', 'second half both teams to score', 'second-half both teams to score', '2nd half btts', '2nd half gg/ng', '2h btts'],
    outcomes: ['Y', 'N'],
    requiredParams: ['yesNo'],
    relevantStats: ['second_half_goals_scored_conceded', 'second_half_scoring_splits'],
    settlementRules: 'Both teams score at least 1 goal each during the 2nd half (Yes / No).',
    settle: settleBtts,
  },
  // 25. Second-half home team total
  second_half_home_team_total: {
    id: 'second_half_home_team_total',
    index: 25,
    name: 'Second-Half Home Team Total',
    shortName: '2H Home Total',
    sport: 'football',
    marketFamily: 'second_half',
    period: '2h',
    teamSpecific: true,
    expectedTeamSide: 'H',
    hasLine: true,
    aliases: ['2nd half - home team total', '2nd half - home total', 'second-half home team total', 'second half home team total', '2nd half - {home} total', 'second-half {home} total'],
    outcomes: ['O', 'U'],
    requiredParams: ['teamSide', 'selectedTeam', 'line', 'dir'],
    relevantStats: ['second_half_home_goals', 'second_half_away_conceded'],
    settlementRules: 'Second-half goals scored by the actual Home team Over/Under the exact numeric line.',
    settle: settleTeamTotal,
  },
  // 26. Second-half away team total
  second_half_away_team_total: {
    id: 'second_half_away_team_total',
    index: 26,
    name: 'Second-Half Away Team Total',
    shortName: '2H Away Total',
    sport: 'football',
    marketFamily: 'second_half',
    period: '2h',
    teamSpecific: true,
    expectedTeamSide: 'A',
    hasLine: true,
    aliases: ['2nd half - away team total', '2nd half - away total', 'second-half away team total', 'second half away team total', '2nd half - {away} total', 'second-half {away} total'],
    outcomes: ['O', 'U'],
    requiredParams: ['teamSide', 'selectedTeam', 'line', 'dir'],
    relevantStats: ['second_half_away_goals', 'second_half_home_conceded'],
    settlementRules: 'Second-half goals scored by the actual Away team Over/Under the exact numeric line.',
    settle: settleTeamTotal,
  },
  // 27. Total corners
  total_corners: {
    id: 'total_corners',
    index: 27,
    name: 'Total Corners',
    shortName: 'Total Corners',
    sport: 'football',
    marketFamily: 'corners',
    period: 'ft',
    teamSpecific: false,
    hasLine: true,
    aliases: ['total corners', 'corners total', 'corners over/under', 'corners over under', 'match corners'],
    outcomes: ['O', 'U'],
    requiredParams: ['line', 'dir'],
    relevantStats: ['corners_avg_total', 'home_corners_avg', 'away_corners_avg'],
    settlementRules: 'Full-match combined corners Over/Under the exact numeric line. Never uses goal stats.',
    settle: settleTotal,
  },
  // 28. Corner 1X2
  corner_1x2: {
    id: 'corner_1x2',
    index: 28,
    name: 'Corner 1X2',
    shortName: 'Corner 1X2',
    sport: 'football',
    marketFamily: 'corners',
    period: 'ft',
    teamSpecific: false,
    hasLine: false,
    aliases: ['corner 1x2', 'corners 1x2', 'most corners', 'corner match bet', '1x2 corners', 'corners result'],
    outcomes: ['H', 'X', 'A'],
    requiredParams: ['side'],
    relevantStats: ['home_corners_avg', 'away_corners_avg'],
    settlementRules: 'Full-match 3-way comparison of corners taken: 1 = Home, X = Draw, 2 = Away.',
    settle: settleCorner1x2,
  },
  // 29. Home team total corners
  home_team_total_corners: {
    id: 'home_team_total_corners',
    index: 29,
    name: 'Home Team Total Corners',
    shortName: 'Home Corners',
    sport: 'football',
    marketFamily: 'corners',
    period: 'ft',
    teamSpecific: true,
    expectedTeamSide: 'H',
    hasLine: true,
    aliases: ['home team total corners', 'home total corners', 'home corners', '{home} total corners', '{home} corners'],
    outcomes: ['O', 'U'],
    requiredParams: ['teamSide', 'selectedTeam', 'line', 'dir'],
    relevantStats: ['home_corners_avg', 'away_corners_avg'],
    settlementRules: 'Full-match corners taken by the actual Home team Over/Under the exact numeric line.',
    settle: settleTeamTotal,
  },
  // 30. Away team total corners
  away_team_total_corners: {
    id: 'away_team_total_corners',
    index: 30,
    name: 'Away Team Total Corners',
    shortName: 'Away Corners',
    sport: 'football',
    marketFamily: 'corners',
    period: 'ft',
    teamSpecific: true,
    expectedTeamSide: 'A',
    hasLine: true,
    aliases: ['away team total corners', 'away total corners', 'away corners', '{away} total corners', '{away} corners'],
    outcomes: ['O', 'U'],
    requiredParams: ['teamSide', 'selectedTeam', 'line', 'dir'],
    relevantStats: ['home_corners_avg', 'away_corners_avg'],
    settlementRules: 'Full-match corners taken by the actual Away team Over/Under the exact numeric line.',
    settle: settleTeamTotal,
  },
});

function isApprovedMarketId(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(APPROVED_MARKETS, id);
}

function getApprovedMarket(id) {
  return isApprovedMarketId(id) ? APPROVED_MARKETS[id] : null;
}

function listApprovedMarkets() {
  return APPROVED_MARKET_IDS.map((id) => APPROVED_MARKETS[id]);
}

// -----------------------------------------------------------------------------
// STRICT TEAM IDENTITY & PARAMETER PARSING
// -----------------------------------------------------------------------------

const GENERIC_CLUB_WORDS = new Set([
  'fc', 'afc', 'cf', 'sc', 'fk', 'sk', 'bk', 'nk', 'hnk', 'pfc', 'rsc', 'tsg',
  'rc', 'cs', 'vv', 'sv', 'cd', 'ud', 'sd', 'ca', 'ac', 'as', 'ss', 'us', 'cp',
  'if', 'srl', 'ofi', 'club', 'the', 'de', 'la', 'le', 'el', 'al', 'st',
  'team', 'total', 'goals', 'goal', 'corners', 'corner', 'clean', 'sheet',
  'score', 'both', 'halves', 'half', 'first', 'second', 'win', 'nil', 'over',
  'under', 'yes', 'no', 'match', 'result', 'draw', 'bet', 'double', 'chance',
]);

function significantTeamTokens(name) {
  return toks(name)
    .filter((w) => w.length >= 3 && !GENERIC_CLUB_WORDS.has(w));
}

// Check whether rawText contains a team-like proper token that belongs to NEITHER
// homeName nor awayName (e.g. "Liverpool" in an "Arsenal vs Chelsea" fixture),
// while respecting standard aliases from util.toks ("Spurs" <-> "Tottenham Hotspur", "Man Utd" <-> "Manchester United").
const MARKET_VOCAB_WORDS = new Set([
  ...GENERIC_CLUB_WORDS,
  '1st', '2nd', '1x2', '1up', 'dnb', 'btts', 'gg', 'ng', 'ht', 'ft', '1h', '2h',
  'home', 'away', 'tie', 'full', 'time', 'regular', 'way', 'most', 'early',
  'payout', 'ahead', 'only', 'combined', 'either', 'and', 'or', 'in', 'to', 'of', 'by', 'at', 'on', 'for', 'with', 'without',
]);

function hasForeignTeamToken(rawText, homeName, awayName) {
  const rawWords = norm(rawText).split(' ').filter((w) => w && !/^\d+$/.test(w));
  const teamPhraseWords = rawWords.filter((w) => !MARKET_VOCAB_WORDS.has(w));
  if (!teamPhraseWords.length) return false;
  const candidateTeamPhrase = teamPhraseWords.join(' ');
  if (homeName && sameTeam(candidateTeamPhrase, homeName)) return false;
  if (awayName && sameTeam(candidateTeamPhrase, awayName)) return false;

  const homeAll = new Set([...norm(homeName).split(' '), ...toks(homeName)].filter(Boolean));
  const awayAll = new Set([...norm(awayName).split(' '), ...toks(awayName)].filter(Boolean));
  const candToks = toks(candidateTeamPhrase).filter((w) => w.length >= 3 && !MARKET_VOCAB_WORDS.has(w));
  for (const w of candToks) {
    if (homeAll.has(w) || awayAll.has(w)) continue;
    const partialMatch = [...homeAll, ...awayAll].some((tw) => tw.length >= 4 && w.length >= 4 && (tw.includes(w) || w.includes(tw)));
    if (!partialMatch) return true;
  }
  return false;
}

function matchClubInText(rawText, homeName, awayName) {
  const t = norm(rawText);
  if (!t) return '';
  const nh = norm(homeName);
  const na = norm(awayName);
  const fullH = Boolean(homeName && (sameTeam(rawText, homeName) || (nh.length >= 3 && new RegExp(`(?:^| )${nh.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$| )`).test(t))));
  const fullA = Boolean(awayName && (sameTeam(rawText, awayName) || (na.length >= 3 && new RegExp(`(?:^| )${na.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$| )`).test(t))));
  if (fullH && !fullA) return 'H';
  if (fullA && !fullH) return 'A';
  if (fullH && fullA) return 'BOTH';

  const hToks = significantTeamTokens(homeName);
  const aToks = significantTeamTokens(awayName);
  const hDistinct = hToks.filter((w) => !aToks.includes(w));
  const aDistinct = aToks.filter((w) => !hToks.includes(w));
  const words = new Set(t.split(' ').filter(Boolean));

  const hitTok = (tok) => words.has(tok) || (tok.length >= 5 && t.includes(tok));
  const dH = hDistinct.filter(hitTok).length;
  const dA = aDistinct.filter(hitTok).length;
  if (dH > 0 && dA === 0) return 'H';
  if (dA > 0 && dH === 0) return 'A';
  if (dH > 0 && dA > 0) return 'BOTH';

  const cH = hToks.filter(hitTok).length;
  const cA = aToks.filter(hitTok).length;
  if (cH > 0 && cA === 0) return 'H';
  if (cA > 0 && cH === 0) return 'A';
  return '';
}

function detectTeamSideInText(rawText, ev = {}) {
  const t = norm(rawText);
  if (!t) return '';
  const homeName = String((ev && ev.home) || '').trim();
  const awayName = String((ev && ev.away) || '').trim();

  const explicitH = /^(1|home|home team)$/.test(t) || /\bhome\b/.test(t);
  const explicitA = /^(2|away|away team)$/.test(t) || /\baway\b/.test(t);
  const explicitX = /^(x|draw|tie)$/.test(t);

  if (explicitX && !explicitH && !explicitA) return 'X';

  const clubMatch = (homeName || awayName) ? matchClubInText(rawText, homeName, awayName) : '';
  if (clubMatch === 'BOTH') return '';

  if (explicitH && !explicitA) {
    if (clubMatch === 'A') return ''; // Conflict: e.g. "Home (Chelsea)" when Chelsea is Away
    if (homeName && awayName && hasForeignTeamToken(rawText, homeName, awayName)) return '';
    return 'H';
  }
  if (explicitA && !explicitH) {
    if (clubMatch === 'H') return ''; // Conflict: e.g. "Away (Arsenal)" when Arsenal is Home
    if (homeName && awayName && hasForeignTeamToken(rawText, homeName, awayName)) return '';
    return 'A';
  }
  if (clubMatch === 'H' || clubMatch === 'A') {
    if (homeName && awayName && hasForeignTeamToken(rawText, homeName, awayName)) return '';
    return clubMatch;
  }
  return '';
}

// Strict dynamic {Home}/{Away} resolution for team-specific markets (Markets 7-14, 19-20, 25-26, 29-30).
// Rejects missing fixture teams, generic "Team ..." labels without team identity, wrong/foreign teams,
// and conflicting Home/Away designations.
function resolveStrictTeamIdentity(rawTitle, rawLabel, ev = {}) {
  const homeName = String((ev && ev.home) || '').trim();
  const awayName = String((ev && ev.away) || '').trim();
  if (!homeName || !awayName) {
    return { ok: false, reason: 'missing_fixture_team_identity' };
  }

  // Strip generic period ordinals so "1" in "1st half" or "2" in "2nd half" is never mistaken for Home(1)/Away(2)
  const cleanTitle = String(rawTitle || '').replace(/\b(1st|2nd|first|second)\s*[-\s]*half\b/gi, ' ').replace(/\b(1h|2h|ht)\b/gi, ' ');
  const cleanLabel = String(rawLabel || '')
    .replace(/\b(over|under)\s*\d*(?:\.\d+)?/gi, ' ')
    .replace(/\b(yes|no)\b/gi, ' ')
    .trim();

  if (hasForeignTeamToken(cleanTitle, homeName, awayName) || (cleanLabel && hasForeignTeamToken(cleanLabel, homeName, awayName))) {
    return { ok: false, reason: 'wrong_team_identity' };
  }

  const titleClub = matchClubInText(cleanTitle, homeName, awayName);
  const labelClub = cleanLabel ? matchClubInText(cleanLabel, homeName, awayName) : '';
  if (titleClub === 'BOTH' || labelClub === 'BOTH') {
    return { ok: false, reason: 'ambiguous_both_teams_in_team_market' };
  }

  const titleSide = detectTeamSideInText(cleanTitle, ev);
  const labelSide = cleanLabel ? detectTeamSideInText(cleanLabel, ev) : '';

  if ((titleSide === 'H' && labelSide === 'A') || (titleSide === 'A' && labelSide === 'H')) {
    return { ok: false, reason: 'conflicting_home_away_team_identity' };
  }

  const teamSide = (titleSide === 'H' || titleSide === 'A')
    ? titleSide
    : ((labelSide === 'H' || labelSide === 'A') ? labelSide : '');

  if (teamSide !== 'H' && teamSide !== 'A') {
    return { ok: false, reason: 'unresolved_generic_team_identity' };
  }

  return {
    ok: true,
    teamSide,
    selectedTeam: teamSide === 'H' ? homeName : awayName,
  };
}

function parseDoubleChanceSide(rawLabel, ev = {}) {
  const l = norm(rawLabel);
  const compact = l.replace(/\s+/g, '');
  if (!compact) return '';
  if (compact === '1x' || compact === 'homeordraw' || compact === '1ordraw' || compact === '1orx' || compact === 'draworhome' || compact === 'xor1') return '1X';
  if (compact === 'x2' || compact === 'draworaway' || compact === 'drawor2' || compact === 'xor2' || compact === 'awayordraw' || compact === '2orx') return 'X2';
  if (compact === '12' || compact === 'homeoraway' || compact === '1or2' || compact === 'awayorhome' || compact === '2or1') return '12';
  if (/\bor\b/.test(l)) {
    const parts = String(rawLabel || '').split(/\bor\b/i).map((s) => s.trim());
    if (parts.length === 2) {
      const p0 = detectTeamSideInText(parts[0], ev);
      const p1 = detectTeamSideInText(parts[1], ev);
      if (!p0 || !p1 || p0 === p1) return '';
      const pair = new Set([p0, p1]);
      if (pair.has('H') && pair.has('X')) return '1X';
      if (pair.has('A') && pair.has('X')) return 'X2';
      if (pair.has('H') && pair.has('A')) return '12';
    }
  }
  return '';
}

function parseOverUnderParams(rawTitle, rawLabel, ev = null) {
  const stripOrdinalsAndTeams = (s) => {
    let out = String(s || '');
    // Strip actual home/away club names first so digits inside real club names
    // (e.g. "Schalke 04", "Hannover 96", "Mainz 05", "1. FC Koln", "TSG 1899 Hoffenheim")
    // are never misinterpreted as a conflicting Over/Under line in the heading.
    if (ev && typeof ev === 'object') {
      for (const team of [ev.home, ev.away].filter((t) => typeof t === 'string' && t.trim().length >= 2)) {
        const esc = team.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(esc, 'gi'), ' ');
      }
    }
    return out
      .replace(/\b(1st|2nd|3rd|4th|first|second)\s*[-\s]*half\b/gi, ' ')
      .replace(/\b(1h|2h|ht)\b/gi, ' ');
  };
  const titleClean = stripOrdinalsAndTeams(rawTitle).toLowerCase();
  const labelClean = stripOrdinalsAndTeams(rawLabel).toLowerCase();

  // Reject Asian split/quarter lines like "2, 2.5" or "2/2.5"
  if (/\d+(?:\.\d+)?\s*[,/]\s*\d+(?:\.\d+)?/.test(titleClean) || /\d+(?:\.\d+)?\s*[,/]\s*\d+(?:\.\d+)?/.test(labelClean)) {
    return null;
  }

  const ouLabel = /\b(over|under)\s*(\d+(?:\.\d+)?)\b/.exec(labelClean);
  const dirOnly = /\b(over|under)\b/.exec(labelClean);
  const titleLine = dirOnly ? /\b(\d+(?:\.\d+)?)\b/.exec(titleClean) : null;
  if (ouLabel && titleLine && Math.abs(parseFloat(ouLabel[2]) - parseFloat(titleLine[1])) > 0.001) {
    // Line in title conflicts with line in outcome label
    return null;
  }
  const line = ouLabel ? parseFloat(ouLabel[2]) : (titleLine ? parseFloat(titleLine[1]) : null);
  const dirWord = ouLabel ? ouLabel[1] : (dirOnly ? dirOnly[1] : '');
  if (line == null || !Number.isFinite(line) || line < 0 || !dirWord) return null;
  return { dir: dirWord === 'over' ? 'O' : 'U', line };
}

function parseYesNoOutcome(rawLabel) {
  const l = norm(rawLabel);
  if (l === 'yes' || l === 'gg' || l === 'y') return 'Y';
  if (l === 'no' || l === 'ng' || l === 'n') return 'N';
  if (/\byes\b/.test(l) && !/\bno\b/.test(l)) return 'Y';
  if (/\bno\b/.test(l) && !/\byes\b/.test(l)) return 'N';
  return '';
}

// -----------------------------------------------------------------------------
// STRICT HANDICAP & UNAPPROVED MARKET PROHIBITION (PART 5.4)
// -----------------------------------------------------------------------------

const HANDICAP_KEYWORD_RE = /\b(handicaps?|asian\s+handicaps?|european\s+handicaps?|3[\s-]*way\s+handicaps?|spreads?|puck\s+line|run\s+line|ah|eh)\b/i;
const SIGNED_HANDICAP_NUMBER_RE = /\(\s*[+-]\s*\d+(?:\.\d+)?\s*\)|(?:^|\s)[+-]\d+(?:\.\d+)?(?:\s|$)/;
const COLON_HANDICAP_SCORE_RE = /\b\d+\s*:\s*\d+\b/;

function isProhibitedHandicapText(rawTitle, rawLabel) {
  const title = String(rawTitle || '');
  const label = String(rawLabel || '');
  if (HANDICAP_KEYWORD_RE.test(title) || HANDICAP_KEYWORD_RE.test(label)) return true;
  if (SIGNED_HANDICAP_NUMBER_RE.test(title) || SIGNED_HANDICAP_NUMBER_RE.test(label)) return true;
  if (COLON_HANDICAP_SCORE_RE.test(title) || COLON_HANDICAP_SCORE_RE.test(label)) return true;
  return false;
}

const PROHIBITED_PERIOD_OR_PROP_RE = /\b(quarter|period|inning|sets?|10\s*mins?|15\s*mins?|30\s*mins?|60\s*mins?|75\s*mins?|minutes?|interval|from\s+\d+\s+to\s+\d+|rest\s+of\s+match|extra\s+time|overtime|penalt(?:y|ies)|shootout)\b/i;
const PROHIBITED_HT_FT_RE = /\b(half\s*[-\s]*time\s*[/\- ]+\s*full\s*[-\s]*time|halftime\s*[/\- ]+\s*fulltime|ht\s*[/\-]\s*ft|ht\s+ft)\b/i;
const PROHIBITED_FIRST_LAST_GOAL_RE = /\b(first\s+goal|1st\s+goal|last\s+goal|next\s+goal|first\s+team\s+to\s+score|last\s+team\s+to\s+score|team\s+to\s+score\s+first|team\s+to\s+score\s+last|first\s+corner|last\s+corner)\b/i;
const PROHIBITED_OTHER_FOOTBALL_RE = /\b(2\s*up|3\s*up|2\s*goals?\s*ahead|to\s+win\s+either\s+half|win\s+either\s+half|to\s+win\s+a\s+half|to\s+win\s+any\s+half|to\s+win\s+both\s+halves|win\s+both\s+halves|highest\s*[-\s]*scoring\s+half|half\s+with\s+most\s+goals|any\s+team\s+to\s+win|either\s+team\s+to\s+win|match\s+not\s+a\s+draw|correct\s+score|exact\s+score|exact\s+goals?|exact\s+total|exact\s+corners?|exact\s+bookings?|odd\s*\/?\s*even|winning\s+margin|win\s+margin|multi\s*[-\s]*goals?|goals?\s+range|corner\s+range|race\s+to|players?|scorer|goalscorer|anytime|cards?|bookings?|yellow|red|sending\s+off|shots?|offsides?|fouls?|free\s*kicks?|throw\s*ins?|var|substitute|qualify|win\s+from\s+behind|asian)\b/i;

function detectMarketPeriod(rawTitle, rawLabel, ev = {}) {
  // Strip team names before checking short tokens like "ht" so team names never false-trigger
  let t = String(rawTitle || '');
  if (ev && ev.home) t = t.replace(new RegExp(String(ev.home).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');
  if (ev && ev.away) t = t.replace(new RegExp(String(ev.away).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' ');

  const is1H = /\b(1st\s*[-\s]*half|first\s*[-\s]*half|half\s*[-\s]*time|halftime|1h|ht)\b/i.test(t);
  const is2H = /\b(2nd\s*[-\s]*half|second\s*[-\s]*half|2h)\b/i.test(t);
  if (is1H && is2H) return { ok: false, reason: 'ambiguous_or_htft_period' };

  const lbl = String(rawLabel || '');
  const lbl1H = /\b(1st\s*[-\s]*half|first\s*[-\s]*half|1h)\b/i.test(lbl);
  const lbl2H = /\b(2nd\s*[-\s]*half|second\s*[-\s]*half|2h)\b/i.test(lbl);
  if ((is1H && lbl2H) || (is2H && lbl1H) || (!is1H && !is2H && (lbl1H || lbl2H))) {
    return { ok: false, reason: 'period_mismatch_between_market_and_selection' };
  }

  return { ok: true, period: is1H ? '1h' : (is2H ? '2h' : 'ft') };
}

function buildResolvedLabel(approvedMarketId, selectedTeam) {
  const def = APPROVED_MARKETS[approvedMarketId];
  if (!def) return '';
  if (!def.teamSpecific || !selectedTeam) return def.name;
  return def.name
    .replace(/\bHome Team\b/i, selectedTeam)
    .replace(/\bAway Team\b/i, selectedTeam)
    .replace(/\bHome\b/i, selectedTeam)
    .replace(/\bAway\b/i, selectedTeam);
}

// -----------------------------------------------------------------------------
// DETERMINISTIC 30-MARKET MATCHER
// -----------------------------------------------------------------------------

function matchApprovedMarket(title, label, ev = {}) {
  const rawTitle = String(title || '').trim();
  const rawLabel = String(label || '').trim();
  const t = norm(rawTitle);
  const l = norm(rawLabel);

  if (!t || !l) {
    return { approved: false, reason: 'empty_market_or_outcome', rawTitle, rawLabel };
  }

  // 1. Strict Handicap Prohibition (Part 5.4)
  if (isProhibitedHandicapText(rawTitle, rawLabel)) {
    return { approved: false, reason: 'prohibited_handicap_market', rawTitle, rawLabel };
  }

  // 2. Reject prohibited HT/FT, first/last goal, combos, props, and unapproved markets
  if (PROHIBITED_HT_FT_RE.test(rawTitle) || PROHIBITED_HT_FT_RE.test(rawLabel)) {
    return { approved: false, reason: 'prohibited_ht_ft_market', rawTitle, rawLabel };
  }
  if (PROHIBITED_FIRST_LAST_GOAL_RE.test(rawTitle) || PROHIBITED_FIRST_LAST_GOAL_RE.test(rawLabel)) {
    return { approved: false, reason: 'prohibited_first_or_last_goal_market', rawTitle, rawLabel };
  }
  if (PROHIBITED_PERIOD_OR_PROP_RE.test(rawTitle) || PROHIBITED_OTHER_FOOTBALL_RE.test(rawTitle)) {
    return { approved: false, reason: 'unapproved_football_market', rawTitle, rawLabel };
  }
  if (/[&+]/.test(rawTitle) || /\band\b/i.test(rawTitle) || /[&]/.test(rawLabel)) {
    return { approved: false, reason: 'unapproved_combo_market', rawTitle, rawLabel };
  }

  // 3. Determine exact period ('ft', '1h', '2h')
  const per = detectMarketPeriod(rawTitle, rawLabel, ev);
  if (!per.ok) {
    return { approved: false, reason: per.reason, rawTitle, rawLabel };
  }
  const period = per.period;
  const prefix = period === '1h' ? '1H:' : (period === '2h' ? '2H:' : '');

  // Strip period prefix from normalized title for clean structural matching
  const tCore = norm(
    rawTitle
      .replace(/\b(1st|2nd|first|second)\s*[-\s]*half\b/gi, ' ')
      .replace(/\b(half\s*[-\s]*time|halftime|1h|2h|ht)\b/gi, ' ')
  );

  // ---------------------------------------------------------------------------
  // CORNERS FAMILY (Markets 27, 28, 29, 30 — Full-match ONLY)
  // ---------------------------------------------------------------------------
  if (/\bcorners?\b/.test(tCore) || /\bcorners?\b/.test(l)) {
    if (period !== 'ft') {
      return { approved: false, reason: 'unapproved_half_corner_market', rawTitle, rawLabel };
    }
    // Market 28: Corner 1X2
    if (/\b(1x2|most\s+corners|corner\s+match\s+bet|corners?\s+result|corners?\s+winner)\b/.test(tCore) && !/\b(total|over|under)\b/.test(tCore)) {
      const side = detectTeamSideInText(rawLabel, ev);
      if (side === 'H' || side === 'X' || side === 'A') {
        return {
          approved: true,
          approvedMarketId: 'corner_1x2',
          marketName: APPROVED_MARKETS.corner_1x2.name,
          period: 'ft',
          side,
          canonicalOutcome: side,
        };
      }
      return { approved: false, reason: 'unrecognized_corner_1x2_outcome', rawTitle, rawLabel };
    }

    // Markets 27, 29, 30: Corner Over/Under (Total Corners vs Home/Away Team Total Corners)
    const ou = parseOverUnderParams(rawTitle, rawLabel, ev);
    if (!ou) {
      return { approved: false, reason: 'unrecognized_corner_total_line', rawTitle, rawLabel };
    }
    const mentionsGenericTeamWord = /\bteam\b/.test(tCore);
    const hasHomeAwayOrClub = Boolean(
      /\b(home|away)\b/.test(tCore) ||
      (ev && (ev.home || ev.away) && matchClubInText(rawTitle, ev.home || '', ev.away || '')) ||
      hasForeignTeamToken(rawTitle, (ev && ev.home) || '', (ev && ev.away) || '')
    );

    if (mentionsGenericTeamWord || hasHomeAwayOrClub) {
      const resolved = resolveStrictTeamIdentity(rawTitle, rawLabel, ev);
      if (!resolved.ok) {
        return { approved: false, reason: resolved.reason, rawTitle, rawLabel };
      }
      const id = resolved.teamSide === 'H' ? 'home_team_total_corners' : 'away_team_total_corners';
      return {
        approved: true,
        approvedMarketId: id,
        marketName: APPROVED_MARKETS[id].name,
        resolvedMarketLabel: buildResolvedLabel(id, resolved.selectedTeam),
        period: 'ft',
        teamSide: resolved.teamSide,
        selectedTeam: resolved.selectedTeam,
        dir: ou.dir,
        side: ou.dir,
        line: ou.line,
        canonicalOutcome: `${resolved.teamSide}:CORNER:${ou.dir}:${ou.line}`,
      };
    }

    if (/^(total corners|corners total|corners over under|corners|match corners)$/.test(tCore)) {
      return {
        approved: true,
        approvedMarketId: 'total_corners',
        marketName: APPROVED_MARKETS.total_corners.name,
        period: 'ft',
        dir: ou.dir,
        side: ou.dir,
        line: ou.line,
        canonicalOutcome: `CORNER:${ou.dir}:${ou.line}`,
      };
    }
    return { approved: false, reason: 'unapproved_corner_market', rawTitle, rawLabel };
  }

  // ---------------------------------------------------------------------------
  // MARKETS 11 & 12: HOME / AWAY TEAM TO SCORE IN BOTH HALVES (Full-match)
  // ---------------------------------------------------------------------------
  if (/\bscore in both halves\b|\bboth halves\b/.test(tCore)) {
    if (period !== 'ft') {
      return { approved: false, reason: 'invalid_period_for_score_both_halves', rawTitle, rawLabel };
    }
    // Reject match-wide "Both teams to score in both halves" or "Goals in both halves"
    if (/\bboth teams\b|\bgoals in both halves\b/.test(tCore)) {
      return { approved: false, reason: 'unapproved_match_both_halves_market', rawTitle, rawLabel };
    }
    const resolved = resolveStrictTeamIdentity(rawTitle, rawLabel, ev);
    if (!resolved.ok) {
      return { approved: false, reason: resolved.reason, rawTitle, rawLabel };
    }
    let yn = parseYesNoOutcome(rawLabel);
    if (!yn) {
      // If heading is "To score in both halves" and outcome is purely the team name (meaning Yes)
      const labelSideOnly = detectTeamSideInText(rawLabel, ev);
      if (labelSideOnly === resolved.teamSide && !/\b(yes|no)\b/i.test(rawLabel)) yn = 'Y';
    }
    if (yn !== 'Y' && yn !== 'N') {
      return { approved: false, reason: 'unrecognized_score_both_halves_outcome', rawTitle, rawLabel };
    }
    const id = resolved.teamSide === 'H' ? 'home_score_both_halves' : 'away_score_both_halves';
    return {
      approved: true,
      approvedMarketId: id,
      marketName: APPROVED_MARKETS[id].name,
      resolvedMarketLabel: buildResolvedLabel(id, resolved.selectedTeam),
      period: 'ft',
      teamSide: resolved.teamSide,
      selectedTeam: resolved.selectedTeam,
      side: yn,
      yesNo: yn,
      canonicalOutcome: `${resolved.teamSide}:${yn}`,
    };
  }

  // ---------------------------------------------------------------------------
  // MARKETS 9 & 10: HOME / AWAY CLEAN SHEET (Full-match ONLY)
  // ---------------------------------------------------------------------------
  if (/\bclean sheet\b/.test(tCore)) {
    if (period !== 'ft') {
      return { approved: false, reason: 'unapproved_half_clean_sheet_market', rawTitle, rawLabel };
    }
    const resolved = resolveStrictTeamIdentity(rawTitle, rawLabel, ev);
    if (!resolved.ok) {
      return { approved: false, reason: resolved.reason, rawTitle, rawLabel };
    }
    let yn = parseYesNoOutcome(rawLabel);
    if (!yn) {
      const labelSideOnly = detectTeamSideInText(rawLabel, ev);
      if (labelSideOnly === resolved.teamSide && !/\b(yes|no)\b/i.test(rawLabel)) yn = 'Y';
    }
    if (yn !== 'Y' && yn !== 'N') {
      return { approved: false, reason: 'unrecognized_clean_sheet_outcome', rawTitle, rawLabel };
    }
    const id = resolved.teamSide === 'H' ? 'home_clean_sheet' : 'away_clean_sheet';
    return {
      approved: true,
      approvedMarketId: id,
      marketName: APPROVED_MARKETS[id].name,
      resolvedMarketLabel: buildResolvedLabel(id, resolved.selectedTeam),
      period: 'ft',
      teamSide: resolved.teamSide,
      selectedTeam: resolved.selectedTeam,
      side: yn,
      yesNo: yn,
      canonicalOutcome: `${resolved.teamSide}:${yn}`,
    };
  }

  // ---------------------------------------------------------------------------
  // MARKETS 13 & 14: HOME / AWAY WIN TO NIL (Full-match ONLY)
  // ---------------------------------------------------------------------------
  if (/\bwin to nil\b/.test(tCore)) {
    if (period !== 'ft') {
      return { approved: false, reason: 'unapproved_half_win_to_nil_market', rawTitle, rawLabel };
    }
    const resolved = resolveStrictTeamIdentity(rawTitle, rawLabel, ev);
    if (!resolved.ok) {
      return { approved: false, reason: resolved.reason, rawTitle, rawLabel };
    }
    let yn = parseYesNoOutcome(rawLabel);
    if (!yn) {
      const labelSideOnly = detectTeamSideInText(rawLabel, ev);
      if (labelSideOnly === resolved.teamSide && !/\b(yes|no)\b/i.test(rawLabel)) yn = 'Y';
    }
    if (yn !== 'Y' && yn !== 'N') {
      return { approved: false, reason: 'unrecognized_win_to_nil_outcome', rawTitle, rawLabel };
    }
    const id = resolved.teamSide === 'H' ? 'home_win_to_nil' : 'away_win_to_nil';
    return {
      approved: true,
      approvedMarketId: id,
      marketName: APPROVED_MARKETS[id].name,
      resolvedMarketLabel: buildResolvedLabel(id, resolved.selectedTeam),
      period: 'ft',
      teamSide: resolved.teamSide,
      selectedTeam: resolved.selectedTeam,
      side: yn,
      yesNo: yn,
      canonicalOutcome: `${resolved.teamSide}:${yn}`,
    };
  }

  // ---------------------------------------------------------------------------
  // MARKETS 6, 18, 24: BOTH TEAMS TO SCORE (FT, 1H, 2H — Yes & No)
  // ---------------------------------------------------------------------------
  if (/^(both teams to score|both teams score|both teams to score gg ng|btts|gg ng)$/.test(tCore)) {
    const yn = parseYesNoOutcome(rawLabel);
    if (yn !== 'Y' && yn !== 'N') {
      return { approved: false, reason: 'unrecognized_btts_outcome', rawTitle, rawLabel };
    }
    const id = period === '1h' ? 'first_half_btts' : (period === '2h' ? 'second_half_btts' : 'btts');
    return {
      approved: true,
      approvedMarketId: id,
      marketName: APPROVED_MARKETS[id].name,
      period,
      side: yn,
      yesNo: yn,
      canonicalOutcome: `${prefix}${yn}`,
    };
  }

  // ---------------------------------------------------------------------------
  // MARKET 3: DRAW NO BET (Full-match ONLY)
  // ---------------------------------------------------------------------------
  if (/^(draw no bet|dnb)$/.test(tCore)) {
    if (period !== 'ft') {
      return { approved: false, reason: 'unapproved_half_draw_no_bet_market', rawTitle, rawLabel };
    }
    const side = detectTeamSideInText(rawLabel, ev);
    if (side === 'H' || side === 'A') {
      return {
        approved: true,
        approvedMarketId: 'draw_no_bet',
        marketName: APPROVED_MARKETS.draw_no_bet.name,
        period: 'ft',
        side,
        canonicalOutcome: side,
      };
    }
    return { approved: false, reason: 'unrecognized_dnb_outcome', rawTitle, rawLabel };
  }

  // ---------------------------------------------------------------------------
  // MARKET 4: 1X2 (1UP) (Full-match ONLY, preserves 1UP early-win rule)
  // ---------------------------------------------------------------------------
  if (/\b1\s*up\b|\b1\s*goal\s*ahead\b/.test(tCore)) {
    if (period !== 'ft') {
      return { approved: false, reason: 'unapproved_half_1up_market', rawTitle, rawLabel };
    }
    if (/\b(double chance|total|over|under)\b/.test(tCore)) {
      return { approved: false, reason: 'unapproved_1up_variant', rawTitle, rawLabel };
    }
    const side = detectTeamSideInText(rawLabel, ev);
    if (side === 'H' || side === 'X' || side === 'A') {
      return {
        approved: true,
        approvedMarketId: 'match_result_1x2_1up',
        marketName: APPROVED_MARKETS.match_result_1x2_1up.name,
        period: 'ft',
        earlyWinRule: '1UP',
        leadThreshold: 1,
        side,
        canonicalOutcome: side,
      };
    }
    return { approved: false, reason: 'unrecognized_1up_outcome', rawTitle, rawLabel };
  }

  // ---------------------------------------------------------------------------
  // MARKETS 2, 16, 22: DOUBLE CHANCE (FT, 1H, 2H)
  // ---------------------------------------------------------------------------
  if (/^(double chance|dc)$/.test(tCore)) {
    const side = parseDoubleChanceSide(rawLabel, ev);
    if (side === '1X' || side === 'X2' || side === '12') {
      const id = period === '1h'
        ? 'first_half_double_chance'
        : (period === '2h' ? 'second_half_double_chance' : 'double_chance');
      return {
        approved: true,
        approvedMarketId: id,
        marketName: APPROVED_MARKETS[id].name,
        period,
        side,
        canonicalOutcome: `${prefix}${side}`,
      };
    }
    return { approved: false, reason: 'unrecognized_double_chance_outcome', rawTitle, rawLabel };
  }

  // ---------------------------------------------------------------------------
  // MARKETS 5, 7, 8, 17, 19, 20, 23, 25, 26: GOALS TOTAL & TEAM TOTAL (FT, 1H, 2H)
  // ---------------------------------------------------------------------------
  const ou = parseOverUnderParams(rawTitle, rawLabel, ev);
  if (ou && !/\b(1x2|result|winner|double chance|to win|to score)\b/.test(tCore)) {
    const cleanForTeam = rawTitle
      .replace(/\b(1st|2nd|first|second)\s*[-\s]*half\b/gi, ' ')
      .replace(/\b(half\s*[-\s]*time|halftime|1h|2h|ht)\b/gi, ' ');
    const cleanLabelWithoutOu = rawLabel.replace(/\b(over|under)\s*\d*(?:\.\d+)?/gi, '').trim();

    const mentionsTeamWord = /\b(team\s+total|team\s+goals|home\s+total|away\s+total|home\s+team|away\s+team|total\s+home|total\s+away)\b/i.test(cleanForTeam);
    const hasTeamIndicator = Boolean(
      mentionsTeamWord ||
      /\b(home|away)\b/i.test(cleanForTeam) ||
      /\b(home|away)\b/i.test(cleanLabelWithoutOu) ||
      (ev && (ev.home || ev.away) && matchClubInText(cleanForTeam, ev.home || '', ev.away || '')) ||
      (cleanLabelWithoutOu && ev && (ev.home || ev.away) && matchClubInText(cleanLabelWithoutOu, ev.home || '', ev.away || '')) ||
      hasForeignTeamToken(cleanForTeam, (ev && ev.home) || '', (ev && ev.away) || '')
    );

    if (hasTeamIndicator) {
      if (!/\b(total|goals?|over\s*\/?\s*under)\b/i.test(cleanForTeam)) {
        return { approved: false, reason: 'unapproved_team_ou_heading', rawTitle, rawLabel };
      }
      const resolved = resolveStrictTeamIdentity(rawTitle, rawLabel, ev);
      if (!resolved.ok) {
        return { approved: false, reason: resolved.reason, rawTitle, rawLabel };
      }
      let id;
      if (period === '1h') {
        id = resolved.teamSide === 'H' ? 'first_half_home_team_total' : 'first_half_away_team_total';
      } else if (period === '2h') {
        id = resolved.teamSide === 'H' ? 'second_half_home_team_total' : 'second_half_away_team_total';
      } else {
        id = resolved.teamSide === 'H' ? 'home_team_total' : 'away_team_total';
      }
      return {
        approved: true,
        approvedMarketId: id,
        marketName: APPROVED_MARKETS[id].name,
        resolvedMarketLabel: buildResolvedLabel(id, resolved.selectedTeam),
        period,
        teamSide: resolved.teamSide,
        selectedTeam: resolved.selectedTeam,
        dir: ou.dir,
        side: ou.dir,
        line: ou.line,
        canonicalOutcome: `${prefix}${resolved.teamSide}:${ou.dir}:${ou.line}`,
      };
    }

    // Match-wide Goals Total (FT, 1H, 2H)
    const tWithoutLine = tCore.replace(/\b\d+(?:\s+\d+)?\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (/^(total|total goals|goals total|match goals|over under|goals over under|goals)$/.test(tWithoutLine)) {
      const id = period === '1h'
        ? 'first_half_total'
        : (period === '2h' ? 'second_half_total' : 'total_goals');
      return {
        approved: true,
        approvedMarketId: id,
        marketName: APPROVED_MARKETS[id].name,
        period,
        dir: ou.dir,
        side: ou.dir,
        line: ou.line,
        canonicalOutcome: `${prefix}${ou.dir}:${ou.line}`,
      };
    }
    return { approved: false, reason: 'unapproved_total_market', rawTitle, rawLabel };
  }

  // ---------------------------------------------------------------------------
  // MARKETS 1, 15, 21: 1X2 (FT, 1H, 2H)
  // ---------------------------------------------------------------------------
  if (/^(1x2|match result|full time result|match winner|regular time|3 way|ft result|result|winner|full time)$/.test(tCore)) {
    if ((period === '1h' || period === '2h') && /\b(full time|regular time|ft)\b/.test(tCore)) {
      return { approved: false, reason: 'period_conflict_in_1x2_heading', rawTitle, rawLabel };
    }
    const side = detectTeamSideInText(rawLabel, ev);
    if (side === 'H' || side === 'X' || side === 'A') {
      const id = period === '1h'
        ? 'first_half_1x2'
        : (period === '2h' ? 'second_half_1x2' : 'match_result_1x2');
      return {
        approved: true,
        approvedMarketId: id,
        marketName: APPROVED_MARKETS[id].name,
        period,
        side,
        canonicalOutcome: `${prefix}${side}`,
      };
    }
    return { approved: false, reason: 'unrecognized_1x2_outcome', rawTitle, rawLabel };
  }

  return { approved: false, reason: 'unapproved_market_type', rawTitle, rawLabel };
}

// -----------------------------------------------------------------------------
// DETERMINISTIC LIVE BANGBET MARKET MATCHING & SLIP VERIFICATION HELPERS
// -----------------------------------------------------------------------------

function normalizeLegMarketIdentity(leg, evInput = null) {
  if (!leg || typeof leg !== 'object') return { ok: false, reason: 'missing_leg' };
  const ev = {
    home: (evInput && evInput.home) || leg.home || leg.homeTeam || '',
    away: (evInput && evInput.away) || leg.away || leg.awayTeam || '',
  };
  const rawMarket = leg.market || leg.bookmakerMarketLabel || leg.title || '';
  const rawOutcome = leg.outcome || leg.selectionLabel || leg.label || '';

  // Reject any candidate carrying a handicap property on football
  if (leg.hcp != null || leg.handicap != null) {
    return { ok: false, reason: 'prohibited_handicap_field_on_football_candidate' };
  }

  if (rawMarket && rawOutcome) {
    const parsed = matchApprovedMarket(rawMarket, rawOutcome, ev);
    if (!parsed || !parsed.approved) {
      return { ok: false, reason: (parsed && parsed.reason) || 'unapproved_market' };
    }
    if (leg.approvedMarketId && leg.approvedMarketId !== parsed.approvedMarketId) {
      return { ok: false, reason: 'approved_market_id_mismatch' };
    }
    if (leg.period && leg.period !== parsed.period) {
      return { ok: false, reason: 'period_mismatch' };
    }
    if (leg.line != null && parsed.line != null && Math.abs(Number(leg.line) - Number(parsed.line)) > 0.001) {
      return { ok: false, reason: 'line_mismatch' };
    }
    if (leg.line != null && parsed.line == null) {
      return { ok: false, reason: 'unexpected_line_on_non_line_market' };
    }
    if (leg.teamSide && parsed.teamSide && leg.teamSide !== parsed.teamSide) {
      return { ok: false, reason: 'team_side_mismatch' };
    }
    if (leg.selectedTeam && parsed.selectedTeam && !sameTeam(leg.selectedTeam, parsed.selectedTeam)) {
      return { ok: false, reason: 'selected_team_identity_mismatch' };
    }
    if (leg.canonicalOutcome && leg.canonicalOutcome !== parsed.canonicalOutcome) {
      return { ok: false, reason: 'canonical_outcome_mismatch' };
    }
    return { ok: true, matched: parsed, ev };
  }

  return { ok: false, reason: 'missing_market_or_outcome_label' };
}

function liveCandidateMatchesIdentity(liveItem, expected, ev) {
  if (!liveItem || typeof liveItem !== 'object') return false;
  const xm = matchApprovedMarket(liveItem.title, liveItem.label, ev);
  if (!xm || !xm.approved) return false;
  if (xm.approvedMarketId !== expected.approvedMarketId) return false;
  if (xm.period !== expected.period) return false;
  if (xm.canonicalOutcome !== expected.canonicalOutcome) return false;
  if (expected.line != null || xm.line != null) {
    if (expected.line == null || xm.line == null) return false;
    if (Math.abs(Number(expected.line) - Number(xm.line)) > 0.001) return false;
  }
  if (expected.teamSide || xm.teamSide) {
    if (expected.teamSide !== xm.teamSide) return false;
  }
  return true;
}

function findMatchingLiveMarket(liveMarkets, leg) {
  if (!Array.isArray(liveMarkets) || !liveMarkets.length || !leg) return null;
  const normLeg = normalizeLegMarketIdentity(leg);
  if (!normLeg.ok) return null;
  const { matched, ev } = normLeg;

  const targetMarketId = String(leg.marketId || leg.bookmakerMarketId || '').trim();
  const targetOutcomeId = String(leg.outcomeId || leg.selectionId || '').trim();
  const rawMarket = leg.market || leg.bookmakerMarketLabel || leg.title || '';
  const rawOutcome = leg.outcome || leg.selectionLabel || leg.label || '';

  // Pass 0 (Preferred): Exact BangBet marketId + outcomeId match, verified against 30-market identity
  if (targetMarketId && targetOutcomeId) {
    const idMatches = liveMarkets.filter((x) =>
      String(x.marketId || '').trim() === targetMarketId &&
      String(x.outcomeId || '').trim() === targetOutcomeId &&
      liveCandidateMatchesIdentity(x, matched, ev)
    );
    const clickableId = idMatches.find((x) => x.i >= 0);
    if (clickableId) return clickableId;
    if (idMatches.length) return idMatches[0];
  }

  // Pass 1: Exact normalized title + label match with verified 30-market identity
  const same = (a, b) => norm(a) === norm(b);
  const exactMatches = liveMarkets.filter((x) =>
    same(x.title, rawMarket) &&
    same(x.label, rawOutcome) &&
    liveCandidateMatchesIdentity(x, matched, ev)
  );
  const clickableExact = exactMatches.find((x) => x.i >= 0);
  if (clickableExact) return clickableExact;
  if (exactMatches.length) return exactMatches[0];

  // Pass 2: Explicit reviewed alias match — unambiguous canonical match only
  const canonicalMatches = liveMarkets.filter((x) => liveCandidateMatchesIdentity(x, matched, ev));
  if (!canonicalMatches.length) return null;

  // Reject if multiple distinct non-synonymous headings map with conflicting prices when clickable is ambiguous
  const distinctClickable = canonicalMatches.filter((x) => x.i >= 0);
  if (distinctClickable.length === 1) return distinctClickable[0];
  if (distinctClickable.length > 1) {
    const titles = new Set(distinctClickable.map((x) => norm(x.title)));
    if (titles.size === 1) return distinctClickable[0];
    return null; // Ambiguous live mapping — reject rather than guess
  }
  const titlesAll = new Set(canonicalMatches.map((x) => norm(x.title)));
  if (titlesAll.size > 1) return null;
  return canonicalMatches[0];
}

function slipOutcomeSynonymsForLeg(leg, normalizeSlipText) {
  const normFn = typeof normalizeSlipText === 'function' ? normalizeSlipText : norm;
  const out = new Set();
  const rawOutcome = leg.outcome || leg.selectionLabel || '';
  const raw = normFn(rawOutcome);
  if (raw) out.add(raw);

  const normLeg = normalizeLegMarketIdentity(leg);
  if (!normLeg.ok) return [...out];
  const m = normLeg.matched;
  const home = normLeg.ev.home;
  const away = normLeg.ev.away;
  const id = m.approvedMarketId;

  if (id === 'double_chance' || id === 'first_half_double_chance' || id === 'second_half_double_chance') {
    const map = {
      '1X': ['1 x', '1x', 'home or draw', 'homeordraw', '1 or draw', '1 or x'],
      'X2': ['x 2', 'x2', 'draw or away', 'draworaway', 'draw or 2', 'x or 2'],
      '12': ['1 2', '12', 'home or away', 'homeoraway', '1 or 2'],
    };
    for (const s of (map[m.side] || [])) out.add(normFn(s));
    if (m.side === '1X' && home) out.add(normFn(`${home} or draw`));
    if (m.side === 'X2' && away) out.add(normFn(`draw or ${away}`));
    if (m.side === '12' && home && away) out.add(normFn(`${home} or ${away}`));
  } else if (
    id === 'match_result_1x2' ||
    id === 'match_result_1x2_1up' ||
    id === 'draw_no_bet' ||
    id === 'first_half_1x2' ||
    id === 'second_half_1x2' ||
    id === 'corner_1x2'
  ) {
    if (m.side === 'H') {
      out.add('1');
      out.add('home');
      if (home) out.add(normFn(home));
    } else if (m.side === 'X') {
      out.add('x');
      out.add('draw');
    } else if (m.side === 'A') {
      out.add('2');
      out.add('away');
      if (away) out.add(normFn(away));
    }
  } else if (m.line != null && (m.dir === 'O' || m.dir === 'U')) {
    const word = m.dir === 'O' ? 'over' : 'under';
    out.add(normFn(`${word} ${m.line}`));
    if (m.selectedTeam) {
      out.add(normFn(`${m.selectedTeam} ${word} ${m.line}`));
    }
  } else if (id === 'btts' || id === 'first_half_btts' || id === 'second_half_btts') {
    if (m.yesNo === 'Y') {
      out.add('yes');
      out.add('gg');
    } else if (m.yesNo === 'N') {
      out.add('no');
      out.add('ng');
    }
  } else if (
    id === 'home_clean_sheet' ||
    id === 'away_clean_sheet' ||
    id === 'home_score_both_halves' ||
    id === 'away_score_both_halves' ||
    id === 'home_win_to_nil' ||
    id === 'away_win_to_nil'
  ) {
    if (m.yesNo === 'Y') {
      out.add('yes');
      if (m.selectedTeam) out.add(normFn(`${m.selectedTeam} yes`));
    } else if (m.yesNo === 'N') {
      out.add('no');
      if (m.selectedTeam) out.add(normFn(`${m.selectedTeam} no`));
    }
  }

  return [...out].filter(Boolean);
}

function matchesApprovedFilter(cand, filters) {
  if (!Array.isArray(filters) || !filters.length) return true;
  const cid = cand.approvedMarketId || '';
  const def = getApprovedMarket(cid);
  const candMarketNorm = norm(cand.market || '');
  const candNameNorm = def ? norm(def.name) : '';
  const aliases = def
    ? def.aliases.map((a) => norm(a.replace('{home}', cand.home || '').replace('{away}', cand.away || '')))
    : [];

  for (const rawF of filters) {
    const f = norm(rawF);
    if (!f) continue;
    if (cid && norm(cid) === f) return true;
    if (candNameNorm && candNameNorm === f) return true;
    if (aliases.some((a) => a && (a === f || a.includes(f) || f.includes(a)))) return true;
    if (candMarketNorm && (candMarketNorm === f || candMarketNorm.includes(f))) return true;
  }
  return false;
}

// Deterministic multi-check validator: verifies any AI or candidate football selection
// against both the strict 30-market catalogue AND the live BangBet markets for the fixture.
function validateSelectionAgainstLiveMarkets(selection, liveMarkets, ev = {}) {
  if (!selection || typeof selection !== 'object') {
    return { valid: false, reason: 'missing_selection' };
  }
  const mergedEv = {
    home: ev.home || selection.home || selection.homeTeam || '',
    away: ev.away || selection.away || selection.awayTeam || '',
  };
  const normLeg = normalizeLegMarketIdentity(selection, mergedEv);
  if (!normLeg.ok) {
    return { valid: false, reason: normLeg.reason };
  }
  const m = normLeg.matched;
  if (!Array.isArray(liveMarkets) || !liveMarkets.length) {
    return { valid: false, reason: 'no_live_bangbet_markets' };
  }
  const live = findMatchingLiveMarket(liveMarkets, {
    ...selection,
    home: mergedEv.home,
    away: mergedEv.away,
    approvedMarketId: m.approvedMarketId,
    period: m.period,
    canonicalOutcome: m.canonicalOutcome,
    line: m.line,
    side: m.side,
    teamSide: m.teamSide,
    selectedTeam: m.selectedTeam,
    dir: m.dir,
    yesNo: m.yesNo,
  });
  if (!live) {
    return { valid: false, reason: 'market_unavailable_on_bangbet' };
  }
  if (live.suspended === true || live.active === false || live.status === 'suspended' || live.isActive === 0) {
    return { valid: false, reason: 'market_suspended_on_bangbet' };
  }
  const odds = Number(live.odds);
  if (!Number.isFinite(odds) || odds <= 1.0 || odds >= 1000) {
    return { valid: false, reason: 'invalid_live_odds' };
  }
  return {
    valid: true,
    reason: 'approved_and_live_verified',
    approvedMarketId: m.approvedMarketId,
    marketName: m.marketName,
    resolvedMarketLabel: m.resolvedMarketLabel || m.marketName,
    period: m.period,
    line: m.line != null ? m.line : null,
    teamSide: m.teamSide || '',
    selectedTeam: m.selectedTeam || '',
    earlyWinRule: m.earlyWinRule || '',
    canonicalOutcome: m.canonicalOutcome,
    liveMarket: live,
    odds,
  };
}

// Strict deterministic boundary validator for any football leg/candidate (Phases 2 & 3).
// Rejects ALL handicap markets, unapproved markets, and team-specific markets missing
// explicit home/away team identity.
function validateFootballLegStrict(leg) {
  if (!leg || typeof leg !== 'object') {
    return { valid: false, reason: 'invalid_leg_object' };
  }
  const rawMkt = String(leg.rawMarketName || leg.market || '').trim();
  const displayMkt = String(leg.resolvedMarketLabel || leg.market || '').trim();
  const out = String(leg.outcome || '').trim();
  if (leg.hcp != null || leg.handicap != null || isProhibitedHandicapText(rawMkt, out) || isProhibitedHandicapText(displayMkt, out)) {
    return { valid: false, reason: 'prohibited_handicap_market' };
  }
  const mid = String(leg.approvedMarketId || '').trim();
  let def = mid ? APPROVED_MARKETS[mid] : null;
  if (mid && !def) {
    return { valid: false, reason: 'unapproved_football_market_id' };
  }
  if (!def) {
    const matched = matchApprovedMarket(rawMkt || displayMkt, out, { home: leg.home, away: leg.away });
    if (!matched || !matched.approved) {
      return { valid: false, reason: (matched && matched.reason) || 'unapproved_football_market' };
    }
    def = APPROVED_MARKETS[matched.approvedMarketId];
    return {
      valid: true,
      approvedMarketId: matched.approvedMarketId,
      resolvedMarketLabel: matched.resolvedMarketLabel || matched.marketName,
      selectedTeam: matched.selectedTeam || '',
      teamSide: matched.teamSide || '',
    };
  }
  if (def.teamSpecific) {
    const expectedSide = def.teamSide || (def.id.includes('home_') ? 'H' : (def.id.includes('away_') ? 'A' : ''));
    const expectedTeam = expectedSide === 'H' ? String(leg.home || '').trim() : (expectedSide === 'A' ? String(leg.away || '').trim() : '');
    let selTeam = String(leg.selectedTeam || '').trim();
    if (!selTeam && expectedTeam) {
      // Check if raw/display market explicitly names the expected team
      const sideInMkt = detectTeamSideInText(`${displayMkt} ${rawMkt} ${out}`, { home: leg.home, away: leg.away });
      if (sideInMkt === expectedSide) selTeam = expectedTeam;
    }
    if (!selTeam) {
      return { valid: false, reason: 'missing_team_identity_for_team_specific_market' };
    }
    if (expectedTeam && norm(selTeam) !== norm(expectedTeam)) {
      const sideOfSel = detectTeamSideInText(selTeam, { home: leg.home, away: leg.away });
      if (sideOfSel !== expectedSide) {
        return { valid: false, reason: 'wrong_team_identity_for_team_specific_market' };
      }
    }
    const resolvedLabel = buildResolvedLabel(def.id, selTeam);
    // Reject generic display text that does NOT name the selected team when no resolvedMarketLabel exists
    if (!leg.resolvedMarketLabel && displayMkt && detectTeamSideInText(displayMkt, { home: leg.home, away: leg.away }) !== expectedSide) {
      // Allow only if resolvedLabel will be used; if caller explicitly passed a generic market without selectedTeam, already rejected above.
    }
    return {
      valid: true,
      approvedMarketId: def.id,
      resolvedMarketLabel: resolvedLabel,
      selectedTeam: selTeam,
      teamSide: expectedSide,
    };
  }
  return {
    valid: true,
    approvedMarketId: def.id,
    resolvedMarketLabel: leg.resolvedMarketLabel || def.name,
    selectedTeam: '',
    teamSide: '',
  };
}

module.exports = {
  APPROVED_MARKET_IDS,
  APPROVED_MARKETS,
  isApprovedMarketId,
  getApprovedMarket,
  listApprovedMarkets,
  matchApprovedMarket,
  normalizeLegMarketIdentity,
  findMatchingLiveMarket,
  validateSelectionAgainstLiveMarkets,
  validateFootballLegStrict,
  slipOutcomeSynonymsForLeg,
  matchesApprovedFilter,
  detectTeamSideInText,
  resolveStrictTeamIdentity,
  parseDoubleChanceSide,
  parseOverUnderParams,
  parseYesNoOutcome,
  isProhibitedHandicapText,
  settle1x2,
  settleDoubleChance,
  settleDrawNoBet,
  settle1x2EarlyPayout,
  settleTotal,
  settleTeamTotal,
  settleBtts,
  settleCleanSheet,
  settleScoreInBothHalves,
  settleWinToNil,
  settleCorner1x2,
};
