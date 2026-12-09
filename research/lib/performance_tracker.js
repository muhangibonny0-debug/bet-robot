'use strict';
// =============================================================================
// HISTORICAL PERFORMANCE & PROBABILITY CALIBRATION TRACKER
// =============================================================================
// Records every selected/settled fixture leg with:
//   - fixture identity, market category & outcome, bookmaker odds at selection,
//     estimated probability, actual result, win/loss/push status
// Evaluates per-market-category & overall:
//   - win rate, flat-stake profit units & ROI %, average estimated probability,
//     calibration gap (actualWinRate - avgEstimatedProbability), Brier score
// Never claims a market is safe from a small sample (requires >= 20 settled legs).
// =============================================================================

const fs = require('fs');
const path = require('path');

const MIN_CALIBRATION_SAMPLE = 20;

function normalizeStatus(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'w' || s === 'win' || s === 'won') return 'win';
  if (s === 'l' || s === 'loss' || s === 'lost') return 'loss';
  if (s === 'v' || s === 'push' || s === 'void' || s === 'refund') return 'push';
  return 'pending';
}

function makeRecordId(entry) {
  const fKey = String(entry.fixtureKey || entry.fixtureId || `${entry.home || ''}|${entry.away || ''}`).trim().toLowerCase();
  const mId = String(entry.approvedMarketId || entry.market || '').trim().toLowerCase();
  const out = String(entry.canonicalOutcome || entry.outcome || '').trim().toLowerCase();
  const tId = String(entry.ticketId || entry.jobId || '').trim().toLowerCase();
  return `${tId}::${fKey}::${mId}::${out}`;
}

function createRecord(input = {}, nowMs = Date.now()) {
  const odds = Number(input.odds);
  const estProb = Number(input.estimatedProbability != null ? input.estimatedProbability : (input.modelProbability != null ? input.modelProbability : input.p));
  const status = normalizeStatus(input.status);
  return {
    id: input.id || makeRecordId(input),
    ticketId: String(input.ticketId || input.jobId || ''),
    fixtureKey: String(input.fixtureKey || (input.fixtureId ? `id:${input.fixtureId}` : '')),
    fixtureId: Number(input.fixtureId || 0),
    home: String(input.home || ''),
    away: String(input.away || ''),
    league: String(input.league || input.competition || ''),
    marketCategory: String(input.approvedMarketId || input.marketCategory || input.market || 'unknown'),
    market: String(input.market || ''),
    outcome: String(input.outcome || ''),
    odds: Number.isFinite(odds) && odds > 1 ? Math.round(odds * 1000) / 1000 : 0,
    estimatedProbability: Number.isFinite(estProb) && estProb > 0 && estProb <= 1 ? Math.round(estProb * 10000) / 10000 : null,
    actualResult: input.actualResult != null ? String(input.actualResult) : null,
    status,
    recordedAt: input.recordedAt || new Date(nowMs).toISOString(),
    settledAt: status !== 'pending' ? (input.settledAt || new Date(nowMs).toISOString()) : null,
  };
}

function recordSelection(ledger, input, nowMs = Date.now()) {
  const list = Array.isArray(ledger) ? ledger : [];
  const rec = createRecord(input, nowMs);
  const idx = list.findIndex((r) => r && r.id === rec.id);
  if (idx >= 0) {
    list[idx] = {
      ...list[idx],
      ...rec,
      recordedAt: list[idx].recordedAt || rec.recordedAt,
    };
  } else {
    list.push(rec);
  }
  return rec;
}

function settleSelection(ledger, recordId, { actualResult, status }, nowMs = Date.now()) {
  const list = Array.isArray(ledger) ? ledger : [];
  const idx = list.findIndex((r) => r && r.id === recordId);
  if (idx < 0) return null;
  const normSt = normalizeStatus(status);
  list[idx] = {
    ...list[idx],
    actualResult: actualResult != null ? String(actualResult) : list[idx].actualResult,
    status: normSt,
    settledAt: normSt !== 'pending' ? new Date(nowMs).toISOString() : null,
  };
  return list[idx];
}

function summarizeGroup(records) {
  const settled = (records || []).filter((r) => r && (r.status === 'win' || r.status === 'loss' || r.status === 'push'));
  const decided = settled.filter((r) => r.status === 'win' || r.status === 'loss');
  let wins = 0;
  let losses = 0;
  let pushes = 0;
  let profitUnits = 0;
  let probSum = 0;
  let probCount = 0;
  let brierSum = 0;

  for (const r of settled) {
    if (r.status === 'win') {
      wins++;
      if (r.odds > 1) profitUnits += (r.odds - 1);
    } else if (r.status === 'loss') {
      losses++;
      profitUnits -= 1;
    } else if (r.status === 'push') {
      pushes++;
    }
    if ((r.status === 'win' || r.status === 'loss') && typeof r.estimatedProbability === 'number') {
      const y = r.status === 'win' ? 1 : 0;
      probSum += r.estimatedProbability;
      brierSum += Math.pow(r.estimatedProbability - y, 2);
      probCount++;
    }
  }

  const decidedCount = decided.length;
  const winRate = decidedCount > 0 ? Math.round((wins / decidedCount) * 10000) / 10000 : null;
  const avgEstimatedProbability = probCount > 0 ? Math.round((probSum / probCount) * 10000) / 10000 : null;
  const calibrationGap = (winRate != null && avgEstimatedProbability != null)
    ? Math.round((winRate - avgEstimatedProbability) * 10000) / 10000
    : null;
  const brierScore = probCount > 0 ? Math.round((brierSum / probCount) * 10000) / 10000 : null;
  const roiPct = decidedCount > 0 ? Math.round((profitUnits / decidedCount) * 10000) / 100 : null;
  const sampleSufficient = decidedCount >= MIN_CALIBRATION_SAMPLE;

  let calibrationStatus = 'insufficient_sample';
  if (sampleSufficient && calibrationGap != null) {
    if (Math.abs(calibrationGap) <= 0.05) calibrationStatus = 'well_calibrated';
    else if (calibrationGap < -0.05) calibrationStatus = 'overconfident';
    else calibrationStatus = 'underconfident';
  }

  return {
    totalRecorded: (records || []).length,
    totalSettled: settled.length,
    decidedCount,
    wins,
    losses,
    pushes,
    winRate,
    avgEstimatedProbability,
    calibrationGap,
    brierScore,
    flatStakeProfitUnits: Math.round(profitUnits * 1000) / 1000,
    roiPct,
    sampleSufficient,
    minCalibrationSample: MIN_CALIBRATION_SAMPLE,
    calibrationStatus,
    calibrationWarning: sampleSufficient
      ? ''
      : `Small sample (${decidedCount}/${MIN_CALIBRATION_SAMPLE} decided picks): do not treat market as statistically proven yet.`,
  };
}

function evaluatePerformance(ledger) {
  const list = Array.isArray(ledger) ? ledger : [];
  const byCategoryMap = new Map();
  for (const r of list) {
    if (!r) continue;
    const cat = r.marketCategory || 'unknown';
    if (!byCategoryMap.has(cat)) byCategoryMap.set(cat, []);
    byCategoryMap.get(cat).push(r);
  }
  const byCategory = {};
  for (const [cat, recs] of byCategoryMap.entries()) {
    byCategory[cat] = summarizeGroup(recs);
  }
  return {
    overall: summarizeGroup(list),
    byCategory,
    generatedAt: new Date().toISOString(),
  };
}

function loadLedger(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function saveLedger(filePath, ledger) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(Array.isArray(ledger) ? ledger : [], null, 2));
}

module.exports = {
  MIN_CALIBRATION_SAMPLE,
  normalizeStatus,
  makeRecordId,
  createRecord,
  recordSelection,
  settleSelection,
  summarizeGroup,
  evaluatePerformance,
  loadLedger,
  saveLedger,
};
