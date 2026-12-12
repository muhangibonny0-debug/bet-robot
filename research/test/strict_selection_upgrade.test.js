'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const approvedMarkets = require('../lib/approved_markets');
const analyze = require('../lib/analyze');
const ticket = require('../lib/ticket');
const poolLedger = require('../lib/pool_ledger');
const msport = require('../lib/msport');
const leaguePriority = require('../lib/league_priority');
const perf = require('../lib/performance_tracker');

test('Upgrade 1 & 2: 200-match pool, hard odds-based leg limits (10/17/25), tiny <1.25 football odds rejected, and 10-word pickComment generated', () => {
  assert.equal(poolLedger.MASTER_POOL_MAX_CAPACITY, 200);
  assert.equal(ticket.maxSelectionsForTarget(20), 10);
  assert.equal(ticket.maxSelectionsForTarget(100), 17);
  assert.equal(ticket.maxSelectionsForTarget(200), 25);

  // Tiny filler odds (< 1.25) MUST be rejected on football; >= 1.25 qualifying picks pass
  const cands = [
    ...Array.from({ length: 15 }, (_, i) => ({
      evKey: `f:tiny_${i + 1}`, fixtureId: 9100 + i, sport: 'football',
      home: `TinyH${i + 1}`, away: `TinyA${i + 1}`, league: 'England - Premier League',
      market: 'Double chance', outcome: '1X', approvedMarketId: 'double_chance', canonicalOutcome: '1X',
      odds: 1.12, p: 0.90, confidenceScore: 0.85, score: 0.80, ts: 1e12 + i * 1000,
    })),
    ...Array.from({ length: 20 }, (_, i) => ({
      evKey: `f:good_${i + 1}`, fixtureId: 9200 + i, sport: 'football',
      home: `Home${i + 1}`, away: `Away${i + 1}`, league: 'England - Premier League',
      market: 'Double chance', outcome: '1X', approvedMarketId: 'double_chance', canonicalOutcome: '1X',
      odds: 1.48, p: 0.80, confidenceScore: 0.85, score: 0.78 - i * 0.001, ts: 1e12 + i * 1000,
    })),
  ];

  const r40 = ticket.build(cands, { target: 40 });
  assert.equal(r40.status, 'ready');
  assert.equal(r40.bookable, true);
  assert.ok(r40.legs.length <= 10, `Target 40 must obey max 10 legs (got ${r40.legs.length})`);
  assert.ok(r40.legs.every((l) => l.odds >= 1.25), 'No football leg may have tiny filler odds < 1.25');
  assert.ok(r40.total >= 40);
});

test('Upgrade 4 & 5: Strict 4-category (6-ID) approved football pool; Double Chance, 1x2 Home/Away, Win Either Half, Team 0.5+ verified', () => {
  assert.equal(approvedMarkets.APPROVED_MARKET_IDS.length, 6);
  const ev = { home: 'Arsenal FC', away: 'Chelsea FC', league: 'England - Premier League', sport: 'football' };

  // ALL Over/Under markets MUST be rejected
  const disabledOU = [
    ['Total', 'Over 1.5'],
    ['Total', 'Under 3.5'],
    ['Total goals', 'Over 2.5'],
    ['Arsenal FC total', 'Over 1.5'],
    ['Chelsea FC total', 'Under 1.5'],
    ['1st half - total', 'Over 0.5'],
    ['1st half - total', 'Under 0.5'],
    ['2nd half - total', 'Over 0.5'],
    ['2nd half - total', 'Under 1.5'],
  ];
  for (const [title, label] of disabledOU) {
    const res = approvedMarkets.matchApprovedMarket(title, label, ev);
    assert.equal(res.approved, false, `Must reject disabled O/U market "${title}" / "${label}"`);
  }

  // Restored 1x2 (Home Team to Win & Away Team to Win — NEVER Draw)
  const hWin = approvedMarkets.matchApprovedMarket('1x2', '1', ev);
  const aWin = approvedMarkets.matchApprovedMarket('Match Result', 'Chelsea FC', ev);
  const xDraw = approvedMarkets.matchApprovedMarket('1x2', 'X', ev);
  assert.equal(hWin.approved, true);
  assert.equal(hWin.approvedMarketId, 'match_result_1x2');
  assert.equal(hWin.side, 'H');
  assert.equal(aWin.approved, true);
  assert.equal(aWin.approvedMarketId, 'match_result_1x2');
  assert.equal(aWin.side, 'A');
  assert.equal(xDraw.approved, false);

  // Double Chance (all BangBet label formats including slashes)
  assert.equal(approvedMarkets.matchApprovedMarket('Double chance', '1X', ev).canonicalOutcome, '1X');
  assert.equal(approvedMarkets.matchApprovedMarket('Double chance', 'Home/Draw', ev).canonicalOutcome, '1X');
  assert.equal(approvedMarkets.matchApprovedMarket('Double chance', 'Draw/Away', ev).canonicalOutcome, 'X2');
  assert.equal(approvedMarkets.matchApprovedMarket('Double chance', 'Arsenal FC / Chelsea FC', ev).canonicalOutcome, '12');

  // Team to Win Either Half (Yes ONLY — No is rejected)
  const wehH = approvedMarkets.matchApprovedMarket('Arsenal FC to win either half', 'Yes', ev);
  const wehA = approvedMarkets.matchApprovedMarket('Chelsea FC to win either half', 'Yes', ev);
  const wehNo = approvedMarkets.matchApprovedMarket('Chelsea FC to win either half', 'No', ev);
  assert.equal(wehH.approved, true);
  assert.equal(wehH.approvedMarketId, 'home_win_either_half');
  assert.equal(wehA.approved, true);
  assert.equal(wehA.approvedMarketId, 'away_win_either_half');
  assert.equal(wehNo.approved, false);
});

test('Upgrade 7: Domestic cups excluded globally; domestic leagues + UEFA Champions/Europa/Conference League retained', () => {
  for (const cup of ['England - FA Cup', 'England - Carabao Cup', 'Belgium - Beker van België', 'Spain - Copa del Rey', 'Germany - DFB-Pokal']) {
    const c = leaguePriority.classifyCompetition({ league: cup, sport: 'football' });
    assert.equal(c.type, 'domestic_cup');
    assert.equal(c.allowed, false);
  }
  for (const allowed of ['UEFA Champions League', 'UEFA Europa League', 'UEFA Conference League', 'England - Premier League', 'Spain - LaLiga']) {
    const c = leaguePriority.classifyCompetition({ league: allowed, sport: 'football' });
    assert.equal(c.allowed, true, `Expected allowed for ${allowed}`);
  }
  const unc = leaguePriority.classifyCompetition({ league: 'Obscure Exhibition Series', sport: 'football' });
  assert.equal(unc.allowed, false);
});

test('Upgrade 8: Genuine MSport last-5, half-time periods.p1, and league standings flow intact into candidate msportStats', () => {
  const mkMatch = (hUid, aUid, hName, aName, hg, ag, h1, a1, comp) => ({
    teams: { home: { uid: hUid, name: hName }, away: { uid: aUid, name: aName } },
    result: { home: hg, away: ag },
    periods: { p1: { home: h1, away: a1 } },
    status: { name: 'Ended' },
    tournament: { name: comp },
    time: { uts: 1796000000 },
  });

  const stats = msport.parseOrdinaryH2HData({
    matchInfo: { doc: [{ data: { match: { _id: 77701, _seasonid: 500, teams: { home: { uid: 10, name: 'Arsenal FC' }, away: { uid: 20, name: 'Everton FC' } } } } }] },
    liveTable: {
      doc: [{
        data: {
          _id: 500, name: 'Premier League', year: '26/27',
          tables: [{
            tablerows: [
              { team: { uid: 10 }, pos: 1, total: 18, pointsTotal: 45 },
              { team: { uid: 20 }, pos: 16, total: 18, pointsTotal: 15 },
            ],
          }],
        },
      }],
    },
    homeLastX: {
      doc: [{
        data: {
          team: { name: 'Arsenal FC' },
          matches: [
            mkMatch(10, 31, 'Arsenal FC', 'Leeds', 3, 0, 2, 0, 'Premier League'),
            mkMatch(32, 10, 'Wolves', 'Arsenal FC', 0, 2, 0, 1, 'Premier League'),
            mkMatch(10, 33, 'Arsenal FC', 'Brentford', 2, 1, 1, 0, 'Premier League'),
            mkMatch(10, 34, 'Arsenal FC', 'Fulham', 3, 1, 1, 0, 'Premier League'),
            mkMatch(35, 10, 'Burnley', 'Arsenal FC', 0, 2, 0, 1, 'Premier League'),
          ],
        },
      }],
    },
    awayLastX: {
      doc: [{
        data: {
          team: { name: 'Everton FC' },
          matches: [
            mkMatch(20, 41, 'Everton FC', 'Brighton', 0, 2, 0, 1, 'Premier League'),
            mkMatch(42, 20, 'Newcastle', 'Everton FC', 3, 0, 2, 0, 'Premier League'),
            mkMatch(20, 43, 'Everton FC', 'Villa', 1, 1, 0, 1, 'Premier League'),
          ],
        },
      }],
    },
    versusRecent: null,
    fixture: { matchId: 77701, home: 'Arsenal FC', away: 'Everton FC' },
  });

  // Verify genuine half-time stats were extracted from periods.p1 without fabrication
  assert.ok(stats.goals && stats.goals.p1HFor > 0);
  assert.ok(stats.halfStats && stats.halfStats.home.eitherHalfWinRate === 1);

  const ev = {
    key: 'football:77701', matchId: 77701, sport: 'football', home: 'Arsenal FC', away: 'Everton FC', league: 'England - Premier League', ts: 1e12,
    stats,
    markets: [
      { i: 0, title: '1x2', label: '1', odds: 1.35 },
      { i: 1, title: 'Double chance', label: '1X', odds: 1.28 },
      { i: 2, title: 'Arsenal FC to win either half', label: 'Yes', odds: 1.32 },
      { i: 3, title: 'Total', label: 'Over 1.5', odds: 1.28 }, // MUST be rejected
    ],
  };

  const cands = analyze.candidates(ev, { sports: ['football'] });
  const ids = new Set(cands.map((c) => c.approvedMarketId));
  assert.ok(ids.has('match_result_1x2'), '1x2 Home Win must evaluate');
  assert.ok(ids.has('double_chance'), 'Double Chance must evaluate');
  assert.ok(ids.has('home_win_either_half'), 'Win Either Half must evaluate using real MSport periods.p1');
  assert.equal(ids.has('total_goals'), false, 'Total Over/Under must be rejected');
  assert.ok(cands[0].pickComment && cands[0].pickComment.split(/\s+/).length <= 10, `pickComment must be <= 10 words, got "${cands[0].pickComment}"`);

  // Verify genuine msportStats snapshot attached to leg
  const ms = cands[0].msportStats;
  assert.ok(ms);
  assert.equal(ms.home.lastFive.count, 5);
  assert.equal(ms.home.lastFive.form, 'WWWWW');
  assert.equal(ms.home.standing.position, 1);
  assert.equal(ms.home.standing.points, 45);
  assert.equal(ms.away.lastFive.count, 3, 'Must report exact 3 available matches without fabricating 5');
  assert.equal(ms.away.lastFive.form, 'LLD');
  assert.equal(ms.away.standing.position, 16);
  assert.equal(ms.away.standing.points, 15);
});

test('Upgrade 9: Historical performance & probability calibration tracker records picks, ROI, Brier score, and small-sample warnings', () => {
  const ledger = [];
  const r1 = perf.recordSelection(ledger, {
    ticketId: 't1', fixtureId: 101, home: 'Arsenal', away: 'Everton', league: 'Premier League',
    approvedMarketId: 'double_chance', market: 'Double chance', outcome: '1X',
    odds: 1.30, estimatedProbability: 0.80, status: 'pending',
  });
  const r2 = perf.recordSelection(ledger, {
    ticketId: 't1', fixtureId: 102, home: 'Real Madrid', away: 'Getafe', league: 'LaLiga',
    approvedMarketId: 'match_result_1x2', market: '1x2', outcome: '1',
    odds: 1.50, estimatedProbability: 0.72, status: 'pending',
  });
  perf.settleSelection(ledger, r1.id, { actualResult: '2-0', status: 'win' });
  perf.settleSelection(ledger, r2.id, { actualResult: '1-1', status: 'loss' });

  const rep = perf.evaluatePerformance(ledger);
  assert.equal(rep.overall.totalSettled, 2);
  assert.equal(rep.overall.wins, 1);
  assert.equal(rep.overall.losses, 1);
  assert.equal(rep.overall.winRate, 0.5);
  assert.equal(rep.overall.flatStakeProfitUnits, -0.7); // +0.30 - 1.00
  assert.equal(rep.overall.sampleSufficient, false);
  assert.match(rep.overall.calibrationWarning, /Small sample/);
  assert.ok(rep.byCategory.double_chance.wins === 1);
  assert.ok(rep.byCategory.match_result_1x2.losses === 1);
});

test('Regression: Target 36 succeeds within 10 legs by preferring verified 1x2/DC/DNB picks over @1.08 filler picks', async () => {
  const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);
  const cands = [];
  // 20 fixtures, each offering BOTH a @1.08 "score both halves: No" filler (p=0.93) AND a verified @1.52 1x2 Home Win (p=0.73)
  for (let i = 1; i <= 20; i++) {
    cands.push({
      evKey: `f:reg_${i}`, fixtureId: 80000 + i, sport: 'football',
      home: `Home${i}`, away: `Away${i}`, league: 'England - Premier League', country: 'England',
      market: `Away${i} to score in both halves`, outcome: 'No',
      approvedMarketId: 'away_score_both_halves', canonicalOutcome: 'A:N',
      selectedTeam: `Away${i}`, teamSide: 'A', yesNo: 'N',
      odds: 1.08, p: 0.93, modelProbability: 0.93, confidenceScore: 0.85, score: 0.62,
      ts: nowMs + 7200 * 1000 + i * 1000,
    });
    cands.push({
      evKey: `f:reg_${i}`, fixtureId: 80000 + i, sport: 'football',
      home: `Home${i}`, away: `Away${i}`, league: 'England - Premier League', country: 'England',
      market: '1x2', outcome: '1',
      approvedMarketId: 'match_result_1x2', canonicalOutcome: 'H', side: 'H',
      odds: 1.52, p: 0.73, modelProbability: 0.73, confidenceScore: 0.85, score: 0.72,
      ts: nowMs + 7200 * 1000 + i * 1000,
    });
  }

  const pool = poolLedger.buildRankedFixturePool({
    poolIdentity: poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, null, 1),
    qualifyingCandidates: cands,
    nowMs,
    enforceCompetitionCap: false,
  });

  const sel = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'job_reg_36',
    targetOdds: 36,
    nowMs,
  });

  assert.equal(sel.ok, true, `Target 36 must succeed within 10 legs, got status=${sel.status} totalOdds=${sel.totalOdds}`);
  assert.ok(sel.legs.length <= 10, `Must not exceed 10 legs, got ${sel.legs.length}`);
  assert.ok(sel.totalOdds >= 36, `Combined odds must reach >= 36, got ${sel.totalOdds}`);
  assert.ok(sel.legs.every((l) => l.approvedMarketId === 'match_result_1x2'), 'Must select verified 1x2 picks instead of @1.08 fillers');
});

test('Regression: gismo.js standings (st.standings.home.pos/pts) and st.previousMatches populate msportStats and pickComment cleanly', () => {
  const gismoEv = {
    key: 'football:gismo_standings',
    sport: 'football',
    home: 'SS Arezzo',
    away: 'Cesena FC',
    league: 'Italy - Serie B',
    stats: {
      available: true,
      status: 'complete',
      source: 'sportradar-gismo',
      homeForm: 'LWLDL',
      awayForm: 'LDWWW',
      standings: {
        totalTeams: 20,
        home: { pos: 14, pts: 19, played: 17 },
        away: { pos: 5, pts: 31, played: 17 },
      },
      previousMatches: {
        home: [
          { date: '2026-12-05', home: 'SS Arezzo', away: 'Bari', score: '0-2', role: 'home', result: 'L' },
          { date: '2026-12-01', home: 'Modena', away: 'SS Arezzo', score: '0-1', role: 'away', result: 'W' },
        ],
        away: [
          { date: '2026-12-06', home: 'Cesena FC', away: 'Palermo', score: '2-0', role: 'home', result: 'W' },
        ],
      },
    },
  };
  const snap = analyze.buildLegMsportStatsSnapshot(gismoEv);
  assert.equal(snap.home.standing.position, 14);
  assert.equal(snap.home.standing.points, 19);
  assert.equal(snap.home.standing.played, 17);
  assert.equal(snap.home.standing.totalTeams, 20);
  assert.equal(snap.away.standing.position, 5);
  assert.equal(snap.away.standing.points, 31);
  assert.equal(snap.home.lastFive.matches.length, 2);
  assert.equal(snap.home.lastFive.matches[0].opponent, 'Bari');
  assert.equal(snap.home.lastFive.matches[0].score, '0-2');
  assert.equal(snap.away.lastFive.matches[0].opponent, 'Palermo');
});
