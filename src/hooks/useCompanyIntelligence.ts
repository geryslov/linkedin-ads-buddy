import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { supabase } from '@/integrations/supabase/client';

export type LookbackWindow = 'LAST_7_DAYS' | 'LAST_30_DAYS' | 'LAST_60_DAYS' | 'LAST_90_DAYS' | 'LAST_180_DAYS' | 'LAST_365_DAYS';

/** One engaged company, as normalized by `get_company_intelligence` (account-intel.ts). */
export interface CompanyIntelligence {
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
  /** Seniority ids that engaged — only on merged decision-maker runs. */
  seniorities?: string[];
}

export interface CompanyIntelligenceMeta {
  version: string;
  accountId: string;
  lookbackWindow: string;
  filterCriteria: string[];
  /** LinkedIn's paging.total; null when it was not reported. */
  total: number | null;
  fetched: number;
  pages: number;
  truncated: boolean;
  bySeniority?: Record<string, number>;
  durationMs: number;
  /** Set on a continuation chunk: the row it started from. */
  scanStart?: number;
}

/** Progress of the background scan past the first response's row cap. */
export interface TailScan {
  scanned: number;
  total: number;
  running: boolean;
  /** Chunks that failed or came back short; their companies are missing. */
  error: IntelError | null;
}

const SCAN_CONCURRENCY = 3;

/** `all`, `dm` (Director+ merged), `sen:<id>` or `fn:<JOB_FUNCTION>`. */
export type Audience = string;

export interface CompanyIntelligenceQuery {
  lookbackWindow: LookbackWindow;
  campaignId: string | null;
  audience: Audience;
  /** Matched audience (ad segment) id — scopes to companies in that list. */
  segmentId?: string | null;
}

export interface AdSegment {
  id: string;
  name: string;
  campaigns: number;
  activeCampaigns: number;
}

export interface IntelError {
  message: string;
  kind: string;
}

export interface ConnectionCheck {
  ok: boolean;
  at: string;
  meta?: CompanyIntelligenceMeta;
  error?: IntelError;
}

/** One slice of a company's breakdown: a campaign id, `sen:<id>` or `fn:<FUNCTION>`. */
export interface BreakdownRow {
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
}

export interface BreakdownCampaign {
  id: string;
  name: string;
  status: string;
  objectiveType: string;
  /** LinkedIn campaign format/type and a CTV flag; undefined on an older deploy. */
  format?: string;
  type?: string;
  ctv?: boolean;
  companies: number;
  /** Account-currency spend over the lookback; null when the spend query failed, undefined on an older deploy. */
  spend?: number | null;
}

export interface Breakdown {
  /** What it was built for — a stale breakdown is ignored, not shown. */
  key: string;
  byCompany: Record<string, BreakdownRow[]>;
  campaigns?: BreakdownCampaign[];
  meta: { durationMs: number; failed: { slice: string; error: string }[]; truncated: boolean; campaignsQueried?: number; campaignsSkipped?: number; spendError?: string | null; spendOutside?: { campaigns: number; spend: number } };
}

export interface CreativeMetrics {
  creativeId: string;
  impressions: number;
  clicks: number;
  engagements: number;
  leads: number;
  conversions: number;
  spend: number;
}

export interface SeniorityMetrics { seniority: string; impressions: number; clicks: number; spend: number; leads: number; conversions: number }

/** Member seniority per campaign (Ad Analytics) for the scorecard's seniority view. */
export interface CampaignSeniority {
  bySeniority: Record<string, SeniorityMetrics[]>;
  meta: { campaignsQueried: number; failed: { slice: string; error: string }[]; durationMs: number };
}

/** Campaign → creative drill-down. From Ad Analytics, keyed by organization, not Account Intel. */
export interface CreativeBreakdown {
  companies: { orgUrn: string; name: string; vanityName: string; website: string; creatives: CreativeMetrics[] }[];
  creatives: { id: string; name: string; status: string; impressions: number }[];
  meta: { creativesQueried: number; creativesSkipped: number; failed: { slice: string; error: string }[]; durationMs: number };
}

const host = (url: string) => url.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
const normName = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Account Intel rows carry no organization URN, so match an Ad Analytics org by
 * LinkedIn vanity name, then website host, then normalized name.
 */
export function findCreativeCompany(b: CreativeBreakdown, c: Pick<CompanyIntelligence, 'companyPageUrl' | 'companyWebsite' | 'companyName'>) {
  const vanity = c.companyPageUrl.match(/\/company\/([^/?#]+)/)?.[1]?.toLowerCase();
  const site = c.companyWebsite && host(c.companyWebsite);
  const name = normName(c.companyName);
  return (vanity && b.companies.find((o) => o.vanityName.toLowerCase() === vanity))
    || (site && b.companies.find((o) => o.website && host(o.website) === site))
    || (name && b.companies.find((o) => normName(o.name) === name))
    || null;
}

/** Same key the edge pivots on (account-intel.ts `companyKey`). */
export const companyKey = (c: Pick<CompanyIntelligence, 'companyPageUrl' | 'companyWebsite' | 'companyName'>) =>
  c.companyPageUrl || c.companyWebsite || c.companyName;

export const DECISION_MAKER_SENIORITIES = ['6', '7', '8', '9', '10'];

async function readInvokeError(error: unknown): Promise<IntelError> {
  const fallback = { message: error instanceof Error ? error.message : 'The request failed.', kind: 'error' };
  const ctx = (error as { context?: unknown })?.context;
  if (ctx && typeof (ctx as Response).json === 'function') {
    try {
      const body = await (ctx as Response).clone().json();
      if (body?.error) return { message: body.error, kind: body.kind || 'error' };
    } catch {
      /* body was not JSON — fall through */
    }
  }
  return fallback;
}

function toParams(accountId: string, q: CompanyIntelligenceQuery) {
  const params: Record<string, unknown> = { accountId, lookbackWindow: q.lookbackWindow };
  // A matched audience combines with the lookback only (the UI clears the other filters).
  if (q.segmentId) return { ...params, adSegmentIds: [q.segmentId] };
  if (q.audience === 'dm') params.seniorities = DECISION_MAKER_SENIORITIES;
  else if (q.audience.startsWith('sen:')) params.seniority = q.audience.slice(4);
  else if (q.audience.startsWith('fn:')) params.jobFunction = q.audience.slice(3);
  // Audience filters are 90-day only and exclude campaign scoping.
  if (q.audience !== 'all') params.lookbackWindow = 'LAST_90_DAYS';
  else if (q.campaignId) params.campaignId = q.campaignId;
  return params;
}

const inFlight = new Map<string, Promise<unknown>>();

/** Identical requests running at the same moment share one call: Overview's momentum and the background load both need the 90-day list. */
export function invoke<T = { companies: CompanyIntelligence[]; meta: CompanyIntelligenceMeta }>(accessToken: string, params: Record<string, unknown>): Promise<T> {
  const key = `${accessToken}|${JSON.stringify(params)}`;
  let p = inFlight.get(key) as Promise<T> | undefined;
  if (!p) {
    p = request<T>(accessToken, params).finally(() => inFlight.delete(key));
    inFlight.set(key, p);
  }
  return p;
}

async function request<T>(accessToken: string, params: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('linkedin-api', {
    body: { action: 'get_company_intelligence', accessToken, params },
  });
  if (error) throw error;
  if (data?.error) throw Object.assign(new Error(data.error), { kind: data.kind });
  // The pre-2026-11 handler returned `elements`; a stale deploy still does.
  if (!data?.meta) throw Object.assign(new Error('The edge function is running the old Company Intelligence handler — deploy linkedin-api.'), { kind: 'stale_deploy' });
  // A deploy without breakdown support answers a breakdown request with plain companies.
  if (params.breakdown && !(params.breakdown === 'campaign_seniority' ? data.bySeniority : data.byCompany)) throw Object.assign(new Error('The deployed edge function has no per-company breakdowns yet — deploy linkedin-api.'), { kind: 'stale_deploy' });
  return data as T;
}

export const asIntelError = async (e: unknown): Promise<IntelError> =>
  (e as { kind?: string })?.kind ? { message: (e as Error).message, kind: (e as { kind: string }).kind } : readInvokeError(e);

/** What the Account Intel tab opens with. */
export const DEFAULT_QUERY: CompanyIntelligenceQuery = { lookbackWindow: 'LAST_90_DAYS', campaignId: null, audience: 'all' };

interface CompanyLoad {
  companies: CompanyIntelligence[];
  meta: CompanyIntelligenceMeta | null;
  scan: TailScan | null;
  isLoading: boolean;
  error: IntelError | null;
  /** When the first companies arrived. */
  at: number | null;
}

// Company lists live outside React so a load started when the account opens
// survives tab switches. Memory only: a page reload starts over.
const EMPTY: CompanyLoad = { companies: [], meta: null, scan: null, isLoading: false, error: null, at: null };
const FRESH_MS = 30 * 60_000;
const KEEP = 3;
const loads = new Map<string, CompanyLoad>();
// The run allowed to write each key; removing or replacing it stops that run.
const runs = new Map<string, symbol>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const patch = (key: string, p: Partial<CompanyLoad>) => {
  loads.set(key, { ...(loads.get(key) ?? EMPTY), ...p });
  listeners.forEach((fn) => fn());
};
const storeKey = (accessToken: string, accountId: string, q: CompanyIntelligenceQuery) =>
  `${accessToken}|${JSON.stringify(toParams(accountId, q))}`;

async function startLoad(accessToken: string, accountId: string, q: CompanyIntelligenceQuery) {
  const params = toParams(accountId, q);
  const key = storeKey(accessToken, accountId, q);
  // One list loads at a time: opening another account or filter stops the previous scan.
  for (const k of runs.keys()) if (k !== key) { runs.delete(k); loads.delete(k); }
  const run = Symbol();
  runs.set(key, run);
  const current = () => runs.get(key) === run;
  const previous = loads.get(key) ?? EMPTY;
  loads.delete(key); // re-insert as the newest
  patch(key, { ...previous, isLoading: true, error: null, scan: null });
  for (const k of [...loads.keys()].slice(0, -KEEP)) loads.delete(k);

  let first: { companies: CompanyIntelligence[]; meta: CompanyIntelligenceMeta };
  try {
    first = await invoke(accessToken, params);
    if (!current()) return;
    patch(key, { companies: first.companies, meta: first.meta, isLoading: false, at: Date.now() });
  } catch (e) {
    const error = await asIntelError(e);
    if (!current()) return;
    runs.delete(key);
    patch(key, { ...EMPTY, error });
    return;
  }

  // The first response stops at 10,000 rows, sorted by paid impressions. Scan
  // the rest in chunks of the same size; the edge returns only the companies
  // with a click, engagement, lead, organic activity or a raised level.
  // Merged seniority runs have no single row order to continue from.
  const { total, fetched, truncated, filterCriteria } = first.meta;
  if (!truncated || !total || !fetched || filterCriteria.length > 1) { runs.delete(key); return; }
  const byKey = new Map(first.companies.map((c) => [companyKey(c), c]));
  const starts: number[] = [];
  for (let s = fetched; s < total; s += fetched) starts.push(s);
  let scanned = fetched;
  let failure: IntelError | null = null;
  const publish = (running: boolean) => {
    if (current()) patch(key, { companies: [...byKey.values()], scan: { scanned, total, running, error: failure } });
  };
  publish(true);
  const worker = async () => {
    while (starts.length && current()) {
      const scanStart = starts.shift()!;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const chunk = await invoke(accessToken, { ...params, scanStart });
          // An older deploy ignores scanStart and answers with the first page again.
          if (chunk.meta.scanStart !== scanStart) throw Object.assign(new Error('The deployed edge function cannot load past the first 10,000 companies yet — deploy linkedin-api.'), { kind: 'stale_deploy' });
          if (!current()) return;
          scanned += chunk.meta.fetched;
          if (chunk.meta.fetched < Math.min(fetched, total - scanStart)) failure ??= { message: 'LinkedIn returned fewer companies than it reported.', kind: 'partial' };
          for (const c of chunk.companies) if (!byKey.has(companyKey(c))) byKey.set(companyKey(c), c);
          break;
        } catch (e) {
          const err = await asIntelError(e);
          const fatal = ['stale_deploy', 'token_invalid'].includes(err.kind);
          if (fatal) starts.length = 0;
          if (fatal || attempt === 1) { failure = err; break; }
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      publish(true);
    }
  };
  await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
  publish(false);
  if (current()) runs.delete(key);
}

/** Loads an account's default list in the background unless it is running, or was read completely in the last 30 minutes. */
export function preloadCompanies(accessToken: string, accountId: string) {
  const key = storeKey(accessToken, accountId, DEFAULT_QUERY);
  if (runs.has(key)) return;
  const have = loads.get(key);
  if (have?.at && !have.error && !have.scan?.error && Date.now() - have.at < FRESH_MS) return;
  void startLoad(accessToken, accountId, DEFAULT_QUERY);
}

const segmentLoads = new Map<string, Promise<AdSegment[]>>();

/** The account's matched audiences, asked for once per page load; a failure is asked for again. */
export function fetchSegments(accessToken: string, accountId: string): Promise<AdSegment[]> {
  const key = `${accessToken}|${accountId}`;
  let p = segmentLoads.get(key);
  if (!p) {
    p = (async () => {
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: { action: 'get_company_intelligence', accessToken, params: { accountId, breakdown: 'segments' } },
      });
      if (error) throw error;
      if (data?.error) throw Object.assign(new Error(data.error), { kind: data.kind });
      if (!Array.isArray(data?.segments)) throw Object.assign(new Error('The deployed edge function has no matched audience list yet — deploy linkedin-api.'), { kind: 'stale_deploy' });
      return data.segments as AdSegment[];
    })();
    segmentLoads.set(key, p);
    p.catch(() => segmentLoads.delete(key));
  }
  return p;
}

export function useCompanyIntelligence(accessToken: string | null) {
  const [activeKey, setActiveKey] = useState('');
  const { companies, meta, scan, isLoading, error, at } = useSyncExternalStore(subscribe, () => loads.get(activeKey) ?? EMPTY);
  // The account whose matched audiences are wanted; a slower answer for another one is dropped.
  const segmentsFor = useRef('');
  const [check, setCheck] = useState<ConnectionCheck | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [campaignBreakdown, setCampaignBreakdown] = useState<Breakdown | null>(null);
  const [audienceBreakdown, setAudienceBreakdown] = useState<Breakdown | null>(null);
  const [loadingBreakdown, setLoadingBreakdown] = useState<'campaign' | 'audience' | null>(null);
  const [breakdownError, setBreakdownError] = useState<IntelError | null>(null);
  // Keyed `${accountId}:${lookback}:${campaignId}` — one load fills every company for that campaign.
  const [segments, setSegments] = useState<AdSegment[] | null>(null);
  const [segmentsError, setSegmentsError] = useState<IntelError | null>(null);
  const [creativeBreakdowns, setCreativeBreakdowns] = useState<Record<string, CreativeBreakdown | IntelError | 'loading'>>({});

  /** One-row request: proves provisioning, account role and scope. */
  const runCheck = useCallback(async (accountId: string) => {
    if (!accessToken || !accountId) return;
    setIsChecking(true);
    try {
      const data = await invoke(accessToken, { accountId, lookbackWindow: 'LAST_90_DAYS', check: true });
      setCheck({ ok: true, at: new Date().toISOString(), meta: data.meta });
    } catch (e) {
      setCheck({ ok: false, at: new Date().toISOString(), error: await asIntelError(e) });
    } finally {
      setIsChecking(false);
    }
  }, [accessToken]);

  /** Reads the companies for a query, again even when they are already in memory. */
  const load = useCallback((accountId: string, q: CompanyIntelligenceQuery) => {
    if (!accessToken || !accountId) return;
    setActiveKey(storeKey(accessToken, accountId, q));
    void startLoad(accessToken, accountId, q);
  }, [accessToken]);

  /** Shows an account's default list, joining the background load or starting it. */
  const open = useCallback((accountId: string) => {
    if (!accessToken || !accountId) return;
    setActiveKey(storeKey(accessToken, accountId, DEFAULT_QUERY));
    preloadCompanies(accessToken, accountId);
  }, [accessToken]);

  /** One batch per account (+ lookback for campaigns) fills every company's breakdown. */
  const loadBreakdown = useCallback(async (kind: 'campaign' | 'audience', accountId: string, lookbackWindow: LookbackWindow) => {
    if (!accessToken || !accountId) return;
    const key = kind === 'campaign' ? `${accountId}:${lookbackWindow}` : accountId;
    setLoadingBreakdown(kind);
    setBreakdownError(null);
    try {
      const data = await invoke<Omit<Breakdown, 'key'>>(accessToken, { accountId, lookbackWindow, breakdown: kind });
      (kind === 'campaign' ? setCampaignBreakdown : setAudienceBreakdown)({ ...data, key });
    } catch (e) {
      setBreakdownError(await asIntelError(e));
    } finally {
      setLoadingBreakdown(null);
    }
  }, [accessToken]);

  const loadCreativeBreakdown = useCallback(async (accountId: string, lookbackWindow: LookbackWindow, campaignId: string) => {
    if (!accessToken || !accountId) return;
    const key = `${accountId}:${lookbackWindow}:${campaignId}`;
    setCreativeBreakdowns((m) => ({ ...m, [key]: 'loading' }));
    try {
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: { action: 'get_company_intelligence', accessToken, params: { accountId, lookbackWindow, campaignId, breakdown: 'creative' } },
      });
      if (error) throw error;
      if (data?.error) throw Object.assign(new Error(data.error), { kind: data.kind });
      if (!Array.isArray(data?.companies) || !Array.isArray(data?.creatives)) {
        throw Object.assign(new Error('The deployed edge function has no creative breakdown yet — deploy linkedin-api.'), { kind: 'stale_deploy' });
      }
      setCreativeBreakdowns((m) => ({ ...m, [key]: data as CreativeBreakdown }));
    } catch (e) {
      const err = await asIntelError(e);
      setCreativeBreakdowns((m) => ({ ...m, [key]: err }));
    }
  }, [accessToken]);

  /** Matched audiences the account's campaigns target, for the audience filter. */
  const loadSegments = useCallback(async (accountId: string) => {
    if (!accessToken || !accountId) return;
    segmentsFor.current = accountId;
    setSegmentsError(null);
    try {
      const list = await fetchSegments(accessToken, accountId);
      if (segmentsFor.current === accountId) setSegments(list);
    } catch (e) {
      const err = await asIntelError(e);
      if (segmentsFor.current !== accountId) return;
      setSegments(null);
      setSegmentsError(err);
    }
  }, [accessToken]);

  const reset = useCallback(() => {
    setActiveKey('');
    segmentsFor.current = '';
    setSegments(null);
    setSegmentsError(null);
    setCreativeBreakdowns({});
    setCampaignBreakdown(null);
    setAudienceBreakdown(null);
    setBreakdownError(null);
    setCheck(null);
  }, []);

  return {
    companies, meta, scan, isLoading, error, at, load, open, check, isChecking, runCheck, reset,
    campaignBreakdown, audienceBreakdown, loadingBreakdown, breakdownError, loadBreakdown,
    creativeBreakdowns, loadCreativeBreakdown,
    segments, segmentsError, loadSegments,
  };
}
