'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvedMarkets = require('../lib/approved_markets');
const sportMarkets = require('../lib/sport_markets');
const analyze = require('../lib/analyze');
const aiAnalyst = require('../lib/ai_analyst');
const leaguePriority = require('../lib/league_priority');
const poolLedger = require('../lib/pool_ledger');
const dates = require('../lib/dates');
const book = require('../lib/book');

const EV_ARS_CHE = {
  key: 'football:1001',
  matchId: 1001,
  sport: 'football',
  home: 'Arsenal',
  away: 'Chelsea',
  league: 'Premier League',
  country: 'England',
  ts: Date.UTC(2026, 11, 2, 18, 0, 0),
  stats: {
    available: true,
    status: 'complete',
    source: 'msport-ordinary-h2h',
    homeForm: 'WWWDW',
    awayForm: 'WDLWL',
    probs: { H: 0.56, X: 0.24, A: 0.20 },
    h2h: { n: 5, H: 3, X: 1, A: 1 },
    goals: {
      hFor: 2.2, hAg: 0.8, aFor: 1.3, aAg: 1.5,
      p1HFor: 1.0, p1HAg: 0.35, p1AFor: 0.55, p1AAg: 0.70,
      p2HFor: 1.2, p2HAg: 0.45, p2AFor: 0.75, p2AAg: 0.80,
    },
    advancedStats: {
      home: { matches: 12, cornersAvg: 6.4 },
      away: { matches: 12, cornersAvg: 4.2 },
    },
    formMetrics: {
      home: { csPct: 48, ftsPct: 12, htWinPct: 45 },
      away: { csPct: 24, ftsPct: 32, htWinPct: 28 },
    },
  },
};

// =============================================================================
// 16.1 UNIT TESTS — ALL 30 APPROVED FOOTBALL MARKETS
// =============================================================================
test('16.1 Exact 30 approved football markets are defined with zero handicaps and match cleanly', () => {
  assert.equal(approvedMarkets.APPROVED_MARKET_IDS.length, 30);
  assert.equal(approvedMarkets.listApprovedMarkets().length, 30);
  for (const id of approvedMarkets.APPROVED_MARKET_IDS) {
    assert.ok(!/handicap|spread|2up|first_goal|last_goal|ht_ft/i.test(id), `Prohibited market in whitelist: ${id}`);
  }

  const samples = [
    ['1X2', 'Home', 'match_result_1x2', 'ft', null, ''],
    ['Double chance', '1X', 'double_chance', 'ft', null, ''],
    ['Draw no bet', 'Arsenal', 'draw_no_bet', 'ft', null, ''],
    ['1X2 (1UP)', '1', 'match_result_1x2_1up', 'ft', null, ''],
    ['Total', 'Over 2.5', 'total_goals', 'ft', 2.5, ''],
    ['Both teams to score (GG/NG)', 'Yes', 'btts', 'ft', null, ''],
    ['Arsenal total', 'Over 1.5', 'home_team_total', 'ft', 1.5, 'Arsenal'],
    ['Chelsea total', 'Under 1.5', 'away_team_total', 'ft', 1.5, 'Chelsea'],
    ['Arsenal clean sheet', 'Yes', 'home_clean_sheet', 'ft', null, 'Arsenal'],
    ['Chelsea clean sheet', 'No', 'away_clean_sheet', 'ft', null, 'Chelsea'],
    ['Arsenal to score in both halves', 'Yes', 'home_score_both_halves', 'ft', null, 'Arsenal'],
    ['Chelsea to score in both halves', 'No', 'away_score_both_halves', 'ft', null, 'Chelsea'],
    ['Arsenal win to nil', 'Yes', 'home_win_to_nil', 'ft', null, 'Arsenal'],
    ['Chelsea win to nil', 'No', 'away_win_to_nil', 'ft', null, 'Chelsea'],
    ['1st half - 1X2', 'Home', 'first_half_1x2', '1h', null, ''],
    ['1st half - double chance', '1X', 'first_half_double_chance', '1h', null, ''],
    ['1st half - total', 'Over 0.5', 'first_half_total', '1h', 0.5, ''],
    ['1st half - both teams to score', 'No', 'first_half_btts', '1h', null, ''],
    ['1st half - Arsenal total', 'Over 0.5', 'first_half_home_team_total', '1h', 0.5, 'Arsenal'],
    ['1st half - Chelsea total', 'Under 0.5', 'first_half_away_team_total', '1h', 0.5, 'Chelsea'],
    ['2nd half - 1X2', 'Home', 'second_half_1x2', '2h', null, ''],
    ['2nd half - double chance', '1X', 'second_half_double_chance', '2h', null, ''],
    ['2nd half - total', 'Over 1.5', 'second_half_total', '2h', 1.5, ''],
    ['2nd half - both teams to score', 'No', 'second_half_btts', '2h', null, ''],
    ['2nd half - Arsenal total', 'Over 0.5', 'second_half_home_team_total', '2h', 0.5, 'Arsenal'],
    ['2nd half - Chelsea total', 'Under 1.5', 'second_half_away_team_total', '2h', 1.5, 'Chelsea'],
    ['Total corners', 'Over 9.5', 'total_corners', 'ft', 9.5, ''],
    ['Corner 1X2', 'Arsenal', 'corner_1x2', 'ft', null, ''],
    ['Arsenal total corners', 'Over 5.5', 'home_team_total_corners', 'ft', 5.5, 'Arsenal'],
    ['Chelsea total corners', 'Under 4.5', 'away_team_total_corners', 'ft', 4.5, 'Chelsea'],
  ];

  const matchedIds = new Set();
  for (const [title, label, expectedId, expectedPeriod, expectedLine, expectedTeam] of samples) {
    const res = approvedMarkets.matchApprovedMarket(title, label, EV_ARS_CHE);
    assert.equal(res.approved, true, `Expected approved for "${title}" / "${label}", got ${JSON.stringify(res)}`);
    assert.equal(res.approvedMarketId, expectedId);
    assert.equal(res.period, expectedPeriod);
    if (expectedLine != null) assert.equal(res.line, expectedLine);
    if (expectedTeam) assert.equal(res.selectedTeam, expectedTeam);
    assert.equal(res.hcp, undefined, 'Football market must never carry hcp');
    matchedIds.add(res.approvedMarketId);
  }
  assert.equal(matchedIds.size, 30, 'All 30 approved football markets must be verified');

  // Evaluate all 30 through analyze.candidates with complete stats
  const evAll30 = {
    ...EV_ARS_CHE,
    markets: samples.map(([title, label], idx) => ({
      i: idx, title, label, odds: 1.55, marketId: `m_${idx}`, outcomeId: `o_${idx}`,
    })),
  };
  const cands = analyze.candidates(evAll30, { sports: ['football'] });
  const evalIds = new Set(cands.map((c) => c.approvedMarketId));
  assert.equal(evalIds.size, 30, 'All 30 approved football markets must evaluate when stats are complete');
  for (const c of cands) {
    assert.equal(c.hcp, undefined);
    assert.equal(c.handicap, undefined);
  }
});

// =============================================================================
// 16.2 FOOTBALL MARKET NEGATIVE TESTS
// =============================================================================
test('16.2 Football negative tests reject generic team, wrong team, handicap, 1st/last goal, HT/FT, wrong period/line/outcome, missing/ambiguous', () => {
  const negatives = [
    ['Team to score in both halves', 'Yes', 'generic team without identity'],
    ['Liverpool to score in both halves', 'Yes', 'wrong team not in fixture'],
    ['Home (Liverpool) total', 'Over 1.5', 'wrong team inside home label'],
    ['Asian Handicap', 'Home (+0.5)', 'positive asian handicap'],
    ['Asian Handicap', 'Away (-1.5)', 'negative asian handicap'],
    ['Asian Handicap', 'Home (+1)', 'integer asian handicap'],
    ['Handicap 0:1', 'Home', 'european 3-way handicap'],
    ['Home handicap -1.5', 'Arsenal -1.5', 'free-text handicap'],
    ['First goal', 'Arsenal', 'first goal'],
    ['Last goal', 'Chelsea', 'last goal'],
    ['Half Time / Full Time', '1/1', 'HT/FT'],
    ['1X2 (2UP)', 'Home', '2UP not in 30 markets'],
    ['To win either half', 'Arsenal', 'win either half not in 30'],
    ['Highest scoring half', '2nd half', 'highest scoring half not in 30'],
    ['Total', '1st half Over 1.5', 'period mismatch between title and label'],
    ['1st half - Total corners', 'Over 4.5', 'half corners not approved'],
    ['1st half - Draw no bet', 'Arsenal', '1H DNB not approved'],
    ['Total 2.5', 'Over 3.5', 'line conflict'],
    ['1X2', 'Liverpool', 'wrong outcome team'],
    ['Odd/Even', 'Odd', 'unsupported odd/even'],
  ];

  for (const [title, label, desc] of negatives) {
    const res = approvedMarkets.matchApprovedMarket(title, label, EV_ARS_CHE);
    assert.equal(res.approved, false, `Should reject ${desc}: "${title}" / "${label}"`);
  }

  // Wrong line / wrong period / missing on BangBet in live validator
  const liveMarkets = [
    { i: 0, title: 'Total', label: 'Over 2.5', odds: 1.75, marketId: 'm5', outcomeId: 'o5' },
    { i: 1, title: '1st half - total', label: 'Over 0.5', odds: 1.38, marketId: 'm17', outcomeId: 'o17' },
    { i: 2, title: 'Arsenal to score in both halves', label: 'Yes', odds: 2.20, marketId: 'm11', outcomeId: 'o11' },
  ];
  assert.equal(
    approvedMarkets.validateSelectionAgainstLiveMarkets(
      { market: 'Total', outcome: 'Over 3.5', approvedMarketId: 'total_goals', period: 'ft', line: 3.5 },
      liveMarkets,
      EV_ARS_CHE
    ).valid,
    false
  );
  assert.equal(
    approvedMarkets.validateSelectionAgainstLiveMarkets(
      { market: 'Total', outcome: 'Over 2.5', approvedMarketId: 'total_goals', period: '1h', line: 2.5 },
      liveMarkets,
      EV_ARS_CHE
    ).valid,
    false
  );
  assert.equal(
    approvedMarkets.validateSelectionAgainstLiveMarkets(
      { market: 'Chelsea to score in both halves', outcome: 'Yes', approvedMarketId: 'away_score_both_halves', period: 'ft' },
      liveMarkets,
      EV_ARS_CHE
    ).valid,
    false
  );
  // Ambiguous live mapping (two different live market titles mapping ambiguously)
  const ambiguousLive = [
    { i: 0, title: 'Total', label: 'Over 2.5', odds: 1.75 },
    { i: 1, title: 'Total Goals', label: 'Over 2.5', odds: 1.95 },
  ];
  assert.equal(
    approvedMarkets.findMatchingLiveMarket(ambiguousLive, {
      home: 'Arsenal', away: 'Chelsea', market: 'Over/Under', outcome: 'Over 2.5', approvedMarketId: 'total_goals', period: 'ft', line: 2.5,
    }),
    null
  );

  // AI deterministic validation rejects malformed AI outputs even with confident explanation
  const avail = aiAnalyst.summarizeAvailableMarkets({ ...EV_ARS_CHE, markets: liveMarkets });
  const badAi = aiAnalyst.validateAiAnalysisResponse({
    statisticalEvidenceSummary: 'Arsenal has strong scoring metrics.',
    dataCompletenessAssessment: 'complete',
    noSelection: false,
    recommendations: [
      { rank: 1, approvedMarketId: 'home_score_both_halves', marketName: 'Team to score in both halves', outcome: 'Yes', odds: 2.20, explanation: 'Confident pick' },
      { rank: 2, approvedMarketId: 'asian_handicap', marketName: 'Home handicap -1.5', outcome: 'Arsenal -1.5', odds: 2.10, explanation: 'Confident pick' },
      { rank: 3, approvedMarketId: 'total_goals', marketName: 'Total', outcome: 'Over 3.5', line: 3.5, odds: 2.40, explanation: 'Unoffered line' },
    ],
  }, EV_ARS_CHE, avail);
  assert.equal(badAi.valid, true);
  assert.equal(badAi.cleaned.noSelection, true);
  assert.equal(badAi.cleaned.recommendations.length, 0);
  assert.equal(badAi.rejectedFabricated.length, 3);
});

// =============================================================================
// 16.3 NON-FOOTBALL INDEPENDENT MARKET DISCOVERY TESTS
// =============================================================================
test('16.3 Non-football sports (basketball, tennis, baseball, hockey) use independent discovery and never apply football markets', () => {
  const sportsCases = [
    {
      sport: 'basketball',
      home: 'Los Angeles Lakers', away: 'Boston Celtics',
      stats: { available: true, homeForm: 'WWWLW', awayForm: 'WWLWW', probs: { H: 0.58, X: 0, A: 0.42 }, goals: { hFor: 114, hAg: 106, aFor: 110, aAg: 109 } },
      live: [
        { i: 0, title: 'Winner (incl. overtime)', label: 'Los Angeles Lakers', odds: 1.62, marketId: 'bb1', outcomeId: 'bo1' },
        { i: 1, title: 'Total (incl. overtime)', label: 'Over 216.5', odds: 1.85, marketId: 'bb2', outcomeId: 'bo2' },
        { i: 2, title: 'Both teams to score', label: 'Yes', odds: 1.50, marketId: 'fb_bad', outcomeId: 'fo_bad' },
      ],
      expectedId: 'bb_winner_ot',
    },
    {
      sport: 'tennis',
      home: 'Novak Djokovic', away: 'Carlos Alcaraz',
      stats: { available: true, homeForm: 'WWWWW', awayForm: 'WWLWL', probs: { H: 0.64, X: 0, A: 0.36 } },
      live: [
        { i: 0, title: 'Match Winner', label: 'Novak Djokovic', odds: 1.58, marketId: 'tn1', outcomeId: 'to1' },
        { i: 1, title: '1st Set Winner', label: 'Novak Djokovic', odds: 1.65, marketId: 'tn_bad', outcomeId: 'to_bad' },
        { i: 2, title: 'Total Corners', label: 'Over 9.5', odds: 1.80, marketId: 'fb_bad2', outcomeId: 'fo_bad2' },
      ],
      expectedId: 'tn_match_winner',
    },
    {
      sport: 'baseball',
      home: 'New York Yankees', away: 'Boston Red Sox',
      stats: { available: true, homeForm: 'WWWLW', awayForm: 'LLWWL', probs: { H: 0.62, X: 0, A: 0.38 }, goals: { hFor: 5.4, hAg: 3.6, aFor: 4.1, aAg: 4.9 } },
      live: [
        { i: 0, title: 'Winner (incl. extra innings)', label: 'New York Yankees', odds: 1.60, marketId: 'bs1', outcomeId: 'bso1' },
        { i: 1, title: 'Total (incl. extra innings)', label: 'Over 8.5', odds: 1.88, marketId: 'bs2', outcomeId: 'bso2' },
        { i: 2, title: '1X2 (1UP)', label: 'Home', odds: 1.45, marketId: 'fb_bad3', outcomeId: 'fo_bad3' },
      ],
      expectedId: 'bs_winner_ei',
    },
    {
      sport: 'hockey',
      home: 'Toronto Maple Leafs', away: 'Montreal Canadiens',
      stats: { available: true, homeForm: 'WWWWW', awayForm: 'LLLWL', probs: { H: 0.58, X: 0.22, A: 0.20 }, goals: { hFor: 3.6, hAg: 2.3, aFor: 2.4, aAg: 3.5 } },
      live: [
        { i: 0, title: 'Winner (incl. overtime and penalties)', label: 'Toronto Maple Leafs', odds: 1.48, marketId: 'hk1', outcomeId: 'hko1' },
        { i: 1, title: 'Total', label: 'Over 5.5', odds: 1.82, marketId: 'hk2', outcomeId: 'hko2' },
        { i: 2, title: 'Home clean sheet', label: 'Yes', odds: 3.50, marketId: 'fb_bad4', outcomeId: 'fo_bad4' },
      ],
      expectedId: 'hk_winner_ot',
    },
  ];

  for (const sc of sportsCases) {
    const ev = {
      key: `${sc.sport}:500`, matchId: 500, sport: sc.sport,
      home: sc.home, away: sc.away, league: `${sc.sport} Pro League`,
      ts: Date.UTC(2026, 11, 2, 20, 0, 0), stats: sc.stats, markets: sc.live,
    };
    const cands = analyze.candidates(ev, { sports: [sc.sport] });
    assert.ok(cands.length >= 1, `${sc.sport} must produce valid sport-specific candidates`);
    assert.ok(cands.some((c) => c.approvedMarketId === sc.expectedId), `${sc.sport} must include ${sc.expectedId}`);
    for (const c of cands) {
      assert.equal(approvedMarkets.isApprovedMarketId(c.approvedMarketId), false, `${sc.sport} must NEVER use football market ID`);
      const v = sportMarkets.validateSportSelectionAgainstLiveMarkets(c, sc.live, ev);
      assert.equal(v.valid, true);
    }
    // Football fallback must be rejected on non-football sport
    const badFb = sportMarkets.validateSportSelectionAgainstLiveMarkets(
      { sport: sc.sport, approvedMarketId: 'match_result_1x2', market: '1X2', outcome: 'Home' },
      sc.live,
      ev
    );
    assert.equal(badFb.valid, false);
  }
});

// =============================================================================
// 16.4 MASTER-POOL TESTS (INCLUDING ODDS-INDEPENDENCE PROOF!)
// =============================================================================
test('16.4 Master pool enforces 100-fixture cap, 1..5 competition diversity, deduplication, and is completely independent of requested odds (20/50/100/200)', () => {
  // Generate 150 unique fixtures across 30 competitions (5+ per competition, plus one league with 25 matches)
  const rawEvents = [];
  const allQualifying = [];
  const baseTs = Date.UTC(2026, 11, 2, 16, 0, 0);

  // One dominant league with 25 matches (must be capped at <= 5!)
  for (let i = 0; i < 25; i++) {
    const fid = 10000 + i;
    const ev = {
      key: `football:${fid}`, matchId: fid, sport: 'football',
      country: 'England', league: 'Premier League', home: `EPL Home ${i}`, away: `EPL Away ${i}`,
      ts: baseTs + i * 60000, msportOrder: i,
    };
    rawEvents.push(ev);
    allQualifying.push({
      evKey: ev.key, fixtureId: fid, sport: 'football', country: ev.country, league: ev.league,
      home: ev.home, away: ev.away, ts: ev.ts, market: '1X2', outcome: 'Home',
      approvedMarketId: 'match_result_1x2', canonicalOutcome: 'H', period: 'ft',
      odds: 1.45, p: 0.72, score: 0.85 - i * 0.0001,
    });
  }
  // 29 more competitions with 5 matches each (145 more fixtures -> 170 total)
  for (let c = 1; c <= 29; c++) {
    for (let j = 0; j < 5; j++) {
      const fid = 20000 + c * 10 + j;
      const ev = {
        key: `football:${fid}`, matchId: fid, sport: 'football',
        country: `Country ${c}`, league: `Pro League ${c}`, home: `C${c} Home ${j}`, away: `C${c} Away ${j}`,
        ts: baseTs + (c * 10 + j) * 60000, msportOrder: 100 + c * 10 + j,
      };
      rawEvents.push(ev);
      allQualifying.push({
        evKey: ev.key, fixtureId: fid, sport: 'football', country: ev.country, league: ev.league,
        home: ev.home, away: ev.away, ts: ev.ts, market: 'Double Chance', outcome: '1X',
        approvedMarketId: 'double_chance', canonicalOutcome: '1X', period: 'ft',
        odds: 1.32, p: 0.78, score: 0.80 - (c * 5 + j) * 0.0005,
      });
    }
  }

  // Competition diversity queue check
  const div = leaguePriority.selectDiversifiedFixturesByCompetition(rawEvents, { maxPerCompetition: 5, targetPoolCapacity: 100 });
  const eplInQueue = div.selected.filter((e) => e.league === 'Premier League').length;
  assert.equal(eplInQueue, 5, 'Single competition must be capped at 5 fixtures');
  assert.ok(div.competitionsSelected >= 20, 'Must continue down ranked competitions');

  // CRITICAL: Requested odds 20, 50, 100, and 200 must produce the EXACT SAME pool identity and 100-fixture capacity!
  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, Date.UTC(2026, 11, 2, 9, 0, 0));
  const poolSizes = [];
  const baseKeys = new Set();
  for (const target of [20, 50, 100, 200]) {
    const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today', target }, ds, 1);
    baseKeys.add(idInfo.baseKey);
    const pool = poolLedger.buildMasterResearchPool({
      poolIdentity: idInfo,
      allEvents: rawEvents,
      qualifyingCandidates: allQualifying,
      nowMs: Date.UTC(2026, 11, 2, 9, 0, 0),
    });
    poolSizes.push(pool.fixtures.length);
    assert.equal(pool.fixtures.length, 100, `Target ${target} must still build 100-fixture master pool`);
    assert.equal(pool.capacity, 100);
    // Verify no competition exceeds 5 entries in master pool
    const compCounts = new Map();
    const seenIds = new Set();
    for (const f of pool.fixtures) {
      assert.equal(seenIds.has(f.fixtureKey), false, 'No duplicate fixtures in master pool');
      seenIds.add(f.fixtureKey);
      compCounts.set(f.competitionKey, (compCounts.get(f.competitionKey) || 0) + 1);
      assert.ok(compCounts.get(f.competitionKey) <= 5, `Competition ${f.competitionKey} exceeded cap of 5`);
    }
  }
  assert.equal(baseKeys.size, 1, 'Different odds targets must share the exact same master pool baseKey');
  assert.deepEqual(poolSizes, [100, 100, 100, 100]);

  // Fewer than 100 qualified fixtures -> pool contains only qualified fixtures (never padded with weak picks)
  const smallPool = poolLedger.buildMasterResearchPool({
    poolIdentity: poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today', target: 200 }, ds, 1),
    allEvents: rawEvents.slice(0, 12),
    qualifyingCandidates: allQualifying.slice(0, 12),
    nowMs: Date.UTC(2026, 11, 2, 9, 0, 0),
  });
  assert.equal(smallPool.fixtures.length, 5, '12 fixtures from 1 competition capped at 5 qualified unique entries');
});

// =============================================================================
// 16.5 SEQUENTIAL TICKET GENERATION TESTS
// =============================================================================
test('16.5 Sequential tickets consume from cursor, advance cursor, skip unavailable, refresh odds, rollback on transient failure, and block concurrent reuse', async () => {
  const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0);
  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, ds, 1);

  const cands = [];
  for (let i = 0; i < 30; i++) {
    const comp = `League ${Math.floor(i / 5) + 1}`;
    cands.push({
      evKey: `football:${3000 + i}`, fixtureId: 3000 + i, sport: 'football',
      country: 'Test', league: comp, home: `Home ${i}`, away: `Away ${i}`,
      ts: nowMs + (i + 2) * 3600000, market: '1X2', outcome: 'Home',
      approvedMarketId: 'match_result_1x2', canonicalOutcome: 'H', period: 'ft',
      odds: 2.0, p: 0.75, score: 0.90 - i * 0.005,
    });
  }
  const pool = poolLedger.buildMasterResearchPool({
    poolIdentity: idInfo,
    qualifyingCandidates: cands,
    nowMs,
  });
  assert.equal(pool.fixtures.length, 30);
  assert.equal(pool.cursor, 0);

  // Ticket 1: target 20 -> 2^5 = 32 (5 legs: indices 0..4), with index 2 unavailable and index 3 odds refreshed 2.0 -> 2.5
  const t1 = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'ticket_1',
    targetOdds: 20,
    nowMs,
    verifyCandidateLive: async (entry, idx) => {
      if (idx === 2) return { ok: false, available: false, reason: 'market_suspended' };
      if (idx === 3) return { ok: true, available: true, odds: 2.5 }; // odds refreshed, stays eligible!
      return { ok: true, available: true, odds: entry.odds };
    },
  });
  assert.equal(t1.ok, true);
  assert.equal(t1.startCursor, 0);
  assert.equal(t1.skipped.length, 1);
  assert.equal(pool.fixtures[2].status, poolLedger.CANDIDATE_STATUS.UNAVAILABLE);
  assert.equal(t1.oddsRefreshed.length, 1);
  assert.equal(t1.oddsRefreshed[0].refreshedOdds, 2.5);
  // Legs chosen: idx 0 (2.0), idx 1 (2.0), idx 3 (2.5 -> 10.0), idx 4 (2.0 -> 20.0) => 4 legs!
  assert.equal(t1.legs.length, 4);
  assert.equal(t1.totalOdds, 20);
  // Before finalization, candidates are RESERVED, NOT consumed, and cursor is still 0!
  assert.equal(pool.cursor, 0);
  assert.equal(pool.fixtures[0].status, poolLedger.CANDIDATE_STATUS.RESERVED);

  // Concurrent request while ticket_1 is reserved CANNOT touch ticket_1's reserved fixtures!
  const concurrent = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'ticket_concurrent',
    targetOdds: 8,
    nowMs,
  });
  const t1Keys = new Set(t1.legs.map((l) => l.fixtureKey));
  for (const l of concurrent.legs) {
    assert.equal(t1Keys.has(l.fixtureKey), false, 'Concurrent request must never reserve same candidate');
  }
  // Transient failure on concurrent request -> release reservation, candidates stay AVAILABLE!
  poolLedger.releaseJobReservation(pool, 'ticket_concurrent', nowMs);
  assert.equal(pool.fixtures[5].status, poolLedger.CANDIDATE_STATUS.AVAILABLE);

  // Finalize Ticket 1 -> marks consumed and advances cursor to 5!
  const fin1 = poolLedger.finalizeTicketAllocation(pool, {
    ticketId: 'ticket_1', bookingCode: 'SIM-T1', combinedOdds: t1.totalOdds, targetOdds: 20, legs: t1.legs, nowMs,
  });
  assert.equal(fin1.ok, true);
  assert.equal(pool.cursor, 5);
  assert.equal(pool.fixtures[0].status, poolLedger.CANDIDATE_STATUS.CONSUMED);
  assert.equal(pool.fixtures[4].status, poolLedger.CANDIDATE_STATUS.CONSUMED);

  // Ticket 2: target 50 -> starts at cursor 5 (never restarts at 0, never reuses Ticket 1 legs!)
  const t2 = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'ticket_2',
    targetOdds: 50,
    nowMs,
  });
  assert.equal(t2.ok, true);
  assert.equal(t2.startCursor, 5);
  assert.equal(t2.legs[0].poolIndex, 5);
  for (const l of t2.legs) {
    assert.equal(t1Keys.has(l.fixtureKey), false, 'Ticket 2 must never reuse consumed Ticket 1 legs');
  }
});

// =============================================================================
// 16.6 AFRICA/KAMPALA MULTI-DAY EXPIRY TESTS
// =============================================================================
test('16.6 Africa/Kampala expiry: 2-day and weekend pools do NOT expire at midnight; candidates expire at kickoff; pool expires after final kickoff', () => {
  // Day 1: 2026-12-02 10:00 EAT (07:00 UTC)
  const day1Morning = Date.UTC(2026, 11, 2, 7, 0, 0);
  // Just after Kampala midnight (2026-12-03 00:05 EAT = 2026-12-02 21:05 UTC)
  const day2JustAfterMidnight = Date.UTC(2026, 11, 2, 21, 5, 0);
  const day1Kickoff = Date.UTC(2026, 11, 2, 17, 0, 0); // 20:00 EAT Day 1
  const day2Kickoff = Date.UTC(2026, 11, 3, 18, 0, 0); // 21:00 EAT Day 2

  const ds2Day = dates.resolveDateScope({ sports: ['football'], scope: 'range', dateFrom: '2026-12-02', dateTo: '2026-12-03' }, day1Morning);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'range', dateFrom: '2026-12-02', dateTo: '2026-12-03' }, ds2Day, 1);

  const pool = poolLedger.buildMasterResearchPool({
    poolIdentity: idInfo,
    qualifyingCandidates: [
      { evKey: 'f:1', fixtureId: 1, sport: 'football', league: 'L1', home: 'A', away: 'B', ts: day1Kickoff, market: '1X2', outcome: 'Home', approvedMarketId: 'match_result_1x2', canonicalOutcome: 'H', period: 'ft', odds: 1.8, p: 0.7, score: 0.8 },
      { evKey: 'f:2', fixtureId: 2, sport: 'football', league: 'L2', home: 'C', away: 'D', ts: day2Kickoff, market: '1X2', outcome: 'Home', approvedMarketId: 'match_result_1x2', canonicalOutcome: 'H', period: 'ft', odds: 1.9, p: 0.7, score: 0.79 },
    ],
    nowMs: day1Morning,
  });

  // At 00:05 EAT Day 2 (after midnight!): Day 1 candidate expired, Day 2 candidate STILL ACTIVE, pool STILL ACTIVE!
  assert.equal(poolLedger.isPoolExpired(pool, day2JustAfterMidnight), false, '2-day pool must NOT expire at midnight');
  poolLedger.refreshCandidateExpirations(pool, day2JustAfterMidnight);
  assert.equal(pool.fixtures[0].status, poolLedger.CANDIDATE_STATUS.EXPIRED);
  assert.equal(pool.fixtures[1].status, poolLedger.CANDIDATE_STATUS.AVAILABLE);

  // At Day 2 kickoff: final candidate expires -> pool expires!
  assert.equal(poolLedger.isPoolExpired(pool, day2Kickoff), true, 'Pool must expire once final candidate reaches kickoff');

  // Compatibility checks
  assert.equal(poolLedger.isPoolCompatible(pool, { sports: ['football'], scope: 'range', dateFrom: '2026-12-02', dateTo: '2026-12-03' }, ds2Day, day2JustAfterMidnight).compatible, true);
  assert.equal(poolLedger.isPoolCompatible(pool, { sports: ['basketball'], scope: 'range', dateFrom: '2026-12-02', dateTo: '2026-12-03' }, ds2Day, day2JustAfterMidnight).compatible, false);
  assert.equal(poolLedger.isPoolCompatible(pool, { sports: ['football'], scope: 'range', dateFrom: '2026-12-02', dateTo: '2026-12-03' }, ds2Day, day2Kickoff).compatible, false);

  // FilePoolStore clearActivePools deletes active pool without affecting other files
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'betrobot-pool-test-'));
  try {
    const store = new poolLedger.FilePoolStore(tmpDir, { isTestStore: true });
    store.savePool(pool);
    assert.ok(store.getLatestPoolForRequest({ sports: ['football'], scope: 'range', dateFrom: '2026-12-02', dateTo: '2026-12-03' }, ds2Day, day1Morning));
    const cleared = store.clearActivePools();
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, true);
    assert.ok(cleared.clearedPoolIds.includes(pool.poolId));
    assert.equal(store.getLatestPoolForRequest({ sports: ['football'], scope: 'range', dateFrom: '2026-12-02', dateTo: '2026-12-03' }, ds2Day, day1Morning), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// 16.2 / PART 12 SLIP VERIFICATION TESTS
// =============================================================================
test('Part 12 verifySlipText verifies teams, outcome, exact line, period (1H/2H), and team-specific identity', () => {
  const ok1h = book.verifySlipText('Arsenal vs Chelsea 1st half - total Over 0.5 1.38', [
    { home: 'Arsenal', away: 'Chelsea', market: '1st half - total', outcome: 'Over 0.5', approvedMarketId: 'first_half_total', period: '1h', dir: 'O', line: 0.5 },
  ]);
  assert.equal(ok1h.ok, true);

  const badPeriod = book.verifySlipText('Arsenal vs Chelsea Total Over 0.5 1.05', [
    { home: 'Arsenal', away: 'Chelsea', market: '1st half - total', outcome: 'Over 0.5', approvedMarketId: 'first_half_total', period: '1h', dir: 'O', line: 0.5 },
  ]);
  assert.equal(badPeriod.ok, false);
  assert.ok(badPeriod.mismatches[0].reasons.some((r) => r.includes('period_mismatch')));

  const badLine = book.verifySlipText('Arsenal vs Chelsea Total Over 3.5 2.40', [
    { home: 'Arsenal', away: 'Chelsea', market: 'Total', outcome: 'Over 2.5', approvedMarketId: 'total_goals', period: 'ft', dir: 'O', line: 2.5 },
  ]);
  assert.equal(badLine.ok, false);
  assert.ok(badLine.mismatches[0].reasons.some((r) => r.includes('line_mismatch')));
});
