'use strict';
// =============================================================================
// MSPORT UGANDA (https://www.msport.com/ug) PRIMARY FIXTURE DISCOVERY &
// ORDINARY H2H STATISTICS MODULE
// =============================================================================
// - Discovers fixtures directly from MSport Uganda's live sports-matches-list API
//   (preserving MSport's default league popularity order, paginating via lastEventId
//   up to a maximum of 200 fixtures, deduplicating by Sportradar eventId).
// - Extracts ONLY the ordinary H2H statistics (NEVER H2H (New), NEVER Points/Goals
//   averages or unrelated widgets):
//     A. League position (Home & Away, same competition/season)
//     B. Each team's last 5 matches + form%
//     C. Overall historical head-to-head (Home wins, Draws, Away wins)
//     D. Highest historical win (score, teams, date)
//     E. Last 5 head-to-head meetings (date, home, away, full-time score, competition)
// - Never fabricates missing statistics; explicitly classifies complete / partial /
//   insufficient / unavailable with retrievedFields & missingFields.
// =============================================================================

const { sleep, norm, sameTeam } = require('./util');
const { isVirtualOrNonRealFixture, extractNumericMatchId } = require('./site');

const MSPORT_ORIGIN = 'https://www.msport.com';
const MSPORT_BASE_URL = 'https://www.msport.com/ug/sports/list/soccer/matches_on_today';
const MSPORT_API_BASE = 'https://www.msport.com/api/ug/facts-center/query/frontend';
const MSPORT_SR_KEY = '2bf1d295f2fa7b2716d4520cf5db47d5';
const GISMO_BASE = 'https://widgets.fn.sportradar.com/common/en/Etc:UTC/gismo';

const MAX_DISCOVERY_FIXTURES = 500;

const MSPORT_SPORT_IDS = Object.freeze({
  football: 'sr:sport:1',
  basketball: 'sr:sport:2',
  baseball: 'sr:sport:3',
  hockey: 'sr:sport:4',
  tennis: 'sr:sport:5',
});

const MSPORT_SPORT_SLUGS = Object.freeze({
  football: 'soccer',
  basketball: 'basketball',
  baseball: 'baseball',
  hockey: 'ice_hockey',
  tennis: 'tennis',
});

function extractNumericId(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw || '');
  const m = s.match(/(\d+)$/);
  return m ? Number(m[1]) : 0;
}

function formatGismoDate(dtObj) {
  if (!dtObj || typeof dtObj !== 'object') return '';
  if (dtObj.uts && Number.isFinite(Number(dtObj.uts))) {
    const d = new Date(Number(dtObj.uts) * 1000);
    if (!Number.isNaN(d.getTime())) {
      const y = d.getUTCFullYear();
      const m = String(d.getUTCMonth() + 1).padStart(2, '0');
      const day = String(d.getUTCDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }
  }
  return String(dtObj.date || '').trim();
}

function getDocData(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (Array.isArray(payload.doc) && payload.doc[0] && payload.doc[0].data) {
    return payload.doc[0].data;
  }
  if (payload.data && typeof payload.data === 'object') return payload.data;
  return null;
}

function isFinishedMatch(m) {
  if (!m || typeof m !== 'object') return false;
  const res = m.result || {};
  const h = res.home;
  const a = res.away;
  if (h == null || a == null || !Number.isFinite(Number(h)) || !Number.isFinite(Number(a))) return false;
  const st = String((m.status && (m.status.name || m.status.shortName)) || '').toLowerCase();
  if (/postponed|cancel|abandon|not started|ns|susp/.test(st)) return false;
  return true;
}

// Extract league position for homeUid & awayUid from season_livetable (strictly same season)
function extractLeaguePositions(liveTablePayload, homeUid, awayUid, expectedSeasonId = 0) {
  const data = getDocData(liveTablePayload);
  if (!data) return null;
  const seasonId = Number(data._id || data.currentseasonid || 0);
  if (expectedSeasonId && seasonId && seasonId !== Number(expectedSeasonId)) return null;
  const tables = Array.isArray(data.tables) ? data.tables : [];
  let homePos = null;
  let awayPos = null;
  let totalTeams = 0;
  for (const tbl of tables) {
    const rows = Array.isArray(tbl && tbl.tablerows) ? tbl.tablerows : [];
    for (const row of rows) {
      const uid = Number((row.team && (row.team.uid || row.team._id)) || row.teamid || 0);
      const pos = Number(row.pos || row.position || 0);
      if (!uid || !pos) continue;
      if (rows.length > totalTeams) totalTeams = rows.length;
      if (uid === Number(homeUid) && !homePos) {
        homePos = {
          position: pos,
          played: Number(row.total || row.played || 0),
          points: row.pointsTotal != null ? Number(row.pointsTotal) : (row.points != null ? Number(row.points) : null),
          wins: row.winTotal != null ? Number(row.winTotal) : null,
          draws: row.drawTotal != null ? Number(row.drawTotal) : null,
          losses: row.lossTotal != null ? Number(row.lossTotal) : null,
          goalsFor: row.goalsForTotal != null ? Number(row.goalsForTotal) : null,
          goalsAgainst: row.goalsAgainstTotal != null ? Number(row.goalsAgainstTotal) : null,
        };
      }
      if (uid === Number(awayUid) && !awayPos) {
        awayPos = {
          position: pos,
          played: Number(row.total || row.played || 0),
          points: row.pointsTotal != null ? Number(row.pointsTotal) : (row.points != null ? Number(row.points) : null),
          wins: row.winTotal != null ? Number(row.winTotal) : null,
          draws: row.drawTotal != null ? Number(row.drawTotal) : null,
          losses: row.lossTotal != null ? Number(row.lossTotal) : null,
          goalsFor: row.goalsForTotal != null ? Number(row.goalsForTotal) : null,
          goalsAgainst: row.goalsAgainstTotal != null ? Number(row.goalsAgainstTotal) : null,
        };
      }
    }
  }
  if (!homePos && !awayPos) return null;
  return {
    seasonId,
    competition: String(data.name || data.abbr || '').trim(),
    year: String(data.year || '').trim(),
    totalTeams,
    home: homePos,
    away: awayPos,
  };
}

// Extract a team's last 5 individual matches from stats_team_lastx
function extractTeamLastFive(lastXPayload, teamUid) {
  const data = getDocData(lastXPayload);
  if (!data) return null;
  const rawMatches = Array.isArray(data.matches) ? data.matches : [];
  const finished = rawMatches.filter(isFinishedMatch);
  const last5 = [];
  let points = 0;
  let scoredSum = 0;
  let concededSum = 0;
  let halfCount = 0;
  let p1ForSum = 0;
  let p1AgSum = 0;
  let p2ForSum = 0;
  let p2AgSum = 0;
  let p1Wins = 0;
  let p2Wins = 0;
  let eitherHalfWins = 0;
  for (const m of finished.slice(0, 5)) {
    const ht = (m.teams && m.teams.home) || {};
    const at = (m.teams && m.teams.away) || {};
    const hUid = Number(ht.uid || ht._id || 0);
    const aUid = Number(at.uid || at._id || 0);
    const isHome = hUid === Number(teamUid);
    const hg = Number(m.result.home);
    const ag = Number(m.result.away);
    const teamGoals = isHome ? hg : ag;
    const oppGoals = isHome ? ag : hg;
    scoredSum += teamGoals;
    concededSum += oppGoals;
    const outcome = teamGoals > oppGoals ? 'W' : (teamGoals === oppGoals ? 'D' : 'L');
    if (outcome === 'W') points += 3;
    else if (outcome === 'D') points += 1;

    // Extract genuine 1H / 2H period scores ONLY when Sportradar periods.p1 is present (never fabricated)
    let p1gf = null, p1ga = null, p2gf = null, p2ga = null;
    const p1 = m.periods && m.periods.p1;
    if (p1 && typeof p1.home === 'number' && typeof p1.away === 'number' && hg >= p1.home && ag >= p1.away) {
      const h1 = p1.home, a1 = p1.away;
      const h2 = hg - h1, a2 = ag - a1;
      p1gf = isHome ? h1 : a1;
      p1ga = isHome ? a1 : h1;
      p2gf = isHome ? h2 : a2;
      p2ga = isHome ? a2 : h2;
      halfCount++;
      p1ForSum += p1gf;
      p1AgSum += p1ga;
      p2ForSum += p2gf;
      p2AgSum += p2ga;
      if (p1gf > p1ga) p1Wins++;
      if (p2gf > p2ga) p2Wins++;
      if (p1gf > p1ga || p2gf > p2ga) eitherHalfWins++;
    }

    last5.push({
      date: formatGismoDate(m.time || m._dt),
      homeTeam: String(ht.name || ht.mediumname || '').trim(),
      awayTeam: String(at.name || at.mediumname || '').trim(),
      opponent: isHome ? String(at.name || at.mediumname || '').trim() : String(ht.name || ht.mediumname || '').trim(),
      venue: isHome ? 'H' : 'A',
      score: `${hg}:${ag}`,
      homeScore: hg,
      awayScore: ag,
      result: outcome,
      competition: String((m.tournament && m.tournament.name) || m._utid || '').trim(),
    });
  }
  if (!last5.length) return null;
  const maxPoints = last5.length * 3;
  const formPct = Math.round((points / maxPoints) * 100);
  const formString = last5.map((x) => x.result).join('');
  const halfStats = halfCount > 0 ? {
    sampleSize: halfCount,
    p1AvgFor: +(p1ForSum / halfCount).toFixed(2),
    p1AvgAg: +(p1AgSum / halfCount).toFixed(2),
    p2AvgFor: +(p2ForSum / halfCount).toFixed(2),
    p2AvgAg: +(p2AgSum / halfCount).toFixed(2),
    p1Wins,
    p2Wins,
    eitherHalfWins,
    p1WinRate: +(p1Wins / halfCount).toFixed(3),
    p2WinRate: +(p2Wins / halfCount).toFixed(3),
    eitherHalfWinRate: +(eitherHalfWins / halfCount).toFixed(3),
  } : null;
  return {
    teamName: String((data.team && data.team.name) || '').trim(),
    teamUid: Number(teamUid),
    count: last5.length,
    formString,
    formPct,
    avgFor: +(scoredSum / last5.length).toFixed(2),
    avgAg: +(concededSum / last5.length).toFixed(2),
    halfStats,
    matches: last5,
  };
}

// Extract overall historical H2H counts, highest historical win, and last 5 H2H meetings
// STRICTLY from stats_team_versusrecent (NEVER substituting individual team form!)
function extractHistoricalH2H(versusPayload, homeUid, awayUid, homeName = '', awayName = '') {
  const data = getDocData(versusPayload);
  if (!data) return null;
  const rawMatches = Array.isArray(data.matches) ? data.matches : [];
  const finished = rawMatches.filter(isFinishedMatch);
  if (!finished.length) return null;

  let homeWins = 0;
  let draws = 0;
  let awayWins = 0;
  let highestHomeWin = null;
  let highestAwayWin = null;
  const lastFiveMeetings = [];

  for (const m of finished) {
    const ht = (m.teams && m.teams.home) || {};
    const at = (m.teams && m.teams.away) || {};
    const hUid = Number(ht.uid || ht._id || 0);
    const aUid = Number(at.uid || at._id || 0);
    const hg = Number(m.result.home);
    const ag = Number(m.result.away);
    const dateStr = formatGismoDate(m.time || m._dt);
    const mHomeName = String(ht.name || ht.mediumname || '').trim();
    const mAwayName = String(at.name || at.mediumname || '').trim();
    const comp = String((m.tournament && m.tournament.name) || (m.roundname && `Matchday ${m.roundname.name}`) || '').trim();

    // Determine which of our fixture's teams won this historical meeting
    let fixtureHomeGoals;
    let fixtureAwayGoals;
    if (hUid === Number(homeUid)) {
      fixtureHomeGoals = hg;
      fixtureAwayGoals = ag;
    } else if (aUid === Number(homeUid)) {
      fixtureHomeGoals = ag;
      fixtureAwayGoals = hg;
    } else if (hUid === Number(awayUid)) {
      fixtureHomeGoals = ag;
      fixtureAwayGoals = hg;
    } else {
      continue;
    }

    if (fixtureHomeGoals > fixtureAwayGoals) {
      homeWins++;
      const margin = fixtureHomeGoals - fixtureAwayGoals;
      if (!highestHomeWin || margin > highestHomeWin.margin || (margin === highestHomeWin.margin && fixtureHomeGoals > highestHomeWin.winnerGoals)) {
        highestHomeWin = {
          team: homeName || mHomeName,
          score: `${hg}:${ag}`,
          homeTeam: mHomeName,
          awayTeam: mAwayName,
          date: dateStr,
          margin,
          winnerGoals: fixtureHomeGoals,
        };
      }
    } else if (fixtureAwayGoals > fixtureHomeGoals) {
      awayWins++;
      const margin = fixtureAwayGoals - fixtureHomeGoals;
      if (!highestAwayWin || margin > highestAwayWin.margin || (margin === highestAwayWin.margin && fixtureAwayGoals > highestAwayWin.winnerGoals)) {
        highestAwayWin = {
          team: awayName || mAwayName,
          score: `${hg}:${ag}`,
          homeTeam: mHomeName,
          awayTeam: mAwayName,
          date: dateStr,
          margin,
          winnerGoals: fixtureAwayGoals,
        };
      }
    } else {
      draws++;
    }

    if (lastFiveMeetings.length < 5) {
      lastFiveMeetings.push({
        date: dateStr,
        homeTeam: mHomeName,
        awayTeam: mAwayName,
        score: `${hg}:${ag}`,
        homeScore: hg,
        awayScore: ag,
        competition: comp,
      });
    }
  }

  const totalMeetings = homeWins + draws + awayWins;
  if (totalMeetings === 0) return null;

  return {
    overall: {
      totalMeetings,
      homeWins,
      draws,
      awayWins,
    },
    highestWin: {
      home: highestHomeWin,
      away: highestAwayWin,
    },
    lastFiveMeetings,
  };
}

// Pure parser combining all 4 ordinary H2H Gismo responses into the exact structured
// MSport ordinary H2H object + compatibility fields for existing BetRobot analysis & AI.
function parseOrdinaryH2HData({ matchInfo, liveTable, homeLastX, awayLastX, versusRecent, fixture = {}, retrievedAtMs = null }) {
  const tsRetrieved = Number.isFinite(Number(retrievedAtMs)) && Number(retrievedAtMs) > 0 ? Number(retrievedAtMs) : Date.now();
  const retrievedAt = new Date(tsRetrieved).toISOString();
  const miData = getDocData(matchInfo);
  const match = (miData && miData.match) || {};
  const homeUid = Number((match.teams && match.teams.home && (match.teams.home.uid || match.teams.home._id)) || extractNumericId(fixture.homeTeamId) || 0);
  const awayUid = Number((match.teams && match.teams.away && (match.teams.away.uid || match.teams.away._id)) || extractNumericId(fixture.awayTeamId) || 0);
  const seasonId = Number(match._seasonid || 0);
  const matchInfoId = Number(match._id || 0);
  const expectedMatchId = Number(fixture.matchId || extractNumericId(fixture.eventId) || 0);
  const fixtureId = matchInfoId || expectedMatchId || 0;
  const miHomeName = String((match.teams && match.teams.home && match.teams.home.name) || '').trim();
  const miAwayName = String((match.teams && match.teams.away && match.teams.away.name) || '').trim();
  const homeName = miHomeName || String(fixture.home || '').trim();
  const awayName = miAwayName || String(fixture.away || '').trim();

  // Part 4(2) & 4(5): Validate that retrieved statistics belong to the correct fixture and teams.
  const fixtureIdMismatch = Boolean(expectedMatchId && matchInfoId && expectedMatchId !== matchInfoId);
  const teamMismatch = Boolean(
    fixture.home && fixture.away && miHomeName && miAwayName &&
    (!sameTeam(miHomeName, fixture.home) || !sameTeam(miAwayName, fixture.away))
  );
  if (fixtureIdMismatch || teamMismatch) {
    return {
      source: 'msport-ordinary-h2h',
      view: 'H2H',
      usedH2HNew: false,
      retrievedAt,
      retrievedAtMs: tsRetrieved,
      fixtureId,
      seasonId,
      homeUid,
      awayUid,
      available: false,
      status: 'mismatched',
      mismatchReason: fixtureIdMismatch ? 'fixture_id_mismatch' : 'team_identity_mismatch',
      teamIdentityVerified: false,
      retrievedFields: [],
      missingFields: ['leaguePosition', 'homeLast5Matches', 'awayLast5Matches', 'overallH2H', 'highestHistoricalWin', 'last5H2HMeetings'],
      leaguePosition: null,
      lastFiveMatches: { home: null, away: null },
      overallH2H: null,
      highestWin: null,
      lastFiveH2HMeetings: [],
      categories: { leagueTable: false, recentMatches: false, headToHead: false, teamIdentity: false },
      homeForm: '',
      awayForm: '',
      homeFormPct: null,
      awayFormPct: null,
      homePos: null,
      awayPos: null,
      h2hHomeWins: null,
      h2hDraws: null,
      h2hAwayWins: null,
    };
  }

  const leaguePosition = (seasonId && homeUid && awayUid)
    ? extractLeaguePositions(liveTable, homeUid, awayUid, seasonId)
    : null;
  const homeRecent = homeUid ? extractTeamLastFive(homeLastX, homeUid) : null;
  const awayRecent = awayUid ? extractTeamLastFive(awayLastX, awayUid) : null;
  const h2h = (homeUid && awayUid)
    ? extractHistoricalH2H(versusRecent, homeUid, awayUid, homeName, awayName)
    : null;

  const retrievedFields = [];
  const missingFields = [];

  if (leaguePosition && (leaguePosition.home || leaguePosition.away)) retrievedFields.push('leaguePosition');
  else missingFields.push('leaguePosition');

  if (homeRecent && homeRecent.matches.length > 0) retrievedFields.push('homeLast5Matches');
  else missingFields.push('homeLast5Matches');

  if (awayRecent && awayRecent.matches.length > 0) retrievedFields.push('awayLast5Matches');
  else missingFields.push('awayLast5Matches');

  if (h2h && h2h.overall && h2h.overall.totalMeetings > 0) retrievedFields.push('overallH2H');
  else missingFields.push('overallH2H');

  if (h2h && h2h.highestWin && (h2h.highestWin.home || h2h.highestWin.away)) retrievedFields.push('highestHistoricalWin');
  else missingFields.push('highestHistoricalWin');

  if (h2h && Array.isArray(h2h.lastFiveMeetings) && h2h.lastFiveMeetings.length > 0) retrievedFields.push('last5H2HMeetings');
  else missingFields.push('last5H2HMeetings');

  // Essential evidence: both teams' recent matches OR historical H2H
  const hasBothForm = !!(homeRecent && homeRecent.matches.length >= 3 && awayRecent && awayRecent.matches.length >= 3);
  const hasAnyForm = !!((homeRecent && homeRecent.matches.length > 0) || (awayRecent && awayRecent.matches.length > 0));
  const hasH2H = !!(h2h && h2h.overall && h2h.overall.totalMeetings > 0);
  const hasLeaguePos = !!(leaguePosition && leaguePosition.home && leaguePosition.away);

  let status = 'unavailable';
  if (hasBothForm && hasH2H && hasLeaguePos) status = 'complete';
  else if (hasBothForm || (hasAnyForm && hasH2H)) status = 'partial';
  else if (hasAnyForm || hasH2H || hasLeaguePos) status = 'insufficient';

  const available = status === 'complete' || status === 'partial';

  // Build genuine goal & half-time scoring averages strictly from collected MSport matches (never fabricated)
  const goals = (homeRecent && awayRecent && homeRecent.count >= 2 && awayRecent.count >= 2) ? {
    hFor: homeRecent.avgFor,
    hAg: homeRecent.avgAg,
    aFor: awayRecent.avgFor,
    aAg: awayRecent.avgAg,
    ...(homeRecent.halfStats && awayRecent.halfStats && homeRecent.halfStats.sampleSize >= 2 && awayRecent.halfStats.sampleSize >= 2 ? {
      p1HFor: homeRecent.halfStats.p1AvgFor,
      p1HAg: homeRecent.halfStats.p1AvgAg,
      p1AFor: awayRecent.halfStats.p1AvgFor,
      p1AAg: awayRecent.halfStats.p1AvgAg,
      p2HFor: homeRecent.halfStats.p2AvgFor,
      p2HAg: homeRecent.halfStats.p2AvgAg,
      p2AFor: awayRecent.halfStats.p2AvgFor,
      p2AAg: awayRecent.halfStats.p2AvgAg,
    } : {}),
  } : null;
  const halfStats = (homeRecent && homeRecent.halfStats) || (awayRecent && awayRecent.halfStats)
    ? { home: (homeRecent && homeRecent.halfStats) || null, away: (awayRecent && awayRecent.halfStats) || null }
    : null;

  return {
    source: 'msport-ordinary-h2h',
    view: 'H2H',
    usedH2HNew: false,
    retrievedAt,
    retrievedAtMs: tsRetrieved,
    teamIdentityVerified: Boolean(homeUid && awayUid),
    fixtureId,
    seasonId,
    homeUid,
    awayUid,
    available,
    status,
    retrievedFields,
    missingFields,
    leaguePosition,
    lastFiveMatches: {
      home: homeRecent,
      away: awayRecent,
    },
    ...(goals ? { goals } : {}),
    ...(halfStats ? { halfStats } : {}),
    overallH2H: h2h ? h2h.overall : null,
    historicalH2H: h2h || null,
    h2h: h2h && h2h.overall
      ? {
          n: h2h.overall.totalMeetings,
          H: h2h.overall.homeWins,
          X: h2h.overall.draws,
          A: h2h.overall.awayWins,
        }
      : null,
    h2hStatus: h2h && h2h.overall && h2h.overall.totalMeetings > 0
      ? 'verified'
      : (homeUid && awayUid && versusRecent ? 'no_prior_meetings' : 'unavailable'),
    highestWin: h2h ? h2h.highestWin : null,
    lastFiveH2HMeetings: h2h ? h2h.lastFiveMeetings : [],
    // Compatibility fields for existing BetRobot analysis / stats_packet / reporting
    categories: {
      leagueTable: hasLeaguePos,
      recentMatches: hasBothForm,
      headToHead: hasH2H,
      teamIdentity: !!(homeUid && awayUid),
    },
    homeForm: homeRecent ? homeRecent.formString : '',
    awayForm: awayRecent ? awayRecent.formString : '',
    homeFormPct: homeRecent ? homeRecent.formPct : null,
    awayFormPct: awayRecent ? awayRecent.formPct : null,
    homePos: leaguePosition && leaguePosition.home ? leaguePosition.home.position : null,
    awayPos: leaguePosition && leaguePosition.away ? leaguePosition.away.position : null,
    h2hHomeWins: h2h ? h2h.overall.homeWins : null,
    h2hDraws: h2h ? h2h.overall.draws : null,
    h2hAwayWins: h2h ? h2h.overall.awayWins : null,
  };
}

// Parse a single MSport event JSON object into a normalized BetRobot fixture
function normalizeMSportEvent(ev, sport, tournamentMeta = {}, orderIndex = 0) {
  if (!ev || typeof ev !== 'object') return null;
  const eventId = String(ev.eventId || '').trim();
  const matchId = extractNumericMatchId(eventId);
  const home = String(ev.homeTeam || '').trim();
  const away = String(ev.awayTeam || '').trim();
  if (!home || !away) return null;

  // Exclude live-in-play, completed, postponed, or cancelled fixtures
  const stStr = String(ev.matchStatus || ev.eventStatus || '').toLowerCase();
  if (/ended|finished|closed|postponed|cancel|abandon|interrupt|live|1st half|2nd half|halftime/.test(stStr)) return null;
  if (ev.setScore && String(ev.setScore).trim() !== '' && ev.hasLive === 1) return null;

  const ts = Number(ev.estimateStartTime || ev.startTime || 0);
  const country = String(ev.category || tournamentMeta.category || '').trim();
  const league = String(ev.tournament || tournamentMeta.tournament || '').trim();
  const tournamentId = String(ev.tournamentId || tournamentMeta.tournamentId || '').trim();

  const normalized = {
    source: 'msport',
    id: eventId || `${sport}:${norm(home)}:${norm(away)}:${ts}`,
    eventId,
    matchId,
    sport,
    country,
    league,
    tournamentId,
    home,
    away,
    homeTeamId: String(ev.homeTeamId || '').trim(),
    awayTeamId: String(ev.awayTeamId || '').trim(),
    ts: Number.isFinite(ts) ? ts : 0,
    msportOrder: orderIndex,
    isVirtual: isVirtualOrNonRealFixture({ id: eventId, home, away, league, country }),
  };
  return normalized.isVirtual ? null : normalized;
}

class MSportClient {
  constructor(browser) {
    this.browser = browser;
    this.ctx = null;
    this.page = null;
    this.srToken = '';
    this.srTokenExp = 0;
    this.apiHeaders = {};
    this.caches = {
      liveTable: new Map(),     // seasonId -> { data, ts }
      teamLastX: new Map(),     // teamUid -> { data, ts }
      versusRecent: new Map(),  // `${hUid}:${aUid}` -> { data, ts }
    };
    this.notes = [];
  }

  async ensurePage() {
    if (this.page && !this.page.isClosed()) return this.page;
    this.ctx = await this.browser.newContext({
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
      locale: 'en-UG',
      timezoneId: 'Africa/Kampala',
    });
    const blockedDomains = /(google-analytics|googletagmanager|doubleclick|facebook|tiktok|sentry\.io|cloudflareinsights)/i;
    const blockedTypes = new Set(['image', 'media', 'font']);
    await this.ctx.route('**/*', (route) => {
      const req = route.request();
      if (blockedTypes.has(req.resourceType()) || blockedDomains.test(req.url())) {
        return route.abort().catch(() => {});
      }
      return route.continue().catch(() => {});
    });
    this.page = await this.ctx.newPage();

    const captureSrTokenFromUrl = (u) => {
      try {
        if (!u || !u.includes('widgets.fn.sportradar.com')) return;
        const m = /[?&]T=([^&]+)/.exec(u);
        if (m && m[1]) {
          this.srToken = m[1];
          const em = /exp=(\d+)/.exec(m[1]);
          this.srTokenExp = em ? Number(em[1]) * 1000 : Date.now() + 3600000;
        }
      } catch (_) {}
    };

    // Capture MSport's own API request headers (clientid/operid/platform) & Sportradar token
    this.page.on('request', (req) => {
      try {
        const u = req.url();
        if (u.includes('/api/ug/facts-center/')) {
          const h = req.headers();
          for (const k of ['clientid', 'operid', 'platform', 'channel', 'x-client', 'accept-language']) {
            if (h[k]) this.apiHeaders[k] = h[k];
          }
        }
        captureSrTokenFromUrl(u);
      } catch (_) {}
    });

    // Also capture Sportradar licensing token from responses
    this.page.on('response', async (res) => {
      captureSrTokenFromUrl(res.url());
    });

    let loaded = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await this.page.goto(MSPORT_BASE_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
        loaded = true;
        break;
      } catch (e) {
        this.notes.push(`msport goto attempt ${attempt}: ${e.message}`);
        await sleep(2000);
      }
    }
    if (!loaded) throw new Error('Could not open MSport Uganda website');
    // Wait briefly for MSport SPA to issue its first facts-center API call and hydrate cookies/headers
    const t0 = Date.now();
    while (Date.now() - t0 < 12000 && Object.keys(this.apiHeaders).length === 0) {
      await sleep(500);
    }
    return this.page;
  }

  // Ensure we have a valid Sportradar Gismo licensing token T for MSport origin.
  // Bootstraps once by opening a real match link on MSport and clicking Stats.
  async ensureSportradarToken(sampleFixture = null) {
    if (this.srToken && Date.now() < this.srTokenExp - 60000) return this.srToken;
    const page = await this.ensurePage();
    try {
      const slugify = (s) => String(s || 'Match').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '');
      const hasFixture = sampleFixture && sampleFixture.matchId && sampleFixture.home && sampleFixture.away;
      if (hasFixture) {
        const sportSeg = sampleFixture.sport === 'basketball' ? 'Basketball' : 'Soccer';
        const leagueSeg = slugify(`${sampleFixture.country || 'Intl'}_${sampleFixture.league || 'League'}`);
        const matchSeg = slugify(`${sampleFixture.home}_vs_${sampleFixture.away}`);
        const url = `${MSPORT_ORIGIN}/ug/sports/${sportSeg}/${leagueSeg}/${matchSeg}/sr:match:${sampleFixture.matchId}`;
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});
      } else {
        await page.evaluate(() => {
          const a = document.querySelector('a[href*="sr:match"]');
          if (a) a.click();
        }).catch(() => {});
      }
      // Poll up to 12s for the Stats tab to render, then click it
      let statsClicked = false;
      const w0 = Date.now();
      while (Date.now() - w0 < 12000 && !this.srToken) {
        statsClicked = await page.evaluate(() => {
          const els = [...document.querySelectorAll('a, button, div, span, li')];
          for (const el of els) {
            const t = (el.innerText || '').trim();
            const r = el.getBoundingClientRect();
            if (r.width > 18 && r.height > 14 && r.top < 520 && /^(stats?|statistics)$/i.test(t)) {
              el.click();
              return true;
            }
          }
          return false;
        }).catch(() => false);
        if (statsClicked) break;
        await sleep(500);
      }
      const t0 = Date.now();
      while (Date.now() - t0 < 14000 && !this.srToken) {
        await sleep(400);
      }
      if (!this.srToken) {
        this.notes.push(`srToken bootstrap did not capture token (statsClicked=${statsClicked}, url=${page.url()})`);
      }
    } catch (e) {
      this.notes.push(`srToken bootstrap: ${e.message}`);
    }
    return this.srToken;
  }

  // Discover fixtures for a sport directly from MSport's paginated sports-matches-list API
  // preserving MSport's default league ordering and enforcing max 200 fixtures.
  async discoverFixtures(sport, dateScope, opts = {}) {
    const page = await this.ensurePage();
    const sportId = MSPORT_SPORT_IDS[sport];
    if (!sportId) {
      return { ok: false, fixtures: [], discovered: 0, inRange: 0, reason: `Unsupported MSport sport: ${sport}` };
    }
    const maxFixtures = Math.max(1, Math.min(MAX_DISCOVERY_FIXTURES, Number(opts.maxFixtures) || MAX_DISCOVERY_FIXTURES));
    const fromMs = Number(dateScope && dateScope.fromMs) || 0;
    const toMs = Number(dateScope && dateScope.toMs) || Number.MAX_SAFE_INTEGER;
    const timeslots = (dateScope && dateScope.scope === 'today')
      ? ['Today']
      : (dateScope && dateScope.scope === 'tomorrow')
        ? ['Tomorrow', '']
        : ['']; // Full upcoming list paginated by lastEventId, filtered strictly by [fromMs, toMs)

    const seenIds = new Set();
    const allFound = [];
    const inRange = [];
    let pagesFetched = 0;
    let rawCount = 0;
    let duplicatesRemoved = 0;
    let outOfRange = 0;
    let orderIdx = 0;

    for (const timeslot of timeslots) {
      let lastEventId = '';
      for (let pageNum = 1; pageNum <= 18; pageNum++) {
        if (inRange.length >= maxFixtures) break;
        const qs = new URLSearchParams({ sportId });
        if (timeslot) qs.set('timeslot', timeslot);
        if (lastEventId) qs.set('lastEventId', lastEventId);

        const apiUrl = `${MSPORT_API_BASE}/sports-matches-list?${qs.toString()}`;
        const extraHeaders = { 'Content-Type': 'application/json', Accept: 'application/json', ...this.apiHeaders };
        const resp = await page.evaluate(async ({ url, headers }) => {
          try {
            const r = await fetch(url, {
              method: 'POST',
              headers,
              body: '[]',
              credentials: 'include',
            });
            if (!r.ok) return { ok: false, status: r.status, text: (await r.text().catch(() => '')).slice(0, 200) };
            const data = await r.json();
            return { ok: true, data };
          } catch (e) {
            return { ok: false, err: e.message };
          }
        }, { url: apiUrl, headers: extraHeaders });

        pagesFetched++;
        if (!resp || !resp.ok || !resp.data || resp.data.bizCode !== 10000 || !resp.data.data) {
          this.notes.push(`msport ${sport} page ${pageNum} failed: ${resp && (resp.status || resp.err || (resp.data && resp.data.bizCode) || 'bad_bizCode')} ${(resp && resp.text) || ''}`);
          break;
        }

        const payload = resp.data.data;
        const tournaments = Array.isArray(payload.tournaments) ? payload.tournaments : [];
        const flatEvents = Array.isArray(payload.events) ? payload.events : [];
        let pageNewCount = 0;

        const processEv = (rawEv, tMeta) => {
          rawCount++;
          const normEv = normalizeMSportEvent(rawEv, sport, tMeta, orderIdx++);
          if (!normEv) return;
          const key = normEv.eventId || normEv.id;
          if (seenIds.has(key)) {
            duplicatesRemoved++;
            return;
          }
          seenIds.add(key);
          pageNewCount++;
          allFound.push(normEv);
          if (normEv.ts > 0 && (normEv.ts < fromMs || normEv.ts >= toMs)) {
            outOfRange++;
            return;
          }
          if (inRange.length < maxFixtures) {
            inRange.push(normEv);
          }
        };

        for (const t of tournaments) {
          const evs = Array.isArray(t && t.events) ? t.events : [];
          for (const rawEv of evs) processEv(rawEv, t);
        }
        for (const rawEv of flatEvents) processEv(rawEv, {});

        const nextLastId = String(payload.lastEventId || '').trim();
        if (!nextLastId || nextLastId === lastEventId || pageNewCount === 0) break;
        lastEventId = nextLastId;
        await sleep(220);
      }
      if (inRange.length >= maxFixtures) break;
    }

    return {
      ok: true,
      sport,
      sportId,
      fixtures: inRange,
      allDiscoveredCount: allFound.length,
      inRangeCount: inRange.length,
      rawCount,
      duplicatesRemoved,
      outOfRange,
      pagesFetched,
      maxCapApplied: maxFixtures,
    };
  }

  async _fetchGismoJson(endpointPath, sampleFixture = null) {
    const page = await this.ensurePage();
    let tok = await this.ensureSportradarToken(sampleFixture);
    const sep = endpointPath.includes('?') ? '&' : '?';
    for (let attempt = 1; attempt <= 2; attempt++) {
      // Do NOT encodeURIComponent(tok): Akamai EdgeAuth requires raw ~ and = delimiters in T=exp=...~acl=/*~data=...~hmac=...
      const url = tok ? `${GISMO_BASE}/${endpointPath}${sep}T=${tok}` : `${GISMO_BASE}/${endpointPath}`;
      const r = await page.evaluate(async (u) => {
        try {
          const res = await fetch(u, { credentials: 'omit' });
          if (!res.ok) return { ok: false, status: res.status };
          const json = await res.json();
          return { ok: true, json };
        } catch (e) {
          return { ok: false, err: e.message };
        }
      }, url);
      if (r && r.ok) return r.json;
      if (attempt === 1 && r && (r.status === 401 || r.status === 403)) {
        this.srToken = '';
        tok = await this.ensureSportradarToken(sampleFixture);
      } else if (r && !r.ok) {
        this.notes.push(`gismo ${endpointPath} failed: ${r.status || r.err}`);
      }
      await sleep(350);
    }
    return null;
  }

  // Fetch ordinary H2H statistics for a single MSport fixture with caching & bounded retries
  async fetchOrdinaryH2H(fixture) {
    const matchId = Number(fixture && fixture.matchId) || extractNumericMatchId(fixture && fixture.eventId);
    if (!matchId) {
      return parseOrdinaryH2HData({ fixture });
    }

    const matchInfo = await this._fetchGismoJson(`match_info/${matchId}`, fixture);
    const miData = getDocData(matchInfo);
    const match = (miData && miData.match) || {};
    const seasonId = Number(match._seasonid || 0);
    const homeUid = Number((match.teams && match.teams.home && (match.teams.home.uid || match.teams.home._id)) || extractNumericId(fixture.homeTeamId) || 0);
    const awayUid = Number((match.teams && match.teams.away && (match.teams.away.uid || match.teams.away._id)) || extractNumericId(fixture.awayTeamId) || 0);

    const TTL_MS = 10 * 60 * 1000;
    const now = Date.now();

    const getCached = async (map, key, endpoint) => {
      const hit = map.get(key);
      if (hit && now - hit.ts < TTL_MS) return hit.data;
      const data = await this._fetchGismoJson(endpoint);
      if (data) map.set(key, { data, ts: now });
      return data;
    };

    const [liveTable, homeLastX, awayLastX, versusRecent] = await Promise.all([
      seasonId ? getCached(this.caches.liveTable, String(seasonId), `season_livetable/${seasonId}`) : Promise.resolve(null),
      homeUid ? getCached(this.caches.teamLastX, String(homeUid), `stats_team_lastx/${homeUid}`) : Promise.resolve(null),
      awayUid ? getCached(this.caches.teamLastX, String(awayUid), `stats_team_lastx/${awayUid}`) : Promise.resolve(null),
      (homeUid && awayUid) ? getCached(this.caches.versusRecent, `${homeUid}:${awayUid}`, `stats_team_versusrecent/${homeUid}/${awayUid}`) : Promise.resolve(null),
    ]);

    return parseOrdinaryH2HData({
      matchInfo,
      liveTable,
      homeLastX,
      awayLastX,
      versusRecent,
      fixture,
    });
  }

  async close() {
    if (this.ctx) {
      await this.ctx.close().catch(() => {});
      this.ctx = null;
      this.page = null;
    }
  }
}

module.exports = {
  MSportClient,
  MSPORT_SPORT_IDS,
  MSPORT_SPORT_SLUGS,
  MAX_DISCOVERY_FIXTURES,
  normalizeMSportEvent,
  parseOrdinaryH2HData,
  extractLeaguePositions,
  extractTeamLastFive,
  extractHistoricalH2H,
};
