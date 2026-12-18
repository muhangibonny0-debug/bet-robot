import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, validateResearchParams, verifyRunnerCompletion } from '../src/worker.js';

function createMemoryKv() {
  const store = new Map();
  return {
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      store.set(key, String(val));
    },
    async delete(key) {
      store.delete(key);
    },
    _raw: store,
  };
}

function makeEnv(kv) {
  return {
    BETBRAIN_JOBS: kv,
    CLIENT_AUTH_TOKEN: 'test-client-secret-123',
    RUNNER_CALLBACK_TOKEN: 'test-runner-secret-456',
    GITHUB_DISPATCH_TOKEN: 'ghp_mock_dispatch_token',
    GITHUB_OWNER: 'muhangibonny0-debug',
    GITHUB_REPO: 'bet-robot',
    GITHUB_WORKFLOW_FILE: 'research.yml',
    GITHUB_REF: 'main',
    MAX_CONCURRENT_JOBS: '1',
    JOB_STALE_MINUTES: '20',
    JOB_MAX_MINUTES: '115',
  };
}

test('Cloudflare Worker: rejects unauthenticated requests with 401', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  const req = new Request('https://worker.test/health');
  const res = await handleRequest(req, env, {});
  assert.equal(res.status, 401);
});

test('Cloudflare Worker: health endpoint reports ready when configured', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  const req = new Request('https://worker.test/health', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  });
  const res = await handleRequest(req, env, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.engine, 'betbrain-cloudflare-coordinator');
  assert.equal(body.acceptingJobs, true);
});

test('Cloudflare Worker: validates research params strictly (no upper combined target odds cap)', () => {
  assert.equal(validateResearchParams({ sports: ['football'], scope: 'today', target: 3.5 }).ok, true);
  assert.equal(validateResearchParams({ sports: ['football'], scope: 'today', target: 25 }).ok, true);
  assert.equal(validateResearchParams({ sports: ['football'], scope: 'today', target: 25000 }).ok, true);
  assert.equal(validateResearchParams({ sports: ['football'], scope: 'today', target: 250000 }).ok, true);
  assert.equal(validateResearchParams({ sports: [], scope: 'today', target: 3.5 }).ok, false);
  assert.equal(validateResearchParams({ sports: ['cricket'], scope: 'today', target: 3.5 }).ok, false);
  assert.equal(validateResearchParams({ sports: ['football'], scope: 'range', dateFrom: '2026-11-01', dateTo: '2027-02-01' }).ok, false);
  assert.equal(validateResearchParams({ sports: ['football'], scope: 'today', target: 1.0 }).ok, false);
});

test('Cloudflare Worker: enforces strict 1X2 Home/Away football market in verifyRunnerCompletion, keeps basketball separate, and exposes bestCandidates in /pools/active', async () => {
  const rejectDc = verifyRunnerCompletion('done', {
    request: { target: 2.0 },
    ticket: { total: 2.1, legs: [{ fixtureId: 1, sport: 'football', home: 'A', away: 'B', market: 'Double Chance', outcome: '1X', approvedMarketId: 'double_chance', odds: 2.1 }] },
    booking: { ok: true, code: 'DC1234', added: 1, total: 2.1, codeVerifiedIndependently: true, reconciliation: { ok: true } },
  });
  assert.equal(rejectDc.verified, false);
  assert.equal(rejectDc.status, 'booking_failed');

  const rejectDraw = verifyRunnerCompletion('done', {
    request: { target: 3.0 },
    ticket: { total: 3.4, legs: [{ fixtureId: 2, sport: 'football', home: 'A', away: 'B', market: '1X2', outcome: 'X', approvedMarketId: 'match_result_1x2', canonicalOutcome: 'X', odds: 3.4 }] },
    booking: { ok: true, code: 'DR1234', added: 1, total: 3.4, codeVerifiedIndependently: true, reconciliation: { ok: true } },
  });
  assert.equal(rejectDraw.verified, false);

  const acceptHighTarget = verifyRunnerCompletion('done', {
    request: { target: 25000 },
    ticket: {
      total: 26400,
      legs: [
        { fixtureId: 3, sport: 'football', home: 'Bayern', away: 'Bochum', market: '1X2', outcome: '1', approvedMarketId: 'match_result_1x2', canonicalOutcome: 'H', odds: 4400 },
        { fixtureId: 4, sport: 'basketball', home: 'Celtics', away: 'Hawks', market: 'Winner (incl. overtime)', outcome: 'Celtics', approvedMarketId: 'bb_winner_ot', canonicalOutcome: 'H', odds: 6.0 },
      ],
    },
    booking: { ok: true, code: 'HI2500', added: 2, total: 26400, codeVerifiedIndependently: true, reconciliation: { ok: true } },
  });
  assert.equal(acceptHighTarget.verified, true);
  assert.equal(acceptHighTarget.status, 'done');

  const kv = createMemoryKv();
  const env = makeEnv(kv);
  const now = Date.UTC(2026, 11, 18, 9, 0, 0);
  const kickoff = now + 4 * 3600 * 1000;
  const mockFetch = async (url) => {
    if (String(url).includes('/dispatches')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  };
  const createRes = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'job_hi', params: { sports: ['football'], scope: 'today', target: 25000 } }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(createRes.status, 202);
  const created = await createRes.json();

  // Live target update > 10000 succeeds
  const updRes = await handleRequest(new Request('https://worker.test/jobs/job_hi/target', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 50000 }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(updRes.status, 200);

  await handleRequest(new Request(`https://worker.test/pools/${created.poolId}/sync`, {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pool: {
        poolId: created.poolId,
        baseKey: created.poolId.replace(/^pool_/, '').replace(/_v1$/, ''),
        poolVersion: 1,
        expiresAt: kickoff,
        fixtures: [{
          fixtureKey: 'id:901',
          fixtureId: 901,
          home: 'Inter',
          away: 'Lecce',
          ts: kickoff,
          kickoffTs: kickoff,
          status: 'available',
          bestCandidates: [{
            approvedMarketId: 'match_result_1x2',
            market: '1X2',
            outcome: '1',
            odds: 1.55,
            modelProbability: 0.64,
            reason: 'Strong home form and table lead',
            msportStats: { h2h: { status: 'verified', homeWins: 4, draws: 1, awayWins: 0, totalMeetings: 5 } },
          }],
        }],
      },
    }),
  }), env, {}, { fetch: mockFetch, now: () => now });

  const activeData = await (await handleRequest(new Request('https://worker.test/pools/active?includeFixtures=1', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: mockFetch, now: () => now })).json();
  assert.equal(activeData.pools[0].fixtures[0].markets.length, 1);
  assert.equal(activeData.pools[0].fixtures[0].markets[0].approvedMarketId, 'match_result_1x2');
  assert.equal(activeData.pools[0].fixtures[0].msportStats.h2h.status, 'verified');
});

test('Cloudflare Worker: dispatches GitHub workflow, blocks duplicates, accepts runner progress, and verifies completion', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  let dispatched = 0;
  let now = 1700000000000;

  const mockFetch = async (url, init = {}) => {
    if (String(url).includes('/dispatches')) {
      dispatched++;
      return new Response(null, { status: 204 });
    }
    if (String(url).includes('/runs?event=workflow_dispatch')) {
      return new Response(JSON.stringify({
        workflow_runs: [{
          id: 987654,
          run_number: 42,
          html_url: 'https://github.com/muhangibonny0-debug/bet-robot/actions/runs/987654',
          status: 'queued',
          conclusion: null,
          created_at: new Date(now).toISOString(),
        }],
      }), { status: 200 });
    }
    if (String(url).includes('/actions/runs/987654') && init.method !== 'POST') {
      return new Response(JSON.stringify({
        id: 987654,
        status: 'in_progress',
        conclusion: null,
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  // 1) Create job
  const createRes = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'job_abc', text: 'football today 3.0', params: { sports: ['football'], scope: 'today', target: 3.0 } }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(createRes.status, 202);
  const created = await createRes.json();
  assert.equal(created.id, 'job_abc');
  assert.equal(created.githubRun.runId, 987654);
  assert.equal(dispatched, 1);

  // 2) Duplicate request blocked with 409
  const dupRes = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ params: { sports: ['football'], scope: 'today', target: 3.0 } }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(dupRes.status, 409);

  // 3) Live target update before selection starts
  const tgtRes = await handleRequest(new Request('https://worker.test/jobs/job_abc/target', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 4.5 }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(tgtRes.status, 200);

  // 4) Runner polls control and sees pendingTarget
  const ctrlRes = await handleRequest(new Request('https://worker.test/jobs/job_abc/control', {
    headers: { 'X-Runner-Token': 'test-runner-secret-456' },
  }), env, {}, { fetch: mockFetch, now: () => now });
  const ctrl = await ctrlRes.json();
  assert.equal(ctrl.pendingTarget, 4.5);
  assert.equal(ctrl.cancelRequested, false);

  // 5) Runner attempts to report `done` WITHOUT a verified booking code -> rejected to booking_failed
  const fakeDoneRes = await handleRequest(new Request('https://worker.test/jobs/job_abc/progress', {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'done', ticket: { legs: [{ home: 'A', away: 'B' }] }, booking: { ok: false, code: '' } }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  const fakeDone = await fakeDoneRes.json();
  assert.equal(fakeDone.status, 'booking_failed');

  // 6) Verify completion helper directly accepts genuine verified booking code
  const okVer = verifyRunnerCompletion('done', {
    ticket: { legs: [{ home: 'A', away: 'B', odds: 1.8 }] },
    booking: { ok: true, code: 'M5j8eu', codeVerifiedIndependently: true },
  });
  assert.equal(okVer.status, 'done');
  assert.equal(okVer.verified, true);
});

test('Cloudflare Worker: detects crashed GitHub runner and marks job failed', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  let now = 1700000000000;
  let runStatus = 'in_progress';
  let runConclusion = null;

  const mockFetch = async (url) => {
    if (String(url).includes('/dispatches')) return new Response(null, { status: 204 });
    if (String(url).includes('/runs?event=workflow_dispatch')) {
      return new Response(JSON.stringify({
        workflow_runs: [{ id: 555, status: 'queued', conclusion: null, created_at: new Date(now).toISOString() }],
      }), { status: 200 });
    }
    if (String(url).includes('/actions/runs/555')) {
      return new Response(JSON.stringify({ id: 555, status: runStatus, conclusion: runConclusion }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'job_crash', params: { sports: ['football'], scope: 'today', target: 2.5 } }),
  }), env, {}, { fetch: mockFetch, now: () => now });

  // Runner crashes on GitHub Actions
  runStatus = 'completed';
  runConclusion = 'failure';
  const getRes = await handleRequest(new Request('https://worker.test/jobs/job_crash', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: mockFetch, now: () => now + 60000 });
  const job = await getRes.json();
  assert.equal(job.status, 'failed');
  assert.match(job.error, /without reporting verified completion/i);
});

test('Cloudflare Worker: shares confirmed-used tickets across phones', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  const res1 = await handleRequest(new Request('https://worker.test/tickets/t1/confirm-used', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bookingCode: 'ABC123',
      selections: [{ fixtureId: 101, home: 'Arsenal', away: 'Chelsea', approvedMarketId: 'match_result_1x2', canonicalOutcome: 'H' }],
    }),
  }), env, {});
  assert.equal(res1.status, 200);

  const res2 = await handleRequest(new Request('https://worker.test/tickets/confirmed-used', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {});
  const data = await res2.json();
  assert.equal(data.count, 1);
  assert.equal(data.tickets[0].bookingCode, 'ABC123');
});

test('Cloudflare Worker: verifyRunnerCompletion strictly rejects partial slips, failed reconciliation, and below-target odds', () => {
  // Partial slip (added 10 of 12 legs)
  const partial = verifyRunnerCompletion('done', {
    request: { target: 100 },
    ticket: { legs: Array.from({ length: 12 }, (_, i) => ({ fixtureId: i + 1, home: `H${i}`, away: `A${i}` })), total: 103.9 },
    booking: { ok: true, code: 'PART1', added: 10, total: 19.35, codeVerifiedIndependently: true },
  });
  assert.equal(partial.verified, false);
  assert.equal(partial.status, 'booking_failed');

  // Failed reconciliation
  const badRecon = verifyRunnerCompletion('done', {
    request: { target: 10 },
    ticket: { legs: [{ fixtureId: 1, home: 'A', away: 'B' }], total: 11 },
    booking: { ok: true, code: 'REC1', added: 1, total: 11, reconciliation: { ok: false, reason: 'wrong line' } },
  });
  assert.equal(badRecon.verified, false);
  assert.equal(badRecon.status, 'booking_failed');

  // Verified odds below requested target
  const belowTarget = verifyRunnerCompletion('done', {
    request: { target: 100 },
    ticket: { legs: [{ fixtureId: 1, home: 'A', away: 'B' }], total: 102, limitReached50: false },
    booking: { ok: true, code: 'LOW1', added: 1, total: 85.4, reconciliation: { ok: true } },
  });
  assert.equal(belowTarget.verified, false);
  assert.equal(belowTarget.status, 'booking_failed');
});

test('Cloudflare Worker: persistent pool rotation reuses pool for consecutive distinct tickets, blocks concurrent reservation conflicts, releases on failure, and supports freshPool versioning', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  let now = Date.UTC(2026, 10, 29, 10, 0, 0);
  const dispatches = [];
  const mockFetch = async (url, init) => {
    if (String(url).includes('/dispatches')) {
      dispatches.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    if (String(url).includes('/runs?event=workflow_dispatch')) {
      return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  // 1) Start Ticket 1 -> creates pool v1
  const r1 = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'job_t1', params: { sports: ['football'], scope: 'today', target: 5 } }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(r1.status, 202);
  const j1 = await r1.json();
  assert.equal(j1.poolReused, false);
  const poolId = j1.poolId;
  assert.match(poolId, /_v1$/);

  // Runner syncs pool with 3 fixtures
  const poolSnap = {
    poolId,
    baseKey: poolId.replace(/^pool_/, '').replace(/_v1$/, ''),
    poolVersion: 1,
    shortlistLimit: 50,
    researchScopeLimit: 100,
    fixtures: [
      { fixtureKey: 'id:101', fixtureId: 101, altKeys: ['id:101', 'teams:arsenal|chelsea'], home: 'Arsenal', away: 'Chelsea', tier: 'shortlist', eligible: true, assigned: false, ticketIds: [], stale: false },
      { fixtureKey: 'id:102', fixtureId: 102, altKeys: ['id:102', 'teams:liverpool|everton'], home: 'Liverpool', away: 'Everton', tier: 'shortlist', eligible: true, assigned: false, ticketIds: [], stale: false },
      { fixtureKey: 'id:103', fixtureId: 103, altKeys: ['id:103', 'teams:city|united'], home: 'City', away: 'United', tier: 'shortlist', eligible: true, assigned: false, ticketIds: [], stale: false },
    ],
    tickets: [],
    reservations: {},
  };
  const syncRes = await handleRequest(new Request(`https://worker.test/pools/${poolId}/sync`, {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ pool: poolSnap }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(syncRes.status, 200);

  // Runner reserves id:101 for job_t1 -> concurrent job_other gets 409!
  const rsv1 = await handleRequest(new Request(`https://worker.test/pools/${poolId}/reserve`, {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: 'job_t1', fixtureKeys: ['id:101'] }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(rsv1.status, 200);

  const rsvConflict = await handleRequest(new Request(`https://worker.test/pools/${poolId}/reserve`, {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: 'job_other', fixtureKeys: ['id:101'] }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(rsvConflict.status, 409);

  // Runner completes job_t1 with verified booking -> id:101 becomes permanently assigned
  const doneRes = await handleRequest(new Request('https://worker.test/jobs/job_t1/progress', {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'done',
      poolId,
      request: { target: 5 },
      ticket: { total: 5.5, legs: [{ fixtureId: 101, home: 'Arsenal', away: 'Chelsea', odds: 5.5 }] },
      booking: { ok: true, code: 'T1CODE', added: 1, total: 5.5, codeVerifiedIndependently: true, reconciliation: { ok: true } },
    }),
  }), env, {}, { fetch: mockFetch, now: () => now + 5000 });
  assert.equal(doneRes.status, 200);
  const doneData = await doneRes.json();
  assert.equal(doneData.status, 'done');
  assert.equal(doneData.poolSummary.usedCount, 1);
  assert.equal(doneData.poolSummary.unusedTotalCount, 2);

  // 2) Client queries GET /pools/status -> sees 1 used, 2 remaining
  const stRes = await handleRequest(new Request('https://worker.test/pools/status?sports=football&scope=today', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: mockFetch, now: () => now + 6000 });
  assert.equal(stRes.status, 200);
  const stData = await stRes.json();
  assert.equal(stData.exists, true);
  assert.equal(stData.summary.usedCount, 1);
  assert.equal(stData.summary.unusedTotalCount, 2);

  // 3) Start Ticket 2 (same scope, different target 10) -> REUSES pool v1 and passes excludedFixtureKeys!
  const r2 = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'job_t2', params: { sports: ['football'], scope: 'today', target: 10 } }),
  }), env, {}, { fetch: mockFetch, now: () => now + 7000 });
  assert.equal(r2.status, 202);
  const j2 = await r2.json();
  assert.equal(j2.poolReused, true);
  assert.equal(j2.poolId, poolId);
  const dispatched2 = JSON.parse(dispatches[1].inputs.job);
  assert.ok(dispatched2.params.excludedFixtureKeys.includes('id:101'));

  // Ticket 2 fails booking -> releases reservation without consuming id:102
  await handleRequest(new Request(`https://worker.test/pools/${poolId}/reserve`, {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: 'job_t2', fixtureKeys: ['id:102'] }),
  }), env, {}, { fetch: mockFetch, now: () => now + 8000 });
  await handleRequest(new Request('https://worker.test/jobs/job_t2/progress', {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'booking_failed', poolId, error: 'Slip failed' }),
  }), env, {}, { fetch: mockFetch, now: () => now + 9000 });

  const stAfterFail = await (await handleRequest(new Request('https://worker.test/pools/status?sports=football&scope=today', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: mockFetch, now: () => now + 10000 })).json();
  assert.equal(stAfterFail.summary.usedCount, 1);
  assert.equal(stAfterFail.summary.reservedCount, 0);
  assert.equal(stAfterFail.summary.unusedTotalCount, 2);

  // 4) Start fresh pool -> creates v2 while preserving v1 ledger
  const rFresh = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'job_fresh', params: { sports: ['football'], scope: 'today', target: 10, freshPool: true } }),
  }), env, {}, { fetch: mockFetch, now: () => now + 11000 });
  assert.equal(rFresh.status, 202);
  const jFresh = await rFresh.json();
  assert.equal(jFresh.poolReused, false);
  assert.match(jFresh.poolId, /_v2$/);

  // 5) Offline job recovery via GET /jobs/recent returns recent completed & active jobs
  const recentRes = await handleRequest(new Request('https://worker.test/jobs/recent', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: mockFetch, now: () => now + 12000 });
  assert.equal(recentRes.status, 200);
  const recentData = await recentRes.json();
  assert.ok(recentData.count >= 3);
  assert.ok(recentData.jobs.some((j) => j.id === 'job_t1' && j.status === 'done'));

  // 6) Manual ticket deletion tombstones persist via POST /tickets/:id/delete & GET /tickets/deleted
  const delRes = await handleRequest(new Request('https://worker.test/tickets/job_t1/delete', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ deletedAt: now + 13000 }),
  }), env, {}, { fetch: mockFetch, now: () => now + 13000 });
  assert.equal(delRes.status, 200);

  const delListRes = await handleRequest(new Request('https://worker.test/tickets/deleted', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: mockFetch, now: () => now + 14000 });
  const delList = await delListRes.json();
  assert.ok(delList.ids.includes('job_t1'));
});

test('Cloudflare Worker: throttles GitHub API checks when heartbeat is fresh, handles HTTP 403 gracefully, and serves /jobs/recent without N+1 KV reads', async () => {
  const baseKv = createMemoryKv();
  let kvReads = 0;
  let kvWrites = 0;
  const kv = {
    async get(k) { kvReads++; return baseKv.get(k); },
    async put(k, v, o) { kvWrites++; return baseKv.put(k, v, o); },
    async delete(k) { return baseKv.delete(k); },
  };
  const env = makeEnv(kv);
  let ghStatusCalls = 0;
  let ghMode = 'in_progress';
  let nowMs = 1775000000000;

  const fakeFetch = async (url) => {
    if (url.includes('/dispatches')) return new Response(null, { status: 204 });
    if (url.includes('/actions/workflows/')) {
      return new Response(JSON.stringify({
        workflow_runs: [{ id: 88801, status: 'in_progress', conclusion: null, created_at: new Date(nowMs).toISOString() }],
      }), { status: 200 });
    }
    if (url.includes('/actions/runs/88801')) {
      ghStatusCalls++;
      if (ghMode === 'rate_limited') return new Response('API rate limit exceeded', { status: 403 });
      return new Response(JSON.stringify({
        id: 88801, status: 'in_progress', conclusion: null, updated_at: new Date(nowMs).toISOString(),
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const startRes = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ params: { sports: ['football'], scope: 'today', target: 5 } }),
  }), env, {}, { fetch: fakeFetch, now: () => nowMs });
  assert.equal(startRes.status, 202);
  const { id } = await startRes.json();

  // Runner sends a fresh heartbeat
  nowMs += 10000;
  await handleRequest(new Request(`https://worker.test/jobs/${id}/progress`, {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'running', stage: 'Collecting statistics' }),
  }), env, {}, { fetch: fakeFetch, now: () => nowMs });

  // 5 polls within 25s while heartbeat is fresh -> ZERO GitHub API calls & ZERO KV writes
  const writesBeforePolls = kvWrites;
  for (let i = 0; i < 5; i++) {
    nowMs += 5000;
    const pollRes = await handleRequest(new Request(`https://worker.test/jobs/${id}`, {
      headers: { Authorization: 'Bearer test-client-secret-123' },
    }), env, {}, { fetch: fakeFetch, now: () => nowMs });
    assert.equal(pollRes.status, 200);
  }
  assert.equal(ghStatusCalls, 0, 'Fresh heartbeat must trigger ZERO GitHub API status checks');
  assert.equal(kvWrites, writesBeforePolls, 'Fresh heartbeat polls must perform ZERO KV writes');

  // Advance 50s past last heartbeat -> GitHub returns 403 rate limit -> job MUST remain running
  ghMode = 'rate_limited';
  nowMs += 50000;
  const poll403 = await handleRequest(new Request(`https://worker.test/jobs/${id}`, {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: fakeFetch, now: () => nowMs });
  const data403 = await poll403.json();
  assert.equal(ghStatusCalls, 1);
  assert.equal(data403.status, 'running', 'GitHub HTTP 403 rate limit must NOT falsely fail a running job');

  // Next poll 10s later respects 120s backoff -> still 1 GitHub call
  nowMs += 10000;
  await handleRequest(new Request(`https://worker.test/jobs/${id}`, {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: fakeFetch, now: () => nowMs });
  assert.equal(ghStatusCalls, 1, 'Rate-limit backoff must suppress immediate repeat GitHub calls');

  // Complete job and verify GET /jobs/recent uses <= 2 KV reads (no N+1 job:<id> reads)
  nowMs += 5000;
  await handleRequest(new Request(`https://worker.test/jobs/${id}/progress`, {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'no_qualifying', error: 'none' }),
  }), env, {}, { fetch: fakeFetch, now: () => nowMs });
  kvReads = 0;
  const recentRes = await handleRequest(new Request('https://worker.test/jobs/recent', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: fakeFetch, now: () => nowMs });
  const recentData = await recentRes.json();
  assert.equal(recentRes.status, 200);
  assert.equal(recentData.count, 1);
  assert.equal(recentData.jobs[0].status, 'no_qualifying');
  assert.ok(kvReads <= 2, `GET /jobs/recent should use <= 2 KV reads, got ${kvReads}`);
});

test('Cloudflare Worker: POST /pools/clear deletes active master pools and pointers while preserving tickets, jobs, and multi-day Kampala expiry', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  const nowDay1Late = Date.UTC(2026, 10, 29, 20, 30, 0); // 23:30 Africa/Kampala
  const nowDay2Early = Date.UTC(2026, 10, 29, 22, 0, 0); // 01:00 Africa/Kampala (past midnight!)
  const kickoffDay2 = Date.UTC(2026, 10, 30, 14, 0, 0);  // 17:00 Africa/Kampala Day 2
  const mockFetch = async (url) => {
    if (String(url).includes('/dispatches')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  };

  // Seed unrelated persistent state that MUST NOT be deleted by /pools/clear
  await handleRequest(new Request('https://worker.test/tickets/t_keep/confirm-used', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookingCode: 'KEEP1', selections: [{ fixtureId: 901, home: 'A', away: 'B' }] }),
  }), env, {});

  // Create a 2-day pool via POST /jobs
  const j1Res = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'job_2day', params: { sports: ['football'], scope: 'range', dateFrom: '2026-11-29', dateTo: '2026-11-30', target: 20, appInitiated: true } }),
  }), env, {}, { fetch: mockFetch, now: () => nowDay1Late });
  assert.equal(j1Res.status, 202);
  const j1 = await j1Res.json();
  const poolId = j1.poolId;

  // Runner syncs pool with Day 2 kickoff
  const syncRes = await handleRequest(new Request(`https://worker.test/pools/${poolId}/sync`, {
    method: 'POST',
    headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pool: {
        poolId,
        baseKey: poolId.replace(/^pool_/, '').replace(/_v1$/, ''),
        poolVersion: 1,
        cursor: 0,
        expiresAt: kickoffDay2,
        fixtures: [
          { fixtureKey: 'id:201', fixtureId: 201, home: 'Inter', away: 'Milan', ts: kickoffDay2, kickoffTs: kickoffDay2, eligible: true, assigned: false, status: 'available' },
        ],
        tickets: [],
        reservations: {},
      },
    }),
  }), env, {}, { fetch: mockFetch, now: () => nowDay1Late });
  assert.equal(syncRes.status, 200);

  // Past Kampala midnight (01:00 Day 2) -> pool MUST STILL BE ACTIVE & REUSED!
  const j2Res = await handleRequest(new Request('https://worker.test/jobs', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'job_2day_after_midnight', params: { sports: ['football'], scope: 'range', dateFrom: '2026-11-29', dateTo: '2026-11-30', target: 20, appInitiated: true } }),
  }), env, {}, { fetch: mockFetch, now: () => nowDay2Early });
  assert.equal(j2Res.status, 202);
  const j2 = await j2Res.json();
  assert.equal(j2.poolReused, true, '2-day pool must NOT expire at Kampala midnight while Day 2 fixtures remain');
  assert.equal(j2.poolId, poolId);

  // Unauthenticated /pools/clear MUST fail with 401
  const unauthClear = await handleRequest(new Request('https://worker.test/pools/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  }), env, {}, { fetch: mockFetch, now: () => nowDay2Early });
  assert.equal(unauthClear.status, 401);

  // Authenticated POST /pools/clear deletes active pool + pointers and verifies deletion
  const clearRes = await handleRequest(new Request('https://worker.test/pools/clear', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  }), env, {}, { fetch: mockFetch, now: () => nowDay2Early });
  assert.equal(clearRes.status, 200);
  const clearData = await clearRes.json();
  assert.equal(clearData.ok, true);
  assert.equal(clearData.cleared, true);
  assert.ok(clearData.clearedPoolIds.includes(poolId));

  // GET /pools/:id now returns 404
  const getAfterClear = await handleRequest(new Request(`https://worker.test/pools/${poolId}`, {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: mockFetch, now: () => nowDay2Early });
  assert.equal(getAfterClear.status, 404);

  // Unrelated confirmed-used ticket and job records MUST remain intact!
  const ticketsAfter = await handleRequest(new Request('https://worker.test/tickets/confirmed-used', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {});
  const ticketsJson = await ticketsAfter.json();
  assert.equal(ticketsJson.count, 1);
  assert.equal(ticketsJson.tickets[0].bookingCode, 'KEEP1');

  const jobAfter = await handleRequest(new Request('https://worker.test/jobs/job_2day', {
    headers: { Authorization: 'Bearer test-client-secret-123' },
  }), env, {}, { fetch: mockFetch, now: () => nowDay2Early });
  assert.equal(jobAfter.status, 200);
});

test('Cloudflare Worker: GET /pools/active reports live pool presence and allows 10 consecutive clear-and-research cycles cleanly', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  let now = Date.UTC(2026, 11, 3, 9, 0, 0);
  const kickoff = Date.UTC(2026, 11, 3, 18, 0, 0);
  const mockFetch = async (url) => {
    if (String(url).includes('/dispatches')) return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
  };

  for (let i = 1; i <= 10; i++) {
    now += 60000;
    // Before search: 0 active master pools
    const preActive = await (await handleRequest(new Request('https://worker.test/pools/active', {
      headers: { Authorization: 'Bearer test-client-secret-123' },
    }), env, {}, { fetch: mockFetch, now: () => now })).json();
    assert.equal(preActive.ok, true);
    assert.equal(preActive.hasActivePool, false, `Cycle ${i}: expected 0 active pools before search`);
    assert.equal(preActive.count, 0);

    // Start fresh research job
    const jobId = `job_repeat_${i}`;
    const startRes = await handleRequest(new Request('https://worker.test/jobs', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: jobId, params: { sports: ['football'], scope: 'today', target: 20, appInitiated: true } }),
    }), env, {}, { fetch: mockFetch, now: () => now });
    assert.equal(startRes.status, 202, `Cycle ${i}: POST /jobs must succeed after clear`);
    const started = await startRes.json();
    assert.equal(started.poolReused, false, `Cycle ${i}: must build a fresh pool after clear`);

    // Runner syncs pool -> GET /pools/active MUST show hasActivePool: true, count: 1
    const syncRes = await handleRequest(new Request(`https://worker.test/pools/${started.poolId}/sync`, {
      method: 'POST',
      headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pool: {
          poolId: started.poolId,
          baseKey: started.poolId.replace(/^pool_/, '').replace(/_v\d+$/, ''),
          poolVersion: 1,
          cursor: 0,
          identity: { sports: ['football'], startDate: '2026-12-03', endDate: '2026-12-03', scope: 'today' },
          expiresAt: kickoff,
          fixtures: [
            { fixtureKey: `id:${500 + i}`, fixtureId: 500 + i, home: 'Arsenal', away: 'Chelsea', ts: kickoff, kickoffTs: kickoff, eligible: true, assigned: false, status: 'available' },
          ],
          tickets: [],
          reservations: {},
        },
      }),
    }), env, {}, { fetch: mockFetch, now: () => now });
    assert.equal(syncRes.status, 200);

    const midActive = await (await handleRequest(new Request('https://worker.test/pools/active', {
      headers: { Authorization: 'Bearer test-client-secret-123' },
    }), env, {}, { fetch: mockFetch, now: () => now })).json();
    assert.equal(midActive.hasActivePool, true, `Cycle ${i}: GET /pools/active must show active pool`);
    assert.equal(midActive.count, 1);
    assert.equal(midActive.pools[0].totalFixtures, 1);

    // Complete job
    const doneRes = await handleRequest(new Request(`https://worker.test/jobs/${jobId}/progress`, {
      method: 'POST',
      headers: { 'X-Runner-Token': 'test-runner-secret-456', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'done',
        poolId: started.poolId,
        request: { target: 20 },
        ticket: { total: 21.0, legs: [{ fixtureId: 500 + i, sport: 'football', home: 'Arsenal', away: 'Chelsea', market: '1X2', outcome: '1', approvedMarketId: 'match_result_1x2', odds: 21.0 }] },
        booking: { ok: true, code: `REP${i}`, added: 1, total: 21.0, codeVerifiedIndependently: true, reconciliation: { ok: true } },
      }),
    }), env, {}, { fetch: mockFetch, now: () => now + 2000 });
    assert.equal(doneRes.status, 200);

    // Clear Master Research Pool -> GET /pools/active MUST immediately return hasActivePool: false
    const clearRes = await handleRequest(new Request('https://worker.test/pools/clear', {
      method: 'POST',
      headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
    }), env, {}, { fetch: mockFetch, now: () => now + 3000 });
    assert.equal(clearRes.status, 200);
    const cleared = await clearRes.json();
    assert.equal(cleared.ok, true);
    assert.equal(cleared.cleared, true);

    const postActive = await (await handleRequest(new Request('https://worker.test/pools/active', {
      headers: { Authorization: 'Bearer test-client-secret-123' },
    }), env, {}, { fetch: mockFetch, now: () => now + 4000 })).json();
    assert.equal(postActive.hasActivePool, false, `Cycle ${i}: active pool must be 0 after clear`);
    assert.equal(postActive.count, 0);
  }
});

test('Req 5: POST /jobs/:id/delete and DELETE /jobs/:id remove stale/stuck research jobs safely without touching other jobs or tickets', async () => {
  const kv = createMemoryKv();
  const env = makeEnv(kv);
  const mockFetch = async () => new Response('', { status: 204 });
  const now = Date.UTC(2026, 11, 6, 8, 0, 0);

  // Seed two jobs: one stale/stuck job from 2 days ago and one healthy completed ticket job
  const staleJobId = 'job_stuck_2days';
  const goodJobId = 'job_healthy_ticket';
  await kv.put(`job:${staleJobId}`, JSON.stringify({
    jobId: staleJobId,
    status: 'running',
    createdAt: now - 48 * 3600 * 1000,
    updatedAt: now - 48 * 3600 * 1000,
    request: { sports: ['football'], target: 40 },
  }));
  await kv.put(`job:${goodJobId}`, JSON.stringify({
    jobId: goodJobId,
    status: 'done',
    createdAt: now - 3600 * 1000,
    updatedAt: now - 3500 * 1000,
    booking: { ok: true, code: 'KEEP01' },
  }));
  await kv.put('meta:active_job', JSON.stringify({ jobId: staleJobId, status: 'running' }));
  await kv.put('meta:recent_jobs', JSON.stringify([
    { jobId: goodJobId, status: 'done', bookingCode: 'KEEP01' },
    { jobId: staleJobId, status: 'running' },
  ]));

  // Delete the stuck job via POST /jobs/:id/delete
  const delRes = await handleRequest(new Request(`https://worker.test/jobs/${staleJobId}/delete`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test-client-secret-123', 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  }), env, {}, { fetch: mockFetch, now: () => now });
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.equal(delBody.ok, true);
  assert.equal(delBody.deleted, true);
  assert.equal(delBody.jobId, staleJobId);

  // Verify stuck job is gone from KV, recent_jobs, and active_job
  assert.equal(await kv.get(`job:${staleJobId}`), null);
  assert.equal(await kv.get('meta:active_job'), null);
  const recent = JSON.parse(await kv.get('meta:recent_jobs'));
  assert.equal(recent.length, 1);
  assert.equal(recent[0].jobId, goodJobId);

  // Verify healthy ticket job is completely untouched
  const kept = JSON.parse(await kv.get(`job:${goodJobId}`));
  assert.equal(kept.booking.code, 'KEEP01');
});
