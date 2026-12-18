'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const analyze = require('../lib/analyze');
const approvedMarkets = require('../lib/approved_markets');
const sportMarkets = require('../lib/sport_markets');
const msport = require('../lib/msport');
const poolLedger = require('../lib/pool_ledger');
const ticket = require('../lib/ticket');
const dates = require('../lib/dates');
const runMod = require('../run');

const LEAGUES = [
  { country: 'England', league: 'Premier League' },
  { country: 'Spain', league: 'La Liga' },
  { country: 'Italy', league: 'Serie A' },
  { country: 'Germany', league: 'Bundesliga' },
  { country: 'France', league: 'Ligue 1' },
  { country: 'Netherlands', league: 'Eredivisie' },
  { country: 'Portugal', league: 'Primeira Liga' },
  { country: 'Belgium', league: 'Pro League' },
  { country: 'Turkey', league: 'Super Lig' },
  { country: 'Scotland', league: 'Premiership' },
  { country: 'Australia', league: 'A-League' },
  { country: 'Indonesia', league: 'Liga 1' },
  { country: 'Kuwait', league: 'Premier League' },
  { country: 'Iran', league: 'Pro League' },
  { country: 'Wales', league: 'Cymru Premier' },
  { country: 'Egypt', league: 'Premier League' },
  { country: 'Israel', league: 'Liga Leumit' },
  { country: 'Singapore', league: 'Premier League' },
];

function makeQualifiedHomeOrAwayFixture(idx, {
  side = 'H',
  odds = 1.65,
  probFav = 0.54,
  probDraw = 0.25,
  homeGoals = 1.95,
  awayGoals = 0.85,
  nowMs = Date.UTC(2026, 11, 18, 9, 0, 0),
} = {}) {
  const comp = LEAGUES[idx % LEAGUES.length];
  const fid = 70000 + idx;
  const probOpp = Math.max(0.05, Math.round((1 - probFav - probDraw) * 1000) / 1000);
  const isHomeFav = side === 'H';
  return {
    key: `football:${fid}`,
    matchId: fid,
    sport: 'football',
    country: comp.country,
    league: comp.league,
    home: `ClubHome_${idx}`,
    away: `ClubAway_${idx}`,
    ts: nowMs + (idx + 2) * 600000,
    msportOrder: idx,
    stats: {
      available: true,
      status: 'complete',
      source: 'msport-ordinary-h2h',
      fixtureId: fid,
      seasonId: 9000 + (idx % 18),
      homeForm: isHomeFav ? 'WWWDW' : 'LLDLD',
      awayForm: isHomeFav ? 'LLDLD' : 'WWWDW',
      homeFormSampleSize: 5,
      awayFormSampleSize: 5,
      leaguePosition: {
        totalTeams: 18,
        competition: comp.league,
        home: isHomeFav
          ? { position: 2, played: 14, points: 32, goalsFor: 28, goalsAgainst: 11 }
          : { position: 15, played: 14, points: 11, goalsFor: 12, goalsAgainst: 27 },
        away: isHomeFav
          ? { position: 15, played: 14, points: 11, goalsFor: 12, goalsAgainst: 27 }
          : { position: 2, played: 14, points: 32, goalsFor: 28, goalsAgainst: 11 },
      },
      probs: isHomeFav
        ? { H: probFav, X: probDraw, A: probOpp }
        : { H: probOpp, X: probDraw, A: probFav },
      goals: isHomeFav
        ? { hFor: homeGoals, hAg: awayGoals, aFor: awayGoals, aAg: homeGoals }
        : { hFor: awayGoals, hAg: homeGoals, aFor: homeGoals, aAg: awayGoals },
      overallH2H: isHomeFav
        ? { totalMeetings: 5, homeWins: 4, draws: 1, awayWins: 0 }
        : { totalMeetings: 5, homeWins: 0, draws: 1, awayWins: 4 },
      pct: [],
    },
    markets: [
      { i: 0, title: '1x2', label: '1', odds: isHomeFav ? odds : 5.40, marketId: '1', outcomeId: '1' },
      { i: 1, title: '1x2', label: 'X', odds: 3.65, marketId: '1', outcomeId: '2' },
      { i: 2, title: '1x2', label: '2', odds: isHomeFav ? 5.40 : odds, marketId: '1', outcomeId: '3' },
      { i: 3, title: 'Double chance', label: isHomeFav ? '1X' : 'X2', odds: 1.24, marketId: '10', outcomeId: '9' },
      { i: 4, title: 'Total', label: 'Over 2.5', odds: 1.82, marketId: '18', outcomeId: '12' },
    ],
  };
}

test('Task 6.1: 90-fixture pool modeled on real distribution qualifies 22 Home/Away Win favorites and reaches target odds 25 cleanly', async () => {
  const nowMs = Date.UTC(2026, 11, 18, 9, 0, 0);
  const realLikeQualifiedSpecs = [
    { side: 'H', odds: 1.21, probFav: 0.76 },
    { side: 'A', odds: 1.31, probFav: 0.70 },
    { side: 'H', odds: 1.32, probFav: 0.66 },
    { side: 'H', odds: 1.36, probFav: 0.65 },
    { side: 'H', odds: 1.33, probFav: 0.61 },
    { side: 'A', odds: 1.39, probFav: 0.61 },
    { side: 'H', odds: 1.40, probFav: 0.60 },
    { side: 'H', odds: 1.53, probFav: 0.60 },
    { side: 'A', odds: 1.48, probFav: 0.59 },
    { side: 'A', odds: 1.70, probFav: 0.58 },
    { side: 'H', odds: 1.63, probFav: 0.53 },
    { side: 'H', odds: 1.66, probFav: 0.52 },
    { side: 'H', odds: 1.67, probFav: 0.51 },
    { side: 'H', odds: 1.78, probFav: 0.50 },
    { side: 'A', odds: 1.94, probFav: 0.49 },
    { side: 'H', odds: 1.65, probFav: 0.49 },
    { side: 'H', odds: 1.95, probFav: 0.48 },
    { side: 'A', odds: 2.15, probFav: 0.47 },
    { side: 'H', odds: 1.94, probFav: 0.47 },
    { side: 'A', odds: 1.99, probFav: 0.46 },
    { side: 'H', odds: 1.99, probFav: 0.46 },
    { side: 'A', odds: 2.17, probFav: 0.46 },
  ];

  const all90Fixtures = [];
  // 22 genuinely qualified Home/Away Win favorites across diverse leagues
  for (let i = 0; i < realLikeQualifiedSpecs.length; i++) {
    all90Fixtures.push(makeQualifiedHomeOrAwayFixture(i, { ...realLikeQualifiedSpecs[i], nowMs }));
  }
  // 38 poor-form or balanced deadlocked fixtures -> must be rejected by form evaluation
  for (let i = 22; i < 60; i++) {
    const comp = LEAGUES[i % LEAGUES.length];
    const fid = 70000 + i;
    all90Fixtures.push({
      key: `football:${fid}`,
      matchId: fid,
      sport: 'football',
      country: comp.country,
      league: comp.league,
      home: `BalancedH_${i}`,
      away: `BalancedA_${i}`,
      ts: nowMs + (i + 2) * 600000,
      stats: {
        available: true,
        status: 'complete',
        homeForm: 'DLLDL',
        awayForm: 'LDDLL',
        probs: { H: 0.35, X: 0.33, A: 0.32 },
        goals: { hFor: 0.9, hAg: 1.4, aFor: 0.9, aAg: 1.4 },
        pct: [],
      },
      markets: [
        { i: 0, title: '1x2', label: '1', odds: 2.65 },
        { i: 1, title: '1x2', label: 'X', odds: 3.10 },
        { i: 2, title: '1x2', label: '2', odds: 2.75 },
      ],
    });
  }
  // 30 weak/coin-flip or sub-1.20 odds fixtures -> must NOT qualify
  for (let i = 60; i < 90; i++) {
    const comp = LEAGUES[i % LEAGUES.length];
    const fid = 70000 + i;
    const isSub120 = i % 2 === 0;
    all90Fixtures.push({
      key: `football:${fid}`,
      matchId: fid,
      sport: 'football',
      country: comp.country,
      league: comp.league,
      home: `FilterH_${i}`,
      away: `FilterA_${i}`,
      ts: nowMs + (i + 2) * 600000,
      stats: isSub120
        ? {
            available: true,
            status: 'complete',
            homeForm: 'WWWWW',
            awayForm: 'LLLLL',
            probs: { H: 0.86, X: 0.09, A: 0.05 },
            goals: { hFor: 2.8, hAg: 0.4, aFor: 0.5, aAg: 2.6 },
            pct: [],
          }
        : {
            available: true,
            status: 'complete',
            homeForm: 'WDDWL',
            awayForm: 'WLDDL',
            probs: { H: 0.39, X: 0.31, A: 0.30 },
            goals: { hFor: 1.25, hAg: 1.15, aFor: 1.15, aAg: 1.20 },
            pct: [],
          },
      markets: [
        { i: 0, title: '1x2', label: '1', odds: isSub120 ? 1.14 : 2.35 },
        { i: 1, title: '1x2', label: 'X', odds: isSub120 ? 7.20 : 3.20 },
        { i: 2, title: '1x2', label: '2', odds: isSub120 ? 14.0 : 2.95 },
      ],
    });
  }

  assert.equal(all90Fixtures.length, 90);
  const qualifiedCands = [];
  for (const ev of all90Fixtures) {
    const cands = analyze.candidates(ev, { sports: ['football'] });
    qualifiedCands.push(...cands);
  }

  // Must find all 22 genuinely qualified Home/Away Win picks (NOT stop at 4 @ 2.85!)
  assert.equal(qualifiedCands.length, 22);
  for (const c of qualifiedCands) {
    assert.equal(c.approvedMarketId, 'match_result_1x2');
    assert.ok(c.canonicalOutcome === 'H' || c.canonicalOutcome === 'A', `Forbidden outcome ${c.canonicalOutcome}`);
    assert.ok(c.odds >= 1.20, `Odds ${c.odds} violated 1.20 minimum`);
    assert.ok(c.p >= 0.45, `Probability ${c.p} violated 0.45 3-way win floor`);
    assert.equal(c.msportStats.h2h.status, 'verified', 'MSport overallH2H must flow into msportStats');
  }

  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today', target: 25 }, ds, 1);
  const pool = poolLedger.buildMasterResearchPool({
    poolIdentity: idInfo,
    allEvents: all90Fixtures,
    qualifyingCandidates: qualifiedCands,
    nowMs,
  });
  assert.equal(pool.fixtures.length, 22);

  const seq25 = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'job_real90_target25',
    targetOdds: 25,
    nowMs,
  });
  assert.equal(seq25.ok, true);
  assert.equal(seq25.targetReached, true);
  assert.ok(seq25.totalOdds >= 25.0, `Expected combined odds >= 25.0, got ${seq25.totalOdds}`);
  assert.ok(seq25.legs.every((l) => l.approvedMarketId === 'match_result_1x2' && (l.canonicalOutcome === 'H' || l.canonicalOutcome === 'A')));

  const built25 = ticket.build(qualifiedCands, { target: 25, sports: ['football'] });
  assert.equal(built25.bookable, true);
  assert.equal(built25.targetReached, true);
  assert.ok(built25.total >= 25.0);
});

test('Task 6.1b: Second-pass deferred-pace recovery evaluates entire qualified pool rather than stopping short of target 25', async () => {
  const nowMs = Date.UTC(2026, 11, 18, 9, 0, 0);
  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, ds, 1);

  // 8 high-confidence @1.26 picks first, followed by 5 @1.50 picks:
  // Alone 1.50^5 = 7.59 (< 25), and alone 1.26^8 = 6.35 (< 25), but together 7.59 * 6.35 = 48.2 >= 25!
  // If early @1.26 picks are deferred during pass 1, pass 2 MUST revisit them to reach target 25!
  const cands = [];
  for (let i = 0; i < 13; i++) {
    const isEarlyLowOdds = i < 8;
    cands.push({
      evKey: `football:def_${i}`,
      fixtureId: 81000 + i,
      sport: 'football',
      country: LEAGUES[i % LEAGUES.length].country,
      league: LEAGUES[i % LEAGUES.length].league,
      home: `DefHome_${i}`,
      away: `DefAway_${i}`,
      ts: nowMs + (i + 2) * 600000,
      market: '1X2',
      outcome: i % 2 === 0 ? '1' : '2',
      approvedMarketId: 'match_result_1x2',
      canonicalOutcome: i % 2 === 0 ? 'H' : 'A',
      odds: isEarlyLowOdds ? 1.26 : 1.50,
      p: isEarlyLowOdds ? 0.72 : 0.56,
      score: 0.90 - i * 0.01,
    });
  }
  const pool = poolLedger.buildMasterResearchPool({ poolIdentity: idInfo, qualifyingCandidates: cands, nowMs });
  const res = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'job_second_pass',
    targetOdds: 25,
    nowMs,
  });
  assert.equal(res.ok, true);
  assert.equal(res.targetReached, true);
  assert.ok(res.totalOdds >= 25.0, `Full-pool evaluation must reach 25.0, got ${res.totalOdds}`);
});

test('Task 6.2 & 6.5: Pool where target 25 genuinely cannot be reached never forces weak/unqualified picks and explains exact statistical breakdown', async () => {
  const nowMs = Date.UTC(2026, 11, 18, 9, 0, 0);
  const fixtures = [
    makeQualifiedHomeOrAwayFixture(0, { side: 'H', odds: 1.21, probFav: 0.76, nowMs }),
    makeQualifiedHomeOrAwayFixture(1, { side: 'A', odds: 1.31, probFav: 0.70, nowMs }),
    makeQualifiedHomeOrAwayFixture(2, { side: 'H', odds: 1.32, probFav: 0.66, nowMs }),
    makeQualifiedHomeOrAwayFixture(3, { side: 'H', odds: 1.36, probFav: 0.65, nowMs }),
    // Domestic cup match with tempting @2.10 odds -> MUST BE EXCLUDED!
    {
      ...makeQualifiedHomeOrAwayFixture(4, { side: 'H', odds: 2.10, probFav: 0.68, nowMs }),
      league: 'England - FA Cup',
    },
    // Poor form on both sides with @2.40 odds -> MUST BE EXCLUDED!
    {
      key: 'football:weak_form',
      matchId: 79001,
      sport: 'football',
      country: 'Belgium',
      league: 'Pro League',
      home: 'Struggling A',
      away: 'Struggling B',
      ts: nowMs + 3600000,
      stats: {
        available: true,
        status: 'complete',
        homeForm: 'LLLLD',
        awayForm: 'DLLLL',
        probs: { H: 0.36, X: 0.32, A: 0.32 },
        goals: { hFor: 0.7, hAg: 1.9, aFor: 0.6, aAg: 2.0 },
        pct: [],
      },
      markets: [
        { i: 0, title: '1x2', label: '1', odds: 2.40 },
        { i: 1, title: '1x2', label: 'X', odds: 3.10 },
        { i: 2, title: '1x2', label: '2', odds: 2.90 },
      ],
    },
    // Sub-1.20 heavy favorite + unapproved Over 2.5 @1.85 + Draw @5.50 -> ALL MUST BE EXCLUDED!
    {
      key: 'football:sub_120',
      matchId: 79002,
      sport: 'football',
      country: 'Spain',
      league: 'La Liga',
      home: 'Heavy Fav',
      away: 'Minnow',
      ts: nowMs + 4200000,
      stats: {
        available: true,
        status: 'complete',
        homeForm: 'WWWWW',
        awayForm: 'LLLLL',
        probs: { H: 0.85, X: 0.10, A: 0.05 },
        goals: { hFor: 2.9, hAg: 0.4, aFor: 0.4, aAg: 2.7 },
        pct: [],
      },
      markets: [
        { i: 0, title: '1x2', label: '1', odds: 1.15 },
        { i: 1, title: '1x2', label: 'X', odds: 6.50 },
        { i: 2, title: 'Total', label: 'Over 2.5', odds: 1.85 },
        { i: 3, title: 'Double chance', label: '1X', odds: 1.04 },
      ],
    },
  ];

  const cands = [];
  const why = {};
  for (const ev of fixtures) {
    const out = analyze.candidates(ev, { sports: ['football'] });
    if (out.length) cands.push(...out);
    else if (ev.rejected) why[ev.rejected] = (why[ev.rejected] || 0) + 1;
  }

  assert.equal(cands.length, 4, 'Only the 4 genuinely qualified fixtures may enter candidate pool');

  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today', target: 25 }, ds, 1);
  const pool = poolLedger.buildMasterResearchPool({ poolIdentity: idInfo, allEvents: fixtures, qualifyingCandidates: cands, nowMs });

  const seqFail = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'job_cannot_reach_25',
    targetOdds: 25,
    nowMs,
  });
  assert.equal(seqFail.ok, false);
  assert.equal(seqFail.status, 'partial');
  assert.equal(seqFail.targetReached, false);
  assert.equal(seqFail.legs.length, 4);
  assert.ok(Math.abs(seqFail.totalOdds - 2.85) < 0.02);
  assert.deepEqual(seqFail.reservedKeys, [], 'Failed partial ticket must release all reservations');

  const explanation = runMod.buildInsufficientTargetExplanation({
    target: 25,
    legsCount: seqFail.legs.length,
    combinedOdds: seqFail.totalOdds,
    counts: { statsChecked: 90, statsUsable: 90, excludedDomesticCups: 12 },
    rejectionReasons: why,
    stopReason: seqFail.stopReason,
  });
  assert.match(explanation, /25\.00 could not be reached/);
  assert.match(explanation, /all 4 genuinely qualified selection\(s\) were evaluated/);
  assert.match(explanation, /2\.85/);
  assert.match(explanation, /90 fixture\(s\) checked \(90 with usable statistics\)/);
  assert.match(explanation, /domestic cup/i);
  assert.match(explanation, /Weak or unsupported fixtures were not forced/);
});

test('Task 6.3 & 6.4: No maximum odds cap (per-selection > 4.0 / > 10.0 and combined target > 10000) and no unauthorized 10/17/25 selection-count limit', async () => {
  const nowMs = Date.UTC(2026, 11, 18, 9, 0, 0);

  // 1) No combined target cap in run.validateRequest
  const p25 = { sports: ['football'], scope: 'today', target: 25 };
  const p25k = { sports: ['football'], scope: 'today', target: 25000 };
  const p500k = { sports: ['football'], scope: 'today', target: 500000 };
  const pBad = { sports: ['football'], scope: 'today', target: 1.0 };
  assert.doesNotThrow(() => runMod.validateRequest(p25, p25));
  assert.doesNotThrow(() => runMod.validateRequest(p25k, p25k));
  assert.doesNotThrow(() => runMod.validateRequest(p500k, p500k));
  assert.throws(() => runMod.validateRequest(pBad, pBad));

  // 2) Per-selection odds > 4.0 (e.g. @4.80 and @8.50) pass analyze.candidates, verifyHighOddsCandidate, live market checks, poolLedger, and ticket.build when backed by genuine multi-indicator stats
  const highOddsEv1 = makeQualifiedHomeOrAwayFixture(0, { side: 'A', odds: 4.80, probFav: 0.56, nowMs });
  const highOddsEv2 = makeQualifiedHomeOrAwayFixture(1, { side: 'H', odds: 8.50, probFav: 0.58, nowMs });

  const c1 = analyze.candidates(highOddsEv1, { sports: ['football'] });
  const c2 = analyze.candidates(highOddsEv2, { sports: ['football'] });
  assert.equal(c1.length, 1);
  assert.equal(c1[0].odds, 4.80);
  assert.equal(c2.length, 1);
  assert.equal(c2[0].odds, 8.50);

  const ver2 = analyze.verifyHighOddsCandidate(c2[0], highOddsEv2, highOddsEv2.stats, highOddsEv2.markets);
  assert.equal(ver2.verified, true, `8.50 pick with verified stats must pass second verification: ${JSON.stringify(ver2)}`);
  assert.equal(sportMarkets.isLiveMarketBookable({ title: '1x2', label: '1', odds: 1250 }), true);
  assert.equal(
    approvedMarkets.validateSelectionAgainstLiveMarkets(
      { market: '1x2', outcome: '1' },
      [{ title: '1x2', label: '1', odds: 1250, active: true }],
      { home: 'ClubHome_1', away: 'ClubAway_1' }
    ).valid,
    true
  );

  // 3) 35 qualified selections (> 10, > 17, > 25) reaching combined target 25000 (> 10000) with zero unauthorized leg cap or combined odds cap
  const bigCands = Array.from({ length: 40 }, (_, i) => ({
    evKey: `football:big_${i}`,
    fixtureId: 91000 + i,
    sport: 'football',
    country: LEAGUES[i % LEAGUES.length].country,
    league: LEAGUES[i % LEAGUES.length].league,
    home: `BigH_${i}`,
    away: `BigA_${i}`,
    ts: nowMs + (i + 2) * 600000,
    market: '1X2',
    outcome: i % 2 === 0 ? '1' : '2',
    approvedMarketId: 'match_result_1x2',
    canonicalOutcome: i % 2 === 0 ? 'H' : 'A',
    odds: 1.36, // 1.36^33 = 25,383.5 >= 25,000 in 33 legs (> 25 legs, <= 50 BangBet max!)
    p: 0.62,
    score: 0.88 - i * 0.002,
  }));

  const built25k = ticket.build(bigCands, { target: 25000, sports: ['football'] });
  assert.equal(built25k.bookable, true);
  assert.equal(built25k.targetReached, true);
  assert.equal(built25k.legs.length, 33, 'Must allow 33 legs (above old 10/17/25 caps, within 50 max)');
  assert.ok(built25k.total >= 25000);

  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, ds, 1);
  const bigPool = poolLedger.buildMasterResearchPool({ poolIdentity: idInfo, qualifyingCandidates: bigCands, nowMs });
  const seq25k = await poolLedger.selectSequentialTicketFromPool(bigPool, {
    jobId: 'job_25000',
    targetOdds: 25000,
    nowMs,
  });
  assert.equal(seq25k.ok, true);
  assert.equal(seq25k.legs.length, 33);
  assert.ok(seq25k.totalOdds >= 25000);
});

test('Task 6.5b & 6.6: No repeated fixtures across consecutive target-25 tickets, MSport H2H parsed cleanly, and Basketball stays strictly separate', async () => {
  const nowMs = Date.UTC(2026, 11, 18, 9, 0, 0);

  // Verify msport.parseOrdinaryH2HData populates h2h, historicalH2H, and h2hStatus
  const parsedH2H = msport.parseOrdinaryH2HData({
    fixtureId: 12345,
    seasonId: 77,
    matchInfo: { doc: [{ data: { match: { teams: { home: { uid: 1, name: 'Inter' }, away: { uid: 2, name: 'Milan' } }, _seasonid: 77 } } }] },
    versusRecent: {
      doc: [{
        data: {
          matches: [
            { _id: 1, time: { uts: 1700000000 }, teams: { home: { uid: 1, name: 'Inter' }, away: { uid: 2, name: 'Milan' } }, result: { home: 2, away: 0 } },
            { _id: 2, time: { uts: 1690000000 }, teams: { home: { uid: 2, name: 'Milan' }, away: { uid: 1, name: 'Inter' } }, result: { home: 1, away: 1 } },
          ],
        },
      }],
    },
  });
  assert.deepEqual(parsedH2H.h2h, { n: 2, H: 1, X: 1, A: 0 });
  assert.equal(parsedH2H.h2hStatus, 'verified');
  assert.ok(parsedH2H.historicalH2H && parsedH2H.historicalH2H.overall.totalMeetings === 2);

  // Verify Basketball remains strictly separate (bb_winner_ot only, minProb 0.55, no Over/Under or Handicap)
  assert.equal(analyze.CFG.minProb.basketball, 0.55);
  assert.deepEqual(sportMarkets.getApprovedIdsForSport('basketball'), ['bb_winner_ot']);
  const bbEv = {
    key: 'basketball:901',
    sport: 'basketball',
    home: 'LA Lakers',
    away: 'Golden State Warriors',
    league: 'NBA',
    stats: {
      available: true,
      status: 'complete',
      homeForm: 'WWWLW',
      awayForm: 'LLWLL',
      probs: { H: 0.66, A: 0.34 },
      goals: { hFor: 118.4, hAg: 107.2, aFor: 109.1, aAg: 116.8 },
    },
    markets: [
      { i: 0, title: 'Winner (incl. overtime)', label: 'LA Lakers', odds: 1.54 },
      { i: 1, title: 'Total (incl. overtime)', label: 'Over 224.5', odds: 1.90 },
      { i: 2, title: 'Handicap (incl. overtime)', label: 'LA Lakers -4.5', odds: 1.90 },
    ],
  };
  const bbCands = analyze.candidates(bbEv, { sports: ['basketball'] });
  assert.equal(bbCands.length, 1);
  assert.equal(bbCands[0].approvedMarketId, 'bb_winner_ot');

  // Verify 3 consecutive target-25 football tickets have ZERO repeated fixtures
  const cands = Array.from({ length: 22 }, (_, i) => ({
    evKey: `football:rot_${i}`,
    fixtureId: 95000 + i,
    sport: 'football',
    country: LEAGUES[i % LEAGUES.length].country,
    league: LEAGUES[i % LEAGUES.length].league,
    home: `RotH_${i}`,
    away: `RotA_${i}`,
    ts: nowMs + (i + 2) * 600000,
    market: '1X2',
    outcome: i % 2 === 0 ? '1' : '2',
    approvedMarketId: 'match_result_1x2',
    canonicalOutcome: i % 2 === 0 ? 'H' : 'A',
    odds: 1.75, // 1.75^6 = 28.72 >= 25 in 6 legs -> 3 tickets use 18 distinct legs, leaving 4 legs (1.75^4 = 9.38 < 25)
    p: 0.56,
    score: 0.90 - i * 0.005,
  }));
  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, ds, 1);
  const pool = poolLedger.buildMasterResearchPool({ poolIdentity: idInfo, qualifyingCandidates: cands, nowMs });

  const seenFixtures = new Set();
  for (let t = 1; t <= 3; t++) {
    const sel = await poolLedger.selectSequentialTicketFromPool(pool, {
      jobId: `rot_t${t}`,
      targetOdds: 25,
      nowMs: nowMs + t * 1000,
    });
    assert.equal(sel.ok, true, `Ticket ${t} must reach target 25`);
    assert.ok(sel.totalOdds >= 25);
    for (const leg of sel.legs) {
      assert.equal(seenFixtures.has(leg.fixtureKey), false, `Fixture ${leg.fixtureKey} repeated in Ticket ${t}`);
      seenFixtures.add(leg.fixtureKey);
    }
    poolLedger.finalizeTicketAllocation(pool, {
      ticketId: `rot_t${t}`,
      bookingCode: `ROT00${t}`,
      combinedOdds: sel.totalOdds,
      targetOdds: 25,
      legs: sel.legs,
      nowMs: nowMs + t * 1000,
    });
  }
  assert.equal(seenFixtures.size, 18);

  // 4th ticket only has 4 unused fixtures left (9.38 < 25) -> fails honestly without reusing any of the 18 used fixtures!
  const sel4 = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'rot_t4',
    targetOdds: 25,
    nowMs: nowMs + 5000,
  });
  assert.equal(sel4.ok, false);
  assert.equal(sel4.status, 'partial');
  for (const leg of sel4.legs) {
    assert.equal(seenFixtures.has(leg.fixtureKey), false, 'Partial result must never include previously used fixtures');
  }
});
