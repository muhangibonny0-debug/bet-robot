'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const approvedMarkets = require('../lib/approved_markets');
const analyze = require('../lib/analyze');
const ticket = require('../lib/ticket');

test('Strict Market Reduction: ONLY the 4 approved football categories (6 IDs) are allowed', () => {
  assert.deepEqual(
    [...approvedMarkets.APPROVED_MARKET_IDS].sort(),
    [
      'away_team_to_score_0_5',
      'away_win_either_half',
      'double_chance',
      'home_team_to_score_0_5',
      'home_win_either_half',
      'match_result_1x2',
    ]
  );

  const ev = { home: 'Malaga', away: 'Barcelona' };

  // A. Match Result: Home (1) & Away (2) approved; Draw (X) REJECTED
  assert.equal(approvedMarkets.matchApprovedMarket('1x2', '1', ev).approvedMarketId, 'match_result_1x2');
  assert.equal(approvedMarkets.matchApprovedMarket('1x2', '2', ev).approvedMarketId, 'match_result_1x2');
  assert.equal(approvedMarkets.matchApprovedMarket('Match Result', 'Barcelona', ev).approvedMarketId, 'match_result_1x2');
  assert.equal(approvedMarkets.matchApprovedMarket('1x2', 'X', ev).approved, false);
  assert.equal(approvedMarkets.matchApprovedMarket('1x2', 'Draw', ev).approved, false);

  // B. Double Chance: 1X, 12, X2 all approved
  assert.equal(approvedMarkets.matchApprovedMarket('Double chance', '1X', ev).approvedMarketId, 'double_chance');
  assert.equal(approvedMarkets.matchApprovedMarket('Double chance', '12', ev).approvedMarketId, 'double_chance');
  assert.equal(approvedMarkets.matchApprovedMarket('Double chance', 'X2', ev).approvedMarketId, 'double_chance');

  // C. Team to Win Either Half: Home Yes / Away Yes approved; No REJECTED
  assert.equal(approvedMarkets.matchApprovedMarket('Barcelona to win either half', 'Yes', ev).approvedMarketId, 'away_win_either_half');
  assert.equal(approvedMarkets.matchApprovedMarket('Malaga to win either half', 'Yes', ev).approvedMarketId, 'home_win_either_half');
  assert.equal(approvedMarkets.matchApprovedMarket('Barcelona to win either half', 'No', ev).approved, false);

  // D. Team to Score 0.5+: Over 0.5 and To Score Yes approved; Under 0.5 / Over 1.5 / Match Total REJECTED
  const awayScoreOU = approvedMarkets.matchApprovedMarket('Barcelona total', 'Over 0.5', ev);
  assert.equal(awayScoreOU.approved, true);
  assert.equal(awayScoreOU.approvedMarketId, 'away_team_to_score_0_5');
  assert.equal(awayScoreOU.line, 0.5);
  assert.equal(approvedMarkets.matchApprovedMarket('Malaga total', 'Over 0.5', ev).approvedMarketId, 'home_team_to_score_0_5');
  assert.equal(approvedMarkets.matchApprovedMarket('Barcelona to score', 'Yes', ev).approvedMarketId, 'away_team_to_score_0_5');
  assert.equal(approvedMarkets.matchApprovedMarket('Barcelona total', 'Under 0.5', ev).approved, false);
  assert.equal(approvedMarkets.matchApprovedMarket('Barcelona total', 'Over 1.5', ev).approved, false);
  assert.equal(approvedMarkets.matchApprovedMarket('Total', 'Over 0.5', ev).approved, false);
  assert.equal(approvedMarkets.matchApprovedMarket('Total', 'Over 2.5', ev).approved, false);
  assert.equal(approvedMarkets.matchApprovedMarket('1st half - total', 'Over 0.5', ev).approved, false);
  assert.equal(approvedMarkets.matchApprovedMarket('2nd half - total', 'Under 1.5', ev).approved, false);

  // ALL prohibited markets deterministically REJECTED
  const prohibited = [
    ['Both teams to score(GG/NG)', 'Yes'],
    ['BTTS', 'No'],
    ['Draw no bet', 'Barcelona'],
    ['1x2 (1up)', '2'],
    ['Barcelona win to nil', 'Yes'],
    ['Barcelona to score in both halves', 'Yes'],
    ['Corner 1x2', 'Barcelona'],
    ['Total Corners', 'Over 8.5'],
    ['Total Cards', 'Over 3.5'],
    ['Asian Handicap', 'Barcelona -1.5'],
    ['Handicap (0:1)', '2'],
    ['HT/FT', '2/2'],
  ];
  for (const [title, label] of prohibited) {
    const res = approvedMarkets.matchApprovedMarket(title, label, ev);
    assert.equal(res.approved, false, `Expected "${title}: ${label}" to be REJECTED`);
  }
});

test('Form-Based Fixture Selection: Malaga vs Barcelona qualifies; Kortrijk vs Lommel SK and Melbourne Victory vs Newcastle Jets are REJECTED', () => {
  // Example 1: Malaga (WLLLL, #17) vs Barcelona (WWWWW, #1) — clear away advantage
  const malagaBarca = {
    key: 'ev_malaga_barca',
    matchId: 9001,
    sport: 'football',
    league: 'Spain LaLiga',
    country: 'Spain',
    home: 'Malaga',
    away: 'Barcelona',
    ts: Date.now() + 7200000,
    stats: {
      available: true,
      homeForm: 'WLLLL',
      awayForm: 'WWWWW',
      standings: {
        totalTeams: 20,
        home: { pos: 17, pts: 15, played: 18 },
        away: { pos: 1, pts: 48, played: 18 },
      },
      goals: {
        hFor: 0.8, hAg: 1.9, aFor: 2.6, aAg: 0.7,
        p1HFor: 0.3, p1HAg: 0.9, p1AFor: 1.2, p1AAg: 0.3,
        p2HFor: 0.5, p2HAg: 1.0, p2AFor: 1.4, p2AAg: 0.4,
      },
      probs: { H: 0.10, X: 0.15, A: 0.75 },
      h2h: { n: 50, H: 10, X: 5, A: 35 },
    },
    markets: [
      { title: '1x2', label: '2', odds: 1.38, i: 0 },
      { title: '1x2', label: 'X', odds: 4.50, i: 1 },
      { title: 'Double chance', label: 'X2', odds: 1.26, i: 2 },
      { title: 'Barcelona to win either half', label: 'Yes', odds: 1.30, i: 3 },
      { title: 'Barcelona total', label: 'Over 0.5', odds: 1.28, i: 4 },
      { title: 'Both teams to score(GG/NG)', label: 'Yes', odds: 1.85, i: 5 },
    ],
  };
  const barcaCands = analyze.candidates(malagaBarca, {});
  assert.ok(barcaCands.length >= 3, 'Malaga vs Barcelona should produce qualified Barcelona-side approved markets');
  assert.equal(malagaBarca.formEvaluation.qualified, true);
  assert.equal(malagaBarca.formEvaluation.favoredSide, 'A');
  assert.ok(barcaCands.every((c) => approvedMarkets.APPROVED_MARKET_IDS.includes(c.approvedMarketId)));
  assert.ok(!barcaCands.some((c) => c.approvedMarketId === 'btts'), 'BTTS must NEVER appear');
  // Verify MSport H2H overall aggregate flows into every candidate
  assert.deepEqual(barcaCands[0].msportStats.h2h, {
    status: 'verified',
    homeWins: 10,
    draws: 5,
    awayWins: 35,
    totalMeetings: 50,
  });

  // Example 2: Kortrijk vs Lommel SK — both teams in poor recent form -> REJECTED
  const kortrijkLommel = {
    key: 'ev_kortrijk_lommel',
    matchId: 9002,
    sport: 'football',
    league: 'Belgium Pro League',
    country: 'Belgium',
    home: 'Kortrijk',
    away: 'Lommel SK',
    ts: Date.now() + 7200000,
    stats: {
      available: true,
      homeForm: 'LLLLD',
      awayForm: 'LDLLL',
      standings: {
        totalTeams: 16,
        home: { pos: 15, pts: 12, played: 18 },
        away: { pos: 16, pts: 11, played: 18 },
      },
      goals: { hFor: 0.9, hAg: 1.7, aFor: 0.8, aAg: 1.8 },
    },
    markets: [
      { title: '1x2', label: '1', odds: 2.15, i: 0 },
      { title: 'Double chance', label: '1X', odds: 1.35, i: 1 },
    ],
  };
  const klCands = analyze.candidates(kortrijkLommel, {});
  assert.equal(klCands.length, 0);
  assert.equal(kortrijkLommel.formEvaluation.qualified, false);
  assert.match(kortrijkLommel.rejected, /form_selection_rejected/);

  // Example 3: Melbourne Victory (DDDDD) vs Newcastle Jets (LLLLL) — neither winning -> REJECTED
  const melbourneNewcastle = {
    key: 'ev_melbourne_newcastle',
    matchId: 9003,
    sport: 'football',
    league: 'Australia A-League',
    country: 'Australia',
    home: 'Melbourne Victory',
    away: 'Newcastle Jets',
    ts: Date.now() + 7200000,
    stats: {
      available: true,
      homeForm: 'DDDDD',
      awayForm: 'LLLLL',
      standings: {
        totalTeams: 12,
        home: { pos: 7, pts: 18, played: 15 },
        away: { pos: 12, pts: 8, played: 15 },
      },
      goals: { hFor: 1.1, hAg: 1.1, aFor: 0.7, aAg: 1.8 },
    },
    markets: [
      { title: '1x2', label: '1', odds: 1.75, i: 0 },
      { title: 'Double chance', label: '1X', odds: 1.28, i: 1 },
    ],
  };
  const mnCands = analyze.candidates(melbourneNewcastle, {});
  assert.equal(mnCands.length, 0);
  assert.equal(melbourneNewcastle.formEvaluation.qualified, false);
  assert.match(melbourneNewcastle.rejected, /neither team has a recent win/);
});

test('Odds-Based Hard Selection Limits (10 / 17 / 25) and MSport H2H Unavailable Handling', () => {
  assert.equal(ticket.maxSelectionsForTarget(20), 10);
  assert.equal(ticket.maxSelectionsForTarget(49.9), 10);
  assert.equal(ticket.maxSelectionsForTarget(50), 10);
  assert.equal(ticket.maxSelectionsForTarget(50.1), 17);
  assert.equal(ticket.maxSelectionsForTarget(100), 17);
  assert.equal(ticket.maxSelectionsForTarget(100.1), 25);
  assert.equal(ticket.maxSelectionsForTarget(200), 25);

  const snapNoH2h = analyze.buildLegMsportStatsSnapshot({
    home: 'Team A',
    away: 'Team B',
    league: 'Test League',
    stats: { available: true, homeForm: 'WWWWW', awayForm: 'LLLLL', h2hStatus: 'no_prior_meetings' },
  });
  assert.equal(snapNoH2h.h2h.status, 'no_prior_meetings');
  assert.equal(snapNoH2h.h2h.totalMeetings, 0);
  assert.equal(snapNoH2h.h2h.homeWins, null);
});

test('Regression: Target 50 succeeds within 10 legs by deferring @1.26 picks when verified @1.55+ 1x2/WEH picks exist in pool', async () => {
  const poolLedger = require('../lib/pool_ledger');
  const dates = require('../lib/dates');
  const nowMs = Date.UTC(2026, 11, 12, 9, 0, 0);
  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, ds, 1);

  const cands = [];
  // First 15 fixtures only have @1.27 Double Chance (1.27^10 = 10.9 < 50!)
  for (let i = 0; i < 15; i++) {
    const comp = Math.floor(i / 4) + 1;
    cands.push({
      evKey: `football:${70000 + i}`,
      fixtureId: 70000 + i,
      sport: 'football',
      country: `CountryL${comp}`,
      league: `LeagueL${comp}`,
      home: `LowH${i}`,
      away: `LowA${i}`,
      ts: nowMs + (i + 3) * 3600000,
      market: 'Double chance',
      outcome: '1X',
      approvedMarketId: 'double_chance',
      canonicalOutcome: '1X',
      period: 'ft',
      odds: 1.27,
      p: 0.84,
      score: 0.90 - i * 0.001,
    });
  }
  // Next 15 fixtures have verified @1.60 1x2 Home Win (1.60^9 = 68.7 >= 50!)
  for (let i = 0; i < 15; i++) {
    const comp = Math.floor(i / 4) + 10;
    cands.push({
      evKey: `football:${71000 + i}`,
      fixtureId: 71000 + i,
      sport: 'football',
      country: `CountryS${comp}`,
      league: `LeagueS${comp}`,
      home: `StrongH${i}`,
      away: `StrongA${i}`,
      ts: nowMs + (i + 3) * 3600000,
      market: '1x2',
      outcome: '1',
      approvedMarketId: 'match_result_1x2',
      canonicalOutcome: 'H',
      period: 'ft',
      odds: 1.60,
      p: 0.72,
      score: 0.82 - i * 0.001,
    });
  }

  const pool = poolLedger.buildMasterResearchPool({
    poolIdentity: idInfo,
    qualifyingCandidates: cands,
    nowMs,
  });

  const sel = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'target_50_pace_fix',
    targetOdds: 50,
    nowMs,
  });
  assert.equal(sel.ok, true, `Target 50 should succeed using verified @1.60 picks instead of failing at 12.64 (got status=${sel.status}, odds=${sel.totalOdds})`);
  assert.ok(sel.legs.length <= 10, `Must obey 10-leg cap (got ${sel.legs.length})`);
  assert.ok(sel.totalOdds >= 50, `Combined odds ${sel.totalOdds} must reach target 50`);
});
