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
        market: 'Double chance',
        outcome: '1X',
        approvedMarketId: 'double_chance',
        canonicalOutcome: '1X',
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
      market: '1x2 (1up)',
      outcome: '1',
      approvedMarketId: 'match_result_1x2_1up',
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
