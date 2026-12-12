// BetBrain + BetRobot — Cloudflare Worker Coordinator (Free Plan + Workers KV)
// Lightweight, permanent, zero-spending coordinator:
//   BetBrain (Android) -> Cloudflare Worker -> GitHub Actions (ubuntu-latest)
//   -> BetRobot + Groq AI -> Cloudflare Worker -> BetBrain.
//
// Secrets (set via `wrangler secret put`, NEVER hardcoded):
//   CLIENT_AUTH_TOKEN      : Bearer token for BetBrain phones
//   RUNNER_CALLBACK_TOKEN  : Token for GitHub Actions runner callbacks
//   GITHUB_DISPATCH_TOKEN  : GitHub PAT with Actions (Read & write) on bet-robot

const VALID_SPORTS = ['football', 'basketball', 'tennis', 'baseball', 'hockey'];
const VALID_SCOPES = [
  'today', 'tomorrow', 'weekend', 'next3days', 'next7days', 'week', 'next30days',
  'next3hours', 'next6hours', 'all', 'date', 'range',
];
const TERMINAL_STATUSES = new Set([
  'done', 'partial', 'booking_failed', 'no_qualifying', 'failed', 'cancelled',
  'data_limit_reached', 'gateway_disconnected', 'timed_out', 'pool_exhausted',
]);

const JOB_TTL_SECONDS = 7 * 24 * 3600; // 7 days auto-cleanup on free KV
const POOL_TTL_SECONDS = 7 * 24 * 3600;
const MASTER_POOL_MAX_CAPACITY = 200;
const RESERVATION_TTL_MS = 30 * 60 * 1000;
const KAMPALA_OFFSET_MS = 3 * 60 * 60 * 1000;
const ACTIVE_KEY = 'meta:active_job';
const CONFIRMED_USED_KEY = 'meta:confirmed_used_tickets';
const RECENT_JOBS_KEY = 'meta:recent_jobs';
const DELETED_TICKETS_KEY = 'meta:deleted_tickets';
const ACTIVE_POOLS_INDEX_KEY = 'meta:active_pools';

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      ...extraHeaders,
    },
  });
}

function timingSafeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function isClientAuthorized(request, env) {
  const expected = String(env.CLIENT_AUTH_TOKEN || '').trim();
  if (!expected) return false;
  const auth = String(request.headers.get('Authorization') || '').trim();
  if (!auth.startsWith('Bearer ')) return false;
  return timingSafeEqual(auth.slice(7).trim(), expected);
}

function isRunnerAuthorized(request, env) {
  const expected = String(env.RUNNER_CALLBACK_TOKEN || '').trim();
  if (!expected) return false;
  const headerTok = String(request.headers.get('X-Runner-Token') || '').trim();
  if (headerTok && timingSafeEqual(headerTok, expected)) return true;
  const auth = String(request.headers.get('Authorization') || '').trim();
  if (auth.startsWith('Bearer ') && timingSafeEqual(auth.slice(7).trim(), expected)) return true;
  return false;
}

function sanitizeId(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
}

function generateJobId(nowMs = Date.now()) {
  const rand = Math.random().toString(36).slice(2, 8);
  return `cf_${nowMs}_${rand}`;
}

function parseYmd(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || '').trim());
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return dt;
}

export function validateResearchParams(params) {
  if (!params || typeof params !== 'object') {
    return { ok: false, error: 'Missing research parameters.' };
  }
  const sports = Array.isArray(params.sports) ? params.sports.map((s) => String(s).toLowerCase().trim()) : [];
  if (!sports.length || sports.some((s) => !VALID_SPORTS.includes(s))) {
    return { ok: false, error: 'Request must specify one or more supported sports: football, basketball, tennis, baseball, hockey.' };
  }
  const scope = String(params.scope || 'today').trim();
  if (!VALID_SCOPES.includes(scope)) {
    return { ok: false, error: `Unsupported date scope "${scope}".` };
  }
  if (scope === 'date' && !parseYmd(params.date)) {
    return { ok: false, error: 'Invalid specific date. Expected YYYY-MM-DD.' };
  }
  if (scope === 'range') {
    const f = parseYmd(params.dateFrom);
    const t = parseYmd(params.dateTo);
    if (!f || !t || t.getTime() < f.getTime()) {
      return { ok: false, error: 'Invalid date range. Expected valid YYYY-MM-DD dateFrom and dateTo.' };
    }
    const spanDays = Math.round((t.getTime() - f.getTime()) / 86400000) + 1;
    if (spanDays > 70) {
      return { ok: false, error: 'Date range cannot exceed 70 days.' };
    }
  }
  if (params.target != null && Number(params.target) !== 0) {
    const tg = Number(params.target);
    if (!Number.isFinite(tg) || tg <= 1.0 || tg > 10000) {
      return { ok: false, error: 'Target odds must be greater than 1.0 and at most 10000.' };
    }
  }
  if (params.count != null && Number(params.count) !== 0) {
    const ct = Number(params.count);
    if (!Number.isInteger(ct) || ct < 1 || ct > 100) {
      return { ok: false, error: 'Selection count must be a whole number from 1 to 100.' };
    }
  }
  if (params.markets != null && (!Array.isArray(params.markets) || params.markets.some((m) => typeof m !== 'string'))) {
    return { ok: false, error: 'Markets filter must be an array of strings.' };
  }
  return { ok: true, sports, scope };
}

async function computeFingerprint(params) {
  const canonical = JSON.stringify({
    sports: [...(params.sports || [])].sort(),
    scope: params.scope || 'today',
    date: params.date || '',
    dateFrom: params.dateFrom || '',
    dateTo: params.dateTo || '',
    target: Number(params.target) || 0,
    count: Number(params.count) || 0,
    markets: Array.isArray(params.markets) ? [...params.markets].sort() : [],
    freshPool: params.freshPool === true,
  });
  const buf = new TextEncoder().encode(canonical);
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(hash)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function normTeamStr(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeFixtureKeys(item) {
  if (!item || typeof item !== 'object') return [];
  const keys = [];
  const fid = Number(item.fixtureId || item.matchId || 0);
  if (fid > 0) keys.push(`id:${fid}`);
  const h = normTeamStr(item.home || '');
  const a = normTeamStr(item.away || '');
  if (h && a) keys.push(`teams:${h}|${a}`);
  if (!keys.length && item.fixtureKey) keys.push(String(item.fixtureKey));
  return keys;
}

function kampalaYmdWorker(nowMs = Date.now()) {
  const shifted = new Date(nowMs + KAMPALA_OFFSET_MS);
  const y = String(shifted.getUTCFullYear()).padStart(4, '0');
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysYmdWorker(ymdStr, deltaDays) {
  const dt = parseYmd(ymdStr);
  if (!dt) return ymdStr;
  const next = new Date(dt.getTime() + deltaDays * 86400000);
  const y = String(next.getUTCFullYear()).padStart(4, '0');
  const m = String(next.getUTCMonth() + 1).padStart(2, '0');
  const d = String(next.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function resolveWorkerDateBoundaries(params = {}, nowMs = Date.now()) {
  const today = kampalaYmdWorker(nowMs);
  const shifted = new Date(nowMs + KAMPALA_OFFSET_MS);
  const weekday = shifted.getUTCDay(); // 0=Sun..6=Sat
  const scope = String(params.scope || 'today').toLowerCase().trim();
  let startDate = String(params.startDate || '').trim();
  let endDate = String(params.endDate || '').trim();

  if (!parseYmd(startDate) || !parseYmd(endDate)) {
    if (scope === 'range' && parseYmd(params.dateFrom)) {
      startDate = String(params.dateFrom).trim();
      endDate = parseYmd(params.dateTo) ? String(params.dateTo).trim() : startDate;
    } else if (scope === 'date' && parseYmd(params.date)) {
      startDate = String(params.date).trim();
      endDate = startDate;
    } else if (scope === 'tomorrow') {
      startDate = addDaysYmdWorker(today, 1);
      endDate = startDate;
    } else if (scope === 'next3days') {
      startDate = today;
      endDate = addDaysYmdWorker(today, 2);
    } else if (scope === 'next7days' || scope === 'week') {
      startDate = today;
      endDate = addDaysYmdWorker(today, 6);
    } else if (scope === 'next30days' || scope === 'all') {
      startDate = today;
      endDate = addDaysYmdWorker(today, 29);
    } else if (scope === 'weekend') {
      if (weekday === 0) {
        startDate = today;
        endDate = today;
      } else {
        const toSat = (6 - weekday + 7) % 7;
        startDate = addDaysYmdWorker(today, toSat);
        endDate = addDaysYmdWorker(startDate, 1);
      }
    } else {
      startDate = today;
      endDate = today;
    }
  }
  const sDt = parseYmd(startDate);
  const eDt = parseYmd(endDate);
  const spanDays = (sDt && eDt && eDt >= sDt) ? Math.round((eDt - sDt) / 86400000) + 1 : 1;
  const multiDay = spanDays >= 2 || ['weekend', 'next3days', 'next7days', 'week', 'next30days', 'all'].includes(scope);
  return {
    scope,
    startDate,
    endDate,
    spanDays,
    multiDay,
    timezone: 'Africa/Kampala',
    masterPoolMaxCapacity: MASTER_POOL_MAX_CAPACITY,
    researchScopeLimit: MASTER_POOL_MAX_CAPACITY,
    initialShortlistLimit: MASTER_POOL_MAX_CAPACITY,
  };
}

export async function computePoolIdentityWorker(params = {}, poolVersion = 1, nowMs = Date.now()) {
  const bounds = resolveWorkerDateBoundaries(params, nowMs);
  const sports = Array.isArray(params.sports)
    ? [...new Set(params.sports.map((s) => String(s || '').toLowerCase().trim()).filter(Boolean))].sort()
    : [];
  const markets = Array.isArray(params.markets)
    ? [...new Set(params.markets.map((m) => String(m || '').toLowerCase().trim()).filter(Boolean))].sort()
    : [];
  const version = Math.max(1, Number(poolVersion) || 1);
  const baseCanonical = JSON.stringify({
    sports,
    scope: bounds.scope,
    startDate: bounds.startDate,
    endDate: bounds.endDate,
    timezone: bounds.timezone,
    masterPoolMaxCapacity: MASTER_POOL_MAX_CAPACITY,
    markets,
  });
  const buf = new TextEncoder().encode(baseCanonical);
  const hash = await crypto.subtle.digest('SHA-256', buf);
  const baseKey = [...new Uint8Array(hash)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('');
  const poolId = `pool_${baseKey}_v${version}`;
  return {
    poolId,
    baseKey,
    poolVersion: version,
    identity: {
      sports,
      scope: bounds.scope,
      startDate: bounds.startDate,
      endDate: bounds.endDate,
      timezone: bounds.timezone,
      masterPoolMaxCapacity: MASTER_POOL_MAX_CAPACITY,
      researchScopeLimit: MASTER_POOL_MAX_CAPACITY,
      initialShortlistLimit: MASTER_POOL_MAX_CAPACITY,
      markets,
      poolVersion: version,
    },
  };
}

function isWorkerPoolExpired(pool, nowMs = Date.now()) {
  if (!pool || typeof pool !== 'object' || !Array.isArray(pool.fixtures)) return true;
  if (pool.cleared === true) return true;
  if (!pool.fixtures.length) return true;
  let hasUsable = false;
  let maxRemainingKo = 0;
  for (const f of pool.fixtures) {
    if (!f) continue;
    const st = f.status || (f.assigned || f.consumed ? 'consumed' : (f.stale || f.eligible === false ? 'unavailable' : 'available'));
    if (st === 'consumed' || st === 'unavailable' || st === 'skipped' || st === 'expired' || f.assigned || f.consumed) continue;
    const ko = Number(f.kickoffTs || f.ts || 0);
    if (ko > 0 && nowMs >= ko) continue;
    hasUsable = true;
    if (ko > maxRemainingKo) maxRemainingKo = ko;
  }
  if (!hasUsable) return true;
  if (maxRemainingKo > 0 && nowMs >= maxRemainingKo) return true;
  return false;
}

function prunePoolReservations(pool, nowMs = Date.now()) {
  if (!pool || typeof pool !== 'object') return;
  const resMap = pool.reservations && typeof pool.reservations === 'object' ? pool.reservations : {};
  const expiredJobs = new Set();
  for (const [jid, rec] of Object.entries(resMap)) {
    if (!rec || (Number(rec.expiresAt) || 0) <= nowMs) {
      expiredJobs.add(jid);
      delete resMap[jid];
    }
  }
  pool.reservations = resMap;
  for (const f of (pool.fixtures || [])) {
    if (f.reservedByJobId && (expiredJobs.has(f.reservedByJobId) || (Number(f.reservedUntil) || 0) <= nowMs)) {
      f.reservedByJobId = null;
      f.reservedUntil = 0;
    }
  }
}

function summarizePool(pool, nowMs = Date.now()) {
  if (!pool || typeof pool !== 'object') return null;
  prunePoolReservations(pool, nowMs);
  const fixtures = Array.isArray(pool.fixtures) ? pool.fixtures : [];
  let usedCount = 0;
  let reservedCount = 0;
  let staleCount = 0;
  let unusedShortlistCount = 0;
  let unusedOverflowCount = 0;
  const usedKeys = new Set();

  for (const f of fixtures) {
    if (f.assigned) {
      usedCount++;
      if (f.fixtureKey) usedKeys.add(f.fixtureKey);
      for (const ak of (f.altKeys || [])) usedKeys.add(ak);
    } else if (f.reservedByJobId && (Number(f.reservedUntil) || 0) > nowMs) {
      reservedCount++;
      if (f.fixtureKey) usedKeys.add(f.fixtureKey);
      for (const ak of (f.altKeys || [])) usedKeys.add(ak);
    } else if (!f.eligible || f.stale) {
      staleCount++;
    } else if (f.tier === 'shortlist') {
      unusedShortlistCount++;
    } else {
      unusedOverflowCount++;
    }
  }
  for (const t of (pool.tickets || [])) {
    if (t && t.status === 'finalized') {
      for (const k of (t.fixtureKeys || [])) usedKeys.add(k);
    }
  }

  return {
    poolId: pool.poolId,
    baseKey: pool.baseKey,
    poolVersion: pool.poolVersion || 1,
    cursor: Math.max(0, Number(pool.cursor) || 0),
    expiresAt: Number(pool.expiresAt) || 0,
    expired: isWorkerPoolExpired(pool, nowMs),
    cleared: pool.cleared === true,
    identity: pool.identity || null,
    researchScopeLimit: pool.capacity || pool.researchScopeLimit || MASTER_POOL_MAX_CAPACITY,
    shortlistLimit: pool.capacity || pool.shortlistLimit || MASTER_POOL_MAX_CAPACITY,
    expandedShortlistLimit: pool.capacity || pool.expandedShortlistLimit || MASTER_POOL_MAX_CAPACITY,
    shortlistExpansions: pool.shortlistExpansions || 0,
    totalFixtures: fixtures.length,
    usedCount,
    reservedCount,
    staleCount,
    unusedShortlistCount,
    unusedOverflowCount,
    unusedTotalCount: unusedShortlistCount + unusedOverflowCount,
    ticketsCount: Array.isArray(pool.tickets) ? pool.tickets.filter((t) => t && t.status === 'finalized').length : 0,
    exhausted: (unusedShortlistCount + unusedOverflowCount) === 0,
    usedFixtureKeys: [...usedKeys],
    updatedAt: pool.updatedAt || pool.createdAt || nowMs,
  };
}

function releasePoolJobReservation(pool, jobId, nowMs = Date.now()) {
  if (!pool || !jobId) return 0;
  let released = 0;
  for (const f of (pool.fixtures || [])) {
    if (f.reservedByJobId === jobId) {
      f.reservedByJobId = null;
      f.reservedUntil = 0;
      released++;
    }
  }
  if (pool.reservations && pool.reservations[jobId]) {
    delete pool.reservations[jobId];
  }
  pool.updatedAt = nowMs;
  return released;
}

function finalizePoolTicketInWorker(pool, ticketRec, nowMs = Date.now()) {
  if (!pool || !ticketRec || !ticketRec.ticketId) return { ok: false, error: 'Missing pool or ticketId.' };
  prunePoolReservations(pool, nowMs);
  pool.tickets = Array.isArray(pool.tickets) ? pool.tickets : [];
  const existing = pool.tickets.find((t) => t && t.ticketId === ticketRec.ticketId);
  if (existing && existing.status === 'finalized') {
    releasePoolJobReservation(pool, ticketRec.ticketId, nowMs);
    return { ok: true, alreadyFinalized: true };
  }
  const legs = Array.isArray(ticketRec.legs) ? ticketRec.legs : [];
  const assignedKeys = [];
  const conflicts = [];
  for (const leg of legs) {
    const keys = normalizeFixtureKeys(leg);
    if (!keys.length) continue;
    const f = (pool.fixtures || []).find(
      (item) => keys.includes(item.fixtureKey) || (Array.isArray(item.altKeys) && keys.some((k) => item.altKeys.includes(k)))
    );
    if (f && f.assigned && !(f.ticketIds || []).includes(ticketRec.ticketId)) {
      conflicts.push({ fixtureKey: f.fixtureKey, existingTicketIds: f.ticketIds });
    }
  }
  if (conflicts.length) {
    return { ok: false, error: `Duplicate fixture assignment blocked (${conflicts.length} conflict(s)).`, conflicts };
  }
  let maxConsumedIdx = -1;
  const list = Array.isArray(pool.fixtures) ? pool.fixtures : [];
  for (const leg of legs) {
    const keys = normalizeFixtureKeys(leg);
    for (const k of keys) assignedKeys.push(k);
    const idx = list.findIndex(
      (item) => keys.includes(item.fixtureKey) || (Array.isArray(item.altKeys) && keys.some((k) => item.altKeys.includes(k)))
    );
    if (idx >= 0) {
      const f = list[idx];
      f.status = 'consumed';
      f.consumed = true;
      f.consumedByTicketId = ticketRec.ticketId;
      f.consumedAt = nowMs;
      f.assigned = true;
      f.reservedByJobId = null;
      f.reservedUntil = 0;
      f.ticketIds = Array.isArray(f.ticketIds) ? f.ticketIds : [];
      if (!f.ticketIds.includes(ticketRec.ticketId)) f.ticketIds.push(ticketRec.ticketId);
      if (idx > maxConsumedIdx) maxConsumedIdx = idx;
    }
  }
  if (pool.reservations && pool.reservations[ticketRec.ticketId]) {
    delete pool.reservations[ticketRec.ticketId];
  }
  let nextCursor = Math.max(Number(pool.cursor) || 0, maxConsumedIdx + 1);
  while (nextCursor < list.length) {
    const f = list[nextCursor];
    if (!f) { nextCursor++; continue; }
    const st = f.status || (f.assigned || f.consumed ? 'consumed' : (f.stale || f.eligible === false ? 'unavailable' : 'available'));
    if (st === 'available' || st === 'reserved') break;
    nextCursor++;
  }
  pool.cursor = nextCursor;
  pool.tickets.push({
    ticketId: ticketRec.ticketId,
    bookingCode: String(ticketRec.bookingCode || '').trim(),
    status: 'finalized',
    combinedOdds: Number(ticketRec.combinedOdds) || 0,
    targetOdds: Number(ticketRec.targetOdds) || 0,
    legsCount: legs.length,
    finalizedAt: nowMs,
    cursorAfter: pool.cursor,
    fixtureKeys: [...new Set(assignedKeys)],
  });
  pool.updatedAt = nowMs;
  return { ok: true, alreadyFinalized: false, assignedCount: legs.length, cursor: pool.cursor };
}

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${String(env.GITHUB_DISPATCH_TOKEN || '').trim()}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'betbrain-cloudflare-coordinator',
    'Content-Type': 'application/json',
  };
}

function ghRepoBase(env) {
  const owner = String(env.GITHUB_OWNER || 'muhangibonny0-debug').trim();
  const repo = String(env.GITHUB_REPO || 'bet-robot').trim();
  return `https://api.github.com/repos/${owner}/${repo}`;
}

async function dispatchGitHubWorkflow(env, jobId, jobPayload, fetchFn = fetch) {
  const wf = String(env.GITHUB_WORKFLOW_FILE || 'research.yml').trim();
  const ref = String(env.GITHUB_REF || 'main').trim();
  const url = `${ghRepoBase(env)}/actions/workflows/${wf}/dispatches`;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: ghHeaders(env),
    body: JSON.stringify({
      ref,
      inputs: {
        job_id: jobId,
        job: JSON.stringify(jobPayload),
      },
    }),
  });
  if (res.status !== 204 && res.status !== 200) {
    const txt = (await res.text().catch(() => '')).slice(0, 200);
    return { ok: false, status: res.status, error: `GitHub dispatch failed (HTTP ${res.status}): ${txt}` };
  }
  return { ok: true, status: res.status };
}

async function lookupLatestWorkflowRun(env, dispatchedAfterMs, fetchFn = fetch) {
  const wf = String(env.GITHUB_WORKFLOW_FILE || 'research.yml').trim();
  const url = `${ghRepoBase(env)}/actions/workflows/${wf}/runs?event=workflow_dispatch&per_page=5`;
  try {
    const res = await fetchFn(url, { headers: ghHeaders(env) });
    if (!res.ok) return null;
    const data = await res.json();
    const runs = Array.isArray(data && data.workflow_runs) ? data.workflow_runs : [];
    for (const run of runs) {
      const createdMs = Date.parse(run.created_at || '');
      if (Number.isFinite(createdMs) && createdMs >= dispatchedAfterMs - 15000) {
        return {
          runId: run.id,
          runNumber: run.run_number || null,
          htmlUrl: run.html_url || '',
          status: run.status || '',
          conclusion: run.conclusion || null,
        };
      }
    }
  } catch (_) {}
  return null;
}

async function fetchWorkflowRunStatus(env, runId, fetchFn = fetch) {
  if (!runId) return null;
  try {
    const res = await fetchFn(`${ghRepoBase(env)}/actions/runs/${runId}`, { headers: ghHeaders(env) });
    if (res.status === 403 || res.status === 429) {
      return { rateLimited: true, status: res.status };
    }
    if (!res.ok) return null;
    const run = await res.json();
    const updatedAtMs = Date.parse(run.updated_at || '') || 0;
    return {
      runId: run.id,
      status: run.status || '',
      conclusion: run.conclusion || null,
      htmlUrl: run.html_url || '',
      updatedAtMs,
    };
  } catch (_) {
    return null;
  }
}

async function cancelGitHubRun(env, runId, fetchFn = fetch) {
  if (!runId) return false;
  try {
    const res = await fetchFn(`${ghRepoBase(env)}/actions/runs/${runId}/cancel`, {
      method: 'POST',
      headers: ghHeaders(env),
    });
    return res.status === 202 || res.status === 200;
  } catch (_) {
    return false;
  }
}

// Independently verify completion claims from a runner before storing `status: 'done'`.
// A GitHub workflow finishing successfully does NOT mean research succeeded.
// Process exit, research completion, selection completion, ticket transfer, and bookmaker
// slip verification are strictly separated.
export function verifyRunnerCompletion(incomingStatus, payload, existingJob = null) {
  if (incomingStatus !== 'done') {
    return { status: incomingStatus, verified: true, note: '' };
  }
  const booking = payload && payload.booking && typeof payload.booking === 'object' ? payload.booking : null;
  const ticket = payload && payload.ticket && typeof payload.ticket === 'object' ? payload.ticket : null;
  const code = booking && typeof booking.code === 'string' ? booking.code.trim() : '';
  const legs = ticket && Array.isArray(ticket.legs) ? ticket.legs : [];

  if (!booking || booking.ok !== true || !code) {
    return {
      status: 'booking_failed',
      verified: false,
      note: 'Coordinator rejected unverified completion: missing confirmed booking code.',
    };
  }
  if (!legs.length) {
    return {
      status: 'booking_failed',
      verified: false,
      note: 'Coordinator rejected unverified completion: ticket has zero legs.',
    };
  }
  const APPROVED_FOOTBALL_IDS = new Set([
    'match_result_1x2', 'match_result_1x2_1up', 'double_chance', 'draw_no_bet',
    'home_win_either_half', 'away_win_either_half',
    'home_win_to_nil', 'away_win_to_nil',
    'home_score_both_halves', 'away_score_both_halves',
    'btts', 'corner_1x2',
  ]);
  const DOMESTIC_CUP_RE = /\b(fa\s+cup|efl\s+cup|carabao\s+cup|league\s+cup|community\s+shield|efl\s+trophy|fa\s+trophy|fa\s+vase|scottish\s+cup|welsh\s+cup|irish\s+cup|fai\s+cup|copa\s+del\s+rey|coppa\s+italia|dfb[\s-]*pokal|coupe\s+de\s+france|coupe\s+de\s+la\s+ligue|knvb\s+beker|beker\s+van\s+belgi|belgian\s+cup|croky\s+cup|ta[cç]a\s+de\s+portugal|ta[cç]a\s+da\s+liga|copa\s+argentina|copa\s+do\s+brasil|us\s+open\s+cup|emperor'?s\s+cup|korea\s+cup|t[uü]rkiye\s+kupas|turkish\s+cup|greek\s+cup|swiss\s+cup|[oö]fb\s+cup|svenska\s+cupen|nm\s+cupen|dbu\s+pokalen|puchar\s+polski|mol\s+cup|magyar\s+kupa|cupa\s+rom|hrvatski\s+kup|kup\s+srbije|russian\s+cup|ukrainian\s+cup|egypt\s+cup|nedbank\s+cup|uganda\s+cup|super\s*cup|supercopa|supercoppa|pokal|beker|cupen|pokalen|puchar|kupa|trophy|shield)\b/i;
  const TEAM_SPECIFIC_FOOTBALL_IDS = new Set([
    'home_score_both_halves', 'away_score_both_halves',
    'home_win_to_nil', 'away_win_to_nil',
    'home_win_either_half', 'away_win_either_half',
  ]);
  for (const leg of legs) {
    if (!leg || typeof leg !== 'object') continue;
    const sp = String(leg.sport || 'football').toLowerCase();
    if (sp !== 'football') continue;
    const mkt = String(leg.resolvedMarketLabel || leg.market || leg.approvedMarketName || '');
    const out = String(leg.outcome || '');
    if (leg.hcp != null || leg.handicap != null || /\b(asian\s*handicap|european\s*handicap|handicap|3\s*way\s*handicap|goal\s*handicap|ah\s*[+-])\b/i.test(`${mkt} ${out}`)) {
      return {
        status: 'booking_failed',
        verified: false,
        note: `Coordinator rejected prohibited football handicap leg: ${mkt} / ${out}`,
      };
    }
    if (/\b(over|under)\s+\d+(?:\.\d+)?\b/i.test(`${mkt} ${out}`) || /\b(total\s+goals?|1st\s+half\s*-?\s*total|2nd\s+half\s*-?\s*total)\b/i.test(mkt)) {
      return {
        status: 'booking_failed',
        verified: false,
        note: `Coordinator rejected disabled Over/Under football leg: ${mkt} / ${out}`,
      };
    }
    const mid = String(leg.approvedMarketId || '').trim();
    if (mid && !APPROVED_FOOTBALL_IDS.has(mid)) {
      return {
        status: 'booking_failed',
        verified: false,
        note: `Coordinator rejected unapproved football market "${mid}" (Over/Under markets are disabled; only the 12 approved non-O/U markets are allowed).`,
      };
    }
    const legComp = String(leg.competition || leg.league || '').trim();
    if (legComp && DOMESTIC_CUP_RE.test(legComp) && !/\b(world\s+cup|africa\s+cup|afcon|asian\s+cup|gold\s+cup|copa\s+america|copa\s+libertadores|copa\s+sudamericana)\b/i.test(legComp)) {
      return {
        status: 'booking_failed',
        verified: false,
        note: `Coordinator rejected domestic cup competition leg: ${legComp}`,
      };
    }
    if (mid === 'corner_1x2' || mid === 'draw_no_bet' || mid === 'match_result_1x2') {
      const sideRaw = String(leg.side || leg.canonicalOutcome || '').trim().toUpperCase();
      if (sideRaw === 'X' || sideRaw === 'DRAW' || /^(x|draw|tie)$/i.test(out.trim())) {
        return {
          status: 'booking_failed',
          verified: false,
          note: `Coordinator rejected prohibited draw outcome on ${mid}: ${mkt} / ${out}`,
        };
      }
    }
    if (TEAM_SPECIFIC_FOOTBALL_IDS.has(mid)) {
      const selTeam = String(leg.selectedTeam || '').trim();
      const home = String(leg.home || '').trim();
      const away = String(leg.away || '').trim();
      const mktLow = mkt.toLowerCase();
      const hasExplicitTeam = (selTeam && mktLow.includes(selTeam.toLowerCase()))
        || (home && mktLow.includes(home.toLowerCase()))
        || (away && mktLow.includes(away.toLowerCase()));
      if (!selTeam && !hasExplicitTeam) {
        return {
          status: 'booking_failed',
          verified: false,
          note: `Coordinator rejected team-specific football leg missing explicit team identity: ${mkt} / ${out}`,
        };
      }
    }
  }
  if (booking.codeVerifiedIndependently === false) {
    return {
      status: 'booking_failed',
      verified: false,
      note: 'Coordinator rejected unverified completion: booking code failed independent verification.',
    };
  }
  if (booking.added != null && Number(booking.added) !== legs.length) {
    return {
      status: 'booking_failed',
      verified: false,
      note: `Coordinator rejected partial betslip: loaded ${booking.added}/${legs.length} legs.`,
    };
  }
  if (Array.isArray(booking.unavailableLegs) && booking.unavailableLegs.length > 0) {
    return {
      status: 'booking_failed',
      verified: false,
      note: `Coordinator rejected incomplete betslip: ${booking.unavailableLegs.length} unavailable leg(s).`,
    };
  }
  if (booking.reconciliation && booking.reconciliation.ok === false) {
    return {
      status: 'booking_failed',
      verified: false,
      note: `Coordinator rejected failed slip reconciliation: ${booking.reconciliation.reason || 'identity/odds mismatch'}.`,
    };
  }
  const reqTarget = Number(
    (payload && payload.request && payload.request.target) ||
    (existingJob && existingJob.request && existingJob.request.target) ||
    0
  );
  if (legs.length > 50) {
    return {
      status: 'booking_failed',
      verified: false,
      note: `Coordinator rejected oversized ticket: ${legs.length} selections exceed BangBet maximum 50.`,
    };
  }
  const verifiedTotal = Number(booking.total || ticket.total || 0);
  if (reqTarget > 1 && verifiedTotal > 0 && verifiedTotal + 1e-6 < reqTarget) {
    return {
      status: 'booking_failed',
      verified: false,
      note: `Coordinator rejected slip below requested target odds (${verifiedTotal.toFixed(2)} < ${reqTarget.toFixed(2)}).`,
    };
  }
  return { status: 'done', verified: true, note: '' };
}

async function readJsonKv(kv, key) {
  if (!kv) return null;
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

async function writeJsonKv(kv, key, value, ttlSeconds = JOB_TTL_SECONDS) {
  if (!kv) return;
  const opts = ttlSeconds ? { expirationTtl: ttlSeconds } : undefined;
  await kv.put(key, JSON.stringify(value), opts);
}

function compactRecentJobSummary(job) {
  if (!job || typeof job !== 'object' || !job.id) return null;
  return {
    id: job.id,
    status: job.status || 'queued',
    stage: job.stage || '',
    started: job.started || 0,
    updated: job.updated || 0,
    poolId: job.poolId || '',
    poolVersion: job.poolVersion || 1,
    backendMode: job.backendMode || 'cloudflare_github_actions',
    request: job.request || null,
    progress: job.progress || null,
    counts: job.counts || {},
    ticket: job.ticket || null,
    booking: job.booking || null,
    error: job.error || '',
  };
}

async function upsertRecentJobSummary(kv, job) {
  const summary = compactRecentJobSummary(job);
  if (!summary) return;
  const existing = (await readJsonKv(kv, RECENT_JOBS_KEY)) || [];
  const filtered = (Array.isArray(existing) ? existing : []).filter((item) => {
    const itemId = typeof item === 'string' ? item : (item && item.id);
    return itemId && itemId !== summary.id;
  });
  const next = [summary, ...filtered].slice(0, 15);
  await writeJsonKv(kv, RECENT_JOBS_KEY, next, POOL_TTL_SECONDS);
}

const GH_HEARTBEAT_FRESH_MS = 45 * 1000;
const GH_STATUS_CHECK_COOLDOWN_MS = 60 * 1000;
const GH_CALLBACK_GRACE_MS = 30 * 1000;

async function reconcileActiveJob(env, fetchFn, nowMs = Date.now(), opts = {}) {
  const kv = env.BETBRAIN_JOBS;
  const activeMeta = await readJsonKv(kv, ACTIVE_KEY);
  if (!activeMeta || !activeMeta.id) return null;
  const job = await readJsonKv(kv, `job:${activeMeta.id}`);
  if (!job || TERMINAL_STATUSES.has(job.status)) {
    await kv.delete(ACTIVE_KEY);
    return null;
  }
  const staleMins = Math.max(5, Number(env.JOB_STALE_MINUTES || 20));
  const maxMins = Math.max(15, Number(env.JOB_MAX_MINUTES || 115));
  const lastUpd = Number(job.updated || job.started || nowMs);
  const started = Number(job.started || nowMs);

  // Check if GitHub Actions run already terminated abnormally — ONLY when:
  // 1) Runner heartbeat is not fresh (>45s since last callback, or forceGhCheck), AND
  // 2) At least 60s elapsed since the previous GitHub API check (prevents HTTP 403 rate limits!).
  const heartbeatStale = (nowMs - lastUpd) > GH_HEARTBEAT_FRESH_MS;
  const ghCheckDue = (nowMs - Number(job.lastGhCheckMs || 0)) >= GH_STATUS_CHECK_COOLDOWN_MS;
  if (job.githubRun && job.githubRun.runId && env.GITHUB_DISPATCH_TOKEN && (opts.forceGhCheck || (heartbeatStale && ghCheckDue))) {
    const ghRun = await fetchWorkflowRunStatus(env, job.githubRun.runId, fetchFn);
    if (ghRun && ghRun.rateLimited) {
      // Back off 120s on GitHub HTTP 403/429 rate-limit responses; never falsely fail a running job.
      job.lastGhCheckMs = nowMs + GH_STATUS_CHECK_COOLDOWN_MS;
      await writeJsonKv(kv, `job:${job.id}`, job);
    } else if (ghRun && ghRun.status === 'completed' && !TERMINAL_STATUSES.has(job.status)) {
      const ghDoneAge = ghRun.updatedAtMs ? (nowMs - ghRun.updatedAtMs) : GH_CALLBACK_GRACE_MS + 1;
      // Grace window for final terminal callback delivery when GitHub Actions exited with success
      if (ghRun.conclusion === 'success' && ghDoneAge < GH_CALLBACK_GRACE_MS && (nowMs - lastUpd) < 90000) {
        job.lastGhCheckMs = nowMs;
        await writeJsonKv(kv, `job:${job.id}`, job);
        return job;
      }
      job.githubRun = { ...job.githubRun, ...ghRun };
      job.status = ghRun.conclusion === 'cancelled' ? 'cancelled' : 'failed';
      job.error = `GitHub Actions runner ended (${ghRun.conclusion || 'unknown'}) without reporting verified completion.`;
      job.stage = 'Runner stopped before verified completion';
      job.updated = nowMs;
      await writeJsonKv(kv, `job:${job.id}`, job);
      await upsertRecentJobSummary(kv, job);
      if (job.poolId) {
        const pool = await readJsonKv(kv, `pool:${job.poolId}`);
        if (pool) {
          releasePoolJobReservation(pool, job.id, nowMs);
          await writeJsonKv(kv, `pool:${job.poolId}`, pool, POOL_TTL_SECONDS);
        }
      }
      await kv.delete(ACTIVE_KEY);
      return null;
    } else if (ghRun) {
      job.lastGhCheckMs = nowMs;
      await writeJsonKv(kv, `job:${job.id}`, job);
    }
  }

  if (nowMs - lastUpd > staleMins * 60000 || nowMs - started > maxMins * 60000) {
    job.status = 'timed_out';
    job.error = nowMs - started > maxMins * 60000
      ? `Research job exceeded maximum runtime (${maxMins} min).`
      : `Runner stopped sending progress updates for over ${staleMins} min.`;
    job.stage = 'Timed out — no runner heartbeat';
    job.updated = nowMs;
    await writeJsonKv(kv, `job:${job.id}`, job);
    await upsertRecentJobSummary(kv, job);
    if (job.poolId) {
      const pool = await readJsonKv(kv, `pool:${job.poolId}`);
      if (pool) {
        releasePoolJobReservation(pool, job.id, nowMs);
        await writeJsonKv(kv, `pool:${job.poolId}`, pool, POOL_TTL_SECONDS);
      }
    }
    await kv.delete(ACTIVE_KEY);
    return null;
  }

  return job;
}

export async function handleRequest(request, env, ctx, deps = {}) {
  const fetchFn = deps.fetch || fetch;
  const nowMs = deps.now ? deps.now() : Date.now();
  const kv = env.BETBRAIN_JOBS;
  const url = new URL(request.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  // CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Runner-Token',
      },
    });
  }

  if (!kv) {
    return json({ ok: false, error: 'Coordinator misconfigured: BETBRAIN_JOBS KV namespace is not bound.' }, 503);
  }
  if (!String(env.CLIENT_AUTH_TOKEN || '').trim()) {
    return json({ ok: false, error: 'Coordinator misconfigured: CLIENT_AUTH_TOKEN secret is not set.' }, 503);
  }

  // -------------------------------------------------------------------------
  // RUNNER CALLBACK ENDPOINTS (authenticated via RUNNER_CALLBACK_TOKEN)
  // -------------------------------------------------------------------------
  const mProgress = /^\/jobs\/([a-zA-Z0-9_-]+)\/progress$/.exec(pathname);
  if (request.method === 'POST' && mProgress) {
    if (!isRunnerAuthorized(request, env)) {
      return json({ ok: false, error: 'Unauthorized runner callback token.' }, 401);
    }
    const id = sanitizeId(mProgress[1]);
    let payload;
    try {
      payload = await request.json();
    } catch (_) {
      return json({ ok: false, error: 'Invalid JSON body.' }, 400);
    }
    const existing = (await readJsonKv(kv, `job:${id}`)) || {
      id,
      status: 'running',
      started: nowMs,
      backendMode: 'cloudflare_github_actions',
    };

    // Never overwrite a user-cancelled job with a running update
    if (existing.status === 'cancelled' && !TERMINAL_STATUSES.has(payload.status)) {
      return json({ ok: true, id, status: 'cancelled', cancelRequested: true });
    }

    const incomingStatus = String(payload.status || existing.status || 'running');
    const verified = verifyRunnerCompletion(incomingStatus, payload, existing);
    let finalStatus = existing.status === 'cancelled' ? 'cancelled' : verified.status;

    // Persist pool snapshot if runner included one, and handle verified finalization / release
    const effectivePoolId = sanitizeId(payload.poolId || existing.poolId || '');
    let poolSummary = payload.poolSummary || existing.poolSummary || null;
    if (effectivePoolId && payload.poolSnapshot && typeof payload.poolSnapshot === 'object') {
      const incomingPool = payload.poolSnapshot;
      const existingPool = await readJsonKv(kv, `pool:${effectivePoolId}`);
      if (existingPool && Array.isArray(existingPool.tickets) && existingPool.tickets.length) {
        // Preserve already-finalized tickets and assignments when merging a pool snapshot
        const assignedByKey = new Map();
        for (const ef of (existingPool.fixtures || [])) {
          if (ef && ef.assigned) assignedByKey.set(ef.fixtureKey, ef.ticketIds || []);
        }
        for (const nf of (incomingPool.fixtures || [])) {
          if (nf && assignedByKey.has(nf.fixtureKey)) {
            nf.assigned = true;
            nf.ticketIds = [...new Set([...(nf.ticketIds || []), ...assignedByKey.get(nf.fixtureKey)])];
          }
        }
        incomingPool.tickets = existingPool.tickets;
      }
      incomingPool.updatedAt = nowMs;
      await writeJsonKv(kv, `pool:${effectivePoolId}`, incomingPool, POOL_TTL_SECONDS);
      if (incomingPool.baseKey) {
        await writeJsonKv(kv, `pool_latest:${incomingPool.baseKey}`, {
          poolId: effectivePoolId,
          poolVersion: incomingPool.poolVersion || 1,
          updatedAt: nowMs,
        }, POOL_TTL_SECONDS);
      }
      poolSummary = summarizePool(incomingPool, nowMs);
    }

    if (effectivePoolId && TERMINAL_STATUSES.has(finalStatus)) {
      const pool = await readJsonKv(kv, `pool:${effectivePoolId}`);
      if (pool) {
        if (finalStatus === 'done' && verified.verified && payload.ticket && Array.isArray(payload.ticket.legs)) {
          const finRes = finalizePoolTicketInWorker(pool, {
            ticketId: id,
            bookingCode: (payload.booking && payload.booking.code) || '',
            combinedOdds: (payload.booking && payload.booking.total) || payload.ticket.total || 0,
            targetOdds: (payload.request && payload.request.target) || (existing.request && existing.request.target) || 0,
            legs: payload.ticket.legs,
          }, nowMs);
          if (!finRes.ok) {
            // Prevent duplicate fixture assignment across finalized tickets
            verified.verified = false;
            verified.note = finRes.error || 'Duplicate fixture assignment detected.';
            finalStatus = 'booking_failed';
            releasePoolJobReservation(pool, id, nowMs);
          }
        } else {
          // Failed / incomplete / cancelled / booking_failed / timed_out NEVER permanently consumes fixtures
          releasePoolJobReservation(pool, id, nowMs);
        }
        await writeJsonKv(kv, `pool:${effectivePoolId}`, pool, POOL_TTL_SECONDS);
        poolSummary = summarizePool(pool, nowMs);
      }
    }

    const sanitizedPayload = { ...payload };
    delete sanitizedPayload.poolSnapshot; // Stored separately under pool:<poolId> to keep job record lean

    const merged = {
      ...existing,
      ...sanitizedPayload,
      id,
      ...(effectivePoolId ? { poolId: effectivePoolId } : {}),
      ...(poolSummary ? { poolSummary } : {}),
      status: finalStatus,
      backendMode: 'cloudflare_github_actions',
      updated: nowMs,
      githubRun: payload.githubRun
        ? { ...(existing.githubRun || {}), ...payload.githubRun }
        : existing.githubRun || null,
      coordinatorVerifiedCompletion: verified.verified,
    };
    if (!verified.verified && verified.note) {
      merged.error = merged.error ? `${merged.error} | ${verified.note}` : verified.note;
    }
    // Enforce accurate progress bounds: 100% ONLY when verified done; 1..99% while active
    if (merged.progress && typeof merged.progress === 'object') {
      if (finalStatus === 'done' && verified.verified) {
        merged.progress.percent = 100;
        merged.progress.estimatedRemainingSec = 0;
      } else if (typeof merged.progress.percent === 'number') {
        merged.progress.percent = Math.max(1, Math.min(99, Math.round(merged.progress.percent)));
      }
    }
    // Preserve pending target update if selection is not yet locked
    if (existing.pendingTarget && !merged.targetLocked) {
      merged.pendingTarget = existing.pendingTarget;
    } else if (merged.targetLocked) {
      delete merged.pendingTarget;
    }

    await writeJsonKv(kv, `job:${id}`, merged);
    if (TERMINAL_STATUSES.has(finalStatus)) {
      await upsertRecentJobSummary(kv, merged);
      const active = await readJsonKv(kv, ACTIVE_KEY);
      if (active && active.id === id) {
        await kv.delete(ACTIVE_KEY);
      }
    }

    return json({
      ok: true,
      id,
      status: finalStatus,
      coordinatorVerifiedCompletion: verified.verified,
      cancelRequested: merged.status === 'cancelled',
      pendingTarget: merged.pendingTarget || null,
      ...(poolSummary ? { poolSummary } : {}),
    });
  }

  // Runner Pool Ledger Endpoints (authenticated via RUNNER_CALLBACK_TOKEN)
  const mPoolAction = /^\/pools\/([a-zA-Z0-9_-]+)\/(sync|reserve|finalize|release)$/.exec(pathname);
  if (request.method === 'POST' && mPoolAction) {
    if (!isRunnerAuthorized(request, env)) {
      return json({ ok: false, error: 'Unauthorized runner callback token.' }, 401);
    }
    const poolId = sanitizeId(mPoolAction[1]);
    const action = mPoolAction[2];
    let body = {};
    try {
      body = await request.json();
    } catch (_) {
      return json({ ok: false, error: 'Invalid JSON body.' }, 400);
    }

    if (action === 'sync') {
      const incoming = body && body.pool;
      if (!incoming || typeof incoming !== 'object') {
        return json({ ok: false, error: 'Missing pool snapshot.' }, 400);
      }
      incoming.poolId = poolId;
      incoming.updatedAt = nowMs;
      await writeJsonKv(kv, `pool:${poolId}`, incoming, POOL_TTL_SECONDS);
      if (incoming.baseKey) {
        await writeJsonKv(kv, `pool_latest:${incoming.baseKey}`, {
          poolId,
          poolVersion: incoming.poolVersion || 1,
          updatedAt: nowMs,
          expiresAt: incoming.expiresAt || 0,
        }, POOL_TTL_SECONDS);
      }
      // Track active master pool pointers in dedicated index so POST /pools/clear
      // deletes ONLY active master pools without touching unrelated KV records.
      const poolIndex = (await readJsonKv(kv, ACTIVE_POOLS_INDEX_KEY)) || { entries: [] };
      const entries = Array.isArray(poolIndex.entries) ? poolIndex.entries : [];
      const filtered = entries.filter((e) => e && e.poolId !== poolId);
      filtered.push({
        poolId,
        baseKey: incoming.baseKey || '',
        poolVersion: incoming.poolVersion || 1,
        updatedAt: nowMs,
      });
      await writeJsonKv(kv, ACTIVE_POOLS_INDEX_KEY, { entries: filtered.slice(-25), updatedAt: nowMs }, POOL_TTL_SECONDS);
      return json({ ok: true, poolId, summary: summarizePool(incoming, nowMs) });
    }

    const pool = await readJsonKv(kv, `pool:${poolId}`);
    if (!pool) return json({ ok: false, error: 'Pool not found.' }, 404);
    prunePoolReservations(pool, nowMs);

    if (action === 'reserve') {
      const jobId = sanitizeId(body.jobId);
      const reqKeys = Array.isArray(body.fixtureKeys) ? body.fixtureKeys.map((k) => String(k || '').trim()).filter(Boolean) : [];
      if (!jobId || !reqKeys.length) return json({ ok: false, error: 'Missing jobId or fixtureKeys.' }, 400);
      const conflicts = [];
      const toReserve = [];
      for (const rk of reqKeys) {
        const f = (pool.fixtures || []).find(
          (item) => item.fixtureKey === rk || (Array.isArray(item.altKeys) && item.altKeys.includes(rk))
        );
        if (!f) continue;
        if (f.assigned) {
          conflicts.push({ fixtureKey: f.fixtureKey, reason: 'already_assigned', ticketIds: f.ticketIds || [] });
        } else if (f.reservedByJobId && f.reservedByJobId !== jobId && (Number(f.reservedUntil) || 0) > nowMs) {
          conflicts.push({ fixtureKey: f.fixtureKey, reason: 'reserved_by_other_job', jobId: f.reservedByJobId });
        } else {
          toReserve.push(f);
        }
      }
      if (conflicts.length) {
        return json({ ok: false, error: 'Fixture reservation conflict.', conflicts }, 409);
      }
      const expiresAt = nowMs + RESERVATION_TTL_MS;
      const reservedKeys = [];
      for (const f of toReserve) {
        f.reservedByJobId = jobId;
        f.reservedUntil = expiresAt;
        reservedKeys.push(f.fixtureKey);
      }
      pool.reservations = pool.reservations || {};
      pool.reservations[jobId] = { jobId, fixtureKeys: reservedKeys, reservedAt: nowMs, expiresAt };
      pool.updatedAt = nowMs;
      await writeJsonKv(kv, `pool:${poolId}`, pool, POOL_TTL_SECONDS);
      return json({ ok: true, poolId, jobId, reservedKeys, expiresAt });
    }

    if (action === 'finalize') {
      const fin = finalizePoolTicketInWorker(pool, body, nowMs);
      if (!fin.ok) return json({ ok: false, error: fin.error, conflicts: fin.conflicts || [] }, 409);
      await writeJsonKv(kv, `pool:${poolId}`, pool, POOL_TTL_SECONDS);
      return json({ ok: true, poolId, ...fin, summary: summarizePool(pool, nowMs) });
    }

    if (action === 'release') {
      const jobId = sanitizeId(body.jobId);
      const releasedCount = releasePoolJobReservation(pool, jobId, nowMs);
      await writeJsonKv(kv, `pool:${poolId}`, pool, POOL_TTL_SECONDS);
      return json({ ok: true, poolId, jobId, releasedCount });
    }
  }

  // Runner Pool Read Endpoint (lets runner retrieve full existing pool for fast subsequent-ticket rotation)
  const mRunnerPoolGet = /^\/pools\/([a-zA-Z0-9_-]+)$/.exec(pathname);
  if (request.method === 'GET' && mRunnerPoolGet && isRunnerAuthorized(request, env)) {
    const poolId = sanitizeId(mRunnerPoolGet[1]);
    const pool = await readJsonKv(kv, `pool:${poolId}`);
    if (!pool) return json({ ok: false, error: 'Pool not found.' }, 404);
    prunePoolReservations(pool, nowMs);
    return json({ ok: true, pool, summary: summarizePool(pool, nowMs) });
  }

  const mControl = /^\/jobs\/([a-zA-Z0-9_-]+)\/control$/.exec(pathname);
  if (request.method === 'GET' && mControl) {
    if (!isRunnerAuthorized(request, env)) {
      return json({ ok: false, error: 'Unauthorized runner callback token.' }, 401);
    }
    const id = sanitizeId(mControl[1]);
    const job = await readJsonKv(kv, `job:${id}`);
    if (!job) return json({ ok: false, error: 'Job not found.' }, 404);
    return json({
      ok: true,
      id,
      status: job.status,
      cancelRequested: job.status === 'cancelled',
      pendingTarget: job.targetLocked ? null : (job.pendingTarget || null),
    });
  }

  // -------------------------------------------------------------------------
  // CLIENT ENDPOINTS (authenticated via CLIENT_AUTH_TOKEN)
  // -------------------------------------------------------------------------
  if (!isClientAuthorized(request, env)) {
    return json({ ok: false, error: 'Unauthorized: provide Authorization: Bearer <client_token>' }, 401);
  }

  // GET /health
  if (request.method === 'GET' && pathname === '/health') {
    const activeJob = await reconcileActiveJob(env, fetchFn, nowMs);
    const hasGhToken = Boolean(String(env.GITHUB_DISPATCH_TOKEN || '').trim());
    const hasRunnerTok = Boolean(String(env.RUNNER_CALLBACK_TOKEN || '').trim());
    return json({
      ok: true,
      engine: 'betbrain-cloudflare-coordinator',
      architecture: 'cloudflare_worker+github_actions',
      activeJobs: activeJob ? 1 : 0,
      activeJobId: activeJob ? activeJob.id : null,
      maxConcurrentJobs: Math.max(1, Number(env.MAX_CONCURRENT_JOBS || 1)),
      githubConfigured: hasGhToken,
      runnerCallbackConfigured: hasRunnerTok,
      acceptingJobs: hasGhToken && !activeJob,
      refusalReason: !hasGhToken
        ? 'GITHUB_DISPATCH_TOKEN secret not configured'
        : (activeJob ? `Active job ${activeJob.id} is already running` : ''),
      repo: `${env.GITHUB_OWNER || 'muhangibonny0-debug'}/${env.GITHUB_REPO || 'bet-robot'}`,
      workflow: env.GITHUB_WORKFLOW_FILE || 'research.yml',
    });
  }

  // POST /jobs — validate, enforce single active job & duplicate guard, trigger GitHub Actions
  if (request.method === 'POST' && pathname === '/jobs') {
    if (!String(env.GITHUB_DISPATCH_TOKEN || '').trim()) {
      return json({ ok: false, error: 'Coordinator missing GITHUB_DISPATCH_TOKEN secret.' }, 503);
    }
    let body;
    try {
      body = await request.json();
    } catch (_) {
      return json({ ok: false, error: 'Invalid JSON request body.' }, 400);
    }
    const params = body && typeof body.params === 'object' ? { ...body.params } : { ...(body || {}) };
    const val = validateResearchParams(params);
    if (!val.ok) {
      return json({ ok: false, error: val.error }, 400);
    }

    const activeJob = await reconcileActiveJob(env, fetchFn, nowMs);
    const fp = await computeFingerprint(params);
    if (activeJob) {
      if (activeJob.fingerprint === fp) {
        return json({
          ok: false,
          duplicate: true,
          activeJobId: activeJob.id,
          error: `An identical research job (${activeJob.id}) is already running.`,
        }, 409);
      }
      return json({
        ok: false,
        activeJobId: activeJob.id,
        error: `Another research job (${activeJob.id}) is already active. Cancel it or wait for completion.`,
      }, 409);
    }

    const id = sanitizeId(body && body.id) || generateJobId(nowMs);
    const existingById = await readJsonKv(kv, `job:${id}`);
    if (existingById && !TERMINAL_STATUSES.has(existingById.status)) {
      return json({ ok: false, error: `Duplicate job ID "${id}" is already active.` }, 409);
    }

    // Merge server-persisted confirmed-used selections so both phones share diversification history
    const usedStore = (await readJsonKv(kv, CONFIRMED_USED_KEY)) || { tickets: [] };
    const sharedUsed = [];
    for (const t of (usedStore.tickets || [])) {
      if (t && t.confirmedUsed === true && Array.isArray(t.selections)) {
        sharedUsed.push(...t.selections);
      }
    }
    if (sharedUsed.length) {
      const clientUsed = Array.isArray(params.usedSelections) ? params.usedSelections : [];
      const compactSelection = (s) => ({
        fixtureId: s && (s.fixtureId || s.matchId) ? Number(s.fixtureId || s.matchId) : 0,
        home: String((s && s.home) || '').slice(0, 60),
        away: String((s && s.away) || '').slice(0, 60),
        approvedMarketId: String((s && (s.approvedMarketId || s.market)) || '').slice(0, 48),
        canonicalOutcome: String((s && (s.canonicalOutcome || s.outcome)) || '').slice(0, 48),
        ...(s && s.line != null ? { line: Number(s.line) } : {}),
      });
      params.usedSelections = [...clientUsed, ...sharedUsed].slice(0, 120).map(compactSelection);
    }

    // Resolve persistent research pool identity (reusing active pool for consecutive distinct tickets,
    // or starting a new versioned pool when freshPool: true while keeping old pool ledger intact).
    const freshPool = params.freshPool === true;
    const basePoolInfo = await computePoolIdentityWorker(params, 1, nowMs);
    const latestPointer = await readJsonKv(kv, `pool_latest:${basePoolInfo.baseKey}`);
    let resolvedPoolInfo = basePoolInfo;
    let existingPool = null;

    if (freshPool && latestPointer && latestPointer.poolVersion) {
      resolvedPoolInfo = await computePoolIdentityWorker(params, Number(latestPointer.poolVersion) + 1, nowMs);
    } else if (latestPointer && latestPointer.poolId) {
      const candidatePool = await readJsonKv(kv, `pool:${latestPointer.poolId}`);
      if (candidatePool && Array.isArray(candidatePool.fixtures) && !isWorkerPoolExpired(candidatePool, nowMs)) {
        existingPool = candidatePool;
        resolvedPoolInfo = {
          poolId: candidatePool.poolId,
          baseKey: candidatePool.baseKey || basePoolInfo.baseKey,
          poolVersion: candidatePool.poolVersion || latestPointer.poolVersion || 1,
          identity: candidatePool.identity || basePoolInfo.identity,
        };
      } else if (latestPointer.poolVersion) {
        resolvedPoolInfo = await computePoolIdentityWorker(params, Number(latestPointer.poolVersion) + 1, nowMs);
      }
    }

    const existingPoolSummary = existingPool ? summarizePool(existingPool, nowMs) : null;
    params.poolId = resolvedPoolInfo.poolId;
    params.poolVersion = resolvedPoolInfo.poolVersion;
    if (existingPoolSummary) {
      params.excludedFixtureKeys = existingPoolSummary.usedFixtureKeys;
      params.poolContext = {
        reusedExistingPool: true,
        poolId: existingPoolSummary.poolId,
        poolVersion: existingPoolSummary.poolVersion,
        totalFixtures: existingPoolSummary.totalFixtures,
        usedCount: existingPoolSummary.usedCount,
        unusedShortlistCount: existingPoolSummary.unusedShortlistCount,
        unusedOverflowCount: existingPoolSummary.unusedOverflowCount,
        unusedTotalCount: existingPoolSummary.unusedTotalCount,
        shortlistLimit: existingPoolSummary.shortlistLimit,
        ticketsCount: existingPoolSummary.ticketsCount,
      };
    }

    // Ensure cloud runner does NOT require phone gateway unless explicitly requested
    if (params.usePhoneGateway == null) params.usePhoneGateway = false;

    const jobPayload = {
      id,
      text: String((body && body.text) || '').slice(0, 400),
      params,
    };

    const dispatchRes = await dispatchGitHubWorkflow(env, id, jobPayload, fetchFn);
    if (!dispatchRes.ok) {
      return json({ ok: false, error: dispatchRes.error }, 502);
    }

    // Best-effort lookup of the GitHub Actions run ID
    const ghRun = await lookupLatestWorkflowRun(env, nowMs, fetchFn);

    const jobRecord = {
      id,
      poolId: resolvedPoolInfo.poolId,
      poolVersion: resolvedPoolInfo.poolVersion,
      poolSummary: existingPoolSummary,
      status: 'queued',
      stage: existingPoolSummary
        ? `Queued: Generating next distinct ticket from pool (${existingPoolSummary.unusedTotalCount} unused fixtures remaining)...`
        : 'Queued: GitHub Actions runner starting...',
      started: nowMs,
      updated: nowMs,
      fingerprint: fp,
      backendMode: 'cloudflare_github_actions',
      request: params,
      githubRun: ghRun,
      progress: {
        stageKey: 'queued',
        stageLabel: existingPoolSummary
          ? `Queued: Generating next distinct ticket from pool (${existingPoolSummary.unusedTotalCount} unused remaining)...`
          : 'Queued: GitHub Actions runner starting...',
        percent: 1,
        elapsedSec: 0,
        estimatedRemainingSec: existingPoolSummary ? 45 : 180,
        targetOdds: Number(params.target) || 0,
        targetLocked: false,
        targetEditable: true,
        poolId: resolvedPoolInfo.poolId,
        poolFixturesTotal: existingPoolSummary ? existingPoolSummary.totalFixtures : 0,
        poolFixturesUsed: existingPoolSummary ? existingPoolSummary.usedCount : 0,
        poolFixturesRemaining: existingPoolSummary ? existingPoolSummary.unusedTotalCount : 0,
      },
      counts: {},
      ticket: null,
      booking: null,
      error: '',
    };

    await writeJsonKv(kv, `job:${id}`, jobRecord);
    await writeJsonKv(kv, ACTIVE_KEY, { id, started: nowMs, fingerprint: fp });
    await upsertRecentJobSummary(kv, jobRecord);

    return json({
      ok: true,
      id,
      poolId: resolvedPoolInfo.poolId,
      poolVersion: resolvedPoolInfo.poolVersion,
      poolReused: Boolean(existingPoolSummary),
      poolSummary: existingPoolSummary,
      status: 'queued',
      backendMode: 'cloudflare_github_actions',
      githubRun: ghRun,
    }, 202);
  }

  // GET /jobs/recent — recover active and completed jobs in 1 KV read (compact summaries in meta:recent_jobs)
  if (request.method === 'GET' && pathname === '/jobs/recent') {
    const activeJob = await reconcileActiveJob(env, fetchFn, nowMs);
    const stored = (await readJsonKv(kv, RECENT_JOBS_KEY)) || [];
    const jobs = [];
    for (const item of (Array.isArray(stored) ? stored.slice(0, 15) : [])) {
      if (typeof item === 'string') {
        // Legacy ID-only format fallback
        const rec = await readJsonKv(kv, `job:${item}`);
        if (rec) jobs.push(rec);
      } else if (item && typeof item === 'object' && item.id) {
        if (activeJob && activeJob.id === item.id) {
          jobs.push(activeJob);
        } else {
          jobs.push(item);
        }
      }
    }
    return json({ ok: true, count: jobs.length, jobs }, 200);
  }

  // GET /jobs/:id
  const mGet = /^\/jobs\/([a-zA-Z0-9_-]+)$/.exec(pathname);
  if (request.method === 'GET' && mGet) {
    const id = sanitizeId(mGet[1]);
    let job = await readJsonKv(kv, `job:${id}`);
    if (!job) return json({ ok: false, error: 'Job not found.' }, 404);

    // If still active, only call GitHub / reconcile when heartbeat is stale or lookup cooldown elapsed
    if (!TERMINAL_STATUSES.has(job.status)) {
      const lastUpd = Number(job.updated || job.started || nowMs);
      const lookupDue = (nowMs - Number(job.lastGhLookupMs || 0)) >= 30000;
      if ((!job.githubRun || !job.githubRun.runId) && lookupDue && env.GITHUB_DISPATCH_TOKEN) {
        const foundRun = await lookupLatestWorkflowRun(env, job.started || nowMs, fetchFn);
        job.lastGhLookupMs = nowMs;
        if (foundRun) job.githubRun = foundRun;
        await writeJsonKv(kv, `job:${id}`, job);
      }
      if ((nowMs - lastUpd) > GH_HEARTBEAT_FRESH_MS) {
        await reconcileActiveJob(env, fetchFn, nowMs);
        job = (await readJsonKv(kv, `job:${id}`)) || job;
      }
    }

    return json(job, 200);
  }

  // POST|PATCH /jobs/:id/target
  const mTarget = /^\/jobs\/([a-zA-Z0-9_-]+)\/target$/.exec(pathname);
  if ((request.method === 'POST' || request.method === 'PATCH') && mTarget) {
    const id = sanitizeId(mTarget[1]);
    const job = await readJsonKv(kv, `job:${id}`);
    if (!job) return json({ ok: false, error: 'Job not found.' }, 404);
    let body;
    try {
      body = await request.json();
    } catch (_) {
      return json({ ok: false, error: 'Invalid JSON body.' }, 400);
    }
    const target = Number(body && body.target);
    if (!Number.isFinite(target) || target <= 1.0 || target > 10000) {
      return json({ ok: false, error: 'Invalid target odds (must be > 1.0 and <= 10000).' }, 400);
    }
    const locked = job.targetLocked === true ||
      (job.progress && job.progress.targetLocked === true) ||
      TERMINAL_STATUSES.has(job.status);
    if (locked) {
      return json({
        ok: false,
        targetLocked: true,
        error: 'Selection has already started; target odds are locked for this research run.',
      }, 409);
    }
    job.pendingTarget = target;
    if (job.request && typeof job.request === 'object') job.request.target = target;
    if (job.counts && typeof job.counts === 'object') job.counts.targetOdds = target;
    if (job.progress && typeof job.progress === 'object') job.progress.targetOdds = target;
    job.updated = nowMs;
    await writeJsonKv(kv, `job:${id}`, job);
    return json({ ok: true, id, target, targetLocked: false });
  }

  // DELETE /jobs/:id or POST /jobs/:id/delete — permanently remove a stale/unwanted research job
  // from KV and meta:recent_jobs without touching saved tickets or other jobs.
  const mDeleteJob = /^\/jobs\/([a-zA-Z0-9_-]+)(?:\/delete)?$/.exec(pathname);
  if (mDeleteJob && (request.method === 'DELETE' || (request.method === 'POST' && pathname.endsWith('/delete')))) {
    const id = sanitizeId(mDeleteJob[1]);
    if (!id) return json({ ok: false, error: 'Invalid job ID.' }, 400);
    const job = await readJsonKv(kv, `job:${id}`);
    if (job && job.poolId) {
      const pool = await readJsonKv(kv, `pool:${job.poolId}`);
      if (pool) {
        releasePoolJobReservation(pool, id, nowMs);
        await writeJsonKv(kv, `pool:${job.poolId}`, pool, POOL_TTL_SECONDS);
      }
    }
    await kv.delete(`job:${id}`);
    const active = await readJsonKv(kv, ACTIVE_KEY);
    if (active && (active.id === id || active.jobId === id)) {
      await kv.delete(ACTIVE_KEY);
    }
    const recent = (await readJsonKv(kv, RECENT_JOBS_KEY)) || [];
    if (Array.isArray(recent)) {
      const filtered = recent.filter((item) => {
        const itemId = typeof item === 'string' ? item : (item && (item.id || item.jobId));
        return itemId !== id;
      });
      await writeJsonKv(kv, RECENT_JOBS_KEY, filtered);
    }
    return json({ ok: true, deleted: true, id, jobId: id });
  }

  // POST /jobs/:id/cancel
  const mCancel = /^\/jobs\/([a-zA-Z0-9_-]+)\/cancel$/.exec(pathname);
  if (request.method === 'POST' && mCancel) {
    const id = sanitizeId(mCancel[1]);
    const job = await readJsonKv(kv, `job:${id}`);
    if (!job) return json({ ok: false, error: 'Job not found.' }, 404);
    job.status = 'cancelled';
    job.stage = 'Cancelled by user.';
    job.updated = nowMs;
    await writeJsonKv(kv, `job:${id}`, job);
    await upsertRecentJobSummary(kv, job);
    if (job.poolId) {
      const pool = await readJsonKv(kv, `pool:${job.poolId}`);
      if (pool) {
        releasePoolJobReservation(pool, id, nowMs);
        await writeJsonKv(kv, `pool:${job.poolId}`, pool, POOL_TTL_SECONDS);
      }
    }
    const active = await readJsonKv(kv, ACTIVE_KEY);
    if (active && active.id === id) {
      await kv.delete(ACTIVE_KEY);
    }
    let ghCancelled = false;
    if (job.githubRun && job.githubRun.runId && env.GITHUB_DISPATCH_TOKEN) {
      ghCancelled = await cancelGitHubRun(env, job.githubRun.runId, fetchFn);
    }
    return json({ ok: true, id, cancelled: true, githubRunCancelled: ghCancelled });
  }

  // GET /pools/status — query active research pool status for a sport/date scope
  if (request.method === 'GET' && pathname === '/pools/status') {
    const sportsParam = String(url.searchParams.get('sports') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const scopeParam = String(url.searchParams.get('scope') || 'today').trim().toLowerCase();
    const params = {
      sports: sportsParam,
      scope: scopeParam,
      date: url.searchParams.get('date') || '',
      dateFrom: url.searchParams.get('dateFrom') || '',
      dateTo: url.searchParams.get('dateTo') || '',
    };
    const baseInfo = await computePoolIdentityWorker(params, 1, nowMs);
    const ptr = await readJsonKv(kv, `pool_latest:${baseInfo.baseKey}`);
    if (!ptr || !ptr.poolId) {
      return json({ ok: true, exists: false, poolId: baseInfo.poolId, identity: baseInfo.identity, summary: null });
    }
    const pool = await readJsonKv(kv, `pool:${ptr.poolId}`);
    if (!pool) {
      return json({ ok: true, exists: false, poolId: baseInfo.poolId, identity: baseInfo.identity, summary: null });
    }
    return json({ ok: true, exists: true, poolId: pool.poolId, summary: summarizePool(pool, nowMs) });
  }

  // GET /pools/active — inspect whether any active non-expired master research pool(s) exist
  // (used by BetBrain Settings -> Advanced & Diagnostics and Research AI assistant when ?includeFixtures=1).
  if (request.method === 'GET' && pathname === '/pools/active') {
    const includeFixtures = url.searchParams.get('includeFixtures') === '1' || url.searchParams.get('includeFixtures') === 'true';
    const poolIndex = (await readJsonKv(kv, ACTIVE_POOLS_INDEX_KEY)) || { entries: [] };
    const entries = Array.isArray(poolIndex.entries) ? poolIndex.entries : [];
    const active = [];
    for (const e of entries) {
      if (!e || !e.poolId) continue;
      const pool = await readJsonKv(kv, `pool:${e.poolId}`);
      if (!pool || isWorkerPoolExpired(pool, nowMs)) continue;
      const summary = summarizePool(pool, nowMs);
      const ident = pool.identity || {};
      const item = {
        poolId: pool.poolId,
        poolVersion: Number(pool.poolVersion) || 1,
        sports: Array.isArray(ident.sports) ? ident.sports : [],
        startDate: ident.startDate || '',
        endDate: ident.endDate || '',
        scope: ident.scope || '',
        totalFixtures: summary.totalFixtures,
        usedCount: summary.usedCount,
        unusedTotalCount: summary.unusedTotalCount,
        cursor: summary.cursor,
        expiresAt: Number(pool.expiresAt) || 0,
      };
      if (includeFixtures && Array.isArray(pool.fixtures)) {
        item.fixtures = pool.fixtures.slice(0, 200).map((f) => {
          const cands = Array.isArray(f.candidates) ? f.candidates : (Array.isArray(f.cands) ? f.cands : []);
          const topCand = cands[0] || f.bestCandidate || null;
          return {
            fixtureId: f.fixtureId || 0,
            sport: f.sport || 'football',
            home: f.home || '',
            away: f.away || '',
            league: f.league || '',
            country: f.country || '',
            kickoffTs: Number(f.kickoffTs || f.ts || 0),
            status: f.status || 'available',
            statsSummary: f.statsSummary || null,
            msportStats: (topCand && topCand.msportStats) || f.msportStats || null,
            markets: cands.slice(0, 4).map((c) => ({
              approvedMarketId: c.approvedMarketId || '',
              market: c.resolvedMarketLabel || c.market || '',
              outcome: c.outcome || '',
              odds: Number(c.odds) || 0,
              modelProbability: Number(c.modelProbability ?? c.p) || 0,
              reason: String(c.reason || '').slice(0, 140),
            })),
          };
        });
      }
      active.push(item);
    }
    return json({
      ok: true,
      hasActivePool: active.length > 0,
      count: active.length,
      pools: active,
      checkedAt: nowMs,
    });
  }

  // GET /pools/:poolId — client read of a specific pool's rotation summary & ticket ledger
  const mClientPoolGet = /^\/pools\/([a-zA-Z0-9_-]+)$/.exec(pathname);
  if (request.method === 'GET' && mClientPoolGet) {
    const poolId = sanitizeId(mClientPoolGet[1]);
    const pool = await readJsonKv(kv, `pool:${poolId}`);
    if (!pool) return json({ ok: false, error: 'Pool not found.' }, 404);
    return json({
      ok: true,
      poolId: pool.poolId,
      summary: summarizePool(pool, nowMs),
      tickets: Array.isArray(pool.tickets) ? pool.tickets : [],
    });
  }

  // GET /tickets/deleted — persistent manual deletion tombstones so sync never resurrects deleted tickets
  if (request.method === 'GET' && pathname === '/tickets/deleted') {
    const store = (await readJsonKv(kv, DELETED_TICKETS_KEY)) || { ids: [] };
    return json({ ok: true, ids: Array.isArray(store.ids) ? store.ids : [] });
  }

  // POST /tickets/:id/delete — record manual ticket deletion tombstone
  const mDeleteTicket = /^\/tickets\/([a-zA-Z0-9_-]+)\/delete$/.exec(pathname);
  if (request.method === 'POST' && mDeleteTicket) {
    const ticketId = sanitizeId(mDeleteTicket[1]);
    if (!ticketId) return json({ ok: false, error: 'Invalid ticket id.' }, 400);
    const store = (await readJsonKv(kv, DELETED_TICKETS_KEY)) || { ids: [] };
    const set = new Set(Array.isArray(store.ids) ? store.ids : []);
    set.add(ticketId);
    const ids = [...set].slice(-200);
    await writeJsonKv(kv, DELETED_TICKETS_KEY, { ids, updatedAt: nowMs }, null);
    return json({ ok: true, ticketId, deleted: true });
  }

  // GET /tickets/confirmed-used
  if (request.method === 'GET' && pathname === '/tickets/confirmed-used') {
    const store = (await readJsonKv(kv, CONFIRMED_USED_KEY)) || { tickets: [] };
    return json({ ok: true, count: store.tickets.length, tickets: store.tickets });
  }

  // POST /tickets/:id/confirm-used
  const mConfirmUsed = /^\/tickets\/([a-zA-Z0-9_-]+)\/confirm-used$/.exec(pathname);
  if (request.method === 'POST' && mConfirmUsed) {
    const ticketId = sanitizeId(mConfirmUsed[1]);
    if (!ticketId) return json({ ok: false, error: 'Invalid ticket id.' }, 400);
    let body = {};
    try {
      body = await request.json();
    } catch (_) {}
    const store = (await readJsonKv(kv, CONFIRMED_USED_KEY)) || { tickets: [] };
    const idx = store.tickets.findIndex((t) => t && t.ticketId === ticketId);
    const existing = idx >= 0 ? store.tickets[idx] : null;
    let selections = Array.isArray(body.selections) ? body.selections : (Array.isArray(body.legs) ? body.legs : []);
    let bookingCode = String(body.bookingCode || (existing && existing.bookingCode) || '').trim();
    if (!selections.length) {
      const jf = await readJsonKv(kv, `job:${ticketId}`);
      if (jf && jf.ticket && Array.isArray(jf.ticket.legs)) {
        selections = jf.ticket.legs.map((l) => ({
          fixtureId: l.fixtureId || 0,
          home: l.home || '',
          away: l.away || '',
          league: l.league || '',
          sport: l.sport || 'football',
          approvedMarketId: l.approvedMarketId || '',
          market: l.market || '',
          outcome: l.outcome || '',
          canonicalOutcome: l.canonicalOutcome || '',
          line: l.line != null ? l.line : null,
        }));
        if (!bookingCode && jf.booking && jf.booking.code) bookingCode = String(jf.booking.code).trim();
      }
    }
    const entry = {
      ticketId,
      bookingCode,
      confirmedUsed: true,
      confirmedAt: (existing && existing.confirmedAt) || Number(body.confirmedAt) || nowMs,
      selections: selections.length ? selections : ((existing && existing.selections) || []),
    };
    if (idx >= 0) store.tickets[idx] = entry;
    else store.tickets.push(entry);
    if (store.tickets.length > 50) store.tickets = store.tickets.slice(-50);
    await writeJsonKv(kv, CONFIRMED_USED_KEY, store, null);
    return json({
      ok: true,
      ticketId,
      confirmedUsed: true,
      alreadyConfirmed: !!existing,
      selectionsCount: entry.selections.length,
    });
  }

  // POST /pools/clear — targeted deletion of active master research pool(s), sequential cursor,
  // candidate consumption state, and pool_latest pointers (Part 13 hidden advanced settings control).
  // NEVER touches credentials, confirmed-used tickets, deleted tickets, historical jobs, or entire KV.
  if (request.method === 'POST' && pathname === '/pools/clear') {
    let body = {};
    try {
      body = await request.json();
    } catch (_) {}
    const targetPoolId = body && body.poolId ? sanitizeId(body.poolId) : '';
    const targetBaseKey = body && body.baseKey ? sanitizeId(body.baseKey) : '';

    const poolIndex = (await readJsonKv(kv, ACTIVE_POOLS_INDEX_KEY)) || { entries: [] };
    const entries = Array.isArray(poolIndex.entries) ? poolIndex.entries : [];
    const clearedPoolIds = new Set();
    const clearedBaseKeys = new Set();
    const keptEntries = [];

    for (const e of entries) {
      if (!e || !e.poolId) continue;
      const matchesTarget = (!targetPoolId && !targetBaseKey)
        || (targetPoolId && e.poolId === targetPoolId)
        || (targetBaseKey && e.baseKey === targetBaseKey);
      if (matchesTarget) {
        await kv.delete(`pool:${e.poolId}`);
        clearedPoolIds.add(e.poolId);
        if (e.baseKey) {
          await kv.delete(`pool_latest:${e.baseKey}`);
          clearedBaseKeys.add(e.baseKey);
        }
      } else {
        keptEntries.push(e);
      }
    }

    if (targetPoolId && !clearedPoolIds.has(targetPoolId)) {
      const existing = await readJsonKv(kv, `pool:${targetPoolId}`);
      await kv.delete(`pool:${targetPoolId}`);
      clearedPoolIds.add(targetPoolId);
      if (existing && existing.baseKey) {
        await kv.delete(`pool_latest:${existing.baseKey}`);
        clearedBaseKeys.add(existing.baseKey);
      }
    }
    if (targetBaseKey && !clearedBaseKeys.has(targetBaseKey)) {
      const ptr = await readJsonKv(kv, `pool_latest:${targetBaseKey}`);
      if (ptr && ptr.poolId) {
        await kv.delete(`pool:${ptr.poolId}`);
        clearedPoolIds.add(ptr.poolId);
      }
      await kv.delete(`pool_latest:${targetBaseKey}`);
      clearedBaseKeys.add(targetBaseKey);
    }

    if (keptEntries.length === 0) {
      await kv.delete(ACTIVE_POOLS_INDEX_KEY);
    } else {
      await writeJsonKv(kv, ACTIVE_POOLS_INDEX_KEY, { entries: keptEntries, updatedAt: nowMs }, POOL_TTL_SECONDS);
    }

    // Confirm deletion by verifying cleared keys are gone
    let confirmed = true;
    for (const pid of clearedPoolIds) {
      if (await readJsonKv(kv, `pool:${pid}`)) confirmed = false;
    }
    for (const bk of clearedBaseKeys) {
      if (await readJsonKv(kv, `pool_latest:${bk}`)) confirmed = false;
    }

    return json({
      ok: confirmed,
      cleared: confirmed,
      clearedPoolIds: [...clearedPoolIds],
      clearedBaseKeys: [...clearedBaseKeys],
      clearedAt: nowMs,
    }, confirmed ? 200 : 500);
  }

  return json({ ok: false, error: 'Not found.' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
