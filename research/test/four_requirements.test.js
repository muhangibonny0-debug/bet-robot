'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const poolLedger = require('../lib/pool_ledger');
const leaguePriority = require('../lib/league_priority');
const dates = require('../lib/dates');
const runMod = require('../run');
const notifySend = require('../../notify/send');

test('Req 1: Maximum Match Pool increased to 200 and processes all eligible matches without silently dropping any', () => {
  assert.equal(poolLedger.MASTER_POOL_MAX_CAPACITY, 200);

  const nowMs = Date.UTC(2026, 11, 5, 9, 0, 0);
  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, ds, 1);

  const makeFixtures = (n) => {
    const events = [];
    const cands = [];
    for (let i = 0; i < n; i++) {
      const compIdx = Math.floor(i / 5) + 1;
      const fid = 50000 + i;
      const ev = {
        key: `football:${fid}`,
        matchId: fid,
        sport: 'football',
        country: `Country ${compIdx}`,
        league: `League ${compIdx}`,
        home: `Home ${i}`,
        away: `Away ${i}`,
        ts: nowMs + (i + 2) * 600000,
        msportOrder: i,
      };
      events.push(ev);
      cands.push({
        evKey: ev.key,
        fixtureId: fid,
        sport: 'football',
        country: ev.country,
        league: ev.league,
        home: ev.home,
        away: ev.away,
        ts: ev.ts,
        market: '1X2',
        outcome: '1',
        approvedMarketId: 'match_result_1x2',
        canonicalOutcome: 'H',
        period: 'ft',
        odds: 1.35,
        p: 0.78,
        score: 0.90 - i * 0.001,
      });
    }
    return { events, cands };
  };

  // Case A: 185 eligible fixtures -> ALL 185 retained, zero silently dropped!
  const set185 = makeFixtures(185);
  const div185 = leaguePriority.selectDiversifiedFixturesByCompetition(set185.events, {
    maxPerCompetition: 5,
    targetPoolCapacity: poolLedger.MASTER_POOL_MAX_CAPACITY,
  });
  assert.equal(div185.selected.length, 185, 'All 185 eligible fixtures must enter queue without silent drop');
  const pool185 = poolLedger.buildMasterResearchPool({
    poolIdentity: idInfo,
    allEvents: div185.selected,
    qualifyingCandidates: set185.cands,
    nowMs,
  });
  assert.equal(pool185.fixtures.length, 185, 'All 185 qualified fixtures must be retained in pool');

  // Case B: 240 eligible fixtures across 48 competitions -> capped cleanly at 200!
  const set240 = makeFixtures(240);
  const div240 = leaguePriority.selectDiversifiedFixturesByCompetition(set240.events, {
    maxPerCompetition: 5,
    targetPoolCapacity: poolLedger.MASTER_POOL_MAX_CAPACITY,
  });
  assert.equal(div240.selected.length, 240);
  const pool200 = poolLedger.buildMasterResearchPool({
    poolIdentity: idInfo,
    allEvents: div240.selected,
    qualifyingCandidates: set240.cands,
    nowMs,
  });
  assert.equal(pool200.capacity, 200);
  assert.equal(pool200.fixtures.length, 200, 'Master pool must hold up to 200 unique qualified matches');
});

test('Req 2: Zero repeated matches across multiple tickets from the same pool, never reusing a match just to reach target odds', async () => {
  const nowMs = Date.UTC(2026, 11, 5, 9, 0, 0);
  const ds = dates.resolveDateScope({ sports: ['football'], scope: 'today' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, ds, 1);

  const cands = [];
  for (let i = 0; i < 22; i++) {
    const compIdx = Math.floor(i / 5) + 1;
    const fid = 60000 + i;
    cands.push({
      evKey: `football:${fid}`,
      fixtureId: fid,
      sport: 'football',
      country: `Country ${compIdx}`,
      league: `League ${compIdx}`,
      home: `ClubH ${i}`,
      away: `ClubA ${i}`,
      ts: nowMs + (i + 3) * 3600000,
      market: '1x2',
      outcome: '1',
      approvedMarketId: 'match_result_1x2',
      canonicalOutcome: 'H',
      period: 'ft',
      odds: 2.0,
      p: 0.76,
      score: 0.92 - i * 0.005,
    });
  }
  const pool = poolLedger.buildMasterResearchPool({
    poolIdentity: idInfo,
    qualifyingCandidates: cands,
    nowMs,
  });
  assert.equal(pool.fixtures.length, 22);

  // Generate 5 consecutive tickets (each needs 4 legs @ 2.0 = 16.0x >= target 15) -> uses 20 distinct fixtures
  const allAssignedFixtures = new Set();
  for (let tNum = 1; tNum <= 5; tNum++) {
    const sel = await poolLedger.selectSequentialTicketFromPool(pool, {
      jobId: `multi_req_${tNum}`,
      targetOdds: 15,
      nowMs,
    });
    assert.equal(sel.ok, true, `Ticket ${tNum} should succeed from unused fixtures`);
    assert.equal(sel.legs.length, 4);
    for (const leg of sel.legs) {
      assert.equal(allAssignedFixtures.has(leg.fixtureKey), false, `Fixture ${leg.fixtureKey} was repeated in ticket ${tNum}!`);
      allAssignedFixtures.add(leg.fixtureKey);
    }
    const fin = poolLedger.finalizeTicketAllocation(pool, {
      ticketId: `multi_req_${tNum}`,
      bookingCode: `CODE0${tNum}`,
      combinedOdds: sel.totalOdds,
      targetOdds: 15,
      legs: sel.legs,
      nowMs,
    });
    assert.equal(fin.ok, true);
  }
  assert.equal(allAssignedFixtures.size, 20, '5 tickets x 4 legs must use 20 strictly unique fixtures');

  // 6th request targets 15x with only 2 unused fixtures left (max 4.0x):
  // MUST NOT reuse any of the 20 already-used fixtures just to reach target odds!
  const sel6 = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId: 'multi_req_6',
    targetOdds: 15,
    nowMs,
  });
  assert.equal(sel6.targetReached, false, '6th ticket cannot reach 15x with only 2 unused fixtures');
  assert.equal(sel6.legs.length, 2, 'Only the 2 remaining unused fixtures may be considered');
  for (const leg of sel6.legs) {
    assert.equal(allAssignedFixtures.has(leg.fixtureKey), false, 'MUST NEVER reuse an assigned fixture to chase target odds');
  }
});

test('Req 3: Automatic ticket notifications build high-priority background FCM payload, prevent duplicates, and target exact ticket', async () => {
  const inputList = [
    {
      title: 'Ticket Ready — Msl4e7',
      body: 'Booking code Msl4e7 · 22.05x (10 matches). Tap to open.',
      data: {
        route: 'ticket',
        ticketId: 'rt:job_abc123',
        jobId: 'job_abc123',
        bookingCode: 'Msl4e7',
        dedupKey: 'ticket:job_abc123',
      },
    },
    // Duplicate entry for same ticket must be suppressed
    {
      title: 'Ticket Ready — Msl4e7',
      body: 'Duplicate notification for same ticket',
      data: {
        route: 'ticket',
        ticketId: 'rt:job_abc123',
        jobId: 'job_abc123',
        bookingCode: 'Msl4e7',
        dedupKey: 'ticket:job_abc123',
      },
    },
  ];

  const delivered = [];
  const mockMessaging = {
    async send(payload) {
      delivered.push(payload);
      return `msg_${delivered.length}`;
    },
  };

  const sent = await notifySend.sendNotifications(inputList, mockMessaging);
  assert.equal(sent.length, 1, 'Duplicate notification must be suppressed');
  assert.equal(delivered.length, 1);

  const p = delivered[0];
  assert.equal(p.topic, 'bet-assist');
  assert.equal(p.android.priority, 'high');
  assert.equal(p.android.notification.tag, 'ticket:job_abc123');
  assert.equal(p.android.notification.clickAction, 'FLUTTER_NOTIFICATION_CLICK');
  assert.equal(p.android.notification.channelId, 'bet_assist_tickets');
  assert.equal(p.data.route, 'ticket');
  assert.equal(p.data.ticketId, 'rt:job_abc123');
  assert.equal(p.data.bookingCode, 'Msl4e7');
});

test('Req 4: Accurate ticket-building progress (1%-99% while building, genuine ETA, 100% ONLY when completed)', () => {
  const startedMs = Date.now() - 60000; // 60s elapsed

  // Early discovery -> >= 1%, < 100%, positive ETA
  const p1 = runMod.buildProgress('discovering_fixtures', 'Discovering fixtures', startedMs, {}, 200, 5);
  assert.equal(p1.percent, 5);
  assert.ok(p1.estimatedRemainingSec > 0);

  // Collecting stats 50/200 -> 29% (15 + 0.25*55 = 29), genuine rate-based ETA
  const p2 = runMod.buildProgress('collecting_stats', 'Collecting stats', startedMs, { statsChecked: 50 }, 200);
  assert.equal(p2.percent, 29);
  assert.ok(p2.estimatedRemainingSec > 100, `expected genuine rate-based ETA > 100s, got ${p2.estimatedRemainingSec}`);

  // Collecting stats 150/200 -> 56% (strictly higher than 29%), lower ETA than at 50/200
  const p3 = runMod.buildProgress('collecting_stats', 'Collecting stats', startedMs, { statsChecked: 150 }, 200);
  assert.equal(p3.percent, 56);
  assert.ok(p3.percent > p2.percent);
  assert.ok(p3.estimatedRemainingSec < p2.estimatedRemainingSec);

  // Preparing betslip 5/10 legs -> 94%, never 100% yet, positive ETA
  const p4 = runMod.buildProgress('preparing_betslip', 'Building betslip', startedMs, { selections: 10, selectionsAdded: 5 }, 200);
  assert.ok(p4.percent >= 90 && p4.percent <= 99);
  assert.ok(p4.estimatedRemainingSec > 0);

  // Even if caller passes 100 on non-completed stage, capped strictly at 99%
  const pCap = runMod.buildProgress('verifying_share_code', 'Verifying code', startedMs, {}, 200, 100);
  assert.equal(pCap.percent, 99);

  // Completed stage -> 100% and 0s remaining ONLY when completed!
  const pDone = runMod.buildProgress('completed', 'Booking code ready', startedMs, {}, 200, 100);
  assert.equal(pDone.percent, 100);
  assert.equal(pDone.estimatedRemainingSec, 0);
});

test('Req 6: Strict 1-market football allowlist (Home Win 1 / Away Win 2 ONLY) completely rejects ALL Over/Under, Double Chance, and unapproved markets', () => {
  const approvedMarkets = require('../lib/approved_markets');
  const analyze = require('../lib/analyze');

  assert.equal(approvedMarkets.APPROVED_MARKET_IDS.length, 1);
  assert.equal(approvedMarkets.isApprovedMarketId('match_result_1x2'), true);
  assert.equal(approvedMarkets.isApprovedMarketId('double_chance'), false);
  assert.equal(approvedMarkets.isApprovedMarketId('first_half_total'), false);
  assert.equal(approvedMarkets.isApprovedMarketId('second_half_total'), false);
  assert.equal(approvedMarkets.isApprovedMarketId('total_goals'), false);
  assert.equal(approvedMarkets.isApprovedMarketId('home_team_total'), false);
  assert.equal(approvedMarkets.isApprovedMarketId('away_team_total'), false);

  const ev = { home: 'Arsenal FC', away: 'Chelsea FC', league: 'England - Premier League', sport: 'football' };
  const prohibited = [
    ['1st half - total', 'Over 0.5'],
    ['1st half - total', 'Under 0.5'],
    ['1st half - total', 'Over 1.5'],
    ['1st half - total', 'Under 1.5'],
    ['First half - total', 'Under 0.5'],
    ['1H Total', 'Over 0.5'],
    ['2nd half - total', 'Over 0.5'],
    ['2nd half - total', 'Under 0.5'],
    ['2nd half - total', 'Over 1.5'],
    ['Second half - total', 'Under 1.5'],
    ['2H Total', 'Over 1.5'],
    ['Total', 'Over 2.5'],
    ['Total', 'Under 3.5'],
    ['Arsenal FC total', 'Over 1.5'],
    ['Double chance', '1X'],
    ['1x2', 'X'],
  ];
  for (const [title, label] of prohibited) {
    const res = approvedMarkets.matchApprovedMarket(title, label, ev);
    assert.equal(res.approved, false, `Must reject disabled market: "${title}" / "${label}"`);
  }

  // Only 1x2 Home (1) and Away (2) remain approved
  assert.equal(approvedMarkets.matchApprovedMarket('1x2', '1', ev).approved, true);
  assert.equal(approvedMarkets.matchApprovedMarket('1x2', '2', ev).approved, true);

  // Even when full stats are supplied, analyze.candidates MUST reject all Over/Under markets
  const fullEv = {
    ...ev,
    stats: {
      available: true,
      homeForm: 'WWWWW',
      awayForm: 'LLLLL',
      probs: { H: 0.72, X: 0.16, A: 0.12 },
      goals: { hFor: 2.4, hAg: 0.5, aFor: 0.5, aAg: 2.1, p1HFor: 1.1, p1HAg: 0.2, p1AFor: 0.2, p1AAg: 0.9, p2HFor: 1.3, p2HAg: 0.3, p2AFor: 0.3, p2AAg: 1.2 },
      pct: [],
    },
    markets: [
      { i: 0, title: '1st half - total', label: 'Under 0.5', odds: 2.50 },
      { i: 1, title: '1st half - total', label: 'Over 0.5', odds: 1.32 },
      { i: 2, title: '2nd half - total', label: 'Over 0.5', odds: 1.22 },
      { i: 3, title: 'Total', label: 'Over 1.5', odds: 1.24 },
      { i: 4, title: 'Double chance', label: '1X', odds: 1.28 },
      { i: 5, title: '1x2', label: '1', odds: 1.48 },
    ],
  };
  const cands = analyze.candidates(fullEv, { sports: ['football'] });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].approvedMarketId, 'match_result_1x2');
});

test('Req 7: Domestic cup competitions excluded globally while preserving domestic leagues and international tournaments; unclassified flagged & excluded', () => {
  const { classifyCompetition, selectDiversifiedFixturesByCompetition } = require('../lib/league_priority');

  const domesticCups = [
    'England - FA Cup',
    'England - EFL Cup',
    'England - Carabao Cup',
    'Belgium - Belgian Cup',
    'Belgium - Beker van België',
    'Belgium - Croky Cup',
    'Spain - Copa del Rey',
    'Italy - Coppa Italia',
    'Germany - DFB-Pokal',
    'France - Coupe de France',
    'Portugal - Taça de Portugal',
    'Netherlands - KNVB Beker',
    'Brazil - Copa do Brasil',
    'Scotland - Scottish Cup',
    'Turkey - Turkiye Kupasi',
  ];
  for (const league of domesticCups) {
    const c = classifyCompetition({ league, sport: 'football' });
    assert.equal(c.type, 'domestic_cup', `Expected domestic_cup for "${league}", got ${JSON.stringify(c)}`);
    assert.equal(c.allowed, false, `Must exclude domestic cup "${league}"`);
  }

  const allowedLeagues = [
    'England - Premier League',
    'England - Championship',
    'Spain - LaLiga',
    'Germany - Bundesliga',
    'Italy - Serie A',
    'France - Ligue 1',
    'Belgium - First Division A',
    'Netherlands - Eredivisie',
    'UEFA Champions League',
    'UEFA Europa League',
  ];
  for (const league of allowedLeagues) {
    const c = classifyCompetition({ league, sport: 'football' });
    assert.equal(c.allowed, true, `Expected allowed league for "${league}", got ${JSON.stringify(c)}`);
  }

  // Unclassifiable competition must be flagged & excluded rather than assumed to be a league
  const unknown = classifyCompetition({ league: 'Mystery Invitational Showcase', sport: 'football' });
  assert.equal(unknown.type, 'unclassified');
  assert.equal(unknown.allowed, false);

  // Stage B competition filter excludes domestic cups + unclassified and keeps leagues
  const fixtures = [
    { key: 'f:1', sport: 'football', home: 'Plymouth', away: 'Barnet', league: 'England - FA Cup', ts: 1e12 },
    { key: 'f:2', sport: 'football', home: 'Club Brugge', away: 'Anderlecht', league: 'Belgium - Beker van België', ts: 1e12 + 1000 },
    { key: 'f:3', sport: 'football', home: 'Unknown A', away: 'Unknown B', league: 'Mystery Invitational Showcase', ts: 1e12 + 2000 },
    { key: 'f:4', sport: 'football', home: 'Arsenal', away: 'Chelsea', league: 'England - Premier League', ts: 1e12 + 3000 },
    { key: 'f:5', sport: 'football', home: 'Real Madrid', away: 'Sevilla', league: 'Spain - LaLiga', ts: 1e12 + 4000 },
  ];
  const sel = selectDiversifiedFixturesByCompetition(fixtures, {
    maxQueue: 50,
    excludeDomesticCups: true,
    excludeUnclassified: true,
  });
  assert.equal(sel.selected.length, 2);
  assert.equal(sel.excludedDomesticCups, 2);
  assert.equal(sel.excludedUnclassified, 1);
  assert.deepEqual(sel.selected.map((x) => x.home).sort(), ['Arsenal', 'Real Madrid']);
});

test('Req 8: Safe match & market selection rejects Plymouth vs Barnet FA Cup 1H Under 0.5 @ 4.30 and rejects risky high-odds / low-prob picks', () => {
  const analyze = require('../lib/analyze');

  // Exact real-world failure case reported by user: Plymouth vs Barnet, FA Cup, 1st half - total Under 0.5 @ 4.30
  const plymouthBarnet = {
    key: 'football:plymouth_barnet',
    sport: 'football',
    home: 'Plymouth Argyle',
    away: 'Barnet',
    league: 'England - FA Cup',
    stats: {
      available: true,
      homeForm: 'WDLWL',
      awayForm: 'LWWDL',
      probs: { H: 0.55, X: 0.25, A: 0.20 },
      goals: { hFor: 1.5, hAg: 1.1, aFor: 1.2, aAg: 1.3, p1HFor: 0.7, p1HAg: 0.5, p1AFor: 0.5, p1AAg: 0.6 },
      pct: [],
    },
    markets: [
      { i: 0, title: '1st half - total', label: 'Under 0.5', odds: 4.30 },
      { i: 1, title: 'Double chance', label: '1X', odds: 1.25 },
    ],
  };
  const cupCands = analyze.candidates(plymouthBarnet, { sports: ['football'] });
  assert.equal(cupCands.length, 0, 'FA Cup match must be rejected completely');
  assert.match(String(plymouthBarnet.rejected || ''), /excluded_domestic_cup/);

  // In a valid Premier League match, unapproved markets, Draw X, <1.20 odds, and weak underdog picks are rejected,
  // while qualified 1x2 Home Win (including high odds when genuinely supported) is accepted with NO arbitrary max-odds cap!
  const leagueRisky = {
    key: 'football:risky_league',
    sport: 'football',
    home: 'Arsenal FC',
    away: 'Chelsea FC',
    league: 'England - Premier League',
    stats: {
      available: true,
      homeForm: 'WWWWW',
      awayForm: 'LLLLL',
      probs: { H: 0.72, X: 0.16, A: 0.12 },
      goals: { hFor: 2.3, hAg: 0.6, aFor: 0.7, aAg: 1.9 },
      pct: [],
    },
    markets: [
      { i: 0, title: 'Arsenal FC win to nil', label: 'Yes', odds: 4.50 }, // unapproved market -> rejected
      { i: 1, title: 'Both teams to score(GG/NG)', label: 'Yes', odds: 2.10 }, // unapproved market -> rejected
      { i: 2, title: 'Double chance', label: '1X', odds: 1.28 }, // unapproved market -> rejected
      { i: 3, title: '1x2', label: 'X', odds: 4.10 }, // Draw -> rejected
      { i: 4, title: '1x2', label: '2', odds: 6.50 }, // weak away side -> rejected by stats
      { i: 5, title: '1x2', label: '1', odds: 4.50 }, // strongly supported Home Win -> accepted even above 4.0!
    ],
  };
  const safeCands = analyze.candidates(leagueRisky, { sports: ['football'] });
  assert.equal(safeCands.length, 1);
  assert.equal(safeCands[0].approvedMarketId, 'match_result_1x2');
  assert.equal(safeCands[0].canonicalOutcome, 'H');
  assert.equal(safeCands[0].odds, 4.50, 'No arbitrary MAX_SAFE_FOOTBALL_ODDS cap may block a genuinely supported Home Win');
  assert.ok(safeCands.every((c) => c.p >= 0.45), 'Qualifying football 1X2 candidates must meet probability >= 0.45');
});
