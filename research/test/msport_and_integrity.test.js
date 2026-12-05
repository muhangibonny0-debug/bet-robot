'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const msport = require('../lib/msport');
const matcher = require('../lib/matcher');
const approvedMarkets = require('../lib/approved_markets');
const book = require('../lib/book');

test('MSport ordinary H2H parser extracts all 5 required sections without H2H(New) and separates team form from H2H meetings', () => {
  const matchInfo = {
    doc: [{
      data: {
        match: {
          _id: 72221418,
          _seasonid: 140756,
          teams: {
            home: { uid: 48, name: 'Everton' },
            away: { uid: 44, name: 'Liverpool' },
          },
        },
      },
    }],
  };
  const liveTable = {
    doc: [{
      data: {
        _id: '140756',
        name: 'Premier League 26/27',
        year: '26/27',
        tables: [{
          tablerows: [
            { pos: 4, team: { uid: 44, name: 'Liverpool' }, total: 11, pointsTotal: 23, winTotal: 7, drawTotal: 2, lossTotal: 2 },
            { pos: 9, team: { uid: 48, name: 'Everton' }, total: 11, pointsTotal: 17, winTotal: 5, drawTotal: 2, lossTotal: 4 },
          ],
        }],
      },
    }],
  };
  const mkMatch = (hUid, hName, aUid, aName, hg, ag, uts) => ({
    teams: { home: { uid: hUid, name: hName }, away: { uid: aUid, name: aName } },
    result: { home: hg, away: ag },
    time: { uts },
    status: { name: 'Ended' },
    tournament: { name: 'Premier League' },
  });
  const homeLastX = {
    doc: [{
      data: {
        team: { _id: 48, name: 'Everton' },
        matches: [
          mkMatch(50, 'Brentford', 48, 'Everton', 4, 0, 1795000000),
          mkMatch(48, 'Everton', 60, 'Coventry', 3, 1, 1794500000),
          mkMatch(39, 'Newcastle', 48, 'Everton', 0, 1, 1794000000),
          mkMatch(48, 'Everton', 39, 'Newcastle', 3, 1, 1793500000),
          mkMatch(42, 'Arsenal', 48, 'Everton', 2, 0, 1793000000),
        ],
      },
    }],
  };
  const awayLastX = {
    doc: [{
      data: {
        team: { _id: 44, name: 'Liverpool' },
        matches: [
          mkMatch(90, 'Club Brugge', 44, 'Liverpool', 0, 3, 1795000000),
          mkMatch(44, 'Liverpool', 35, 'Man Utd', 4, 0, 1794500000),
          mkMatch(7, 'Crystal Palace', 44, 'Liverpool', 1, 3, 1794000000),
          mkMatch(80, 'Fenerbahce', 44, 'Liverpool', 3, 2, 1793500000),
          mkMatch(44, 'Liverpool', 42, 'Arsenal', 0, 1, 1793000000),
        ],
      },
    }],
  };
  const versusRecent = {
    doc: [{
      data: {
        matches: [
          mkMatch(48, 'Everton', 44, 'Liverpool', 1, 2, 1776556800),
          mkMatch(44, 'Liverpool', 48, 'Everton', 2, 1, 1758326400),
          mkMatch(44, 'Liverpool', 48, 'Everton', 1, 0, 1743552000),
          mkMatch(48, 'Everton', 44, 'Liverpool', 2, 2, 1739318400),
          mkMatch(48, 'Everton', 44, 'Liverpool', 2, 0, 1713916800),
          mkMatch(44, 'Liverpool', 48, 'Everton', 4, 0, 1461110400),
        ],
      },
    }],
  };

  const parsed = msport.parseOrdinaryH2HData({ matchInfo, liveTable, homeLastX, awayLastX, versusRecent });
  assert.equal(parsed.source, 'msport-ordinary-h2h');
  assert.equal(parsed.view, 'H2H');
  assert.equal(parsed.usedH2HNew, false);
  assert.equal(parsed.status, 'complete');
  assert.equal(parsed.homePos, 9);
  assert.equal(parsed.awayPos, 4);
  assert.equal(parsed.homeForm, 'LWWWL');
  assert.equal(parsed.homeFormPct, 60);
  assert.equal(parsed.awayForm, 'WWWLL');
  assert.equal(parsed.awayFormPct, 60);
  assert.equal(parsed.overallH2H.homeWins, 1);
  assert.equal(parsed.overallH2H.draws, 1);
  assert.equal(parsed.overallH2H.awayWins, 4);
  assert.equal(parsed.highestWin.away.score, '4:0');
  assert.equal(parsed.lastFiveH2HMeetings.length, 5);
  assert.equal(parsed.lastFiveH2HMeetings[0].score, '1:2');
  assert.notDeepEqual(parsed.lastFiveMatches.home.matches, parsed.lastFiveH2HMeetings);
});

test('MSport ordinary H2H parser never fabricates missing data and classifies unavailable honestly', () => {
  const empty = msport.parseOrdinaryH2HData({ fixture: { home: 'Team A', away: 'Team B' } });
  assert.equal(empty.status, 'unavailable');
  assert.equal(empty.available, false);
  assert.ok(empty.missingFields.includes('leaguePosition'));
  assert.ok(empty.missingFields.includes('overallH2H'));
  assert.equal(empty.lastFiveH2HMeetings.length, 0);
});

test('MSport <-> BangBet matcher matches by Sportradar ID or strict both-teams + kickoff and rejects single-team guesses', () => {
  const bbList = [
    { id: 'sr:match:72221418', matchId: 72221418, sport: 'football', home: 'Everton FC', away: 'Liverpool FC', league: 'Premier League', ts: 1795953600000 },
    { id: 'sr:match:99999999', matchId: 99999999, sport: 'football', home: 'Everton FC', away: 'Arsenal FC', league: 'Premier League', ts: 1795953600000 },
  ];

  const exactId = matcher.matchMSportToBangBet(
    { eventId: 'sr:match:72221418', matchId: 72221418, sport: 'football', home: 'Everton', away: 'Liverpool', ts: 1795953600000 },
    bbList
  );
  assert.equal(exactId.matched, true);
  assert.equal(exactId.method, 'exact_sportradar_match_id');

  const noMatchSingleTeam = matcher.matchMSportToBangBet(
    { eventId: 'sr:match:11111111', matchId: 11111111, sport: 'football', home: 'Everton', away: 'Chelsea', ts: 1795953600000 },
    bbList
  );
  assert.equal(noMatchSingleTeam.matched, false);

  const wrongDate = matcher.matchMSportToBangBet(
    { eventId: 'sr:match:22222222', matchId: 22222222, sport: 'football', home: 'Everton', away: 'Liverpool', ts: 1795953600000 + 24 * 3600 * 1000 },
    bbList
  );
  assert.equal(wrongDate.matched, false);
});

test('Approved-market enforcement strictly rejects ALL handicap markets (Asian/European, +/-) and unavailable/suspended markets', () => {
  const ev = { home: 'Everton', away: 'Liverpool' };

  const negAh = approvedMarkets.matchApprovedMarket('Asian Handicap', 'away (-0.5)', ev);
  assert.equal(negAh.approved, false);
  assert.equal(negAh.reason, 'prohibited_handicap_market');

  const negAh1 = approvedMarkets.matchApprovedMarket('Asian Handicap', 'Home (-1.0)', ev);
  assert.equal(negAh1.approved, false);
  assert.equal(negAh1.reason, 'prohibited_handicap_market');

  const posAh = approvedMarkets.matchApprovedMarket('Asian Handicap', 'away (+0.5)', ev);
  assert.equal(posAh.approved, false);
  assert.equal(posAh.reason, 'prohibited_handicap_market');

  const slipCheck = book.verifySlipText('Everton vs Liverpool Asian Handicap away (-0.5) 1.85', [
    { home: 'Everton', away: 'Liverpool', market: 'Double Chance', outcome: 'X2', approvedMarketId: 'double_chance', side: 'X2' },
  ]);
  assert.equal(slipCheck.ok, false);

  const liveMarkets = [
    { title: '1x2 (1up)', label: 'Home', odds: 1.90, i: 0 },
    { title: 'Total', label: 'Over 2.5', odds: 1.75, suspended: true, i: 1 },
  ];
  assert.equal(
    approvedMarkets.validateSelectionAgainstLiveMarkets({ market: '1x2 (1up)', outcome: 'Home', odds: 1.90 }, liveMarkets, ev).valid,
    true
  );
  assert.equal(
    approvedMarkets.validateSelectionAgainstLiveMarkets({ market: 'Total', outcome: 'Over 2.5', odds: 1.75 }, liveMarkets, ev).valid,
    false
  );
  assert.equal(
    approvedMarkets.validateSelectionAgainstLiveMarkets({ market: 'Double Chance', outcome: '1X', odds: 1.35 }, liveMarkets, ev).valid,
    false
  );
});

test('Ticket integrity reconciliation catches Mlyb5f 18->10 leg loss and 101.10->19.35 target odds failure', () => {
  const mkLegs = (n, odds) => Array.from({ length: n }, (_, i) => ({
    home: `Home ${i}`, away: `Away ${i}`, market: '1X2', outcome: '1', odds,
  }));
  const intended18 = mkLegs(18, 1.292);
  const added10 = intended18.slice(0, 10);

  const failedMlyb5f = book.reconcileTicketIntegrity({
    intendedLegs: intended18,
    addedLegs: added10,
    independentCheck: { ok: true, loadedCount: 10, verifiedCount: 10, loadedOdds: 19.35 },
    targetOdds: 100,
    limitReached50: false,
  });
  assert.equal(failedMlyb5f.ok, false);
  assert.ok(failedMlyb5f.issues.some((s) => s.includes('10/18')));
  assert.ok(failedMlyb5f.issues.some((s) => s.includes('19.35')));

  const intended5 = mkLegs(5, 1.246);
  const passed5 = book.reconcileTicketIntegrity({
    intendedLegs: intended5,
    addedLegs: intended5,
    independentCheck: { ok: true, loadedCount: 5, verifiedCount: 5, loadedOdds: 3.01 },
    targetOdds: 3.0,
    limitReached50: false,
  });
  assert.equal(passed5.ok, true);
  assert.equal(passed5.authoritativeOdds, 3.01);
});
