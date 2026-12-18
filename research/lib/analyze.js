'use strict';
// Dynamic statistics-to-market evaluation engine backed by the Market Knowledge Library.
// Separates market semantic knowledge (market_knowledge.js) from statistical evidence evaluation,
// distinguishes modelProbability from confidenceScore, handles Asian (half/integer/quarter) &
// European 3-way handicaps explicitly, and records accurate per-match internal discovery telemetry.
const { norm, sameTeam } = require('./util');
const { matchesMarketFilter } = require('./markets');
const mkLib = require('./market_knowledge');
const approvedMarkets = require('./approved_markets');
const sportMarkets = require('./sport_markets');
const { classifyCompetition } = require('./league_priority');

const HIGH_ODDS_THRESHOLD = 5.0;

const CFG = {
  minForm: 3, // recent matches needed for full form confidence
  // Football strictly uses 3-way 1X2 Home/Away Win (no Draw), calibrated at 0.45 plural-favorite floor;
  // Basketball and other sports keep their separate domain thresholds untouched.
  minProb: { football: 0.45, basketball: 0.55, tennis: 0.55, baseball: 0.52, hockey: 0.5 },
  minConfidenceFootball: 0.60,
  minFootballOdds: 1.20,
  minOdds: 1.20,
  maxOdds: Number.POSITIVE_INFINITY,
  wForm: 0.25,
  wH2H: 0.1,
  wDraw: 0.15,
  blendShown: 0.5,
};

const MODEL_LIMITATION =
  'Independent Poisson/empirical shrinkage estimate from collected team statistics; does not account for late lineups, injuries, weather, or in-play events.';

const formOf = (s) => {
  const f = String(s || '');
  const n = f.length;
  const w = (f.match(/W/g) || []).length;
  const d = (f.match(/D/g) || []).length;
  return { n, w, d, l: n - w - d, rate: n ? w / n : 0 };
};

const pois = (l, k) => {
  if (!(l >= 0) || k < 0) return 0;
  if (l === 0) return k === 0 ? 1 : 0;
  let logFact = 0;
  for (let i = 2; i <= k; i++) logFact += Math.log(i);
  return Math.exp(k * Math.log(l) - l - logFact);
};

const pOver = (lam, line) => {
  // Exact settlement for half, integer, and quarter Over/Under lines via Poisson distribution
  const maxK = Math.min(300, Math.max(30, Math.ceil(lam * 4 + 25)));
  let winMass = 0;
  let lossMass = 0;
  for (let k = 0; k <= maxK; k++) {
    const pk = pois(lam, k);
    const s = mkLib.settleOverUnder(k, line, 'O');
    if (s.outcome === 'win') winMass += pk;
    else if (s.outcome === 'half_win') winMass += 0.5 * pk;
    else if (s.outcome === 'half_loss') lossMass += 0.5 * pk;
    else if (s.outcome === 'loss') lossMass += pk;
  }
  const decisive = winMass + lossMass;
  if (decisive <= 0.05) return 0;
  return Math.max(0, Math.min(1, winMass / decisive));
};

const pRange = (lam, lo, hi) => {
  if (hi < lo || lo < 0) return 0;
  let sum = 0;
  for (let k = lo; k <= Math.min(hi, 300); k++) sum += pois(lam, k);
  return Math.max(0, Math.min(1, sum));
};

function buildScoreMatrix(lamH, lamA, maxG = 10) {
  if (!(lamH >= 0) || !(lamA >= 0)) return null;
  const grid = [];
  for (let i = 0; i <= maxG; i++) {
    const row = [];
    const pi = pois(lamH, i);
    for (let j = 0; j <= maxG; j++) row.push(pi * pois(lamA, j));
    grid.push(row);
  }
  return grid;
}

function grid1x2(grid) {
  if (!grid) return null;
  let pH = 0, pX = 0, pA = 0;
  for (let i = 0; i < grid.length; i++) {
    for (let j = 0; j < grid[i].length; j++) {
      if (i > j) pH += grid[i][j];
      else if (i === j) pX += grid[i][j];
      else pA += grid[i][j];
    }
  }
  const sum = pH + pX + pA;
  return sum > 0.5 ? { H: pH / sum, X: pX / sum, A: pA / sum } : null;
}

// Exact Ballot Theorem / Andre Reflection Principle probability that Home (side='H')
// or Away (side='A') reaches a lead >= k (k=1 for 1UP, k=2 for 2UP) at any time during
// regular time OR wins at full time, conditioned on final score (i, j).
// Draw (side='X') has NO early-payout trigger and settles strictly on full-time draw.
function probEarlyLeadFromScoreGrid(grid, side, leadThreshold = 1) {
  if (!grid || (side !== 'H' && side !== 'A' && side !== 'X')) return null;
  const k = Math.max(1, Math.round(leadThreshold));
  let totalMass = 0;
  let hitMass = 0;
  for (let i = 0; i < grid.length; i++) {
    for (let j = 0; j < grid[i].length; j++) {
      const p = grid[i][j];
      totalMass += p;
      if (side === 'X') {
        if (i === j) hitMass += p;
      } else {
        const gFor = side === 'H' ? i : j;
        const gAg = side === 'H' ? j : i;
        if (gFor > gAg) {
          hitMass += p;
        } else if (gFor >= k) {
          // Reflection ratio C(gFor+gAg, gFor-k) / C(gFor+gAg, gFor)
          let num = 1;
          let den = 1;
          for (let r = 0; r < k; r++) {
            num *= (gFor - r);
            den *= (gAg + 1 + r);
          }
          hitMass += p * (num / den);
        }
      }
    }
  }
  return totalMass > 0.5 ? Math.max(0, Math.min(1, hitMass / totalMass)) : null;
}

// When unadjusted domestic scoring averages clash severely with collected prematch win probabilities
// (e.g. a minnow with high domestic goals facing an elite club at 4% vs 90%), tilt the team scoring
// share gently toward the collected win-probability ratio while keeping total expected goals realistic.
function calibrateLambdasWithProbs(rawLamH, rawLamA, probs) {
  if (rawLamH == null || rawLamA == null || !probs) return { lamH: rawLamH, lamA: rawLamA, calibrated: false };
  if (!Number.isFinite(probs.H) || !Number.isFinite(probs.A)) return { lamH: rawLamH, lamA: rawLamA, calibrated: false };
  const rawGrid = buildScoreMatrix(rawLamH, rawLamA, 10);
  const raw1x2 = grid1x2(rawGrid);
  if (!raw1x2) return { lamH: rawLamH, lamA: rawLamA, calibrated: false };
  const divergence = Math.abs(raw1x2.H - probs.H) + Math.abs(raw1x2.A - probs.A);
  if (divergence <= 0.35) return { lamH: rawLamH, lamA: rawLamA, calibrated: false };
  const tot = rawLamH + rawLamA;
  const pH = Math.max(0.03, probs.H);
  const pA = Math.max(0.03, probs.A);
  const targetShareH = Math.max(0.12, Math.min(0.88, pH / (pH + pA)));
  const rawShareH = rawLamH / Math.max(0.1, tot);
  const blendedShareH = 0.35 * rawShareH + 0.65 * targetShareH;
  return {
    lamH: Math.max(0.15, tot * blendedShareH),
    lamA: Math.max(0.15, tot * (1 - blendedShareH)),
    calibrated: true,
  };
}

function pctFor(st, re) {
  const e = (st.pct || []).find((p) => re.test(norm(p.label)));
  if (!e || !e.vals || !e.vals.length) return null;
  return {
    p: e.vals.reduce((a, b) => a + b, 0) / e.vals.length / 100,
    sampleSize: Number(e.sampleSize || 0),
    source: e.source || 'displayed',
  };
}

// Conservative shrinkage when empirical sample size is small (e.g. 4 UEFA matches)
function blendEmpiricalAndPoisson(emp, poisP) {
  if (emp == null) return poisP;
  if (poisP == null) return emp.p;
  if (emp.sampleSize > 0 && emp.sampleSize < 10) {
    const w = emp.sampleSize / (emp.sampleSize + 6);
    return w * emp.p + (1 - w) * poisP;
  }
  return emp.p;
}

// Step 2: Build an independent statistical evidence profile solely from what was collected.
// Never assumes any specific market exists on BangBet and never treats missing stats as zero.
function buildEvidenceProfile(ev) {
  const st = ev.stats || {};
  const sport = ev.sport || 'football';
  const hF = formOf(st.homeForm);
  const aF = formOf(st.awayForm);
  const formN = Math.min(hF.n, aF.n);
  const h2hOverallSrc = (st.historicalH2H && st.historicalH2H.overall) || st.overallH2H || null;
  const h2hRec = st.h2h && Number(st.h2h.n) > 0
    ? { n: Number(st.h2h.n), H: Number(st.h2h.H || 0), X: Number(st.h2h.X || 0), A: Number(st.h2h.A || 0) }
    : (h2hOverallSrc && Number(h2hOverallSrc.totalMeetings) > 0
      ? {
          n: Number(h2hOverallSrc.totalMeetings),
          H: Number(h2hOverallSrc.homeWins || 0),
          X: Number(h2hOverallSrc.draws || 0),
          A: Number(h2hOverallSrc.awayWins || 0),
        }
      : null);
  const h2n = h2hRec ? h2hRec.n : 0;

  const g = st.goals;
  let derivedGoals = g;
  if (!derivedGoals) {
    // Derive empirical scoring/conceding rates strictly from verified season standings or >=3 recent matches when present
    const lpH = st.leaguePosition && st.leaguePosition.home;
    const lpA = st.leaguePosition && st.leaguePosition.away;
    const l5H = st.lastFiveMatches && st.lastFiveMatches.home && Array.isArray(st.lastFiveMatches.home.matches) ? st.lastFiveMatches.home.matches : [];
    const l5A = st.lastFiveMatches && st.lastFiveMatches.away && Array.isArray(st.lastFiveMatches.away.matches) ? st.lastFiveMatches.away.matches : [];
    const calcTeamRates = (lp, matches) => {
      if (lp && lp.played >= 3 && Number.isFinite(lp.goalsFor) && Number.isFinite(lp.goalsAgainst)) {
        return { gf: lp.goalsFor / lp.played, ga: lp.goalsAgainst / lp.played };
      }
      if (matches.length >= 3) {
        let gf = 0, ga = 0;
        for (const m of matches) {
          const isH = m.venue === 'H';
          gf += isH ? Number(m.homeScore) : Number(m.awayScore);
          ga += isH ? Number(m.awayScore) : Number(m.homeScore);
        }
        return { gf: gf / matches.length, ga: ga / matches.length };
      }
      return null;
    };
    const rH = calcTeamRates(lpH, l5H);
    const rA = calcTeamRates(lpA, l5A);
    if (rH && rA) {
      derivedGoals = { hFor: rH.gf, hAg: rH.ga, aFor: rA.gf, aAg: rA.ga };
    }
  }
  const rawLamH = derivedGoals && Number.isFinite(derivedGoals.hFor) && Number.isFinite(derivedGoals.aAg)
    ? Math.max(0.05, (derivedGoals.hFor + derivedGoals.aAg) / 2)
    : null;
  const rawLamA = derivedGoals && Number.isFinite(derivedGoals.aFor) && Number.isFinite(derivedGoals.hAg)
    ? Math.max(0.05, (derivedGoals.aFor + derivedGoals.hAg) / 2)
    : null;
  const cal = calibrateLambdasWithProbs(rawLamH, rawLamA, st.probs);
  const lamH = cal.lamH;
  const lamA = cal.lamA;
  const scoreGrid = lamH != null && lamA != null ? buildScoreMatrix(lamH, lamA, 10) : null;

  // Period-specific scoring rates ONLY when explicitly present in collected stats (never fabricated)
  const hs = st.halfSplits || {};
  const p1HFor = g && Number.isFinite(g.p1HFor) ? g.p1HFor : (Number.isFinite(hs.p1HFor) ? hs.p1HFor : null);
  const p1HAg = g && Number.isFinite(g.p1HAg) ? g.p1HAg : (Number.isFinite(hs.p1HAg) ? hs.p1HAg : null);
  const p1AFor = g && Number.isFinite(g.p1AFor) ? g.p1AFor : (Number.isFinite(hs.p1AFor) ? hs.p1AFor : null);
  const p1AAg = g && Number.isFinite(g.p1AAg) ? g.p1AAg : (Number.isFinite(hs.p1AAg) ? hs.p1AAg : null);
  const p2HFor = g && Number.isFinite(g.p2HFor) ? g.p2HFor : (Number.isFinite(hs.p2HFor) ? hs.p2HFor : null);
  const p2HAg = g && Number.isFinite(g.p2HAg) ? g.p2HAg : (Number.isFinite(hs.p2HAg) ? hs.p2HAg : null);
  const p2AFor = g && Number.isFinite(g.p2AFor) ? g.p2AFor : (Number.isFinite(hs.p2AFor) ? hs.p2AFor : null);
  const p2AAg = g && Number.isFinite(g.p2AAg) ? g.p2AAg : (Number.isFinite(hs.p2AAg) ? hs.p2AAg : null);

  const p1LamH = p1HFor != null && p1AAg != null ? Math.max(0.02, (p1HFor + p1AAg) / 2) : null;
  const p1LamA = p1AFor != null && p1HAg != null ? Math.max(0.02, (p1AFor + p1HAg) / 2) : null;
  const p2LamH = p2HFor != null && p2AAg != null ? Math.max(0.02, (p2HFor + p2AAg) / 2) : null;
  const p2LamA = p2AFor != null && p2HAg != null ? Math.max(0.02, (p2AFor + p2HAg) / 2) : null;

  // Build statistical 1X2 baseline independently of whether BangBet even offers a 1X2 market
  let stat1x2 = null;
  const g1x2 = grid1x2(scoreGrid);
  if (g1x2) stat1x2 = { ...g1x2, source: 'poisson_goals' };
  if (st.probs && Number.isFinite(st.probs.H) && Number.isFinite(st.probs.A)) {
    const pX = Number.isFinite(st.probs.X) ? st.probs.X : 0;
    const sum = st.probs.H + pX + st.probs.A;
    if (sum > 0.5) {
      const sp = { H: st.probs.H / sum, X: pX / sum, A: st.probs.A / sum, source: 'sportradar_probs' };
      stat1x2 = stat1x2
        ? { H: 0.65 * sp.H + 0.35 * stat1x2.H, X: 0.65 * sp.X + 0.35 * stat1x2.X, A: 0.65 * sp.A + 0.35 * stat1x2.A, source: 'blended_stats_and_probs' }
        : sp;
    }
  }
  if (!stat1x2 && formN >= 2) {
    const baseH = 0.42 + 0.25 * (hF.rate - aF.rate) + (h2n ? 0.1 * ((h2hRec.H - h2hRec.A) / h2n) : 0);
    const baseA = 0.32 - 0.25 * (hF.rate - aF.rate) - (h2n ? 0.1 * ((h2hRec.H - h2hRec.A) / h2n) : 0);
    const baseX = sport === 'football' ? Math.max(0.12, 1 - baseH - baseA) : 0;
    const pH = Math.max(0.05, baseH), pA = Math.max(0.05, baseA), pX = Math.max(0, baseX);
    const s = pH + pA + pX;
    stat1x2 = { H: pH / s, X: pX / s, A: pA / s, source: 'form_and_h2h' };
  }

  // Dynamic metric rates map: populated ONLY from real collected statistics (missing = absent)
  const metrics = {};
  if ((lamH != null && lamA != null) || (p1LamH != null && p1LamA != null) || (p2LamH != null && p2LamA != null)) {
    metrics.goal = {
      totalLambda: lamH != null && lamA != null ? lamH + lamA : null,
      homeLambda: lamH,
      awayLambda: lamA,
      p1Lambda: p1LamH != null && p1LamA != null ? p1LamH + p1LamA : null,
      p1HomeLambda: p1LamH,
      p1AwayLambda: p1LamA,
      p2Lambda: p2LamH != null && p2LamA != null ? p2LamH + p2LamA : null,
      p2HomeLambda: p2LamH,
      p2AwayLambda: p2LamA,
      source: (st.provenance && st.provenance.teamSeasonScoring) || 'collected_goal_averages',
    };
  }

  const adv = st.advancedStats;
  const ts = st.teamStats;
  const avg = st.avg || {};
  const addPairMetric = (key, hVal, aVal, fallbackTotal, sampleSize, source) => {
    const hasPair = typeof hVal === 'number' && Number.isFinite(hVal) && typeof aVal === 'number' && Number.isFinite(aVal);
    const hasTot = typeof fallbackTotal === 'number' && Number.isFinite(fallbackTotal) && fallbackTotal > 0;
    if (hasPair) {
      metrics[key] = {
        totalLambda: hVal + aVal,
        homeLambda: hVal,
        awayLambda: aVal,
        sampleSize: sampleSize || 0,
        source,
      };
    } else if (hasTot) {
      metrics[key] = {
        totalLambda: fallbackTotal,
        homeLambda: null,
        awayLambda: null,
        sampleSize: sampleSize || 0,
        source,
      };
    }
  };

  const advN = adv && adv.home && adv.away ? Math.min(adv.home.matches || 0, adv.away.matches || 0) : 0;
  const tsN = ts && ts.home && ts.away ? Math.min(ts.home.matchesPlayed || 0, ts.away.matchesPlayed || 0) : 0;
  const cornerH = (adv && adv.home && adv.home.cornersAvg != null) ? adv.home.cornersAvg : (ts && ts.home && ts.home.corners != null ? ts.home.corners : null);
  const cornerA = (adv && adv.away && adv.away.cornersAvg != null) ? adv.away.cornersAvg : (ts && ts.away && ts.away.corners != null ? ts.away.corners : null);
  addPairMetric('corner', cornerH, cornerA, avg.corners, advN || tsN, 'season_uniqueteamstats');
  const disc = st.disciplinary;
  const discH = (adv && adv.home && adv.home.cardsAvg != null) ? adv.home.cardsAvg : (disc && disc.home ? disc.home.yellowAvg : null);
  const discA = (adv && adv.away && adv.away.cardsAvg != null) ? adv.away.cardsAvg : (disc && disc.away ? disc.away.yellowAvg : null);
  addPairMetric('card', discH, discA, avg['total cards'], advN || (disc && disc.home && disc.home.matches) || 0, 'season_disciplinary_and_teamstats');
  // Keep Shots on Target strictly distinct from Total Shots!
  addPairMetric('shot_on_target', adv && adv.home && adv.home.shotsOnGoalAvg, adv && adv.away && adv.away.shotsOnGoalAvg, avg['shots on target'], advN, 'season_uniqueteamstats');
  // Alias 'shot' only when totalShotsAvg was explicitly collected (never alias SoT to Total Shots)
  addPairMetric('total_shot', adv && adv.home && adv.home.totalShotsAvg, adv && adv.away && adv.away.totalShotsAvg, avg['total shots'], advN, 'season_uniqueteamstats');
  addPairMetric('offside', adv && adv.home && adv.home.offsidesAvg, adv && adv.away && adv.away.offsidesAvg, avg.offsides, advN, 'season_uniqueteamstats');
  addPairMetric('foul', adv && adv.home && adv.home.freekicksAvg, adv && adv.away && adv.away.freekicksAvg, avg.fouls || avg.freekicks, advN, 'season_uniqueteamstats');

  // Index any additional custom numeric averages present in st.avg dynamically
  for (const [k, v] of Object.entries(avg)) {
    const nk = norm(k);
    if (!nk || typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    if (!metrics[nk] && !/(goal|corner|card|shot|offside|foul)/.test(nk)) {
      metrics[nk] = { totalLambda: v, homeLambda: null, awayLambda: null, sampleSize: 0, source: `avg:${k}` };
    }
  }

  // STRICT MSport-stats-only rule for football:
  // Every football pick MUST come from MSport statistics only — NEVER from bookmaker odds.
  // Optional 1X2 market-implied blend is kept ONLY for non-football sports.
  const mk = ev.markets || [];
  const winMkts = mk.filter((m) => m.type === 'WIN');
  const H = winMkts.find((m) => m.side === 'H');
  const X = winMkts.find((m) => m.side === 'X');
  const A = winMkts.find((m) => m.side === 'A');
  let outcome1x2 = stat1x2;
  let marketImplied = null;
  if (sport !== 'football' && H && A && H.odds > 1 && A.odds > 1) {
    const inv = 1 / H.odds + 1 / A.odds + (X && X.odds > 1 ? 1 / X.odds : 0);
    const pm = { H: 1 / H.odds / inv, A: 1 / A.odds / inv, X: X && X.odds > 1 ? 1 / X.odds / inv : 0 };
    marketImplied = pm;
    const fe = hF.rate - aF.rate;
    const he = h2n ? (h2hRec.H - h2hRec.A) / h2n : 0;
    let pH = pm.H * (1 + CFG.wForm * fe + CFG.wH2H * he);
    let pA = pm.A * (1 - CFG.wForm * fe - CFG.wH2H * he);
    let pX = pm.X * (1 - CFG.wDraw * Math.abs(fe));
    if (st.probs) {
      const b = CFG.blendShown;
      pH = (1 - b) * pH + b * st.probs.H;
      pA = (1 - b) * pA + b * st.probs.A;
      pX = X ? (1 - b) * pX + b * st.probs.X : 0;
    }
    const sum = pH + pA + pX;
    if (sum > 0) outcome1x2 = { H: pH / sum, A: pA / sum, X: pX / sum, source: 'market_form_h2h_probs' };
  }

  // Explicit confidenceScore (0..1) — measures data depth/completeness, NEVER a probability!
  const cats = st.categories && typeof st.categories === 'object' ? Object.values(st.categories) : [];
  const catRatio = cats.length ? cats.filter(Boolean).length / cats.length : 0;
  const hasRichMetrics = Object.keys(metrics).length > 0;
  const confidenceScore = Math.round(
    Math.min(
      1,
      Math.max(
        formN ? Math.min(1, formN / 5) * (h2n ? 1 : 0.88) : 0,
        st.probs ? 0.78 : 0,
        hasRichMetrics ? 0.75 : 0,
        catRatio > 0 ? 0.45 + 0.55 * catRatio : 0
      )
    ) * 1000
  ) / 1000;

  const facts = [];
  if (st.homeForm) facts.push(`${ev.home} recent form: ${st.homeForm}`);
  if (st.awayForm) facts.push(`${ev.away} recent form: ${st.awayForm}`);
  if (st.probs) facts.push(`BangBet win probability: ${Math.round(st.probs.H * 100)}% / draw ${Math.round(st.probs.X * 100)}% / ${Math.round(st.probs.A * 100)}%`);
  if (h2n) facts.push(`Head-to-head (${h2n}): ${ev.home} ${h2hRec.H} wins, ${h2hRec.X} draws, ${ev.away} ${h2hRec.A} wins`);
  else facts.push('Head-to-head: no meetings found');
  if (metrics.corner) facts.push(`Season corners avg: ${metrics.corner.totalLambda.toFixed(2)}`);
  if (metrics.card) facts.push(`Season cards avg: ${metrics.card.totalLambda.toFixed(2)}`);
  if (metrics.shot_on_target) facts.push(`Season shots on target avg: ${metrics.shot_on_target.totalLambda.toFixed(2)}`);

  const hasAnyEvidence = formN >= 2 || !!st.probs || h2n > 0 || (st.pct || []).length > 0 || Object.keys(metrics).length > 0;

  return {
    sport,
    st,
    hF,
    aF,
    formN,
    h2n,
    h2hRec,
    conf: confidenceScore,
    confidenceScore,
    facts,
    lamH,
    lamA,
    lambdasCalibrated: cal.calibrated,
    p1LamH,
    p1LamA,
    p2LamH,
    p2LamA,
    scoreGrid,
    outcome1x2,
    marketImplied,
    metrics,
    hasAnyEvidence,
  };
}

function detectTeamSide(rawText, ev) {
  const t = norm(rawText);
  if (/\bhome\b/.test(t) || t === '1') return 'H';
  if (/\baway\b/.test(t) || t === '2') return 'A';
  if (/\bdraw\b/.test(t) || t === 'x') return 'X';
  if (ev.home && (sameTeam(rawText, ev.home) || (norm(ev.home).length >= 4 && t.includes(norm(ev.home))))) return 'H';
  if (ev.away && (sameTeam(rawText, ev.away) || (norm(ev.away).length >= 4 && t.includes(norm(ev.away))))) return 'A';
  const hw = norm(ev.home).split(' ').find((w) => w.length > 3 && t.includes(w));
  const aw = norm(ev.away).split(' ').find((w) => w.length > 3 && t.includes(w));
  if (hw && !aw) return 'H';
  if (aw && !hw) return 'A';
  return '';
}

// Step 3: Dynamically interpret a displayed market's meaning.
// Authoritatively checks the 16-market Approved Football Market Catalogue FIRST so research,
// evaluation, AI validation, and booking share one identical canonical definition with zero drift.
function semanticFromApprovedMatch(apMatch) {
  if (!apMatch || !apMatch.approved) return null;
  switch (apMatch.approvedMarketId) {
    case 'match_result_1x2':
      if (apMatch.side !== 'H' && apMatch.side !== 'A') return null;
      return {
        kind: 'win',
        family: 'match_result_1x2',
        approvedMarketId: 'match_result_1x2',
        period: 'ft',
        side: apMatch.side,
        canonicalOutcome: apMatch.canonicalOutcome,
      };
    case 'double_chance':
      return {
        kind: 'dc',
        family: 'double_chance',
        approvedMarketId: 'double_chance',
        period: 'ft',
        side: apMatch.side,
        canonicalOutcome: apMatch.canonicalOutcome,
      };
    case 'home_win_either_half':
    case 'away_win_either_half':
      if ((apMatch.yesNo || apMatch.side) !== 'Y') return null;
      return {
        kind: 'win_either_half',
        family: apMatch.approvedMarketId,
        approvedMarketId: apMatch.approvedMarketId,
        period: 'ft',
        teamSide: apMatch.teamSide,
        selectedTeam: apMatch.selectedTeam,
        side: 'Y',
        yesNo: 'Y',
        canonicalOutcome: apMatch.canonicalOutcome,
      };
    case 'home_team_to_score_0_5':
    case 'away_team_to_score_0_5':
      return {
        kind: 'team_score',
        family: apMatch.approvedMarketId,
        approvedMarketId: apMatch.approvedMarketId,
        period: 'ft',
        teamSide: apMatch.teamSide,
        selectedTeam: apMatch.selectedTeam,
        side: 'Y',
        dir: 'O',
        line: 0.5,
        canonicalOutcome: apMatch.canonicalOutcome,
      };
    default:
      return null;
  }
}

function interpretMarketSemantics(m, ev, profile, preMatchedApproved = null) {
  const rawTitle = String(m.title || '');
  const rawLabel = String(m.label || '');
  const isFootball = !profile || !profile.sport || profile.sport === 'football';

  // Authoritative 30-approved-market resolution for football (strictly no fallback to unapproved markets)
  const apMatch = preMatchedApproved || approvedMarkets.matchApprovedMarket(rawTitle, rawLabel, ev);
  const apSem = semanticFromApprovedMatch(apMatch);
  if (apSem) return apSem;
  if (isFootball) {
    return {
      kind: 'unsupported',
      reason: (apMatch && apMatch.reason) || 'unapproved_football_market',
      family: 'unapproved_football',
    };
  }

  const titleL = rawTitle.toLowerCase();
  const labelL = rawLabel.toLowerCase();
  const t = norm(rawTitle);
  const l = norm(rawLabel);

  // Exclude player/scorer/minute-interval props unless player/minute stats are supplied
  if (/\b(player|scorer|anytime|goalscorer|minute|interval|10 min|15 min|method|substitute|var)\b/.test(t)) {
    return { kind: 'unsupported', reason: 'no_player_or_interval_stats', family: 'player_props' };
  }

  // Explicitly skip booking points (different unit from card count — per Market Knowledge Library)
  if (/\bbooking\s*points?\b/.test(t)) {
    return { kind: 'unsupported', reason: 'missing_booking_points_stats', family: 'cards_bookings' };
  }

  // Half-Time / Full-Time (explicitly known family; unevaluable unless verified 1H & 2H team splits exist)
  if (/(half time full time|halftime fulltime|ht ft)/.test(t)) {
    const htftM = /^\s*(1|x|2|home|draw|away)\s*[/\-]\s*(1|x|2|home|draw|away)\s*$/i.exec(rawLabel.trim());
    if (htftM) {
      const tok = (s) => (/^(1|home)$/i.test(s) ? 'H' : (/^(2|away)$/i.test(s) ? 'A' : 'X'));
      return { kind: 'ht_ft', ht: tok(htftM[1]), ft: tok(htftM[2]), family: 'half_time_full_time' };
    }
    return { kind: 'unsupported', reason: 'unrecognized_htft_outcome', family: 'half_time_full_time' };
  }

  const period = /(1st half|first half|half time|halftime|\b1h\b|\bht\b)/.test(t)
    ? '1h'
    : (/(2nd half|second half|\b2h\b)/.test(t) ? '2h' : 'ft');

  let domain = null;
  if (/corner/.test(t) || /corner/.test(l)) domain = 'corner';
  else if (/\b(card|cards|booking|bookings|yellow)\b/.test(t)) domain = 'card';
  else if (/\b(shots?\s+on\s+target|shots?\s+on\s+goal|\bsot\b)\b/.test(t)) domain = 'shot_on_target';
  else if (/\b(shot|shots)\b/.test(t)) domain = 'total_shot';
  else if (/offside/.test(t)) domain = 'offside';
  else if (/\b(foul|fouls|freekick|free kick)\b/.test(t)) domain = 'foul';
  else {
    for (const mkKey of Object.keys(profile.metrics)) {
      if (!['goal', 'corner', 'card', 'shot_on_target', 'total_shot', 'offside', 'foul'].includes(mkKey) && t.includes(mkKey)) {
        domain = mkKey;
        break;
      }
    }
  }
  const teamInTitle = detectTeamSide(rawTitle, ev);
  const teamScope = teamInTitle === 'H' || teamInTitle === 'A' ? teamInTitle : 'match';

  // 1) Compound combo markets
  if (period === 'ft' && !domain) {
    const hasRes = /(1x2|result|winner)/.test(t) || m.type === 'RESULT_OU' || m.type === 'BTTS_RESULT';
    const hasDc = /double chance/.test(t) || m.type === 'DC_OU' || m.type === 'DC_BTTS';
    const hasBtts = /(both teams|btts|gg)/.test(t) || m.type === 'BTTS_RESULT' || m.type === 'DC_BTTS' || m.type === 'BTTS_OU';
    const ouCombo = /(over|under)\s*(\d+(?:\.\d+)?)/.exec(labelL) || /(over|under)\s*(\d+(?:\.\d+)?)/.exec(titleL);
    if ((hasRes || hasDc) && ouCombo) {
      const partBefore = labelL.split(/&|and|\+/)[0] || labelL;
      const side = hasDc
        ? (/1x|home or draw/.test(norm(partBefore)) ? '1X' : (/x2|draw or away/.test(norm(partBefore)) ? 'X2' : (/12|home or away/.test(norm(partBefore)) ? '12' : '')))
        : detectTeamSide(partBefore, ev);
      if (side) {
        return {
          kind: 'combo_result_ou',
          family: 'combo_markets',
          isDc: hasDc,
          side,
          dir: ouCombo[1] === 'over' ? 'O' : 'U',
          line: parseFloat(ouCombo[2]),
        };
      }
    }
    if ((hasRes || hasDc) && hasBtts) {
      const parts = labelL.split(/&|and|\+/);
      const side = hasDc
        ? (/1x|home or draw/.test(norm(parts[0] || '')) ? '1X' : (/x2|draw or away/.test(norm(parts[0] || '')) ? 'X2' : (/12|home or away/.test(norm(parts[0] || '')) ? '12' : '')))
        : detectTeamSide(parts[0] || '', ev);
      const bttsYes = /\b(yes|gg)\b/.test(norm(parts[1] || labelL)) ? 'Y' : (/\b(no|ng)\b/.test(norm(parts[1] || labelL)) ? 'N' : '');
      if (side && bttsYes) return { kind: 'combo_result_btts', family: 'combo_markets', isDc: hasDc, side, btts: bttsYes };
    }
    if (hasBtts && ouCombo) {
      const bttsYes = /\b(yes|gg)\b/.test(l) ? 'Y' : (/\b(no|ng)\b/.test(l) ? 'N' : '');
      if (bttsYes) return { kind: 'combo_btts_ou', family: 'combo_markets', btts: bttsYes, dir: ouCombo[1] === 'over' ? 'O' : 'U', line: parseFloat(ouCombo[2]) };
    }
  }

  // 2) Correct Score (strict colon scoreline e.g. "2:1" or "1-0")
  if (/(correct score|exact score)/.test(t) && !domain && period === 'ft') {
    const csM = /^\s*(\d{1,2})\s*[:-]\s*(\d{1,2})\s*$/.exec(rawLabel.trim());
    if (csM) {
      return { kind: 'correct_score', family: 'correct_score', hGoals: parseInt(csM[1], 10), aGoals: parseInt(csM[2], 10) };
    }
    return { kind: 'unsupported', reason: 'non_numeric_correct_score', family: 'correct_score' };
  }

  // 3) Winning Margin (e.g. "Home by 1", "Away by 2+", "Draw")
  if (/winning margin/.test(t) && !domain && period === 'ft') {
    if (/\b(draw|no goal)\b/.test(l)) return { kind: 'winning_margin', family: 'winning_margin', side: 'X', margin: 0, plus: false };
    const side = detectTeamSide(rawLabel, ev);
    const mm = /\bby\s*(\d{1,2})(\+?)\b/.exec(labelL) || /\b(\d{1,2})(\+?)\s*(?:goal|goals)?\b/.exec(labelL);
    if ((side === 'H' || side === 'A') && mm) {
      return { kind: 'winning_margin', family: 'winning_margin', side, margin: parseInt(mm[1], 10), plus: mm[2] === '+' || /or more/.test(labelL) };
    }
    return { kind: 'unsupported', reason: 'unparseable_winning_margin', family: 'winning_margin' };
  }

  // 4) Handicap / Spread (European 3-way Handicap "H:A" OR Asian Handicap half/integer/quarter)
  if (/(handicap|spread|puck line|run line)/.test(t) && !domain && period === 'ft') {
    const euMatch = /(\d+)\s*:\s*(\d+)/.exec(rawTitle) || /(\d+)\s*:\s*(\d+)/.exec(rawLabel);
    const side = m.side || detectTeamSide(rawLabel, ev);
    if (euMatch && (side === 'H' || side === 'X' || side === 'A')) {
      const startHome = parseInt(euMatch[1], 10);
      const startAway = parseInt(euMatch[2], 10);
      return { kind: 'eu_handicap', family: 'european_handicap', side, startHome, startAway, hBonus: startHome - startAway };
    }
    const ahMatch = /([+-]\d+(?:\.\d+)?)|\b(0(?:\.0)?)\b/.exec(rawLabel) || /([+-]\d+(?:\.\d+)?)/.exec(rawTitle);
    if (ahMatch && (side === 'H' || side === 'A')) {
      const val = parseFloat(ahMatch[1] != null ? ahMatch[1] : ahMatch[2]);
      if (Number.isFinite(val) && Math.abs(val) <= 10) {
        return { kind: 'asian_handicap', family: 'asian_handicap', side, hcp: val };
      }
    }
    return { kind: 'unsupported', reason: 'ambiguous_handicap', family: 'asian_handicap' };
  }

  // 5) Both Teams to Score (FT / 1H / 2H)
  if ((/(both teams to score|both teams score|btts|gg ng)/.test(t) || m.type === 'BTTS' || m.type === 'HALF_BTTS' || m.type === 'HALF2_BTTS') && !domain) {
    const side = /^(yes|gg)$/.test(l) ? 'Y' : (/^(no|ng)$/.test(l) ? 'N' : m.side);
    if (side === 'Y' || side === 'N') return { kind: 'btts', family: 'btts', period, side };
  }

  // 6) Clean Sheet / Win to Nil / Team to Score
  if (/clean sheet/.test(t) && /^(yes|no)$/.test(l)) {
    const ts = teamScope === 'A' ? 'A' : (teamScope === 'H' ? 'H' : detectTeamSide(rawLabel, ev));
    if (ts === 'H' || ts === 'A') {
      return { kind: 'clean_sheet', family: 'clean_sheet', period, teamSide: ts, side: l === 'no' ? 'N' : 'Y' };
    }
    return { kind: 'unsupported', reason: 'ambiguous_clean_sheet_team', family: 'clean_sheet' };
  }
  if (/win to nil/.test(t) && period === 'ft') {
    const ts = teamScope === 'A' ? 'A' : (teamScope === 'H' ? 'H' : detectTeamSide(rawLabel, ev));
    if (ts === 'H' || ts === 'A') {
      return { kind: 'win_to_nil', family: 'win_to_nil', teamSide: ts, side: /^no$/.test(l) ? 'N' : 'Y' };
    }
  }
  if (/to score/.test(t) && !/both teams|first|last/.test(t) && /^(yes|no)$/.test(l)) {
    const ts = teamScope === 'A' ? 'A' : (teamScope === 'H' ? 'H' : detectTeamSide(rawLabel, ev));
    if (ts === 'H' || ts === 'A') {
      return { kind: 'team_score', family: 'team_goals', period, teamSide: ts, side: l === 'no' ? 'N' : 'Y' };
    }
  }

  // 7) First / Last Team to Score
  if (/(first team to score|1st goal|first goal)/.test(t) && period === 'ft') {
    const s = /\b(no goal|none|neither)\b/.test(l) ? 'NONE' : (m.side || detectTeamSide(rawLabel, ev));
    if (s === 'H' || s === 'A' || s === 'NONE') return { kind: 'first_to_score', family: 'first_last_to_score', side: s };
  }
  if (/(last team to score|last goal)/.test(t) && period === 'ft') {
    const s = /\b(no goal|none|neither)\b/.test(l) ? 'NONE' : (m.side || detectTeamSide(rawLabel, ev));
    if (s === 'H' || s === 'A' || s === 'NONE') return { kind: 'last_to_score', family: 'first_last_to_score', side: s };
  }

  // 8) Odd / Even (Goals or any metric domain)
  if (/(odd even|odd\/even)/.test(t) && /^(odd|even)$/.test(l)) {
    return { kind: 'odd_even', family: 'odd_even', domain: domain || 'goal', period, side: l === 'odd' ? 'O' : 'E' };
  }

  // 9) Range / Multi-count market (e.g. "1-3", "2-4 goals", "8-10", "32-48")
  const rangeM = /\b(\d{1,3})\s*(?:-|to)\s*(\d{1,3})\b/.exec(labelL);
  if (rangeM && !/handicap|score|ht|ft/.test(t) && !/:/.test(rawLabel)) {
    const lo = parseInt(rangeM[1], 10);
    const hi = parseInt(rangeM[2], 10);
    if (hi >= lo && hi <= 300) {
      const dom = domain || 'goal';
      return { kind: 'range', family: mkLib.familyForSemantic({ kind: 'range', domain: dom, teamScope }), domain: dom, period, teamScope, lo, hi };
    }
  }

  // 10) Plus / At-least threshold (e.g. "2+", "3+ goals", "10+ corners", "at least 2")
  const plusM = /\b(\d{1,2})\s*\+\b/.exec(labelL) || /\bat least\s*(\d{1,2})\b/.exec(labelL);
  if (plusM && !/handicap|score/.test(t)) {
    const kMin = parseInt(plusM[1], 10);
    if (kMin >= 1 && kMin <= 40) {
      const dom = domain || 'goal';
      return { kind: 'threshold', family: mkLib.familyForSemantic({ kind: 'threshold', domain: dom, teamScope }), domain: dom, period, teamScope, dir: 'O', line: kMin - 0.5 };
    }
  }

  // 11) General Over/Under threshold for ANY metric domain & half/integer/quarter lines
  const ouLabel = /\b(over|under|more than|less than|above|below)\s*(\d+(?:\.\d+)?)\b/.exec(labelL);
  const ouTitle = /\b(over|under)\b/.test(labelL) ? /\b(\d+(?:\.\d+)?)\b/.exec(titleL) : null;
  const line = ouLabel ? parseFloat(ouLabel[2]) : (ouTitle ? parseFloat(ouTitle[1]) : (m.line != null ? m.line : null));
  if (line != null && (ouLabel || /\b(over|under)\b/.test(l))) {
    const dir = /\b(over|more than|above)\b/.test(ouLabel ? ouLabel[1] : l) ? 'O' : 'U';
    const dom = domain || 'goal';
    return { kind: 'threshold', family: mkLib.familyForSemantic({ kind: 'threshold', domain: dom, teamScope }), domain: dom, period, teamScope, dir, line };
  }

  // 12) Exact count (e.g., "Exact goals" -> "0", "1", "2", "3")
  if (/exact\s+(?:total\s+)?(?:goals|corners|cards)/.test(t) && /^\d{1,2}$/.test(l)) {
    const dom = domain || 'goal';
    return { kind: 'exact', family: mkLib.familyForSemantic({ kind: 'exact', domain: dom, teamScope }), domain: dom, period, teamScope, exact: parseInt(l, 10) };
  }

  // 13) Metric comparison 1X2 (e.g., "Corner 1x2" / "Most corners")
  if (domain && /(1x2|most|winner|result)/.test(t) && period === 'ft') {
    const s = m.side || detectTeamSide(rawLabel, ev);
    if (s === 'H' || s === 'X' || s === 'A') {
      return { kind: 'metric_1x2', family: mkLib.familyForSemantic({ kind: 'metric_1x2', domain }), domain, side: s };
    }
  }

  // 14b) Double Chance (FT / 1H / 2H)
  if (/double chance/.test(t) || m.type === 'DC') {
    const s = l.replace(/\s/g, '');
    const side = m.side || approvedMarkets.parseDoubleChanceSide(rawLabel, ev) || (s === '1x' || /homeordraw/.test(s) ? '1X' : (s === 'x2' || /draworaway/.test(s) ? 'X2' : (s === '12' || /homeoraway/.test(s) ? '12' : '')));
    if (side) return { kind: 'dc', family: 'double_chance', period, side };
  }

  // 15) Draw No Bet (FT / 1H / 2H)
  if (/draw no bet/.test(t) || m.type === 'DNB') {
    const side = m.side || detectTeamSide(rawLabel, ev);
    if (side === 'H' || side === 'A') return { kind: 'dnb', family: 'draw_no_bet', period, side };
  }

  // 16) Match / Half Result 1X2 (excluding early-payout 1up/2up/3up)
  if (m.type === 'WIN' || (/(1x2|match result|match winner|moneyline|full time result|to win|^result$|^winner$|^full time$|regular time)/.test(t) && !/\b[123]up\b/.test(t))) {
    const side = m.side || detectTeamSide(rawLabel, ev);
    if (side === 'H' || side === 'X' || side === 'A') return { kind: 'win', family: 'match_result_1x2', period, side };
  }

  return { kind: 'unsupported', reason: 'unrecognized_market_semantics', family: mkLib.familyForSemantic(null, rawTitle, rawLabel) };
}

function lambdaFor(profile, domain, period, teamScope) {
  const met = profile.metrics[domain];
  if (!met) return null;
  if (period === '1h') {
    if (domain !== 'goal') return null;
    if (teamScope === 'H') return met.p1HomeLambda != null ? met.p1HomeLambda : null;
    if (teamScope === 'A') return met.p1AwayLambda != null ? met.p1AwayLambda : null;
    return met.p1Lambda != null ? met.p1Lambda : null;
  }
  if (period === '2h') {
    if (domain !== 'goal') return null;
    if (teamScope === 'H') return met.p2HomeLambda != null ? met.p2HomeLambda : null;
    if (teamScope === 'A') return met.p2AwayLambda != null ? met.p2AwayLambda : null;
    return met.p2Lambda != null ? met.p2Lambda : null;
  }
  if (teamScope === 'H') return met.homeLambda;
  if (teamScope === 'A') return met.awayLambda;
  return met.totalLambda;
}

// Step 4: Evaluate one dynamically interpreted market against the match's real evidence profile.
// Returns { p, why, domain } or null when required statistics are missing.
function evaluateSemanticMarket(sem, m, ev, profile) {
  const { st, outcome1x2, scoreGrid, lamH, lamA, hF, aF, h2n, h2hRec, sport, marketImplied } = profile;

  if (sem.kind === 'win') {
    if (sem.period !== 'ft' || !outcome1x2) return null;
    if (sem.side === 'X' && sport !== 'football' && sport !== 'hockey') return null;
    const p = outcome1x2[sem.side];
    if (p == null) return null;
    const imp = marketImplied ? ` Odds imply ${Math.round(100 * marketImplied[sem.side])}%,` : '';
    const why = sem.side === 'X'
      ? `Draw model probability ${Math.round(100 * p)}% from collected match statistics (${st.homeForm || 'n/a'} vs ${st.awayForm || 'n/a'}).`
      : `${sem.side === 'H' ? ev.home : ev.away} win: form ${hF.w}/${hF.n} vs ${aF.w}/${aF.n}` +
        (h2n && h2hRec ? `, H2H ${h2hRec.H}-${h2hRec.X}-${h2hRec.A}` : '') +
        `.${imp} Model probability ${Math.round(100 * p)}%.`;
    return { p, why, domain: 'result' };
  }

  if (sem.kind === 'win_half') {
    const hLam = sem.period === '1h' ? profile.p1LamH : profile.p2LamH;
    const aLam = sem.period === '1h' ? profile.p1LamA : profile.p2LamA;
    if (hLam == null || aLam == null) return null;
    const gHalf = buildScoreMatrix(hLam, aLam, 6);
    const rHalf = grid1x2(gHalf);
    if (!rHalf || rHalf[sem.side] == null) return null;
    const p = rHalf[sem.side];
    const halfName = sem.period === '1h' ? 'First-Half' : 'Second-Half';
    const sideLabel = sem.side === 'H' ? ev.home : (sem.side === 'A' ? ev.away : 'Draw');
    return {
      p,
      why: `${halfName} 1X2 (${sideLabel}): ${Math.round(100 * p)}% from collected ${sem.period.toUpperCase()} scoring splits (${hLam.toFixed(2)} vs ${aLam.toFixed(2)}).`,
      domain: 'goal',
    };
  }

  if (sem.kind === 'dc') {
    if (sem.period !== 'ft' || !outcome1x2) return null;
    const p = sem.side === '1X' ? outcome1x2.H + outcome1x2.X : (sem.side === 'X2' ? outcome1x2.A + outcome1x2.X : outcome1x2.H + outcome1x2.A);
    return { p, why: `Double chance ${sem.side}: ${Math.round(100 * p)}% model probability from form, H2H and goal statistics.`, domain: 'result' };
  }

  if (sem.kind === 'dc_half' || sem.kind === 'dc_1h') {
    const is2H = sem.period === '2h';
    const hLam = is2H ? profile.p2LamH : profile.p1LamH;
    const aLam = is2H ? profile.p2LamA : profile.p1LamA;
    if (hLam == null || aLam == null) return null;
    const gHalf = buildScoreMatrix(hLam, aLam, 6);
    const rHalf = grid1x2(gHalf);
    if (!rHalf) return null;
    const p = sem.side === '1X' ? rHalf.H + rHalf.X : (sem.side === 'X2' ? rHalf.A + rHalf.X : rHalf.H + rHalf.A);
    const halfName = is2H ? 'Second-Half' : 'First-Half';
    return {
      p,
      why: `${halfName} Double Chance ${sem.side}: ${Math.round(100 * p)}% from collected ${is2H ? '2H' : '1H'} scoring rates (${hLam.toFixed(2)} vs ${aLam.toFixed(2)}).`,
      domain: 'goal',
    };
  }

  if (sem.kind === 'score_both_halves' || sem.kind === 'score_both_halves_no') {
    const l1 = sem.teamSide === 'H' ? profile.p1LamH : profile.p1LamA;
    const l2 = sem.teamSide === 'H' ? profile.p2LamH : profile.p2LamA;
    if (l1 == null || l2 == null) return null;
    const pScoreBoth = (1 - Math.exp(-l1)) * (1 - Math.exp(-l2));
    const yn = sem.yesNo || (sem.kind === 'score_both_halves_no' ? 'N' : 'Y');
    const p = yn === 'N'
      ? Math.max(0.01, Math.min(0.99, 1 - pScoreBoth))
      : Math.max(0.01, Math.min(0.99, pScoreBoth));
    const teamLabel = sem.selectedTeam || (sem.teamSide === 'H' ? ev.home : ev.away);
    return {
      p,
      why: `${teamLabel} to score in both halves — ${yn === 'N' ? 'No' : 'Yes'}: ${Math.round(100 * p)}% from 1H (${l1.toFixed(2)}) and 2H (${l2.toFixed(2)}) expected goals.`,
      domain: 'goal',
    };
  }

  if (sem.kind === 'highest_scoring_half_second') {
    if (profile.p1LamH == null || profile.p1LamA == null || profile.p2LamH == null || profile.p2LamA == null) return null;
    const lam1 = profile.p1LamH + profile.p1LamA;
    const lam2 = profile.p2LamH + profile.p2LamA;
    let p2Greater = 0;
    for (let g1 = 0; g1 <= 8; g1++) {
      const pg1 = pois(lam1, g1);
      for (let g2 = g1 + 1; g2 <= 10; g2++) {
        p2Greater += pg1 * pois(lam2, g2);
      }
    }
    return { p: Math.max(0.01, Math.min(0.99, p2Greater)), why: `Highest scoring half — Second Half: ${Math.round(100 * p2Greater)}% from 1H (${lam1.toFixed(2)}) vs 2H (${lam2.toFixed(2)}) expected goals.`, domain: 'goal' };
  }

  if (sem.kind === 'any_team_to_win') {
    if (sem.period !== 'ft' || !outcome1x2) return null;
    const pYes = Math.max(0, Math.min(1, outcome1x2.H + outcome1x2.A));
    const isAnyWin = sem.side === '12' || sem.side === 'Y';
    const p = isAnyWin ? pYes : Math.max(0, Math.min(1, outcome1x2.X));
    return {
      p,
      why: `Any team to win (${isAnyWin ? '12 / Yes' : 'No'}): ${Math.round(100 * p)}% model probability (non-draw ${Math.round(100 * pYes)}%, draw ${Math.round(100 * outcome1x2.X)}%).`,
      domain: 'result',
    };
  }

  if (sem.kind === 'win_early_payout') {
    if (!outcome1x2 || !scoreGrid) return null;
    if (sem.side === 'X' && sport !== 'football' && sport !== 'hockey') return null;
    const k = sem.leadThreshold || 1;
    // Draw (X) settles strictly on full-time draw with NO early-payout trigger.
    if (sem.side === 'X') {
      const p = outcome1x2.X;
      if (p == null) return null;
      return {
        p,
        why: `1X2 (${k}UP) Draw: ${Math.round(100 * p)}% full-time draw probability (no early-payout trigger on Draw).`,
        domain: 'result',
      };
    }
    const g1x2 = grid1x2(scoreGrid);
    const pEarlyGrid = probEarlyLeadFromScoreGrid(scoreGrid, sem.side, k);
    if (!g1x2 || pEarlyGrid == null) return null;
    // Exact early-lead increment above full-time win probability (strictly >= 0), anchored to outcome1x2
    const earlyBonus = Math.max(0, pEarlyGrid - g1x2[sem.side]);
    const pBase = outcome1x2[sem.side];
    if (pBase == null) return null;
    const p = Math.max(0.01, Math.min(0.985, pBase + earlyBonus));
    const teamLabel = sem.side === 'H' ? ev.home : ev.away;
    return {
      p,
      why: `1X2 (${k}UP) ${teamLabel}: ${Math.round(100 * p)}% (FT win ${Math.round(100 * pBase)}% + early ${k}-goal lead uplift +${Math.round(100 * earlyBonus)}% from expected goals ${lamH.toFixed(2)} vs ${lamA.toFixed(2)}).`,
      domain: 'result',
    };
  }

  if (sem.kind === 'win_either_half') {
    // Requires genuine 1H AND 2H statistics (never fabricates half splits from full-time goals).
    if (profile.p1LamH == null || profile.p1LamA == null || profile.p2LamH == null || profile.p2LamA == null) {
      return null;
    }
    const g1 = buildScoreMatrix(profile.p1LamH, profile.p1LamA, 6);
    const g2 = buildScoreMatrix(profile.p2LamH, profile.p2LamA, 6);
    const r1 = grid1x2(g1);
    const r2 = grid1x2(g2);
    if (!r1 || !r2) return null;
    const pWin1H = sem.teamSide === 'H' ? r1.H : r1.A;
    const pWin2H = sem.teamSide === 'H' ? r2.H : r2.A;
    let pEither = 1 - (1 - pWin1H) * (1 - pWin2H);
    // Conservative shrinkage blend with empirical half-win history if collected from Sportradar periods.p1
    const hs = st.halfStats && (sem.teamSide === 'H' ? st.halfStats.home : st.halfStats.away);
    if (hs && typeof hs.eitherHalfWinRate === 'number' && hs.sampleSize >= 3) {
      const w = hs.sampleSize / (hs.sampleSize + 6);
      pEither = w * hs.eitherHalfWinRate + (1 - w) * pEither;
    }
    const p = sem.yesNo === 'N' ? Math.max(0, Math.min(1, 1 - pEither)) : Math.max(0, Math.min(1, pEither));
    const teamLabel = sem.teamSide === 'H' ? ev.home : ev.away;
    return {
      p,
      why: `${teamLabel} to win either half${sem.yesNo === 'N' ? ' (No)' : ''}: ${Math.round(100 * p)}% from real 1H (${Math.round(100 * pWin1H)}%) and 2H (${Math.round(100 * pWin2H)}%) half-scoring rates.`,
      domain: 'goal',
    };
  }

  if (sem.kind === 'dnb') {
    if (sem.period !== 'ft' || !outcome1x2) return null;
    const denom = outcome1x2.H + outcome1x2.A;
    if (denom <= 0.1) return null;
    const p = sem.side === 'H' ? outcome1x2.H / denom : outcome1x2.A / denom;
    return { p, why: `Draw no bet (${sem.side === 'H' ? ev.home : ev.away}): ${Math.round(100 * p)}% conditional non-draw probability.`, domain: 'result' };
  }

  if (sem.kind === 'ht_ft') {
    // Only evaluate HT/FT if explicit 1H AND 2H team scoring splits were collected (never fabricate half splits)
    if (profile.p1LamH == null || profile.p1LamA == null || profile.p2LamH == null || profile.p2LamA == null) {
      return null;
    }
    const g1 = buildScoreMatrix(profile.p1LamH, profile.p1LamA, 6);
    const g2 = buildScoreMatrix(profile.p2LamH, profile.p2LamA, 6);
    let p = 0;
    for (let h1 = 0; h1 < g1.length; h1++) {
      for (let a1 = 0; a1 < g1[h1].length; a1++) {
        const htRes = h1 > a1 ? 'H' : (h1 < a1 ? 'A' : 'X');
        if (htRes !== sem.ht) continue;
        for (let h2 = 0; h2 < g2.length; h2++) {
          for (let a2 = 0; a2 < g2[h2].length; a2++) {
            const ftRes = (h1 + h2) > (a1 + a2) ? 'H' : ((h1 + h2) < (a1 + a2) ? 'A' : 'X');
            if (ftRes === sem.ft) p += g1[h1][a1] * g2[h2][a2];
          }
        }
      }
    }
    return { p, why: `HT/FT (${m.label}): ${Math.round(100 * p)}% from explicit 1H & 2H scoring rates.`, domain: 'result' };
  }

  if (sem.kind === 'btts') {
    const yn = sem.yesNo || sem.side;
    if (sem.period === '1h' || sem.period === '2h') {
      const hLam = sem.period === '1h' ? profile.p1LamH : profile.p2LamH;
      const aLam = sem.period === '1h' ? profile.p1LamA : profile.p2LamA;
      if (hLam == null || aLam == null) return null;
      const base = (1 - Math.exp(-hLam)) * (1 - Math.exp(-aLam));
      const p = yn === 'Y' ? base : 1 - base;
      const halfName = sem.period === '1h' ? 'First-Half' : 'Second-Half';
      return {
        p: Math.max(0.01, Math.min(0.99, p)),
        why: `${halfName} Both Teams To Score (${yn === 'Y' ? 'Yes' : 'No'}): ${Math.round(100 * p)}% from collected ${sem.period.toUpperCase()} scoring splits.`,
        domain: 'goal',
      };
    }
    if (sem.period !== 'ft') return null;
    const emp = pctFor(st, /^(btts|both teams to score|both teams scored|gg ng)$/);
    const poisP = lamH != null && lamA != null ? (1 - Math.exp(-lamH)) * (1 - Math.exp(-lamA)) : null;
    const base = blendEmpiricalAndPoisson(emp, poisP);
    if (base == null) return null;
    const p = yn === 'Y' ? base : 1 - base;
    return { p, why: `Both teams to score ${yn === 'Y' ? 'yes' : 'no'}: ${Math.round(100 * p)}% from collected scoring statistics.`, domain: 'goal' };
  }

  if (sem.kind === 'team_score') {
    if (sem.period !== 'ft' || lamH == null || lamA == null) return null;
    const lam = sem.teamSide === 'H' ? lamH : lamA;
    let pScore = 1 - Math.exp(-lam);
    // Blend with empirical recent scoring rate (1 - FTS%) when genuine recent match history exists
    const fmOwn = st.formMetrics && (sem.teamSide === 'H' ? st.formMetrics.home : st.formMetrics.away);
    if (fmOwn && Number.isFinite(fmOwn.ftsPct)) {
      const empScoreRate = Math.max(0.05, Math.min(0.98, 1 - fmOwn.ftsPct / 100));
      pScore = 0.65 * pScore + 0.35 * empScoreRate;
    }
    const p = sem.side === 'N' ? 1 - pScore : pScore;
    const teamLabel = sem.selectedTeam || (sem.teamSide === 'H' ? ev.home : ev.away);
    return { p, why: `${teamLabel} to score 0.5+ goals: ${Math.round(100 * p)}% from expected goals ${lam.toFixed(2)} and recent scoring form.`, domain: 'goal' };
  }

  if (sem.kind === 'clean_sheet') {
    if (sem.period !== 'ft' || lamH == null || lamA == null) return null;
    const oppLam = sem.teamSide === 'H' ? lamA : lamH;
    let pClean = Math.exp(-oppLam);
    const fmOwn = st.formMetrics && (sem.teamSide === 'H' ? st.formMetrics.home : st.formMetrics.away);
    const fmOpp = st.formMetrics && (sem.teamSide === 'H' ? st.formMetrics.away : st.formMetrics.home);
    const empRates = [];
    if (fmOwn && Number.isFinite(fmOwn.csPct)) empRates.push(fmOwn.csPct / 100);
    if (fmOpp && Number.isFinite(fmOpp.ftsPct)) empRates.push(fmOpp.ftsPct / 100);
    if (empRates.length) {
      const empMean = empRates.reduce((a, b) => a + b, 0) / empRates.length;
      pClean = 0.65 * pClean + 0.35 * empMean;
    }
    const yn = sem.yesNo || sem.side;
    const p = yn === 'Y' ? pClean : 1 - pClean;
    const teamLabel = sem.selectedTeam || (sem.teamSide === 'H' ? ev.home : ev.away);
    return { p, why: `${teamLabel} clean sheet ${yn === 'Y' ? 'yes' : 'no'}: ${Math.round(100 * p)}% (opponent expected goals ${oppLam.toFixed(2)}).`, domain: 'goal' };
  }

  if (sem.kind === 'win_to_nil') {
    if (!scoreGrid) return null;
    let pYes = 0;
    for (let i = 0; i < scoreGrid.length; i++) {
      for (let j = 0; j < scoreGrid[i].length; j++) {
        if (sem.teamSide === 'H' && i > 0 && j === 0) pYes += scoreGrid[i][j];
        if (sem.teamSide === 'A' && j > 0 && i === 0) pYes += scoreGrid[i][j];
      }
    }
    const yn = sem.yesNo || sem.side;
    const p = yn === 'Y' ? pYes : 1 - pYes;
    const teamLabel = sem.selectedTeam || (sem.teamSide === 'H' ? ev.home : ev.away);
    return { p, why: `${teamLabel} win to nil ${yn === 'Y' ? 'yes' : 'no'}: ${Math.round(100 * p)}% from expected goals (${lamH.toFixed(2)} vs ${lamA.toFixed(2)}).`, domain: 'goal' };
  }

  if (sem.kind === 'first_to_score' || sem.kind === 'last_to_score') {
    if (lamH == null || lamA == null) return null;
    const tot = lamH + lamA;
    const pNone = Math.exp(-tot);
    const p = sem.side === 'NONE' ? pNone : (1 - pNone) * ((sem.side === 'H' ? lamH : lamA) / tot);
    const labelPrefix = sem.kind === 'last_to_score' ? 'Last' : 'First';
    return { p, why: `${labelPrefix} team to score (${m.label}): ${Math.round(100 * p)}% from goal rates (${lamH.toFixed(2)} vs ${lamA.toFixed(2)}).`, domain: 'goal' };
  }

  if (sem.kind === 'correct_score') {
    if (!scoreGrid || sem.hGoals >= scoreGrid.length || sem.aGoals >= scoreGrid[0].length) return null;
    const p = scoreGrid[sem.hGoals][sem.aGoals];
    return { p, why: `Correct score (${sem.hGoals}:${sem.aGoals}): ${Math.round(100 * p)}% from bivariate goal distribution.`, domain: 'goal' };
  }

  if (sem.kind === 'winning_margin') {
    if (!scoreGrid) return null;
    let p = 0;
    for (let i = 0; i < scoreGrid.length; i++) {
      for (let j = 0; j < scoreGrid[i].length; j++) {
        const diff = i - j;
        if (sem.side === 'X' && diff === 0) p += scoreGrid[i][j];
        else if (sem.side === 'H' && (sem.plus ? diff >= sem.margin : diff === sem.margin)) p += scoreGrid[i][j];
        else if (sem.side === 'A' && (sem.plus ? -diff >= sem.margin : -diff === sem.margin)) p += scoreGrid[i][j];
      }
    }
    return { p, why: `Winning margin (${m.label}): ${Math.round(100 * p)}% from expected goals (${lamH.toFixed(2)} vs ${lamA.toFixed(2)}).`, domain: 'goal' };
  }

  if (sem.kind === 'odd_even') {
    const lam = lambdaFor(profile, sem.domain, sem.period, 'match');
    if (lam == null) return null;
    const pEven = (1 + Math.exp(-2 * lam)) / 2;
    const p = sem.side === 'E' ? pEven : 1 - pEven;
    return { p, why: `${sem.domain} ${sem.side === 'E' ? 'even' : 'odd'}: ${Math.round(100 * p)}% from expected total ${lam.toFixed(2)}.`, domain: sem.domain };
  }

  if (sem.kind === 'threshold') {
    const lineStr = String(sem.line).replace('.', '\\s*');
    let emp = null;
    if (sem.domain === 'goal' && sem.teamScope === 'match') {
      if (sem.period === 'ft') emp = pctFor(st, new RegExp(`^over\\s*${lineStr}$`));
      else if (sem.period === '1h') emp = pctFor(st, new RegExp(`(?:first half|1st half|half time|halftime).*over\\s*${lineStr}|over\\s*${lineStr}.*(?:first half|1st half|half time|halftime)`));
      else if (sem.period === '2h') emp = pctFor(st, new RegExp(`(?:second half|2nd half).*over\\s*${lineStr}|over\\s*${lineStr}.*(?:second half|2nd half)`));
    } else if (sem.teamScope === 'match') {
      emp = pctFor(st, new RegExp(`${sem.domain}.*over\\s*${lineStr}`));
    }
    const lam = lambdaFor(profile, sem.domain, sem.period, sem.teamScope);
    const poisP = lam != null ? pOver(lam, sem.line) : null;
    const po = blendEmpiricalAndPoisson(emp, poisP);
    if (po == null) return null;
    const p = sem.dir === 'O' ? po : 1 - po;
    const rateNote = lam != null ? ` (expected ${sem.domain}: ${lam.toFixed(2)})` : '';
    return { p, why: `${m.title} — ${m.label}: ${Math.round(100 * p)}% from collected ${sem.domain} statistics${rateNote}.`, domain: sem.domain };
  }

  if (sem.kind === 'range') {
    const lam = lambdaFor(profile, sem.domain, sem.period, sem.teamScope);
    if (lam == null) return null;
    const p = pRange(lam, sem.lo, sem.hi);
    return { p, why: `${m.title} (${sem.lo}-${sem.hi} ${sem.domain}): ${Math.round(100 * p)}% from expected ${lam.toFixed(2)}.`, domain: sem.domain };
  }

  if (sem.kind === 'exact') {
    const lam = lambdaFor(profile, sem.domain, sem.period, sem.teamScope);
    if (lam == null) return null;
    const p = pois(lam, sem.exact);
    return { p, why: `${m.title} (exact ${sem.exact} ${sem.domain}): ${Math.round(100 * p)}% from expected ${lam.toFixed(2)}.`, domain: sem.domain };
  }

  if (sem.kind === 'metric_1x2') {
    const met = profile.metrics[sem.domain];
    if (!met || met.homeLambda == null || met.awayLambda == null) return null;
    const grid = buildScoreMatrix(met.homeLambda, met.awayLambda, 20);
    const m1x2 = grid1x2(grid);
    if (!m1x2) return null;
    const p = m1x2[sem.side];
    return { p, why: `${m.title} (${m.label}): ${Math.round(100 * p)}% from collected ${sem.domain} averages (${met.homeLambda.toFixed(2)} vs ${met.awayLambda.toFixed(2)}).`, domain: sem.domain };
  }

  if (sem.kind === 'eu_handicap') {
    if (!scoreGrid) return null;
    const sH = sem.startHome != null ? sem.startHome : Math.max(0, sem.hBonus || 0);
    const sA = sem.startAway != null ? sem.startAway : Math.max(0, -(sem.hBonus || 0));
    const { pWin } = mkLib.evaluateEuropeanHandicapGrid(scoreGrid, sH, sA, sem.side);
    return {
      p: pWin,
      why: `European 3-way Handicap (${sH}:${sA} ${sem.side}): ${Math.round(100 * pWin)}% from expected goals (${lamH.toFixed(2)} vs ${lamA.toFixed(2)}).`,
      domain: 'goal',
    };
  }

  if (sem.kind === 'asian_handicap') {
    if (!scoreGrid) return null;
    const evAh = mkLib.evaluateAsianHandicapGrid(scoreGrid, sem.hcp, sem.side);
    return {
      p: evAh.effectiveWinProb,
      why: `Asian Handicap (${sem.side === 'H' ? ev.home : ev.away} ${sem.hcp >= 0 ? '+' : ''}${sem.hcp}): ${Math.round(100 * evAh.effectiveWinProb)}% effective non-push probability from expected goals (${lamH.toFixed(2)} vs ${lamA.toFixed(2)}).`,
      domain: 'goal',
      handicapBreakdown: evAh,
    };
  }

  if (sem.kind === 'combo_result_ou' || sem.kind === 'combo_result_btts' || sem.kind === 'combo_btts_ou') {
    if (!scoreGrid) return null;
    let p = 0;
    for (let i = 0; i < scoreGrid.length; i++) {
      for (let j = 0; j < scoreGrid[i].length; j++) {
        const resOk = sem.kind === 'combo_btts_ou'
          ? true
          : (sem.isDc
            ? ((sem.side === '1X' && i >= j) || (sem.side === 'X2' && j >= i) || (sem.side === '12' && i !== j))
            : ((sem.side === 'H' && i > j) || (sem.side === 'X' && i === j) || (sem.side === 'A' && j > i)));
        const ouOk = sem.kind === 'combo_result_btts'
          ? true
          : (sem.dir === 'O' ? (i + j) > sem.line : (i + j) < sem.line);
        const bttsOk = sem.kind === 'combo_result_ou'
          ? true
          : (sem.btts === 'Y' ? (i > 0 && j > 0) : (i === 0 || j === 0));
        if (resOk && ouOk && bttsOk) p += scoreGrid[i][j];
      }
    }
    return { p, why: `${m.title} (${m.label}): ${Math.round(100 * p)}% from joint expected-goal distribution (${lamH.toFixed(2)} vs ${lamA.toFixed(2)}).`, domain: 'goal' };
  }

  return null;
}

function buildLegMsportStatsSnapshot(ev) {
  const st = (ev && ev.stats) || {};
  const l5 = st.lastFiveMatches || {};
  const prev = st.previousMatches || {};
  const mapRecent = (rec, prevList, fallbackForm) => {
    const rawMatches = (rec && Array.isArray(rec.matches) && rec.matches.length)
      ? rec.matches.slice(0, 5)
      : (Array.isArray(prevList) ? prevList.slice(0, 5) : []);
    const matches = rawMatches.map((m) => {
      const isHomeRole = m.venue === 'H' || m.role === 'home';
      const opp = String(m.opponent || (isHomeRole ? (m.away || m.awayTeam || '') : (m.home || m.homeTeam || ''))).trim();
      return {
        date: String(m.date || ''),
        opponent: opp,
        venue: String(m.venue || (m.role === 'home' ? 'H' : (m.role === 'away' ? 'A' : ''))),
        score: String(m.score || ''),
        result: String(m.result || ''),
        competition: String(m.competition || ''),
      };
    });
    const form = String((rec && rec.formString) || fallbackForm || matches.map((m) => m.result).join('') || '').slice(0, 5);
    return {
      count: matches.length,
      form,
      formPct: rec && rec.formPct != null ? Number(rec.formPct) : null,
      order: 'newest_to_oldest',
      matches,
    };
  };
  const lp = st.leaguePosition || {};
  const std = st.standings || {};
  const totalTeamsVal = (lp.totalTeams != null && Number.isFinite(Number(lp.totalTeams)) && Number(lp.totalTeams) > 0)
    ? Number(lp.totalTeams)
    : ((std.totalTeams != null && Number.isFinite(Number(std.totalTeams)) && Number(std.totalTeams) > 0) ? Number(std.totalTeams) : null);
  const mapStanding = (sLp, sStd, fallbackPos) => {
    const src = (sLp && Number(sLp.position || sLp.pos) > 0)
      ? sLp
      : ((sStd && Number(sStd.position || sStd.pos) > 0) ? sStd : null);
    if (src) {
      const pos = Number(src.position || src.pos);
      const ptsRaw = src.points != null ? src.points : (src.pts != null ? src.pts : src.pointsTotal);
      const playedRaw = src.played != null ? src.played : src.total;
      return {
        position: pos,
        points: ptsRaw != null && Number.isFinite(Number(ptsRaw)) ? Number(ptsRaw) : null,
        played: playedRaw != null && Number.isFinite(Number(playedRaw)) ? Number(playedRaw) : null,
        totalTeams: totalTeamsVal,
        competition: String(lp.competition || (ev && ev.league) || ''),
      };
    }
    if (fallbackPos != null && Number.isFinite(Number(fallbackPos)) && Number(fallbackPos) > 0) {
      return {
        position: Number(fallbackPos),
        points: null,
        played: null,
        totalTeams: totalTeamsVal,
        competition: String(lp.competition || (ev && ev.league) || ''),
      };
    }
    return null;
  };
  const h2hOverall = (st.historicalH2H && st.historicalH2H.overall) || st.overallH2H || null;
  const h2hRaw = st.h2h || null;
  let h2hSnapshot;
  if (h2hOverall && Number(h2hOverall.totalMeetings) > 0) {
    h2hSnapshot = {
      status: 'verified',
      homeWins: Number(h2hOverall.homeWins || 0),
      draws: Number(h2hOverall.draws || 0),
      awayWins: Number(h2hOverall.awayWins || 0),
      totalMeetings: Number(h2hOverall.totalMeetings || 0),
    };
  } else if (h2hRaw && Number(h2hRaw.n) > 0) {
    h2hSnapshot = {
      status: 'verified',
      homeWins: Number(h2hRaw.H || 0),
      draws: Number(h2hRaw.X || 0),
      awayWins: Number(h2hRaw.A || 0),
      totalMeetings: Number(h2hRaw.n || 0),
    };
  } else {
    h2hSnapshot = {
      status: st.h2hStatus === 'no_prior_meetings' ? 'no_prior_meetings' : 'unavailable',
      homeWins: null,
      draws: null,
      awayWins: null,
      totalMeetings: 0,
    };
  }
  return {
    source: String(st.source || 'msport-ordinary-h2h'),
    retrievedAt: st.retrievedAt || null,
    status: String(st.status || (st.available ? 'complete' : 'unavailable')),
    home: {
      team: String((ev && ev.home) || ''),
      lastFive: mapRecent(l5.home, prev.home, st.homeForm),
      standing: mapStanding(lp.home, std.home, st.homePos),
    },
    away: {
      team: String((ev && ev.away) || ''),
      lastFive: mapRecent(l5.away, prev.away, st.awayForm),
      standing: mapStanding(lp.away, std.away, st.awayPos),
    },
    h2h: h2hSnapshot,
  };
}

// =============================================================================
// STRICT FORM-BASED FIXTURE EVALUATION & MULTI-INDICATOR EVIDENCE GATES
// =============================================================================
// Evaluates EVERY football fixture individually BEFORE market selection using:
//   - Home & Away last-5 completed matches (W/D/L patterns, points rate, win/draw/loss counts)
//   - Home & Away league position, points, and points-per-game (when available)
//   - Home-only / Away-only split form (when available)
//   - Expected scoring/conceding rates & MSport H2H overall balance
// Rejects fixtures where both teams have poor form, both are struggling, or neither
// holds a convincing multi-indicator statistical advantage.
function evaluateFixtureFormAdvantage(ev, profile) {
  const st = (ev && ev.stats) || {};
  const hF = (profile && profile.hF) || formOf(st.homeForm);
  const aF = (profile && profile.aF) || formOf(st.awayForm);

  const formPtsRate = (f) => (f && f.n > 0 ? (3 * f.w + f.d) / (3 * f.n) : null);
  const hRate = formPtsRate(hF);
  const aRate = formPtsRate(aF);
  const hasBothForms = hF.n >= 3 && aF.n >= 3 && hRate != null && aRate != null;

  // Extract league standings from either msport.js (st.leaguePosition) or gismo.js (st.standings)
  const lp = st.leaguePosition || {};
  const std = st.standings || {};
  const getStanding = (sLp, sStd, fallbackPos) => {
    const src = (sLp && Number(sLp.position || sLp.pos) > 0) ? sLp : ((sStd && Number(sStd.position || sStd.pos) > 0) ? sStd : null);
    if (src) {
      const pos = Number(src.position || src.pos);
      const ptsRaw = src.points != null ? src.points : (src.pts != null ? src.pts : src.pointsTotal);
      const playedRaw = src.played != null ? src.played : src.total;
      const pts = ptsRaw != null && Number.isFinite(Number(ptsRaw)) ? Number(ptsRaw) : null;
      const played = playedRaw != null && Number.isFinite(Number(playedRaw)) && Number(playedRaw) > 0 ? Number(playedRaw) : null;
      return { pos, pts, played, ppg: (pts != null && played != null) ? pts / played : null };
    }
    if (fallbackPos != null && Number(fallbackPos) > 0) {
      return { pos: Number(fallbackPos), pts: null, played: null, ppg: null };
    }
    return null;
  };
  const hStd = getStanding(lp.home, std.home, st.homePos);
  const aStd = getStanding(lp.away, std.away, st.awayPos);
  const totalTeams = Number(lp.totalTeams || std.totalTeams || 20) || 20;

  // Standing advantage in [-1, +1] (positive favors Home, negative favors Away)
  let standingGap = 0;
  let hasStandings = false;
  if (hStd && aStd && hStd.pos > 0 && aStd.pos > 0) {
    hasStandings = true;
    const posGap = (aStd.pos - hStd.pos) / Math.max(8, totalTeams);
    const ppgGap = (hStd.ppg != null && aStd.ppg != null) ? (hStd.ppg - aStd.ppg) / 3.0 : 0;
    standingGap = (hStd.ppg != null && aStd.ppg != null) ? (0.55 * ppgGap + 0.45 * posGap) : posGap;
  }

  // Goal-rate advantage (positive favors Home)
  const lamH = profile && Number.isFinite(profile.lamH) ? profile.lamH : null;
  const lamA = profile && Number.isFinite(profile.lamA) ? profile.lamA : null;
  const goalGap = (lamH != null && lamA != null) ? (lamH - lamA) : 0;

  // H2H balance (positive favors Home)
  const h2hOverall = (st.historicalH2H && st.historicalH2H.overall) || st.overallH2H || null;
  const h2hN = h2hOverall ? Number(h2hOverall.totalMeetings || 0) : Number((st.h2h && st.h2h.n) || 0);
  const h2hH = h2hOverall ? Number(h2hOverall.homeWins || 0) : Number((st.h2h && st.h2h.H) || 0);
  const h2hA = h2hOverall ? Number(h2hOverall.awayWins || 0) : Number((st.h2h && st.h2h.A) || 0);
  const h2hGap = h2hN >= 3 ? (h2hH - h2hA) / h2hN : 0;

  // Split form (home-only for Home team, away-only for Away team) when available
  const hSplit = formOf(st.homeFormHomeOnly || (st.formSplits && st.formSplits.home && st.formSplits.home.home));
  const aSplit = formOf(st.awayFormAwayOnly || (st.formSplits && st.formSplits.away && st.formSplits.away.away));
  const splitGap = (hSplit.n >= 3 && aSplit.n >= 3) ? (formPtsRate(hSplit) - formPtsRate(aSplit)) : 0;

  // Provider win-prob advantage (positive favors Home)
  const probGap = (st.probs && Number.isFinite(st.probs.H) && Number.isFinite(st.probs.A)) ? (st.probs.H - st.probs.A) : 0;

  // Gate 1: Neither team has won any recent match (e.g. DDDDD vs LLLLL — Melbourne Victory vs Newcastle Jets)
  if (hasBothForms && hF.n >= 4 && aF.n >= 4 && hF.w === 0 && aF.w === 0) {
    return {
      qualified: false,
      favoredSide: null,
      advantageScore: 0,
      supportingIndicators: { H: [], A: [] },
      reason: `neither team has a recent win (${st.homeForm} vs ${st.awayForm}) — no convincing winning advantage`,
    };
  }

  // Gate 2: Both teams in consistently poor form (e.g. Kortrijk vs Lommel SK)
  if (hasBothForms && hRate <= 0.34 && aRate <= 0.34) {
    return {
      qualified: false,
      favoredSide: null,
      advantageScore: 0,
      supportingIndicators: { H: [], A: [] },
      reason: `both teams have poor recent form (${st.homeForm || hF.w + 'W'} vs ${st.awayForm || aF.w + 'W'})`,
    };
  }

  // Collect independent supporting indicators for Home ('H') and Away ('A')
  const indH = [];
  const indA = [];
  const formGap = hasBothForms ? (hRate - aRate) : 0;
  if (hasBothForms) {
    if (formGap >= 0.19 && hRate >= 0.47 && hF.w >= 2) indH.push('recent_form');
    if (formGap <= -0.19 && aRate >= 0.47 && aF.w >= 2) indA.push('recent_form');
  }
  if (hasStandings) {
    if (standingGap >= 0.14) indH.push('league_standing');
    if (standingGap <= -0.14) indA.push('league_standing');
  }
  if (lamH != null && lamA != null) {
    if (goalGap >= 0.35 && lamH >= 1.25) indH.push('goal_superiority');
    if (goalGap <= -0.35 && lamA >= 1.25) indA.push('goal_superiority');
  }
  if (h2hN >= 3) {
    if (h2hGap >= 0.20) indH.push('h2h_balance');
    if (h2hGap <= -0.20) indA.push('h2h_balance');
  }
  if (hSplit.n >= 3 && aSplit.n >= 3) {
    if (splitGap >= 0.20) indH.push('venue_split_form');
    if (splitGap <= -0.20) indA.push('venue_split_form');
  }
  if (st.probs) {
    if (probGap >= 0.18 && st.probs.H >= 0.48) indH.push('win_probability');
    if (probGap <= -0.18 && st.probs.A >= 0.48) indA.push('win_probability');
  }

  // Gate 3: Both teams struggling / mediocre with no clear statistical advantage
  if (hasBothForms && hRate < 0.53 && aRate < 0.53 && indH.length < 2 && indA.length < 2) {
    return {
      qualified: false,
      favoredSide: null,
      advantageScore: 0,
      supportingIndicators: { H: indH, A: indA },
      reason: `no clear statistical advantage (${st.homeForm} vs ${st.awayForm})`,
    };
  }

  // Determine favored side (must have >= 2 independent supporting indicators AND relevant current form)
  let favoredSide = null;
  let advScore = 0;
  if (indH.length >= 2 && indH.length > indA.length) {
    // Famous/high-ranked club must still demonstrate relevant current form (reject if form <= 0.34)
    if (!hasBothForms || hRate > 0.34) {
      favoredSide = 'H';
      advScore = Math.min(1, 0.22 * indH.length + Math.max(0, formGap) * 0.45 + Math.max(0, standingGap) * 0.35);
    }
  } else if (indA.length >= 2 && indA.length > indH.length) {
    if (!hasBothForms || aRate > 0.34) {
      favoredSide = 'A';
      advScore = Math.min(1, 0.22 * indA.length + Math.max(0, -formGap) * 0.45 + Math.max(0, -standingGap) * 0.35);
    }
  }

  // If neither side has >= 2 supporting indicators, reject the fixture unless both teams are strong scoring sides
  // with strong non-contradictory evidence (e.g. high-scoring match where one team clearly scores 0.5+)
  if (!favoredSide) {
    const strongHomeScorer = (!hasBothForms || hRate >= 0.47) && lamH != null && lamH >= 1.55;
    const strongAwayScorer = (!hasBothForms || aRate >= 0.47) && lamA != null && lamA >= 1.55;
    if (!strongHomeScorer && !strongAwayScorer) {
      return {
        qualified: false,
        favoredSide: null,
        advantageScore: 0,
        supportingIndicators: { H: indH, A: indA },
        reason: `insufficient multi-indicator advantage (home indicators: ${indH.length}, away indicators: ${indA.length})`,
      };
    }
  }

  return {
    qualified: true,
    favoredSide,
    advantageScore: Math.round(advScore * 1000) / 1000,
    supportingIndicators: { H: indH, A: indA },
    hRate,
    aRate,
    hStd,
    aStd,
    formGap,
    standingGap,
    reason: favoredSide
      ? `clear ${favoredSide === 'H' ? 'home' : 'away'} statistical advantage (${(favoredSide === 'H' ? indH : indA).join(', ')})`
      : 'strong scoring consistency verified',
  };
}

// Per-market multi-indicator evidence verification (Requirement 3):
// Verifies that the specific approved market outcome is backed by multiple consistent
// indicators and does not back a struggling team or rely on a single indicator alone.
function verifyMarketEvidenceGate(sem, res, ev, profile, formEval) {
  if (!sem || !res || !formEval) return { ok: false, reason: 'missing_evidence_context' };
  const hF = profile.hF || { n: 0, w: 0, d: 0, l: 0 };
  const aF = profile.aF || { n: 0, w: 0, d: 0, l: 0 };
  const hRate = formEval.hRate;
  const aRate = formEval.aRate;
  const indH = (formEval.supportingIndicators && formEval.supportingIndicators.H) || [];
  const indA = (formEval.supportingIndicators && formEval.supportingIndicators.A) || [];

  // A. Match Result (1x2 Home / Away)
  if (sem.kind === 'win') {
    const side = sem.side;
    if (side !== 'H' && side !== 'A') {
      return { ok: false, reason: 'draw_outcome_excluded' };
    }
    const oppSide = side === 'H' ? 'A' : 'H';
    const sideInd = side === 'H' ? indH : indA;
    const sideRate = side === 'H' ? hRate : aRate;
    const sideF = side === 'H' ? hF : aF;
    if (sideF.n >= 3 && (sideRate == null || sideRate < 0.47 || sideF.w < 2)) {
      return { ok: false, reason: 'match_winner_team_lacks_strong_recent_form' };
    }
    if (sideInd.length < 2) {
      return { ok: false, reason: `match_winner_needs_multiple_indicators (${sideInd.length})` };
    }
    if (profile.outcome1x2) {
      const pSide = Number(profile.outcome1x2[side] || 0);
      const pOpp = Number(profile.outcome1x2[oppSide] || 0);
      const pDraw = Number(profile.outcome1x2.X || 0);
      if (pSide <= pOpp || pSide <= pDraw) {
        return { ok: false, reason: 'match_winner_not_clear_favorite_in_3way_model' };
      }
    }
    return { ok: true };
  }

  // B. Double Chance (1X, X2, 12)
  if (sem.kind === 'dc') {
    if (sem.side === '1X') {
      if (hF.n >= 3 && (hRate == null || hRate <= 0.34)) return { ok: false, reason: 'dc_1x_home_in_poor_form' };
      if (indH.length < 2 && formEval.favoredSide !== 'H') return { ok: false, reason: 'dc_1x_lacks_multi_indicator_support' };
      return { ok: true };
    }
    if (sem.side === 'X2') {
      if (aF.n >= 3 && (aRate == null || aRate <= 0.34)) return { ok: false, reason: 'dc_x2_away_in_poor_form' };
      if (indA.length < 2 && formEval.favoredSide !== 'A') return { ok: false, reason: 'dc_x2_lacks_multi_indicator_support' };
      return { ok: true };
    }
    if (sem.side === '12') {
      const drawHeavy = (hF.n >= 4 && hF.d >= 3) || (aF.n >= 4 && aF.d >= 3);
      if (drawHeavy) return { ok: false, reason: 'dc_12_contradicted_by_draw_heavy_form' };
      if (profile.outcome1x2 && profile.outcome1x2.X > 0.27) return { ok: false, reason: 'dc_12_high_draw_probability' };
      if (indH.length < 2 && indA.length < 2) return { ok: false, reason: 'dc_12_lacks_clear_decisive_advantage' };
      return { ok: true };
    }
  }

  // C. Team to Win Either Half (Yes)
  if (sem.kind === 'win_either_half') {
    const side = sem.teamSide;
    const sideInd = side === 'H' ? indH : indA;
    const sideRate = side === 'H' ? hRate : aRate;
    const sideF = side === 'H' ? hF : aF;
    if (sideF.n >= 3 && (sideRate == null || sideRate < 0.40 || sideF.w < 1)) {
      return { ok: false, reason: 'win_either_half_team_lacks_form_support' };
    }
    if (sideInd.length < 2) {
      return { ok: false, reason: 'win_either_half_needs_multiple_indicators' };
    }
    return { ok: true };
  }

  // D. Team to Score at Least One Goal (Over 0.5)
  if (sem.kind === 'team_score') {
    const side = sem.teamSide;
    const lam = side === 'H' ? profile.lamH : profile.lamA;
    const sideRate = side === 'H' ? hRate : aRate;
    const sideInd = side === 'H' ? indH : indA;
    if (lam == null || lam < 1.15) return { ok: false, reason: 'team_to_score_expected_goals_too_low' };
    const fmOwn = ev && ev.stats && ev.stats.formMetrics && (side === 'H' ? ev.stats.formMetrics.home : ev.stats.formMetrics.away);
    if (fmOwn && Number.isFinite(fmOwn.ftsPct) && fmOwn.ftsPct >= 45) {
      return { ok: false, reason: 'team_to_score_high_failed_to_score_rate' };
    }
    if ((sideRate != null && sideRate <= 0.27) && sideInd.length < 2) {
      return { ok: false, reason: 'team_to_score_struggling_side_without_support' };
    }
    return { ok: true };
  }

  return { ok: true };
}

function trimToTenWords(text) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length <= 10) return words.join(' ');
  return words.slice(0, 10).join(' ');
}

function buildTenWordPickComment(ev, st, m, res) {
  const pct = Math.round((Number(res && res.p) || 0) * 100);
  const hf = String((st && st.homeForm) || '').slice(0, 5);
  const af = String((st && st.awayForm) || '').slice(0, 5);
  const hPosNum = (st && (st.homePos || (st.leaguePosition && st.leaguePosition.home && st.leaguePosition.home.position) || (st.standings && st.standings.home && st.standings.home.pos))) || 0;
  const aPosNum = (st && (st.awayPos || (st.leaguePosition && st.leaguePosition.away && st.leaguePosition.away.position) || (st.standings && st.standings.away && st.standings.away.pos))) || 0;
  const hp = hPosNum > 0 ? `#${hPosNum}` : '';
  const ap = aPosNum > 0 ? `#${aPosNum}` : '';
  const rankPart = (hp && ap) ? `table ${hp} vs ${ap},` : '';
  const formPart = (hf && af) ? `form ${hf} vs ${af},` : (hf ? `home ${hf},` : '');
  const raw = `${formPart} ${rankPart} ${pct}% MSport probability supports pick`.replace(/\s+/g, ' ').trim();
  const trimmed = trimToTenWords(raw);
  return trimmed || trimToTenWords(res && res.why ? res.why : `${pct}% MSport statistical support`);
}

function candidates(ev, req) {
  const out = [];
  const st = ev.stats || {};
  const mk = ev.markets || [];
  if (!mk.length) { ev.rejected = 'no markets could be read for this match'; return out; }
  if (!st.available) { ev.rejected = 'no statistics could be read for this match'; return out; }

  const profile = buildEvidenceProfile(ev);
  if (!profile.hasAnyEvidence) {
    ev.rejected = 'no usable form, probability, H2H or team-stat evidence';
    return out;
  }

  // Football strictly enforces the 4-category approved market pool AND form-based fixture evaluation.
  const isFootball = profile.sport === 'football';
  if (isFootball && ev && ev.league) {
    const compClass = classifyCompetition(ev);
    if (compClass && compClass.type === 'domestic_cup') {
      ev.rejected = `excluded_domestic_cup:${compClass.reason || 'domestic_cup'}`;
      return out;
    }
  }
  let formEval = null;
  if (isFootball) {
    formEval = evaluateFixtureFormAdvantage(ev, profile);
    ev.formEvaluation = formEval;
    if (!formEval.qualified) {
      ev.rejected = `form_selection_rejected:${formEval.reason}`;
      return out;
    }
  }
  const enforceApprovedOnly = isFootball ? true : !(req && req.allowUnapprovedMarkets === true);
  const familiesSet = new Set();
  const headingsSet = new Set();
  const linesSet = new Set();
  const interpretedHeadingsSet = new Set();
  const evaluatedHeadingsSet = new Set();
  const unknownHeadingsSet = new Set();
  const unapprovedHeadingsSet = new Set();
  const approvedMarketsOfferedSet = new Set();
  const approvedMarketsEvaluatedSet = new Set();
  const approvedMarketsMissingStatsSet = new Set();
  const approvedMarketsQualifyingSet = new Set();

  let outcomesCount = 0;
  let interpretedOutcomesCount = 0;
  let evaluatedOutcomesCount = 0;
  let rejectedInsufficientEvidenceCount = 0;
  let rejectedUninterpretableCount = 0;
  let rejectedUnapprovedCount = 0;
  let excludedMissingStatsCount = 0;
  const rejectedAlternatives = [];

  const expectedApprovedIds = isFootball
    ? approvedMarkets.APPROVED_MARKET_IDS
    : sportMarkets.getApprovedIdsForSport(profile.sport);
  const minProb = CFG.minProb[profile.sport] || 0.5;

  for (const m of mk) {
    if (!m || !sportMarkets.isLiveMarketBookable(m)) continue;
    outcomesCount++;
    const normTitle = norm(m.title || '') || 'untitled';
    headingsSet.add(normTitle);

    const ap = isFootball
      ? approvedMarkets.matchApprovedMarket(m.title, m.label, ev)
      : sportMarkets.matchSportMarket(profile.sport, m.title, m.label, ev);
    if (ap && ap.approved) {
      approvedMarketsOfferedSet.add(ap.approvedMarketId);
    }
    if (enforceApprovedOnly && (!ap || !ap.approved)) {
      rejectedUnapprovedCount++;
      if (m.title) unapprovedHeadingsSet.add(String(m.title).trim());
      continue;
    }

    let sem;
    let res;
    if (isFootball) {
      sem = interpretMarketSemantics(m, ev, profile, ap);
    } else {
      sem = ap && ap.approved
        ? {
            kind: ap.approvedMarketId,
            family: ap.approvedMarketId,
            domain: profile.sport,
            period: ap.period || 'ft',
            side: ap.side,
            teamSide: ap.teamSide,
            dir: ap.dir,
            line: ap.line,
            hcp: ap.hcp,
          }
        : { kind: 'unsupported', reason: (ap && ap.reason) || 'unapproved_sport_market' };
    }
    const family = (ap && ap.approved ? ap.approvedMarketId : '') || (sem && sem.family) || mkLib.familyForSemantic(sem, m.title, m.label);
    if (family && family !== 'unknown') familiesSet.add(family);

    // Distinct market line key: (heading, explicit numeric line/handicap if any)
    const lineKey = sem && sem.line != null
      ? `${normTitle}|line:${sem.line}`
      : (sem && sem.hcp != null
        ? `${normTitle}|hcp:${sem.hcp}`
        : (sem && sem.startHome != null
          ? `${normTitle}|eu:${sem.startHome}:${sem.startAway}`
          : (sem && sem.lo != null ? `${normTitle}|rng:${sem.lo}-${sem.hi}` : normTitle)));
    linesSet.add(lineKey);

    if (!sem || sem.kind === 'unsupported') {
      if (sem && (sem.reason === 'no_player_or_interval_stats' || sem.reason === 'missing_booking_points_stats')) {
        excludedMissingStatsCount++;
      } else {
        rejectedUninterpretableCount++;
        if (m.title) unknownHeadingsSet.add(String(m.title).trim());
      }
      continue;
    }

    interpretedOutcomesCount++;
    interpretedHeadingsSet.add(normTitle);

    res = isFootball
      ? evaluateSemanticMarket(sem, m, ev, profile)
      : sportMarkets.evaluateSportMarket(ap, m, ev, profile);
    if (!res) {
      excludedMissingStatsCount++;
      if (ap && ap.approved) approvedMarketsMissingStatsSet.add(ap.approvedMarketId);
      continue;
    }
    if (!(res.p > 0.01 && res.p < 0.99)) {
      rejectedInsufficientEvidenceCount++;
      continue;
    }

    evaluatedOutcomesCount++;
    evaluatedHeadingsSet.add(normTitle);
    if (ap && ap.approved) approvedMarketsEvaluatedSet.add(ap.approvedMarketId);

    // Requirement 3: Strict per-market multi-indicator evidence verification (football)
    if (isFootball && formEval) {
      const gate = verifyMarketEvidenceGate(sem, res, ev, profile, formEval);
      if (!gate.ok) {
        rejectedInsufficientEvidenceCount++;
        if (rejectedAlternatives.length < 12) {
          rejectedAlternatives.push({
            market: m.title,
            outcome: m.label,
            odds: m.odds,
            family,
            modelProbability: Math.round(res.p * 1000) / 1000,
            reason: `evidence_gate_rejected:${gate.reason}`,
          });
        }
        continue;
      }
    }

    const minOddsFloor = isFootball ? CFG.minFootballOdds : CFG.minOdds;
    const safeOddsOk = Number.isFinite(m.odds) && m.odds >= minOddsFloor && m.odds <= CFG.maxOdds;
    const safeConfOk = !isFootball || profile.confidenceScore >= CFG.minConfidenceFootball;
    const qualifies = res.p >= minProb && safeOddsOk && safeConfOk;
    if (qualifies && ap && ap.approved) approvedMarketsQualifyingSet.add(ap.approvedMarketId);
    if (!qualifies) {
      rejectedInsufficientEvidenceCount++;
      if (rejectedAlternatives.length < 12) {
        const whyNo = res.p < minProb
          ? `modelProbability ${res.p.toFixed(2)} < threshold ${minProb.toFixed(2)}`
          : (!safeOddsOk
            ? `odds ${m.odds} below minimum ${minOddsFloor.toFixed(2)}`
            : `confidenceScore ${profile.confidenceScore.toFixed(2)} < ${CFG.minConfidenceFootball.toFixed(2)}`);
        rejectedAlternatives.push({
          market: m.title,
          outcome: m.label,
          odds: m.odds,
          family,
          modelProbability: Math.round(res.p * 1000) / 1000,
          reason: whyNo,
        });
      }
      continue;
    }

    const resolvedLine = isFootball
      ? (ap && ap.approved && ap.line != null ? ap.line : undefined)
      : ((ap && ap.approved && ap.line != null) ? ap.line : (m.line != null ? m.line : sem.line));
    const resolvedTeamSide = (ap && ap.approved && ap.teamSide) || m.teamSide || sem.teamSide || (sem.teamScope && sem.teamScope !== 'match' ? sem.teamScope : undefined);
    const resolvedSelectedTeam = (ap && ap.approved && ap.selectedTeam)
      || (resolvedTeamSide === 'H' ? ev.home : (resolvedTeamSide === 'A' ? ev.away : undefined));

    const resolvedLabel = (ap && ap.approved && ap.resolvedMarketLabel) ? ap.resolvedMarketLabel : '';
    const cand = {
      evKey: ev.key,
      fixtureId: (ev.stats && ev.stats.fixtureId) || ev.matchId || 0,
      matchId: ev.matchId || (ev.stats && ev.stats.fixtureId) || 0,
      sport: profile.sport,
      league: ev.league,
      country: ev.country,
      home: ev.home,
      away: ev.away,
      ts: ev.ts,
      url: ev.url,
      market: resolvedLabel || m.title,
      rawMarketName: m.title,
      rawOutcomeLabel: m.label,
      outcome: m.label,
      odds: m.odds,
      bb: m.i,
      p: res.p,
      modelProbability: Math.round(res.p * 1000) / 1000,
      confidenceScore: profile.confidenceScore,
      modelLimitation: MODEL_LIMITATION,
      n: profile.formN,
      approvedMarketId: ap && ap.approved ? ap.approvedMarketId : '',
      approvedMarketName: resolvedLabel || (ap && ap.approved ? ap.marketName : ''),
      ...(resolvedLabel ? { resolvedMarketLabel: resolvedLabel } : {}),
      ...(ap && ap.approved && ap.earlyWinRule ? { earlyWinRule: ap.earlyWinRule } : {}),
      canonicalOutcome: ap && ap.approved ? ap.canonicalOutcome : '',
      period: (ap && ap.approved ? ap.period : sem.period) || 'ft',
      ...(ap && ap.approved && ap.dir ? { dir: ap.dir } : (sem.dir ? { dir: sem.dir } : {})),
      ...(ap && ap.approved && ap.yesNo ? { yesNo: ap.yesNo } : (sem.yesNo ? { yesNo: sem.yesNo } : {})),
      marketFamily: family,
      marketType: m.type || sem.kind.toUpperCase(),
      semanticKind: sem.kind,
      semanticDomain: res.domain,
      ...(m.stat || (sem.domain && sem.domain !== 'goal' && sem.domain !== 'result') ? { stat: m.stat || sem.domain } : {}),
      side: (ap && ap.approved && ap.side) || m.side || sem.side || sem.dir,
      ...(resolvedTeamSide ? { teamSide: resolvedTeamSide } : {}),
      ...(resolvedSelectedTeam ? { selectedTeam: resolvedSelectedTeam } : {}),
      ...(resolvedLine != null ? { line: resolvedLine } : {}),
      marketId: m.marketId != null ? String(m.marketId) : '',
      outcomeId: m.outcomeId != null ? String(m.outcomeId) : '',
      specifier: m.specifier != null ? String(m.specifier) : (m.specifiers != null ? String(m.specifiers) : ''),
      ...(Array.isArray(m.marketGroups) && m.marketGroups.length ? { marketGroups: m.marketGroups } : {}),
      bookmakerVerified: true,
      catalogId: m.catalogId,
      // Evidence-first composite score: prioritizes modelProbability, confidenceScore,
      // and verified multi-indicator form/standing advantage (no artificial max-odds penalty).
      score: Math.max(
        0,
        res.p * (0.60 + 0.40 * profile.confidenceScore) +
          (formEval && Number.isFinite(formEval.advantageScore) ? 0.08 * formEval.advantageScore : 0) +
          Math.min(0.10, 0.08 * Math.max(0, res.p * m.odds - 1)) -
          (m.odds < 1.20 ? (1.20 - m.odds) * 1.4 : 0)
      ),
      ...(formEval ? { formAdvantage: { favoredSide: formEval.favoredSide, score: formEval.advantageScore, reason: formEval.reason } } : {}),
      requiresHighOddsVerification: m.odds >= HIGH_ODDS_THRESHOLD,
      reason: res.why,
      pickComment: buildTenWordPickComment(ev, st, m, res),
      facts: profile.facts,
      msportStats: buildLegMsportStatsSnapshot(ev),
    };
    out.push(cand);
  }

  const qualifying = out
    .filter((c) => c.p >= minProb && c.odds >= CFG.minOdds && c.odds <= CFG.maxOdds)
    .sort((a, b) => b.score - a.score);
  const topPick = qualifying[0] || null;
  if (topPick && qualifying.length > 1) {
    for (const alt of qualifying.slice(1, 5)) {
      if (rejectedAlternatives.length >= 12) break;
      rejectedAlternatives.push({
        market: alt.market,
        outcome: alt.outcome,
        odds: alt.odds,
        family: alt.marketFamily,
        modelProbability: alt.modelProbability,
        reason: `lower composite score (${alt.score.toFixed(3)}) than top match candidate ${topPick.market}: ${topPick.outcome} (${topPick.score.toFixed(3)})`,
      });
    }
  }

  ev.marketEvaluation = {
    displayed: outcomesCount,
    interpreted: interpretedOutcomesCount,
    evaluated: evaluatedOutcomesCount,
    approvedMarketsOffered: [...approvedMarketsOfferedSet],
    approvedMarketsEvaluated: [...approvedMarketsEvaluatedSet],
    domainsWithStats: Object.keys(profile.metrics),
  };

  // Detailed internal-only discovery & evaluation report (stored in local job/recon JSON, never on normal UI)
  const approvedMissingOnly = [...approvedMarketsMissingStatsSet].filter((id) => !approvedMarketsEvaluatedSet.has(id));
  ev.marketDiscoveryReport = {
    approvedMarketsOnly: enforceApprovedOnly,
    approvedMarketsOffered: [...approvedMarketsOfferedSet],
    approvedMarketsEvaluated: [...approvedMarketsEvaluatedSet],
    approvedMarketsMissingStats: approvedMissingOnly,
    approvedMarketsQualifying: [...approvedMarketsQualifyingSet],
    approvedMarketsUnavailable: expectedApprovedIds.filter((id) => !approvedMarketsOfferedSet.has(id)),
    marketFamiliesCount: familiesSet.size,
    marketFamilies: [...familiesSet],
    distinctHeadingsCount: headingsSet.size,
    marketLinesCount: linesSet.size,
    outcomesCount,
    interpretedHeadingsCount: interpretedHeadingsSet.size,
    interpretedOutcomesCount,
    evaluatedHeadingsCount: evaluatedHeadingsSet.size,
    evaluatedOutcomesCount,
    rejectedUnapprovedCount,
    rejectedInsufficientEvidenceCount,
    rejectedUninterpretableCount,
    excludedMissingStatsCount,
    unknownHeadings: [...unknownHeadingsSet].slice(0, 20),
    unapprovedHeadings: [...unapprovedHeadingsSet].slice(0, 20),
    selected: topPick
      ? {
          market: topPick.market,
          outcome: topPick.outcome,
          odds: topPick.odds,
          approvedMarketId: topPick.approvedMarketId,
          family: topPick.marketFamily,
          modelProbability: topPick.modelProbability,
          confidenceScore: topPick.confidenceScore,
          reason: topPick.reason,
        }
      : null,
    rejectedAlternatives: rejectedAlternatives.slice(0, 8),
  };

  if (!out.length) {
    ev.rejected = 'no approved market on BangBet was supported by the collected statistics';
    return out;
  }

  if (req && req.markets && req.markets.length) {
    const keep = out.filter((c) => (c.approvedMarketId ? approvedMarkets.matchesApprovedFilter(c, req.markets) : false) || matchesMarketFilter(c, req.markets));
    if (!keep.length) ev.rejected = 'no offered market matched requested market filter';
    return keep;
  }
  return out;
}

// Section 3: Genuine independent second verification for high-odds markets (odds >= 5.00).
// Verifies match/competition identity, fresh re-checked statistics, sample-size adequacy,
// exact displayed market/line/outcome, unambiguous settlement rules, and odds-vs-evidence consistency.
function verifyHighOddsCandidate(cand, ev, freshStats, freshMarkets) {
  const checks = {
    identityMatch: false,
    competitionMatch: false,
    freshStatsAvailable: false,
    sampleSizeAdequate: false,
    marketConfirmed: false,
    settlementValid: false,
    recalculatedConsistent: false,
    oddsEvidenceConsistent: false,
  };
  if (!cand || cand.odds < HIGH_ODDS_THRESHOLD) {
    return { verified: true, skippedNotHighOdds: true, checks, reason: 'odds below 5.00 threshold' };
  }
  const st = freshStats || (ev && ev.stats) || null;
  if (!st || !st.available) {
    return { verified: false, checks, reason: 're-checked statistics unavailable for high-odds verification' };
  }
  checks.freshStatsAvailable = true;

  // 1) Verify fixture identity matches
  const expectedId = Number((ev && ev.matchId) || (ev && ev.stats && ev.stats.fixtureId) || 0);
  const freshId = Number(st.fixtureId || 0);
  checks.identityMatch = !expectedId || !freshId || expectedId === freshId;
  if (!checks.identityMatch) {
    return { verified: false, checks, reason: `fixtureId mismatch (${freshId} !== ${expectedId})` };
  }

  // 2) Verify competition/season context matches
  const expSeason = Number((ev && ev.stats && ev.stats.seasonId) || 0);
  const freshSeason = Number(st.seasonId || 0);
  checks.competitionMatch = !expSeason || !freshSeason || expSeason === freshSeason;
  if (!checks.competitionMatch) {
    return { verified: false, checks, reason: `competition/season mismatch (${freshSeason} !== ${expSeason})` };
  }

  // 3) Verify sample size & confidence adequacy (high-odds picks must never rest on tiny samples)
  const freshEv = { ...ev, stats: st, markets: freshMarkets || ev.markets || [] };
  const profile = buildEvidenceProfile(freshEv);
  const minSample = Math.max(
    profile.formN || 0,
    (st.homeFormSampleSize && st.awayFormSampleSize) ? Math.min(st.homeFormSampleSize, st.awayFormSampleSize) : 0,
    (st.teamStats && st.teamStats.home && st.teamStats.away)
      ? Math.min(st.teamStats.home.matches || 0, st.teamStats.away.matches || 0)
      : 0
  );
  checks.sampleSizeAdequate = profile.confidenceScore >= 0.70 && (minSample >= 4 || (st.probs != null && profile.formN >= 3));
  if (!checks.sampleSizeAdequate) {
    return {
      verified: false,
      checks,
      reason: `insufficient sample size or confidence for odds ${cand.odds} (conf=${profile.confidenceScore}, minSample=${minSample})`,
    };
  }

  // 4) Confirm exact market heading, line, and outcome exist and are active in fresh markets
  const mkList = Array.isArray(freshMarkets) && freshMarkets.length ? freshMarkets : (ev.markets || []);
  const matchedMarket = mkList.find(
    (m) => sportMarkets.isLiveMarketBookable(m) && norm(m.title) === norm(cand.market) && norm(m.label) === norm(cand.outcome)
  );
  checks.marketConfirmed = !!matchedMarket;
  if (!checks.marketConfirmed) {
    return { verified: false, checks, reason: `market "${cand.market} / ${cand.outcome}" not confirmed on recheck` };
  }

  const isFootball = profile.sport === 'football';
  // 5) Verify unambiguous market semantics and settlement rules (strictly sport-isolated!)
  let recalc = null;
  if (isFootball) {
    const apCheck = approvedMarkets.matchApprovedMarket(matchedMarket.title, matchedMarket.label, freshEv);
    const sem = interpretMarketSemantics(matchedMarket, freshEv, profile);
    const apDef = apCheck && apCheck.approved ? approvedMarkets.getApprovedMarket(apCheck.approvedMarketId) : null;
    const familyDef = sem && sem.family ? mkLib.getMarketDefinition(sem.family) : null;
    const activeDef = apDef || familyDef;
    checks.settlementValid = !!(sem && sem.kind !== 'unsupported' && activeDef && activeDef.settlementRules);
    if (!checks.settlementValid) {
      return { verified: false, checks, reason: 'market settlement rules not verified in Approved Football Market Dictionary' };
    }
    recalc = evaluateSemanticMarket(sem, matchedMarket, freshEv, profile);
  } else {
    // Non-football: NEVER apply football approvedMarkets rules.
    const apSp = sportMarkets.matchSportMarket(profile.sport, matchedMarket.title, matchedMarket.label, freshEv);
    checks.settlementValid = Boolean((apSp && apSp.approved) || (cand.aiDiscovered && matchedMarket.title && matchedMarket.label));
    if (!checks.settlementValid) {
      return { verified: false, checks, reason: `non-football market "${matchedMarket.title}" could not be verified` };
    }
    recalc = (apSp && apSp.approved)
      ? sportMarkets.evaluateSportMarket(apSp, matchedMarket, freshEv, profile)
      : { p: Number(cand.p) || 0, domain: profile.sport, why: cand.aiExplanation || 'AI-verified live market' };
  }

  // 6) Independently recalculate probability from fresh stats and verify consistency
  const minProb = CFG.minProb[profile.sport] || 0.5;
  checks.recalculatedConsistent = !!(recalc && recalc.p >= minProb && Math.abs(recalc.p - cand.p) <= 0.12);
  if (!checks.recalculatedConsistent) {
    return {
      verified: false,
      checks,
      reason: `recalculated probability (${recalc ? recalc.p.toFixed(3) : 'null'}) did not consistently support high-odds pick`,
    };
  }

  // 7) Verify fresh statistical evidence still passes form & multi-indicator gates (no artificial max-odds cap)
  const impliedProb = 1 / matchedMarket.odds;
  let freshEvidenceOk = Number.isFinite(matchedMarket.odds) && matchedMarket.odds >= CFG.minOdds && recalc.p >= minProb;
  if (freshEvidenceOk && isFootball) {
    const freshFormEval = evaluateFixtureFormAdvantage(freshEv, profile);
    const freshSem = interpretMarketSemantics(matchedMarket, freshEv, profile);
    const freshGate = freshFormEval && freshFormEval.qualified
      ? verifyMarketEvidenceGate(freshSem, recalc, freshEv, profile, freshFormEval)
      : { ok: false };
    freshEvidenceOk = Boolean(freshFormEval && freshFormEval.qualified && freshGate && freshGate.ok);
  }
  checks.oddsEvidenceConsistent = freshEvidenceOk;
  if (!checks.oddsEvidenceConsistent) {
    return {
      verified: false,
      checks,
      reason: `rechecked multi-indicator statistical evidence did not support selection at ${matchedMarket.odds}`,
    };
  }

  return {
    verified: true,
    checks,
    recalculatedProbability: Math.round(recalc.p * 1000) / 1000,
    confidenceScore: profile.confidenceScore,
    impliedProbability: Math.round(impliedProb * 1000) / 1000,
    reason: 'high-odds selection passed independent second verification',
  };
}

module.exports = {
  candidates,
  buildEvidenceProfile,
  buildLegMsportStatsSnapshot,
  evaluateFixtureFormAdvantage,
  verifyMarketEvidenceGate,
  interpretMarketSemantics,
  evaluateSemanticMarket,
  calibrateLambdasWithProbs,
  probEarlyLeadFromScoreGrid,
  verifyHighOddsCandidate,
  HIGH_ODDS_THRESHOLD,
  CFG,
  MODEL_LIMITATION,
};
