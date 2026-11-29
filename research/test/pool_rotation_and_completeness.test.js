'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dates = require('../lib/dates');
const poolLedger = require('../lib/pool_ledger');
const tk = require('../lib/ticket');
const run = require('../run');
const cfClient = require('../lib/cloudflare_client');
const approvedMarkets = require('../lib/approved_markets');
const bk = require('../lib/book');

function makeCandidate(idx, opts = {}) {
  const sport = opts.sport || 'football';
  const fid = opts.fixtureId != null ? opts.fixtureId : (10000 + idx);
  const home = opts.home || `TeamA_${idx}`;
  const away = opts.away || `TeamB_${idx}`;
  return {
    evKey: `${sport}:${fid}:${idx}`,
    fixtureId: fid,
    sport,
    home,
    away,
    league: opts.league || 'Premier League',
    country: opts.country || 'England',
    ts: opts.ts || (Date.now() + 3600000),
    url: `https://www.bangbet.com/ug-m/match/${fid}`,
    market: opts.market || 'Double Chance',
    outcome: opts.outcome || '1X',
    approvedMarketId: opts.approvedMarketId || 'double_chance',
    approvedMarketName: 'Double Chance',
    canonicalOutcome: opts.canonicalOutcome || '1X',
    odds: opts.odds || 1.45,
    p: opts.p || 0.78,
    score: opts.score != null ? opts.score : (0.95 - idx * 0.002),
    confidenceScore: 0.85,
  };
}

test('Research limits: Today = 100 scope / 50 shortlist; Multi-day (2+, Weekend, 7d, 30d, Custom) = 200 scope / 100 shortlist', () => {
  const nowMs = Date.UTC(2026, 10, 29, 10, 0, 0); // 2026-11-29 13:00 Kampala (Sunday)
  const todayScope = dates.resolveDateScope({ scope: 'today' }, nowMs);
  const todayLimits = dates.getPoolLimitsForScope(todayScope);
  assert.equal(todayLimits.multiDay, false);
  assert.equal(todayLimits.discoveryCap, 200);
  assert.equal(todayLimits.researchScopeLimit, 100);
  assert.equal(todayLimits.initialShortlistLimit, 50);

  const tomScope = dates.resolveDateScope({ scope: 'tomorrow' }, nowMs);
  assert.equal(dates.getPoolLimitsForScope(tomScope).researchScopeLimit, 100);
  assert.equal(dates.getPoolLimitsForScope(tomScope).initialShortlistLimit, 50);

  for (const req of [
    { scope: 'range', dateFrom: '2026-11-29', dateTo: '2026-11-30' }, // Today and tomorrow
    { scope: 'next3days' },
    { scope: 'weekend' },
    { scope: 'next7days' },
    { scope: 'next30days' },
    { scope: 'range', dateFrom: '2026-12-01', dateTo: '2026-12-05' }, // Custom range
  ]) {
    const ds = dates.resolveDateScope(req, nowMs);
    const lim = dates.getPoolLimitsForScope(ds);
    assert.equal(lim.multiDay, true, `Expected multiDay for ${JSON.stringify(req)}`);
    assert.equal(lim.discoveryCap, 200);
    assert.equal(lim.researchScopeLimit, 200);
    assert.equal(lim.initialShortlistLimit, 100);
  }
});

test('Research completeness: Full 100-fixture Today scope and 200-fixture multi-day scope do NOT stop early at 50 usable fixtures', async () => {
  // Simulate 100 Today fixtures where 80 have usable stats -> must check ALL 100, NOT stop at 50!
  const todayEvents = Array.from({ length: 100 }, (_, i) => ({
    key: `fb_${i}`,
    home: `Home ${i}`,
    away: `Away ${i}`,
    statsStatus: 'pending',
    fixtureStatus: 'pending',
  }));
  const res100 = await run.runStatsCollectionPool(
    todayEvents,
    async (_w, ev, idx) => {
      if (idx < 80) {
        ev.stats = { available: true, status: 'complete', categories: { recentMatches: true } };
        ev.statsStatus = 'complete';
      } else {
        ev.stats = { available: false, status: 'no_stats_after_retry' };
        ev.statsStatus = 'no_stats_after_retry';
      }
    },
    { concurrency: 4, disableEarlyStop: true }
  );
  assert.equal(res100.checkedCount, 100);
  assert.equal(res100.usableCount, 80);
  assert.equal(res100.notCheckedEarlyStop, 0);
  assert.equal(res100.stopReason, 'pool_exhausted');

  // Simulate 200 multi-day fixtures where 160 have usable stats -> must check ALL 200!
  const multiEvents = Array.from({ length: 200 }, (_, i) => ({
    key: `multi_${i}`,
    home: `MHome ${i}`,
    away: `MAway ${i}`,
    statsStatus: 'pending',
    fixtureStatus: 'pending',
  }));
  const res200 = await run.runStatsCollectionPool(
    multiEvents,
    async (_w, ev, idx) => {
      if (idx < 160) {
        ev.stats = { available: true, status: 'complete', categories: { recentMatches: true } };
        ev.statsStatus = 'complete';
      } else {
        ev.stats = { available: false, status: 'no_stats_after_retry' };
        ev.statsStatus = 'no_stats_after_retry';
      }
    },
    { concurrency: 4, disableEarlyStop: true }
  );
  assert.equal(res200.checkedCount, 200);
  assert.equal(res200.usableCount, 160);
  assert.equal(res200.notCheckedEarlyStop, 0);
  assert.equal(res200.stopReason, 'pool_exhausted');
});

test('Cloudflare terminal callback retries transient failures and compacts intermediate heartbeats', async () => {
  const origUrl = process.env.CLOUDFLARE_WORKER_URL;
  const origTok = process.env.CLOUDFLARE_RUNNER_TOKEN;
  process.env.CLOUDFLARE_WORKER_URL = 'https://example.workers.dev';
  process.env.CLOUDFLARE_RUNNER_TOKEN = 'test_runner_tok';

  try {
    // Intermediate heartbeat omits bulky fixturesSummary
    const compactMid = cfClient.compactStateForCallback({
      status: 'running',
      fixturesSummary: Array.from({ length: 100 }, (_, i) => ({ fixtureId: i })),
      notes: Array.from({ length: 30 }, (_, i) => `note ${i}`),
    }, false);
    assert.equal(compactMid.fixturesSummary, undefined);
    assert.equal(compactMid.notes.length, 20);

    // Terminal callback retries 503 twice then succeeds on attempt 3
    let calls = 0;
    const res = await cfClient.reportProgress('job_retry_test', { status: 'done', booking: { ok: true, code: 'ABC123' } }, {
      isTerminal: true,
      maxAttempts: 4,
      backoffBaseMs: 10,
      fetch: async () => {
        calls++;
        if (calls < 3) return { ok: false, status: 503, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ ok: true, status: 'done', coordinatorVerifiedCompletion: true }) };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.delivered, true);
    assert.equal(res.attempts, 3);
    assert.equal(calls, 3);
  } finally {
    if (origUrl == null) delete process.env.CLOUDFLARE_WORKER_URL; else process.env.CLOUDFLARE_WORKER_URL = origUrl;
    if (origTok == null) delete process.env.CLOUDFLARE_RUNNER_TOKEN; else process.env.CLOUDFLARE_RUNNER_TOKEN = origTok;
  }
});

test('Pool identity separates sports/date ranges, reuses same pool across different target odds, and versions fresh pools cleanly', () => {
  const nowMs = Date.UTC(2026, 10, 29, 10, 0, 0);
  const dsToday = dates.resolveDateScope({ scope: 'today' }, nowMs);
  const dsTomorrow = dates.resolveDateScope({ scope: 'tomorrow' }, nowMs);

  const p1 = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today', target: 100 }, dsToday, 1);
  const p2 = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today', target: 15 }, dsToday, 1);
  assert.equal(p1.poolId, p2.poolId, 'Different target odds must reuse the same pool');

  const pFresh = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today', target: 100 }, dsToday, 2);
  assert.notEqual(p1.poolId, pFresh.poolId, 'Fresh pool increments version');
  assert.equal(p1.baseKey, pFresh.baseKey);

  const pTom = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'tomorrow' }, dsTomorrow, 1);
  assert.notEqual(p1.baseKey, pTom.baseKey, 'Different dates must not mix');

  const pBasket = poolLedger.computePoolIdentity({ sports: ['basketball'], scope: 'today' }, dsToday, 1);
  const pMulti = poolLedger.computePoolIdentity({ sports: ['football', 'basketball'], scope: 'today' }, dsToday, 1);
  assert.notEqual(p1.baseKey, pBasket.baseKey, 'Football and Basketball must have independent pools');
  assert.notEqual(p1.baseKey, pMulti.baseKey, 'Multi-sport must have its own pool');
});

test('Consecutive distinct tickets (1st, 2nd, 3rd) never repeat fixtures, survive restart via FilePoolStore, and expand shortlist safely when exhausted', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'betrobot-pool-test-'));
  try {
    const store = new poolLedger.FilePoolStore(tmpDir);
    const nowMs = Date.UTC(2026, 10, 29, 10, 0, 0);
    const dsToday = dates.resolveDateScope({ scope: 'today' }, nowMs);
    const poolIdInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'today' }, dsToday, 1);

    // 70 qualifying fixtures from 100 Today scope -> 50 shortlist + 20 overflow
    const allCands = Array.from({ length: 70 }, (_, i) => makeCandidate(i + 1, { odds: 1.50, score: 0.95 - i * 0.002 }));
    const pool = poolLedger.buildRankedFixturePool({
      poolIdentity: poolIdInfo,
      qualifyingCandidates: allCands,
      nowMs,
    });
    assert.equal(pool.shortlistCount, 50);
    assert.equal(pool.overflowCount, 20);
    store.savePool(pool);

    const finalizedFixtures = new Set();

    // Generate 5 consecutive tickets (each ~12 legs @ 1.50 -> ~129.75 >= 100 target)
    // First 4 tickets use 48 of 50 shortlist fixtures; 5th ticket triggers safe shortlist expansion into overflow!
    let expandedTriggered = false;
    for (let tNum = 1; tNum <= 5; tNum++) {
      // Reload from disk every time to simulate app/runner restart!
      const reloadedStore = new poolLedger.FilePoolStore(tmpDir);
      const livePool = reloadedStore.getLatestPoolForRequest({ sports: ['football'], scope: 'today' }, dsToday);
      assert.ok(livePool);

      const slice = poolLedger.getAvailablePoolSlice(livePool, nowMs + tNum * 1000);
      let shortlistCands = slice.unusedShortlist.flatMap((f) => f.bestCandidates);
      const overflowCands = slice.unusedOverflow.flatMap((f) => f.bestCandidates);

      let built = tk.build(shortlistCands, {
        target: 100,
        excludedFixtureKeys: slice.usedFixtureKeys,
        strictDistinctFixtures: true,
      });

      if (!built.bookable && overflowCands.length > 0) {
        const exp = poolLedger.expandShortlist(livePool, 0, nowMs + tNum * 1000);
        assert.equal(exp.expanded, true);
        expandedTriggered = true;
        built = tk.build([...shortlistCands, ...overflowCands], {
          target: 100,
          excludedFixtureKeys: slice.usedFixtureKeys,
          strictDistinctFixtures: true,
        });
      }

      assert.equal(built.bookable, true, `Ticket ${tNum} should be bookable`);
      assert.ok(built.total >= 100, `Ticket ${tNum} odds ${built.total} >= 100`);

      const legKeys = built.legs.map((l) => poolLedger.normalizeFixtureIdentity(l).fixtureKey);
      for (const k of legKeys) {
        assert.equal(finalizedFixtures.has(k), false, `Fixture ${k} MUST NOT repeat in Ticket ${tNum}!`);
      }

      // Reserve -> Finalize
      const jobId = `ticket_${tNum}`;
      const rsv = poolLedger.reserveFixturesForJob(livePool, jobId, legKeys, nowMs + tNum * 1000);
      assert.equal(rsv.ok, true);

      // Concurrent reservation of same fixture by another job MUST fail!
      const conflict = poolLedger.reserveFixturesForJob(livePool, 'concurrent_other', [legKeys[0]], nowMs + tNum * 1000);
      assert.equal(conflict.ok, false);
      assert.equal(conflict.conflicts.length, 1);

      const fin = poolLedger.finalizeTicketAllocation(livePool, {
        ticketId: jobId,
        bookingCode: `CODE${tNum}`,
        combinedOdds: built.total,
        targetOdds: 100,
        legs: built.legs,
        nowMs: nowMs + tNum * 1000,
      });
      assert.equal(fin.ok, true);
      // Idempotent retry must succeed without duplicating
      const finRetry = poolLedger.finalizeTicketAllocation(livePool, {
        ticketId: jobId,
        bookingCode: `CODE${tNum}`,
        combinedOdds: built.total,
        targetOdds: 100,
        legs: built.legs,
        nowMs: nowMs + tNum * 1000,
      });
      assert.equal(finRetry.ok, true);
      assert.equal(finRetry.alreadyFinalized, true);

      for (const k of legKeys) finalizedFixtures.add(k);
      reloadedStore.savePool(livePool);
    }

    assert.equal(expandedTriggered, true, 'Today shortlist (50) must safely expand into overflow (51..70) when exhausted');
    assert.equal(finalizedFixtures.size, 60, '5 tickets x 12 legs = 60 completely distinct fixtures');

    // Ticket 6 only has 10 unused fixtures left (1.50^10 = 57.66 < 100) -> pool exhausted!
    const finalPool = store.getLatestPoolForRequest({ sports: ['football'], scope: 'today' }, dsToday);
    const remSlice = poolLedger.getAvailablePoolSlice(finalPool, nowMs + 10000);
    assert.equal(remSlice.unusedTotalCount, 10);
    const t6 = tk.build(remSlice.unusedShortlist.flatMap((f) => f.bestCandidates), {
      target: 100,
      excludedFixtureKeys: remSlice.usedFixtureKeys,
      strictDistinctFixtures: true,
    });
    assert.equal(t6.bookable, false, 'Must not repeat finalized fixtures when remaining pool cannot reach target');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Failed/cancelled ticket releases reservations and expired reservations recover automatically without consuming fixtures', () => {
  const nowMs = Date.UTC(2026, 10, 29, 10, 0, 0);
  const ds = dates.resolveDateScope({ scope: 'next7days' }, nowMs);
  const idInfo = poolLedger.computePoolIdentity({ sports: ['football'], scope: 'next7days' }, ds, 1);
  // Multi-day pool: 130 fixtures -> 100 shortlist + 30 overflow
  const cands = Array.from({ length: 130 }, (_, i) => makeCandidate(i + 1, { odds: 1.50 }));
  const pool = poolLedger.buildRankedFixturePool({ poolIdentity: idInfo, qualifyingCandidates: cands, nowMs });
  assert.equal(pool.shortlistCount, 100);
  assert.equal(pool.overflowCount, 30);

  // Reserve 5 fixtures for a job that fails -> release returns all 5 to available
  const keys = pool.fixtures.slice(0, 5).map((f) => f.fixtureKey);
  const r1 = poolLedger.reserveFixturesForJob(pool, 'failed_job', keys, nowMs, 60000);
  assert.equal(r1.ok, true);
  assert.equal(poolLedger.getAvailablePoolSlice(pool, nowMs + 1000).reservedCount, 5);

  poolLedger.releaseJobReservation(pool, 'failed_job', nowMs + 2000);
  const afterRelease = poolLedger.getAvailablePoolSlice(pool, nowMs + 2000);
  assert.equal(afterRelease.reservedCount, 0);
  assert.equal(afterRelease.usedCount, 0);
  assert.equal(afterRelease.unusedShortlist.length, 100);

  // Reserve for a crashed job whose reservation expires -> auto-recovered after TTL
  const r2 = poolLedger.reserveFixturesForJob(pool, 'crashed_job', keys, nowMs + 3000, 60000);
  assert.equal(r2.ok, true);
  const afterExpiry = poolLedger.getAvailablePoolSlice(pool, nowMs + 70000);
  assert.equal(afterExpiry.reservedCount, 0);
  assert.equal(afterExpiry.unusedShortlist.length, 100);
});

test('Ticket integrity protections remain enforced: prohibited markets, negative handicaps, and partial slip rejection', () => {
  // Prohibited negative handicap must be rejected
  assert.equal(approvedMarkets.matchApprovedMarket('Asian Handicap', 'Away -0.5', { home: 'Arsenal', away: 'Chelsea' }).approved, false);
  assert.equal(approvedMarkets.matchApprovedMarket('Asian Handicap', 'Home +0.5', { home: 'Arsenal', away: 'Chelsea' }).approved, true);
  assert.equal(approvedMarkets.matchApprovedMarket('Correct Score', '2-1', { home: 'Arsenal', away: 'Chelsea' }).approved, false);

  // Reconciliation catches missing leg / target odds drop
  const intended = [
    { home: 'Arsenal', away: 'Chelsea', market: 'Double Chance', outcome: '1X', approvedMarketId: 'double_chance', canonicalOutcome: '1X', odds: 2.0 },
    { home: 'Liverpool', away: 'Everton', market: 'Double Chance', outcome: '1X', approvedMarketId: 'double_chance', canonicalOutcome: '1X', odds: 2.0 },
  ];
  const reconMissing = bk.reconcileTicketIntegrity(intended, {
    verifiedCount: 1,
    verifiedLegs: [{ home: 'Arsenal', away: 'Chelsea', outcome: '1X' }],
    missingLegs: [{ home: 'Liverpool', away: 'Everton', outcome: '1X' }],
    liveOdds: 2.0,
  }, { targetOdds: 4.0 });
  assert.equal(reconMissing.ok, false);
});
