'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const aiAnalyst = require('../lib/ai_analyst');
const analyze = require('../lib/analyze');
const book = require('../lib/book');
const sportMarkets = require('../lib/sport_markets');
const approvedMarkets = require('../lib/approved_markets');
const runMod = require('../run');

test('1. Football-only market isolation: non-football sports never receive football approved_markets contamination', () => {
  const bballEv = {
    key: 'bb_1',
    sport: 'basketball',
    home: 'Lakers',
    away: 'Celtics',
    league: 'NBA',
    opened: true,
    statsStatus: 'complete',
    stats: {
      available: true,
      status: 'complete',
      homeAvgFor: 115,
      awayAvgFor: 112,
      categories: { teamIdentity: true, recentMatches: true },
    },
    markets: [
      { title: '1st Half Total', label: 'Over 112.5', odds: 1.85, i: 0 },
    ],
  };

  // tallyRejections on non-football run must NOT populate football's 21 approved market IDs
  const state = {
    request: { sports: ['basketball'] },
    counts: {},
  };
  runMod.tallyRejections([bballEv], [], state);
  assert.deepEqual(state.counts.approvedMarketsUnavailable, []);
  assert.deepEqual(state.counts.approvedMarketsNotOffered, []);
  assert.deepEqual(state.counts.approvedMarketsStatus, {});

  // AI analyst validation MUST reject football-only market IDs on basketball fixtures
  const avail = aiAnalyst.summarizeAvailableMarkets(bballEv);
  const badAiResp = {
    statisticalEvidenceSummary: 'Lakers strong offense.',
    dataCompletenessAssessment: 'complete',
    noSelection: false,
    recommendations: [
      {
        rank: 1,
        approvedMarketId: 'match_result_1x2',
        marketName: '1x2',
        outcome: '1',
        canonicalOutcome: 'H',
        odds: 1.85,
        evidenceStrength: 0.72,
      },
    ],
  };
  const val = aiAnalyst.validateAiAnalysisResponse(badAiResp, bballEv, avail);
  assert.equal(val.valid, true);
  assert.equal(val.cleaned.recommendations.length, 0);
  assert.ok(val.rejectedFabricated.some((r) => /football_market_id_rejected_for_basketball/.test(r.reason)));
});

test('2. Non-football AI market discovery: AI sees ALL live bookmaker markets beyond hard-coded sport lists and rejects fabricated/suspended ones', () => {
  const bballEv = {
    sport: 'basketball',
    home: 'Texas Longhorns',
    away: 'Duke Blue Devils',
    league: 'NCAA',
    matchId: 991001,
    markets: [
      // Market NOT in SPORT_APPROVED_MARKETS:
      { title: '1st Half Total', label: 'Over 72.5', odds: 1.88, i: 0, marketId: 'm_1h', outcomeId: 'o_1' },
      { title: '1st Quarter Winner', label: 'Texas Longhorns', odds: 1.95, i: 1, marketId: 'm_q1', outcomeId: 'o_2' },
      // Suspended market must be excluded:
      { title: '2nd Half Total', label: 'Under 74.5', odds: 1.90, suspended: true, i: 2 },
      // Known sport market:
      { title: 'Winner (incl. overtime)', label: 'Texas Longhorns', odds: 1.72, i: 3 },
    ],
  };

  const avail = aiAnalyst.summarizeAvailableMarkets(bballEv);
  assert.equal(avail.length, 3, 'Should expose all 3 live non-suspended markets including non-allowlisted ones');
  const firstHalf = avail.find((m) => m.title === '1st Half Total');
  assert.ok(firstHalf, 'AI must see 1st Half Total even though it is not in SPORT_APPROVED_MARKETS');
  assert.equal(firstHalf.aiDiscovered, true);
  assert.equal(firstHalf.marketId, 'm_1h');
  assert.equal(firstHalf.outcomeId, 'o_1');
  assert.equal(avail.some((m) => m.title === '2nd Half Total'), false, 'Suspended market must be excluded');

  // Prompt must explicitly state NO fixed market allowlist for basketball
  const prompt = aiAnalyst.buildAnalystPrompt(bballEv, {
    matchIdentity: { matchId: 991001, sport: 'basketball', competition: 'NCAA', kickoffIso: null, homeTeam: 'Texas Longhorns', awayTeam: 'Duke Blue Devils' },
    completeness: { usable: true, complete: true, retrievedCount: 10, totalChecked: 15, missingFields: [] },
  }, avail);
  assert.match(prompt.system, /NO fixed predefined market list for basketball/i);

  // AI recommends the AI-discovered market + a fabricated market
  const aiResp = {
    statisticalEvidenceSummary: 'Fast-paced first half tempo.',
    dataCompletenessAssessment: 'complete',
    noSelection: false,
    recommendations: [
      {
        rank: 1,
        approvedMarketId: firstHalf.approvedMarketId,
        marketName: '1st Half Total',
        outcome: 'Over 72.5',
        canonicalOutcome: 'Over 72.5',
        line: 72.5,
        odds: 1.88,
        explanation: 'Both teams average high 1H scoring.',
        confidenceAssessment: 'high',
        evidenceStrength: 0.74,
      },
      {
        rank: 2,
        approvedMarketId: 'ai_basketball_invented',
        marketName: 'Invented Market',
        outcome: 'Yes',
        odds: 2.50,
        evidenceStrength: 0.80,
      },
    ],
  };
  const val = aiAnalyst.validateAiAnalysisResponse(aiResp, bballEv, avail);
  assert.equal(val.valid, true);
  assert.equal(val.cleaned.recommendations.length, 1);
  assert.equal(val.cleaned.recommendations[0].market, '1st Half Total');
  assert.equal(val.cleaned.recommendations[0].odds, 1.88);
  assert.equal(val.rejectedFabricated.length, 1);

  // Fallback resolution confirms the AI-discovered market against live BangBet markets
  const resolved = aiAnalyst.resolveRankedSelectionWithFallback(val.cleaned, bballEv.markets, bballEv);
  assert.ok(resolved.selected);
  assert.equal(resolved.selected.market, '1st Half Total');
  assert.equal(resolved.selected.marketId, 'm_1h');
  assert.equal(resolved.trace.selectedRank, 1);
});

test('3. Football bookmaker verification: rejects suspended/unapproved football markets and preserves bookmaker IDs', () => {
  const fbEv = {
    key: 'fb_1',
    sport: 'football',
    home: 'Arsenal',
    away: 'Chelsea',
    league: 'Premier League',
    matchId: 551001,
    stats: {
      available: true,
      status: 'complete',
      probs: { H: 0.65, X: 0.20, A: 0.15 },
      goals: { hFor: 2.1, hAg: 0.8, aFor: 1.1, aAg: 1.6 },
      homeForm: 'WWWDW',
      awayForm: 'LDLWL',
      homeFormSampleSize: 5,
      awayFormSampleSize: 5,
    },
    markets: [
      { title: '1x2', label: '1', odds: 1.55, i: 0, marketId: 'fb_m1', outcomeId: 'fb_o1' },
      { title: '1x2', label: '2', odds: 4.90, suspended: true, i: 1, marketId: 'fb_m2', outcomeId: 'fb_o2' },
      { title: 'Double Chance', label: '1X', odds: 1.25, i: 2, marketId: 'fb_m3', outcomeId: 'fb_o3' },
      { title: 'Unapproved Exotic Market', label: 'Yes', odds: 2.10, i: 3 },
    ],
  };

  const cands = analyze.candidates(fbEv, { sports: ['football'] });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].approvedMarketId, 'match_result_1x2');
  assert.equal(cands[0].bookmakerVerified, true);
  assert.equal(cands[0].marketId, 'fb_m1');
  assert.equal(cands[0].outcomeId, 'fb_o1');
  assert.equal(cands.some((c) => c.approvedMarketId === 'double_chance'), false, 'Unapproved Double Chance must not be ranked');
});

test('4. book.js non-football expandAll matcher & AI-discovered non-football market matching', () => {
  const liveMarkets = [
    { title: 'Texas Longhorns total (incl. overtime)', label: 'under 96.5', odds: 1.55, i: 4, marketId: 'bb_tt', outcomeId: 'u_965' },
    { title: '1st Half Total', label: 'Over 72.5', odds: 1.88, i: 7, marketId: 'bb_1h', outcomeId: 'o_725' },
  ];

  // Known non-football market
  const teamTotalLeg = {
    sport: 'basketball',
    home: 'Texas Longhorns',
    away: 'Duke Blue Devils',
    market: 'Texas Longhorns total (incl. overtime)',
    outcome: 'under 96.5',
    approvedMarketId: 'bb_team_total_ot',
    canonicalOutcome: 'H_U_96.5',
    line: 96.5,
    dir: 'U',
    teamSide: 'H',
    odds: 1.55,
  };
  const m1 = sportMarkets.findMatchingLiveSportMarket(liveMarkets, teamTotalLeg);
  assert.ok(m1, 'Basketball Team Total must match live market');
  assert.equal(m1.i, 4);

  // Football matcher must NOT match basketball team total
  const fbWrong = approvedMarkets.findMatchingLiveMarket(liveMarkets, teamTotalLeg);
  assert.equal(fbWrong, null);

  // AI-discovered non-football market (outside SPORT_APPROVED_MARKETS)
  const aiDiscoveredLeg = {
    sport: 'basketball',
    home: 'Texas Longhorns',
    away: 'Duke Blue Devils',
    market: '1st Half Total',
    outcome: 'Over 72.5',
    approvedMarketId: 'ai_basketball_1st_half_total',
    line: 72.5,
    marketId: 'bb_1h',
    outcomeId: 'o_725',
    odds: 1.88,
  };
  const m2 = sportMarkets.findMatchingLiveSportMarket(liveMarkets, aiDiscoveredLeg);
  assert.ok(m2, 'AI-discovered non-football market must match live BangBet market');
  assert.equal(m2.i, 7);
});
