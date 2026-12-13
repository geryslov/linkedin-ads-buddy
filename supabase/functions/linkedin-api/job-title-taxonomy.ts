// LinkedIn's own job title taxonomy: title → super title → job function, from LinkedIn's
// targeting workbook (data in job-title-taxonomy-data.ts, built by
// scripts/build-job-title-taxonomy.py). Name-based: LinkedIn reporting gives a title's
// name, and the workbook has no title ids. Some groupings look odd ("Chief Executive
// Officer" → Executive Director → Business Development); they are LinkedIn's, keep them.

import { JOB_TITLE_TREE, JOB_TITLE_COUNT } from './job-title-taxonomy-data.ts';

// Workbook label → dashboard label + LinkedIn job function id (same ids as jobFunctionMap
// in index.ts), so title rows join the MEMBER_JOB_FUNCTION pivot.
const FUNCTIONS: Record<string, { id: string; label: string }> = {
  'Accounting': { id: '1', label: 'Accounting' },
  'Administrative': { id: '2', label: 'Administrative' },
  'Arts and Design': { id: '3', label: 'Arts and Design' },
  'Business Development': { id: '4', label: 'Business Development' },
  'Community and Social Services': { id: '5', label: 'Community & Social Services' },
  'Consulting': { id: '6', label: 'Consulting' },
  'Education': { id: '7', label: 'Education' },
  'Engineering': { id: '8', label: 'Engineering' },
  'Entrepreneurship': { id: '9', label: 'Entrepreneurship' },
  'Finance': { id: '10', label: 'Finance' },
  'Healthcare Services': { id: '11', label: 'Healthcare Services' },
  'Human Resources': { id: '12', label: 'Human Resources' },
  'Information Technology': { id: '13', label: 'Information Technology' },
  'Legal': { id: '14', label: 'Legal' },
  'Marketing': { id: '15', label: 'Marketing' },
  'Media and Communication': { id: '16', label: 'Media & Communications' },
  'Military and Protective Services': { id: '17', label: 'Military & Protective Services' },
  'Operations': { id: '18', label: 'Operations' },
  'Product Management': { id: '19', label: 'Product Management' },
  'Program and Project Management': { id: '20', label: 'Program & Project Management' },
  'Purchasing': { id: '21', label: 'Purchasing' },
  'Quality Assurance': { id: '22', label: 'Quality Assurance' },
  'Real Estate': { id: '23', label: 'Real Estate' },
  'Research': { id: '24', label: 'Research' },
  'Sales': { id: '25', label: 'Sales' },
  'Customer Success and Support': { id: '26', label: 'Support' },
};

export interface JobTitleInfo {
  title: string;
  superTitle: string;
  /** Dashboard label (matches the MEMBER_JOB_FUNCTION pivot); null where LinkedIn's sheet has none. */
  jobFunction: string | null;
  jobFunctionId: string | null;
}

/** Case, accents, punctuation and "&" vs "and" don't matter. */
export function normalizeTitle(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^a-z0-9+#]+/g, ' ').trim();
}

let index: Map<string, JobTitleInfo> | null = null;
let all: JobTitleInfo[] | null = null;

function build() {
  if (index && all) return { index, all };
  const map = new Map<string, JobTitleInfo>();
  const list: JobTitleInfo[] = [];
  for (const [fn, supers] of Object.entries(JOB_TITLE_TREE)) {
    const f = fn ? FUNCTIONS[fn] : undefined;
    for (const [superTitle, titles] of Object.entries(supers)) {
      for (const title of titles.split('\n')) {
        const info: JobTitleInfo = { title, superTitle, jobFunction: f?.label ?? (fn || null), jobFunctionId: f?.id ?? null };
        list.push(info);
        const key = normalizeTitle(title);
        if (!map.has(key)) map.set(key, info);
      }
    }
  }
  index = map; all = list;
  return { index, all };
}

export function lookupJobTitle(name: string | null | undefined): JobTitleInfo | null {
  if (!name) return null;
  return build().index.get(normalizeTitle(name)) ?? null;
}

/** Adds superTitle / jobFunction / jobFunctionId to rows, read from `nameKey`. Unmatched rows get nulls. */
export function enrichWithTaxonomy<T extends Record<string, unknown>>(rows: T[], nameKey: keyof T) {
  let matched = 0;
  const out = rows.map((r) => {
    const info = lookupJobTitle(r[nameKey] as string);
    if (info) matched++;
    return { ...r, superTitle: info?.superTitle ?? null, jobFunction: info?.jobFunction ?? null, jobFunctionId: info?.jobFunctionId ?? null };
  });
  return { rows: out, matched };
}

export interface TaxonomyQuery {
  titles?: string[];
  query?: string;
  jobFunction?: string;
  superTitle?: string;
  offset?: number;
  limit?: number;
}

const MAX_TITLES = 500;
const MAX_LIMIT = 500;

/** `titles` → per-title lookup. Otherwise search/filter (paginated), or with no filters a summary. */
export function queryTaxonomy(q: TaxonomyQuery) {
  const { all } = build();
  if (Array.isArray(q.titles)) {
    const titles = q.titles.slice(0, MAX_TITLES).map(String);
    const results = titles.map((t) => ({ input: t, match: lookupJobTitle(t) }));
    return {
      source: 'linkedin_targeting_workbook', totalTitles: JOB_TITLE_COUNT,
      matched: results.filter((r) => r.match).length, truncated: q.titles.length > MAX_TITLES, results,
    };
  }

  const fnQ = q.jobFunction ? normalizeTitle(q.jobFunction) : '';
  const supQ = q.superTitle ? normalizeTitle(q.superTitle) : '';
  const textQ = q.query ? normalizeTitle(q.query) : '';
  if (!fnQ && !supQ && !textQ) {
    const fns = new Map<string, { jobFunction: string | null; jobFunctionId: string | null; titles: number; superTitles: Set<string> }>();
    for (const t of all) {
      const k = t.jobFunction ?? '';
      const e = fns.get(k) ?? { jobFunction: t.jobFunction, jobFunctionId: t.jobFunctionId, titles: 0, superTitles: new Set<string>() };
      e.titles++; e.superTitles.add(t.superTitle);
      fns.set(k, e);
    }
    return {
      source: 'linkedin_targeting_workbook', totalTitles: JOB_TITLE_COUNT,
      jobFunctions: [...fns.values()].sort((a, b) => b.titles - a.titles)
        .map((e) => ({ jobFunction: e.jobFunction, jobFunctionId: e.jobFunctionId, titles: e.titles, superTitles: [...e.superTitles].sort() })),
      usage: 'Pass titles[] to classify, or query / jobFunction / superTitle (with offset, limit) to list titles.',
    };
  }

  const hits = all.filter((t) =>
    (!fnQ || normalizeTitle(t.jobFunction ?? '') === fnQ || t.jobFunctionId === q.jobFunction) &&
    (!supQ || normalizeTitle(t.superTitle) === supQ) &&
    (!textQ || normalizeTitle(t.title).includes(textQ)));
  const offset = Math.max(0, Number(q.offset) || 0);
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(q.limit) || 100));
  return {
    source: 'linkedin_targeting_workbook', total: hits.length, offset, limit,
    hasMore: offset + limit < hits.length, titles: hits.slice(offset, offset + limit),
  };
}
