'use strict';
// =============================================================================
// MASTER RESEARCH POOL & SEQUENTIAL TICKET LEDGER
// =============================================================================
// Implements:
// - Hidden master research pool of up to 100 qualified unique fixtures
//   (capacity is strictly independent of requested combined odds).
// - Competition diversity cap (1..5 qualified fixtures per competition).
// - Structured Part 9 candidate entries (one strongest verified candidate per fixture,
//   no generic handicap field on football entries).
// - Explicit Africa/Kampala expiry rules: individual candidates expire at kickoff
//   (nowMs >= kickoffTs); the pool remains active across multiple days until the
//   latest kickoff among remaining candidates (never resetting at midnight).
// - Explicit candidate lifecycle states: available | reserved | consumed | skipped | unavailable | expired.
// - Sequential cursor-based ticket construction with live BangBet recheck, odds refresh,
//   atomic reservation locking, safe rollback on transient failure, and idempotent
//   consumption + cursor advancement ONLY after final slip verification succeeds.
// - Clean targeted pool clearing for the hidden advanced settings control.
// =============================================================================

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { norm } = require('./util');
const dates = require('./dates');
const { competitionKeyForEvent } = require('./league_priority');
const { maxSelectionsForTarget } = require('./ticket');

const DEFAULT_RESERVATION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MASTER_POOL_MAX_CAPACITY = 200;
const DEFAULT_MAX_PER_COMPETITION = 5;
const MAX_TICKET_SELECTIONS = 50;
const POOL_SCHEMA_VERSION = 2;

const CANDIDATE_STATUS = Object.freeze({
  AVAILABLE: 'available',
  RESERVED: 'reserved',
  CONSUMED: 'consumed',
  SKIPPED: 'skipped',
  UNAVAILABLE: 'unavailable',
  EXPIRED: 'expired',
});

function normalizeFixtureIdentity(item) {
  if (!item || typeof item !== 'object') {
    return { fixtureKey: '', fixtureId: 0, altKeys: [] };
  }
  const fid = Number(item.fixtureId || item.matchId || 0);
  const h = norm(item.home || item.homeTeam || '');
  const a = norm(item.away || item.awayTeam || '');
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

function normalizeCandidateStatus(f, nowMs = Date.now()) {
  if (!f || typeof f !== 'object') return CANDIDATE_STATUS.UNAVAILABLE;
  if (f.status && Object.values(CANDIDATE_STATUS).includes(f.status)) {
    if (f.status === CANDIDATE_STATUS.RESERVED && f.reservedUntil && Number(f.reservedUntil) <= nowMs) {
      return CANDIDATE_STATUS.AVAILABLE;
    }
    return f.status;
  }
  if (f.assigned || f.consumed) return CANDIDATE_STATUS.CONSUMED;
  if (f.reservedByJobId && (Number(f.reservedUntil) || 0) > nowMs) return CANDIDATE_STATUS.RESERVED;
  if (f.stale || f.eligible === false) {
    return f.exclusionReason === 'kickoff_arrived' || f.exclusionReason === 'kickoff_passed'
      ? CANDIDATE_STATUS.EXPIRED
      : CANDIDATE_STATUS.UNAVAILABLE;
  }
  return CANDIDATE_STATUS.AVAILABLE;
}

/**
 * Compute deterministic pool identity from request sports + Kampala date range + market filters.
 * Requested combined odds (`req.target`) are NEVER included so different odds targets (20, 50, 100, 200)
 * reuse the exact same master research pool.
 */
function computePoolIdentity(req = {}, dateScope = null, poolVersion = 1) {
  const ds = dateScope || dates.resolveDateScope(req);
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
    masterPoolMaxCapacity: MASTER_POOL_MAX_CAPACITY,
    researchScopeLimit: MASTER_POOL_MAX_CAPACITY,
    initialShortlistLimit: MASTER_POOL_MAX_CAPACITY,
    markets,
    poolVersion: version,
  };

  const baseCanonical = JSON.stringify({
    sports: identity.sports,
    startDate: identity.startDate,
    endDate: identity.endDate,
    timezone: identity.timezone,
    masterPoolMaxCapacity: MASTER_POOL_MAX_CAPACITY,
    markets: identity.markets,
  });
  const baseKey = crypto.createHash('sha256').update(baseCanonical).digest('hex').slice(0, 12);
  const poolId = `pool_${baseKey}_v${version}`;

  return { poolId, baseKey, poolVersion: version, identity };
}

/**
 * Compute pool expiry timestamp: the latest scheduled kickoff among remaining
 * non-consumed, non-unavailable candidates. Multi-day pools NEVER expire at midnight.
 */
function computePoolExpiresAt(fixtures = []) {
  let maxRemaining = 0;
  let maxAny = 0;
  for (const f of (fixtures || [])) {
    if (!f) continue;
    const ko = Number(f.kickoffTs || f.ts || 0);
    if (ko > maxAny) maxAny = ko;
    const st = normalizeCandidateStatus(f, 0);
    if (st === CANDIDATE_STATUS.AVAILABLE || st === CANDIDATE_STATUS.RESERVED) {
      if (ko > maxRemaining) maxRemaining = ko;
    }
  }
  return maxRemaining || maxAny || 0;
}

/**
 * Refresh individual candidate expirations in Africa/Kampala time:
 * Each candidate becomes unusable when its kickoff time has arrived (nowMs >= kickoffTs).
 */
function refreshCandidateExpirations(pool, nowMs = Date.now()) {
  if (!pool || !Array.isArray(pool.fixtures)) return { expiredNow: 0, remainingFutureCount: 0, expiresAt: 0 };
  let expiredNow = 0;
  let remainingFutureCount = 0;
  let latestRemainingKickoff = 0;

  for (const f of pool.fixtures) {
    if (!f) continue;
    const st = normalizeCandidateStatus(f, nowMs);
    if (st === CANDIDATE_STATUS.CONSUMED || st === CANDIDATE_STATUS.UNAVAILABLE || st === CANDIDATE_STATUS.SKIPPED) {
      continue;
    }
    const ko = Number(f.kickoffTs || f.ts || 0);
    if (ko > 0 && nowMs >= ko) {
      if (f.status !== CANDIDATE_STATUS.EXPIRED) expiredNow++;
      f.status = CANDIDATE_STATUS.EXPIRED;
      f.stale = true;
      f.eligible = false;
      f.exclusionReason = 'kickoff_arrived';
      f.reservedByJobId = null;
      f.reservedUntil = 0;
      continue;
    }
    if (st === CANDIDATE_STATUS.AVAILABLE || st === CANDIDATE_STATUS.RESERVED) {
      remainingFutureCount++;
      if (ko > latestRemainingKickoff) latestRemainingKickoff = ko;
    }
  }

  pool.expiresAt = latestRemainingKickoff || computePoolExpiresAt(pool.fixtures);
  if (expiredNow > 0) pool.updatedAt = nowMs;
  return { expiredNow, remainingFutureCount, expiresAt: pool.expiresAt };
}

/**
 * Determine whether a master research pool has expired.
 * A pool remains active until the latest scheduled kickoff among its remaining candidates
 * (never expiring prematurely at midnight across multi-day ranges).
 */
function isPoolExpired(pool, nowMs = Date.now()) {
  if (!pool || typeof pool !== 'object' || !Array.isArray(pool.fixtures)) return true;
  if (pool.cleared === true) return true;
  if (!pool.fixtures.length) return true;

  let hasRemainingUsable = false;
  let maxRemainingKickoff = 0;
  for (const f of pool.fixtures) {
    if (!f) continue;
    const st = normalizeCandidateStatus(f, nowMs);
    if (st !== CANDIDATE_STATUS.AVAILABLE && st !== CANDIDATE_STATUS.RESERVED) continue;
    const ko = Number(f.kickoffTs || f.ts || 0);
    if (ko > 0 && nowMs >= ko) continue;
    hasRemainingUsable = true;
    if (ko > maxRemainingKickoff) maxRemainingKickoff = ko;
  }

  if (!hasRemainingUsable) return true;
  if (maxRemainingKickoff > 0 && nowMs >= maxRemainingKickoff) return true;
  return false;
}

/**
 * Explicitly check whether an existing master pool is compatible with a user request.
 * Compatible iff: valid structure, not cleared, not expired, matching sports, matching
 * Kampala date scope (startDate, endDate, scope), and matching market filters.
 * Requested combined odds (`req.target`) do NOT affect compatibility.
 */
function isPoolCompatible(pool, req = {}, dateScope = null, nowMs = Date.now()) {
  if (!pool || typeof pool !== 'object' || !Array.isArray(pool.fixtures) || !pool.identity) {
    return { compatible: false, reason: 'invalid_or_corrupted_pool' };
  }
  if (pool.cleared === true) {
    return { compatible: false, reason: 'pool_cleared' };
  }
  const reqId = computePoolIdentity(req, dateScope, pool.poolVersion || 1);
  const pid = pool.identity || {};
  const reqSports = JSON.stringify(reqId.identity.sports);
  const poolSports = JSON.stringify(Array.isArray(pid.sports) ? [...pid.sports].sort() : []);
  if (reqSports !== poolSports) {
    return { compatible: false, reason: 'incompatible_sports' };
  }
  if (
    String(pid.startDate || '') !== String(reqId.identity.startDate || '') ||
    String(pid.endDate || '') !== String(reqId.identity.endDate || '')
  ) {
    return { compatible: false, reason: 'incompatible_date_range' };
  }
  const reqMarkets = JSON.stringify(reqId.identity.markets);
  const poolMarkets = JSON.stringify(Array.isArray(pid.markets) ? [...pid.markets].sort() : []);
  if (reqMarkets !== poolMarkets) {
    return { compatible: false, reason: 'incompatible_market_filter' };
  }
  if (isPoolExpired(pool, nowMs)) {
    return { compatible: false, reason: 'pool_expired' };
  }
  return { compatible: true, reason: 'compatible_active_pool' };
}

/**
 * Build the hidden master research pool of up to 100 qualified unique fixtures.
 * - Capacity is strictly capped at 100 unique fixtures (independent of requested combined odds).
 * - Retains the single strongest verified candidate per unique fixture.
 * - Enforces competition diversity (up to 5 qualified fixtures per competition by default).
 * - Stores all Part 9 structured fields without attaching generic handicap fields on football.
 */
function buildRankedFixturePool({
  poolIdentity,
  allEvents = [],
  qualifyingCandidates = [],
  nowMs = Date.now(),
  maxCapacity = MASTER_POOL_MAX_CAPACITY,
  maxPerCompetition = DEFAULT_MAX_PER_COMPETITION,
  enforceCompetitionCap = true,
  source = 'betbrain_app',
  isTestPool = false,
}) {
  const idInfo = poolIdentity || computePoolIdentity({}, null, 1);
  const capacity = Math.max(1, Math.min(MASTER_POOL_MAX_CAPACITY, Number(maxCapacity) || MASTER_POOL_MAX_CAPACITY));
  const compCap = Math.max(1, Math.min(5, Number(maxPerCompetition) || DEFAULT_MAX_PER_COMPETITION));

  const evByKey = new Map();
  for (const ev of allEvents || []) {
    if (!ev) continue;
    if (ev.key) evByKey.set(ev.key, ev);
    const id = normalizeFixtureIdentity(ev);
    for (const k of id.altKeys) {
      if (!evByKey.has(k)) evByKey.set(k, ev);
    }
  }

  // Group qualifying candidates by unique fixture identity (1 entry per fixture)
  const fixtureGroups = new Map();
  const aliasToCanonical = new Map();

  const approvedMarkets = require('./approved_markets');

  for (const c of qualifyingCandidates || []) {
    if (!c || typeof c !== 'object') continue;
    const sport = String(c.sport || 'football').toLowerCase();
    // Strictly reject any football candidate carrying a handicap, unapproved market, or missing team identity
    if (sport === 'football') {
      const strict = approvedMarkets.validateFootballLegStrict(c);
      if (!strict.valid) continue;
    }

    const srcEv = (c.evKey && evByKey.get(c.evKey)) || null;
    const mergedForId = {
      fixtureId: c.fixtureId || (srcEv && srcEv.stats && srcEv.stats.fixtureId) || (srcEv && srcEv.matchId) || 0,
      matchId: c.matchId || (srcEv && srcEv.matchId) || 0,
      home: c.home || c.homeTeam || (srcEv && srcEv.home) || '',
      away: c.away || c.awayTeam || (srcEv && srcEv.away) || '',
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
      const league = String(c.league || c.competition || (srcEv && srcEv.league) || '');
      const country = String(c.country || (srcEv && srcEv.country) || '');
      const kickoffTs = Number(c.ts || c.kickoffTs || (srcEv && srcEv.ts) || 0);
      fixtureGroups.set(canonical, {
        fixtureKey: canonical,
        fixtureId: normId.fixtureId,
        altKeys: new Set(normId.altKeys),
        sport,
        home: mergedForId.home,
        away: mergedForId.away,
        league,
        country,
        competitionKey: (srcEv && srcEv.competitionKey) || competitionKeyForEvent({ sport, league, country }),
        kickoffTs,
        url: String(c.url || (srcEv && srcEv.url) || ''),
        evKey: mergedForId.evKey,
        msportOrder: srcEv && typeof srcEv.msportOrder === 'number' ? srcEv.msportOrder : 999999,
        statsSource: String(c.statsSource || (srcEv && srcEv.stats && srcEv.stats.source) || 'msport-ordinary-h2h'),
        statsRetrievedAt: c.statsRetrievedAt || (srcEv && srcEv.stats && srcEv.stats.retrievedAt) || new Date(nowMs).toISOString(),
        statsSummary: c.statsSummary || (srcEv && srcEv.stats ? {
          status: srcEv.stats.status || (srcEv.stats.available ? 'complete' : 'unavailable'),
          homeForm: srcEv.stats.homeForm || '',
          awayForm: srcEv.stats.awayForm || '',
          homePos: srcEv.stats.homePos ?? null,
          awayPos: srcEv.stats.awayPos ?? null,
        } : null),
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

    const compactCand = {
      evKey: mergedForId.evKey || canonical,
      fixtureId: g.fixtureId,
      sport: g.sport,
      home: g.home,
      away: g.away,
      league: g.league,
      country: g.country,
      ts: g.kickoffTs,
      url: g.url,
      market: c.resolvedMarketLabel || c.market || c.bookmakerMarketLabel || '',
      rawMarketName: c.rawMarketName || c.market || c.bookmakerMarketLabel || '',
      rawOutcomeLabel: c.rawOutcomeLabel || c.outcome || c.selectionLabel || '',
      outcome: c.outcome || c.selectionLabel || '',
      marketFamily: c.marketFamily || '',
      approvedMarketId: c.approvedMarketId || '',
      approvedMarketName: c.resolvedMarketLabel || c.approvedMarketName || '',
      ...(c.resolvedMarketLabel ? { resolvedMarketLabel: c.resolvedMarketLabel } : {}),
      ...(c.earlyWinRule ? { earlyWinRule: c.earlyWinRule } : {}),
      canonicalOutcome: c.canonicalOutcome || '',
      period: c.period || 'ft',
      ...(c.side ? { side: c.side } : {}),
      ...(c.teamSide ? { teamSide: c.teamSide } : {}),
      ...(c.selectedTeam ? { selectedTeam: c.selectedTeam } : {}),
      ...(c.dir ? { dir: c.dir } : {}),
      ...(c.line != null ? { line: Number(c.line) } : {}),
      ...(c.yesNo ? { yesNo: c.yesNo } : {}),
      marketId: String(c.marketId || c.bookmakerMarketId || ''),
      outcomeId: String(c.outcomeId || c.selectionId || ''),
      specifier: String(c.specifier || ''),
      ...(Array.isArray(c.marketGroups) && c.marketGroups.length ? { marketGroups: c.marketGroups } : {}),
      odds: Number(c.odds),
      p: Number(c.p),
      score,
      confidenceScore: c.confidenceScore != null ? Number(c.confidenceScore) : null,
      modelProbability: c.modelProbability != null ? Number(c.modelProbability) : Number(c.p),
      modelLimitation: c.modelLimitation || '',
      reason: String(c.reason || '').slice(0, 220),
      pickComment: String(c.pickComment || '').trim(),
      facts: Array.isArray(c.facts) ? c.facts.slice(0, 6) : String(c.facts || '').slice(0, 220),
      highOddsVerification: c.highOddsVerification || null,
      ...(c.msportStats ? { msportStats: c.msportStats } : {}),
    };
    g.cands.push(compactCand);
  }

  // Sort unique fixtures strictly by strongest verified candidate quality, then probability, then MSport order
  const sortedGroups = [...fixtureGroups.values()].sort((a, b) => {
    if (Math.abs(b.bestScore - a.bestScore) > 1e-9) return b.bestScore - a.bestScore;
    if (Math.abs(b.bestP - a.bestP) > 1e-9) return b.bestP - a.bestP;
    return a.msportOrder - b.msportOrder;
  });

  // Enforce competition diversity (<= compCap fixtures per competition) & hard 100-fixture maximum
  const selectedGroups = [];
  const perCompCount = new Map();
  for (const g of sortedGroups) {
    if (selectedGroups.length >= capacity) break;
    if (enforceCompetitionCap) {
      const ck = g.competitionKey || 'other';
      const usedInComp = perCompCount.get(ck) || 0;
      if (usedInComp >= compCap) continue;
      perCompCount.set(ck, usedInComp + 1);
    }
    selectedGroups.push(g);
  }

  const fixtures = selectedGroups.map((g, idx) => {
    const pos = idx + 1;
    // Retain up to 3 distinct verified qualifying candidates per fixture (strongest quality first)
    const sortedCands = [...g.cands].sort((a, b) => (b.score - a.score) || (b.p - a.p));
    const distinctCands = [];
    const seenMk = new Set();
    for (const c of sortedCands) {
      const k = `${c.approvedMarketId || c.market}::${c.canonicalOutcome || c.outcome}`;
      if (seenMk.has(k)) continue;
      seenMk.add(k);
      distinctCands.push(c);
      if (distinctCands.length >= 3) break;
    }
    const primary = distinctCands[0];
    const kickoffIso = g.kickoffTs > 0 ? new Date(g.kickoffTs).toISOString() : '';

    return {
      fixtureKey: g.fixtureKey,
      fixtureId: g.fixtureId,
      altKeys: [...g.altKeys],
      evKey: g.evKey || g.fixtureKey,
      sport: g.sport,
      competition: g.league,
      league: g.league,
      country: g.country,
      competitionKey: g.competitionKey,
      homeTeam: g.home,
      awayTeam: g.away,
      home: g.home,
      away: g.away,
      kickoffTs: g.kickoffTs,
      kickoffIso,
      timezone: dates.KAMPALA_TZ,
      url: g.url,
      statsSource: g.statsSource,
      statsRetrievedAt: g.statsRetrievedAt,
      statsSummary: g.statsSummary,
      statisticalAnalysis: primary.reason || '',
      bookmakerMarketId: primary.marketId || '',
      bookmakerMarketLabel: primary.market,
      approvedMarketId: primary.approvedMarketId,
      approvedMarketName: primary.approvedMarketName,
      ...(primary.resolvedMarketLabel ? { resolvedMarketLabel: primary.resolvedMarketLabel } : {}),
      ...(primary.earlyWinRule ? { earlyWinRule: primary.earlyWinRule } : {}),
      selectionId: primary.outcomeId || '',
      selectionLabel: primary.outcome,
      canonicalOutcome: primary.canonicalOutcome,
      ...(primary.selectedTeam ? { selectedTeam: primary.selectedTeam } : {}),
      ...(primary.teamSide ? { teamSide: primary.teamSide } : {}),
      ...(primary.period ? { period: primary.period } : {}),
      ...(primary.line != null ? { line: primary.line } : {}),
      ...(primary.side ? { side: primary.side } : {}),
      ...(primary.dir ? { dir: primary.dir } : {}),
      ...(primary.yesNo ? { yesNo: primary.yesNo } : {}),
      ...(primary.marketGroups ? { marketGroups: primary.marketGroups } : {}),
      odds: primary.odds,
      initialOdds: primary.odds,
      qualityScore: Math.round(g.bestScore * 10000) / 10000,
      bestScore: Math.round(g.bestScore * 10000) / 10000,
      modelProbability: primary.modelProbability,
      confidenceScore: primary.confidenceScore,
      researchedAt: nowMs,
      marketVerifiedAt: nowMs,
      poolId: idInfo.poolId,
      poolPosition: pos,
      tier: 'shortlist',
      status: CANDIDATE_STATUS.AVAILABLE,
      eligible: true,
      consumed: false,
      consumedByTicketId: null,
      consumedAt: null,
      assigned: false,
      ticketIds: [],
      reservedByJobId: null,
      reservedUntil: 0,
      stale: false,
      exclusionReason: '',
      // Retain up to 3 verified qualifying candidates so ticket construction can pick the strongest
      // non-filler qualifying market on each fixture without sacrificing statistical quality.
      bestCandidates: distinctCands,
    };
  });

  const expiresAt = computePoolExpiresAt(fixtures);

  return {
    poolId: idInfo.poolId,
    baseKey: idInfo.baseKey,
    poolVersion: idInfo.poolVersion,
    schemaVersion: POOL_SCHEMA_VERSION,
    identity: idInfo.identity,
    source: String(source || 'betbrain_app'),
    isTestPool: Boolean(isTestPool),
    cleared: false,
    capacity,
    cursor: 0,
    createdAt: nowMs,
    updatedAt: nowMs,
    expiresAt,
    researchScopeLimit: capacity,
    researchScopeActualCount: Array.isArray(allEvents) ? allEvents.length : fixtures.length,
    shortlistLimit: capacity,
    expandedShortlistLimit: capacity,
    shortlistExpansions: 0,
    shortlistCount: fixtures.length,
    overflowCount: 0,
    competitionsRepresented: perCompCount.size || new Set(fixtures.map((f) => f.competitionKey)).size,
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
      if (f.status === CANDIDATE_STATUS.RESERVED) {
        f.status = CANDIDATE_STATUS.AVAILABLE;
      }
    }
  }
  return pruned;
}

/**
 * Compute all currently unavailable fixture identity keys (consumed in finalized tickets
 * OR actively reserved by another non-expired job).
 */
function collectUnavailableFixtureKeys(pool, nowMs = Date.now(), excludeJobId = '') {
  pruneExpiredReservations(pool, nowMs);
  const usedKeys = new Set();
  for (const f of (pool.fixtures || [])) {
    const st = normalizeCandidateStatus(f, nowMs);
    const reservedByOther = Boolean(
      f.reservedByJobId &&
      f.reservedByJobId !== excludeJobId &&
      (Number(f.reservedUntil) || 0) > nowMs
    );
    if (f.assigned || f.consumed || st === CANDIDATE_STATUS.CONSUMED || reservedByOther) {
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
 * Return the current unused eligible fixtures in the pool starting from cursor / across pool.
 */
function getAvailablePoolSlice(pool, nowMs = Date.now(), opts = {}) {
  if (!pool || typeof pool !== 'object') {
    return {
      poolId: '',
      totalFixtures: 0,
      cursor: 0,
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
  if (opts.checkKickoff !== false) {
    refreshCandidateExpirations(pool, nowMs);
  }
  const usedSet = collectUnavailableFixtureKeys(pool, nowMs, excludeJobId);

  const unusedShortlist = [];
  const unusedOverflow = [];
  let usedCount = 0;
  let staleCount = 0;
  let reservedCount = 0;

  const list = Array.isArray(pool.fixtures) ? pool.fixtures : [];
  for (const f of list) {
    const st = normalizeCandidateStatus(f, nowMs);
    if (f.assigned || f.consumed || st === CANDIDATE_STATUS.CONSUMED) {
      usedCount++;
      continue;
    }
    if (f.reservedByJobId && f.reservedByJobId !== excludeJobId && (Number(f.reservedUntil) || 0) > nowMs) {
      reservedCount++;
      continue;
    }
    if (
      st === CANDIDATE_STATUS.EXPIRED ||
      st === CANDIDATE_STATUS.UNAVAILABLE ||
      st === CANDIDATE_STATUS.SKIPPED ||
      !f.eligible ||
      f.stale
    ) {
      staleCount++;
      continue;
    }
    unusedShortlist.push(f);
  }

  return {
    poolId: pool.poolId,
    totalFixtures: list.length,
    cursor: Math.max(0, Number(pool.cursor) || 0),
    usedCount,
    staleCount,
    reservedCount,
    unusedShortlist,
    unusedOverflow,
    unusedTotalCount: unusedShortlist.length,
    usedFixtureKeys: [...usedSet],
    canExpand: false,
    exhausted: unusedShortlist.length === 0,
  };
}

function expandShortlist(pool, _expandBy = 0, _nowMs = Date.now()) {
  // Master pool is unified (<= 100 qualified fixtures) with no separate overflow tier.
  return {
    expanded: false,
    promotedCount: 0,
    remainingOverflow: 0,
    expandedShortlistLimit: (pool && pool.capacity) || MASTER_POOL_MAX_CAPACITY,
  };
}

/**
 * Build a leg object from a master-pool fixture entry with refreshed odds.
 */
function poolEntryToLeg(entry) {
  const c0 = (Array.isArray(entry.bestCandidates) && entry.bestCandidates[0]) || {};
  const odds = Number(entry.odds || c0.odds);
  return {
    ...c0,
    evKey: entry.evKey || entry.fixtureKey,
    fixtureKey: entry.fixtureKey,
    fixtureId: entry.fixtureId || c0.fixtureId || 0,
    sport: entry.sport || c0.sport || 'football',
    league: entry.competition || entry.league || c0.league || '',
    competition: entry.competition || entry.league || c0.league || '',
    country: entry.country || c0.country || '',
    home: entry.homeTeam || entry.home || c0.home || '',
    away: entry.awayTeam || entry.away || c0.away || '',
    ts: entry.kickoffTs || c0.ts || 0,
    url: entry.url || c0.url || '',
    market: entry.bookmakerMarketLabel || c0.market || '',
    outcome: entry.selectionLabel || c0.outcome || '',
    marketId: entry.bookmakerMarketId || c0.marketId || '',
    outcomeId: entry.selectionId || c0.outcomeId || '',
    approvedMarketId: entry.approvedMarketId || c0.approvedMarketId || '',
    approvedMarketName: entry.approvedMarketName || c0.approvedMarketName || '',
    ...(entry.resolvedMarketLabel ? { resolvedMarketLabel: entry.resolvedMarketLabel } : {}),
    ...(entry.earlyWinRule ? { earlyWinRule: entry.earlyWinRule } : {}),
    canonicalOutcome: entry.canonicalOutcome || c0.canonicalOutcome || '',
    period: entry.period || c0.period || 'ft',
    ...(entry.side ? { side: entry.side } : {}),
    ...(entry.teamSide ? { teamSide: entry.teamSide } : {}),
    ...(entry.selectedTeam ? { selectedTeam: entry.selectedTeam } : {}),
    ...(entry.dir ? { dir: entry.dir } : {}),
    ...(entry.line != null ? { line: entry.line } : {}),
    ...(entry.yesNo ? { yesNo: entry.yesNo } : {}),
    ...(entry.marketGroups ? { marketGroups: entry.marketGroups } : {}),
    odds,
    p: entry.modelProbability != null ? entry.modelProbability : (c0.p || 0.6),
    modelProbability: entry.modelProbability != null ? entry.modelProbability : (c0.modelProbability || 0.6),
    confidenceScore: entry.confidenceScore != null ? entry.confidenceScore : (c0.confidenceScore || 0.7),
    score: entry.qualityScore != null ? entry.qualityScore : (c0.score || 0.6),
    reason: entry.statisticalAnalysis || c0.reason || '',
    pickComment: entry.pickComment || c0.pickComment || '',
    msportStats: entry.msportStats || c0.msportStats || null,
    poolPosition: entry.poolPosition,
  };
}

/**
 * PART 11 — SEQUENTIAL TICKET GENERATION FROM ACTIVE MASTER POOL
 * Starts from pool.cursor, validates kickoff & live BangBet availability/odds
 * sequentially without restarting at index 0, reserves selected candidates atomically,
 * and stops as soon as the requested combined-odds target is reached (or 50 legs /
 * pool candidates exhausted). Does NOT mark candidates consumed or advance pool.cursor
 * until finalizeTicketAllocation is called after final slip verification succeeds.
 */
async function selectSequentialTicketFromPool(pool, {
  jobId,
  targetOdds = 0,
  maxSelections = MAX_TICKET_SELECTIONS,
  nowMs = Date.now(),
  verifyCandidateLive = null,
  reserveTtlMs = DEFAULT_RESERVATION_TTL_MS,
  excludeFixtureKeys = null,
} = {}) {
  if (!pool || !Array.isArray(pool.fixtures)) {
    return { ok: false, status: 'empty', legs: [], totalOdds: 0, reason: 'missing_pool', skipped: [], oddsRefreshed: [] };
  }
  const jid = String(jobId || `job_${nowMs}`);
  const target = Math.max(0, Number(targetOdds) || 0);
  const oddsBasedCap = target > 0 ? maxSelectionsForTarget(target) : MAX_TICKET_SELECTIONS;
  const capLegs = Math.max(1, Math.min(oddsBasedCap, Number(maxSelections) || oddsBasedCap));

  pruneExpiredReservations(pool, nowMs);
  refreshCandidateExpirations(pool, nowMs);

  const poolUsedKeys = collectUnavailableFixtureKeys(pool, nowMs, jid);
  const extraExcluded = new Set(Array.isArray(excludeFixtureKeys) ? excludeFixtureKeys : []);
  const startCursor = Math.max(0, Math.min(pool.fixtures.length, Number(pool.cursor) || 0));
  const selectedEntries = [];
  const selectedLegs = [];
  const usedFixtureKeys = new Set();
  const skipped = [];
  const deferredIndices = [];
  const oddsRefreshed = [];
  let runningOdds = 1;
  let stopReason = 'candidates_exhausted';

  // Evaluate the COMPLETE unused qualified pool: start from startCursor, then wrap around
  // to check any earlier unused (deferred) fixtures — while strictly skipping every
  // allocated/consumed/reserved/excluded fixture so NO fixture can ever repeat across tickets.
  const orderedIndices = [];
  for (let i = startCursor; i < pool.fixtures.length; i++) orderedIndices.push(i);
  for (let i = 0; i < startCursor; i++) orderedIndices.push(i);

  for (const idx of orderedIndices) {
    if (selectedLegs.length >= capLegs) {
      stopReason = 'limit_50_reached';
      break;
    }
    if (target > 0 && runningOdds >= target) {
      stopReason = 'target_reached';
      break;
    }
    if (target <= 0 && selectedLegs.length >= Math.min(10, capLegs)) {
      stopReason = 'count_reached';
      break;
    }

    const entry = pool.fixtures[idx];
    if (!entry) continue;

    // 1. Check status / consumption / prior ticket assignment / concurrency lock (NEVER reuse a match across tickets)
    const entryKeys = [entry.fixtureKey, ...(entry.altKeys || [])].filter(Boolean);
    const st = normalizeCandidateStatus(entry, nowMs);
    if (
      st === CANDIDATE_STATUS.CONSUMED ||
      entry.assigned ||
      entry.consumed ||
      (Array.isArray(entry.ticketIds) && entry.ticketIds.length > 0) ||
      entryKeys.some((k) => poolUsedKeys.has(k))
    ) {
      continue;
    }
    if (st === CANDIDATE_STATUS.UNAVAILABLE || st === CANDIDATE_STATUS.SKIPPED || st === CANDIDATE_STATUS.EXPIRED) {
      continue;
    }
    if (entry.reservedByJobId && entry.reservedByJobId !== jid && (Number(entry.reservedUntil) || 0) > nowMs) {
      skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: 'reserved_by_concurrent_request' });
      continue;
    }
    if (entryKeys.some((k) => extraExcluded.has(k)) || entryKeys.some((k) => usedFixtureKeys.has(k))) {
      skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: 'excluded_already_used_fixture' });
      continue;
    }

    // 2. Check kickoff arrival (Africa/Kampala exact kickoff check)
    const ko = Number(entry.kickoffTs || entry.ts || 0);
    if (ko > 0 && nowMs >= ko) {
      entry.status = CANDIDATE_STATUS.EXPIRED;
      entry.stale = true;
      entry.eligible = false;
      entry.exclusionReason = 'kickoff_arrived';
      skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: 'kickoff_arrived' });
      continue;
    }

    // 3. Duplicate fixture prevention within single ticket
    const fKeys = [entry.fixtureKey, ...(entry.altKeys || [])].filter(Boolean);
    if (fKeys.some((k) => usedFixtureKeys.has(k))) {
      skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: 'duplicate_fixture_in_ticket' });
      continue;
    }

    // 3b. Quality-first pace check across this fixture's verified qualifying candidates:
    // Never waste a slot on a low-odds @1.25-@1.30 pick when the same fixture has a stronger
    // verified qualifying market (e.g. 1x2 Home/Away, Win Either Half, Double Chance) OR
    // when later unused fixtures in the 200-match pool offer stronger verified picks that keep
    // pace with the requested target within the hard leg cap (10 / 17 / 25).
    const remainingSlots = Math.max(1, capLegs - selectedLegs.length);
    const neededPerLeg = (target > 0 && runningOdds < target)
      ? Math.pow(target / runningOdds, 1 / remainingSlots)
      : 1.0;
    let activeCand = (Array.isArray(entry.bestCandidates) && entry.bestCandidates[0]) || null;
    if (target > 0 && Array.isArray(entry.bestCandidates) && entry.bestCandidates.length > 1) {
      const paceFloor = Math.max(1.20, Math.min(neededPerLeg, 2.40));
      const paceMatches = entry.bestCandidates
        .filter((bc) => bc && Number.isFinite(Number(bc.odds)) && Number(bc.odds) >= paceFloor)
        .sort((a, b) => (Number(b.p) || 0) - (Number(a.p) || 0));
      if (paceMatches.length) {
        activeCand = paceMatches[0];
        entry.odds = Number(activeCand.odds);
        entry.bookmakerMarketId = activeCand.marketId || entry.bookmakerMarketId;
        entry.bookmakerMarketLabel = activeCand.market || entry.bookmakerMarketLabel;
        entry.approvedMarketId = activeCand.approvedMarketId || entry.approvedMarketId;
        entry.approvedMarketName = activeCand.approvedMarketName || entry.approvedMarketName;
        entry.selectionId = activeCand.outcomeId || entry.selectionId;
        entry.selectionLabel = activeCand.outcome || entry.selectionLabel;
        entry.canonicalOutcome = activeCand.canonicalOutcome || entry.canonicalOutcome;
        entry.modelProbability = activeCand.modelProbability != null ? activeCand.modelProbability : entry.modelProbability;
        entry.bestCandidates = [activeCand, ...entry.bestCandidates.filter((x) => x !== activeCand)];
      }
    }

    // 4. Enforce minimum individual selection odds (1.20) & dynamic pace check (with full-pool second pass if needed)
    let currentOdds = Number(entry.odds);
    if (!Number.isFinite(currentOdds) || currentOdds < 1.20) {
      skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: 'below_min_odds_1_20' });
      continue;
    }
    const dynamicFloor = Math.max(1.20, Math.min(neededPerLeg, 2.35));
    if (target > 0 && currentOdds < dynamicFloor && neededPerLeg >= 1.32) {
      let strongerRemaining = 0;
      const posInOrder = orderedIndices.indexOf(idx);
      for (let oi = posInOrder + 1; oi < orderedIndices.length; oi++) {
        const j = orderedIndices[oi];
        const fut = pool.fixtures[j];
        if (!fut || fut.assigned || fut.consumed || fut.stale || !fut.eligible) continue;
        const futKeys = [fut.fixtureKey, ...(fut.altKeys || [])].filter(Boolean);
        if (futKeys.some((k) => poolUsedKeys.has(k) || extraExcluded.has(k) || usedFixtureKeys.has(k))) continue;
        const futBest = Array.isArray(fut.bestCandidates)
          ? Math.max(...fut.bestCandidates.filter((bc) => bc && Number.isFinite(Number(bc.odds))).map((bc) => Number(bc.odds) || 0), Number(fut.odds) || 0)
          : (Number(fut.odds) || 0);
        if (futBest >= dynamicFloor) strongerRemaining++;
      }
      if (strongerRemaining >= remainingSlots) {
        deferredIndices.push(idx);
        skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: 'low_pace_deferred_for_stronger_pool_candidates' });
        continue;
      }
    }
    if (typeof verifyCandidateLive === 'function') {
      const check = await verifyCandidateLive(entry, idx);
      if (!check || !check.ok || check.available === false) {
        entry.status = CANDIDATE_STATUS.UNAVAILABLE;
        entry.stale = true;
        entry.eligible = false;
        entry.exclusionReason = (check && check.reason) || 'market_unavailable_on_bangbet';
        skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: entry.exclusionReason });
        continue;
      }
      if (check.odds != null && Number.isFinite(Number(check.odds)) && Number(check.odds) > 1.0) {
        const refreshed = Number(check.odds);
        if (Math.abs(refreshed - currentOdds) > 0.001) {
          oddsRefreshed.push({
            fixtureKey: entry.fixtureKey,
            poolIndex: idx,
            previousOdds: currentOdds,
            refreshedOdds: refreshed,
          });
        }
        currentOdds = refreshed;
        entry.odds = refreshed;
        if (Array.isArray(entry.bestCandidates) && entry.bestCandidates[0]) {
          entry.bestCandidates[0].odds = refreshed;
        }
        entry.marketVerifiedAt = nowMs;
      }
    }

    if (!Number.isFinite(currentOdds) || currentOdds < 1.20) {
      if (!Number.isFinite(currentOdds) || currentOdds <= 1.0) {
        entry.status = CANDIDATE_STATUS.UNAVAILABLE;
        entry.stale = true;
        entry.eligible = false;
        entry.exclusionReason = 'invalid_odds';
        skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: 'invalid_odds' });
      } else {
        skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: 'below_min_odds_1_20' });
      }
      continue;
    }

    // 5. Accept & record in ticket
    for (const k of fKeys) usedFixtureKeys.add(k);
    selectedEntries.push({ entry, poolIndex: idx });
    const leg = poolEntryToLeg(entry);
    leg.odds = currentOdds;
    leg.poolIndex = idx;
    selectedLegs.push(leg);
    runningOdds *= currentOdds;

    if (target > 0 && runningOdds >= target) {
      stopReason = 'target_reached';
      break;
    }
    if (selectedLegs.length >= capLegs) {
      stopReason = 'limit_50_reached';
      break;
    }
  }

  // Second pass over any qualified pool entries that were temporarily deferred for pace:
  // ensures the ENTIRE qualified pool is evaluated before concluding target odds cannot be reached.
  if (target > 0 && runningOdds < target && selectedLegs.length < capLegs && deferredIndices.length > 0) {
    for (const idx of deferredIndices) {
      if (runningOdds >= target) {
        stopReason = 'target_reached';
        break;
      }
      if (selectedLegs.length >= capLegs) {
        stopReason = 'limit_50_reached';
        break;
      }
      const entry = pool.fixtures[idx];
      if (!entry) continue;
      const fKeys = [entry.fixtureKey, ...(entry.altKeys || [])].filter(Boolean);
      if (fKeys.some((k) => usedFixtureKeys.has(k) || poolUsedKeys.has(k) || extraExcluded.has(k))) continue;
      let currentOdds = Number(entry.odds);
      if (!Number.isFinite(currentOdds) || currentOdds < 1.20) continue;

      if (typeof verifyCandidateLive === 'function') {
        const check = await verifyCandidateLive(entry, idx);
        if (!check || !check.ok || check.available === false) {
          entry.status = CANDIDATE_STATUS.UNAVAILABLE;
          entry.stale = true;
          entry.eligible = false;
          entry.exclusionReason = (check && check.reason) || 'market_unavailable_on_bangbet';
          skipped.push({ fixtureKey: entry.fixtureKey, poolIndex: idx, reason: entry.exclusionReason });
          continue;
        }
        if (check.odds != null && Number.isFinite(Number(check.odds)) && Number(check.odds) > 1.0) {
          const refreshed = Number(check.odds);
          if (Math.abs(refreshed - currentOdds) > 0.001) {
            oddsRefreshed.push({
              fixtureKey: entry.fixtureKey,
              poolIndex: idx,
              previousOdds: currentOdds,
              refreshedOdds: refreshed,
            });
          }
          currentOdds = refreshed;
          entry.odds = refreshed;
          if (Array.isArray(entry.bestCandidates) && entry.bestCandidates[0]) {
            entry.bestCandidates[0].odds = refreshed;
          }
          entry.marketVerifiedAt = nowMs;
        }
      }
      if (!Number.isFinite(currentOdds) || currentOdds < 1.20) continue;

      for (const k of fKeys) usedFixtureKeys.add(k);
      selectedEntries.push({ entry, poolIndex: idx });
      const leg = poolEntryToLeg(entry);
      leg.odds = currentOdds;
      leg.poolIndex = idx;
      selectedLegs.push(leg);
      runningOdds *= currentOdds;
      if (runningOdds >= target) {
        stopReason = 'target_reached';
        break;
      }
      if (selectedLegs.length >= capLegs) {
        stopReason = 'limit_50_reached';
        break;
      }
    }
  }

  // Reserve chosen candidates atomically under jobId (status = 'reserved')
  const expiresAt = nowMs + Math.max(60000, Number(reserveTtlMs) || DEFAULT_RESERVATION_TTL_MS);
  const reservedKeys = [];
  for (const { entry } of selectedEntries) {
    entry.status = CANDIDATE_STATUS.RESERVED;
    entry.reservedByJobId = jid;
    entry.reservedUntil = expiresAt;
    reservedKeys.push(entry.fixtureKey);
  }
  if (reservedKeys.length) {
    pool.reservations = pool.reservations || {};
    pool.reservations[jid] = {
      jobId: jid,
      fixtureKeys: reservedKeys,
      reservedAt: nowMs,
      expiresAt,
    };
  }
  pool.updatedAt = nowMs;

  const totalOdds = selectedLegs.length ? Math.round(runningOdds * 10000) / 10000 : 0;
  const targetReached = target > 0 ? runningOdds >= target : selectedLegs.length > 0;
  const limitReached = selectedLegs.length >= capLegs;
  const limitReached50 = false;
  const ok = selectedLegs.length > 0 && (targetReached || target <= 0);
  const status = !selectedLegs.length
    ? 'empty'
    : (targetReached ? 'ready' : 'partial');

  // Quality-first rule: if target was not reached within the odds-based max selections limit,
  // release reservations and return an honest failure (never force a partial ticket).
  if (!ok && reservedKeys.length) {
    releaseJobReservation(pool, jid, nowMs);
  }

  return {
    ok,
    status,
    stopReason: !ok && limitReached ? 'max_selections_limit_reached' : stopReason,
    maxSelectionsAllowed: capLegs,
    startCursor,
    legs: selectedLegs,
    reservedKeys: ok ? reservedKeys : [],
    totalOdds,
    targetOdds: target,
    targetReached,
    limitReached50,
    skipped,
    oddsRefreshed,
    remainingEligibleCount: getAvailablePoolSlice(pool, nowMs, { jobId: jid }).unusedTotalCount,
  };
}

/**
 * Atomically check and reserve a set of fixture keys for a job before/during booking.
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
    const st = normalizeCandidateStatus(f, nowMs);
    if (f.assigned || f.consumed || st === CANDIDATE_STATUS.CONSUMED) {
      conflicts.push({ fixtureKey: f.fixtureKey, reason: 'already_consumed', ticketIds: f.ticketIds || [] });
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
      error: `Cannot reserve fixtures: ${conflicts.length} fixture(s) already consumed or reserved.`,
      conflicts,
    };
  }

  const expiresAt = nowMs + Math.max(60000, Number(ttlMs) || DEFAULT_RESERVATION_TTL_MS);
  const reservedKeys = [];
  for (const f of matchedFixtures) {
    f.status = CANDIDATE_STATUS.RESERVED;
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
 * Never consumes candidates and never advances pool.cursor.
 */
function releaseJobReservation(pool, jobId, nowMs = Date.now()) {
  if (!pool || !jobId) return { ok: false, releasedCount: 0 };
  let releasedCount = 0;
  for (const f of (pool.fixtures || [])) {
    if (f.reservedByJobId === jobId) {
      f.reservedByJobId = null;
      f.reservedUntil = 0;
      if (f.status === CANDIDATE_STATUS.RESERVED && !f.assigned && !f.consumed) {
        f.status = CANDIDATE_STATUS.AVAILABLE;
      }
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
 * Mark fixtures permanently consumed by a verified, finalized ticket AND advance pool.cursor
 * past the consumed candidates. Idempotent on repeated calls with the same ticketId.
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
    return { ok: true, alreadyFinalized: true, assignedKeys: existing.fixtureKeys || [], cursor: pool.cursor || 0 };
  }

  const legIds = (Array.isArray(legs) ? legs : [])
    .map((l) => normalizeFixtureIdentity(l))
    .filter((x) => x.fixtureKey);

  const list = Array.isArray(pool.fixtures) ? pool.fixtures : [];
  const conflicts = [];
  for (const lid of legIds) {
    const f = list.find(
      (item) => item.fixtureKey === lid.fixtureKey || (Array.isArray(item.altKeys) && lid.altKeys.some((k) => item.altKeys.includes(k)))
    );
    if (f && (f.assigned || f.consumed) && !(f.ticketIds || []).includes(ticketId)) {
      conflicts.push({ fixtureKey: f.fixtureKey, existingTicketIds: f.ticketIds });
    }
  }
  if (conflicts.length) {
    return {
      ok: false,
      error: `Duplicate fixture consumption blocked: ${conflicts.length} fixture(s) already finalized in another ticket.`,
      conflicts,
    };
  }

  const assignedKeys = [];
  let maxConsumedIndex = -1;
  for (const lid of legIds) {
    for (const ak of lid.altKeys) assignedKeys.push(ak);
    const idx = list.findIndex(
      (item) => item.fixtureKey === lid.fixtureKey || (Array.isArray(item.altKeys) && lid.altKeys.some((k) => item.altKeys.includes(k)))
    );
    if (idx >= 0) {
      const f = list[idx];
      f.status = CANDIDATE_STATUS.CONSUMED;
      f.consumed = true;
      f.consumedByTicketId = ticketId;
      f.consumedAt = nowMs;
      f.assigned = true;
      f.reservedByJobId = null;
      f.reservedUntil = 0;
      f.ticketIds = Array.isArray(f.ticketIds) ? f.ticketIds : [];
      if (!f.ticketIds.includes(ticketId)) f.ticketIds.push(ticketId);
      if (idx > maxConsumedIndex) maxConsumedIndex = idx;
    }
  }

  // Release any remaining unused reservations held by this ticketId/jobId
  releaseJobReservation(pool, ticketId, nowMs);

  // Advance sequential cursor past consumed candidates and any contiguous non-available entries
  let nextCursor = Math.max(Number(pool.cursor) || 0, maxConsumedIndex + 1);
  while (nextCursor < list.length) {
    const st = normalizeCandidateStatus(list[nextCursor], nowMs);
    if (st === CANDIDATE_STATUS.AVAILABLE || st === CANDIDATE_STATUS.RESERVED) break;
    nextCursor++;
  }
  pool.cursor = nextCursor;

  const uniqueAssignedKeys = [...new Set(assignedKeys)];
  pool.tickets.push({
    ticketId,
    bookingCode: String(bookingCode || '').trim(),
    status: 'finalized',
    combinedOdds: Number(combinedOdds) || 0,
    targetOdds: Number(targetOdds) || 0,
    legsCount: legIds.length,
    finalizedAt: nowMs,
    cursorAfter: pool.cursor,
    fixtureKeys: uniqueAssignedKeys,
  });
  pool.expiresAt = computePoolExpiresAt(list);
  pool.updatedAt = nowMs;

  return { ok: true, alreadyFinalized: false, assignedKeys: uniqueAssignedKeys, cursor: pool.cursor };
}

function markCandidateStatus(pool, fixtureOrKey, status, reason = '', nowMs = Date.now()) {
  if (!pool || !Array.isArray(pool.fixtures)) return false;
  if (!Object.values(CANDIDATE_STATUS).includes(status)) return false;
  const id = typeof fixtureOrKey === 'string'
    ? { fixtureKey: fixtureOrKey, altKeys: [fixtureOrKey] }
    : normalizeFixtureIdentity(fixtureOrKey);
  if (!id.fixtureKey) return false;
  let updated = false;
  for (const f of pool.fixtures) {
    if (f.fixtureKey === id.fixtureKey || (Array.isArray(f.altKeys) && id.altKeys.some((k) => f.altKeys.includes(k)))) {
      f.status = status;
      if (status === CANDIDATE_STATUS.UNAVAILABLE || status === CANDIDATE_STATUS.EXPIRED || status === CANDIDATE_STATUS.SKIPPED) {
        f.stale = true;
        f.eligible = false;
        f.reservedByJobId = null;
        f.reservedUntil = 0;
        if (reason) f.exclusionReason = String(reason);
      } else if (status === CANDIDATE_STATUS.AVAILABLE) {
        f.stale = false;
        f.eligible = true;
        f.reservedByJobId = null;
        f.reservedUntil = 0;
        f.exclusionReason = '';
      }
      updated = true;
    }
  }
  if (updated) {
    pool.expiresAt = computePoolExpiresAt(pool.fixtures);
    pool.updatedAt = nowMs;
  }
  return updated;
}

function markFixtureStale(pool, fixtureOrKey, reason = 'markets_unavailable', nowMs = Date.now()) {
  const status = reason === 'kickoff_arrived' || reason === 'kickoff_passed'
    ? CANDIDATE_STATUS.EXPIRED
    : CANDIDATE_STATUS.UNAVAILABLE;
  return markCandidateStatus(pool, fixtureOrKey, status, reason, nowMs);
}

/**
 * Atomic file-backed PoolStore for local_server.js, offline runs, and isolated tests.
 */
class FilePoolStore {
  constructor(dirPath, opts = {}) {
    this.dirPath = dirPath;
    this.isTestStore = Boolean(opts.isTestStore);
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

  getLatestPoolForRequest(req, dateScope = null, nowMs = Date.now()) {
    const baseInfo = computePoolIdentity(req, dateScope, 1);
    const idx = this._loadIndex();
    const rec = idx.latestByBaseKey[baseInfo.baseKey];
    if (!rec || !rec.poolId) return null;
    const pool = this.getPool(rec.poolId);
    if (!pool) return null;
    const compat = isPoolCompatible(pool, req, dateScope, nowMs);
    if (!compat.compatible) return null;
    return pool;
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
      expiresAt: pool.expiresAt || 0,
    };
    this._saveIndex(idx);
  }

  /**
   * Targeted clear of active master research pool(s), sequential cursor, consumption state,
   * and latestByBaseKey pointers. Never touches unrelated files, credentials, or tickets.
   */
  clearActivePools({ baseKey = null, nowMs = Date.now() } = {}) {
    const idx = this._loadIndex();
    const clearedPoolIds = [];
    const entries = Object.entries(idx.latestByBaseKey || {});
    for (const [bk, rec] of entries) {
      if (baseKey && bk !== baseKey) continue;
      if (rec && rec.poolId) {
        const p = this._poolPath(rec.poolId);
        if (fs.existsSync(p)) {
          fs.unlinkSync(p);
        }
        clearedPoolIds.push(rec.poolId);
      }
      delete idx.latestByBaseKey[bk];
    }
    // Also clean any remaining pool_*.json files when clearing all active pools
    if (!baseKey && fs.existsSync(this.dirPath)) {
      for (const name of fs.readdirSync(this.dirPath)) {
        if (/^pool_[a-zA-Z0-9_-]+\.json$/.test(name)) {
          const full = path.join(this.dirPath, name);
          try { fs.unlinkSync(full); } catch (_) {}
          const pid = name.replace(/\.json$/, '');
          if (!clearedPoolIds.includes(pid)) clearedPoolIds.push(pid);
        }
      }
    }
    this._saveIndex(idx);
    const verifyIdx = this._loadIndex();
    const stillPresent = baseKey
      ? Boolean(verifyIdx.latestByBaseKey && verifyIdx.latestByBaseKey[baseKey])
      : Object.keys(verifyIdx.latestByBaseKey || {}).length > 0;
    return {
      ok: !stillPresent,
      cleared: !stillPresent,
      clearedPoolIds,
      clearedAt: nowMs,
    };
  }
}

module.exports = {
  DEFAULT_RESERVATION_TTL_MS,
  MASTER_POOL_MAX_CAPACITY,
  DEFAULT_MAX_PER_COMPETITION,
  MAX_TICKET_SELECTIONS,
  POOL_SCHEMA_VERSION,
  CANDIDATE_STATUS,
  normalizeFixtureIdentity,
  fixturesShareIdentity,
  normalizeCandidateStatus,
  computePoolIdentity,
  computePoolExpiresAt,
  refreshCandidateExpirations,
  isPoolExpired,
  isPoolCompatible,
  buildRankedFixturePool,
  buildMasterResearchPool: buildRankedFixturePool,
  poolEntryToLeg,
  selectSequentialTicketFromPool,
  pruneExpiredReservations,
  collectUnavailableFixtureKeys,
  getAvailablePoolSlice,
  expandShortlist,
  reserveFixturesForJob,
  releaseJobReservation,
  finalizeTicketAllocation,
  markCandidateStatus,
  markFixtureStale,
  FilePoolStore,
};
