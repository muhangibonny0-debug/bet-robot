'use strict';
// =============================================================================
// PART 16.8 & 16.9 — FOUR INDEPENDENT END-TO-END TEST CYCLES (ISOLATED STORAGE)
// =============================================================================
// Exercises the complete pipeline across 4 independent cycles with distinct
// fixtures, competitions, sports, date scopes, and odds targets:
//   Request -> MSport fixture discovery -> Competition diversity (1..5/comp)
//   -> Stats retrieval & validation -> BangBet market discovery -> Evaluation
//   -> Master research pool (<=100 unique fixtures) -> Sequential ticket build
//   -> Simulated BangBet slip transfer & full slip verification -> Simulated
//   booking code verification -> Worker KV persistence & app recovery
//   -> Manual hidden clear control (POST /pools/clear) -> Production isolation check.
//
// ALL booking codes in this test file are explicitly labelled SIMULATED.
// Zero production KV, zero production credentials, zero real bets.
// =============================================================================

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvedMarkets = require('../lib/approved_markets');
const sportMarkets = require('../lib/sport_markets');
const analyze = require('../lib/analyze');
const leaguePriority = require('../lib/league_priority');
const poolLedger = require('../lib/pool_ledger');
const dates = require('../lib/dates');
const book = require('../lib/book');

class IsolatedMemoryKV {
  constructor() { this.map = new Map(); }
  async get(k, type) {
    if (!this.map.has(k)) return null;
    const v = this.map.get(k);
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(k, v) { this.map.set(k, typeof v === 'string' ? v : JSON.stringify(v)); }
  async delete(k) { this.map.delete(k); }
}

function makeFootballFixtures({ count, competitions, baseId, baseTs, includeWeakCount = 0, includeProhibitedMarkets = true }) {
  const events = [];
  for (let i = 0; i < count; i++) {
    const compIdx = i % competitions.length;
    const comp = competitions[compIdx];
    const fid = baseId + i;
    const isWeak = i >= count - includeWeakCount;
    const home = `${comp.prefix} Home ${i + 1}`;
    const away = `${comp.prefix} Away ${i + 1}`;
    const liveMarkets = [
      { i: 0, title: '1X2', label: 'Home', odds: 1.55 + (i % 5) * 0.08, marketId: `m1_${fid}`, outcomeId: `o1_${fid}` },
      { i: 1, title: 'Double Chance', label: '1X', odds: 1.24 + (i % 4) * 0.04, marketId: `m2_${fid}`, outcomeId: `o2_${fid}` },
      { i: 2, title: 'Total', label: 'Over 1.5', odds: 1.30 + (i % 3) * 0.05, marketId: `m5_${fid}`, outcomeId: `o5_${fid}` },
      { i: 3, title: `${home} total`, label: 'Over 0.5', odds: 1.28, marketId: `m7_${fid}`, outcomeId: `o7_${fid}` },
      { i: 4, title: '1st half - total', label: 'Over 0.5', odds: 1.40, marketId: `m17_${fid}`, outcomeId: `o17_${fid}` },
      { i: 5, title: 'Total corners', label: 'Over 8.5', odds: 1.50, marketId: `m27_${fid}`, outcomeId: `o27_${fid}` },
    ];
    if (includeProhibitedMarkets) {
      // Inject prohibited markets to prove they are deterministically rejected before master pool entry
      liveMarkets.push(
        { i: 6, title: 'Asian Handicap', label: 'Home (-1.5)', odds: 2.10, marketId: `bad_ah_${fid}`, outcomeId: `bo_ah_${fid}` },
        { i: 7, title: 'Half Time / Full Time', label: '1/1', odds: 2.30, marketId: `bad_htft_${fid}`, outcomeId: `bo_htft_${fid}` },
        { i: 8, title: 'Team to score in both halves', label: 'Yes', odds: 2.40, marketId: `bad_gen_${fid}`, outcomeId: `bo_gen_${fid}` },
      );
    }
    events.push({
      key: `football:${fid}`,
      matchId: fid,
      eventId: `sr:match:${fid}`,
      sport: 'football',
      country: comp.country,
      league: comp.league,
      home,
      away,
      ts: baseTs + i * 1800000,
      msportOrder: i,
      stats: isWeak
        ? { available: false, status: 'unavailable', source: 'msport-ordinary-h2h', retrievedAt: new Date(baseTs).toISOString() }
        : {
            available: true,
            status: 'complete',
            source: 'msport-ordinary-h2h',
            retrievedAt: new Date(baseTs).toISOString(),
            fixtureId: fid,
            homeForm: 'WWWDW',
            awayForm: 'LDLLW',
            probs: { H: 0.62, X: 0.22, A: 0.16 },
            h2h: { n: 5, H: 4, X: 1, A: 0 },
            goals: {
              hFor: 2.3, hAg: 0.7, aFor: 0.9, aAg: 1.9,
              p1HFor: 1.1, p1HAg: 0.3, p1AFor: 0.4, p1AAg: 0.9,
              p2HFor: 1.2, p2HAg: 0.4, p2AFor: 0.5, p2AAg: 1.0,
            },
            advancedStats: { home: { matches: 10, cornersAvg: 6.2 }, away: { matches: 10, cornersAvg: 4.5 } },
          },
      markets: liveMarkets,
    });
  }
  return events;
}

async function runIsolatedCycle({
  workerModule,
  kv,
  poolStore,
  cycleName,
  jobId,
  request,
  rawFixtures,
  nowMs,
  verifyCandidateLive = null,
  simulateSlipMismatchOnce = false,
  runSecondSequentialTicket = false,
  secondTargetOdds = 50,
}) {
  const ds = dates.resolveDateScope(request, nowMs);
  const env = {
    BETBRAIN_JOBS: kv,
    CLIENT_AUTH_TOKEN: 'isolated-test-client-token',
    RUNNER_CALLBACK_TOKEN: 'isolated-test-runner-token',
    GITHUB_DISPATCH_TOKEN: 'isolated-test-gh-token',
    GITHUB_OWNER: 'test-owner',
    GITHUB_REPO: 'test-repo',
  };

  // Seed unrelated production-like keys to verify they remain 100% untouched
  if (!(await kv.get('meta:confirmed_used_tickets'))) {
    await kv.put('meta:confirmed_used_tickets', JSON.stringify({ tickets: [{ ticketId: 'hist_1', confirmedUsed: true, selections: [] }] }));
  }
  if (!(await kv.get('meta:deleted_tickets'))) {
    await kv.put('meta:deleted_tickets', JSON.stringify({ ids: ['del_1'] }));
  }

  // 1. Competition diversity selection (1..5 per competition)
  const div = leaguePriority.selectDiversifiedFixturesByCompetition(rawFixtures, {
    maxPerCompetition: 5,
    targetPoolCapacity: 100,
    maxResearchQueue: 220,
  });

  // 2. Stats validation & BangBet market evaluation
  let usableStatsCount = 0;
  let rejectedStatsCount = 0;
  let rejectedUnapprovedMarketCount = 0;
  const qualifyingCandidates = [];

  for (const ev of div.selected) {
    if (!ev.stats || !ev.stats.available) {
      rejectedStatsCount++;
      continue;
    }
    usableStatsCount++;
    const cands = analyze.candidates(ev, request);
    if (ev.marketDiscoveryReport) {
      rejectedUnapprovedMarketCount += ev.marketDiscoveryReport.rejectedUnapprovedCount || 0;
    }
    const minP = analyze.CFG.minProb[ev.sport] || 0.5;
    for (const c of cands) {
      if (c.p >= minP && c.odds >= analyze.CFG.minOdds && c.odds < analyze.CFG.maxOdds) {
        if (ev.sport === 'football') {
          const check = approvedMarkets.validateSelectionAgainstLiveMarkets(c, ev.markets, ev);
          if (!check.valid) continue;
        } else {
          const check = sportMarkets.validateSportSelectionAgainstLiveMarkets(c, ev.markets, ev);
          if (!check.valid) continue;
        }
        qualifyingCandidates.push(c);
      }
    }
  }

  // 3. Build Master Research Pool (up to 100 qualified unique fixtures, independent of requested odds)
  const idInfo = poolLedger.computePoolIdentity(request, ds, 1);
  const pool = poolLedger.buildMasterResearchPool({
    poolIdentity: idInfo,
    allEvents: div.selected,
    qualifyingCandidates,
    nowMs,
    maxCapacity: 100,
    maxPerCompetition: 5,
    source: 'test_isolated',
    isTestPool: true,
  });
  poolStore.savePool(pool);

  // Sync isolated pool snapshot to isolated in-memory Worker KV
  const syncResp = await workerModule.handleRequest(
    new Request(`https://worker.test/pools/${pool.poolId}/sync`, {
      method: 'POST',
      headers: { 'X-Runner-Token': 'isolated-test-runner-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pool }),
    }),
    env,
    {},
    { fetch: () => { throw new Error('unexpected external fetch'); }, now: () => nowMs }
  );
  assert.equal(syncResp.status, 200);

  // 4. Sequential Ticket 1 generation
  let seq = await poolLedger.selectSequentialTicketFromPool(pool, {
    jobId,
    targetOdds: request.target,
    nowMs,
    verifyCandidateLive,
  });
  assert.equal(seq.ok, true, `${cycleName}: sequential ticket 1 should succeed`);

  // 5. Simulated BangBet slip transfer & full slip verification (including mismatch recovery if requested)
  let finalLegs = [...seq.legs];
  let mismatchRecovered = false;
  if (simulateSlipMismatchOnce && finalLegs.length >= 2) {
    // Simulate first leg coming back with a prohibited handicap / wrong market on slip -> verifySlipText MUST catch it!
    const badSlipText = finalLegs
      .map((l, idx) => idx === 0
        ? `${l.home} vs ${l.away} Asian Handicap Home -1.5 1.90`
        : `${l.home} vs ${l.away} ${l.market} ${l.outcome} ${l.odds.toFixed(2)}`)
      .join('\n');
    const badVerify = book.verifySlipText(badSlipText, finalLegs);
    assert.equal(badVerify.ok, false, `${cycleName}: slip mismatch must be caught`);

    // Reject mismatched candidate, release reservation, and rebuild cleanly from remaining eligible candidates
    const badLeg = (badVerify.missing && badVerify.missing[0]) || finalLegs[0];
    poolLedger.releaseJobReservation(pool, jobId, nowMs);
    poolLedger.markCandidateStatus(pool, badLeg, poolLedger.CANDIDATE_STATUS.UNAVAILABLE, 'slip_verification_mismatch', nowMs);
    seq = await poolLedger.selectSequentialTicketFromPool(pool, {
      jobId,
      targetOdds: request.target,
      nowMs,
    });
    assert.equal(seq.ok, true, `${cycleName}: recovery ticket after mismatch must succeed`);
    finalLegs = [...seq.legs];
    mismatchRecovered = true;
  }

  const goodSlipText = finalLegs
    .map((l) => `${l.home} vs ${l.away} ${l.market} ${l.outcome} ${l.odds.toFixed(2)}`)
    .join('\n');
  const slipVerify = book.verifySlipText(goodSlipText, finalLegs);
  assert.equal(slipVerify.ok, true, `${cycleName}: final slip verification must pass`);
  const simulatedBookingCode = `SIM-${jobId.toUpperCase().slice(-6)}`;

  // 6. Finalize Ticket 1 in pool (consumes candidates & advances cursor)
  const fin1 = poolLedger.finalizeTicketAllocation(pool, {
    ticketId: jobId,
    bookingCode: simulatedBookingCode,
    combinedOdds: seq.totalOdds,
    targetOdds: request.target,
    legs: finalLegs,
    nowMs,
  });
  assert.equal(fin1.ok, true);
  poolStore.savePool(pool);

  // Optional sequential Ticket 2 from the SAME master pool
  let ticket2Summary = null;
  if (runSecondSequentialTicket) {
    const t2JobId = `${jobId}_t2`;
    const seq2 = await poolLedger.selectSequentialTicketFromPool(pool, {
      jobId: t2JobId,
      targetOdds: secondTargetOdds,
      nowMs,
    });
    assert.equal(seq2.ok, true, `${cycleName}: sequential ticket 2 should succeed`);
    assert.equal(seq2.startCursor, fin1.cursor);
    const t1Keys = new Set(finalLegs.map((l) => l.fixtureKey));
    for (const l of seq2.legs) {
      assert.equal(t1Keys.has(l.fixtureKey), false, 'Ticket 2 must never reuse Ticket 1 fixtures');
    }
    const fin2 = poolLedger.finalizeTicketAllocation(pool, {
      ticketId: t2JobId,
      bookingCode: `SIM-${t2JobId.toUpperCase().slice(-6)}`,
      combinedOdds: seq2.totalOdds,
      targetOdds: secondTargetOdds,
      legs: seq2.legs,
      nowMs,
    });
    assert.equal(fin2.ok, true);
    ticket2Summary = {
      jobId: t2JobId,
      startCursor: seq2.startCursor,
      endCursor: fin2.cursor,
      legsCount: seq2.legs.length,
      combinedOdds: seq2.totalOdds,
      bookingCode: `SIM-${t2JobId.toUpperCase().slice(-6)} (SIMULATED)`,
    };
  }

  // 7. Clear isolated test pool via Worker POST /pools/clear and local FilePoolStore
  const clearResp = await workerModule.handleRequest(
    new Request('https://worker.test/pools/clear', {
      method: 'POST',
      headers: { Authorization: 'Bearer isolated-test-client-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    }),
    env,
    {},
    { fetch: () => { throw new Error('unexpected external fetch'); }, now: () => nowMs }
  );
  assert.equal(clearResp.status, 200);
  const clearJson = await clearResp.json();
  assert.equal(clearJson.ok, true);
  assert.equal(clearJson.cleared, true);
  assert.ok(clearJson.clearedPoolIds.includes(pool.poolId));
  assert.equal(await kv.get(`pool:${pool.poolId}`), null);

  const localClear = poolStore.clearActivePools();
  assert.equal(localClear.ok, true);

  // 8. Verify unrelated keys (confirmed-used history & deleted tickets) were NOT touched!
  const histAfter = await kv.get('meta:confirmed_used_tickets', 'json');
  const delAfter = await kv.get('meta:deleted_tickets', 'json');
  assert.equal(histAfter.tickets[0].ticketId, 'hist_1');
  assert.equal(delAfter.ids[0], 'del_1');

  return {
    cycleName,
    jobId,
    poolId: pool.poolId,
    fixturesDiscovered: rawFixtures.length,
    fixturesSelectedForResearch: div.selected.length,
    usableStatsCount,
    rejectedStatsCount,
    rejectedUnapprovedMarketCount,
    masterPoolSize: pool.fixtures.length,
    ticket1Legs: finalLegs.length,
    ticket1CombinedOdds: seq.totalOdds,
    cursorAfterTicket1: fin1.cursor,
    slipVerified: slipVerify.ok,
    mismatchRecovered,
    bookingCode: `${simulatedBookingCode} (SIMULATED)`,
    ticket2Summary,
    poolCleared: clearJson.cleared && localClear.cleared,
    productionUntouched: true,
  };
}

test('16.8 & 16.9 Four independent end-to-end test cycles in isolated storage with full verification and zero production mutation', async () => {
  const workerModule = await import('../../cloudflare/src/worker.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'betrobot-e2e-4cycles-'));
  try {
    const kv = new IsolatedMemoryKV();
    const poolStore = new poolLedger.FilePoolStore(tmpDir, { isTestStore: true });
    const nowMs = Date.UTC(2026, 11, 2, 9, 0, 0);

    // CYCLE 1: Football Today, target 20 + sequential Ticket 2 target 50
    const c1Comps = Array.from({ length: 12 }, (_, i) => ({ country: `C1_${i}`, league: `Cycle1 League ${i + 1}`, prefix: `C1L${i + 1}` }));
    const c1 = await runIsolatedCycle({
      workerModule, kv, poolStore,
      cycleName: 'Cycle 1 (Football Today, Target 20 + Sequential Ticket 2 Target 50)',
      jobId: 'e2e_cycle_1',
      request: { sports: ['football'], scope: 'today', target: 20, appInitiated: true, isTestRun: true },
      rawFixtures: makeFootballFixtures({ count: 60, competitions: c1Comps, baseId: 71000, baseTs: nowMs + 3600000, includeWeakCount: 6 }),
      nowMs,
      runSecondSequentialTicket: true,
      secondTargetOdds: 50,
    });
    assert.equal(c1.masterPoolSize, 54);
    assert.ok(c1.ticket1CombinedOdds >= 20);
    assert.ok(c1.ticket2Summary.combinedOdds >= 50);
    assert.equal(c1.poolCleared, true);

    // CYCLE 2: Football 2-Day Range (Kampala across midnight), target 100, odds refresh + slip mismatch recovery
    const c2Comps = Array.from({ length: 18 }, (_, i) => ({ country: `C2_${i}`, league: `Cycle2 League ${i + 1}`, prefix: `C2L${i + 1}` }));
    const c2 = await runIsolatedCycle({
      workerModule, kv, poolStore,
      cycleName: 'Cycle 2 (Football 2-Day Kampala Range, Target 100, Odds Refresh + Slip Mismatch Recovery)',
      jobId: 'e2e_cycle_2',
      request: { sports: ['football'], scope: 'range', dateFrom: '2026-12-02', dateTo: '2026-12-03', target: 100, appInitiated: true, isTestRun: true },
      rawFixtures: makeFootballFixtures({ count: 90, competitions: c2Comps, baseId: 72000, baseTs: nowMs + 10 * 3600000, includeWeakCount: 5 }),
      nowMs,
      verifyCandidateLive: async (entry, idx) => {
        if (idx === 1) return { ok: false, available: false, reason: 'market_removed_live' };
        if (idx === 2) return { ok: true, available: true, odds: Number((entry.odds + 0.15).toFixed(2)) };
        return { ok: true, available: true, odds: entry.odds };
      },
      simulateSlipMismatchOnce: true,
    });
    assert.equal(c2.masterPoolSize, 85);
    assert.equal(c2.mismatchRecovered, true);
    assert.ok(c2.ticket1CombinedOdds >= 100);
    assert.equal(c2.poolCleared, true);

    // CYCLE 3: Football Weekend (150 fixtures across 30 leagues -> hard 100-fixture master pool cap!), target 200
    const c3Comps = Array.from({ length: 30 }, (_, i) => ({ country: `C3_${i}`, league: `Cycle3 League ${i + 1}`, prefix: `C3L${i + 1}` }));
    const c3 = await runIsolatedCycle({
      workerModule, kv, poolStore,
      cycleName: 'Cycle 3 (Football Weekend, 150 Fixtures -> 100-Cap Master Pool, Target 200)',
      jobId: 'e2e_cycle_3',
      request: { sports: ['football'], scope: 'weekend', target: 200, appInitiated: true, isTestRun: true },
      rawFixtures: makeFootballFixtures({ count: 150, competitions: c3Comps, baseId: 73000, baseTs: Date.UTC(2026, 11, 5, 13, 0, 0), includeWeakCount: 10 }),
      nowMs,
    });
    assert.equal(c3.masterPoolSize, 100, 'Weekend pool with 140 qualified must be strictly capped at 100');
    assert.ok(c3.ticket1CombinedOdds >= 200);
    assert.equal(c3.poolCleared, true);

    // CYCLE 4: Multi-sport (Basketball + Tennis + Baseball + Hockey + Football), target 30
    const c4Comps = Array.from({ length: 4 }, (_, i) => ({ country: `C4_${i}`, league: `Cycle4 Foot League ${i + 1}`, prefix: `C4F${i + 1}` }));
    const c4Foot = makeFootballFixtures({ count: 12, competitions: c4Comps, baseId: 74000, baseTs: nowMs + 4 * 3600000 });
    const c4Other = [
      {
        key: 'basketball:74101', matchId: 74101, sport: 'basketball', country: 'USA', league: 'NBA',
        home: 'Miami Heat', away: 'Chicago Bulls', ts: nowMs + 5 * 3600000, msportOrder: 1,
        stats: { available: true, status: 'complete', homeForm: 'WWWLW', awayForm: 'LLWLL', probs: { H: 0.68, X: 0, A: 0.32 }, goals: { hFor: 112, hAg: 101, aFor: 103, aAg: 113 } },
        markets: [{ i: 0, title: 'Winner (incl. overtime)', label: 'Miami Heat', odds: 1.52, marketId: 'bb1', outcomeId: 'bo1' }],
      },
      {
        key: 'tennis:74102', matchId: 74102, sport: 'tennis', country: 'ATP', league: 'ATP Tour',
        home: 'Jannik Sinner', away: 'Alexander Zverev', ts: nowMs + 6 * 3600000, msportOrder: 2,
        stats: { available: true, status: 'complete', homeForm: 'WWWWW', awayForm: 'WWLLW', probs: { H: 0.70, X: 0, A: 0.30 } },
        markets: [{ i: 0, title: 'Match Winner', label: 'Jannik Sinner', odds: 1.48, marketId: 'tn1', outcomeId: 'to1' }],
      },
      {
        key: 'baseball:74103', matchId: 74103, sport: 'baseball', country: 'USA', league: 'MLB',
        home: 'Los Angeles Dodgers', away: 'San Diego Padres', ts: nowMs + 7 * 3600000, msportOrder: 3,
        stats: { available: true, status: 'complete', homeForm: 'WWWWW', awayForm: 'LWLWL', probs: { H: 0.65, X: 0, A: 0.35 }, goals: { hFor: 5.5, hAg: 3.4, aFor: 4.0, aAg: 4.8 } },
        markets: [{ i: 0, title: 'Winner (incl. extra innings)', label: 'Los Angeles Dodgers', odds: 1.56, marketId: 'bs1', outcomeId: 'bso1' }],
      },
      {
        key: 'hockey:74104', matchId: 74104, sport: 'hockey', country: 'USA', league: 'NHL',
        home: 'Edmonton Oilers', away: 'Calgary Flames', ts: nowMs + 8 * 3600000, msportOrder: 4,
        stats: { available: true, status: 'complete', homeForm: 'WWWLW', awayForm: 'LLLLW', probs: { H: 0.60, X: 0.21, A: 0.19 }, goals: { hFor: 3.7, hAg: 2.3, aFor: 2.3, aAg: 3.4 } },
        markets: [{ i: 0, title: 'Winner (incl. overtime and penalties)', label: 'Edmonton Oilers', odds: 1.45, marketId: 'hk1', outcomeId: 'hko1' }],
      },
    ];
    const c4 = await runIsolatedCycle({
      workerModule, kv, poolStore,
      cycleName: 'Cycle 4 (Multi-Sport Basketball+Tennis+Baseball+Hockey+Football, Target 30)',
      jobId: 'e2e_cycle_4',
      request: { sports: ['football', 'basketball', 'tennis', 'baseball', 'hockey'], scope: 'today', target: 30, appInitiated: true, isTestRun: true },
      rawFixtures: [...c4Other, ...c4Foot],
      nowMs,
    });
    assert.equal(c4.masterPoolSize, 16);
    assert.ok(c4.ticket1CombinedOdds >= 30);
    assert.equal(c4.poolCleared, true);

    console.log('E2E_FOUR_CYCLES_REPORT=' + JSON.stringify([c1, c2, c3, c4]));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
