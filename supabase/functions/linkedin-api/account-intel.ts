// Company Intelligence API (/rest/accountIntelligence): which companies engaged
// with an ad account, paid and organic. Docs: learn.microsoft.com →
// linkedin/marketing/account-intel/account-intel-api (li-lms-2026-10).
// - Keyed on the ad account; every row is a target company, identified only by
//   companyPageUrl/companyWebsite (no company URN is returned).
// - Organic metrics are 0 whenever campaign, campaignGroup or objectiveType is set.
// - seniority/jobFunction: one value each, LAST_90_DAYS only, never with each
//   other or with campaign/campaignGroup/objectiveType; paidQualifiedLeads is
//   0 when either is set.
// - Values under an undisclosed privacy threshold come back as 0.
// - No published rate limit; count max 1000, docs recommend <= 500.

export const ACCOUNT_INTEL_VERSION = '202610';
const PAGE_SIZE = 500;
const MAX_PAGES = 20;

export const LOOKBACKS = ['LAST_7_DAYS', 'LAST_30_DAYS', 'LAST_60_DAYS', 'LAST_90_DAYS', 'LAST_180_DAYS', 'LAST_365_DAYS'] as const;
export const JOB_FUNCTIONS = ['INFORMATION_TECHNOLOGY', 'PRODUCT', 'SALES', 'MARKETING', 'OPERATIONS', 'FINANCE', 'HUMAN_RESOURCES', 'OTHER'] as const;
// Standardized seniority ids: 6 Director, 7 VP, 8 CXO, 9 Partner, 10 Owner.
export const DECISION_MAKER_SENIORITIES = ['6', '7', '8', '9', '10'];
const LEVELS = ['VERY_LOW', 'LOW', 'MEDIUM', 'HIGH', 'VERY_HIGH'];

export type AccountIntelQuery = {
  accountId: string;
  lookbackWindow?: string;
  campaignId?: string;
  campaignGroupId?: string;
  objectiveType?: string;
  seniority?: string;
  // Several seniorities = one request each, merged per company.
  seniorities?: string[];
  jobFunction?: string;
  adSegmentIds?: string[];
  // Connection check: one row, one page.
  check?: boolean;
  // Continue a truncated run from this row (single-filter runs only). Rows come
  // back sorted by paid impressions, so this is the low-impression tail:
  // impression-only companies are counted in meta.fetched but not returned.
  scanStart?: number;
};

export type AccountIntelCompany = {
  companyName: string;
  companyPageUrl: string;
  companyWebsite: string;
  engagementLevel: string;
  paidImpressions: number;
  paidClicks: number;
  paidEngagements: number;
  paidLeads: number;
  paidQualifiedLeads: number;
  conversions: number;
  paidVideoViews: number;
  organicImpressions: number;
  organicEngagements: number;
  companySize: string;
  industry: string;
  countryCode: string;
  costPerQualifiedLead: number | null;
  // Set only on merged multi-seniority runs.
  seniorities?: string[];
};

export class AccountIntelError extends Error {
  constructor(message: string, public status: number, public kind: string, public details = '') {
    super(message);
  }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const urn = (type: string, id: string) => encodeURIComponent(`urn:li:${type}:${String(id).replace(/\D/g, '')}`);

export function buildFilterCriteria(q: AccountIntelQuery, seniority = q.seniority): string {
  const lookback = q.lookbackWindow || 'LAST_90_DAYS';
  if (!(LOOKBACKS as readonly string[]).includes(lookback)) throw new AccountIntelError(`Unsupported lookbackWindow ${lookback}`, 400, 'bad_request');
  const scopes = [q.campaignId, q.campaignGroupId, q.objectiveType].filter(Boolean);
  if (scopes.length > 1) throw new AccountIntelError('Use only one of campaign, campaign group or objective type.', 400, 'bad_request');
  if (seniority && q.jobFunction) throw new AccountIntelError('Seniority and job function cannot be combined.', 400, 'bad_request');
  if ((seniority || q.jobFunction) && (scopes.length || lookback !== 'LAST_90_DAYS')) {
    throw new AccountIntelError('Seniority and job function work only on the last 90 days, without a campaign, group or objective filter.', 400, 'bad_request');
  }
  if (q.jobFunction && !(JOB_FUNCTIONS as readonly string[]).includes(q.jobFunction)) throw new AccountIntelError(`Unsupported jobFunction ${q.jobFunction}`, 400, 'bad_request');

  const parts = [`lookbackWindow:${lookback}`];
  if (q.campaignId) parts.push(`campaign:${urn('sponsoredCampaign', q.campaignId)}`);
  if (q.campaignGroupId) parts.push(`campaignGroup:${urn('sponsoredCampaignGroup', q.campaignGroupId)}`);
  if (q.objectiveType) parts.push(`objectiveType:${q.objectiveType}`);
  if (seniority) parts.push(`seniority:${String(seniority).replace(/\D/g, '')}`);
  if (q.jobFunction) parts.push(`jobFunction:${q.jobFunction}`);
  if (q.adSegmentIds?.length) parts.push(`adSegments:List(${q.adSegmentIds.map((id) => urn('adSegment', id)).join(',')})`);
  return `(${parts.join(',')})`;
}

export function normalizeCompany(el: any): AccountIntelCompany {
  const cpql = el?.costInLocalCurrencyPerPaidQualifiedLead;
  return {
    companyName: str(el?.companyName) || 'Unknown company',
    companyPageUrl: str(el?.companyPageUrl),
    companyWebsite: str(el?.companyWebsite),
    engagementLevel: str(el?.engagementLevel) || 'UNKNOWN',
    paidImpressions: num(el?.paidImpressions),
    paidClicks: num(el?.paidClicks),
    paidEngagements: num(el?.paidEngagements),
    paidLeads: num(el?.paidLeads),
    paidQualifiedLeads: num(el?.paidQualifiedLeads),
    conversions: num(el?.conversions),
    paidVideoViews: num(el?.paidVideoViews),
    organicImpressions: num(el?.organicImpressions),
    organicEngagements: num(el?.organicEngagements),
    companySize: str(el?.companySize),
    industry: str(el?.industry),
    countryCode: str(el?.countryCode),
    costPerQualifiedLead: typeof cpql === 'number' && cpql > 0 ? cpql : null,
  };
}

/** Anything beyond low-level ad impressions: a click, engagement, lead, organic activity or a level above VERY_LOW. */
export const hasSignal = (c: AccountIntelCompany) =>
  c.paidClicks > 0 || c.paidEngagements > 0 || c.paidLeads > 0 || c.paidQualifiedLeads > 0 || c.conversions > 0
  || c.organicImpressions > 0 || c.organicEngagements > 0 || LEVELS.indexOf(c.engagementLevel) > 0;

const companyKey = (c: AccountIntelCompany) => c.companyPageUrl || c.companyWebsite || c.companyName;

// Per-seniority runs → one row per company: metrics summed, level = highest seen.
export function mergeBySeniority(runs: { seniority: string; companies: AccountIntelCompany[] }[]): AccountIntelCompany[] {
  const merged = new Map<string, AccountIntelCompany>();
  const sums: (keyof AccountIntelCompany)[] = ['paidImpressions', 'paidClicks', 'paidEngagements', 'paidLeads', 'paidQualifiedLeads', 'conversions', 'paidVideoViews', 'organicImpressions', 'organicEngagements'];
  for (const { seniority, companies } of runs) {
    for (const c of companies) {
      const key = companyKey(c);
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, { ...c, costPerQualifiedLead: null, seniorities: [seniority] });
        continue;
      }
      for (const k of sums) (prev as any)[k] += c[k] as number;
      if (LEVELS.indexOf(c.engagementLevel) > LEVELS.indexOf(prev.engagementLevel)) prev.engagementLevel = c.engagementLevel;
      prev.seniorities!.push(seniority);
    }
  }
  return [...merged.values()].sort((a, b) => b.paidImpressions - a.paidImpressions);
}

function classify403(text: string): AccountIntelError {
  if (/ACCESS_DENIED|accountIntelligence/i.test(text) && !/sponsored account/i.test(text)) {
    return new AccountIntelError('This LinkedIn app is not provisioned for the Company Intelligence API.', 403, 'not_provisioned', text);
  }
  if (/READ_SPONSORED_ACCOUNT|sponsored account/i.test(text)) {
    return new AccountIntelError('Your LinkedIn user has no role on this ad account.', 403, 'no_account_role', text);
  }
  if (/reporting permission/i.test(text)) {
    return new AccountIntelError('Reconnect LinkedIn and grant ads reporting (r_ads_reporting).', 403, 'no_reporting_scope', text);
  }
  return new AccountIntelError('LinkedIn refused the Company Intelligence request.', 403, 'forbidden', text);
}

async function fetchPages(accessToken: string, accountId: string, filterCriteria: string, check: boolean, fetchImpl: typeof fetch, maxPages = MAX_PAGES, startAt = 0) {
  const companies: AccountIntelCompany[] = [];
  let total: number | null = null;
  let pages = 0;
  const count = check ? 1 : PAGE_SIZE;
  const account = urn('sponsoredAccount', accountId);
  for (let start = startAt; pages < (check ? 1 : maxPages); start += count) {
    const url = `https://api.linkedin.com/rest/accountIntelligence?q=account&account=${account}&filterCriteria=${filterCriteria}&start=${start}&count=${count}`;
    const res = await fetchImpl(url, {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'LinkedIn-Version': ACCOUNT_INTEL_VERSION,
        'X-Restli-Protocol-Version': '2.0.0',
      },
    });
    pages++;
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 403) throw classify403(text);
      if (res.status === 401) throw new AccountIntelError('LinkedIn token is invalid or expired — reconnect LinkedIn.', 401, 'token_invalid', text);
      throw new AccountIntelError(`Company Intelligence API error ${res.status}`, res.status, res.status === 429 ? 'rate_limited' : 'api_error', text);
    }
    const data = await res.json();
    const els: any[] = Array.isArray(data?.elements) ? data.elements : [];
    if (typeof data?.paging?.total === 'number') total = data.paging.total;
    companies.push(...els.map(normalizeCompany));
    const hasNext = Array.isArray(data?.paging?.links) && data.paging.links.some((l: any) => l?.rel === 'next');
    if (!els.length || els.length < count || (total !== null && startAt + companies.length >= total) || (!hasNext && total === null)) break;
  }
  return { companies, total, pages, truncated: total !== null && startAt + companies.length < total };
}

export async function fetchAccountIntel(accessToken: string, q: AccountIntelQuery, fetchImpl: typeof fetch = fetch) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  if (!accountId) throw new AccountIntelError('accountId is required', 400, 'bad_request');
  const started = Date.now();
  const seniorities = (q.seniorities || []).filter(Boolean);

  if (seniorities.length > 1 && !q.check) {
    const runs = [];
    let pages = 0;
    let truncated = false;
    for (const s of seniorities) {
      const r = await fetchPages(accessToken, accountId, buildFilterCriteria(q, s), false, fetchImpl);
      runs.push({ seniority: s, companies: r.companies });
      pages += r.pages;
      truncated ||= r.truncated;
    }
    const companies = mergeBySeniority(runs);
    return {
      companies,
      meta: {
        version: ACCOUNT_INTEL_VERSION, accountId, lookbackWindow: 'LAST_90_DAYS',
        filterCriteria: seniorities.map((s) => buildFilterCriteria(q, s)),
        total: companies.length, fetched: companies.length, pages, truncated,
        bySeniority: Object.fromEntries(runs.map((r) => [r.seniority, r.companies.length])),
        durationMs: Date.now() - started,
      },
    };
  }

  const filterCriteria = buildFilterCriteria(q, seniorities[0] || q.seniority);
  const scanStart = Math.max(0, Math.trunc(Number(q.scanStart) || 0));
  const r = await fetchPages(accessToken, accountId, filterCriteria, q.check === true, fetchImpl, MAX_PAGES, scanStart);
  return {
    companies: scanStart ? r.companies.filter(hasSignal) : r.companies,
    meta: {
      version: ACCOUNT_INTEL_VERSION, accountId, lookbackWindow: q.lookbackWindow || 'LAST_90_DAYS',
      filterCriteria: [filterCriteria],
      total: r.total, fetched: r.companies.length, pages: r.pages, truncated: r.truncated,
      ...(scanStart ? { scanStart } : {}),
      durationMs: Date.now() - started,
    },
  };
}

// ── Per-company breakdowns ───────────────────────────────────────────────
// The API has no company × campaign pivot, but every campaign-filtered call
// returns all companies at once, so one call per campaign (or per seniority /
// job function) pivots into a breakdown for every company in a single batch.

const MAX_BREAKDOWN_CAMPAIGNS = 60;
const BREAKDOWN_PAGES = 4; // 2,000 companies per slice
const CONCURRENCY = 4;
const LOOKBACK_DAYS: Record<string, number> = {
  LAST_7_DAYS: 7, LAST_30_DAYS: 30, LAST_60_DAYS: 60, LAST_90_DAYS: 90, LAST_180_DAYS: 180, LAST_365_DAYS: 365,
};
export const BREAKDOWN_SENIORITIES = ['3', '4', '5', '6', '7', '8', '9', '10'];

export { companyKey };

// format/type feed the scorecard's activity grouping (thought leadership, CTV, message ads…).
export type BreakdownCampaign = { id: string; name: string; status: string; objectiveType: string; format: string; type: string; ctv: boolean };

export type BreakdownRow = {
  // campaign id, seniority id or job function
  slice: string;
  engagementLevel: string;
  paidImpressions: number;
  paidClicks: number;
  paidEngagements: number;
  paidLeads: number;
  paidQualifiedLeads: number;
  conversions: number;
  organicImpressions: number;
  organicEngagements: number;
};

const toRow = (slice: string, c: AccountIntelCompany): BreakdownRow => ({
  slice,
  engagementLevel: c.engagementLevel,
  paidImpressions: c.paidImpressions,
  paidClicks: c.paidClicks,
  paidEngagements: c.paidEngagements,
  paidLeads: c.paidLeads,
  paidQualifiedLeads: c.paidQualifiedLeads,
  conversions: c.conversions,
  organicImpressions: c.organicImpressions,
  organicEngagements: c.organicEngagements,
});

async function pool<T, R>(items: T[], n: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

// Runs one Account Intel query per slice and pivots to company → rows.
// A provisioning/role/scope 403 aborts (every slice would fail the same way);
// other per-slice failures are counted and the rest still returns.
async function pivotSlices(
  accessToken: string, accountId: string,
  slices: { slice: string; filterCriteria: string }[],
  fetchImpl: typeof fetch,
) {
  const byCompany: Record<string, BreakdownRow[]> = {};
  const sliceCompanies: Record<string, number> = {};
  const failed: { slice: string; error: string }[] = [];
  let truncated = false;
  await pool(slices, CONCURRENCY, async ({ slice, filterCriteria }) => {
    try {
      const r = await fetchPages(accessToken, accountId, filterCriteria, false, fetchImpl, BREAKDOWN_PAGES);
      truncated ||= r.truncated;
      sliceCompanies[slice] = r.companies.length;
      for (const c of r.companies) (byCompany[companyKey(c)] ||= []).push(toRow(slice, c));
    } catch (e) {
      const err = e as AccountIntelError;
      if (['not_provisioned', 'no_account_role', 'no_reporting_scope', 'token_invalid'].includes(err?.kind)) throw e;
      failed.push({ slice, error: String(err?.message || e) });
    }
  });
  return { byCompany, sliceCompanies, failed, truncated };
}

export function selectBreakdownCampaigns(elements: any[], lookbackWindow: string, now = Date.now()): { campaigns: BreakdownCampaign[]; skipped: number } {
  const windowStart = now - (LOOKBACK_DAYS[lookbackWindow] ?? 90) * 24 * 60 * 60 * 1000;
  const eligible = elements.filter((c) => {
    const status = String(c?.status || '').toUpperCase();
    if (status === 'DRAFT' || status === 'PENDING_DELETION' || status === 'REMOVED') return false;
    const start = c?.runSchedule?.start;
    const end = c?.runSchedule?.end;
    if (typeof start === 'number' && start > now) return false;
    if (typeof end === 'number' && end < windowStart) return false;
    return true;
  });
  // Active first, then the most recently started.
  const rank = (s: string) => (s === 'ACTIVE' ? 0 : s === 'PAUSED' ? 1 : 2);
  eligible.sort((a, b) => rank(String(a.status).toUpperCase()) - rank(String(b.status).toUpperCase())
    || (b?.runSchedule?.start || 0) - (a?.runSchedule?.start || 0));
  const campaigns = eligible.slice(0, MAX_BREAKDOWN_CAMPAIGNS).map((c) => ({
    id: String(c.id ?? String(c.$URN || '').split(':').pop()),
    name: String(c.name || `Campaign ${c.id}`),
    status: String(c.status || 'UNKNOWN').toUpperCase(),
    objectiveType: String(c.objectiveType || 'UNCLASSIFIED').toUpperCase(),
    format: String(c.format || '').toUpperCase(),
    type: String(c.type || '').toUpperCase(),
    // No documented CTV field to rely on; take any true top-level flag naming it.
    ctv: Object.entries(c || {}).some(([k, v]) => v === true && /television|ctv/i.test(k)),
  }));
  return { campaigns, skipped: elements.length - campaigns.length };
}

async function listCampaigns(accessToken: string, accountId: string, fetchImpl: typeof fetch) {
  const all: any[] = [];
  for (let start = 0, i = 0; i < 20; i++) {
    const res = await fetchImpl(`https://api.linkedin.com/rest/adAccounts/${accountId}/adCampaigns?q=search&sortOrder=DESCENDING&count=100&start=${start}`, {
      headers: { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': ACCOUNT_INTEL_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
    });
    if (!res.ok) throw new AccountIntelError(`Could not list campaigns (${res.status})`, res.status, 'api_error', await res.text());
    const data = await res.json();
    const els: any[] = Array.isArray(data?.elements) ? data.elements : [];
    all.push(...els);
    if (els.length < 100) break;
    start += els.length;
  }
  return all;
}

// Spend per campaign over the lookback (Ad Analytics), for cost per engaged company.
// Never fails the breakdown: on error the campaigns carry spend: null and meta.spendError.
async function campaignSpend(accessToken: string, accountId: string, lookbackWindow: string, fetchImpl: typeof fetch, now: number) {
  const dateRange = { start: ymd(new Date(now - (LOOKBACK_DAYS[lookbackWindow] ?? 90) * 86400000)), end: ymd(new Date(now)) };
  const rows = await analyticsRows(accessToken, (s) => analyticsUrl(dateRange, 'CAMPAIGN', `accounts[0]=urn:li:sponsoredAccount:${accountId}`, 'pivotValue,costInLocalCurrency,impressions', s), fetchImpl);
  const spend: Record<string, number> = {};
  for (const r of rows) {
    const id = String(r?.pivotValue || '').match(/sponsoredCampaign:(\d+)/)?.[1];
    if (id) spend[id] = (spend[id] || 0) + (Number(r?.costInLocalCurrency) || 0);
  }
  return spend;
}

export async function fetchCampaignBreakdown(accessToken: string, q: { accountId: string; lookbackWindow?: string }, fetchImpl: typeof fetch = fetch, now = Date.now()) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  if (!accountId) throw new AccountIntelError('accountId is required', 400, 'bad_request');
  const lookbackWindow = q.lookbackWindow || 'LAST_90_DAYS';
  const started = Date.now();
  const { campaigns, skipped } = selectBreakdownCampaigns(await listCampaigns(accessToken, accountId, fetchImpl), lookbackWindow, now);
  const slices = campaigns.map((c) => ({ slice: c.id, filterCriteria: buildFilterCriteria({ accountId, lookbackWindow, campaignId: c.id }) }));
  const [r, spend] = await Promise.all([
    pivotSlices(accessToken, accountId, slices, fetchImpl),
    campaignSpend(accessToken, accountId, lookbackWindow, fetchImpl, now).then(
      (bySpend) => ({ bySpend, error: null as string | null }),
      (e) => ({ bySpend: null, error: String((e as Error)?.message || e) }),
    ),
  ]);
  const selected = new Set(campaigns.map((c) => c.id));
  const outside = spend.bySpend ? Object.entries(spend.bySpend).filter(([id, v]) => !selected.has(id) && v > 0) : [];
  return {
    byCompany: r.byCompany,
    campaigns: campaigns.map((c) => ({ ...c, companies: r.sliceCompanies[c.id] ?? 0, spend: spend.bySpend ? spend.bySpend[c.id] ?? 0 : null })),
    meta: {
      version: ACCOUNT_INTEL_VERSION, accountId, lookbackWindow,
      campaignsQueried: campaigns.length, campaignsSkipped: skipped,
      failed: r.failed, truncated: r.truncated, durationMs: Date.now() - started,
      spendError: spend.error,
      // Spend on campaigns outside the ≤60 analysed, so the scorecard doesn't pass for the whole account.
      spendOutside: { campaigns: outside.length, spend: outside.reduce((t, [, v]) => t + v, 0) },
    },
  };
}

export type SeniorityMetrics = { seniority: string; impressions: number; clicks: number; spend: number; leads: number; conversions: number };

// Member seniority per campaign from Ad Analytics, for the scorecard's seniority view.
// Company Intelligence can't combine a campaign filter with seniority, so these are
// members, not companies. Per campaign × seniority, LinkedIn drops slices under its
// privacy threshold, so rows can sum to less than the campaign total.
export async function fetchCampaignSeniority(
  accessToken: string,
  q: { accountId: string; lookbackWindow?: string; campaignIds: string[] },
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  if (!accountId) throw new AccountIntelError('accountId is required', 400, 'bad_request');
  const ids = [...new Set((Array.isArray(q.campaignIds) ? q.campaignIds : []).map((id) => String(id).replace(/\D/g, '')).filter(Boolean))].slice(0, MAX_BREAKDOWN_CAMPAIGNS);
  if (!ids.length) throw new AccountIntelError('campaignIds must be a non-empty array', 400, 'bad_request');
  const lookbackWindow = q.lookbackWindow || 'LAST_90_DAYS';
  const dateRange = { start: ymd(new Date(now - (LOOKBACK_DAYS[lookbackWindow] ?? 90) * 86400000)), end: ymd(new Date(now)) };
  const started = Date.now();
  const bySeniority: Record<string, SeniorityMetrics[]> = {};
  const failed: { slice: string; error: string }[] = [];
  await pool(ids, CONCURRENCY, async (id) => {
    try {
      const rows = await analyticsRows(accessToken, (s) => analyticsUrl(dateRange, 'MEMBER_SENIORITY', `campaigns[0]=${encodeURIComponent(`urn:li:sponsoredCampaign:${id}`)}`,
        'pivotValue,impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions', s), fetchImpl);
      bySeniority[id] = rows.map((r) => ({
        seniority: String(r?.pivotValue || '').split(':').pop() || '',
        impressions: Number(r?.impressions) || 0, clicks: Number(r?.clicks) || 0,
        spend: Number(r?.costInLocalCurrency) || 0, leads: Number(r?.oneClickLeads) || 0,
        conversions: Number(r?.externalWebsiteConversions) || 0,
      })).filter((r) => r.seniority);
    } catch (e) {
      // A dead token fails every slice the same way; say so once.
      if ((e as AccountIntelError)?.kind === 'token_invalid') throw e;
      failed.push({ slice: id, error: String((e as Error)?.message || e) });
    }
  });
  return { bySeniority, meta: { accountId, lookbackWindow, campaignsQueried: ids.length, failed, durationMs: Date.now() - started } };
}

export type TitleMetrics = { titleId: string; impressions: number; clicks: number; spend: number; leads: number; conversions: number };

// Member job titles per campaign; uses the same bounded analytics reads as seniority.
export async function fetchCampaignTitle(
  accessToken: string,
  q: { accountId: string; lookbackWindow?: string; campaignIds: string[]; from?: string; to?: string },
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  if (!accountId) throw new AccountIntelError('accountId is required', 400, 'bad_request');
  const ids = [...new Set((Array.isArray(q.campaignIds) ? q.campaignIds : []).map((id) => String(id).replace(/\D/g, '')).filter(Boolean))].slice(0, MAX_BREAKDOWN_CAMPAIGNS);
  if (!ids.length) throw new AccountIntelError('campaignIds must be a non-empty array', 400, 'bad_request');
  const lookbackWindow = q.lookbackWindow || 'LAST_90_DAYS';
  let start = new Date(now - (LOOKBACK_DAYS[lookbackWindow] ?? 90) * 86400000);
  let end = new Date(now);
  if (q.from !== undefined && q.to !== undefined) {
    const parseDate = (value: string) => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new AccountIntelError('from/to must be YYYY-MM-DD dates', 400, 'bad_request');
      const date = new Date(`${value}T00:00:00Z`);
      if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new AccountIntelError('from/to must be valid YYYY-MM-DD dates', 400, 'bad_request');
      return date;
    };
    start = parseDate(q.from);
    end = parseDate(q.to);
    if (start > end) throw new AccountIntelError('from must not be after to', 400, 'bad_request');
  }
  const dateRange = { start: ymd(start), end: ymd(end) };
  const started = Date.now();
  const byTitle: Record<string, TitleMetrics[]> = {};
  const failed: { slice: string; error: string }[] = [];
  await pool(ids, CONCURRENCY, async (id) => {
    try {
      const rows = await analyticsRows(accessToken, (s) => analyticsUrl(dateRange, 'MEMBER_JOB_TITLE', `campaigns[0]=${encodeURIComponent(`urn:li:sponsoredCampaign:${id}`)}`,
        'pivotValue,impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions', s), fetchImpl);
      byTitle[id] = rows.map((r) => ({
        titleId: String(r?.pivotValue || '').match(/^urn:li:title:(\d+)$/)?.[1] || '',
        impressions: Number(r?.impressions) || 0, clicks: Number(r?.clicks) || 0,
        spend: Number(r?.costInLocalCurrency) || 0, leads: Number(r?.oneClickLeads) || 0,
        conversions: Number(r?.externalWebsiteConversions) || 0,
      })).filter((r) => r.titleId);
    } catch (e) {
      if ((e as AccountIntelError)?.kind === 'token_invalid') throw e;
      failed.push({ slice: id, error: String((e as Error)?.message || e) });
    }
  });
  return { byTitle, meta: { accountId, from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10), lookbackWindow, campaignsQueried: ids.length, failed, durationMs: Date.now() - started } };
}

export async function fetchAudienceBreakdown(accessToken: string, q: { accountId: string }, fetchImpl: typeof fetch = fetch) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  if (!accountId) throw new AccountIntelError('accountId is required', 400, 'bad_request');
  const started = Date.now();
  const slices = [
    ...BREAKDOWN_SENIORITIES.map((s) => ({ slice: `sen:${s}`, filterCriteria: buildFilterCriteria({ accountId, seniority: s }) })),
    ...JOB_FUNCTIONS.map((f) => ({ slice: `fn:${f}`, filterCriteria: buildFilterCriteria({ accountId, jobFunction: f }) })),
  ];
  const r = await pivotSlices(accessToken, accountId, slices, fetchImpl);
  return {
    byCompany: r.byCompany,
    meta: {
      version: ACCOUNT_INTEL_VERSION, accountId, lookbackWindow: 'LAST_90_DAYS',
      slices: slices.length, sliceCompanies: r.sliceCompanies,
      failed: r.failed, truncated: r.truncated, durationMs: Date.now() - started,
    },
  };
}

// ---- Creative drill-down (Ad Analytics, not Account Intel) -------------------
// Account Intel has no creative filter, so the campaign → creative level comes
// from adAnalyticsV2: a CREATIVE pivot finds the campaign's creatives that served
// in the window, then one MEMBER_COMPANY query per creative. Companies come back
// as organization URNs, resolved to vanity name / website / name so the client
// can match them to Account Intel rows (which carry no URN).

const MAX_BREAKDOWN_CREATIVES = 25;
const ANALYTICS_PAGE = 10000;

export type CreativeMetrics = {
  creativeId: string;
  impressions: number;
  clicks: number;
  engagements: number;
  leads: number;
  conversions: number;
  spend: number;
};

export type CreativeCompany = { orgUrn: string; name: string; vanityName: string; website: string; creatives: CreativeMetrics[] };

const ymd = (d: Date) => ({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() });

function analyticsUrl(dateRange: { start: ReturnType<typeof ymd>; end: ReturnType<typeof ymd> }, pivot: string, filter: string, fields: string, start = 0) {
  const qp = new URLSearchParams({
    q: 'analytics', timeGranularity: 'ALL', pivot,
    'dateRange.start.day': String(dateRange.start.day), 'dateRange.start.month': String(dateRange.start.month), 'dateRange.start.year': String(dateRange.start.year),
    'dateRange.end.day': String(dateRange.end.day), 'dateRange.end.month': String(dateRange.end.month), 'dateRange.end.year': String(dateRange.end.year),
    fields, count: String(ANALYTICS_PAGE), start: String(start),
  });
  return `https://api.linkedin.com/v2/adAnalyticsV2?${qp.toString()}&${filter}`;
}

// Continues only on a completely full page — paging.total lies for pivots (CLAUDE.md).
async function analyticsRows(accessToken: string, url: (start: number) => string, fetchImpl: typeof fetch) {
  const rows: any[] = [];
  for (let start = 0, i = 0; i < 5; i++) {
    const res = await fetchImpl(url(start), { headers: { 'Authorization': `Bearer ${accessToken}` } });
    if (res.status === 401) throw new AccountIntelError('LinkedIn token is invalid or expired — reconnect LinkedIn.', 401, 'token_invalid');
    if (!res.ok) throw new AccountIntelError(`Ad Analytics request failed (${res.status})`, res.status, res.status === 429 ? 'rate_limited' : 'api_error', await res.text());
    const els: any[] = (await res.json())?.elements || [];
    rows.push(...els);
    if (els.length < ANALYTICS_PAGE) break;
    start += els.length;
  }
  return rows;
}

async function creativeNames(accessToken: string, accountId: string, campaignId: string, fetchImpl: typeof fetch) {
  const names: Record<string, { name: string; status: string }> = {};
  try {
    const campaigns = `List(${encodeURIComponent(`urn:li:sponsoredCampaign:${campaignId}`)})`;
    const res = await fetchImpl(`https://api.linkedin.com/rest/adAccounts/${accountId}/creatives?q=criteria&campaigns=${campaigns}&count=100`, {
      headers: { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': ACCOUNT_INTEL_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
    });
    if (!res.ok) return names;
    for (const el of (await res.json())?.elements || []) {
      const id = String(el?.id || '').split(':').pop();
      if (id) names[id] = { name: String(el?.name || ''), status: String(el?.intendedStatus || '').toUpperCase() };
    }
  } catch {
    // Names are cosmetic; rows fall back to "Creative <id>".
  }
  return names;
}

async function resolveOrgs(accessToken: string, orgIds: string[], fetchImpl: typeof fetch) {
  const out: Record<string, { name: string; vanityName: string; website: string }> = {};
  for (let i = 0; i < orgIds.length; i += 50) {
    const ids = orgIds.slice(i, i + 50).map((id, n) => `ids[${n}]=${id}`).join('&');
    try {
      const res = await fetchImpl(`https://api.linkedin.com/v2/organizationsLookup?${ids}&projection=(results*(id,localizedName,localizedWebsite,vanityName))`, {
        headers: { 'Authorization': `Bearer ${accessToken}` },
      });
      if (!res.ok) continue;
      for (const [id, org] of Object.entries<any>((await res.json())?.results || {})) {
        out[id] = { name: String(org?.localizedName || ''), vanityName: String(org?.vanityName || ''), website: String(org?.localizedWebsite || '') };
      }
    } catch {
      // Unresolved orgs simply can't be matched.
    }
  }
  return out;
}

export async function fetchCreativeBreakdown(
  accessToken: string, q: { accountId: string; campaignId: string; lookbackWindow?: string },
  fetchImpl: typeof fetch = fetch, now = Date.now(),
) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  const campaignId = String(q.campaignId || '').replace(/\D/g, '');
  if (!accountId || !campaignId) throw new AccountIntelError('accountId and campaignId are required', 400, 'bad_request');
  const lookbackWindow = q.lookbackWindow || 'LAST_90_DAYS';
  const started = Date.now();
  const dateRange = { start: ymd(new Date(now - (LOOKBACK_DAYS[lookbackWindow] ?? 90) * 86400000)), end: ymd(new Date(now)) };

  const [served, names] = await Promise.all([
    analyticsRows(accessToken, (s) => analyticsUrl(dateRange, 'CREATIVE', `campaigns[0]=urn:li:sponsoredCampaign:${campaignId}`, 'pivotValue,impressions', s), fetchImpl),
    creativeNames(accessToken, accountId, campaignId, fetchImpl),
  ]);
  const ranked = served
    .map((r) => ({ id: String(r?.pivotValue || '').split(':').pop() || '', impressions: Number(r?.impressions) || 0 }))
    .filter((r) => r.id && r.impressions > 0)
    .sort((a, b) => b.impressions - a.impressions);
  const queried = ranked.slice(0, MAX_BREAKDOWN_CREATIVES);

  const byOrg: Record<string, CreativeMetrics[]> = {};
  const failed: { slice: string; error: string }[] = [];
  await pool(queried, CONCURRENCY, async ({ id }) => {
    try {
      const rows = await analyticsRows(accessToken, (s) => analyticsUrl(dateRange, 'MEMBER_COMPANY', `creatives[0]=urn:li:sponsoredCreative:${id}`,
        'pivotValue,impressions,clicks,totalEngagements,oneClickLeads,externalWebsiteConversions,costInLocalCurrency', s), fetchImpl);
      for (const r of rows) {
        const org = String(r?.pivotValue || '');
        if (!org.startsWith('urn:li:organization:')) continue;
        const m: CreativeMetrics = {
          creativeId: id,
          impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0, engagements: Number(r.totalEngagements) || 0,
          leads: Number(r.oneClickLeads) || 0, conversions: Number(r.externalWebsiteConversions) || 0,
          spend: Math.round((parseFloat(r.costInLocalCurrency) || 0) * 100) / 100,
        };
        if (m.impressions || m.clicks || m.leads || m.conversions) (byOrg[org] ||= []).push(m);
      }
    } catch (e) {
      const err = e as AccountIntelError;
      if (err?.kind === 'token_invalid') throw e;
      failed.push({ slice: id, error: String(err?.message || e) });
    }
  });

  const orgs = await resolveOrgs(accessToken, Object.keys(byOrg).map((u) => u.split(':').pop()!), fetchImpl);
  const companies: CreativeCompany[] = Object.entries(byOrg).map(([orgUrn, creatives]) => {
    const o = orgs[orgUrn.split(':').pop()!] ?? { name: '', vanityName: '', website: '' };
    return { orgUrn, ...o, creatives };
  });

  return {
    companies,
    creatives: queried.map((c) => ({
      id: c.id, impressions: c.impressions,
      name: names[c.id]?.name || `Creative ${c.id}`, status: names[c.id]?.status || '',
    })),
    meta: {
      accountId, campaignId, lookbackWindow, source: 'adAnalytics',
      creativesQueried: queried.length, creativesSkipped: ranked.length - queried.length,
      failed, durationMs: Date.now() - started,
    },
  };
}

// ---- Company Journey ----------------------------------------------------------
// Account Intel has no time granularity, only nested lookback windows. Querying
// all six windows once (every company per call) lets the client difference them
// into non-overlapping buckets (0–7d, 8–30d, …) — the only time view of organic.
// Daily paid data for one company comes from Ad Analytics' statistics finder.

const WINDOW_ORDER = ['LAST_7_DAYS', 'LAST_30_DAYS', 'LAST_60_DAYS', 'LAST_90_DAYS', 'LAST_180_DAYS', 'LAST_365_DAYS'];

export type WindowRow = {
  window: string;
  engagementLevel: string;
  paidImpressions: number;
  paidClicks: number;
  paidEngagements: number;
  paidLeads: number;
  paidQualifiedLeads: number;
  conversions: number;
  paidVideoViews: number;
  organicImpressions: number;
  organicEngagements: number;
};

export async function fetchWindowSeries(accessToken: string, q: { accountId: string }, fetchImpl: typeof fetch = fetch) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  if (!accountId) throw new AccountIntelError('accountId is required', 400, 'bad_request');
  const started = Date.now();
  const byCompany: Record<string, WindowRow[]> = {};
  let companies: AccountIntelCompany[] = [];
  let truncated = false;
  // Every window must succeed — a missing one would make the differenced buckets wrong.
  await pool(WINDOW_ORDER, CONCURRENCY, async (window) => {
    const r = await fetchPages(accessToken, accountId, buildFilterCriteria({ accountId, lookbackWindow: window }), false, fetchImpl);
    truncated ||= r.truncated;
    if (window === 'LAST_365_DAYS') companies = r.companies;
    for (const c of r.companies) {
      (byCompany[companyKey(c)] ||= []).push({
        window, engagementLevel: c.engagementLevel,
        paidImpressions: c.paidImpressions, paidClicks: c.paidClicks, paidEngagements: c.paidEngagements,
        paidLeads: c.paidLeads, paidQualifiedLeads: c.paidQualifiedLeads, conversions: c.conversions,
        paidVideoViews: c.paidVideoViews, organicImpressions: c.organicImpressions, organicEngagements: c.organicEngagements,
      });
    }
  });
  return {
    companies: companies.sort((a, b) => b.paidImpressions + b.organicImpressions - a.paidImpressions - a.organicImpressions),
    byCompany,
    meta: { version: ACCOUNT_INTEL_VERSION, accountId, windows: WINDOW_ORDER, truncated, durationMs: Date.now() - started },
  };
}

const STATS_LIMIT = 15000; // statistics finder: max elements, no pagination
const MAX_DAILY_CALLS = 40;
const V2_DAILY_LIMIT = 10000; // v2 analytics finder page size
const DAY_MS = 86400000;

export type DailyRow = {
  date: string;
  campaignId: string | null;
  impressions: number;
  clicks: number;
  engagements: number;
  leads: number;
  conversions: number;
  videoViews: number;
  spend: number;
};

const restDate = (t: number) => { const d = ymd(new Date(t)); return `(year:${d.year},month:${d.month},day:${d.day})`; };
const isoDay = (d: any) => `${d?.year}-${String(d?.month).padStart(2, '0')}-${String(d?.day).padStart(2, '0')}`;

const hostOf = (url: string) => url.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
const normName = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, '');
// "Acme, Inc." and "ACME Ltd" are both "acme" for the looser name tier.
const LEGAL_SUFFIX = /\b(inc|incorporated|llc|ltd|limited|plc|gmbh|ag|sa|sas|srl|bv|nv|oy|ab|as|co|corp|corporation|company|group|holdings?)\b\.?/g;
const coreName = (n: string) => normName(n.toLowerCase().replace(LEGAL_SUFFIX, ' '));
const sameSite = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
const MAX_MATCH_ORGS = 1000;

// Account Intel rows carry no URN. Try the cheap routes first (numeric page URL,
// vanity-name finders — unverified for this app's token), then fall back to what
// is known to work: the account's engaged orgs from Ad Analytics, resolved with
// organizationsLookup and matched by vanity name, website host, then name.
async function resolveOrgId(
  accessToken: string, accountId: string, company: { companyPageUrl: string; companyWebsite?: string; companyName?: string },
  dateRange: string, fetchImpl: typeof fetch,
): Promise<{ id: string; via: string; name?: string } | null> {
  const slug = company.companyPageUrl.match(/\/company\/([^/?#]+)/)?.[1]?.toLowerCase() || '';
  if (/^\d+$/.test(slug)) return { id: slug, via: 'page_url' };

  const unauthorized = () => new AccountIntelError('LinkedIn token is invalid or expired — reconnect LinkedIn.', 401, 'token_invalid');
  if (slug) {
    const finders: [string, Record<string, string>][] = [
      [`https://api.linkedin.com/rest/organizations?q=vanityName&vanityName=${encodeURIComponent(slug)}`, { 'LinkedIn-Version': ACCOUNT_INTEL_VERSION, 'X-Restli-Protocol-Version': '2.0.0' }],
      [`https://api.linkedin.com/v2/organizations?q=vanityName&vanityName=${encodeURIComponent(slug)}`, {}],
    ];
    for (const [url, headers] of finders) {
      try {
        const res = await fetchImpl(url, { headers: { 'Authorization': `Bearer ${accessToken}`, ...headers } });
        if (res.status === 401) throw unauthorized();
        if (!res.ok) continue;
        const id = (await res.json())?.elements?.[0]?.id;
        if (id) return { id: String(id).split(':').pop()!, via: 'vanity_finder' };
      } catch (e) {
        if ((e as AccountIntelError)?.kind === 'token_invalid') throw e;
      }
    }
  }

  const site = company.companyWebsite ? hostOf(company.companyWebsite) : '';
  const name = company.companyName ? normName(company.companyName) : '';
  const core = company.companyName ? coreName(company.companyName) : '';
  const account = `List(${encodeURIComponent(`urn:li:sponsoredAccount:${accountId}`)})`;
  const res = await fetchImpl(`https://api.linkedin.com/rest/adAnalytics?q=analytics&pivot=MEMBER_COMPANY&timeGranularity=ALL&dateRange=${dateRange}&accounts=${account}&fields=pivotValues,impressions`, {
    headers: { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': ACCOUNT_INTEL_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
  });
  if (res.status === 401) throw unauthorized();
  if (!res.ok) return null;
  const ids = ((await res.json())?.elements || [])
    .map((el: any) => ({ id: String((el?.pivotValues || [])[0] || '').split(':').pop() || '', impressions: num(el?.impressions) }))
    .filter((o: { id: string }) => /^\d+$/.test(o.id))
    .sort((a: { impressions: number }, b: { impressions: number }) => b.impressions - a.impressions)
    .slice(0, MAX_MATCH_ORGS)
    .map((o: { id: string }) => o.id);

  // Four lookups at a time, stopping at the first batch that contains a match.
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += 50) batches.push(ids.slice(i, i + 50));
  for (let i = 0; i < batches.length; i += 4) {
    const results = await Promise.all(batches.slice(i, i + 4).map(async (batch) => {
      const q = batch.map((id, n) => `ids[${n}]=${id}`).join('&');
      try {
        const r = await fetchImpl(`https://api.linkedin.com/v2/organizationsLookup?${q}&projection=(results*(id,localizedName,localizedWebsite,vanityName))`, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
        });
        return r.ok ? Object.entries<any>((await r.json())?.results || {}) : [];
      } catch {
        return [];
      }
    }));
    const orgs = results.flat();
    const hit = (slug && orgs.find(([, o]) => String(o?.vanityName || '').toLowerCase() === slug))
      || (site && orgs.find(([, o]) => o?.localizedWebsite && hostOf(String(o.localizedWebsite)) === site))
      || (name && orgs.find(([, o]) => normName(String(o?.localizedName || '')) === name))
      || (site && orgs.find(([, o]) => o?.localizedWebsite && sameSite(hostOf(String(o.localizedWebsite)), site)))
      || (core.length >= 3 && orgs.find(([, o]) => coreName(String(o?.localizedName || '')) === core));
    if (hit) return { id: String(hit[0]), via: 'engaged_orgs', name: String(hit[1]?.localizedName || '') || undefined };
  }
  return null;
}

const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'gmx.de', 'web.de', 'mail.ru', 'yandex.ru', 'qq.com', '163.com']);

/**
 * Lead ad journey: match a lead's company to an org the account's ads reached in
 * [from, to], by work-email domain (vs the org's website) and company name. A
 * match means the company had paid activity in the window; no match means it
 * had none we can attribute (or the lead's details don't identify it).
 */
export async function resolveLeadOrg(
  accessToken: string, q: { accountId: string; companyName?: string; email?: string; from: string; to: string },
  fetchImpl: typeof fetch = fetch,
) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  const parse = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const domain = String(q.email || '').toLowerCase().split('@')[1]?.trim() || '';
  const companyWebsite = domain && !FREE_MAIL.has(domain) ? domain : '';
  if (!accountId || (!companyWebsite && !q.companyName)) return null;
  return resolveOrgId(accessToken, accountId, { companyPageUrl: '', companyWebsite, companyName: q.companyName }, `(start:${restDate(parse(q.from))},end:${restDate(parse(q.to))})`, fetchImpl);
}

export async function fetchCompanyDaily(
  accessToken: string, q: { accountId: string; lookbackWindow?: string; companyPageUrl: string; companyWebsite?: string; companyName?: string },
  fetchImpl: typeof fetch = fetch, now = Date.now(),
) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  if (!accountId || !q.companyPageUrl) throw new AccountIntelError('accountId and companyPageUrl are required', 400, 'bad_request');
  const lookbackWindow = q.lookbackWindow || 'LAST_90_DAYS';
  const started = Date.now();

  const days = LOOKBACK_DAYS[lookbackWindow] ?? 90;
  const rangeFrom = now - (days - 1) * DAY_MS;
  const org = await resolveOrgId(accessToken, accountId, q, `(start:${restDate(rangeFrom)},end:${restDate(now)})`, fetchImpl);
  if (!org) throw new AccountIntelError('Could not match this company to a LinkedIn organization among the companies your ads reached in this time frame, so daily paid data is unavailable.', 404, 'org_unresolved');
  const orgUrn = `urn:li:organization:${org.id}`;

  const [daily, campaignList] = await Promise.all([
    collectDaily(accessToken, accountId, [[rangeFrom, now]], (id) => id === org.id, fetchImpl, MAX_DAILY_CALLS, 1),
    listCampaigns(accessToken, accountId, fetchImpl).catch(() => [] as any[]),
  ]);
  const rows: DailyRow[] = daily.rows.map(({ orgId: _, ...r }) => r);

  return {
    rows: rows.sort((a, b) => a.date.localeCompare(b.date)),
    campaigns: usedCampaigns(campaignList, rows),
    meta: { accountId, lookbackWindow, orgUrn, resolvedVia: org.via, campaignSplit: daily.campaignSplit, calls: daily.calls, truncated: daily.truncated, durationMs: Date.now() - started },
  };
}

const MAX_TOUCH_ORGS = 1000;
const MAX_TOUCH_CALLS = 80;
const TOUCH_CHUNK_DAYS = 31;
const RETENTION_DAYS = 730;

/**
 * Influence Matcher: daily paid touches for a set of organizations (by numeric
 * id, from the demographic MEMBER_COMPANY pivot) over an explicit date range,
 * so deals can be aligned on their own dates. Same account-wide statistics
 * query as fetchCompanyDaily, cut into month chunks run four at a time.
 */
function touchRange(q: { accountId: string; orgIds: unknown; from: string; to: string }, now: number) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  const ids = Array.isArray(q.orgIds) ? [...new Set(q.orgIds.map((v) => String(v).split(':').pop()!.replace(/\D/g, '')).filter(Boolean))] : [];
  const parse = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? Date.parse(`${d}T00:00:00Z`) : NaN);
  let from = parse(q.from);
  let to = parse(q.to);
  if (!accountId || !ids.length || Number.isNaN(from) || Number.isNaN(to)) throw new AccountIntelError('accountId, orgIds and from/to (YYYY-MM-DD) are required', 400, 'bad_request');
  if (ids.length > MAX_TOUCH_ORGS) throw new AccountIntelError(`At most ${MAX_TOUCH_ORGS} companies per request`, 400, 'bad_request');
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  // Ad Analytics keeps two years of data.
  const clampedFrom = from < today - (RETENTION_DAYS - 1) * DAY_MS;
  from = Math.max(from, today - (RETENTION_DAYS - 1) * DAY_MS);
  to = Math.min(to, today);
  if (from > to) throw new AccountIntelError('The date range is outside the two years LinkedIn keeps.', 400, 'bad_request');
  return { accountId, ids, from, to, clampedFrom };
}

export async function fetchCompanyTouches(
  accessToken: string, q: { accountId: string; orgIds: unknown; from: string; to: string },
  fetchImpl: typeof fetch = fetch, now = Date.now(),
) {
  const { accountId, ids, from, to, clampedFrom } = touchRange(q, now);
  const started = Date.now();

  const chunks: [number, number][] = [];
  for (let t = from; t <= to; t += TOUCH_CHUNK_DAYS * DAY_MS) chunks.push([t, Math.min(to, t + (TOUCH_CHUNK_DAYS - 1) * DAY_MS)]);
  const wanted = new Set(ids);
  const [daily, campaignList] = await Promise.all([
    collectDaily(accessToken, accountId, chunks, (id) => wanted.has(id), fetchImpl, MAX_TOUCH_CALLS, CONCURRENCY),
    listCampaigns(accessToken, accountId, fetchImpl).catch(() => [] as any[]),
  ]);

  return {
    rows: daily.rows.sort((a, b) => a.date.localeCompare(b.date)),
    campaigns: usedCampaigns(campaignList, daily.rows),
    meta: {
      accountId, from: isoDay(ymd(new Date(from))), to: isoDay(ymd(new Date(to))), clampedFrom,
      orgsRequested: ids.length, orgsTouched: new Set(daily.rows.map((r) => r.orgId)).size,
      campaignSplit: daily.campaignSplit, calls: daily.calls, truncated: daily.truncated, failedRanges: daily.failedRanges, durationMs: Date.now() - started,
    },
  };
}

export type AdSegment = { id: string; name: string; campaigns: number; activeCampaigns: number };

/**
 * Matched audiences (ad segments) for the Account Intel `adSegments` filter: every
 * `urn:li:adSegment` included in a campaign's targeting, plus API-created DMP segments,
 * named via adTargetingEntities (falling back to the DMP name, then the id).
 */
export async function fetchAdSegments(accessToken: string, q: { accountId: string }, fetchImpl: typeof fetch = fetch) {
  const accountId = String(q.accountId || '').replace(/\D/g, '');
  if (!accountId) throw new AccountIntelError('accountId is required', 400, 'bad_request');
  const segs = new Map<string, AdSegment>();
  const get = (id: string) => {
    let s = segs.get(id);
    if (!s) segs.set(id, s = { id, name: '', campaigns: 0, activeCampaigns: 0 });
    return s;
  };
  const headers = { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': ACCOUNT_INTEL_VERSION, 'X-Restli-Protocol-Version': '2.0.0' };

  const [campaignList, dmp] = await Promise.all([
    listCampaigns(accessToken, accountId, fetchImpl),
    fetchImpl(`https://api.linkedin.com/v2/dmpSegments?q=account&account=urn:li:sponsoredAccount:${accountId}&count=100`, { headers: { 'Authorization': `Bearer ${accessToken}` } })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  for (const c of campaignList) {
    const status = String(c?.status || '').toUpperCase();
    if (status === 'DRAFT' || status === 'REMOVED' || status === 'PENDING_DELETION') continue;
    const ids = new Set(JSON.stringify(c?.targetingCriteria?.include ?? {}).match(/urn:li:adSegment:\d+/g) || []);
    for (const u of ids) {
      const s = get(u.split(':').pop()!);
      s.campaigns++;
      if (status === 'ACTIVE') s.activeCampaigns++;
    }
  }
  for (const el of dmp?.elements || []) {
    for (const d of el?.destinations || []) {
      const id = String(d?.destinationSegmentId || '').match(/urn:li:adSegment:(\d+)/)?.[1];
      if (id) get(id).name ||= String(el?.name || '');
    }
  }

  const ids = [...segs.keys()];
  for (let i = 0; i < ids.length; i += 30) {
    const list = ids.slice(i, i + 30).map((id) => encodeURIComponent(`urn:li:adSegment:${id}`)).join(',');
    try {
      const r = await fetchImpl(`https://api.linkedin.com/rest/adTargetingEntities?q=urns&urns=List(${list})`, { headers });
      if (r.status === 401) throw new AccountIntelError('LinkedIn token is invalid or expired — reconnect LinkedIn.', 401, 'token_invalid');
      if (!r.ok) continue;
      for (const el of (await r.json())?.elements || []) {
        const id = String(el?.urn || '').match(/urn:li:adSegment:(\d+)/)?.[1];
        const name = el?.name || el?.localizedName;
        if (id && name && segs.has(id)) segs.get(id)!.name = String(name);
      }
    } catch (e) {
      if ((e as AccountIntelError)?.kind === 'token_invalid') throw e;
    }
  }

  const segments = [...segs.values()]
    .map((s) => ({ ...s, name: s.name || `Audience ${s.id}` }))
    .sort((a, b) => b.activeCampaigns - a.activeCampaigns || b.campaigns - a.campaigns || a.name.localeCompare(b.name));
  return { segments };
}

const MAX_SPLIT_CAMPAIGNS = 60;
const MAX_SPLIT_CALLS = 150;
const SPLIT_BUDGET_MS = 110000;

/**
 * Campaign attribution for deal timing when LinkedIn refuses CAMPAIGN × MEMBER_COMPANY
 * in one query: finds the campaigns that served in the range (v2 CAMPAIGN pivot), then
 * runs the single MEMBER_COMPANY daily query per campaign (top 60 by impressions),
 * the way Company Demographics' campaign breakdown does.
 */
export async function fetchTouchCampaigns(
  accessToken: string, q: { accountId: string; orgIds: unknown; from: string; to: string },
  fetchImpl: typeof fetch = fetch, now = Date.now(),
) {
  const { accountId, ids, from, to } = touchRange(q, now);
  const started = Date.now();
  const served = await analyticsRows(accessToken, (start) => analyticsUrl(
    { start: ymd(new Date(from)), end: ymd(new Date(to)) }, 'CAMPAIGN', `accounts[0]=urn:li:sponsoredAccount:${accountId}`, 'pivotValue,impressions', start,
  ), fetchImpl);
  const ranked = served
    .map((el) => ({ id: String(el?.pivotValue || '').split(':').pop() || '', impressions: num(el?.impressions) }))
    .filter((c) => /^\d+$/.test(c.id) && c.impressions > 0)
    .sort((a, b) => b.impressions - a.impressions);
  const chosen = ranked.slice(0, MAX_SPLIT_CAMPAIGNS);

  const wanted = new Set(ids);
  const rows: (DailyRow & { orgId: string })[] = [];
  const failed: { slice: string; error: string }[] = [];
  let calls = 0;
  let truncated = false;
  const [, campaignList] = await Promise.all([
    pool(chosen, CONCURRENCY, async (c) => {
      if (calls >= MAX_SPLIT_CALLS || Date.now() - started > SPLIT_BUDGET_MS) { truncated = true; return; }
      try {
        const d = await collectDaily(accessToken, accountId, [[from, to]], (id) => wanted.has(id), fetchImpl,
          Math.max(1, MAX_SPLIT_CALLS - calls), 1, { mode: 'v2_company', filter: `campaigns[0]=urn:li:sponsoredCampaign:${c.id}` });
        calls += d.calls;
        truncated ||= d.truncated;
        for (const r of d.rows) rows.push({ ...r, campaignId: c.id });
      } catch (e) {
        if ((e as AccountIntelError)?.kind === 'token_invalid') throw e;
        failed.push({ slice: c.id, error: String((e as Error)?.message || e) });
      }
    }),
    listCampaigns(accessToken, accountId, fetchImpl).catch(() => [] as any[]),
  ]);

  return {
    rows: rows.sort((a, b) => a.date.localeCompare(b.date)),
    campaigns: usedCampaigns(campaignList, rows),
    meta: {
      from: isoDay(ymd(new Date(from))), to: isoDay(ymd(new Date(to))),
      campaignsServed: ranked.length, campaignsQueried: chosen.length, failed, calls, truncated, durationMs: Date.now() - started,
    },
  };
}

function usedCampaigns(campaignList: any[], rows: { campaignId: string | null }[]) {
  const used = new Set(rows.map((r) => r.campaignId).filter(Boolean));
  const campaigns: Record<string, { name: string; objectiveType: string; status: string }> = {};
  for (const c of campaignList) {
    const id = String(c?.id ?? '');
    if (used.has(id)) campaigns[id] = { name: String(c.name || `Campaign ${id}`), objectiveType: String(c.objectiveType || 'UNCLASSIFIED').toUpperCase(), status: String(c.status || '').toUpperCase() };
  }
  return campaigns;
}

// Ad Analytics has no member-company filter, so this pulls account-wide
// CAMPAIGN × MEMBER_COMPANY daily rows and keeps the orgs `keep` accepts.
// A full response may be cut at the element limit, so a range is halved until it fits.
async function collectDaily(
  accessToken: string, accountId: string, ranges: [number, number][], keep: (orgId: string) => boolean,
  fetchImpl: typeof fetch, maxCalls: number, concurrency: number,
  opts: { mode?: 'v2_company'; filter?: string } = {},
) {
  const account = `List(${encodeURIComponent(`urn:li:sponsoredAccount:${accountId}`)})`;
  const metrics = 'dateRange,impressions,clicks,totalEngagements,oneClickLeads,externalWebsiteConversions,costInLocalCurrency';
  // Tried in order, stepping down on a 400. The REST statistics finder is undocumented
  // for MEMBER_COMPANY × CAMPAIGN; the last step is the v2 single-pivot daily query
  // get_company_engagement_timeline has always used.
  const modes = ['rest_video', 'rest', 'v2_stats', 'v2_company'] as const;
  let mode = opts.mode ? modes.indexOf(opts.mode) : 0;
  let calls = 0;
  let truncated = false;
  const rows: (DailyRow & { orgId: string })[] = [];
  const limit = () => (modes[mode] === 'v2_company' ? V2_DAILY_LIMIT : STATS_LIMIT);

  const query = async (from: number, to: number) => {
    calls++;
    const m = modes[mode];
    if (m === 'rest_video' || m === 'rest') {
      const fields = `pivotValues,${metrics}${m === 'rest_video' ? ',videoViews' : ''}`;
      return fetchImpl(`https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN,MEMBER_COMPANY)&timeGranularity=DAILY&dateRange=(start:${restDate(from)},end:${restDate(to)})&accounts=${account}&fields=${fields}`, {
        headers: { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': ACCOUNT_INTEL_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
      });
    }
    const a = ymd(new Date(from)), b = ymd(new Date(to));
    const range = `dateRange.start.day=${a.day}&dateRange.start.month=${a.month}&dateRange.start.year=${a.year}&dateRange.end.day=${b.day}&dateRange.end.month=${b.month}&dateRange.end.year=${b.year}`;
    const finder = m === 'v2_stats'
      ? `q=statistics&pivots[0]=CAMPAIGN&pivots[1]=MEMBER_COMPANY&fields=pivotValues,${metrics}`
      : `q=analytics&pivot=MEMBER_COMPANY&fields=pivotValue,${metrics}&count=${V2_DAILY_LIMIT}`;
    return fetchImpl(`https://api.linkedin.com/v2/adAnalyticsV2?${finder}&timeGranularity=DAILY&${range}&accounts[0]=urn:li:sponsoredAccount:${accountId}${opts.filter ? `&${opts.filter}` : ''}`, {
      headers: { 'Authorization': `Bearer ${accessToken}` },
    });
  };

  const failedRanges: { from: string; to: string; error: string }[] = [];

  // `probe` may step down the query shapes; later chunks use the shape it settled on,
  // so one chunk LinkedIn rejects (e.g. too old) is skipped instead of downgrading the rest.
  const collect = async (from: number, to: number, probe = false): Promise<void> => {
    if (calls >= maxCalls) { truncated = true; return; }
    let res = await query(from, to);
    while (probe && res.status === 400 && mode < modes.length - 1) {
      mode++;
      res = await query(from, to);
    }
    if (res.status === 401) throw new AccountIntelError('LinkedIn token is invalid or expired — reconnect LinkedIn.', 401, 'token_invalid');
    if (!res.ok) {
      const text = await res.text();
      const message = `Ad Analytics request failed (${res.status})${linkedInError(text)}`;
      if (probe || res.status !== 400) throw new AccountIntelError(message, res.status, res.status === 429 ? 'rate_limited' : 'api_error', text);
      failedRanges.push({ from: isoDay(ymd(new Date(from))), to: isoDay(ymd(new Date(to))), error: message });
      return;
    }
    const els: any[] = (await res.json())?.elements || [];
    // v2 analytics paging is unreliable for pivots (CLAUDE.md), so a full page is split like a capped response.
    if (els.length >= limit() && to - from >= DAY_MS) {
      const mid = from + Math.floor((to - from) / DAY_MS / 2) * DAY_MS;
      await collect(from, mid);
      await collect(mid + DAY_MS, to);
      return;
    }
    if (els.length >= limit()) truncated = true;
    for (const el of els) {
      const pv: string[] = Array.isArray(el?.pivotValues) ? el.pivotValues : el?.pivotValue ? [el.pivotValue] : [];
      const org = pv.find((v) => v.startsWith('urn:li:organization:'));
      const orgId = org ? org.split(':').pop()! : '';
      if (!orgId || !keep(orgId)) continue;
      const camp = pv.find((v) => v.startsWith('urn:li:sponsoredCampaign:'));
      rows.push({
        orgId,
        date: isoDay(el?.dateRange?.start),
        campaignId: camp ? camp.split(':').pop()! : null,
        impressions: num(el.impressions), clicks: num(el.clicks), engagements: num(el.totalEngagements),
        leads: num(el.oneClickLeads), conversions: num(el.externalWebsiteConversions), videoViews: num(el.videoViews),
        spend: Math.round((parseFloat(el.costInLocalCurrency) || 0) * 100) / 100,
      });
    }
  };

  // Probe with the most recent range — it is always inside LinkedIn's retention.
  const ordered = [...ranges].sort((a, b) => b[0] - a[0]);
  await collect(ordered[0][0], ordered[0][1], true);
  await pool(ordered.slice(1), concurrency, ([from, to]) => collect(from, to));
  return { rows, campaignSplit: modes[mode] !== 'v2_company', calls, truncated, failedRanges };
}

/** LinkedIn's message plus errorDetails.inputErrors (field path + description), for the UI. */
export function linkedInError(text: string) {
  try {
    const body = JSON.parse(text);
    const inputs = (body?.errorDetails?.inputErrors || [])
      .map((e: any) => [e?.input?.inputPath?.fieldPath, e?.description || e?.code].filter(Boolean).join(': '))
      .filter(Boolean);
    const parts = [body?.message, ...inputs].filter(Boolean).map(String);
    return parts.length ? `: ${parts.join(' — ')}` : '';
  } catch {
    return text ? `: ${text.slice(0, 200)}` : '';
  }
}
