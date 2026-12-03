'use strict';
// Backend Groq AI Analyst + Strict Schema Validation + 3-Ranked Market Recommendations & Fallback.
// Uses the existing zero-cost Groq API integration (primary: openai/gpt-oss-20b, fallback: openai/gpt-oss-120b).
// Never fabricates statistics, never invents bookmaker markets/odds, supports NO SELECTION,
// and validates every recommendation against the live bookmaker market catalogue.

const { getKnowledgeGuideForSport } = require('./ai_knowledge');
const { buildStructuredStatsPacket } = require('./stats_packet');
const approvedMarkets = require('./approved_markets');
const sportMarkets = require('./sport_markets');
const { norm } = require('./util');

const GROQ_BASE = 'https://api.groq.com/openai/v1/chat/completions';
const PRIMARY_MODEL = process.env.GROQ_PRIMARY_MODEL || 'openai/gpt-oss-20b';
const FALLBACK_MODEL = process.env.GROQ_FALLBACK_MODEL || 'openai/gpt-oss-120b';

function getGroqKey() {
  return String(process.env.GROQ_API_KEY || '').trim();
}

// Build a compact, truthful list of available bookmaker markets for a fixture.
// - Football: strictly limited to the user's predefined approved football market dictionary.
// - Non-football sports: exposes ALL genuine, live, non-suspended bookmaker markets so the AI
//   can independently discover, compare, rank, and select appropriate sport-specific markets.
function summarizeAvailableMarkets(ev) {
  const sp = String((ev && ev.sport) || 'football').toLowerCase();
  const isFootball = sp === 'football';
  const raw = Array.isArray(ev && ev.markets) ? ev.markets : [];
  const out = [];
  const seen = new Set();
  for (let idx = 0; idx < raw.length; idx++) {
    const m = raw[idx];
    if (!m || !sportMarkets.isLiveMarketBookable(m)) continue;
    const titleStr = String(m.title || '').trim();
    const labelStr = String(m.label || '').trim();
    if (!titleStr || !labelStr) continue;

    if (isFootball) {
      const ap = approvedMarkets.matchApprovedMarket(titleStr, labelStr, ev);
      if (!ap || !ap.approved) continue;
      const key = `${ap.approvedMarketId}::${ap.canonicalOutcome}::${Number(m.odds).toFixed(2)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        candidateId: `cand_${out.length + 1}`,
        liveMarketIndex: idx,
        approvedMarketId: ap.approvedMarketId,
        marketName: ap.marketName || titleStr,
        resolvedMarketLabel: ap.resolvedMarketLabel || ap.marketName || titleStr,
        title: titleStr,
        outcome: labelStr,
        canonicalOutcome: ap.canonicalOutcome || '',
        line: ap.line != null ? ap.line : null,
        side: ap.side || '',
        teamSide: ap.teamSide || '',
        selectedTeam: ap.selectedTeam || '',
        dir: ap.dir || '',
        yesNo: ap.yesNo || '',
        earlyWinRule: ap.earlyWinRule || '',
        period: ap.period || 'ft',
        marketId: m.marketId != null ? String(m.marketId) : '',
        outcomeId: m.outcomeId != null ? String(m.outcomeId) : '',
        specifier: m.specifier != null ? String(m.specifier) : '',
        odds: Number(m.odds),
        aiDiscovered: false,
      });
    } else {
      // Non-football: NEVER apply the 30 football markets or football fallbacks.
      if (sportMarkets.isFootballOnlyMarketText(titleStr, labelStr)) continue;
      const ap = sportMarkets.matchSportMarket(sp, titleStr, labelStr, ev);
      const marketIdKey = (ap && ap.approved)
        ? ap.approvedMarketId
        : sportMarkets.slugifyMarketTitle(sp, titleStr);
      const canonOut = (ap && ap.approved && ap.canonicalOutcome)
        ? ap.canonicalOutcome
        : labelStr;
      const lineVal = (ap && ap.approved && ap.line != null)
        ? ap.line
        : (m.line != null && Number.isFinite(Number(m.line)) ? Number(m.line) : sportMarkets.extractNumericLine(titleStr, labelStr));
      const resolvedTeam = (ap && ap.approved && ap.teamSide === 'H')
        ? String((ev && ev.home) || '')
        : ((ap && ap.approved && ap.teamSide === 'A') ? String((ev && ev.away) || '') : '');
      const key = `${norm(titleStr)}::${norm(labelStr)}::${Number(m.odds).toFixed(2)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        candidateId: `cand_${out.length + 1}`,
        liveMarketIndex: idx,
        approvedMarketId: marketIdKey,
        marketName: (ap && ap.approved && ap.marketName) ? ap.marketName : titleStr,
        title: titleStr,
        outcome: labelStr,
        canonicalOutcome: canonOut,
        line: lineVal,
        side: (ap && ap.approved && ap.side) ? ap.side : '',
        teamSide: (ap && ap.approved && ap.teamSide) ? ap.teamSide : '',
        selectedTeam: resolvedTeam,
        dir: (ap && ap.approved && ap.dir) ? ap.dir : '',
        period: (ap && ap.approved && ap.period) ? ap.period : 'ft',
        marketId: m.marketId != null ? String(m.marketId) : '',
        outcomeId: m.outcomeId != null ? String(m.outcomeId) : '',
        specifier: m.specifier != null ? String(m.specifier) : '',
        odds: Number(m.odds),
        aiDiscovered: !(ap && ap.approved),
      });
    }
  }
  return out;
}

function compactFieldVal(f) {
  if (!f || typeof f !== 'object') return f ?? null;
  return f.status === 'retrieved' ? f.value : null;
}

function compactStatsForPrompt(statsPacket) {
  const sp = statsPacket || {};
  const h2h = sp.headToHeadAverages || {};
  const wp = sp.winProbability || {};
  const pm = sp.previousMeetings || {};
  const ls = sp.leagueStandings || {};
  const fm = sp.lastMatchesForm || {};
  const ts = sp.teamStatsComparison || {};
  const hs = sp.halfScoringSplits || {};
  const comp = sp.completeness || {};

  const compactSideForm = (f) => !f ? null : ({
    overall: compactFieldVal(f.overall),
    home: compactFieldVal(f.homeOnly),
    away: compactFieldVal(f.awayOnly),
    htWinPct: compactFieldVal(f.htWinPct),
    ftsPct: compactFieldVal(f.ftsPct),
    csPct: compactFieldVal(f.csPct),
  });

  const compactSideStats = (s) => !s ? null : ({
    mp: compactFieldVal(s.matchesPlayed),
    winPct: compactFieldVal(s.winPct),
    gf: compactFieldVal(s.totalGoalsScored),
    avgFor: compactFieldVal(s.avgGoalsScored),
    avgForSplit: compactFieldVal(s.avgGoalsScoredHome ?? s.avgGoalsScoredAway),
    avgAg: compactFieldVal(s.avgGoalsConceded),
    avgAgSplit: compactFieldVal(s.avgGoalsConcededHome ?? s.avgGoalsConcededAway),
    bttsPct: compactFieldVal(s.bttsPct),
    o15Pct: compactFieldVal(s.over15Pct),
    o25Pct: compactFieldVal(s.over25Pct),
    htO05Pct: compactFieldVal(s.htOver05Pct),
    htO15Pct: compactFieldVal(s.htOver15Pct),
    yellowCards: compactFieldVal(s.yellowCards),
    totalCards: compactFieldVal(s.totalCards),
    cornersAvg: compactFieldVal(s.cornersAvg),
  });

  const compactStanding = (s) => (!s || s.status === 'missing') ? null : ({
    pos: compactFieldVal(s.position),
    mp: compactFieldVal(s.matchesPlayed),
    pts: compactFieldVal(s.points),
    w: s.wins ?? null,
    d: s.draws ?? null,
    l: s.losses ?? null,
    gf: s.goalsFor ?? null,
    ga: s.goalsAgainst ?? null,
  });

  return {
    completeness: {
      usable: !!comp.usable,
      complete: !!comp.complete,
      retrieved: comp.retrievedCount ?? 0,
      total: comp.totalChecked ?? 15,
      missingFields: Array.isArray(comp.missingFields) ? comp.missingFields : [],
    },
    winProb: {
      H: compactFieldVal(wp.homeWinPct),
      X: compactFieldVal(wp.drawPct),
      A: compactFieldVal(wp.awayWinPct),
    },
    h2h: {
      status: pm.status || 'not_captured',
      n: compactFieldVal(pm.totalMeetings),
      H: compactFieldVal(pm.homeWins),
      X: compactFieldVal(pm.draws),
      A: compactFieldVal(pm.awayWins),
      avgGoals: compactFieldVal(h2h.avgGoals),
      bttsPct: compactFieldVal(h2h.bttsPct),
      o15Pct: compactFieldVal(h2h.over15Pct),
      o25Pct: compactFieldVal(h2h.over25Pct),
      avgCards: compactFieldVal(h2h.avgTotalCards),
      avgCorners: compactFieldVal(h2h.avgTotalCorners),
      cornersSide: {
        H: compactFieldVal(h2h.cornersPerSide && h2h.cornersPerSide.home),
        A: compactFieldVal(h2h.cornersPerSide && h2h.cornersPerSide.away),
      },
      cardsSide: {
        H: compactFieldVal(h2h.cardsPerSide && h2h.cardsPerSide.home),
        A: compactFieldVal(h2h.cardsPerSide && h2h.cardsPerSide.away),
      },
      leagueBaseline: {
        goals: compactFieldVal(h2h.leagueAvgGoals),
        bttsPct: compactFieldVal(h2h.leagueAvgBttsPct),
        o15Pct: compactFieldVal(h2h.leagueAvgOver15Pct),
        o25Pct: compactFieldVal(h2h.leagueAvgOver25Pct),
        cards: compactFieldVal(h2h.leagueAvgCards),
        corners: compactFieldVal(h2h.leagueAvgCorners),
      },
    },
    standings: {
      home: compactStanding(ls.home),
      away: compactStanding(ls.away),
    },
    form: {
      home: compactSideForm(fm.home),
      away: compactSideForm(fm.away),
    },
    teamStats: {
      home: compactSideStats(ts.home),
      away: compactSideStats(ts.away),
    },
    halfSplits: hs.available ? {
      p1HFor: hs.p1HomeFor, p1HAg: hs.p1HomeAgainst,
      p1AFor: hs.p1AwayFor, p1AAg: hs.p1AwayAgainst,
      p2HFor: hs.p2HomeFor, p2HAg: hs.p2HomeAgainst,
      p2AFor: hs.p2AwayFor, p2AAg: hs.p2AwayAgainst,
    } : null,
  };
}

function selectCompactMarketsForPrompt(availableMarkets, maxCount = 45, isFootball = true) {
  const list = Array.isArray(availableMarkets) ? availableMarkets : [];
  // Keep balanced coverage across all offered market families while avoiding bloated longshot lines
  const filtered = list.filter((m) => m && Number.isFinite(m.odds) && m.odds >= 1.05 && m.odds <= 15);
  const src = filtered.length >= 6 ? filtered : list;
  const byFamily = new Map();
  for (const m of src) {
    const id = m.approvedMarketId || norm(m.title) || 'other';
    if (!byFamily.has(id)) byFamily.set(id, []);
    byFamily.get(id).push(m);
  }
  const picked = [];
  const cap = Math.max(10, Number(maxCount) || 45);
  // Round-robin across market groups so every offered market family is represented
  let round = 0;
  while (picked.length < cap) {
    let added = false;
    for (const arr of byFamily.values()) {
      if (round < arr.length && picked.length < cap) {
        const m = arr[round];
        const entry = {
          candidateId: m.candidateId,
          id: m.approvedMarketId,
          market: m.title,
          outcome: m.outcome,
          period: m.period || 'ft',
          odds: m.odds,
        };
        if (m.selectedTeam) entry.selectedTeam = m.selectedTeam;
        if (m.line != null) entry.line = m.line;
        picked.push(entry);
        added = true;
      }
    }
    if (!added) break;
    round++;
  }
  return picked;
}

function buildAnalystPrompt(ev, statsPacket, availableMarkets, opts = {}) {
  const sport = String((ev && ev.sport) || 'football').toLowerCase();
  const isFootball = sport === 'football';
  const guide = getKnowledgeGuideForSport(sport);
  const maxMarkets = Number(opts.maxMarkets) || 45;
  const compactMarkets = selectCompactMarketsForPrompt(availableMarkets, maxMarkets, isFootball);
  const offeredIds = new Set(compactMarkets.map((m) => m.id));

  // Football: strictly list only the user's predefined approved football markets actually offered.
  // Non-football: list the distinct live bookmaker markets offered on this fixture — NO fixed market allowlist.
  const catalogueSummary = isFootball
    ? approvedMarkets.listApprovedMarkets()
        .filter((m) => offeredIds.has(m.id))
        .map((m) => `${m.id}: ${m.name}`)
    : [...new Map(availableMarkets.map((m) => [m.approvedMarketId, `${m.approvedMarketId}: ${m.title}`])).values()].slice(0, 35);

  const payload = {
    fixture: {
      matchId: statsPacket.matchIdentity.matchId,
      sport: statsPacket.matchIdentity.sport,
      competition: statsPacket.matchIdentity.competition,
      kickoff: statsPacket.matchIdentity.kickoffIso,
      home: statsPacket.matchIdentity.homeTeam,
      away: statsPacket.matchIdentity.awayTeam,
    },
    stats: compactStatsForPrompt(statsPacket),
    markets: compactMarkets,
  };

  const marketPolicyLine = isFootball
    ? 'FOOTBALL MARKET POLICY: You MUST select ONLY from the offered approved football markets listed in `markets`. Never use unapproved football markets.'
    : `NON-FOOTBALL (${sport.toUpperCase()}) INDEPENDENT MARKET POLICY: There is NO fixed predefined market list for ${sport}. Do NOT apply football market rules. Independently analyze the ${sport} fixture, available statistics, market structure, and risk across ALL live bookmaker markets offered in \`markets\`, and choose the strongest statistically supported live markets using their exact \`id\`, \`market\`, \`outcome\`, \`line\`, and \`odds\` from \`markets\`.`;

  const system = [
    'You are the BetRobot Statistical Analyst AI.',
    'Use ONLY the supplied statistics and offered live bookmaker markets. NEVER invent stats, NEVER treat null/missing as 0, NEVER fabricate market IDs, outcomes, lines, or odds.',
    marketPolicyLine,
    'Return strictly valid JSON only (no markdown fences).',
    guide,
    isFootball ? 'OFFERED APPROVED FOOTBALL MARKETS:' : `OFFERED LIVE ${sport.toUpperCase()} BOOKMAKER MARKETS:`,
    catalogueSummary.join(' | '),
  ].join('\n\n');

  const user = [
    'Analyze this fixture and return strictly valid JSON with exact keys:',
    '{"matchId":number|string|null,"homeTeam":string,"awayTeam":string,"competition":string,"kickoff":string|null,"statisticalEvidenceSummary":string,"supportingStatistics":string[],"contradictoryStatistics":string[],"missingInformation":string[],"dataCompletenessAssessment":"complete"|"partial"|"insufficient","noSelection":boolean,"noSelectionReason":string,"recommendations":[{"rank":1|2|3,"candidateId":string,"approvedMarketId":string,"marketName":string,"outcome":string,"canonicalOutcome":string,"period":string,"line":number|null,"selectedTeam":string|null,"odds":number,"explanation":string,"confidenceAssessment":"high"|"medium"|"low","evidenceStrength":number}],"rejectedAlternatives":[{"market":string,"reason":string}],"requestedMissingFields":string[]}',
    'RULES: Up to 3 non-correlated ranked recommendations referencing exact supplied entries in `markets` (exact candidateId, approvedMarketId/id, outcome, period, line, selectedTeam, odds). NEVER invent or rename markets, NEVER output handicaps on football, NEVER omit team identity on team markets. If evidence is insufficient/contradictory, set "noSelection":true and "recommendations":[].',
    'DATA:',
    JSON.stringify(payload),
  ].join('\n');

  return { system, user };
}

function extractJsonObject(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch (_) {}
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch (_) {}
  }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(s.slice(first, last + 1));
    } catch (_) {}
  }
  return null;
}

function matchRecommendationToLiveMarket(rec, availableMarkets, ev) {
  if (!rec || typeof rec !== 'object' || !Array.isArray(availableMarkets)) return null;
  const sp = String((ev && ev.sport) || 'football').toLowerCase();
  const isFootball = sp === 'football';
  const targetCandId = String(rec.candidateId || '').trim();
  const targetId = String(rec.approvedMarketId || '').trim();
  const targetMarketName = norm(rec.marketName || rec.market || '');
  const targetCanon = norm(rec.canonicalOutcome || '');
  const targetOutcome = norm(rec.outcome || '');
  const targetPeriod = String(rec.period || '').trim().toLowerCase();
  const targetSelectedTeam = String(rec.selectedTeam || '').trim();
  const targetLine = rec.line != null && rec.line !== '' && Number.isFinite(Number(rec.line)) ? Number(rec.line) : null;

  const extraIdentityOk = (m) => {
    if (targetPeriod && m.period && targetPeriod !== String(m.period).toLowerCase()) return false;
    if (targetLine != null && m.line != null && Math.abs(Number(m.line) - targetLine) >= 0.01) return false;
    if (targetLine != null && m.line == null) return false;
    if (m.line != null && rec.line !== undefined && rec.line === null) return false;
    if (targetSelectedTeam && m.selectedTeam && norm(targetSelectedTeam) !== norm(m.selectedTeam)) {
      const { sameTeam } = require('./util');
      if (!sameTeam(targetSelectedTeam, m.selectedTeam)) return false;
    }
    return true;
  };

  // 0) Exact candidateId reference from structured pre-validated prompt options
  //    (only accept if market identity still matches; otherwise fall through to exact ID/outcome matching
  //     because live fallback lists may have shifted positional opt_N indices)
  if (targetCandId) {
    const byCand = availableMarkets.find((m) => m.candidateId === targetCandId);
    if (
      byCand &&
      (!targetId || byCand.approvedMarketId === targetId) &&
      (!targetOutcome || norm(byCand.outcome) === targetOutcome || (targetCanon && norm(byCand.canonicalOutcome) === targetCanon)) &&
      extraIdentityOk(byCand)
    ) {
      return byCand;
    }
  }

  // 1) Exact approvedMarketId + canonicalOutcome (+ line/period/team if present)
  if (targetId && targetCanon) {
    const hit = availableMarkets.find((m) =>
      m.approvedMarketId === targetId &&
      norm(m.canonicalOutcome) === targetCanon &&
      extraIdentityOk(m)
    );
    if (hit) return hit;
  }

  // 2) Exact approvedMarketId + outcome text (+ line/period/team if present)
  if (targetId && targetOutcome) {
    const hit = availableMarkets.find((m) =>
      m.approvedMarketId === targetId &&
      norm(m.outcome) === targetOutcome &&
      extraIdentityOk(m)
    );
    if (hit) return hit;
  }

  // 3) Re-parse rec.marketName + rec.outcome through sport-specific deterministic parser
  if (isFootball && targetId) {
    const parsed = approvedMarkets.matchApprovedMarket(rec.marketName || rec.market || targetId, rec.outcome || '', ev || {});
    if (parsed && parsed.approved && parsed.approvedMarketId === targetId) {
      const hit = availableMarkets.find((m) =>
        m.approvedMarketId === targetId &&
        norm(m.canonicalOutcome) === norm(parsed.canonicalOutcome) &&
        extraIdentityOk(m)
      );
      if (hit) return hit;
    }
  } else if (!isFootball) {
    if (targetMarketName && targetOutcome) {
      const hit = availableMarkets.find((m) =>
        (norm(m.title) === targetMarketName || norm(m.marketName) === targetMarketName) &&
        (norm(m.outcome) === targetOutcome || (targetCanon && norm(m.canonicalOutcome) === targetCanon)) &&
        extraIdentityOk(m)
      );
      if (hit) return hit;
    }
    if (targetId) {
      const parsed = sportMarkets.matchSportMarket(sp, rec.marketName || rec.market || targetId, rec.outcome || '', ev || {});
      if (parsed && parsed.approved && parsed.approvedMarketId === targetId) {
        const hit = availableMarkets.find((m) =>
          m.approvedMarketId === targetId &&
          norm(m.canonicalOutcome) === norm(parsed.canonicalOutcome) &&
          extraIdentityOk(m)
        );
        if (hit) return hit;
      }
    }
  }

  return null;
}

// Strict schema & catalogue validation of an AI analyst JSON response (Part 8).
function validateAiAnalysisResponse(parsed, ev, availableMarkets) {
  const errors = [];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, errors: ['Response is not a JSON object.'], cleaned: null };
  }
  const sp = String((ev && ev.sport) || 'football').toLowerCase();
  const isFootball = sp === 'football';

  if (typeof parsed.statisticalEvidenceSummary !== 'string' || !parsed.statisticalEvidenceSummary.trim()) {
    errors.push('Missing statisticalEvidenceSummary.');
  }
  const completeness = ['complete', 'partial', 'insufficient'].includes(parsed.dataCompletenessAssessment)
    ? parsed.dataCompletenessAssessment
    : 'partial';

  const rawRecs = Array.isArray(parsed.recommendations) ? parsed.recommendations : [];
  if (rawRecs.length > 3) {
    errors.push('More than 3 recommendations returned.');
  }

  const validatedRecs = [];
  const rejectedFabricated = [];
  const seenKeys = new Set();

  for (const r of rawRecs.slice(0, 3)) {
    if (!r || typeof r !== 'object') continue;
    const mid = String(r.approvedMarketId || '').trim();
    const rawMktText = String(r.marketName || r.market || '').trim();
    const rawOutText = String(r.outcome || '').trim();

    if (isFootball) {
      // Deterministically block any handicap or generic/wrong-team free text from AI
      if (approvedMarkets.isProhibitedHandicapText(rawMktText, rawOutText) || r.hcp != null || r.handicap != null) {
        rejectedFabricated.push({ market: `${rawMktText || mid}: ${rawOutText}`, reason: 'prohibited_handicap_market' });
        continue;
      }
      if (!approvedMarkets.isApprovedMarketId(mid)) {
        rejectedFabricated.push({ market: `${rawMktText || mid}: ${rawOutText}`, reason: `unapproved_or_fabricated_football_market_id (${mid || 'missing'})` });
        continue;
      }
      if (rawMktText && rawOutText) {
        const textCheck = approvedMarkets.matchApprovedMarket(rawMktText, rawOutText, ev || {});
        if (!textCheck.approved) {
          rejectedFabricated.push({ market: `${rawMktText}: ${rawOutText}`, reason: `invalid_ai_market_text (${textCheck.reason})` });
          continue;
        }
        if (textCheck.approvedMarketId !== mid) {
          rejectedFabricated.push({ market: `${rawMktText}: ${rawOutText}`, reason: `ai_market_text_conflicts_with_id (${textCheck.approvedMarketId} !== ${mid})` });
          continue;
        }
      }
    } else {
      // Non-football: football-only market IDs and football fallback names must NEVER contaminate non-football sports.
      if (mid && approvedMarkets.isApprovedMarketId(mid)) {
        rejectedFabricated.push({ market: `${rawMktText || mid}: ${rawOutText}`, reason: `football_market_id_rejected_for_${sp} (${mid})` });
        continue;
      }
      if (sportMarkets.isFootballOnlyMarketText(rawMktText, rawOutText)) {
        rejectedFabricated.push({ market: `${rawMktText || mid}: ${rawOutText}`, reason: `football_fallback_rejected_for_${sp} (${rawMktText})` });
        continue;
      }
    }
    const liveMatch = matchRecommendationToLiveMarket(r, availableMarkets, ev);
    if (!liveMatch) {
      rejectedFabricated.push({ market: `${rawMktText || mid}: ${rawOutText}`, reason: 'not_available_in_live_bookmaker_catalogue' });
      continue;
    }
    const dedupeKey = `${liveMatch.approvedMarketId}::${norm(liveMatch.canonicalOutcome || liveMatch.outcome)}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const strength = Number(r.evidenceStrength);
    const boundedStrength = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength > 1 ? strength / 100 : strength)) : 0.6;

    const recEntry = {
      rank: validatedRecs.length + 1,
      candidateId: liveMatch.candidateId || '',
      approvedMarketId: liveMatch.approvedMarketId,
      marketName: liveMatch.marketName,
      ...(liveMatch.resolvedMarketLabel ? { resolvedMarketLabel: liveMatch.resolvedMarketLabel } : {}),
      ...(liveMatch.earlyWinRule ? { earlyWinRule: liveMatch.earlyWinRule } : {}),
      market: liveMatch.title,
      outcome: liveMatch.outcome,
      canonicalOutcome: liveMatch.canonicalOutcome,
      ...(liveMatch.line != null ? { line: liveMatch.line } : {}),
      ...(liveMatch.side ? { side: liveMatch.side } : {}),
      ...(liveMatch.teamSide ? { teamSide: liveMatch.teamSide } : {}),
      ...(liveMatch.selectedTeam ? { selectedTeam: liveMatch.selectedTeam } : {}),
      ...(liveMatch.dir ? { dir: liveMatch.dir } : {}),
      ...(liveMatch.yesNo ? { yesNo: liveMatch.yesNo } : {}),
      period: liveMatch.period || 'ft',
      marketId: liveMatch.marketId || '',
      outcomeId: liveMatch.outcomeId || '',
      specifier: liveMatch.specifier || '',
      aiDiscovered: Boolean(liveMatch.aiDiscovered),
      odds: liveMatch.odds, // Authoritative live bookmaker odds, never AI-invented
      liveMarketIndex: liveMatch.liveMarketIndex,
      explanation: String(r.explanation || '').trim() || 'Supported by collected fixture statistics.',
      confidenceAssessment: ['high', 'medium', 'low'].includes(r.confidenceAssessment) ? r.confidenceAssessment : 'medium',
      evidenceStrength: Math.round(boundedStrength * 1000) / 1000,
    };
    validatedRecs.push(recEntry);
  }

  const noSelection = parsed.noSelection === true || validatedRecs.length === 0;
  const noSelectionReason = noSelection
    ? (String(parsed.noSelectionReason || '').trim() || (rejectedFabricated.length ? 'All AI recommendations were unavailable or invalid in live bookmaker catalogue.' : 'Insufficient or contradictory statistical evidence.'))
    : '';

  if (errors.length) {
    return { valid: false, errors, cleaned: null };
  }

  return {
    valid: true,
    errors: [],
    rejectedFabricated,
    cleaned: {
      matchId: parsed.matchId ?? (ev && (ev.matchId || (ev.stats && ev.stats.fixtureId))) ?? null,
      homeTeam: String(parsed.homeTeam || (ev && ev.home) || ''),
      awayTeam: String(parsed.awayTeam || (ev && ev.away) || ''),
      competition: String(parsed.competition || (ev && ev.league) || ''),
      kickoff: parsed.kickoff || ((ev && ev.ts) ? new Date(ev.ts).toISOString() : null),
      statisticalEvidenceSummary: parsed.statisticalEvidenceSummary.trim(),
      supportingStatistics: Array.isArray(parsed.supportingStatistics) ? parsed.supportingStatistics.map(String).slice(0, 12) : [],
      contradictoryStatistics: Array.isArray(parsed.contradictoryStatistics) ? parsed.contradictoryStatistics.map(String).slice(0, 10) : [],
      missingInformation: Array.isArray(parsed.missingInformation) ? parsed.missingInformation.map(String).slice(0, 15) : [],
      dataCompletenessAssessment: completeness,
      noSelection,
      noSelectionReason,
      recommendations: noSelection ? [] : validatedRecs,
      rejectedAlternatives: [
        ...(Array.isArray(parsed.rejectedAlternatives) ? parsed.rejectedAlternatives.slice(0, 8) : []),
        ...rejectedFabricated,
      ],
      requestedMissingFields: Array.isArray(parsed.requestedMissingFields) ? parsed.requestedMissingFields.map(String).slice(0, 8) : [],
    },
  };
}

async function callGroqChat(system, user, opts = {}) {
  const apiKey = opts.apiKey || getGroqKey();
  if (!apiKey) throw new Error('GROQ_API_KEY is not configured');
  const fetchFn = opts.fetch || fetch;
  const model = opts.useFallback ? FALLBACK_MODEL : (opts.model || PRIMARY_MODEL);
  const timeoutMs = Number(opts.timeoutMs) || 35000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const res = await fetchFn(GROQ_BASE, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.2,
        max_completion_tokens: 2800,
        reasoning_effort: 'low',
        response_format: { type: 'json_object' },
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      if (res.status === 429) {
        const retryAfterSec = Math.min(12, Math.max(1, Number(res.headers && res.headers.get && res.headers.get('retry-after')) || 3));
        if (!opts._rateLimitRetried) {
          await new Promise((r) => setTimeout(r, retryAfterSec * 1000));
          return callGroqChat(system, user, { ...opts, _rateLimitRetried: true });
        }
        if (!opts.useFallback) {
          return callGroqChat(system, user, { ...opts, useFallback: true, _rateLimitRetried: false });
        }
      }
      if (!opts.useFallback && (res.status === 404 || res.status === 503)) {
        return callGroqChat(system, user, { ...opts, useFallback: true });
      }
      const txt = (await res.text().catch(() => '')).slice(0, 240).replace(apiKey, '[REDACTED]');
      const err = new Error(`Groq HTTP ${res.status} (${model}): ${txt}`);
      err.httpStatus = res.status;
      throw err;
    }
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error(`Groq returned empty content (${model})`);
    const usage = data.usage || {};
    return {
      content: String(content),
      model,
      durationMs: Date.now() - t0,
      tokens: {
        prompt: Number(usage.prompt_tokens) || 0,
        completion: Number(usage.completion_tokens) || 0,
        total: Number(usage.total_tokens) || 0,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

// Offline deterministic fallback that constructs up to 3 non-correlated ranked recommendations
// strictly from deterministic statistical candidates when GROQ_API_KEY is unavailable.
function analyzeFixtureOfflineFallback(ev, deterministicCandidates = [], statsPacket = null) {
  const pkt = statsPacket || buildStructuredStatsPacket(ev);
  const avail = summarizeAvailableMarkets(ev);
  const valid = (Array.isArray(deterministicCandidates) ? deterministicCandidates : [])
    .filter((c) => c && Number.isFinite(c.p) && Number.isFinite(c.odds) && c.p >= 0.5 && c.approvedMarketId)
    .sort((a, b) => (b.score || 0) - (a.score || 0));

  const recs = [];
  const usedGroups = new Set();
  const groupOf = (id) => {
    if (['match_result_1x2', 'double_chance', 'match_result_1x2_1up', 'draw_no_bet', 'home_win_to_nil', 'away_win_to_nil'].includes(id)) return 'result_ft';
    if (id === 'total_goals') return 'total_ft';
    if (['home_team_total', 'away_team_total', 'home_clean_sheet', 'away_clean_sheet', 'btts'].includes(id)) return 'goals_team_ft';
    if (['first_half_1x2', 'first_half_double_chance', 'first_half_total', 'first_half_btts', 'first_half_home_team_total', 'first_half_away_team_total'].includes(id)) return 'first_half';
    if (['second_half_1x2', 'second_half_double_chance', 'second_half_total', 'second_half_btts', 'second_half_home_team_total', 'second_half_away_team_total'].includes(id)) return 'second_half';
    if (['total_corners', 'corner_1x2', 'home_team_total_corners', 'away_team_total_corners'].includes(id)) return 'corners';
    if (['home_score_both_halves', 'away_score_both_halves'].includes(id)) return 'both_halves';
    return id;
  };

  for (const c of valid) {
    if (recs.length >= 3) break;
    const g = groupOf(c.approvedMarketId);
    if (usedGroups.has(g) && valid.some((o) => !usedGroups.has(groupOf(o.approvedMarketId)))) continue;
    const liveMatch = matchRecommendationToLiveMarket(c, avail, ev);
    if (!liveMatch) continue;
    usedGroups.add(g);
    recs.push({
      rank: recs.length + 1,
      approvedMarketId: liveMatch.approvedMarketId,
      marketName: liveMatch.marketName,
      market: liveMatch.title,
      outcome: liveMatch.outcome,
      canonicalOutcome: liveMatch.canonicalOutcome,
      line: liveMatch.line,
      side: liveMatch.side,
      teamSide: liveMatch.teamSide,
      dir: liveMatch.dir,
      odds: liveMatch.odds,
      liveMarketIndex: liveMatch.liveMarketIndex,
      explanation: c.reason || 'Supported by collected fixture statistics.',
      confidenceAssessment: c.p >= 0.72 ? 'high' : (c.p >= 0.58 ? 'medium' : 'low'),
      evidenceStrength: Math.round(c.p * 1000) / 1000,
    });
  }

  return {
    ok: true,
    aiSource: 'deterministic_fallback',
    modelUsed: 'none',
    tokens: { prompt: 0, completion: 0, total: 0 },
    durationMs: 0,
    analysis: {
      matchId: pkt.matchIdentity.matchId,
      homeTeam: pkt.matchIdentity.homeTeam,
      awayTeam: pkt.matchIdentity.awayTeam,
      competition: pkt.matchIdentity.competition,
      kickoff: pkt.matchIdentity.kickoffIso,
      statisticalEvidenceSummary: recs.length
        ? `Deterministic statistical evaluation found ${recs.length} ranked market(s) from ${pkt.completeness.retrievedCount}/${pkt.completeness.totalChecked} stat fields.`
        : 'No approved market met statistical evidence thresholds.',
      supportingStatistics: pkt.completeness.retrievedFields,
      contradictoryStatistics: [],
      missingInformation: pkt.completeness.missingFields,
      dataCompletenessAssessment: pkt.completeness.complete ? 'complete' : (pkt.completeness.usable ? 'partial' : 'insufficient'),
      noSelection: recs.length === 0,
      noSelectionReason: recs.length === 0 ? 'No approved market met evidence thresholds.' : '',
      recommendations: recs,
      rejectedAlternatives: [],
      requestedMissingFields: [],
    },
  };
}

// Full Groq AI analysis of one fixture with schema validation and safe retry.
async function analyzeFixtureWithAi(ev, opts = {}) {
  const statsPacket = opts.statsPacket || buildStructuredStatsPacket(ev);
  const availableMarkets = summarizeAvailableMarkets(ev);

  if (!availableMarkets.length) {
    return {
      ok: true,
      aiSource: 'skipped_no_markets',
      modelUsed: 'none',
      tokens: { prompt: 0, completion: 0, total: 0 },
      durationMs: 0,
      analysis: {
        matchId: statsPacket.matchIdentity.matchId,
        homeTeam: statsPacket.matchIdentity.homeTeam,
        awayTeam: statsPacket.matchIdentity.awayTeam,
        competition: statsPacket.matchIdentity.competition,
        kickoff: statsPacket.matchIdentity.kickoffIso,
        statisticalEvidenceSummary: 'No approved bookmaker markets were available for this fixture.',
        supportingStatistics: [],
        contradictoryStatistics: [],
        missingInformation: statsPacket.completeness.missingFields,
        dataCompletenessAssessment: statsPacket.completeness.complete ? 'complete' : (statsPacket.completeness.usable ? 'partial' : 'insufficient'),
        noSelection: true,
        noSelectionReason: 'No approved bookmaker markets available.',
        recommendations: [],
        rejectedAlternatives: [],
        requestedMissingFields: [],
      },
    };
  }

  const apiKey = opts.apiKey || getGroqKey();
  if (!apiKey && !opts.requireGroq) {
    return analyzeFixtureOfflineFallback(ev, opts.deterministicCandidates || [], statsPacket);
  }

  let maxMarkets = Number(opts.maxMarkets) || 45;
  let lastErr = '';
  let totalTokens = { prompt: 0, completion: 0, total: 0 };
  let totalMs = 0;
  let modelUsed = PRIMARY_MODEL;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const { system, user } = buildAnalystPrompt(ev, statsPacket, availableMarkets, { maxMarkets });
      const retryNote = attempt > 1 && lastErr && !/HTTP 413/i.test(lastErr)
        ? `\n\nPREVIOUS OUTPUT WAS INVALID (${lastErr}). Return strictly valid JSON matching the exact schema.`
        : '';
      const resp = await callGroqChat(system, user + retryNote, opts);
      modelUsed = resp.model;
      totalMs += resp.durationMs;
      totalTokens.prompt += resp.tokens.prompt;
      totalTokens.completion += resp.tokens.completion;
      totalTokens.total += resp.tokens.total;

      const parsed = extractJsonObject(resp.content);
      const val = validateAiAnalysisResponse(parsed, ev, availableMarkets);
      if (val.valid) {
        return {
          ok: true,
          aiSource: 'groq',
          modelUsed,
          attempts: attempt,
          tokens: totalTokens,
          durationMs: totalMs,
          rejectedFabricated: val.rejectedFabricated,
          analysis: val.cleaned,
        };
      }
      lastErr = val.errors.join('; ');
    } catch (e) {
      lastErr = e.message;
      // On HTTP 413 (Request Too Large), tighten market slice once on retry rather than repeating the same oversized payload
      if (e.httpStatus === 413 || /HTTP 413/i.test(String(e.message || ''))) {
        if (maxMarkets > 20) {
          maxMarkets = 20;
        } else {
          break;
        }
      }
    }
  }

  // If Groq failed after safe retries, fall back cleanly if allowed, otherwise report failure
  if (opts.fallbackOnError !== false && Array.isArray(opts.deterministicCandidates)) {
    const fb = analyzeFixtureOfflineFallback(ev, opts.deterministicCandidates, statsPacket);
    fb.groqError = lastErr;
    fb.tokens = totalTokens;
    fb.durationMs = totalMs;
    return fb;
  }

  return {
    ok: false,
    aiSource: 'groq_failed',
    modelUsed,
    error: lastErr,
    tokens: totalTokens,
    durationMs: totalMs,
    analysis: null,
  };
}

// Phase 7 — Strict Rank 1 -> Rank 2 -> Rank 3 Fallback against live bookmaker markets.
// Never substitutes an unanalyzed outcome or line. Skips the fixture if all 3 are unavailable.
function resolveRankedSelectionWithFallback(analysis, liveMarkets, ev = {}) {
  const trace = {
    rank1Attempted: false,
    rank2Fallback: false,
    rank3Fallback: false,
    selectedRank: 0,
    skipped: false,
    reason: '',
    attempts: [],
  };

  if (!analysis || analysis.noSelection === true || !Array.isArray(analysis.recommendations) || !analysis.recommendations.length) {
    trace.skipped = true;
    trace.reason = (analysis && analysis.noSelectionReason) || 'no_selection';
    return { selected: null, liveMarket: null, trace };
  }

  const sp = String((ev && ev.sport) || 'football').toLowerCase();
  const avail = summarizeAvailableMarkets({ ...ev, markets: liveMarkets });

  const sorted = [...analysis.recommendations].sort((a, b) => (a.rank || 99) - (b.rank || 99)).slice(0, 3);
  for (let i = 0; i < sorted.length; i++) {
    const rec = sorted[i];
    const rankNum = i + 1;
    if (rankNum === 1) trace.rank1Attempted = true;
    if (rankNum === 2) trace.rank2Fallback = true;
    if (rankNum === 3) trace.rank3Fallback = true;

    // Validate exact match against live bookmaker catalogue
    const liveMatch = matchRecommendationToLiveMarket(rec, avail, ev);
    if (!liveMatch) {
      trace.attempts.push({ rank: rankNum, approvedMarketId: rec.approvedMarketId, outcome: rec.outcome, ok: false, reason: 'unavailable_in_live_catalogue' });
      continue;
    }

    // Confirm raw live market object is still active & valid (not suspended)
    const rawMarket = liveMarkets[liveMatch.liveMarketIndex];
    if (!rawMarket || !sportMarkets.isLiveMarketBookable(rawMarket)) {
      trace.attempts.push({ rank: rankNum, approvedMarketId: rec.approvedMarketId, outcome: rec.outcome, ok: false, reason: 'invalid_or_suspended_live_odds' });
      continue;
    }

    // Double-check exact market identity:
    // - Football: strictly verified against predefined football approved_markets dictionary.
    // - Non-football: verified directly against live bookmaker market title/outcome/odds (no fixed allowlist).
    if (sp === 'football') {
      const recheck = approvedMarkets.matchApprovedMarket(rawMarket.title, rawMarket.label, ev);
      if (!recheck || !recheck.approved || recheck.approvedMarketId !== rec.approvedMarketId) {
        trace.attempts.push({ rank: rankNum, approvedMarketId: rec.approvedMarketId, outcome: rec.outcome, ok: false, reason: 'market_identity_mismatch' });
        continue;
      }
    } else {
      if (norm(rawMarket.title) !== norm(liveMatch.title) || norm(rawMarket.label) !== norm(liveMatch.outcome)) {
        trace.attempts.push({ rank: rankNum, approvedMarketId: rec.approvedMarketId, outcome: rec.outcome, ok: false, reason: 'live_market_identity_mismatch' });
        continue;
      }
    }

    trace.selectedRank = rankNum;
    trace.attempts.push({ rank: rankNum, approvedMarketId: rec.approvedMarketId, outcome: liveMatch.outcome, odds: rawMarket.odds, ok: true });
    return {
      selected: {
        ...rec,
        rank: rankNum,
        market: rawMarket.title,
        outcome: rawMarket.label,
        odds: Number(rawMarket.odds),
        canonicalOutcome: liveMatch.canonicalOutcome,
        line: liveMatch.line,
        side: liveMatch.side,
        teamSide: liveMatch.teamSide,
        dir: liveMatch.dir,
        period: liveMatch.period || 'ft',
        marketId: rawMarket.marketId != null ? String(rawMarket.marketId) : (liveMatch.marketId || ''),
        outcomeId: rawMarket.outcomeId != null ? String(rawMarket.outcomeId) : (liveMatch.outcomeId || ''),
        specifier: rawMarket.specifier != null ? String(rawMarket.specifier) : (liveMatch.specifier || ''),
        aiDiscovered: Boolean(liveMatch.aiDiscovered),
      },
      liveMarket: rawMarket,
      trace,
    };
  }

  trace.skipped = true;
  trace.reason = 'all_ranked_recommendations_unavailable';
  return { selected: null, liveMarket: null, trace };
}

module.exports = {
  PRIMARY_MODEL,
  FALLBACK_MODEL,
  getGroqKey,
  summarizeAvailableMarkets,
  buildAnalystPrompt,
  extractJsonObject,
  validateAiAnalysisResponse,
  analyzeFixtureWithAi,
  analyzeFixtureOfflineFallback,
  resolveRankedSelectionWithFallback,
};
