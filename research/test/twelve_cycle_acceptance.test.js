'use strict';
// =============================================================================
// PHASES 6 & 7 — 12-CYCLE LARGE-TICKET ACCEPTANCE & FAILURE-INJECTION SUITE
// =============================================================================
// Runs 12 independent large-ticket end-to-end cycles (10–20 legs, targets
// 20/50/100/200) plus all Phase 7 failure-injection tests in isolated storage
// with zero production mutation. All booking codes are explicitly SIMULATED.
// =============================================================================

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvedMarkets = require('../lib/approved_markets');
const analyze = require('../lib/analyze');
const leaguePriority = require('../lib/league_priority');
const poolLedger = require('../lib/pool_ledger');
const dates = require('../lib/dates');
const book = require('../lib/book');
const exMod = require('../lib/extract');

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

const RICH_COMPETITIONS = [
  { league: 'Premier League', country: 'England', prefix: 'Eng' },
  { league: 'La Liga', country: 'Spain', prefix: 'Esp' },
  { league: 'Serie A', country: 'Italy', prefix: 'Ita' },
  { league: 'Bundesliga', country: 'Germany', prefix: 'Ger' },
  { league: 'Ligue 1', country: 'France', prefix: 'Fra' },
  { league: 'Eredivisie', country: 'Netherlands', prefix: 'Ned' },
  { league: 'Primeira Liga', country: 'Portugal', prefix: 'Por' },
  { league: 'Championship', country: 'England', prefix: 'Chp' },
  { league: 'Super Lig', country: 'Turkey', prefix: 'Tur' },
  { league: 'Belgian Pro League', country: 'Belgium', prefix: 'Bel' },
  { league: 'Scottish Premiership', country: 'Scotland', prefix: 'Sco' },
  { league: 'Austrian Bundesliga', country: 'Austria', prefix: 'Aut' },
  { league: 'Swiss Super League', country: 'Switzerland', prefix: 'Sui' },
  { league: 'Danish Superliga', country: 'Denmark', prefix: 'Den' },
  { league: 'Norwegian Eliteserien', country: 'Norway', prefix: 'Nor' },
  { league: 'Swedish Allsvenskan', country: 'Sweden', prefix: 'Swe' },
  { league: 'Greek Super League', country: 'Greece', prefix: 'Gre' },
  { league: 'Czech First League', country: 'Czech Republic', prefix: 'Cze' },
  { league: 'Polish Ekstraklasa', country: 'Poland', prefix: 'Pol' },
  { league: 'Croatian HNL', country: 'Croatia', prefix: 'Cro' },
  { league: 'Liga MX', country: 'Mexico', prefix: 'Mex' },
  { league: 'Brasileirao Serie A', country: 'Brazil', prefix: 'Bra' },
  { league: 'Primera Division', country: 'Argentina', prefix: 'Arg' },
  { league: 'J1 League', country: 'Japan', prefix: 'Jpn' },
  { league: 'K League 1', country: 'South Korea', prefix: 'Kor' },
  { league: 'A-League Men', country: 'Australia', prefix: 'Aus' },
  { league: 'MLS', country: 'USA', prefix: 'Usa' },
  { league: 'Copa del Rey', country: 'Spain', prefix: 'Cdr' },
  { league: 'FA Cup', country: 'England', prefix: 'Fac' },
  { league: 'DFB Pokal', country: 'Germany', prefix: 'Dfb' },
];

function makeRichStats(fid, idx) {
  return {
    available: true,
    status: 'complete',
    source: 'msport-ordinary-h2h',
    retrievedAt: new Date(Date.UTC(2026, 11, 3, 0, 0, 0)).toISOString(),
    retrievedAtMs: Date.UTC(2026, 11, 3, 0, 0, 0),
    fixtureId: fid,
    homeForm: 'WWWWW',
    awayForm: 'LLLLD',
    probs: { H: 0.72, X: 0.17, A: 0.11 },
    goals: {
      hFor: 2.45 + (idx % 3) * 0.12,
      hAg: 0.45,
      aFor: 0.55,
      aAg: 2.05,
      p1HFor: 1.15,
      p1HAg: 0.20,
      p1AFor: 0.22,
      p1AAg: 0.95,
      p2HFor: 1.30,
      p2HAg: 0.25,
      p2AFor: 0.33,
      p2AAg: 1.10,
    },
    advancedStats: {
      home: { matches: 10, cornersAvg: 7.4 },
      away: { matches: 10, cornersAvg: 3.6 },
    },
    avg: { corners: 11.0 },
    h2h: { n: 6, H: 5, X: 1, A: 0, avgGoals: 2.9, bttsPct: 40, over15Pct: 88, over25Pct: 68 },
    pct: [],
  };
}

function makeCycleFixtures({ count, baseId, baseTs, marketBuilder, includeProhibited = true, customFirstFixture = null }) {
  const events = [];
  for (let i = 0; i < count; i++) {
    const comp = RICH_COMPETITIONS[i % RICH_COMPETITIONS.length];
    const fid = baseId + i;
    const home = (i === 0 && customFirstFixture && customFirstFixture.home) ? customFirstFixture.home : `${comp.prefix} Club ${i + 1}`;
    const away = (i === 0 && customFirstFixture && customFirstFixture.away) ? customFirstFixture.away : `${comp.prefix} Rival ${i + 1}`;
    const markets = marketBuilder({ home, away, fid, idx: i });
    if (includeProhibited) {
      markets.push(
        { i: 90, title: 'Asian Handicap', label: `${home} +0.5`, odds: 1.18 },
        { i: 91, title: 'Asian Handicap', label: `${away} -0.5`, odds: 2.25 },
        { i: 92, title: 'Handicap', label: 'home 2:0', odds: 1.22 },
        { i: 93, title: 'To score in both halves', label: 'No', odds: 1.25 }, // generic team-less trap!
        { i: 94, title: 'Halftime/Fulltime', label: '1/1', odds: 2.10 }
      );
    }
    events.push({
      key: `football:${fid}`,
      matchId: fid,
      sport: 'football',
      home,
      away,
      league: comp.league,
      country: comp.country,
      ts: baseTs + (i + 1) * 900000,
      url: `https://www.bangbet.com/ug-m/sport/Football/match?matchId=sr%3Amatch%3A${fid}`,
      msportOrder: i,
      stats: makeRichStats(fid, i),
      markets,
    });
  }
  return events;
}

// Simulates realistic BangBet slip verification + independent code check (explicitly SIMULATED)
function simulateBookmakerSubmission(legs, opts = {}) {
  const t0 = Date.now();
  const droppedIndices = new Set(opts.dropLegIndices || []);
  const oddsDriftFactor = opts.oddsDriftFactor || 1.0;
  const submittedLegs = [];
  let actualOdds = 1.0;

  for (let i = 0; i < legs.length; i++) {
    const leg = legs[i];
    const strict = approvedMarkets.validateFootballLegStrict(leg);
    if (!strict.valid) {
      return {
        ok: false,
        code: '',
        submittedCount: submittedLegs.length,
        acceptedCount: submittedLegs.length,
        verifiedCount: 0,
        actualOdds: 0,
        why: `Rejected at submission boundary: ${strict.reason}`,
        durationMs: Date.now() - t0,
      };
    }
    const liveOdds = Math.round(leg.odds * oddsDriftFactor * 100) / 100;
    if (!droppedIndices.has(i)) {
      submittedLegs.push({ ...leg, odds: liveOdds });
      actualOdds *= liveOdds;
    }
  }

  const slipLines = submittedLegs.map((l) =>
    `${l.home} vs ${l.away} ${l.resolvedMarketLabel || l.market} ${l.outcome} ${l.odds.toFixed(2)}`
  );
  const slipText = `Betslip ${submittedLegs.length}\n${slipLines.join('\n')}\nTotal Odds: ${actualOdds.toFixed(2)}`;
  const verify = book.verifySlipText(slipText, legs);
  const countMatches = submittedLegs.length === legs.length;
  if (!verify.ok || !countMatches) {
    return {
      ok: false,
      code: '',
      submittedCount: legs.length,
      acceptedCount: submittedLegs.length,
      verifiedCount: verify.verified.length,
      missing: verify.missing,
      mismatches: verify.mismatches,
      actualOdds: Math.round(actualOdds * 100) / 100,
      why: `Betslip mismatch: ${verify.verified.length}/${legs.length} verified`,
      durationMs: Date.now() - t0,
    };
  }
  const simCode = `SIM${String(opts.cycleNum || 0).padStart(2, '0')}OK`;
  return {
    ok: true,
    code: simCode,
    codeLabel: `${simCode} (SIMULATED)`,
    submittedCount: legs.length,
    acceptedCount: submittedLegs.length,
    verifiedCount: verify.verified.length,
    actualOdds: Math.round(actualOdds * 100) / 100,
    independentCheckOk: true,
    durationMs: Date.now() - t0,
  };
}

test('Phase 6: 12 independent large-ticket end-to-end acceptance cycles (10–20 legs, targets 20/50/100/200)', async () => {
  const workerModule = await import('../../cloudflare/src/worker.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'betrobot-12cycles-'));
  const baseTs = Date.UTC(2026, 11, 3, 12, 0, 0);
  const nowMs = Date.UTC(2026, 11, 3, 6, 0, 0);
  const reports = [];

  try {
    const cycleSpecs = [
      {
        cycleNum: 1,
        name: 'Cycle 1: Football Multi-Leg (Target 20)',
        target: 20,
        fixtureCount: 45,
        marketBuilder: ({ fid, idx }) => [
          { i: 0, title: 'Double chance', label: '1X', odds: 1.28 + (idx % 3) * 0.03, marketId: `m2_${fid}`, outcomeId: `o2_${fid}` },
          { i: 1, title: 'Total', label: 'Over 1.5', odds: 1.32, marketId: `m5_${fid}`, outcomeId: `o5_${fid}` },
        ],
      },
      {
        cycleNum: 2,
        name: 'Cycle 2: Diverse Approved Football Markets (Target 50)',
        target: 50,
        fixtureCount: 55,
        marketBuilder: ({ home, away, fid, idx }) => {
          const pick = idx % 6;
          if (pick === 0) return [{ i: 0, title: '1X2', label: '1', odds: 1.42, marketId: `m1_${fid}`, outcomeId: `o1_${fid}` }];
          if (pick === 1) return [{ i: 0, title: 'Draw no bet', label: home, odds: 1.28, marketId: `m3_${fid}`, outcomeId: `o3_${fid}` }];
          if (pick === 2) return [{ i: 0, title: '1x2 (1up)', label: 'Home', odds: 1.30, marketId: `m4_${fid}`, outcomeId: `o4_${fid}` }];
          if (pick === 3) return [{ i: 0, title: 'Both teams to score', label: 'No', odds: 1.48, marketId: `m6_${fid}`, outcomeId: `o6_${fid}` }];
          if (pick === 4) return [{ i: 0, title: `${home} total`, label: 'Over 0.5', odds: 1.28, marketId: `m7_${fid}`, outcomeId: `o7_${fid}` }];
          return [{ i: 0, title: `${away} to score in both halves`, label: 'No', odds: 1.26, marketId: `m12_${fid}`, outcomeId: `o12_${fid}` }];
        },
      },
      {
        cycleNum: 3,
        name: 'Cycle 3: First-Half Approved Markets (Target 50)',
        target: 50,
        fixtureCount: 50,
        marketBuilder: ({ home, fid, idx }) => {
          const pick = idx % 3;
          if (pick === 0) return [{ i: 0, title: '1st half - double chance', label: '1X', odds: 1.32, marketId: `m16_${fid}`, outcomeId: `o16_${fid}` }];
          if (pick === 1) return [{ i: 0, title: '1st half - total', label: 'Over 0.5', odds: 1.38, marketId: `m17_${fid}`, outcomeId: `o17_${fid}` }];
          return [{ i: 0, title: `1st half - ${home} total`, label: 'Over 0.5', odds: 1.46, marketId: `m19_${fid}`, outcomeId: `o19_${fid}` }];
        },
      },
      {
        cycleNum: 4,
        name: 'Cycle 4: Second-Half Approved Markets (Target 50)',
        target: 50,
        fixtureCount: 50,
        marketBuilder: ({ home, fid, idx }) => {
          const pick = idx % 3;
          if (pick === 0) return [{ i: 0, title: '2nd half - double chance', label: '1X', odds: 1.30, marketId: `m22_${fid}`, outcomeId: `o22_${fid}` }];
          if (pick === 1) return [{ i: 0, title: '2nd half - total', label: 'Over 0.5', odds: 1.36, marketId: `m23_${fid}`, outcomeId: `o23_${fid}` }];
          return [{ i: 0, title: `2nd half - ${home} total`, label: 'Over 0.5', odds: 1.42, marketId: `m25_${fid}`, outcomeId: `o25_${fid}` }];
        },
      },
      {
        cycleNum: 5,
        name: 'Cycle 5: Home & Away Team-Specific Markets incl. CD Coria vs Malaga CF (Target 100)',
        target: 100,
        fixtureCount: 60,
        customFirstFixture: { home: 'CD Coria', away: 'Malaga CF' },
        marketBuilder: ({ home, away, fid, idx }) => [
          { i: 0, title: `${idx % 2 === 0 ? away : home} to score in both halves`, label: 'No', odds: 1.36, marketId: `m11_${fid}`, outcomeId: `o11_${fid}` },
        ],
      },
      {
        cycleNum: 6,
        name: 'Cycle 6: Team Totals & Clean Sheets & Win to Nil (Target 100)',
        target: 100,
        fixtureCount: 60,
        marketBuilder: ({ home, away, fid, idx }) => {
          const pick = idx % 3;
          if (pick === 0) return [{ i: 0, title: `${home} total`, label: 'Over 1.5', odds: 1.44, marketId: `m7_${fid}`, outcomeId: `o7_${fid}` }];
          if (pick === 1) return [{ i: 0, title: `${home} clean sheet`, label: 'Yes', odds: 1.48, marketId: `m9_${fid}`, outcomeId: `o9_${fid}` }];
          return [{ i: 0, title: `${away} total`, label: 'Under 1.5', odds: 1.34, marketId: `m8_${fid}`, outcomeId: `o8_${fid}` }];
        },
      },
      {
        cycleNum: 7,
        name: 'Cycle 7: Corners Approved Markets (Target 50)',
        target: 50,
        fixtureCount: 50,
        marketBuilder: ({ home, fid, idx }) => {
          const pick = idx % 3;
          if (pick === 0) return [{ i: 0, title: 'Total corners', label: 'Over 8.5', odds: 1.38, marketId: `m27_${fid}`, outcomeId: `o27_${fid}` }];
          if (pick === 1) return [{ i: 0, title: 'Corner 1x2', label: '1', odds: 1.40, marketId: `m28_${fid}`, outcomeId: `o28_${fid}` }];
          return [{ i: 0, title: `${home} total corners`, label: 'Over 4.5', odds: 1.42, marketId: `m29_${fid}`, outcomeId: `o29_${fid}` }];
        },
      },
      {
        cycleNum: 8,
        name: 'Cycle 8: High Target Odds 200 with 150 Discovered -> 100-Cap Pool (18+ legs)',
        target: 200,
        fixtureCount: 150,
        marketBuilder: ({ fid, idx }) => [
          { i: 0, title: 'Double chance', label: '1X', odds: 1.35 + (idx % 3) * 0.02, marketId: `m2_${fid}`, outcomeId: `o2_${fid}` },
        ],
      },
      {
        cycleNum: 9,
        name: 'Cycle 9: Live Odds Refresh Before Submission (Target 100)',
        target: 100,
        fixtureCount: 60,
        oddsDriftFactor: 1.03,
        marketBuilder: ({ fid }) => [
          { i: 0, title: 'Total', label: 'Over 1.5', odds: 1.36, marketId: `m5_${fid}`, outcomeId: `o5_${fid}` },
        ],
      },
      {
        cycleNum: 10,
        name: 'Cycle 10: Deliberately Missing Leg (Real Jaen CF vs Valencia CF) -> Fail Safe & Rollback',
        target: 100,
        fixtureCount: 60,
        customFirstFixture: { home: 'Real Jaen CF', away: 'Valencia CF' },
        deliberateMissingLegIndex: 0,
        marketBuilder: ({ fid }) => [
          { i: 0, title: 'Double chance', label: '1X', odds: 1.36, marketId: `m2_${fid}`, outcomeId: `o2_${fid}` },
        ],
      },
      {
        cycleNum: 11,
        name: 'Cycle 11: Deliberately Rejected Prohibited Markets & Generic Labels Filtered Out (Target 100)',
        target: 100,
        fixtureCount: 60,
        marketBuilder: ({ home, fid }) => [
          { i: 0, title: 'Asian Handicap', label: `${home} +0.5`, odds: 1.40 },
          { i: 1, title: 'Asian Handicap', label: `${home} -0.5`, odds: 1.60 },
          { i: 2, title: 'Handicap', label: 'home 2:0', odds: 1.25 },
          { i: 3, title: 'To score in both halves', label: 'No', odds: 1.35 },
          { i: 4, title: `${home} total`, label: 'Over 0.5', odds: 1.40, marketId: `m7_${fid}`, outcomeId: `o7_${fid}` },
        ],
      },
      {
        cycleNum: 12,
        name: 'Cycle 12: Complete Recovery (Unavailable Leg Replaced + Full Slip & Code Verification, Target 100)',
        target: 100,
        fixtureCount: 65,
        simulateUnavailableFirstCand: true,
        marketBuilder: ({ home, fid }) => [
          { i: 0, title: `${home} total`, label: 'Over 0.5', odds: 1.38, marketId: `m7_${fid}`, outcomeId: `o7_${fid}` },
        ],
      },
    ];

    for (const spec of cycleSpecs) {
      const cycleT0 = Date.now();
      const kv = new IsolatedMemoryKV();
      const poolStore = new poolLedger.FilePoolStore(path.join(tmpDir, `c${spec.cycleNum}`));
      const env = {
        BETBRAIN_JOBS: kv,
        CLIENT_AUTH_TOKEN: 'isolated-client',
        RUNNER_CALLBACK_TOKEN: 'isolated-runner',
        GITHUB_DISPATCH_TOKEN: 'isolated-gh',
        GITHUB_OWNER: 'test-owner',
        GITHUB_REPO: 'test-repo',
      };
      const req = { sports: ['football'], scope: 'today', target: spec.target, appInitiated: true, isTestRun: true };
      const ds = dates.resolveDateScope(req, nowMs);

      const rawFixtures = makeCycleFixtures({
        count: spec.fixtureCount,
        baseId: 800000 + spec.cycleNum * 1000,
        baseTs,
        marketBuilder: spec.marketBuilder,
        customFirstFixture: spec.customFirstFixture || null,
      });

      const div = leaguePriority.selectDiversifiedFixturesByCompetition(rawFixtures, {
        maxPerCompetition: 5,
        targetPoolCapacity: 100,
        maxResearchQueue: 220,
      });

      let rejectedUnapproved = 0;
      const qualifyingCandidates = [];
      for (const ev of div.selected) {
        const cands = analyze.candidates(ev, req);
        if (ev.marketDiscoveryReport) rejectedUnapproved += ev.marketDiscoveryReport.rejectedUnapprovedCount || 0;
        const minP = analyze.CFG.minProb.football || 0.5;
        for (const c of cands) {
          assert.equal(approvedMarkets.isProhibitedHandicapText(c.market, c.outcome), false, `${spec.name}: handicap leaked`);
          assert.equal(c.hcp, undefined);
          assert.equal(c.handicap, undefined);
          if (c.p >= minP && c.odds >= analyze.CFG.minOdds && c.odds < analyze.CFG.maxOdds) {
            qualifyingCandidates.push(c);
          }
        }
      }

      const idInfo = poolLedger.computePoolIdentity(req, ds, 1);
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
      assert.ok(pool.fixtures.length <= 100);
      if (spec.fixtureCount >= 120) assert.equal(pool.fixtures.length, 100, '150 fixtures must cap master pool at 100');
      poolStore.savePool(pool);

      const jobId = `job_c${spec.cycleNum}`;
      let recoveryAttempts = 0;
      const seq = await poolLedger.selectSequentialTicketFromPool(pool, {
        jobId,
        targetOdds: spec.target,
        nowMs,
        verifyCandidateLive: async (cand, idx) => {
          if (spec.simulateUnavailableFirstCand && idx === 0) {
            recoveryAttempts++;
            return { ok: false, available: false, reason: 'suspended_on_bangbet' };
          }
          if (spec.oddsDriftFactor && spec.oddsDriftFactor !== 1.0) {
            return { ok: true, available: true, odds: Math.round(cand.odds * spec.oddsDriftFactor * 100) / 100 };
          }
          return { ok: true, available: true, odds: cand.odds };
        },
      });
      assert.equal(seq.ok, true, `${spec.name}: sequential ticket selection must succeed`);
      assert.ok(seq.legs.length >= 10, `${spec.name}: expected >= 10 legs, got ${seq.legs.length}`);

      // Verify ZERO handicaps & explicit team identity on EVERY leg
      for (const leg of seq.legs) {
        const strict = approvedMarkets.validateFootballLegStrict(leg);
        assert.equal(strict.valid, true, `${spec.name}: leg failed strict check: ${strict.reason}`);
        const def = approvedMarkets.getApprovedMarket(leg.approvedMarketId);
        if (def && def.teamSpecific) {
          assert.ok(leg.selectedTeam && (leg.market.includes(leg.selectedTeam) || (leg.resolvedMarketLabel || '').includes(leg.selectedTeam)),
            `${spec.name}: team-specific leg must explicitly name team, got "${leg.market}"`);
        }
      }

      if (spec.deliberateMissingLegIndex != null) {
        // Cycle 10: simulate 1 missing leg on betslip -> MUST FAIL SAFE, emit NO booking code, release reservation!
        const failedSub = simulateBookmakerSubmission(seq.legs, { cycleNum: spec.cycleNum, dropLegIndices: [spec.deliberateMissingLegIndex] });
        assert.equal(failedSub.ok, false, 'Cycle 10: missing leg must fail slip verification');
        assert.equal(failedSub.code, '', 'Cycle 10: must NOT emit a booking code when 1 leg is missing');
        assert.equal(failedSub.verifiedCount, seq.legs.length - 1);
        const rel = poolLedger.releaseJobReservation(pool, jobId, nowMs);
        assert.ok(rel.releasedCount >= seq.legs.length);
        // Verify Worker also rejects partial submission
        const workerReject = workerModule.verifyRunnerCompletion('done', {
          request: { target: spec.target },
          ticket: { legs: seq.legs, total: seq.totalOdds },
          booking: { ok: true, code: 'FAKE', added: seq.legs.length - 1, total: failedSub.actualOdds },
        });
        assert.equal(workerReject.verified, false);
        reports.push({
          cycle: spec.cycleNum,
          name: spec.name,
          env: 'isolated_simulated',
          discovered: rawFixtures.length,
          poolSize: pool.fixtures.length,
          rejectedUnapproved,
          intendedLegs: seq.legs.length,
          submittedLegs: seq.legs.length,
          acceptedLegs: failedSub.acceptedCount,
          verifiedLegs: failedSub.verifiedCount,
          intendedOdds: Math.round(seq.totalOdds * 100) / 100,
          actualOdds: failedSub.actualOdds,
          bookingCode: 'REJECTED_SAFE (missing leg)',
          recoveryAttempts,
          durationMs: Date.now() - cycleT0,
          result: 'PASS (missing leg caught & rolled back)',
        });
      } else {
        const sub = simulateBookmakerSubmission(seq.legs, { cycleNum: spec.cycleNum, oddsDriftFactor: 1.0 });
        assert.equal(sub.ok, true, `${spec.name}: booking submission failed: ${sub.why}`);
        assert.equal(sub.verifiedCount, seq.legs.length);
        assert.ok(sub.actualOdds + 1e-6 >= spec.target, `${spec.name}: actualOdds ${sub.actualOdds} < target ${spec.target}`);

        const workerCheck = workerModule.verifyRunnerCompletion('done', {
          request: { target: spec.target },
          ticket: { legs: seq.legs, total: sub.actualOdds },
          booking: { ok: true, code: sub.code, added: seq.legs.length, total: sub.actualOdds, codeVerifiedIndependently: true, reconciliation: { ok: true } },
        });
        assert.equal(workerCheck.verified, true, `${spec.name}: Worker verification failed: ${workerCheck.note}`);

        const fin = poolLedger.finalizeTicketAllocation(pool, {
          ticketId: jobId,
          bookingCode: sub.code,
          combinedOdds: sub.actualOdds,
          targetOdds: spec.target,
          legs: seq.legs,
          nowMs,
        });
        assert.equal(fin.ok, true);
        poolStore.savePool(pool);
        poolStore.clearActivePools();

        reports.push({
          cycle: spec.cycleNum,
          name: spec.name,
          env: 'isolated_simulated',
          discovered: rawFixtures.length,
          poolSize: pool.fixtures.length,
          rejectedUnapproved,
          intendedLegs: seq.legs.length,
          submittedLegs: sub.submittedCount,
          acceptedLegs: sub.acceptedCount,
          verifiedLegs: sub.verifiedCount,
          intendedOdds: Math.round(seq.totalOdds * 100) / 100,
          actualOdds: sub.actualOdds,
          bookingCode: sub.codeLabel,
          recoveryAttempts,
          durationMs: Date.now() - cycleT0,
          result: 'PASS',
        });
      }
    }

    assert.equal(reports.length, 12);
    console.log(`TWELVE_CYCLE_REPORT=${JSON.stringify(reports)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 7: Comprehensive Failure-Injection Tests across all boundaries (handicaps, team identity, period/line/outcome, slip/network/session)', async () => {
  const workerModule = await import('../../cloudflare/src/worker.js');
  const ev = { home: 'CD Coria', away: 'Malaga CF' };

  // 1) Handicaps rejected at matchApprovedMarket, validateFootballLegStrict, book.addLeg, book.verifySlipText, and Worker
  for (const [mkt, out] of [
    ['Asian Handicap', 'CD Coria +0.5'],
    ['Asian Handicap', 'Malaga CF -0.5'],
    ['Asian Handicap', 'CD Coria +1'],
    ['European Handicap', 'Home 2:0'],
    ['Handicap Result', 'Away -1'],
    ['Goal Handicap', 'CD Coria +1.5'],
  ]) {
    assert.equal(approvedMarkets.matchApprovedMarket(mkt, out, ev).approved, false, `must reject ${mkt}/${out}`);
    assert.equal(approvedMarkets.validateFootballLegStrict({ ...ev, sport: 'football', market: mkt, outcome: out }).valid, false);
    const wRej = workerModule.verifyRunnerCompletion('done', {
      request: { target: 2 },
      ticket: { legs: [{ ...ev, sport: 'football', market: mkt, outcome: out, odds: 2.1 }], total: 2.1 },
      booking: { ok: true, code: 'BAD1', added: 1, total: 2.1, codeVerifiedIndependently: true },
    });
    assert.equal(wRej.verified, false, `Worker must reject ${mkt}/${out}`);
  }

  // 2) Generic "To Score In Both Halves — No" & wrong team identity rejected at every boundary
  assert.equal(approvedMarkets.matchApprovedMarket('To score in both halves', 'No', ev).approved, false);
  assert.equal(
    approvedMarkets.validateFootballLegStrict({
      ...ev, sport: 'football', market: 'To Score In Both Halves', outcome: 'No', approvedMarketId: 'home_score_both_halves',
    }).valid,
    false
  );
  assert.equal(
    approvedMarkets.validateFootballLegStrict({
      ...ev, sport: 'football', market: 'Arsenal FC to score in both halves', outcome: 'No', approvedMarketId: 'home_score_both_halves', selectedTeam: 'Arsenal FC',
    }).valid,
    false
  );
  // Valid team-explicit CD Coria vs Malaga CF MUST pass and preserve team name
  const validHome = approvedMarkets.matchApprovedMarket('CD Coria to score in both halves', 'No', ev);
  const validAway = approvedMarkets.matchApprovedMarket('Malaga CF to score in both halves', 'No', ev);
  assert.equal(validHome.approved, true);
  assert.equal(validHome.approvedMarketId, 'home_score_both_halves');
  assert.equal(validHome.selectedTeam, 'CD Coria');
  assert.match(validHome.resolvedMarketLabel, /CD Coria/i);
  assert.equal(validAway.approved, true);
  assert.equal(validAway.approvedMarketId, 'away_score_both_halves');
  assert.equal(validAway.selectedTeam, 'Malaga CF');
  assert.match(validAway.resolvedMarketLabel, /Malaga CF/i);

  // 3) Wrong outcome, wrong period (1H vs 2H), wrong line (1.5 vs 2.5), missing selection, incomplete betslip
  const leg1H = { home: 'CD Coria', away: 'Malaga CF', market: '1st half - total', outcome: 'Over 1.5', period: '1h', line: 1.5, approvedMarketId: 'first_half_total' };
  assert.equal(book.verifySlipText('CD Coria vs Malaga CF 2nd half total Over 1.5', [leg1H]).ok, false, 'wrong period must fail');
  assert.equal(book.verifySlipText('CD Coria vs Malaga CF 1st half total Over 2.5', [leg1H]).ok, false, 'wrong line must fail');
  assert.equal(book.verifySlipText('CD Coria vs Malaga CF 1st half total Under 1.5', [leg1H]).ok, false, 'wrong outcome must fail');
  assert.equal(book.verifySlipText('CD Coria vs Malaga CF 1st half total Over 1.5', [leg1H]).ok, true);

  // 4) book.addLeg rejects prohibited handicap & generic team-less market BEFORE opening any browser page
  let opened = 0;
  const mockSite = { openEvent: async () => { opened++; return true; } };
  const badAdd1 = await book.addLeg(mockSite, {}, { ...ev, sport: 'football', market: 'Asian Handicap', outcome: 'CD Coria +0.5', approvedMarketId: 'double_chance', odds: 1.5 });
  assert.equal(badAdd1.ok, false);
  assert.equal(opened, 0, 'must reject handicap before opening match page');
  const badAdd2 = await book.addLeg(mockSite, {}, { ...ev, sport: 'football', market: 'To Score In Both Halves', outcome: 'No', approvedMarketId: 'home_score_both_halves', odds: 1.5 });
  assert.equal(badAdd2.ok, false);
  assert.equal(opened, 0, 'must reject generic team-specific market before opening match page');

  // 5) Network disconnection / browser error during book() aborts safely with empty booking code
  const origMarkets = exMod.markets;
  exMod.markets = async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); };
  try {
    const netFailRes = await book.book(
      { newPage: async () => ({ close: async () => {} }), openEvent: async () => true, shot: async () => {} },
      [{ ...ev, sport: 'football', market: 'Double Chance', outcome: '1X', approvedMarketId: 'double_chance', odds: 1.4, url: 'https://t/1' }],
      Date.now() + 60000
    );
    assert.equal(netFailRes.ok, false);
    assert.equal(netFailRes.code, '');
  } finally {
    exMod.markets = origMarkets;
  }

  // 6) Worker rejects generic team-specific leg even if booking code claims ok
  const workerGenericRej = workerModule.verifyRunnerCompletion('done', {
    request: { target: 2 },
    ticket: { legs: [{ ...ev, sport: 'football', market: 'To Score In Both Halves', outcome: 'No', approvedMarketId: 'home_score_both_halves', odds: 2.0 }], total: 2.0 },
    booking: { ok: true, code: 'GEN1', added: 1, total: 2.0, codeVerifiedIndependently: true },
  });
  assert.equal(workerGenericRej.verified, false);
});
