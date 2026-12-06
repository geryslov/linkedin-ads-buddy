/**
 * Prospect Finder × campaign targeting.
 *
 * LinkedIn reports who engaged per dimension (companies, titles) and never per
 * person, and MoltSets' title filter is a loose text match, so a company search
 * comes back with anyone whose title shares a word. The campaign's own targeting
 * is the best description of who the ad was for. This module turns it into
 * search filters (titles, seniority, country) and scores every returned person
 * against it, so the list can be ranked and trimmed to people the campaign
 * actually aimed at.
 */

export interface TargetingEntity {
  urn: string;
  facet: string;
  name: string;
  type: string;
}

export interface CampaignTargeting {
  campaignId: string;
  campaignName: string | null;
  include: TargetingEntity[];
  exclude: TargetingEntity[];
}

export interface TargetingProfile {
  titles: string[];
  seniorities: string[]; // LinkedIn names
  functions: string[];
  locations: string[];
  skills: string[];
  excludedTitles: string[];
  excludedSeniorities: string[];
  /** MoltSets seniority values derived from the LinkedIn ones. */
  searchSeniority: string[];
  /** A single country to send to the search when the campaign targets exactly one. */
  searchCountry: string | null;
}

const facetIs = (e: TargetingEntity, key: string) => e.facet.toLowerCase().endsWith(key.toLowerCase());
const names = (list: TargetingEntity[], key: string) => [...new Set(list.filter((e) => facetIs(e, key)).map((e) => e.name.trim()).filter(Boolean))];

// LinkedIn seniority → MoltSets' seniority enum. "Head" sits between Director and VP
// in MoltSets, so it rides along with either.
const SENIORITY_MAP: Record<string, string[]> = {
  unpaid: ['Intern'],
  training: ['Intern'],
  entry: ['Entry'],
  senior: ['Senior'],
  manager: ['Manager'],
  director: ['Director', 'Head'],
  vp: ['VP', 'Head'],
  cxo: ['C Suite'],
  partner: ['Partner'],
  owner: ['Owner'],
};
const seniorityKey = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '').replace(/^chiefxofficer$|^cxo$|^csuite$/, 'cxo');

// Location targeting mixes countries, states, cities and regions. Only a plain
// country is safe to send as the search's single country filter.
const REGION_WORDS = /\b(europe|emea|apac|asia|america|latam|middle east|africa|nordics|dach|benelux|region|area|metropolitan|greater)\b/i;

export function profileFromTargeting(t: CampaignTargeting): TargetingProfile {
  const seniorities = names(t.include, 'seniorities');
  const locations = names(t.include, 'locations').concat(names(t.include, 'profileLocations'));
  const uniqueLocations = [...new Set(locations)];
  const searchSeniority = [...new Set(seniorities.flatMap((s) => SENIORITY_MAP[seniorityKey(s)] ?? []))];
  const countries = uniqueLocations.filter((l) => !l.includes(',') && !REGION_WORDS.test(l));
  return {
    titles: names(t.include, 'titles'),
    seniorities,
    functions: names(t.include, 'jobFunctions').concat(names(t.include, 'functions')),
    locations: uniqueLocations,
    skills: names(t.include, 'skills'),
    excludedTitles: names(t.exclude, 'titles'),
    excludedSeniorities: names(t.exclude, 'seniorities'),
    searchSeniority,
    searchCountry: uniqueLocations.length === 1 && countries.length === 1 ? countries[0] : null,
  };
}

// ---------------------------------------------------------------- title matching

const STOP = new Set(['of', 'and', 'the', '&', 'for', 'to', 'in', 'at', '-', '/', 'a']);
const ABBREV: Record<string, string> = {
  vp: 'vice president', svp: 'senior vice president', evp: 'executive vice president',
  cmo: 'chief marketing officer', cto: 'chief technology officer', cio: 'chief information officer',
  ceo: 'chief executive officer', cfo: 'chief financial officer', coo: 'chief operating officer',
  ciso: 'chief information security officer', cro: 'chief revenue officer', cpo: 'chief product officer',
  mgr: 'manager', dir: 'director', sr: 'senior', jr: 'junior', hr: 'human resources', it: 'information technology',
};
export const normTitle = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => ABBREV[w] ?? w)
    .join(' ')
    .trim();
const tokens = (s: string) => normTitle(s).split(' ').filter((w) => w && !STOP.has(w));

/** 1 = same title, 0.75 = one contains the other, else token overlap of the target. */
export function titleSimilarity(personTitle: string, target: string): number {
  const a = normTitle(personTitle);
  const b = normTitle(target);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.75;
  const ta = new Set(tokens(a));
  const tb = tokens(b);
  if (tb.length === 0) return 0;
  const hit = tb.filter((w) => ta.has(w)).length;
  return (hit / tb.length) * 0.6;
}
export const bestTitleMatch = (personTitle: string, targets: string[]) =>
  targets.reduce((best, t) => Math.max(best, titleSimilarity(personTitle, t)), 0);

// ---------------------------------------------------------------- function matching

// LinkedIn job functions → words that show up in titles for that function.
const FUNCTION_WORDS: Record<string, string[]> = {
  marketing: ['marketing', 'brand', 'growth', 'demand', 'content', 'communications', 'cmo', 'digital'],
  sales: ['sales', 'account executive', 'business development', 'revenue', 'commercial', 'partnerships', 'cro'],
  'information technology': ['it ', 'information technology', 'infrastructure', 'systems', 'cio', 'security', 'network', 'cloud'],
  engineering: ['engineer', 'engineering', 'developer', 'software', 'devops', 'architect', 'cto', 'r&d'],
  finance: ['finance', 'financial', 'cfo', 'accounting', 'controller', 'treasury', 'fp&a'],
  'human resources': ['hr', 'human resources', 'people', 'talent', 'recruit'],
  operations: ['operations', 'coo', 'supply chain', 'logistics', 'procurement'],
  'product management': ['product'],
  'program and project management': ['program', 'project', 'pmo'],
  'business development': ['business development', 'partnerships', 'alliances'],
  legal: ['legal', 'counsel', 'compliance', 'attorney'],
  'customer success and support': ['customer success', 'support', 'customer experience', 'service'],
  research: ['research', 'scientist', 'r&d'],
  purchasing: ['procurement', 'purchasing', 'buyer', 'sourcing'],
  administrative: ['administrative', 'assistant', 'office'],
  education: ['teacher', 'professor', 'education', 'training'],
  'healthcare services': ['nurse', 'physician', 'clinical', 'medical'],
  'quality assurance': ['quality', 'qa'],
  consulting: ['consultant', 'consulting', 'advisor'],
  entrepreneurship: ['founder', 'owner', 'entrepreneur'],
  'media and communication': ['media', 'communications', 'pr ', 'public relations', 'editor'],
};
export function functionMatch(personTitle: string, functions: string[]): string | null {
  const t = ` ${personTitle.toLowerCase()} `;
  for (const f of functions) {
    const words = FUNCTION_WORDS[f.toLowerCase()] ?? [f.toLowerCase()];
    if (words.some((w) => t.includes(w))) return f;
  }
  return null;
}

// ---------------------------------------------------------------- location matching

const placeOf = (s: string) =>
  s.toLowerCase().replace(/\b(greater|metropolitan region|metropolitan area|metro area|area|region)\b/g, '').replace(/\s+/g, ' ').trim();

/**
 * LinkedIn location targets are countries ("Germany"), sub-national places
 * ("Connecticut, United States") or metro regions ("Greater Houston"). A place
 * with a comma must match the person's city or state, not just the country, or
 * every US-based person would match a single US state.
 */
export function locationMatches(target: string, p: { country: string | null; state: string | null; city: string | null }): boolean {
  const country = (p.country || '').toLowerCase();
  const local = [p.state, p.city].filter(Boolean).map((x) => String(x).toLowerCase());
  if (target.includes(',')) {
    const place = placeOf(target.split(',')[0]);
    return !!place && local.some((x) => x.includes(place) || place.includes(x));
  }
  const place = placeOf(target);
  if (!place) return false;
  if (country && (country === place || country.includes(place) || place.includes(country))) return true;
  return local.some((x) => x.includes(place) || place.includes(x));
}

/** The search sends at most this many titles (the edge function trims to 25). */
export const SEARCH_TITLE_CAP = 25;

/**
 * Titles to send to the search when it can only take 25: ticked engaged titles
 * first (they both engaged and fit the campaign), then targeted titles, in order.
 * Scoring still uses every targeted title.
 */
export function pickSearchTitles(ticked: string[], targeted: string[]): { titles: string[]; targetedSent: number } {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (t: string) => {
    const k = normTitle(t);
    if (!k || seen.has(k) || out.length >= SEARCH_TITLE_CAP) return;
    seen.add(k);
    out.push(t);
  };
  ticked.forEach(add);
  targeted.forEach(add);
  const sentKeys = new Set(out.map(normTitle));
  return { titles: out, targetedSent: targeted.filter((t) => sentKeys.has(normTitle(t))).length };
}

// ---------------------------------------------------------------- scoring

export type MatchReason = 'title' | 'seniority' | 'function' | 'location';
export interface MatchResult {
  score: number; // 0–100
  tier: 'strong' | 'partial' | 'weak';
  reasons: MatchReason[];
  excluded: string | null;
  bestTitle: string | null;
}

const WEIGHTS: Record<MatchReason, number> = { title: 50, seniority: 25, function: 15, location: 10 };

/**
 * Scores a person against what the campaign targets. Facets the campaign does
 * not use are left out of the denominator, so a campaign that targets only
 * titles scores purely on title. `engagedTitles` are the titles the user picked
 * from the campaign's demographics; they count as targets too.
 */
export function scoreProspect(
  p: { title: string | null; headline: string | null; seniority: string | null; country: string | null; city: string | null; state: string | null },
  profile: TargetingProfile,
  engagedTitles: string[],
): MatchResult {
  const title = p.title || p.headline || '';
  const seniority = (p.seniority || '').toLowerCase();

  // Exclusions drop the person outright.
  const exTitle = profile.excludedTitles.find((t) => title && titleSimilarity(title, t) >= 0.75);
  if (exTitle) return { score: 0, tier: 'weak', reasons: [], excluded: `Excluded title: ${exTitle}`, bestTitle: null };
  const exSen = profile.excludedSeniorities.flatMap((s) => SENIORITY_MAP[seniorityKey(s)] ?? []).find((s) => s.toLowerCase() === seniority);
  if (exSen) return { score: 0, tier: 'weak', reasons: [], excluded: `Excluded seniority: ${exSen}`, bestTitle: null };

  const titleTargets = [...new Set([...profile.titles, ...engagedTitles])];
  let total = 0;
  let got = 0;
  const reasons: MatchReason[] = [];
  let bestTitle: string | null = null;

  if (titleTargets.length > 0) {
    total += WEIGHTS.title;
    let best = 0;
    for (const t of titleTargets) {
      const s = title ? titleSimilarity(title, t) : 0;
      if (s > best) { best = s; bestTitle = t; }
    }
    got += WEIGHTS.title * best;
    if (best >= 0.5) reasons.push('title');
    else bestTitle = null;
  }
  if (profile.searchSeniority.length > 0) {
    total += WEIGHTS.seniority;
    if (seniority && profile.searchSeniority.some((s) => s.toLowerCase() === seniority)) {
      got += WEIGHTS.seniority;
      reasons.push('seniority');
    }
  }
  if (profile.functions.length > 0) {
    total += WEIGHTS.function;
    if (title && functionMatch(title, profile.functions)) {
      got += WEIGHTS.function;
      reasons.push('function');
    }
  }
  if (profile.locations.length > 0) {
    total += WEIGHTS.location;
    if (profile.locations.some((l) => locationMatches(l, p))) {
      got += WEIGHTS.location;
      reasons.push('location');
    }
  }
  const score = total > 0 ? Math.round((got / total) * 100) : 0;
  return { score, tier: score >= 70 ? 'strong' : score >= 40 ? 'partial' : 'weak', reasons, excluded: null, bestTitle };
}

/** Engaged title rows that match a targeted title, for pre-selecting the titles panel. */
export function engagedTitlesMatchingTargets<T extends { entityName: string }>(rows: T[], targets: string[]): T[] {
  if (targets.length === 0) return [];
  return rows.filter((r) => bestTitleMatch(r.entityName, targets) >= 0.75);
}
