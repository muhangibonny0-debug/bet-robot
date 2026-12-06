'use strict';
// Transparent, auditable competition / league-priority ordering used ONLY to determine
// the order in which eligible fixtures enter the research pool.
// NEVER discards fixtures without ranking data, and NEVER overrides statistical
// probability or evidence quality during candidate ranking / ticket selection.
const { norm } = require('./util');

// Documented established-competition tiers per sport (lower tier number = researched earlier).
// Tier 1: Global / flagship premier competitions
// Tier 2: Established major top-flight national / continental competitions
// Tier 3: Strong secondary / professional leagues & major qualifiers
// Tier 50: Documented fallback for competitions without explicit ranking metadata (always preserved)
const ESTABLISHED_TIERS = {
  football: [
    { tier: 1, re: /\b(uefa champions league|champions league|fifa world cup|uefa euro|copa america|premier league|laliga|la liga|bundesliga|serie a|ligue 1)\b/i, excludeRe: /\b(women|u19|u20|u21|u23|youth|reserve|2\.|serie b|ligue 2|segunda|amateur|regional|ghana|kenya|uganda|bangladesh|ethiopia|tanzania|nigeria|egypt|cambodia|vietnam|india|zambia|zimbabwe|malawi|botswana|namibia|bahrain|kuwait|oman|lebanon|syria|jordan|iraq|yemen|myanmar|laos|singapore|malaysia|indonesia|thailand|hong kong|macau|taiwan|mongolia|nepal|bhutan|maldives|sri lanka|pakistan|afghanistan|belarus|armenia|azerbaijan|kazakhstan|uzbekistan|kyrgyzstan|tajikistan|turkmenistan|faroe|gibraltar|andorra|san marino|malta|luxembourg|liechtenstein|estonia|latvia|lithuania|moldova|montenegro|north macedonia|kosovo|albania|bosnia|iceland|wales|northern ireland|ireland|jamaica|trinidad|barbados|bermuda|belize|nicaragua|el salvador|honduras|guatemala|panama|costa rica|bolivia|venezuela|ecuador|paraguay|peru|uruguay|chile)\b/i, label: 'tier1_flagship_football' },
    { tier: 2, re: /\b(uefa europa league|europa conference|conference league|eredivisie|primeira liga|liga portugal|championship|super lig|scottish premiership|pro league|jupiler|super league|brasileiro|serie a betano|liga profesional|liga mx|mls|major league soccer|copa libertadores|copa sudamericana|africa cup|afcon|caf champions|asian cup|afc champions|nations league|fa cup|copa del rey|dfb pokal|coppa italia|coupe de france)\b/i, excludeRe: /\b(u19|u20|u21|u23|youth|reserve|amateur)\b/i, label: 'tier2_major_football' },
    { tier: 3, re: /\b(2\. bundesliga|laliga 2|segunda division|serie b|ligue 2|league one|league two|ekstraklasa|superliga|allsvenskan|eliteserien|superettan|bundesliga|hnl|first division|j1 league|k league 1|a-league|saudi pro|pro league|division 1|primera division)\b/i, excludeRe: /\b(u19|u20|u21|u23|youth|reserve|amateur|regional)\b/i, label: 'tier3_established_football' },
  ],
  basketball: [
    { tier: 1, re: /\b(nba|euroleague|fiba world cup|olympic)\b/i, excludeRe: /\b(g league|summer|u18|u19|u20|youth)\b/i, label: 'tier1_flagship_basketball' },
    { tier: 2, re: /\b(eurocup|champions league|acb|liga endesa|bbl|easycredit|lega basket|serie a|lnb|pro a|bsl|super lig|vtb|nbl|ncaa|wnba|aba league|greek basket)\b/i, excludeRe: /\b(u18|u19|u20|youth|regional)\b/i, label: 'tier2_major_basketball' },
    { tier: 3, re: /\b(cba|kbl|b\.league|g league|pro b|leb oro|serie a2|plk|lnb)\b/i, excludeRe: /\b(youth|u18)\b/i, label: 'tier3_established_basketball' },
  ],
  tennis: [
    { tier: 1, re: /\b(australian open|roland garros|french open|wimbledon|us open|atp finals|wta finals|davis cup|billie jean|united cup)\b/i, excludeRe: /\b(junior|boys|girls|wheelchair)\b/i, label: 'tier1_grand_slam_finals' },
    { tier: 2, re: /\b(atp|wta)\b/i, excludeRe: /\b(challenger|itf|utr|junior|doubles)\b/i, label: 'tier2_atp_wta_tour' },
    { tier: 3, re: /\b(challenger|wta 125|atp.*doubles|wta.*doubles)\b/i, excludeRe: /\b(junior)\b/i, label: 'tier3_challenger_doubles' },
    { tier: 4, re: /\b(itf)\b/i, excludeRe: /\b(junior)\b/i, label: 'tier4_itf' },
  ],
  baseball: [
    { tier: 1, re: /\b(mlb|major league baseball|world baseball classic)\b/i, excludeRe: /\b(spring|minor)\b/i, label: 'tier1_mlb' },
    { tier: 2, re: /\b(npb|kbo|lmb|cpbl|ncaa|triple-a|milb|lidom|lvbp|lmp|abl)\b/i, excludeRe: null, label: 'tier2_pro_baseball' },
  ],
  hockey: [
    { tier: 1, re: /\b(nhl|iihf world championship|olympic)\b/i, excludeRe: /\b(u18|u20|junior)\b/i, label: 'tier1_nhl' },
    { tier: 2, re: /\b(khl|shl|liiga|del|national league|nla|extraliga|champions hockey league|ahl|ice hockey league)\b/i, excludeRe: /\b(u18|u20|junior)\b/i, label: 'tier2_major_hockey' },
    { tier: 3, re: /\b(allsvenskan|mestis|del2|swiss league|whl|ohl|qmjhl|echl|vhl|ncaa|ligue magnus|elite league)\b/i, excludeRe: null, label: 'tier3_established_hockey' },
  ],
};

// =============================================================================
// DETERMINISTIC COMPETITION CLASSIFIER (DOMESTIC CUP EXCLUSION)
// =============================================================================
// Reliably classifies football competitions using competition metadata & naming signals:
// - domestic_cup: EXCLUDED (insufficient/inconsistent historical stats & heavy rotation)
// - domestic_league / international_club / international_national: ALLOWED
// - unclassified: FLAGGED & EXCLUDED (never blindly assumed to be a league)
const INTERNATIONAL_COMPETITION_RE = /\b(uefa\s+champions\s+league|uefa\s+europa\s+league|uefa\s+(?:europa\s+)?conference\s+league|champions\s+league|europa\s+league|conference\s+league|fifa\s+world\s+cup|club\s+world\s+cup|world\s+cup\s+qualif|uefa\s+euro|euro\s+qualif|uefa\s+nations\s+league|nations\s+league|copa\s+america|copa\s+libertadores|copa\s+sudamericana|africa\s+cup\s+of\s+nations|afcon|african\s+nations|caf\s+champions|caf\s+confederation|afc\s+asian\s+cup|afc\s+champions|asian\s+cup|concacaf\s+gold\s+cup|concacaf\s+champions|gold\s+cup|olympic)\b/i;

const DOMESTIC_CUP_RE = /\b(fa\s+cup|efl\s+cup|carabao\s+cup|league\s+cup|community\s+shield|efl\s+trophy|papa\s+john'?s\s+trophy|bristol\s+street\s+motors\s+trophy|fa\s+trophy|fa\s+vase|scottish\s+cup|scottish\s+league\s+cup|scottish\s+challenge\s+cup|welsh\s+cup|irish\s+cup|fai\s+cup|copa\s+del\s+rey|supercopa|coppa\s+italia|supercoppa|dfb[\s-]*pokal|dfl[\s-]*supercup|coupe\s+de\s+france|coupe\s+de\s+la\s+ligue|troph[eé]e\s+des\s+champions|knvb\s+beker|beker\s+van\s+belgi[eë]?|belgian\s+cup|croky\s+cup|ta[cç]a\s+de\s+portugal|ta[cç]a\s+da\s+liga|allianz\s+cup|copa\s+argentina|copa\s+do\s+brasil|copa\s+chile|copa\s+colombia|copa\s+mx|us\s+open\s+cup|canadian\s+championship|emperor'?s\s+cup|j\.?\s*league\s+cup|levain\s+cup|korea\s+cup|chinese\s+fa\s+cup|australia\s+cup|king'?s\s+cup|crown\s+prince\s+cup|president'?s\s+cup|t[uü]rkiye\s+kupas[iı]?|turkish\s+cup|greek\s+cup|swiss\s+cup|schweizer\s+cup|[oö]fb\s+cup|svenska\s+cupen|nm\s+cupen|dbu\s+pokalen|oddset\s+pokalen|puchar\s+polski|mol\s+cup|magyar\s+kupa|cupa\s+rom[aâ]niei|bulgarian\s+cup|hrvatski\s+kup|croatian\s+cup|kup\s+srbije|serbian\s+cup|russian\s+cup|ukrainian\s+cup|suomen\s+cup|cypriot\s+cup|state\s+cup|egypt\s+cup|nedbank\s+cup|mtn\s*8|carling\s+knockout|uganda\s+cup|fkf\s+cup|super\s*cup|pokal|beker|cupen|pokalen|puchar|kupa|ta[cç]a|coupe|trophy|shield|knockout)\b|\b(cup|copa|coppa|kup)\b/i;

const DOMESTIC_LEAGUE_RE = /\b(premier\s+league|la\s*liga|laliga|bundesliga|serie\s+[abcd]|ligue\s+[123]|championship|league\s+one|league\s+two|national\s+league|eredivisie|eerste\s+divisie|tweede\s+divisie|primeira\s+liga|liga\s+portugal|s[uü]per\s+lig|super\s+lig|scottish\s+premiership|premiership|pro\s+league|jupiler|super\s+league|superliga|allsvenskan|superettan|eliteserien|ekstraklasa|brasileir[aã]o|liga\s+profesional|liga\s+mx|mls|major\s+league\s+soccer|a[\s-]*league|j[123]\s*league|k\s*league|saudi\s+pro|hnl|veikkausliiga|regionalliga|oberliga|campeonato|primera\s+divisi[oó]n|segunda\s+divisi[oó]n|tercera\s+divisi[oó]n|primera|segunda|divisi[oó]n|division\s*\d*|liga\s*\d*|league|premi[eè]re|botola|npfl|psl|kpl|upl|fortuna\s+liga|nemzeti|prva\s+liga|druga\s+liga|meistriliiga|virsliga|a\s+lyga|erovnuli|1\.\s*liga|2\.\s*liga|3\.\s*liga|first\s+division|second\s+division|third\s+division)\b/i;

function classifyCompetition(ev) {
  const comp = parseCompetitionIdentity(ev || {});
  const text = `${comp.country} ${comp.league}`.trim();
  const leagueOnly = `${comp.league || ''}`.trim();
  if (!text) {
    return { type: 'unclassified', allowed: false, reason: 'unclassified_competition_excluded', competitionName: '' };
  }
  // 1. Recognized major international club/national tournaments (allowed)
  if (INTERNATIONAL_COMPETITION_RE.test(text)) {
    const isClub = /\b(champions\s+league|europa\s+league|conference\s+league|club\s+world\s+cup|copa\s+libertadores|copa\s+sudamericana|caf\s+champions|caf\s+confederation|afc\s+champions|concacaf\s+champions)\b/i.test(text);
    return {
      type: isClub ? 'international_club' : 'international_national',
      allowed: true,
      reason: '',
      competitionName: comp.fullName,
    };
  }
  // 2. Domestic knockout cup competitions across all countries (STRICTLY EXCLUDED)
  if (DOMESTIC_CUP_RE.test(leagueOnly || text)) {
    return {
      type: 'domestic_cup',
      allowed: false,
      reason: `domestic_cup_excluded:${comp.fullName || text}`,
      competitionName: comp.fullName,
    };
  }
  // 3. Recognized domestic league competitions (ALLOWED)
  if (DOMESTIC_LEAGUE_RE.test(text)) {
    return {
      type: 'domestic_league',
      allowed: true,
      reason: '',
      competitionName: comp.fullName,
    };
  }
  // 4. Cannot be reliably classified -> flag for exclusion rather than assuming it is a league
  return {
    type: 'unclassified',
    allowed: false,
    reason: `unclassified_competition_excluded:${comp.fullName || text}`,
    competitionName: comp.fullName,
  };
}

function parseCompetitionIdentity(ev) {
  const rawLeague = String((ev && ev.league) || '').trim();
  const rawCountry = String((ev && ev.country) || '').trim();
  let country = rawCountry;
  let league = rawLeague;
  if (!country && rawLeague.includes(' - ')) {
    const idx = rawLeague.indexOf(' - ');
    country = rawLeague.slice(0, idx).trim();
    league = rawLeague.slice(idx + 3).trim();
  }
  const fullName = country && league && !league.toLowerCase().startsWith(country.toLowerCase())
    ? `${country} - ${league}`
    : (rawLeague || rawCountry || '');
  const identified = !!(league || country);
  return { identified, country, league, fullName };
}

// Compute a transparent, auditable league-priority record for a fixture.
// Combines real BangBet competition metadata (tournamentWeight, countryWeight, highLight, popular, marketNumber)
// with the documented established-competition hierarchy and a documented preservation fallback.
function computeLeaguePriority(ev) {
  const sport = String((ev && ev.sport) || 'football').toLowerCase();
  const comp = parseCompetitionIdentity(ev);
  const text = `${comp.country} ${comp.league}`.trim();
  const tw = Number.isFinite(Number(ev && ev.tournamentWeight)) && Number(ev.tournamentWeight) > 0
    ? Number(ev.tournamentWeight)
    : null;
  const cw = Number.isFinite(Number(ev && ev.countryWeight)) && Number(ev.countryWeight) > 0
    ? Number(ev.countryWeight)
    : null;
  const highLight = !!(ev && ev.highLight);
  const popular = !!(ev && ev.popular);
  const marketNumber = Number.isFinite(Number(ev && ev.marketNumber)) ? Number(ev.marketNumber) : 0;

  let establishedTier = null;
  let establishedLabel = '';
  const rules = ESTABLISHED_TIERS[sport] || ESTABLISHED_TIERS.football;
  if (text) {
    for (const r of rules) {
      if (r.re.test(text) && !(r.excludeRe && r.excludeRe.test(text))) {
        establishedTier = r.tier;
        establishedLabel = r.label;
        break;
      }
    }
  }

  // Primary composite rank (lower = researched first):
  // 1) Established major competitions with BangBet weight/highlight support -> 10..39
  // 2) BangBet-weighted / highlighted competitions (using real tournamentWeight + countryWeight) -> 40..79
  // 3) Identified competitions without explicit weight -> 80..89 (ordered by marketNumber desc if present)
  // 4) Documented fallback (unidentified / unranked competition) -> 100 (ALWAYS preserved, never discarded)
  let tier = 50;
  let rankScore = 1000;
  let source = 'fallback_preserved';

  if (establishedTier != null) {
    tier = establishedTier;
    const wPart = tw != null ? Math.min(20, tw) : 10;
    const cPart = cw != null ? Math.min(20, cw) * 0.25 : 2.5;
    const hlBonus = highLight ? -3 : 0;
    const popBonus = popular ? -1.5 : 0;
    rankScore = establishedTier * 100 + wPart + cPart + hlBonus + popBonus;
    source = tw != null || cw != null ? `established_and_bangbet_weight:${establishedLabel}` : `established_hierarchy:${establishedLabel}`;
  } else if (tw != null || cw != null || highLight || popular) {
    tier = highLight || popular ? 10 : 20;
    const wPart = tw != null ? Math.min(100, tw) * 3 : 60;
    const cPart = cw != null ? Math.min(100, cw) : 40;
    const hlBonus = highLight ? -40 : 0;
    const popBonus = popular ? -20 : 0;
    const mktBonus = marketNumber > 0 ? -Math.min(15, marketNumber / 15) : 0;
    rankScore = 400 + wPart + cPart + hlBonus + popBonus + mktBonus;
    source = 'bangbet_competition_weight';
  } else if (comp.identified) {
    tier = 30;
    const mktBonus = marketNumber > 0 ? -Math.min(25, marketNumber / 10) : 0;
    rankScore = 800 + mktBonus;
    source = 'identified_competition_fallback';
  } else {
    tier = 50;
    rankScore = 1000;
    source = 'unidentified_competition_fallback_preserved';
  }

  return {
    identified: comp.identified,
    country: comp.country,
    league: comp.league,
    competitionName: comp.fullName,
    tier,
    rankScore: Math.round(rankScore * 100) / 100,
    source,
    bangbetWeights: {
      tournamentWeight: tw,
      countryWeight: cw,
      highLight,
      popular,
      marketNumber,
    },
  };
}

// Order fixtures transparently by league-priority ranking, preserving ALL fixtures
// (never discarding fixtures lacking ranking data). Ties break by BangBet's native
// leagueOrderIndex and then earliest kickoff timestamp.
function orderFixturesByLeaguePriority(events) {
  const list = Array.isArray(events) ? events : [];
  let identifiedCount = 0;
  let fallbackCount = 0;

  const annotated = list.map((ev, idx) => {
    const lp = computeLeaguePriority(ev);
    if (lp.identified) identifiedCount++;
    if (lp.source.includes('fallback')) fallbackCount++;
    ev.leaguePriority = lp;
    if (!ev.country && lp.country) ev.country = lp.country;
    if (!ev.league && lp.league) ev.league = lp.league;
    return { ev, lp, idx };
  });

  annotated.sort((a, b) => {
    if (a.lp.rankScore !== b.lp.rankScore) return a.lp.rankScore - b.lp.rankScore;
    const la = a.ev.leagueOrderIndex != null ? a.ev.leagueOrderIndex : 1e9;
    const lb = b.ev.leagueOrderIndex != null ? b.ev.leagueOrderIndex : 1e9;
    if (la !== lb) return la - lb;
    const ta = a.ev.ts || 9e15;
    const tb = b.ev.ts || 9e15;
    if (ta !== tb) return ta - tb;
    return a.idx - b.idx;
  });

  const ordered = annotated.map((x) => x.ev);
  return {
    ordered,
    total: ordered.length,
    identifiedCount,
    fallbackCount,
    topCompetitionsSample: [...new Set(ordered.slice(0, 30).map((e) => e.leaguePriority.competitionName).filter(Boolean))].slice(0, 10),
  };
}

// Deterministic competition key combining sport, country, and league name.
function competitionKeyForEvent(ev) {
  const sp = String((ev && ev.sport) || 'football').toLowerCase().trim();
  const comp = parseCompetitionIdentity(ev);
  const name = norm(comp.fullName || comp.league || comp.country || 'unknown_competition');
  return `${sp}::${name || 'unknown_competition'}`;
}

// Part 3.2 & 3.3: Rank all discovered professional competitions deterministically
// (never excluding smaller professional leagues) and select 1 to 5 fixtures per
// eligible competition so no single competition dominates the master research pool.
// Continues down the ranked competition list until the research queue can fill up
// to 100 qualified unique fixtures (plus bounded replacement depth for failed fixtures).
function selectDiversifiedFixturesByCompetition(events, opts = {}) {
  const list = Array.isArray(events) ? events : [];
  const maxPerComp = Math.max(1, Math.min(5, Number(opts.maxPerCompetition) || 5));
  const targetPoolCapacity = Math.max(1, Number(opts.targetPoolCapacity) || 200);
  const maxResearchQueue = Math.max(targetPoolCapacity, Number(opts.maxResearchQueue) || 420);

  // Deduplicate input fixtures by unique fixture identity first
  // and exclude domestic cups / unclassifiable football competitions before market selection.
  const excludeDomesticCups = opts.excludeDomesticCups !== false;
  const excludeUnclassified = opts.excludeUnclassified === true;
  let excludedDomesticCups = 0;
  let excludedUnclassified = 0;
  const seenFixture = new Set();
  const uniqueEvents = [];
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const sp = String(ev.sport || 'football').toLowerCase();
    if (sp === 'football' && excludeDomesticCups) {
      const cc = classifyCompetition(ev);
      ev.competitionClass = cc;
      if (cc.type === 'domestic_cup') {
        excludedDomesticCups++;
        continue;
      }
      if (excludeUnclassified && !cc.allowed) {
        excludedUnclassified++;
        continue;
      }
    }
    const fid = Number(ev.matchId || ev.fixtureId || 0);
    const fk = fid > 0
      ? `id:${fid}`
      : (ev.eventId ? `ev:${ev.eventId}` : `t:${norm(ev.home)}|${norm(ev.away)}|${ev.ts || 0}`);
    if (seenFixture.has(fk)) continue;
    seenFixture.add(fk);
    uniqueEvents.push(ev);
  }

  const orderedInfo = orderFixturesByLeaguePriority(uniqueEvents);
  const groups = new Map(); // compKey -> { key, competitionName, tier, rankScore, bestOrder, fixtures: [] }
  for (let i = 0; i < orderedInfo.ordered.length; i++) {
    const ev = orderedInfo.ordered[i];
    const key = competitionKeyForEvent(ev);
    const lp = ev.leaguePriority || computeLeaguePriority(ev);
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        competitionName: lp.competitionName || ev.league || 'Other Competition',
        tier: lp.tier,
        rankScore: lp.rankScore,
        bestOrder: ev.msportOrder != null ? ev.msportOrder : (ev.leagueOrderIndex != null ? ev.leagueOrderIndex : i),
        fixtures: [],
      });
    }
    const g = groups.get(key);
    g.fixtures.push(ev);
  }

  const rankedCompetitions = [...groups.values()].sort((a, b) => {
    if (a.rankScore !== b.rankScore) return a.rankScore - b.rankScore;
    if (a.bestOrder !== b.bestOrder) return a.bestOrder - b.bestOrder;
    return a.competitionName.localeCompare(b.competitionName);
  });

  // Select 1..maxPerComp fixtures per competition (never forcing 5 when fewer exist),
  // walking down the ranked competition list to maximize competition diversity.
  const selected = [];
  const overflow = [];
  const competitionSummary = [];

  for (const comp of rankedCompetitions) {
    // Sort fixtures inside competition by earliest kickoff then MSport order
    comp.fixtures.sort((a, b) => {
      const ta = Number(a.ts) || 9e15;
      const tb = Number(b.ts) || 9e15;
      if (ta !== tb) return ta - tb;
      const oa = a.msportOrder != null ? a.msportOrder : 9e9;
      const ob = b.msportOrder != null ? b.msportOrder : 9e9;
      return oa - ob;
    });
    const takeCount = Math.min(maxPerComp, comp.fixtures.length);
    const primary = comp.fixtures.slice(0, takeCount);
    const extra = comp.fixtures.slice(takeCount);

    let addedForComp = 0;
    for (const ev of primary) {
      ev.competitionKey = comp.key;
      if (selected.length < maxResearchQueue) {
        selected.push(ev);
        addedForComp++;
      } else {
        overflow.push(ev);
      }
    }
    for (const ev of extra) {
      ev.competitionKey = comp.key;
      overflow.push(ev);
    }

    competitionSummary.push({
      competitionKey: comp.key,
      competitionName: comp.competitionName,
      tier: comp.tier,
      rankScore: comp.rankScore,
      availableCount: comp.fixtures.length,
      selectedCount: addedForComp,
    });
  }

  return {
    selected,
    overflow,
    totalDiscoveredUnique: uniqueEvents.length,
    excludedDomesticCups,
    excludedUnclassified,
    competitionsTotal: rankedCompetitions.length,
    competitionsSelected: competitionSummary.filter((c) => c.selectedCount > 0).length,
    maxPerCompetition: maxPerComp,
    competitionSummary,
    topCompetitionsSample: rankedCompetitions.slice(0, 10).map((c) => c.competitionName),
  };
}

module.exports = {
  parseCompetitionIdentity,
  classifyCompetition,
  computeLeaguePriority,
  orderFixturesByLeaguePriority,
  competitionKeyForEvent,
  selectDiversifiedFixturesByCompetition,
  ESTABLISHED_TIERS,
};
