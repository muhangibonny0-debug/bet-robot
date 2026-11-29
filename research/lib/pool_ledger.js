'use strict';
// =============================================================================
// PERSISTENT RESEARCH POOL & DISTINCT-TICKET FIXTURE ROTATION LEDGER
// =============================================================================
// Provides deterministic pool identity, ranked shortlist + overflow pool building,
// atomic/race-safe fixture reservation with expiry, idempotent finalization on
// verified ticket completion only, safe shortlist expansion within the original
// researched scope (100 Today / 200 multi-day), and atomic file persistence for
// local/offline execution alongside Cloudflare Workers KV storage.
// =============================================================================

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { norm } = require('./util');
const dates = require('./dates');

const DEFAULT_RESERVATION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const POOL_SCHEMA_VERSION = 1;

function normalizeFixtureIdentity(item) {
  if (!item || typeof item !== 'object') {
    return { fixtureKey: '', fixtureId: 0, altKeys: [] };
  }
  const fid = Number(item.fixtureId || item.matchId || 0);
  const h = norm(item.home || '');
  const a = norm(item.away || '');
  const altKeys = [];
  if (fid > 0) altKeys.push(`id:${fid}`);
  if (h && a) altKeys.push(`teams:${h}|${a}`);
  if (!altKeys.length && item.evKey) altKeys.push(`ev:${String(item.evKey)}`);
  const fixtureKey = altKeys[0] || '';
  return { fixtureKey, fixtureId: fid > 0 ? fid : 0, altKeys };
}

function fixturesShareIdentity(a, b) {
  const ia = typeof a === 'string' ? { altKeys: [a] } : normalizeFixtureIdentity(a);
  const ib = typeof b === 'string' ? { altKeys: [b] } : normalizeFixtureIdentity(b);
  if (!ia.altKeys.length || !ib.altKeys.length) return false;
  const setA = new Set(ia.altKeys);
  return ib.altKeys.some((k) => setA.has(k));
}

/**
 * Compute a stable, deterministic pool identity from request & resolved Kampala date scope.
 * Target odds are intentionally excluded so consecutive tickets with the same or different
 * target odds reuse the same researched fixture pool.
 */
function computePoolIdentity(req = {}, dateScope = null, poolVersion = 1) {
  const ds = dateScope || dates.resolveDateScope(req);
  const limits = dates.getPoolLimitsForScope(ds);
  const sports = Array.isArray(req.sports)
    ? [...new Set(req.sports.map((s) => String(s || '').toLowerCase().trim()).filter(Boolean))].sort()
    : [];
  const markets = Array.isArray(req.markets)
    ? [...new Set(req.markets.map((m) => String(m || '').toLowerCase().trim()).filter(Boolean))].sort()
    : [];
  const version = Math.max(1, Number(poolVersion) || 1);

  const identity = {
    schemaVersion: POOL_SCHEMA_VERSION,
    sports,
    scope: String(ds.scope || req.scope || 'today').toLowerCase(),
    startDate: String(ds.startDate || ''),
    endDate: String(ds.endDate || ds.startDate || ''),
    timezone: String(ds.timezone || dates.KAMPALA_TZ),
    researchScopeLimit: limits.researchScopeLimit,
    initialShortlistLimit: limits.initialShortlistLimit,
    markets,
    poolVersion: version,
  };

  const baseCanonical = JSON.stringify({
    sports: identity.sports,
    scope: identity.scope,
    startDate: identity.startDate,
    endDate: identity.endDate,
    timezone: identity.timezone,
    researchScopeLimit: identity.researchScopeLimit,
    markets: identity.markets,
  });
  const baseKey = crypto.createHash('sha256').update(baseCanonical).digest('hex').slice(0, 12);
  const poolId = `pool_${baseKey}_v${version}`;

  return { poolId, baseKey, poolVersion: version, identity };
}

/**
 * Build a ranked fixture pool from evaluated qualifying candidates and researched events.
 * Groups candidates by fixture identity, ranks fixtures by their strongest qualifying candidate
 * score (tie-breaking by probability and MSport popularity order), and assigns:
 *   - tier: 'shortlist' for positions 1..initialShortlistLimit (50 Today / 100 multi-day)
 *   - tier: 'overflow'  for positions > initialShortlistLimit up to researchScopeLimit (100 / 200)
 */
function buildRankedFixturePool({
  poolIdentity,
  allEvents = [],
  qualifyingCandidates = [],
  nowMs = Date.now(),
}) {
  const idInfo = poolIdentity || computePoolIdentity({}, null, 1);
  const initialShortlistLimit = idInfo.identity.initialShortlistLimit || 50;
  const researchScopeLimit = idInfo.identity.researchScopeLimit || 100;

  // Index events by evKey and fixtureKey for metadata enrichment
  const evByKey = new Map();
  for (const ev of allEvents || []) {
    if (!ev) continue;
    if (ev.key) evByKey.set(ev.key, ev);
    const id = normalizeFixtureIdentity(ev);
    for (const k of id.altKeys) {
      if (!evByKey.has(k)) evByKey.set(k, ev);
    }
  }

  // Group qualifying candidates by normalized fixture identity (deduplicating fixtures)
  const fixtureGroups = new Map(); // canonicalFixtureKey -> { meta, cands[], bestScore, bestP, msportOrder }
  const aliasToCanonical = new Map();

  for (const c of qualifyingCandidates || []) {
    if (!c || typeof c !== 'object') continue;
    const srcEv = (c.evKey && evByKey.get(c.evKey)) || null;
    const mergedForId = {
      fixtureId: c.fixtureId || (srcEv && srcEv.stats && srcEv.stats.fixtureId) || (srcEv && srcEv.matchId) || 0,
      matchId: c.matchId || (srcEv && srcEv.matchId) || 0,
      home: c.home || (srcEv && srcEv.home) || '',
      away: c.away || (srcEv && srcEv.away) || '',
      evKey: c.evKey || (srcEv && srcEv.key) || '',
    };
    const normId = normalizeFixtureIdentity(mergedForId);
    if (!normId.fixtureKey) continue;

    let canonical = null;
    for (const ak of normId.altKeys) {
      if (aliasToCanonical.has(ak)) {
        canonical = aliasToCanonical.get(ak);
        break;
      }
    }
    if (!canonical) canonical = normId.fixtureKey;
    for (const ak of normId.altKeys) aliasToCanonical.set(ak, canonical);

    if (!fixtureGroups.has(canonical)) {
      fixtureGroups.set(canonical, {
        fixtureKey: canonical,
        fixtureId: normId.fixtureId,
        altKeys: new Set(normId.altKeys),
        sport: String(c.sport || (srcEv && srcEv.sport) || 'football').toLowerCase(),
        home: mergedForId.home,
        away: mergedForId.away,
        league: String(c.league || (srcEv && srcEv.league) || ''),
        country: String(c.country || (srcEv && srcEv.country) || ''),
        kickoffTs: Number(c.ts || (srcEv && srcEv.ts) || 0),
        url: String(c.url || (srcEv && srcEv.url) || ''),
        evKey: mergedForId.evKey,
        msportOrder: srcEv && typeof srcEv.msportOrder === 'number' ? srcEv.msportOrder : 999999,
        bestScore: -Infinity,
        bestP: 0,
        cands: [],
      });
    }
    const g = fixtureGroups.get(canonical);
    for (const ak of normId.altKeys) g.altKeys.add(ak);
    if (!g.fixtureId && normId.fixtureId) g.fixtureId = normId.fixtureId;
    if (!g.url && (c.url || (srcEv && srcEv.url))) g.url = String(c.url || (srcEv && srcEv.url) || '');

    const score = Number(c.score) || 0;
    const p = Number(c.p) || 0;
    if (score > g.bestScore || (Math.abs(score - g.bestScore) <= 1e-9 && p > g.bestP)) {
      g.bestScore = score;
      g.bestP = p;
    }
    // Store compact candidate snapshot for fast subsequent-ticket selection & revalidation
    g.cands.push({
      evKey: mergedForId.evKey || canonical,
      fixtureId: g.fixtureId,
      sport: g.sport,
      home: g.home,
      away: g.away,
      league: g.league,
      country: g.country,
      ts: g.kickoffTs,
      url: g.url,
      market: c.market || '',
      outcome: c.outcome || '',
      marketFamily: c.marketFamily || '',
      approvedMarketId: c.approvedMarketId || '',
      approvedMarketName: c.approvedMarketName || '',
      canonicalOutcome: c.canonicalOutcome || '',
      period: c.period || 'ft',
      side: c.side || '',
      teamSide: c.teamSide || '',
      dir: c.dir || '',
      line: c.line != null ? c.line : null,
      yesNo: c.yesNo || '',
      odds: Number(c.odds),
      p: Number(c.p),
      score,
      confidenceScore: c.confidenceScore != null ? Number(c.confidenceScore) : null,
      modelProbability: c.modelProbability != null ? Number(c.modelProbability) : Number(c.p),
      modelLimitation: c.modelLimitation || '',
      reason: String(c.reason || '').slice(0, 180),
      facts: String(c.facts || '').slice(0, 180),
      highOddsVerification: c.highOddsVerification || null,
    });
  }

  // Sort fixtures strictly by strongest qualifying candidate score, then probability, then MSport order
  const rankedGroups = [...fixtureGroups.values()]
    .sort((a, b) => {
      if (Math.abs(b.bestScore - a.bestScore) > 1e-9) return b.bestScore - a.bestScore;
      if (Math.abs(b.bestP - a.bestP) > 1e-9) return b.bestP - a.bestP;
      return a.msportOrder - b.msportOrder;
    })
    .slice(0, researchScopeLimit);

  const fixtures = rankedGroups.map((g, idx) => {
    const pos = idx + 1;
    // Keep up to top 3 non-duplicate candidates per fixture to keep KV payload compact
    const sortedCands = g.cands
      .sort((a, b) => (b.score - a.score) || (b.p - a.p))
      .slice(0, 3);
    return {
      fixtureKey: g.fixtureKey,
      fixtureId: g.fixtureId,
      altKeys: [...g.altKeys],
      sport: g.sport,
      home: g.home,
      away: g.away,
      league: g.league,
      country: g.country,
      kickoffTs: g.kickoffTs,
      url: g.url,
      evKey: g.evKey || g.fixtureKey,
      poolId: idInfo.poolId,
      poolPosition: pos,
      tier: pos <= initialShortlistLimit ? 'shortlist' : 'overflow',
      eligible: true,
      assigned: false,
      ticketIds: [],
      reservedByJobId: null,
      reservedUntil: 0,
      stale: false,
      exclusionReason: '',
      bestScore: Math.round(g.bestScore * 10000) / 10000,
      bestCandidates: sortedCands,
    };
  });

  const shortlistCount = fixtures.filter((f) => f.tier === 'shortlist').length;
  const overflowCount = fixtures.filter((f) => f.tier === 'overflow').length;

  return {
    poolId: idInfo.poolId,
    baseKey: idInfo.baseKey,
    poolVersion: idInfo.poolVersion,
    identity: idInfo.identity,
    createdAt: nowMs,
    updatedAt: nowMs,
    researchScopeLimit,
    researchScopeActualCount: Array.isArray(allEvents) ? allEvents.length : fixtures.length,
    shortlistLimit: initialShortlistLimit,
    expandedShortlistLimit: initialShortlistLimit,
    shortlistExpansions: 0,
    shortlistCount,
    overflowCount,
    fixtures,
    tickets: [],
    reservations: {},
  };
}

/**
 * Remove expired reservations from a pool so failed/abandoned jobs never permanently lock fixtures.
 */
function pruneExpiredReservations(pool, nowMs = Date.now()) {
  if (!pool || typeof pool !== 'object') return 0;
  let pruned = 0;
  const resMap = pool.reservations && typeof pool.reservations === 'object' ? pool.reservations : {};
  const expiredJobs = new Set();
  for (const [jobId, rec] of Object.entries(resMap)) {
    if (!rec || (Number(rec.expiresAt) || 0) <= nowMs) {
      expiredJobs.add(jobId);
      delete resMap[jobId];
      pruned++;
    }
  }
  pool.reservations = resMap;
  for (const f of (pool.fixtures || [])) {
    if (f.reservedByJobId && (expiredJobs.has(f.reservedByJobId) || (Number(f.reservedUntil) || 0) <= nowMs)) {
      f.reservedByJobId = null;
      f.reservedUntil = 0;
    }
  }
  return pruned;
}

/**
 * Compute all currently unavailable fixture identity keys (assigned to finalized tickets
 * OR actively reserved by another non-expired job).
 */
function collectUnavailableFixtureKeys(pool, nowMs = Date.now(), excludeJobId = '') {
  pruneExpiredReservations(pool, nowMs);
  const usedKeys = new Set();
  for (const f of (pool.fixtures || [])) {
    const reservedByOther = Boolean(
      f.reservedByJobId &&
      f.reservedByJobId !== excludeJobId &&
      (Number(f.reservedUntil) || 0) > nowMs
    );
    if (f.assigned || reservedByOther) {
      if (f.fixtureKey) usedKeys.add(f.fixtureKey);
      for (const ak of (f.altKeys || [])) usedKeys.add(ak);
    }
  }
  for (const t of (pool.tickets || [])) {
    if (!t || t.status !== 'finalized') continue;
    for (const k of (t.fixtureKeys || [])) usedKeys.add(k);
  }
  return usedKeys;
}

/**
 * Return the current unused eligible fixtures in the pool, separated into
 * active shortlist vs overflow (remaining ranked candidates from the researched scope).
 */
function getAvailablePoolSlice(pool, nowMs = Date.now(), opts = {}) {
  if (!pool || typeof pool !== 'object') {
    return {
      poolId: '',
      totalFixtures: 0,
      usedCount: 0,
      staleCount: 0,
      reservedCount: 0,
      unusedShortlist: [],
      unusedOverflow: [],
      unusedTotalCount: 0,
      usedFixtureKeys: [],
      canExpand: false,
      exhausted: true,
    };
  }
  const excludeJobId = String(opts.jobId || '');
  pruneExpiredReservations(pool, nowMs);
  const usedSet = collectUnavailableFixtureKeys(pool, nowMs, excludeJobId);

  const unusedShortlist = [];
  const unusedOverflow = [];
  let usedCount = 0;
  let staleCount = 0;
  let reservedCount = 0;

  for (const f of (pool.fixtures || [])) {
    if (f.assigned) {
      usedCount++;
      continue;
    }
    if (f.reservedByJobId && f.reservedByJobId !== excludeJobId && (Number(f.reservedUntil) || 0) > nowMs) {
      reservedCount++;
      continue;
    }
    if (!f.eligible || f.stale) {
      staleCount++;
      continue;
    }
    // Kickoff check: skip fixtures that have already started > 5 min ago when checking live availability
    if (opts.checkKickoff && f.kickoffTs > 0 && f.kickoffTs < nowMs - 5 * 60 * 1000) {
      f.stale = true;
      f.exclusionReason = 'kickoff_passed';
      staleCount++;
      continue;
    }
    if (f.tier === 'shortlist') unusedShortlist.push(f);
    else unusedOverflow.push(f);
  }

  return {
    poolId: pool.poolId,
    totalFixtures: (pool.fixtures || []).length,
    usedCount,
    staleCount,
    reservedCount,
    unusedShortlist,
    unusedOverflow,
    unusedTotalCount: unusedShortlist.length + unusedOverflow.length,
    usedFixtureKeys: [...usedSet],
    canExpand: unusedOverflow.length > 0,
    exhausted: (unusedShortlist.length + unusedOverflow.length) === 0,
  };
}

/**
 * Safely expand the active rotation shortlist into the remaining ranked overflow fixtures
 * already discovered/researched in this pool (never exceeding the original research scope
 * and never repeating assigned fixtures).
 */
function expandShortlist(pool, expandBy = 0, nowMs = Date.now()) {
  if (!pool || !Array.isArray(pool.fixtures)) {
    return { expanded: false, promotedCount: 0, remainingOverflow: 0 };
  }
  pruneExpiredReservations(pool, nowMs);
  const unusedOverflow = pool.fixtures.filter(
    (f) => f.tier === 'overflow' && f.eligible && !f.stale && !f.assigned && !f.reservedByJobId
  );
  if (!unusedOverflow.length) {
    return { expanded: false, promotedCount: 0, remainingOverflow: 0 };
  }
  const batchSize = expandBy > 0 ? Math.min(expandBy, unusedOverflow.length) : unusedOverflow.length;
  const toPromote = unusedOverflow.slice(0, batchSize);
  for (const f of toPromote) {
    f.tier = 'shortlist';
  }
  pool.shortlistExpansions = (pool.shortlistExpansions || 0) + 1;
  pool.expandedShortlistLimit = Math.min(
    pool.researchScopeLimit || 200,
    (pool.expandedShortlistLimit || pool.shortlistLimit || 50) + toPromote.length
  );
  pool.shortlistCount = pool.fixtures.filter((f) => f.tier === 'shortlist').length;
  pool.overflowCount = pool.fixtures.filter((f) => f.tier === 'overflow').length;
  pool.updatedAt = nowMs;
  return {
    expanded: true,
    promotedCount: toPromote.length,
    remainingOverflow: unusedOverflow.length - toPromote.length,
    expandedShortlistLimit: pool.expandedShortlistLimit,
  };
}

/**
 * Atomically check and reserve a set of fixture keys for a job before/during booking.
 * Rejects the entire reservation if ANY fixture is already assigned to a finalized ticket
 * or actively reserved by a different job.
 */
function reserveFixturesForJob(pool, jobId, fixtureItemsOrKeys, nowMs = Date.now(), ttlMs = DEFAULT_RESERVATION_TTL_MS) {
  if (!pool || !jobId) return { ok: false, error: 'Missing pool or jobId.', conflicts: [] };
  pruneExpiredReservations(pool, nowMs);

  const requestedKeys = (Array.isArray(fixtureItemsOrKeys) ? fixtureItemsOrKeys : [])
    .map((x) => (typeof x === 'string' ? x : normalizeFixtureIdentity(x).fixtureKey))
    .filter(Boolean);
  if (!requestedKeys.length) return { ok: false, error: 'No fixtures to reserve.', conflicts: [] };

  const matchedFixtures = [];
  const conflicts = [];
  for (const rk of requestedKeys) {
    const f = (pool.fixtures || []).find(
      (item) => item.fixtureKey === rk || (Array.isArray(item.altKeys) && item.altKeys.includes(rk))
    );
    if (!f) continue;
    if (f.assigned) {
      conflicts.push({ fixtureKey: f.fixtureKey, reason: 'already_assigned', ticketIds: f.ticketIds || [] });
      continue;
    }
    if (f.reservedByJobId && f.reservedByJobId !== jobId && (Number(f.reservedUntil) || 0) > nowMs) {
      conflicts.push({ fixtureKey: f.fixtureKey, reason: 'reserved_by_other_job', jobId: f.reservedByJobId });
      continue;
    }
    matchedFixtures.push(f);
  }

  if (conflicts.length) {
    return {
      ok: false,
      error: `Cannot reserve fixtures: ${conflicts.length} fixture(s) already assigned or reserved.`,
      conflicts,
    };
  }

  const expiresAt = nowMs + Math.max(60000, Number(ttlMs) || DEFAULT_RESERVATION_TTL_MS);
  const reservedKeys = [];
  for (const f of matchedFixtures) {
    f.reservedByJobId = jobId;
    f.reservedUntil = expiresAt;
    reservedKeys.push(f.fixtureKey);
  }
  pool.reservations = pool.reservations || {};
  pool.reservations[jobId] = {
    jobId,
    fixtureKeys: reservedKeys,
    reservedAt: nowMs,
    expiresAt,
  };
  pool.updatedAt = nowMs;
  return { ok: true, reservedKeys, expiresAt };
}

/**
 * Release any temporary reservation held by a job that failed, cancelled, or timed out.
 * Never touches permanently finalized tickets.
 */
function releaseJobReservation(pool, jobId, nowMs = Date.now()) {
  if (!pool || !jobId) return { ok: false, releasedCount: 0 };
  let releasedCount = 0;
  for (const f of (pool.fixtures || [])) {
    if (f.reservedByJobId === jobId) {
      f.reservedByJobId = null;
      f.reservedUntil = 0;
      releasedCount++;
    }
  }
  if (pool.reservations && pool.reservations[jobId]) {
    delete pool.reservations[jobId];
  }
  pool.updatedAt = nowMs;
  return { ok: true, releasedCount };
}

/**
 * Mark fixtures permanently assigned to a verified, finalized ticket.
 * Idempotent: calling again with the same ticketId will not duplicate ticket entries or fail.
 */
function finalizeTicketAllocation(pool, {
  ticketId,
  bookingCode = '',
  combinedOdds = 0,
  targetOdds = 0,
  legs = [],
  nowMs = Date.now(),
}) {
  if (!pool || !ticketId) return { ok: false, error: 'Missing pool or ticketId.' };
  pruneExpiredReservations(pool, nowMs);

  pool.tickets = Array.isArray(pool.tickets) ? pool.tickets : [];
  const existing = pool.tickets.find((t) => t && t.ticketId === ticketId);
  if (existing && existing.status === 'finalized') {
    releaseJobReservation(pool, ticketId, nowMs);
    return { ok: true, alreadyFinalized: true, assignedKeys: existing.fixtureKeys || [] };
  }

  const legIds = (Array.isArray(legs) ? legs : [])
    .map((l) => normalizeFixtureIdentity(l))
    .filter((x) => x.fixtureKey);

  // Verify no leg is already assigned to a DIFFERENT finalized ticket
  const conflicts = [];
  for (const lid of legIds) {
    const f = (pool.fixtures || []).find(
      (item) => item.fixtureKey === lid.fixtureKey || (Array.isArray(item.altKeys) && lid.altKeys.some((k) => item.altKeys.includes(k)))
    );
    if (f && f.assigned && !(f.ticketIds || []).includes(ticketId)) {
      conflicts.push({ fixtureKey: f.fixtureKey, existingTicketIds: f.ticketIds });
    }
  }
  if (conflicts.length) {
    return {
      ok: false,
      error: `Duplicate fixture assignment blocked: ${conflicts.length} fixture(s) already finalized in another ticket.`,
      conflicts,
    };
  }

  const assignedKeys = [];
  for (const lid of legIds) {
    for (const ak of lid.altKeys) assignedKeys.push(ak);
    const f = (pool.fixtures || []).find(
      (item) => item.fixtureKey === lid.fixtureKey || (Array.isArray(item.altKeys) && lid.altKeys.some((k) => item.altKeys.includes(k)))
    );
    if (f) {
      f.assigned = true;
      f.reservedByJobId = null;
      f.reservedUntil = 0;
      f.ticketIds = Array.isArray(f.ticketIds) ? f.ticketIds : [];
      if (!f.ticketIds.includes(ticketId)) f.ticketIds.push(ticketId);
    }
  }

  if (pool.reservations && pool.reservations[ticketId]) {
    delete pool.reservations[ticketId];
  }

  const uniqueAssignedKeys = [...new Set(assignedKeys)];
  pool.tickets.push({
    ticketId,
    bookingCode: String(bookingCode || '').trim(),
    status: 'finalized',
    combinedOdds: Number(combinedOdds) || 0,
    targetOdds: Number(targetOdds) || 0,
    legsCount: legIds.length,
    finalizedAt: nowMs,
    fixtureKeys: uniqueAssignedKeys,
  });
  pool.updatedAt = nowMs;

  return { ok: true, alreadyFinalized: false, assignedKeys: uniqueAssignedKeys };
}

function markFixtureStale(pool, fixtureOrKey, reason = 'markets_unavailable', nowMs = Date.now()) {
  if (!pool || !Array.isArray(pool.fixtures)) return false;
  const id = typeof fixtureOrKey === 'string' ? { fixtureKey: fixtureOrKey, altKeys: [fixtureOrKey] } : normalizeFixtureIdentity(fixtureOrKey);
  if (!id.fixtureKey) return false;
  let updated = false;
  for (const f of pool.fixtures) {
    if (f.fixtureKey === id.fixtureKey || (Array.isArray(f.altKeys) && id.altKeys.some((k) => f.altKeys.includes(k)))) {
      f.stale = true;
      f.eligible = false;
      f.exclusionReason = String(reason || 'stale');
      updated = true;
    }
  }
  if (updated) pool.updatedAt = nowMs;
  return updated;
}

/**
 * Atomic file-backed PoolStore for local_server.js, offline runs, and tests.
 * Survives app restarts and runner interruptions cleanly.
 */
class FilePoolStore {
  constructor(dirPath) {
    this.dirPath = dirPath;
    fs.mkdirSync(this.dirPath, { recursive: true });
    this.indexFile = path.join(this.dirPath, 'pool_index.json');
  }

  _readJson(filePath) {
    try {
      if (!fs.existsSync(filePath)) return null;
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {
      return null;
    }
  }

  _writeJsonAtomic(filePath, data) {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, filePath);
  }

  _loadIndex() {
    return this._readJson(this.indexFile) || { latestByBaseKey: {} };
  }

  _saveIndex(idx) {
    this._writeJsonAtomic(this.indexFile, idx);
  }

  _poolPath(poolId) {
    const clean = String(poolId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return path.join(this.dirPath, `${clean}.json`);
  }

  getPool(poolId) {
    if (!poolId) return null;
    return this._readJson(this._poolPath(poolId));
  }

  getLatestPoolForRequest(req, dateScope = null) {
    const baseInfo = computePoolIdentity(req, dateScope, 1);
    const idx = this._loadIndex();
    const rec = idx.latestByBaseKey[baseInfo.baseKey];
    if (!rec || !rec.poolId) return null;
    return this.getPool(rec.poolId);
  }

  nextPoolIdentityForRequest(req, dateScope = null, { freshPool = false } = {}) {
    const baseInfo = computePoolIdentity(req, dateScope, 1);
    const idx = this._loadIndex();
    const rec = idx.latestByBaseKey[baseInfo.baseKey];
    if (freshPool && rec && rec.poolVersion) {
      return computePoolIdentity(req, dateScope, Number(rec.poolVersion) + 1);
    }
    if (rec && rec.poolVersion) {
      return computePoolIdentity(req, dateScope, Number(rec.poolVersion));
    }
    return baseInfo;
  }

  savePool(pool) {
    if (!pool || !pool.poolId) return;
    this._writeJsonAtomic(this._poolPath(pool.poolId), pool);
    const idx = this._loadIndex();
    idx.latestByBaseKey[pool.baseKey] = {
      poolId: pool.poolId,
      poolVersion: pool.poolVersion,
      updatedAt: pool.updatedAt || Date.now(),
    };
    this._saveIndex(idx);
  }
}

module.exports = {
  DEFAULT_RESERVATION_TTL_MS,
  POOL_SCHEMA_VERSION,
  normalizeFixtureIdentity,
  fixturesShareIdentity,
  computePoolIdentity,
  buildRankedFixturePool,
  pruneExpiredReservations,
  collectUnavailableFixtureKeys,
  getAvailablePoolSlice,
  expandShortlist,
  reserveFixturesForJob,
  releaseJobReservation,
  finalizeTicketAllocation,
  markFixtureStale,
  FilePoolStore,
};
