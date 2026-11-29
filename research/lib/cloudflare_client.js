'use strict';
// Lightweight zero-dependency HTTP client for reporting BetRobot progress, partial results,
// verified completion, and persistent research-pool rotation state to the Cloudflare Worker
// coordinator, with payload compaction and retry-with-backoff for terminal callbacks.

const TERMINAL_STATUSES = new Set([
  'done', 'partial', 'booking_failed', 'no_qualifying', 'failed', 'cancelled',
  'data_limit_reached', 'gateway_disconnected', 'timed_out', 'pool_exhausted',
]);

function getConfig() {
  const url = String(process.env.CLOUDFLARE_WORKER_URL || '').trim().replace(/\/+$/, '');
  const token = String(process.env.CLOUDFLARE_RUNNER_TOKEN || '').trim();
  return { enabled: Boolean(url && token), url, token };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Strip bulky non-essential arrays from intermediate progress heartbeats so callbacks stay
// fast and well within Cloudflare Worker request/KV limits, while preserving full ticket,
// booking, completionStates, poolSummary, counts, and telemetry on terminal reports.
function compactStateForCallback(state, isTerminal = false) {
  if (!state || typeof state !== 'object') return {};
  const copy = { ...state };
  delete copy._cands;
  if (!isTerminal) {
    // Intermediate heartbeat: omit large fixture-by-fixture summaries
    delete copy.fixturesSummary;
    if (Array.isArray(copy.notes) && copy.notes.length > 20) {
      copy.notes = copy.notes.slice(-20);
    }
  } else {
    // Terminal callback: cap fixturesSummary to compact fields if very large
    if (Array.isArray(copy.fixturesSummary) && copy.fixturesSummary.length > 100) {
      copy.fixturesSummary = copy.fixturesSummary.slice(0, 100);
    }
    if (Array.isArray(copy.notes) && copy.notes.length > 40) {
      copy.notes = copy.notes.slice(-40);
    }
  }
  return copy;
}

async function reportProgress(jobId, state, opts = {}) {
  const cfg = getConfig();
  if (!cfg.enabled || !jobId) return { ok: false, skipped: true };
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : fetch;
  const isTerminal = opts.isTerminal === true || TERMINAL_STATUSES.has(String((state && state.status) || ''));
  const maxAttempts = isTerminal ? Math.max(1, Number(opts.maxAttempts) || 4) : 1;
  const timeoutMs = Number(opts.timeoutMs) || (isTerminal ? 18000 : 10000);
  const backoffBaseMs = Number(opts.backoffBaseMs) || 1000;

  const compact = compactStateForCallback(state, isTerminal);
  const payload = {
    ...compact,
    githubRun: process.env.GITHUB_RUN_ID ? {
      runId: Number(process.env.GITHUB_RUN_ID) || process.env.GITHUB_RUN_ID,
      runNumber: Number(process.env.GITHUB_RUN_NUMBER) || null,
      htmlUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
        ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
        : '',
    } : compact.githubRun || null,
  };
  const bodyStr = JSON.stringify(payload);

  let lastErr = '';
  let lastStatus = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${cfg.url}/jobs/${encodeURIComponent(jobId)}/progress`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Runner-Token': cfg.token,
        },
        body: bodyStr,
        signal: ctrl.signal,
      });
      lastStatus = res.status;
      if (res.ok) {
        const body = await res.json().catch(() => ({}));
        return {
          ok: true,
          delivered: true,
          attempts: attempt,
          cancelRequested: body.cancelRequested === true,
          pendingTarget: body.pendingTarget || null,
          status: body.status || state.status,
          coordinatorVerifiedCompletion: body.coordinatorVerifiedCompletion,
        };
      }
      lastErr = `HTTP ${res.status}`;
      // Do not retry 4xx auth/validation errors
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        return { ok: false, delivered: false, attempts: attempt, status: res.status, error: lastErr };
      }
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < maxAttempts) {
      await sleep(backoffBaseMs * Math.pow(2, attempt - 1));
    }
  }
  return { ok: false, delivered: false, attempts: maxAttempts, status: lastStatus, error: lastErr || 'callback_failed' };
}

async function pollControl(jobId, opts = {}) {
  const cfg = getConfig();
  if (!cfg.enabled || !jobId) return { ok: false, skipped: true };
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : fetch;
  const timeoutMs = Number(opts.timeoutMs) || 6000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${cfg.url}/jobs/${encodeURIComponent(jobId)}/control`, {
      headers: { 'X-Runner-Token': cfg.token },
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
    const body = await res.json().catch(() => ({}));
    return {
      ok: true,
      cancelRequested: body.cancelRequested === true,
      pendingTarget: body.pendingTarget || null,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

async function _runnerPoolPost(endpointPath, bodyObj, opts = {}) {
  const cfg = getConfig();
  if (!cfg.enabled) return { ok: false, skipped: true };
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : fetch;
  const maxAttempts = Math.max(1, Number(opts.maxAttempts) || 3);
  const timeoutMs = Number(opts.timeoutMs) || 15000;
  const payload = JSON.stringify(bodyObj || {});
  let lastErr = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${cfg.url}${endpointPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Runner-Token': cfg.token,
        },
        body: payload,
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, status: res.status, ...data };
      lastErr = data.error || `HTTP ${res.status}`;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        return { ok: false, status: res.status, error: lastErr, ...data };
      }
    } catch (e) {
      lastErr = e && e.message ? e.message : String(e);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < maxAttempts) await sleep(800 * attempt);
  }
  return { ok: false, error: lastErr || 'pool_request_failed' };
}

async function fetchPool(poolId, opts = {}) {
  const cfg = getConfig();
  if (!cfg.enabled || !poolId) return { ok: false, skipped: true };
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : fetch;
  const timeoutMs = Number(opts.timeoutMs) || 12000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${cfg.url}/pools/${encodeURIComponent(poolId)}`, {
      headers: { 'X-Runner-Token': cfg.token },
      signal: ctrl.signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json().catch(() => ({}));
    return { ok: true, pool: data.pool || null, summary: data.summary || null };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

async function savePoolSnapshot(pool, opts = {}) {
  if (!pool || !pool.poolId) return { ok: false, error: 'Missing pool' };
  return _runnerPoolPost(`/pools/${encodeURIComponent(pool.poolId)}/sync`, { pool }, opts);
}

async function reservePoolFixtures(poolId, jobId, fixtureKeys, opts = {}) {
  if (!poolId || !jobId) return { ok: false, error: 'Missing poolId or jobId' };
  return _runnerPoolPost(`/pools/${encodeURIComponent(poolId)}/reserve`, { jobId, fixtureKeys }, opts);
}

async function finalizePoolTicket(poolId, ticketPayload, opts = {}) {
  if (!poolId) return { ok: false, error: 'Missing poolId' };
  return _runnerPoolPost(`/pools/${encodeURIComponent(poolId)}/finalize`, ticketPayload, opts);
}

async function releasePoolReservation(poolId, jobId, opts = {}) {
  if (!poolId || !jobId) return { ok: false, error: 'Missing poolId or jobId' };
  return _runnerPoolPost(`/pools/${encodeURIComponent(poolId)}/release`, { jobId }, opts);
}

module.exports = {
  getConfig,
  compactStateForCallback,
  reportProgress,
  pollControl,
  fetchPool,
  savePoolSnapshot,
  reservePoolFixtures,
  finalizePoolTicket,
  releasePoolReservation,
};
