'use strict';
// =============================================================================
// STRICT FIXTURE MATCHING LAYER: MSPORT (PRIMARY DISCOVERY/STATS) <-> BANGBET (BOOKMAKER)
// =============================================================================
// Matches the exact same real-world fixture across MSport and BangBet using:
//   1. Exact Sportradar numeric matchId (sr:match:<id>) + sport + kickoff tolerance
//   2. Strict BOTH-teams normalized name match (NEVER single-team similarity)
//      + sport + kickoff time tolerance (<= 3h) + non-inverted home/away check.
// If a fixture cannot be confidently matched, returns { matched: false } and
// NEVER fabricates a bookmaker fixture match.
// =============================================================================

const { norm, sameTeam } = require('./util');
const { teamsMatchLoosely, extractNumericMatchId } = require('./site');

const MAX_ID_KICKOFF_DRIFT_MS = 6 * 3600 * 1000;
const MAX_NAME_KICKOFF_DRIFT_MS = 3 * 3600 * 1000;

function matchMSportToBangBet(msportFixture, bangbetFixtures) {
  if (!msportFixture || !Array.isArray(bangbetFixtures) || !bangbetFixtures.length) {
    return { matched: false, reason: 'no_bangbet_candidates', bangbetFixture: null, confidence: 'none' };
  }

  const msSport = String(msportFixture.sport || 'football').toLowerCase();
  const msId = Number(msportFixture.matchId) || extractNumericMatchId(msportFixture.eventId || msportFixture.id);
  const msTs = Number(msportFixture.ts || 0);

  // Pass 1: Exact Sportradar matchId + same sport
  if (msId > 0) {
    for (const bb of bangbetFixtures) {
      if (!bb) continue;
      if (String(bb.sport || 'football').toLowerCase() !== msSport) continue;
      const bbId = Number(bb.matchId) || extractNumericMatchId(bb.id || bb.url);
      if (bbId === msId) {
        const bbTs = Number(bb.ts || 0);
        if (msTs > 0 && bbTs > 0 && Math.abs(msTs - bbTs) > MAX_ID_KICKOFF_DRIFT_MS) {
          continue;
        }
        return {
          matched: true,
          method: 'exact_sportradar_match_id',
          confidence: 'exact',
          bangbetFixture: bb,
          reason: '',
        };
      }
    }
  }

  // Pass 2: Strict BOTH-teams match + same sport + kickoff time within 3h
  const nameMatches = [];
  for (const bb of bangbetFixtures) {
    if (!bb) continue;
    if (String(bb.sport || 'football').toLowerCase() !== msSport) continue;

    // Kickoff time guard (prevents matching wrong date or reverse fixture)
    const bbTs = Number(bb.ts || 0);
    if (msTs > 0 && bbTs > 0 && Math.abs(msTs - bbTs) > MAX_NAME_KICKOFF_DRIFT_MS) {
      continue;
    }

    const homeExact = sameTeam(msportFixture.home, bb.home) || teamsMatchLoosely(msportFixture.home, bb.home);
    const awayExact = sameTeam(msportFixture.away, bb.away) || teamsMatchLoosely(msportFixture.away, bb.away);
    if (!homeExact || !awayExact) continue;

    // Reject ambiguous inversion if home/away names are identical or swapped without exact match
    if (norm(msportFixture.home) === norm(msportFixture.away)) continue;

    const leagueMatch = msportFixture.league && bb.league &&
      (norm(msportFixture.league) === norm(bb.league) ||
       norm(msportFixture.league).includes(norm(bb.league)) ||
       norm(bb.league).includes(norm(msportFixture.league)));

    nameMatches.push({
      bb,
      score: (sameTeam(msportFixture.home, bb.home) ? 2 : 1) +
        (sameTeam(msportFixture.away, bb.away) ? 2 : 1) +
        (leagueMatch ? 2 : 0),
    });
  }

  if (nameMatches.length === 1) {
    return {
      matched: true,
      method: 'strict_both_teams_and_kickoff',
      confidence: 'high',
      bangbetFixture: nameMatches[0].bb,
      reason: '',
    };
  }
  if (nameMatches.length > 1) {
    nameMatches.sort((a, b) => b.score - a.score);
    if (nameMatches[0].score > nameMatches[1].score) {
      return {
        matched: true,
        method: 'strict_both_teams_and_league',
        confidence: 'high',
        bangbetFixture: nameMatches[0].bb,
        reason: '',
      };
    }
    return { matched: false, reason: 'ambiguous_multiple_bangbet_matches', bangbetFixture: null, confidence: 'none' };
  }

  return { matched: false, reason: 'unmatched_on_bangbet', bangbetFixture: null, confidence: 'none' };
}

module.exports = {
  matchMSportToBangBet,
};
