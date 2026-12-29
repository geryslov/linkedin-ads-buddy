// GitHub Sync: 2026-02-01
import "https://deno.land/x/xhr@0.1.0/mod.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { createCreativeReader, CREATIVE_READ_VERSION, metadataCopy } from './creative-metadata.ts';
import { isInMailRef, readInMailContent, type MessageAdContent } from './message-ad-content.ts';
import { fetchCompetitorAds, fetchWatchAds, lookupAdvertisers, classifyAds, pageStats } from './ad-library.ts';
import { AccountIntelError, fetchAccountIntel, fetchAudienceBreakdown, fetchCampaignBreakdown, fetchCampaignSeniority, fetchCampaignTitle, fetchCompanyDaily, fetchCompanyTouches, fetchCreativeBreakdown, fetchTouchCampaigns, fetchWindowSeries, fetchAdSegments, resolveLeadOrg } from './account-intel.ts';
import { targetingCompatibilityError, resolveTargetingConflicts, type TargetingMove } from './targeting-compatibility.ts';
import { createCompanyAudience, getCompanyAudience } from './audiences.ts';
import { fetchAccountLists } from './account-lists.ts';
import { ConversionsError, fetchConversionBreakdown } from './conversions.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const LINKEDIN_CLIENT_ID = Deno.env.get('LINKEDIN_CLIENT_ID');
const LINKEDIN_CLIENT_SECRET = Deno.env.get('LINKEDIN_CLIENT_SECRET');

// Initialize Supabase client for company cache operations
const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const supabaseClient = createClient(supabaseUrl, supabaseServiceKey);

// ============ MOLTSETS (B2B people search) ============
// Powers Prospect Finder. LinkedIn demographics are aggregated per pivot — you
// get company rows and job-title rows, never the people behind either. MoltSets
// search_people turns a company × title pair back into named profiles, which is
// a candidate list, not a record of who actually saw the ad.
// One credential, one entry point: every call goes through moltsetsCall.
const MOLTSETS_API = 'https://api.moltsets.com/api/v1/tools';
// Plan-dependent: 3 concurrent searches on Free/$27, 5 on $97, 8 above. Three is
// the only value safe on every plan, and exceeding it returns
// 429 search_concurrency_exceeded rather than queueing.
const MOLTSETS_CONCURRENCY = 3;

type MoltSetsError = Error & { code?: string; retryAfter?: number | null; status?: number };

/** Prospect Finder gate. Allows (a) a signed-in app user, or (b) a dashboard
 *  browser call carrying a live LinkedIn token. (b) requires an app Origin
 *  header: browsers always send one on these cross-origin POSTs, while the MCP
 *  server (server-side fetch) sends none — so Claude cannot spend MoltSets
 *  credits through the unrestricted legacy passthrough. Decided 2026-10-21:
 *  LinkedIn-only sessions must work, Claude must stay blocked. */
const PROSPECT_ALLOWED_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*(lovable\.app|lovableproject\.com|lovable\.dev)$|^http:\/\/localhost(:\d+)?$/i;
async function prospectGate(req: Request, accessToken: unknown): Promise<boolean> {
  const authHeader = req.headers.get('Authorization') || '';
  try {
    const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
    const c = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user } } = await c.auth.getUser();
    if (user) return true;
  } catch (_e) { /* fall through to LinkedIn check */ }

  const origin = req.headers.get('Origin') || '';
  if (!origin || !PROSPECT_ALLOWED_ORIGIN.test(origin)) return false;
  if (typeof accessToken !== 'string' || accessToken.length < 20) return false;
  const me = await fetch('https://api.linkedin.com/v2/me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  await me.body?.cancel();
  return me.ok;
}

async function moltsetsCall(tool: string, body: Record<string, unknown>): Promise<any> {
  const key = Deno.env.get('MOLTSETS_API_KEY');
  if (!key) throw new Error('MoltSets is not connected: set the MOLTSETS_API_KEY edge secret.');

  const res = await fetch(`${MOLTSETS_API}/${tool}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${key}`,
      // A missing or empty User-Agent is a 403, which reads exactly like a bad
      // key. Always send one.
      'User-Agent': 'linkedin-ads-buddy/1.0',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let payload: any = null;
  try { payload = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }

  if (!res.ok) {
    const code = payload?.error?.code || `http_${res.status}`;
    const message = payload?.error?.message || text.slice(0, 300) || res.statusText;
    const err = new Error(`MoltSets ${tool} failed [${code}]: ${message}`) as MoltSetsError;
    err.code = code;
    err.status = res.status;
    err.retryAfter = Number(res.headers.get('Retry-After')) || payload?.metadata?.retry_after || null;
    throw err;
  }

  // A miss is HTTP 200 with status "not_found", so callers must read the
  // `status` field rather than the HTTP code.
  return payload || {};
}

// The documented `metadata.fair_use` shape is not what every plan returns. A
// free/trial key carries `tokens_remaining` plus a `search_trial` block and no
// fair_use at all (verified live, 2026-10-21), while paid keys carry fair_use.
// Read whichever is present: the remaining-row count is the one number that
// decides whether a run is affordable, so it must never silently read undefined.
function moltsetsBudget(src: any) {
  const s = src || {};
  const trial = s.search_trial || {};
  const fair = s.fair_use || {};
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  return {
    plan: typeof s.plan === 'string' ? s.plan : null,
    // get_account calls it token_balance; a tool response calls it tokens_remaining.
    tokensRemaining: num(s.token_balance) ?? num(s.tokens_remaining),
    searchResultsRemaining: num(trial.results_remaining),
    searchResultsTotal: num(trial.results_total),
    // A trial plan silently CLAMPS limit to this instead of erroring, so a UI
    // that offers more than this is lying about what it will return.
    maxPerCall: num(trial.max_per_call),
    searchRequestsRemaining: num(fair?.search?.requests?.['5h']?.remaining),
    recordsRemaining5h: num(fair?.records_remaining_5h),
  };
}

// MoltSets matches company_domain far more precisely than a company name, so
// prefer the domain whenever LinkedIn gave us a website.
function domainFromWebsite(website: string | null | undefined): string | null {
  if (!website) return null;
  try {
    const raw = String(website).trim();
    const url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    // "n/a" and friends parse as a URL and yield a dotless host. A domain
    // without a dot is never a real one, and MoltSets would just return
    // not_found for it.
    return host.includes('.') ? host : null;
  } catch {
    return null;
  }
}

// Run tasks with a hard concurrency cap, preserving input order.
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// ============ GOOGLE ADS (via Lovable connector gateway) ============
// Google retires each major version ~12 months after release and keeps about
// four alive. v22 sunset 2026-10-07 — a sunset version does not degrade, it
// errors on every call, which took Google spend in the budget tracker to zero.
// v25 is current as of Oct 2026.
//
// Env-overridable on purpose: the next sunset should be a secret change, not a
// code change plus an edge deploy. If the connector gateway has not caught up to
// a version, set GOOGLE_ADS_API_VERSION to v24 or v23 to fall back immediately.
const GOOGLE_ADS_API_VERSION = Deno.env.get('GOOGLE_ADS_API_VERSION') || 'v25';
// LinkedIn sunsets each monthly version after ~12 months, and a sunset version 426s every call
// (202511 died 2026-11-16). Override with the LINKEDIN_API_VERSION secret instead of a code change.
const LINKEDIN_VERSION = Deno.env.get('LINKEDIN_API_VERSION') || '202610';
const GOOGLE_ADS_GATEWAY = 'https://connector-gateway.lovable.dev/google_ads';

function googleAdsHeaders(loginCustomerId?: string | null): Record<string, string> {
  const lovableKey = Deno.env.get('LOVABLE_API_KEY');
  const connKey = Deno.env.get('GOOGLE_ADS_API_KEY');
  if (!lovableKey || !connKey) throw new Error('Google Ads is not connected');
  const h: Record<string, string> = {
    'Authorization': `Bearer ${lovableKey}`,
    'X-Connection-Api-Key': connKey,
    'Content-Type': 'application/json',
  };
  if (loginCustomerId) h['login-customer-id'] = String(loginCustomerId).replace(/-/g, '');
  return h;
}

async function googleAdsSearch(customerId: string, query: string, loginCustomerId?: string | null): Promise<any[]> {
  const cid = String(customerId ?? '').replace(/\D/g, '');
  // Without this, a missing or malformed id silently becomes
  // `customers//googleAds:searchStream` and comes back as an opaque gateway
  // error. Every caller treats a missing customer as a bug, so say so.
  if (!cid) {
    throw new Error('A Google Ads customerId is required (10 digits). Call list_google_ads_accounts to find one.');
  }
  const res = await fetch(`${GOOGLE_ADS_GATEWAY}/${GOOGLE_ADS_API_VERSION}/customers/${cid}/googleAds:searchStream`, {
    method: 'POST',
    headers: googleAdsHeaders(loginCustomerId || cid),
    body: JSON.stringify({ query }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Google Ads request failed [${res.status}]: ${body.slice(0, 500)}`);
  }
  const payload = await res.json();
  const chunks = Array.isArray(payload) ? payload : [payload];
  const rows: any[] = [];
  for (const chunk of chunks) {
    for (const r of (chunk?.results || [])) rows.push(r);
  }
  return rows;
}

// Month-to-date Google Ads spend for a set of linked customers.
async function fetchGoogleSpend(
  links: Array<{ customerId: string; loginCustomerId?: string | null }>,
  startDate: string,
  endDate: string,
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  if (!links.length) return out;
  const query =
    `SELECT metrics.cost_micros FROM customer ` +
    `WHERE segments.date BETWEEN '${startDate}' AND '${endDate}'`;

  await Promise.all(links.map(async (link) => {
    try {
      const rows = await googleAdsSearch(link.customerId, query, link.loginCustomerId);
      let micros = 0;
      for (const row of rows) micros += Number(row?.metrics?.costMicros || 0);
      out[String(link.customerId).replace(/-/g, '')] = Math.round((micros / 1_000_000) * 100) / 100;
    } catch (e) {
      console.warn(`[google_spend] ${link.customerId} failed:`, (e as Error).message);
    }
  }));

  return out;
}

// ── Google Ads read helpers (MCP surface) ────────────────────────────────────
// These back the read-only Google actions further down, which exist so Claude
// can read Google Ads over MCP the way it already reads LinkedIn. They reuse
// googleAdsSearch, and therefore the connector gateway — there is deliberately
// no second Google credential path.

function gJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function gDates(params: any): { start: string; end: string } {
  const r = params?.dateRange || {};
  const end = r.end || params?.endDate || new Date().toISOString().slice(0, 10);
  const start = r.start || params?.startDate ||
    new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  return { start, end };
}

/** Google returns int64 as a JSON string, and money in micros. */
function gNum(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}
function gMicros(v: unknown): number {
  return Math.round((gNum(v) / 1_000_000) * 100) / 100;
}

function gMetrics(m: any) {
  const impressions = gNum(m?.impressions);
  const clicks = gNum(m?.clicks);
  const spend = gMicros(m?.costMicros);
  const conversions = gNum(m?.conversions);
  return {
    impressions, clicks, spend, conversions,
    conversionValue: gNum(m?.conversionsValue),
    ctr: impressions ? Math.round((clicks / impressions) * 10000) / 100 : 0,
    cpc: clicks ? Math.round((spend / clicks) * 100) / 100 : 0,
    cpm: impressions ? Math.round((spend / impressions) * 1000 * 100) / 100 : 0,
    costPerConversion: conversions ? Math.round((spend / conversions) * 100) / 100 : 0,
  };
}

// Caller-supplied values are interpolated into GAQL, so they are stripped to a
// safe alphabet first rather than trusted.
function gIds(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  return arr.map((v) => String(v ?? '').replace(/\D/g, '')).filter(Boolean);
}
function gEnum(v: unknown): string {
  return String(v ?? '').toUpperCase().replace(/[^A-Z_]/g, '');
}
function gLimit(v: unknown, dflt: number, max: number): number {
  const n = gNum(v) || dflt;
  return Math.min(Math.max(Math.trunc(n), 1), max);
}

/** This function stays read-only: reject anything that is not a bare SELECT. */
function gAssertSelect(query: string): void {
  const q = query.trim();
  if (!/^select\s/i.test(q)) {
    throw new Error('Only SELECT queries are allowed — this action is read-only.');
  }
  if (/;/.test(q.replace(/;\s*$/, ''))) {
    throw new Error('Multiple statements are not allowed.');
  }
}

/** Pull text out of whichever responsive ad format the row carries. */
function gAdCopy(ad: any) {
  const texts = (arr: any): string[] =>
    Array.isArray(arr) ? arr.map((a: any) => a?.text).filter(Boolean) : [];
  const rsa = ad?.responsiveSearchAd;
  if (rsa) {
    return {
      headlines: texts(rsa.headlines),
      descriptions: texts(rsa.descriptions),
      paths: [rsa.path1, rsa.path2].filter(Boolean),
      longHeadline: null as string | null,
    };
  }
  const rda = ad?.responsiveDisplayAd;
  if (rda) {
    return {
      headlines: texts(rda.headlines),
      descriptions: texts(rda.descriptions),
      paths: [] as string[],
      longHeadline: (rda.longHeadline?.text ?? null) as string | null,
    };
  }
  // Other formats (demand gen, app, video) keep their assets on fields these
  // queries do not select, so they come back empty rather than wrong. Add the
  // field to the SELECT if one is needed.
  return { headlines: [] as string[], descriptions: [] as string[], paths: [] as string[], longHeadline: null as string | null };
}

// Resolve which app user is making the request (may be null when only LinkedIn-authenticated).
async function resolveOwnerId(req: Request): Promise<string | null> {
  try {
    const authHeader = req.headers.get('Authorization') || '';
    const jwt = authHeader.replace('Bearer ', '');
    if (!jwt) return null;
    const { data } = await supabaseClient.auth.getUser(jwt);
    return data?.user?.id || null;
  } catch (_e) {
    return null;
  }
}

// Rows keyed only by accountId (competitor monitor) need a per-caller check:
// LinkedIn answers /rest/adAccounts/{id} only for accounts the token can reach
// (verified Dec 6: an unknown id comes back non-OK). Successes are cached.
const accountAccessCache = new Map<string, number>();
// Competitor company logos/websites by LinkedIn org id (public data, shared). Entries expire after 12h.
const competitorOrgCache = new Map<string, { logoUrl: string | null; website: string | null; at: number }>();
async function canAccessAdAccount(accessToken: string | null | undefined, accountId: string): Promise<boolean> {
  if (!accessToken || !accountId) return false;
  const key = `${accessToken.slice(-24)}|${accountId}`;
  const hit = accountAccessCache.get(key);
  if (hit && Date.now() - hit < 30 * 60_000) return true;
  try {
    const r = await fetch(`https://api.linkedin.com/rest/adAccounts/${accountId}`, {
      headers: { Authorization: `Bearer ${accessToken}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
    });
    if (!r.ok) return false;
    accountAccessCache.set(key, Date.now());
    return true;
  } catch {
    return false;
  }
}

// ============ DASHBOARD ACCESS (member_access table) ============
// Keyed by LinkedIn member id, derived here from the token so a browser cannot
// claim someone else's row. LinkedIn already limits each token to its own ad
// accounts; this table adds which tabs a user sees (hidden in the UI), whether
// they are blocked, whether they may call FULL_ACCESS_ACTIONS, and per-user
// features (enforced). allowed_views null = full access (all tabs). Features are
// explicit even for full access; admins get every feature.
// New sign-ups start here; every other tab shows as locked. Prospect Finder is in the
// Prospecting group but stays locked: it spends MoltSets credits (FULL_ACCESS_ACTIONS).
const CLIENT_PRESET_VIEWS = [
  'overview', 'campaign_reports', 'creative_reports',
  'competitor_ads', 'account_intel', 'company_journey',
  'forms_leads', 'lead_records',
];

// Per-user features, ticked on the Admin page.
const MEMBER_FEATURES = ['connect_claude', 'google_ads', 'pipelighter'];

// Shared account budgets: Pipelight employees ("pipelighter" feature) and admins only,
// never clients, even with full access. Rows are keyed only by accountId.
const BUDGET_ACTIONS = new Set(['get_budget_pacing', 'get_budget_pacing_summary', 'save_account_budget']);

// The shared Google Ads connection and link table: need the google_ads feature.
const GOOGLE_ACTIONS = new Set([
  'list_google_ads_accounts', 'get_google_ads_links', 'save_google_ads_link', 'get_google_spend',
  'get_google_campaigns', 'get_google_campaign_report', 'get_google_ad_group_report', 'get_google_ad_report',
  'get_google_ad_copy', 'get_google_keywords', 'get_google_search_terms', 'google_ads_search',
  'get_google_change_history',
]);

// Actions that run on the owner's money, or read rows keyed only by accountId
// (no per-caller check): MoltSets prospect search. Only
// admins and full-access members may call them.
const FULL_ACCESS_ACTIONS = new Set([
  'find_prospects', 'moltsets_status',
  'update_company_name', // writes the shared company cache everyone reads
]);

// Actions that run before a user has a working token, or that report access itself.
const ACCESS_EXEMPT_ACTIONS = new Set(['get_auth_url', 'exchange_token', 'get_my_access']);

type MemberIdentity = { id: string; firstName: string | null; lastName: string | null };
type MemberAccess = { memberId: string | null; status: 'active' | 'blocked'; allowedViews: string[] | null; features: string[] };

const memberByToken = new Map<string, { member: MemberIdentity | null; at: number }>();
const accessByMember = new Map<string, { access: MemberAccess; at: number }>();
const MEMBER_TTL = 30 * 60_000;
const ACCESS_TTL = 60_000; // admin changes reach every isolate within a minute

async function resolveMember(accessToken: string): Promise<MemberIdentity | null> {
  const hit = memberByToken.get(accessToken);
  if (hit && Date.now() - hit.at < MEMBER_TTL) return hit.member;
  let member: MemberIdentity | null = null;
  try {
    // Dashboard tokens carry r_liteprofile (/v2/me); MCP-product tokens are OIDC (/v2/userinfo).
    const me = await fetch('https://api.linkedin.com/v2/me', { headers: { Authorization: `Bearer ${accessToken}` } });
    if (me.ok) {
      const d = await me.json();
      if (d?.id) member = { id: String(d.id), firstName: d.localizedFirstName ?? null, lastName: d.localizedLastName ?? null };
    }
    if (!member) {
      const ui = await fetch('https://api.linkedin.com/v2/userinfo', { headers: { Authorization: `Bearer ${accessToken}` } });
      if (ui.ok) {
        const d = await ui.json();
        if (d?.sub) member = { id: String(d.sub), firstName: d.given_name ?? null, lastName: d.family_name ?? null };
      }
    }
  } catch (e) {
    console.warn('[access] member lookup failed:', (e as Error).message);
  }
  // Only cache successes, so a transient LinkedIn error does not stick for 30 minutes.
  if (member) memberByToken.set(accessToken, { member, at: Date.now() });
  return member;
}

// Photo and public profile link for the Admin user list. Best effort: a separate call so the
// identity lookup above never depends on fields this token may not be allowed to read.
// r_liteprofile usually omits vanityName; then profile_url stays null and Admin links a name search.
async function fetchMemberProfile(accessToken: string): Promise<{ picture_url: string | null; profile_url: string | null } | null> {
  const get = (fields: string) =>
    fetch(`https://api.linkedin.com/v2/me?projection=(${fields})`, { headers: { Authorization: `Bearer ${accessToken}` } });
  try {
    let res = await get('id,vanityName,profilePicture(displayImage~:playableStreams)');
    if (!res.ok) res = await get('id,profilePicture(displayImage~:playableStreams)');
    if (!res.ok) return null;
    const d = await res.json();
    // Pick the smallest rendition of at least 100px wide (the avatar is small), else the largest.
    const els: any[] = d?.profilePicture?.['displayImage~']?.elements ?? [];
    const sized = els
      .map((e) => ({ url: e?.identifiers?.[0]?.identifier as string | undefined, w: Number(e?.data?.['com.linkedin.digitalmedia.mediaartifact.StillImage']?.storageSize?.width ?? 0) }))
      .filter((e) => e.url)
      .sort((a, b) => a.w - b.w);
    const pic = sized.find((e) => e.w >= 100) ?? sized[sized.length - 1];
    return {
      picture_url: pic?.url ?? null,
      profile_url: d?.vanityName ? `https://www.linkedin.com/in/${d.vanityName}` : null,
    };
  } catch {
    return null;
  }
}

// Unknown token (LinkedIn could not say who it is): not blocked, but not full
// access either, so the Google gate stays closed.
async function getMemberAccess(accessToken: string | null | undefined): Promise<MemberAccess> {
  const unknown: MemberAccess = { memberId: null, status: 'active', allowedViews: CLIENT_PRESET_VIEWS, features: [] };
  if (!accessToken) return unknown;
  const member = await resolveMember(accessToken);
  if (!member) return unknown;

  const hit = accessByMember.get(member.id);
  if (hit && Date.now() - hit.at < ACCESS_TTL) return hit.access;

  const { data: row, error } = await supabaseClient
    .from('member_access')
    .select('status, allowed_views, features, last_seen_at')
    .eq('member_id', member.id)
    .maybeSingle();
  if (error) {
    console.warn('[access] read failed:', error.message);
    return { ...unknown, memberId: member.id };
  }

  let access: MemberAccess;
  if (!row) {
    // First visit: record the user with the client preset so they show up on the Admin page.
    const profile = await fetchMemberProfile(accessToken);
    await supabaseClient.from('member_access').upsert({
      member_id: member.id,
      first_name: member.firstName,
      last_name: member.lastName,
      allowed_views: CLIENT_PRESET_VIEWS,
      last_seen_at: new Date().toISOString(),
      ...(profile ?? {}),
    }, { onConflict: 'member_id', ignoreDuplicates: true });
    access = { memberId: member.id, status: 'active', allowedViews: CLIENT_PRESET_VIEWS, features: [] };
  } else {
    access = {
      memberId: member.id,
      status: row.status === 'blocked' ? 'blocked' : 'active',
      allowedViews: row.allowed_views ?? null,
      features: row.features ?? [],
    };
    const seen = row.last_seen_at ? new Date(row.last_seen_at).getTime() : 0;
    if (Date.now() - seen > 60 * 60_000) {
      // LinkedIn photo URLs expire, so the photo is refreshed with last seen (hourly at most).
      const profile = await fetchMemberProfile(accessToken);
      await supabaseClient.from('member_access')
        .update({ last_seen_at: new Date().toISOString(), first_name: member.firstName, last_name: member.lastName, ...(profile ?? {}) })
        .eq('member_id', member.id);
    }
  }
  accessByMember.set(member.id, { access, at: Date.now() });
  return access;
}

// Delete every saved Claude (MCP) key whose stored LinkedIn token belongs to
// this member. mcp_api_keys has no owner column, so each stored token is
// resolved to its member (cached). Tokens LinkedIn no longer accepts cannot be
// resolved, but those keys are already dead. Returns how many keys were removed.
async function revokeMcpKeys(memberId: string): Promise<number> {
  const { data: rows, error } = await supabaseClient.from('mcp_api_keys').select('api_key, linkedin_token');
  if (error || !rows) {
    console.warn('[mcp_revoke] read failed:', error?.message);
    return 0;
  }
  const owned = await Promise.all(rows.map(async (r: { api_key: string; linkedin_token: string | null }) =>
    r.linkedin_token && (await resolveMember(r.linkedin_token))?.id === memberId ? r.api_key : null));
  const keys = owned.filter((k): k is string => !!k);
  if (keys.length) {
    const { error: delErr } = await supabaseClient.from('mcp_api_keys').delete().in('api_key', keys);
    if (delErr) {
      console.warn('[mcp_revoke] delete failed:', delErr.message);
      return 0;
    }
  }
  return keys.length;
}

// True when the caller is an app admin: either a Supabase session JWT with the
// admin role, or a LinkedIn token whose member id (derived server-side) belongs
// to an admin's profile. The second path lets admins who only use "Continue with
// LinkedIn" open /admin. profiles.linkedin_profile_id is written by each user for
// their own row, so a user can only point their own (non-admin) profile at an id.
async function isAdminRequest(req: Request, accessToken?: string | null): Promise<{ admin: boolean; userId: string | null }> {
  const hasAdminRole = async (ids: string[]) => {
    if (!ids.length) return false;
    const { data } = await supabaseClient
      .from('user_roles')
      .select('user_id')
      .in('user_id', ids)
      .eq('role', 'admin')
      .limit(1);
    return !!data && data.length > 0;
  };
  const userId = await resolveOwnerId(req);
  if (userId && await hasAdminRole([userId])) return { admin: true, userId };
  if (accessToken) {
    const member = await resolveMember(accessToken);
    if (member) {
      const { data: profs } = await supabaseClient
        .from('profiles')
        .select('user_id')
        .eq('linkedin_profile_id', member.id);
      const ids = (profs || []).map((p: { user_id: string }) => p.user_id);
      for (const id of ids) {
        if (await hasAdminRole([id])) return { admin: true, userId: id };
      }
    }
  }
  return { admin: false, userId };
}

// Google Ads links for the given LinkedIn ad accounts.
async function getGoogleLinks(accountIds: string[], ownerId: string | null) {
  if (!accountIds.length) return [] as Array<{
    account_id: string; google_customer_id: string; google_customer_name: string | null; login_customer_id: string | null;
  }>;
  let q = supabaseClient
    .from('account_google_links')
    .select('account_id, google_customer_id, google_customer_name, login_customer_id')
    .in('account_id', accountIds);
  if (ownerId) q = q.eq('user_id', ownerId);
  const { data, error } = await q;
  if (error) {
    console.warn('[google_links] read failed:', error.message);
    return [];
  }
  return data || [];
}


// Helper: Extract image URNs from creative content object (deep scan)
function extractImageUrns(content: any): string[] {
  const urns: string[] = [];
  if (!content || typeof content !== 'object') return urns;

  function scan(obj: any) {
    if (!obj || typeof obj !== 'object') {
      if (typeof obj === 'string' && obj.startsWith('urn:li:image:')) {
        urns.push(obj);
      }
      return;
    }
    if (Array.isArray(obj)) {
      for (const item of obj) scan(item);
      return;
    }
    for (const key of Object.keys(obj)) {
      const val = obj[key];
      if (typeof val === 'string' && val.startsWith('urn:li:image:')) {
        urns.push(val);
      } else if (typeof val === 'object' && val !== null) {
        scan(val);
      }
    }
  }
  scan(content);
  return [...new Set(urns)];
}

// Helper: Batch resolve image URNs via LinkedIn /rest/images API
async function resolveImageUrnsBatch(imageUrns: string[], token: string): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (imageUrns.length === 0) return resolved;

  // Chunk into batches of 20 to avoid URI length limits
  const chunkSize = 20;
  for (let i = 0; i < imageUrns.length; i += chunkSize) {
    const chunk = imageUrns.slice(i, i + chunkSize);
    const encodedIds = chunk.map(u => encodeURIComponent(u)).join(',');
    const url = `https://api.linkedin.com/rest/images?ids=List(${encodedIds})`;

    try {
      const resp = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'LinkedIn-Version': LINKEDIN_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
        },
      });

      if (resp.ok) {
        const data = await resp.json();
        // Response structure: { results: { "urn:li:image:XXX": { downloadUrl, downloadUrlExpiresAt, ... }, ... } }
        const results = data.results || data.elements || {};
        if (typeof results === 'object' && !Array.isArray(results)) {
          for (const [urn, record] of Object.entries(results)) {
            const rec = record as any;
            if (rec?.downloadUrl) {
              resolved.set(urn, rec.downloadUrl);
            }
          }
        }
        // Also handle if it's an array format
        if (Array.isArray(results)) {
          for (const rec of results) {
            if (rec?.id && rec?.downloadUrl) resolved.set(rec.id, rec.downloadUrl);
          }
        }
      } else {
        const errText = await resp.text();
        console.error(`[resolveImageUrnsBatch] Failed: ${resp.status} ${errText.substring(0, 200)}`);
      }
    } catch (err) {
      console.error('[resolveImageUrnsBatch] Error:', err);
    }
  }

  console.log(`[resolveImageUrnsBatch] Resolved ${resolved.size} of ${imageUrns.length} image URNs`);
  return resolved;
}

// Helper function to format pivot values into human-readable names
function formatPivotValue(urn: string, pivot: string): string {
  const parts = urn.split(':');
  const value = parts[parts.length - 1];
  
  // Job function mappings (LinkedIn uses numeric IDs)
  const jobFunctionMap: Record<string, string> = {
    '1': 'Accounting', '2': 'Administrative', '3': 'Arts and Design',
    '4': 'Business Development', '5': 'Community & Social Services', '6': 'Consulting',
    '7': 'Education', '8': 'Engineering', '9': 'Entrepreneurship',
    '10': 'Finance', '11': 'Healthcare Services', '12': 'Human Resources',
    '13': 'Information Technology', '14': 'Legal', '15': 'Marketing',
    '16': 'Media & Communications', '17': 'Military & Protective Services', '18': 'Operations',
    '19': 'Product Management', '20': 'Program & Project Management', '21': 'Purchasing',
    '22': 'Quality Assurance', '23': 'Real Estate', '24': 'Research',
    '25': 'Sales', '26': 'Support',
  };
  
  // Seniority mappings
  const seniorityMap: Record<string, string> = {
    '1': 'Unpaid', '2': 'Training', '3': 'Entry',
    '4': 'Senior', '5': 'Manager', '6': 'Director',
    '7': 'VP', '8': 'CXO', '9': 'Partner', '10': 'Owner',
  };
  
  // Industry mappings - LinkedIn Industry Codes V2
  // Reference: https://learn.microsoft.com/en-us/linkedin/shared/references/reference-tables/industry-codes-v2
  const industryMap: Record<string, string> = {
    // Accommodation Services
    '2190': 'Accommodation Services',
    '34': 'Food and Beverage Services',
    '2217': 'Bars, Taverns, and Nightclubs',
    '2212': 'Caterers',
    '32': 'Restaurants',
    '31': 'Hospitality',
    // Administrative and Support Services
    '1912': 'Administrative and Support Services',
    '110': 'Events Services',
    '122': 'Facilities Services',
    '2435': 'Office Administration',
    '104': 'Staffing and Recruiting',
    '108': 'Translation and Localization',
    '2436': 'Security Guards and Patrol Services',
    '2437': 'Janitorial Services',
    '2438': 'Landscaping Services',
    // Construction
    '48': 'Construction',
    '49': 'Building Materials',
    '2383': 'Residential Building Construction',
    '2384': 'Nonresidential Building Construction',
    '51': 'Civil Engineering',
    '2386': 'Highway, Street, and Bridge Construction',
    '2387': 'Utility System Construction',
    '2388': 'Subdivision of Land',
    '2389': 'Building Equipment Contractors',
    '2390': 'Building Finishing Contractors',
    '2391': 'Specialty Trade Contractors',
    // Consumer Services
    '91': 'Consumer Services',
    '2439': 'Repair and Maintenance',
    '2440': 'Vehicle Repair and Maintenance',
    '2441': 'Electronic and Precision Equipment Maintenance',
    '2442': 'Commercial and Industrial Machinery Maintenance',
    '2443': 'Personal and Household Goods Repair and Maintenance',
    '2444': 'Personal Care Services',
    '2445': 'Laundry and Drycleaning Services',
    '2447': 'Pet Services',
    '136': 'Photography',
    // Education
    '67': 'Primary and Secondary Education',
    '68': 'Higher Education',
    '132': 'E-Learning Providers',
    '69': 'Education Administration Programs',
    '2201': 'Secretarial Schools',
    '2202': 'Technical and Vocational Training',
    '2203': 'Language Schools',
    '105': 'Professional Training and Coaching',
    // Entertainment Providers
    '28': 'Entertainment Providers',
    '35': 'Movies, Videos, and Sound',
    '2285': 'Movies and Sound Recording',
    '2286': 'Sheet Music Publishing',
    '115': 'Musicians',
    '2288': 'Sound Recording',
    '2289': 'Animation and Post-production',
    '127': 'Animation',
    '36': 'Media Production',
    '126': 'Broadcast Media Production and Distribution',
    '2293': 'Radio and Television Broadcasting',
    '2294': 'Cable and Satellite Programming',
    '29': 'Gambling Facilities and Casinos',
    '40': 'Recreational Facilities',
    '2297': 'Golf Courses and Country Clubs',
    '2298': 'Skiing Facilities',
    '2299': 'Amusement Parks and Arcades',
    '33': 'Spectator Sports',
    '39': 'Performing Arts',
    '2302': 'Performing Arts and Spectator Sports',
    '2303': 'Dance Companies',
    '2304': 'Circuses and Magic Shows',
    '109': 'Computer Games',
    '2306': 'Mobile Gaming Apps',
    // Farming, Ranching, Forestry
    '201': 'Farming, Ranching, Forestry',
    '63': 'Farming',
    '64': 'Ranching',
    '2309': 'Ranching and Fisheries',
    '66': 'Fisheries',
    '61': 'Forestry and Logging',
    '2312': 'Timber Tract Operations',
    '2313': 'Logging',
    '2314': 'Forest Fire Management',
    '2315': 'Reforestation Services',
    // Financial Services
    '43': 'Financial Services',
    '41': 'Banking',
    '2319': 'Credit Intermediation',
    '129': 'Capital Markets',
    '45': 'Investment Banking',
    '46': 'Investment Management',
    '2323': 'Securities and Commodity Exchanges',
    '2324': 'Funds and Trusts',
    '2325': 'Insurance and Employee Benefit Funds',
    '2326': 'Pension Funds',
    '2327': 'Trusts and Estates',
    '106': 'Venture Capital and Private Equity Principals',
    '42': 'Insurance',
    '2330': 'Insurance Carriers',
    '2331': 'Insurance Agencies and Brokerages',
    '2332': 'Claims Adjusting, Actuarial Services',
    '47': 'Accounting',
    '2334': 'Financial Auditing',
    '2335': 'Tax Preparation Services',
    // Government Administration
    '75': 'Government Administration',
    '76': 'Executive Offices',
    '72': 'Legislative Offices',
    '73': 'Judiciary',
    '148': 'Government Relations Services',
    '2341': 'Administration of Justice',
    '79': 'Public Policy Offices',
    '74': 'International Affairs',
    '78': 'Public Safety',
    '2345': 'Fire Protection',
    '77': 'Law Enforcement',
    '2347': 'Correctional Institutions',
    '2348': 'Space Research and Technology',
    '71': 'Armed Forces',
    // Holding Companies
    '2350': 'Holding Companies',
    // Hospitals and Health Care
    '14': 'Hospitals and Health Care',
    '2352': 'Hospitals',
    '2353': 'Outpatient Care Centers',
    '2354': 'Mental Health Care',
    '139': 'Mental Health Care',
    '2356': 'Physical, Occupational and Speech Therapists',
    '2357': 'Chiropractors',
    '2358': 'Optometrists',
    '2359': 'Physicians',
    '2360': 'Dentists',
    '125': 'Alternative Medicine',
    '2362': 'Home Health Care Services',
    '2363': 'Ambulance Services',
    '2364': 'Medical and Diagnostic Laboratories',
    '13': 'Medical Practices',
    '16': 'Veterinary Services',
    // Human Resources Services
    '137': 'Human Resources Services',
    // Individual and Family Services
    '88': 'Individual and Family Services',
    '2369': 'Child Day Care Services',
    '2370': 'Community Services',
    '2371': 'Social Services',
    '2372': 'Food and Housing, and Emergency and Relief Services',
    '2373': 'Vocational Rehabilitation Services',
    // Information Services
    '84': 'Information Services',
    '2377': 'Data Infrastructure and Analytics',
    '2378': 'Custom Computer Programming Services',
    '2379': 'Computer Systems Design Services',
    '2380': 'IT System Installation and Disposal',
    '2381': 'Satellite Telecommunications',
    // IT Services and IT Consulting
    '96': 'IT Services and IT Consulting',
    // Law Practice
    '9': 'Law Practice',
    '10': 'Legal Services',
    '120': 'Alternative Dispute Resolution',
    // Leasing Non-residential Real Estate
    '2393': 'Leasing Non-residential Real Estate',
    // Manufacturing
    '112': 'Appliances, Electrical, and Electronics Manufacturing',
    '2396': 'Household Appliance Manufacturing',
    '2397': 'Audio and Video Equipment Manufacturing',
    '24': 'Consumer Electronics',
    '2399': 'Computers and Peripherals Manufacturing',
    '2400': 'Communications Equipment Manufacturing',
    '2401': 'Semiconductor Manufacturing',
    '7': 'Semiconductors',
    '2403': 'Electronic Components Manufacturing',
    '2404': 'Measuring and Control Instrument Manufacturing',
    '2405': 'Magnetic and Optical Media Manufacturing',
    '53': 'Motor Vehicle Manufacturing',
    '2407': 'Automobile Manufacturing',
    '2408': 'Motor Vehicle Parts Manufacturing',
    '2409': 'Aerospace Product and Parts Manufacturing',
    '52': 'Aviation and Aerospace Component Manufacturing',
    '58': 'Shipbuilding',
    '2412': 'Boatbuilding',
    '62': 'Railroad Equipment Manufacturing',
    '2414': 'Defense and Space Manufacturing',
    '1': 'Defense and Space Manufacturing',
    '54': 'Chemical Manufacturing',
    '2417': 'Chemical Raw Materials Manufacturing',
    '2418': 'Synthetic Fiber and Filament Manufacturing',
    '2419': 'Agricultural Chemical Manufacturing',
    '2420': 'Paint, Coating, and Adhesive Manufacturing',
    '2421': 'Soap and Cleaning Product Manufacturing',
    '18': 'Personal Care Product Manufacturing',
    '23': 'Food and Beverage Manufacturing',
    '2424': 'Animal Feed Manufacturing',
    '2425': 'Sugar and Confectionery Product Manufacturing',
    '2426': 'Fruit and Vegetable Preserves Manufacturing',
    '65': 'Dairy Product Manufacturing',
    '2428': 'Meat Products Manufacturing',
    '2429': 'Seafood Product Manufacturing',
    '2430': 'Baked Goods Manufacturing',
    '2431': 'Beverage Manufacturing',
    '2432': 'Wineries',
    '2433': 'Breweries',
    '2434': 'Distilleries',
    '21': 'Tobacco Manufacturing',
    '60': 'Textile Manufacturing',
    '19': 'Apparel Manufacturing',
    '2449': 'Leather Product Manufacturing',
    '143': 'Retail Luxury Goods and Jewelry',
    '26': 'Furniture and Home Furnishings Manufacturing',
    '2452': 'Household and Institutional Furniture Manufacturing',
    '2453': 'Office Furniture and Fixtures Manufacturing',
    '2454': 'Mattress and Blinds Manufacturing',
    '145': 'Glass, Ceramics and Concrete Manufacturing',
    '2456': 'Glass Product Manufacturing',
    '2457': 'Clay and Refractory Products Manufacturing',
    '2458': 'Lime and Gypsum Products Manufacturing',
    '2459': 'Abrasives and Nonmetallic Minerals Manufacturing',
    '56': 'Mining',
    '2461': 'Metal Ore Mining',
    '2462': 'Coal Mining',
    '57': 'Oil and Gas',
    '2464': 'Oil Extraction',
    '2465': 'Natural Gas Extraction',
    '2466': 'Nonmetallic Mineral Mining',
    '2467': 'Paper and Forest Products',
    '2468': 'Sawmills',
    '2469': 'Veneer, Plywood, and Engineered Wood Product Manufacturing',
    '2470': 'Prefabricated Wood Building Manufacturing',
    '2471': 'Wood Container and Pallet Manufacturing',
    '2472': 'Pulp and Paper Mills',
    '2473': 'Converted Paper Product Manufacturing',
    '146': 'Packaging and Containers Manufacturing',
    '117': 'Plastics Manufacturing',
    '2476': 'Plastics and Rubber Product Manufacturing',
    '2477': 'Rubber Products Manufacturing',
    '83': 'Printing Services',
    '2479': 'Metal Treatments',
    '2480': 'Primary Metal Manufacturing',
    '2481': 'Iron and Steel Mills and Ferroalloy Manufacturing',
    '2482': 'Alumina and Aluminum Production and Processing',
    '2483': 'Nonferrous Metal Production and Processing',
    '2484': 'Foundries',
    '2485': 'Fabricated Metal Products',
    '2486': 'Cutlery and Handtool Manufacturing',
    '2487': 'Architectural and Structural Metal Manufacturing',
    '2488': 'Boilers, Tanks, and Shipping Container Manufacturing',
    '2489': 'Hardware Manufacturing',
    '2490': 'Machine Shops, Turned Product, and Screw, Nut, and Bolt Manufacturing',
    '2491': 'Coating, Engraving, Heat Treating, and Allied Activities',
    '55': 'Industrial Machinery Manufacturing',
    '2493': 'Agriculture, Construction, Mining Machinery Manufacturing',
    '147': 'Automation Machinery Manufacturing',
    '2495': 'Commercial and Service Industry Machinery Manufacturing',
    '2496': 'HVAC and Refrigeration Equipment Manufacturing',
    '2497': 'Metalworking Machinery Manufacturing',
    '2498': 'Engines and Power Transmission Equipment Manufacturing',
    '20': 'Sporting Goods Manufacturing',
    '2500': 'Toy and Sporting Goods Manufacturing',
    '17': 'Medical Equipment Manufacturing',
    '15': 'Pharmaceutical Manufacturing',
    '12': 'Biotechnology Research',
    // Media and Telecommunications
    '2505': 'Media and Telecommunications',
    '6': 'Internet News',
    '82': 'Book and Periodical Publishing',
    '2508': 'Book Publishing',
    '81': 'Newspaper Publishing',
    '2510': 'Periodical Publishing',
    '8': 'Telecommunications',
    '2512': 'Telecommunications Carriers',
    '119': 'Wireless Services',
    '5': 'Cable and Satellite Television',
    '2515': 'Internet Publishing',
    '113': 'Online Audio and Video Media',
    '2517': 'Blogs',
    '2518': 'Social Networking Platforms',
    // Non-profit Organizations
    '100': 'Non-profit Organizations',
    '90': 'Civic and Social Organizations',
    '89': 'Religious Institutions',
    '107': 'Political Organizations',
    '131': 'Philanthropic Fundraising Services',
    '101': 'Fundraising',
    '2525': 'Grantmaking Foundations',
    // Personal Care and Household Products
    '25': 'Consumer Goods',
    // Professional Services
    '11': 'Business Consulting and Services',
    '80': 'Advertising Services',
    '2530': 'Advertising and Public Relations',
    '98': 'Public Relations and Communications Services',
    '97': 'Market Research',
    '2533': 'Marketing Services',
    '50': 'Architecture and Planning',
    '2535': 'Architects',
    '2536': 'Landscape Architects',
    '2537': 'Interior Design',
    '140': 'Graphic Design',
    '99': 'Design Services',
    '135': 'Engineering Services',
    '2541': 'Surveying and Mapping Services',
    '2542': 'Testing Laboratories',
    '2543': 'Environmental Quality Programs',
    '86': 'Environmental Services',
    '144': 'Renewable Energy Semiconductor Manufacturing',
    '70': 'Research Services',
    '114': 'Nanotechnology Research',
    '130': 'Think Tanks',
    '103': 'Writing and Editing',
    // Real Estate
    '44': 'Real Estate',
    '128': 'Commercial Real Estate',
    '2553': 'Real Estate Agents and Brokers',
    '2554': 'Residential Real Estate',
    // Retail
    '27': 'Retail',
    '2556': 'Retail Groceries',
    '22': 'Supermarkets',
    '2558': 'Retail Health and Personal Care Products',
    '2559': 'Retail Gasoline',
    '2560': 'Retail Apparel and Fashion',
    '2562': 'Retail Furniture and Home Furnishings',
    '2563': 'Retail Electronics',
    '2565': 'Retail Building Materials and Garden Equipment',
    '2567': 'Retail Motor Vehicles',
    '2568': 'Retail Office Supplies and Gifts',
    '2569': 'Retail Musical Instruments',
    '2570': 'Retail Books and Printed News',
    '2571': 'Retail Florists',
    '2572': 'Retail Office Equipment',
    '2573': 'Retail Pet Products',
    '2574': 'Retail Art Dealers',
    '38': 'Artists and Writers',
    '2576': 'Retail Recyclable Materials and Used Merchandise',
    '133': 'Wholesale',
    '138': 'Wholesale Office Equipment',
    '134': 'Wholesale Import and Export',
    // Technology, Information and Media
    '3': 'Computer Hardware Manufacturing',
    '4': 'Software Development',
    '2582': 'Software Publishers',
    '118': 'Computer and Network Security',
    '116': 'Supply Chain and Logistics',
    // Transportation, Logistics, Supply Chain
    '92': 'Transportation, Logistics, Supply Chain and Storage',
    '94': 'Airlines and Aviation',
    '2587': 'Air, Water, and Waste Program Management',
    '95': 'Maritime Transportation',
    '2589': 'Sea and Inland Shipping',
    '87': 'Freight and Package Transportation',
    '2591': 'Ground Passenger Transportation',
    '2592': 'Urban Transit Services',
    '2593': 'Interurban and Rural Bus Services',
    '2594': 'Taxi and Limousine Services',
    '2595': 'School and Employee Bus Services',
    '2596': 'Shuttles and Special Needs Transportation Services',
    '2597': 'Sightseeing Transportation',
    '2598': 'Pipeline Transportation',
    '2599': 'Truck Transportation',
    '93': 'Warehousing and Storage',
    '2601': 'Postal Services',
    '2602': 'Couriers and Express Delivery Services',
    // Travel Arrangements
    '30': 'Travel Arrangements',
    '2604': 'Travel Agencies',
    '2605': 'Tour Operators',
    // Utilities
    '59': 'Utilities',
    '2607': 'Electric Power Transmission, Control, and Distribution',
    '2608': 'Electric Power Generation',
    '2609': 'Hydroelectric Power Generation',
    '2610': 'Fossil Fuel Electric Power Generation',
    '2611': 'Nuclear Electric Power Generation',
    '2612': 'Solar Electric Power Generation',
    '2613': 'Wind Electric Power Generation',
    '2614': 'Geothermal Electric Power Generation',
    '2615': 'Biomass Electric Power Generation',
    '2616': 'Natural Gas Distribution',
    '2617': 'Water, Waste, Steam, and Air Conditioning Services',
    '2618': 'Water Supply and Irrigation Systems',
    '2619': 'Steam and Air-Conditioning Supply',
    '2620': 'Waste Collection',
    '2621': 'Waste Treatment and Disposal',
    // Wellness and Fitness Services
    '124': 'Wellness and Fitness Services',
    '2623': 'Gyms, Fitness, and Sports Centers',
    '2624': 'Wellness and Spa Services',
    // Museums, Historical Sites, and Zoos
    '37': 'Museums, Historical Sites, and Zoos',
    '2626': 'Museums',
    '2627': 'Historical Sites',
    '2628': 'Zoos and Botanical Gardens',
    // Libraries
    '85': 'Libraries',
    // Other legacy mappings for backwards compatibility
    '2': 'Think Tanks',
    '102': 'Program Development',
    '111': 'Artists and Writers',
    '121': 'Security and Investigations',
    '123': 'Outsourcing and Offshoring Consulting',
    '142': 'Wine and Spirits',
    '141': 'International Trade and Development',
  };
  
  const companySizeMap: Record<string, string> = {
    'SIZE_1': '1',
    'SIZE_2_TO_10': '2-10',
    'SIZE_11_TO_50': '11-50',
    'SIZE_51_TO_200': '51-200',
    'SIZE_201_TO_500': '201-500',
    'SIZE_501_TO_1000': '501-1,000',
    'SIZE_1001_TO_5000': '1,001-5,000',
    'SIZE_5001_TO_10000': '5,001-10,000',
    'SIZE_10001_OR_MORE': '10,001+',
  };

  switch (pivot) {
    case 'MEMBER_JOB_FUNCTION':
      return jobFunctionMap[value] || `Job Function ${value}`;
    case 'MEMBER_SENIORITY':
      return seniorityMap[value] || `Seniority ${value}`;
    case 'MEMBER_INDUSTRY':
      return industryMap[value] || `Industry ${value}`;
    case 'MEMBER_COMPANY_SIZE':
      return companySizeMap[value] || value.replace(/^SIZE_/i, '').replace(/_/g, ' ') || 'Unknown';
    case 'MEMBER_COUNTRY':
      return value.toUpperCase();
    case 'MEMBER_JOB_TITLE':
      return value || 'Unknown Job Title';
    default:
      return value || 'Unknown';
  }
}

// Helper to extract a name from URN when no lookup is available
function extractNameFromUrn(urn: string): string {
  if (!urn) return 'Unknown';
  const parts = urn.split(':');
  return parts[parts.length - 1] || 'Unknown';
}

// Normalize company URN to extract the numeric ID
// Supports: urn:li:organization:123, urn:li:company:123, urn:li:memberCompany:123
function normalizeCompanyUrn(urn: string): { id: string | null; originalUrn: string } {
  if (!urn) return { id: null, originalUrn: urn };
  
  const match = urn.match(/^urn:li:(organization|company|memberCompany):(\d+)$/);
  if (match) {
    return { id: match[2], originalUrn: urn };
  }
  
  // Fallback: try to extract any numeric ID at the end
  const numericMatch = urn.match(/:(\d+)$/);
  if (numericMatch) {
    return { id: numericMatch[1], originalUrn: urn };
  }
  
  return { id: null, originalUrn: urn };
}

async function handleRequest(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const { action, accessToken, params } = await req.json();
    console.log(`LinkedIn API action: ${action}`);

    // Access gate (member_access). Blocked users get nothing; FULL_ACCESS_ACTIONS
    // are limited to admins and full-access members.
    const memberAccess = accessToken && !ACCESS_EXEMPT_ACTIONS.has(action)
      ? await getMemberAccess(accessToken)
      : null;
    if (memberAccess?.status === 'blocked') {
      return new Response(JSON.stringify({ error: 'Your access to this dashboard has been turned off.' }), {
        status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    if (FULL_ACCESS_ACTIONS.has(action) && memberAccess?.allowedViews !== null && !(await isAdminRequest(req, accessToken)).admin) {
      return new Response(JSON.stringify({ error: 'This feature is available to full-access users only.' }), {
        status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    if (BUDGET_ACTIONS.has(action) && !memberAccess?.features.includes('pipelighter') && !(await isAdminRequest(req, accessToken)).admin) {
      return new Response(JSON.stringify({ error: 'Budgets are available to Pipelight team members only.' }), {
        status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    // Google Ads: an explicit feature, not implied by full access. Budget pacing
    // reads Google spend too, so it learns whether to include it.
    let googleAllowed = false;
    if (GOOGLE_ACTIONS.has(action) || action === 'get_budget_pacing' || action === 'get_budget_pacing_summary') {
      googleAllowed = !!memberAccess?.features.includes('google_ads') || (await isAdminRequest(req, accessToken)).admin;
      if (GOOGLE_ACTIONS.has(action) && !googleAllowed) {
        return new Response(JSON.stringify({ error: 'Google Ads is not enabled for your user.' }), {
          status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const readCreative = createCreativeReader(accessToken);

    switch (action) {
      // What the signed-in LinkedIn user may see. Admins always get everything.
      case 'get_my_access': {
        const mine = await getMemberAccess(accessToken);
        const { admin } = await isAdminRequest(req, accessToken);
        return new Response(JSON.stringify({
          memberId: mine.memberId,
          status: admin ? 'active' : mine.status,
          allowedViews: admin ? null : mine.allowedViews,
          features: admin ? MEMBER_FEATURES : mine.features,
          isAdmin: admin,
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      // Claude (MCP) tool calls of the last 30 days, newest first, for the Admin page.
      case 'admin_mcp_activity': {
        const { admin } = await isAdminRequest(req, accessToken);
        if (!admin) {
          return new Response(JSON.stringify({ error: 'Admins only' }), {
            status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const { data, error } = await supabaseClient
          .from('mcp_call_log')
          .select('id, member_id, action, account_id, params, ok, status, duration_ms, created_at')
          .gte('created_at', new Date(Date.now() - 30 * 86_400_000).toISOString())
          .order('created_at', { ascending: false })
          .limit(2000);
        if (error) {
          return new Response(JSON.stringify({ error: error.message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ calls: data || [] }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'admin_list_member_access':
      case 'admin_update_member_access': {
        const { admin, userId: adminId } = await isAdminRequest(req, accessToken);
        if (!admin) {
          return new Response(JSON.stringify({ error: 'Admins only' }), {
            status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        if (action === 'admin_list_member_access') {
          const { data, error } = await supabaseClient
            .from('member_access')
            .select('member_id, first_name, last_name, picture_url, profile_url, status, allowed_views, features, ad_accounts, ad_accounts_synced_at, first_seen_at, last_seen_at, updated_at')
            .order('last_seen_at', { ascending: false, nullsFirst: false });
          if (error) {
            return new Response(JSON.stringify({ error: error.message }), {
              status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ members: data || [], presetViews: CLIENT_PRESET_VIEWS, features: MEMBER_FEATURES }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const { memberId, status, allowedViews, features } = params || {};
        if (!memberId) {
          return new Response(JSON.stringify({ error: 'memberId is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString(), updated_by: adminId };
        if (status !== undefined) {
          if (status !== 'active' && status !== 'blocked') {
            return new Response(JSON.stringify({ error: 'status must be active or blocked' }), {
              status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          patch.status = status;
        }
        if (allowedViews !== undefined) {
          if (allowedViews !== null && !(Array.isArray(allowedViews) && allowedViews.every((v: unknown) => typeof v === 'string'))) {
            return new Response(JSON.stringify({ error: 'allowedViews must be null or a list of tab ids' }), {
              status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          patch.allowed_views = allowedViews;
        }
        if (features !== undefined) {
          if (!(Array.isArray(features) && features.every((f: unknown) => typeof f === 'string' && MEMBER_FEATURES.includes(f)))) {
            return new Response(JSON.stringify({ error: `features must be a list of: ${MEMBER_FEATURES.join(', ')}` }), {
              status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }
          patch.features = [...new Set(features)];
        }
        const { error } = await supabaseClient.from('member_access').update(patch).eq('member_id', String(memberId));
        if (error) {
          return new Response(JSON.stringify({ error: error.message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        accessByMember.delete(String(memberId));
        // Taking away Connect Claude, or switching access off, also disconnects
        // Claude now: the user's saved MCP keys stop resolving to a token.
        let mcpKeysRevoked = 0;
        if ((Array.isArray(features) && !features.includes('connect_claude')) || status === 'blocked') {
          mcpKeysRevoked = await revokeMcpKeys(String(memberId));
        }
        return new Response(JSON.stringify({ success: true, mcpKeysRevoked }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_auth_url': {
        const redirectUri = params?.redirectUri || `${req.headers.get('origin')}/callback`;

        // Keeps r_liteprofile because `get_profile` calls /v2/me, which requires
        // it — dropping it here would break this dashboard.
        //
        // The standalone MCP product asks for the OIDC set instead
        // (openid profile email …) from its own `mcp-auth` function. The two are
        // mutually exclusive: r_liteprofile is deprecated and ungrantable for
        // apps created after Aug 2023, and requesting it alongside `openid`
        // returns unauthorized_scope_error. That is why the product has its own
        // authorize call rather than a flag on this one.
        const scope = 'r_liteprofile r_ads r_ads_reporting rw_ads w_member_social r_marketing_leadgen_automation';
        const state = crypto.randomUUID();
        
        const authUrl = `https://www.linkedin.com/oauth/v2/authorization?` +
          `response_type=code&` +
          `client_id=${LINKEDIN_CLIENT_ID}&` +
          `redirect_uri=${encodeURIComponent(redirectUri)}&` +
          `state=${state}&` +
          `scope=${encodeURIComponent(scope)}`;

        return new Response(JSON.stringify({ authUrl, state }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'exchange_token': {
        const { code, redirectUri } = params;
        
        const tokenResponse = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code,
            redirect_uri: redirectUri,
            client_id: LINKEDIN_CLIENT_ID!,
            client_secret: LINKEDIN_CLIENT_SECRET!,
          }),
        });

        const tokenData = await tokenResponse.json();
        console.log('Token exchange result:', tokenResponse.ok ? 'success' : 'failed');
        
        return new Response(JSON.stringify(tokenData), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'sync_mcp_token': {
        const { apiKey, linkedinToken } = params || {};
        if (!apiKey || !linkedinToken) {
          return new Response(JSON.stringify({ error: 'apiKey and linkedinToken required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        // Issuing an MCP key is the connect_claude feature. The token arrives in
        // params, not top-level, so the gate above did not check it.
        const mcpAccess = await getMemberAccess(linkedinToken);
        if (
          mcpAccess.status === 'blocked' ||
          (!mcpAccess.features.includes('connect_claude') && !(await isAdminRequest(req, linkedinToken)).admin)
        ) {
          return new Response(JSON.stringify({ error: 'Connect to Claude is not enabled for your user.' }), {
            status: 403,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const { error } = await supabaseClient.from('mcp_api_keys').upsert(
          { api_key: apiKey, linkedin_token: linkedinToken, updated_at: new Date().toISOString() },
          { onConflict: 'api_key' }
        );
        if (error) {
          console.error('MCP token sync failed:', error);
          return new Response(JSON.stringify({ error: error.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      // The standalone MCP product's auth actions (linkedin_signin,
      // connect_linkedin, link_mcp_key, revoke_mcp_key) live in that product's
      // own repo — geryslov/ads-manager-hub-2bd81d31, function `mcp-auth`.
      // They are deliberately NOT here: this function is the shared LinkedIn
      // reporting surface, and the product should not need a fork of it.

      case 'publish_weekly_report': {
        const authHeader = req.headers.get('Authorization') || '';
        const jwt = authHeader.replace(/^Bearer\s+/i, '');
        const { data: userData, error: authErr } = await supabaseClient.auth.getUser(jwt);
        if (authErr || !userData?.user) {
          return new Response(JSON.stringify({ error: 'Not authenticated' }), {
            status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const {
          accountId, clientName, weekStart, weekEnd,
          narrativeMarkdown, kpiSnapshot, rawData,
        } = params || {};
        if (!accountId || !clientName || !weekStart || !weekEnd || !narrativeMarkdown || !kpiSnapshot) {
          return new Response(JSON.stringify({ error: 'Missing required fields' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const shareToken = crypto.randomUUID().replace(/-/g, '');
        const { data: inserted, error } = await supabaseClient
          .from('published_reports')
          .insert({
            share_token: shareToken,
            user_id: userData.user.id,
            account_id: accountId,
            client_name: clientName,
            week_start: weekStart,
            week_end: weekEnd,
            narrative_markdown: narrativeMarkdown,
            kpi_snapshot: kpiSnapshot,
            raw_data: rawData || null,
          })
          .select('id, share_token, published_at')
          .single();
        if (error) {
          console.error('publish_weekly_report insert failed:', error);
          return new Response(JSON.stringify({ error: error.message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const origin = req.headers.get('origin') || '';
        return new Response(JSON.stringify({
          id: inserted.id,
          shareToken: inserted.share_token,
          publishedAt: inserted.published_at,
          publicUrl: origin ? `${origin}/report/${inserted.share_token}` : `/report/${inserted.share_token}`,
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'list_published_reports': {
        const authHeader = req.headers.get('Authorization') || '';
        const jwt = authHeader.replace(/^Bearer\s+/i, '');
        const { data: userData, error: authErr } = await supabaseClient.auth.getUser(jwt);
        if (authErr || !userData?.user) {
          return new Response(JSON.stringify({ error: 'Not authenticated' }), {
            status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const { accountId } = params || {};
        let query = supabaseClient
          .from('published_reports')
          .select('id, share_token, account_id, client_name, week_start, week_end, published_at, revoked_at')
          .eq('user_id', userData.user.id)
          .order('published_at', { ascending: false })
          .limit(50);
        if (accountId) query = query.eq('account_id', accountId);
        const { data, error } = await query;
        if (error) {
          console.error('list_published_reports failed:', error);
          return new Response(JSON.stringify({ error: error.message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ reports: data || [] }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'revoke_published_report': {
        const authHeader = req.headers.get('Authorization') || '';
        const jwt = authHeader.replace(/^Bearer\s+/i, '');
        const { data: userData, error: authErr } = await supabaseClient.auth.getUser(jwt);
        if (authErr || !userData?.user) {
          return new Response(JSON.stringify({ error: 'Not authenticated' }), {
            status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const { reportId } = params || {};
        if (!reportId) {
          return new Response(JSON.stringify({ error: 'reportId required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const { error } = await supabaseClient
          .from('published_reports')
          .update({ revoked_at: new Date().toISOString() })
          .eq('id', reportId)
          .eq('user_id', userData.user.id);
        if (error) {
          console.error('revoke_published_report failed:', error);
          return new Response(JSON.stringify({ error: error.message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_profile': {
        const profileResponse = await fetch('https://api.linkedin.com/v2/me', {
          headers: { 'Authorization': `Bearer ${accessToken}` },
        });
        const profile = await profileResponse.json();

        return new Response(JSON.stringify(profile), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_ad_accounts': {
        const accountsMap = new Map<string, any>();
        const userRoles = new Map<string, { role: string; accessSource: string }>();
        let adAccountUsersOk = false;
        
        // Step 1: Try REST adAccountUsers?q=authenticatedUser (includes Business Manager accounts)
        // Retry on 429 with backoff so rate limiting doesn't strip write access from every account.
        const fetchAdAccountUsers = async (): Promise<Response> => {
          const delays = [0, 600, 1500, 3000];
          let last: Response | null = null;
          for (const d of delays) {
            if (d) await new Promise(r => setTimeout(r, d));
            last = await fetch(
              'https://api.linkedin.com/rest/adAccountUsers?q=authenticatedUser',
              {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'LinkedIn-Version': LINKEDIN_VERSION,
                  'X-Restli-Protocol-Version': '2.0.0',
                },
              }
            );
            if (last.status !== 429) return last;
            console.log(`[get_ad_accounts] adAccountUsers 429, retrying after ${d}ms backoff...`);
          }
          return last as Response;
        };

        try {
          const usersResponse = await fetchAdAccountUsers();
          
          if (usersResponse.ok) {
            adAccountUsersOk = true;
            const usersData = await usersResponse.json();
            const userElements = usersData?.elements || [];
            console.log(`[get_ad_accounts] adAccountUsers returned ${userElements.length} account-user mappings`);
            
            // Store user role info for each account
            for (const el of userElements) {
              const accountUrn = el.account || '';
              const accountId = accountUrn.split(':').pop();
              if (accountId) {
                userRoles.set(accountId, { role: el.role || 'UNKNOWN', accessSource: 'authenticatedUser' });
              }
            }
          } else {
            console.log(`[get_ad_accounts] adAccountUsers failed after retries: ${usersResponse.status}`);
          }
        } catch (err) {
          console.error('[get_ad_accounts] Error fetching adAccountUsers:', err);
        }
        
        // Step 2: Fetch all accounts via search (main discovery method)
        try {
          const searchResponse = await fetch(
            'https://api.linkedin.com/v2/adAccountsV2?q=search&search.status.values[0]=ACTIVE',
            { headers: { 'Authorization': `Bearer ${accessToken}` } }
          );
          
          if (searchResponse.ok) {
            const searchData = await searchResponse.json();
            const searchElements = searchData?.elements || [];
            console.log(`[get_ad_accounts] adAccountsV2 search returned ${searchElements.length} accounts`);
            
            for (const acc of searchElements) {
              if (acc.id) {
                const accId = String(acc.id);
                const roleInfo = userRoles.get(accId);
                acc.userRole = roleInfo?.role || 'DIRECT_ACCESS';
                acc.accessSource = roleInfo?.accessSource || 'search';
                accountsMap.set(accId, acc);
              }
            }
          }
        } catch (err) {
          console.error('[get_ad_accounts] Error fetching via search:', err);
        }
        
        // Step 3: For any accounts in userRoles but not in search, try to fetch individually
        const missingAccountIds = [...userRoles.keys()].filter(id => !accountsMap.has(id));
        if (missingAccountIds.length > 0) {
          console.log(`[get_ad_accounts] Fetching ${missingAccountIds.length} accounts not in search results...`);
          
          for (const accId of missingAccountIds) {
            try {
              const accResponse = await fetch(
                `https://api.linkedin.com/v2/adAccountsV2/${accId}`,
                { headers: { 'Authorization': `Bearer ${accessToken}` } }
              );
              
              if (accResponse.ok) {
                const acc = await accResponse.json();
                if (acc && acc.status === 'ACTIVE') {
                  const roleInfo = userRoles.get(accId);
                  acc.userRole = roleInfo?.role || 'UNKNOWN';
                  acc.accessSource = 'authenticatedUser';
                  accountsMap.set(accId, acc);
                  console.log(`[get_ad_accounts] Added Business Manager account: ${acc.name || accId}`);
                }
              }
            } catch (err) {
              // Silently continue if individual fetch fails
            }
          }
        }
        
        // Roles that allow write operations (create/update campaigns, targeting, etc.)
        const writeCapableRoles = ['ACCOUNT_MANAGER', 'CAMPAIGN_MANAGER', 'CREATIVE_MANAGER'];
        
        // Combine and filter for ACTIVE status, add canWrite, accountUrn, and type
        const allAccounts = Array.from(accountsMap.values())
          .filter((acc: any) => acc.status === 'ACTIVE')
          .map((acc: any) => {
            const role = acc.userRole || 'UNKNOWN';
            // If adAccountUsers failed (rate limit, etc), we can't verify role. Fall back to
            // optimistic canWrite=true for accounts found via search — LinkedIn will reject
            // the actual write call if the user lacks permission. Better than blocking everyone.
            const canWrite = writeCapableRoles.includes(role) || role === 'DIRECT_ACCESS';
            return {
              id: String(acc.id),
              accountUrn: `urn:li:sponsoredAccount:${acc.id}`,
              name: acc.name || `Account ${acc.id}`,
              currency: acc.currency || 'USD',
              status: acc.status,
              type: acc.type || 'UNKNOWN',
              userRole: role,
              accessSource: acc.accessSource || 'unknown',
              canWrite,
            };
          });
        
        console.log(`[get_ad_accounts] adAccountUsers ok: ${adAccountUsersOk}`);
        console.log(`[get_ad_accounts] Total unique accounts: ${allAccounts.length}`);
        console.log(`[get_ad_accounts] Accounts with write access: ${allAccounts.filter(a => a.canWrite).length}`);

        // Remember which ad accounts this member can see, for the Admin page.
        // Skipped on an empty list so a LinkedIn hiccup does not wipe it.
        if (allAccounts.length > 0 && accessToken) {
          try {
            const who = await resolveMember(accessToken);
            if (who) {
              await supabaseClient.from('member_access').update({
                ad_accounts: allAccounts.map(a => ({ id: a.id, name: a.name, role: a.userRole })),
                ad_accounts_synced_at: new Date().toISOString(),
              }).eq('member_id', who.id);
            }
          } catch (e) {
            console.warn('[get_ad_accounts] could not record accounts:', (e as Error).message);
          }
        }

        
        return new Response(JSON.stringify({ elements: allAccounts }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_campaigns': {
        const { accountId, status } = params || {};
        const baseUrl = `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}` +
          (status ? `&search.status.values[0]=${status}` : '');

        // Paginate — LinkedIn defaults to 10 per page, so newly launched campaigns
        // on accounts with >10 campaigns won't show up without explicit pagination.
        const pageSize = 100;
        let start = 0;
        const allElements: any[] = [];
        let lastPayload: any = null;
        for (let i = 0; i < 50; i++) { // hard cap = 5000 campaigns
          const pageUrl = `${baseUrl}&start=${start}&count=${pageSize}`;
          const resp = await fetch(pageUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
          });
          const payload = await resp.json();
          lastPayload = payload;
          const els = payload?.elements || [];
          allElements.push(...els);
          if (els.length < pageSize) break;
          start += pageSize;
        }
        console.log(`Campaigns fetched: ${allElements.length} (paginated)`);

        return new Response(JSON.stringify({ ...lastPayload, elements: allElements }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }


      case 'get_analytics': {
        const { accountId, campaignIds, dateRange } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];

        // Parse dates by splitting string to avoid timezone issues
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        let url = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=DAILY&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens`;
        
        if (campaignIds?.length) {
          campaignIds.forEach((id: string, i: number) => {
            url += `&campaigns[${i}]=urn:li:sponsoredCampaign:${id}`;
          });
        }
        
        const analyticsResponse = await fetch(url, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
        });
        const analytics = await analyticsResponse.json();
        console.log('Analytics fetched:', analytics.elements?.length || 0);
        
        return new Response(JSON.stringify(analytics), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_account_targeting_lists': {
        try {
          const result = await fetchAccountLists(accessToken, params?.accountId, LINKEDIN_VERSION);
          return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (error) {
          return new Response(JSON.stringify({ error: (error as Error).message }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
      }

      case 'get_audiences': {
        const { accountId } = params || {};
        const audiencesResponse = await fetch(
          `https://api.linkedin.com/v2/dmpSegments?q=account&account=urn:li:sponsoredAccount:${accountId}`,
          { headers: { 'Authorization': `Bearer ${accessToken}` } }
        );
        const audiences = await audiencesResponse.json();
        console.log('Audiences fetched:', audiences.elements?.length || 0);
        
        return new Response(JSON.stringify(audiences), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_creatives': {
        const { accountId, status } = params || {};
        // Optional status filter (e.g. ACTIVE) — dramatically fewer pages on large
        // accounts, so the source list loads much faster than pulling every status.
        const baseUrl = `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}` +
          (status ? `&search.status.values[0]=${status}` : '');

        // Paginate — with no count LinkedIn returns only 10, so newly created and
        // recent creatives on any account with >10 creatives are invisible.
        // Mirror get_campaigns: page through everything with start/count.
        const pageSize = 100;
        let start = 0;
        const allElements: any[] = [];
        let lastPayload: any = null;
        for (let i = 0; i < 100; i++) { // hard cap = 10,000 creatives
          const pageUrl = `${baseUrl}&start=${start}&count=${pageSize}`;
          const resp = await fetch(pageUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
          });
          const payload = await resp.json();
          lastPayload = payload;
          const els = payload?.elements || [];
          allElements.push(...els);
          if (els.length < pageSize) break;
          start += pageSize;
        }
        console.log(`Creatives fetched: ${allElements.length} (paginated)`);

        // Attach a normalized content reference (ugcPost/share/activity URN) to each
        // creative. The frontend uses this to let creatives that share content — e.g.
        // a copy and its source — share a display name, so drafts with no analytics
        // name can inherit their source's resolved name instead of showing an ID.
        const extractRef = (c: any): string => {
          if (typeof c?.reference === 'string' && c.reference) return c.reference;
          if (c?.content && typeof c.content === 'object' && typeof c.content.reference === 'string') return c.content.reference;
          try {
            const m = JSON.stringify(c ?? {}).match(/urn:li:(?:ugcPost|share|activity):[0-9]+/);
            if (m) return m[0];
          } catch { /* ignore */ }
          return '';
        };
        const enriched = allElements.map((c) => ({ ...c, reference: extractRef(c) }));

        // Resolve friendly names. The legacy adCreativesV2 list does not return a
        // usable name for sponsored content (that is why creatives showed as IDs),
        // but the versioned REST creative object does (its `name` field — the same
        // one the copy action reads). Batch-GET the REST creatives to pull names.
        try {
          const ids = enriched.map((c) => (c.id ?? '').toString()).filter(Boolean);
          const nameById: Record<string, string> = {};
          const restHeaders = {
            'Authorization': `Bearer ${accessToken}`,
            'LinkedIn-Version': CREATIVE_READ_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          };
          for (let i = 0; i < ids.length; i += 50) {
            const chunk = ids.slice(i, i + 50);
            const idList = chunk
              .map((id) => encodeURIComponent(`urn:li:sponsoredCreative:${id}`))
              .join(',');
            const batchUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives?ids=List(${idList})`;
            const batchResp = await fetch(batchUrl, { headers: restHeaders });
            if (!batchResp.ok) {
              console.log(`[get_creatives] name batch-get failed: HTTP ${batchResp.status}`);
              continue;
            }
            const batchJson = await batchResp.json();
            const results = batchJson?.results || {};
            for (const [urn, obj] of Object.entries<any>(results)) {
              const cid = urn.split(':').pop() || '';
              const nm = obj?.name;
              if (cid && typeof nm === 'string' && nm.trim()) nameById[cid] = nm.trim();
            }
          }
          const resolvedCount = Object.keys(nameById).length;
          console.log(`[get_creatives] resolved ${resolvedCount}/${ids.length} names via REST`);
          for (const c of enriched) {
            const nm = nameById[(c.id ?? '').toString()];
            if (nm) c.name = nm; // overlay the friendly name onto the element
          }
        } catch (e) {
          console.error('[get_creatives] name resolution error:', e);
        }

        // Metadata is only returned by individual GETs, never list/batch finders.
        await mapWithConcurrency(enriched.slice(0, 200), 8, async (c) => {
          try {
            const response = await readCreative(String(accountId), String(c.id).split(':').pop() || '');
            if (!response.ok) { await response.body?.cancel(); return; }
            const detail = await response.json();
            const copy = metadataCopy(detail);
            Object.assign(c, { metadata: detail.metadata, imageUrl: copy.imageUrl || c.imageUrl, assetUrl: copy.assetUrl || undefined });
            if (!c.name) c.name = detail.name || copy.headline || copy.introText.slice(0, 80);
          } catch { /* retain original creative */ }
        });

        // Second pass: many sponsored ads have no `name` set — their real label is the
        // underlying post's text. Resolve it via /v2/ugcPosts (the non-partner-gated
        // endpoint), bounded + concurrency-limited so big accounts stay responsive.
        try {
          const needText = enriched.filter(
            (c) => !c.name && typeof c.reference === 'string' &&
              (c.reference.includes('ugcPost') || c.reference.includes('share')),
          );
          const MAX_TEXT = 200;
          const CONCURRENCY = 8;
          const targets = needText.slice(0, MAX_TEXT);
          const textByRef = new Map<string, string>();

          for (let i = 0; i < targets.length; i += CONCURRENCY) {
            const chunk = targets.slice(i, i + CONCURRENCY);
            await Promise.all(chunk.map(async (c) => {
              const ref: string = c.reference;
              if (textByRef.has(ref)) { c.name = textByRef.get(ref)!; return; }
              const isUgc = ref.includes('ugcPost');
              const url = isUgc
                ? `https://api.linkedin.com/v2/ugcPosts/${encodeURIComponent(ref)}`
                : `https://api.linkedin.com/v2/shares/${encodeURIComponent(ref)}`;
              try {
                const r = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` } });
                if (!r.ok) return;
                const d = await r.json();
                const raw = d?.specificContent?.['com.linkedin.ugc.ShareContent']?.shareCommentary?.text
                  || d?.text?.text || d?.commentary || '';
                const text = String(raw).replace(/\s+/g, ' ').trim();
                if (text) {
                  const label = text.length > 80 ? `${text.slice(0, 80)}…` : text;
                  textByRef.set(ref, label);
                  c.name = label;
                }
              } catch { /* leave unnamed */ }
            }));
          }
          console.log(`[get_creatives] resolved ${textByRef.size} post-text names (of ${needText.length} needed)`);
        } catch (e) {
          console.error('[get_creatives] post-text resolution error:', e);
        }

        return new Response(JSON.stringify({ ...lastPayload, elements: enriched }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_ad_preview': {
        // Rendered ad preview (iframe URL) for one creative via /rest/adPreviews.
        const { accountId: pvAccount, creativeId: pvCreative } = params || {};
        if (!pvAccount || !pvCreative) {
          return new Response(JSON.stringify({ error: 'accountId and creativeId are required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const pvId = String(pvCreative).replace(/\D/g, '');
        const creativeUrn = encodeURIComponent(`urn:li:sponsoredCreative:${pvId}`);
        const accountUrn = encodeURIComponent(`urn:li:sponsoredAccount:${String(pvAccount).replace(/\D/g, '')}`);
        const pvRes = await fetch(
          `https://api.linkedin.com/rest/adPreviews?q=creative&creative=${creativeUrn}&account=${accountUrn}`,
          { headers: { Authorization: `Bearer ${accessToken}`, 'LinkedIn-Version': CREATIVE_READ_VERSION, 'X-Restli-Protocol-Version': '2.0.0' } },
        );
        const pvText = await pvRes.text();
        let pvJson: any = {};
        try { pvJson = JSON.parse(pvText); } catch (_e) { pvJson = { raw: pvText }; }
        if (!pvRes.ok) {
          return new Response(JSON.stringify({ error: pvJson?.message || `LinkedIn ${pvRes.status}`, status: pvRes.status }), {
            status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const previews = (pvJson.elements || []).map((el: any) => {
          const html: string = el.preview || '';
          const src = html.match(/src=["']([^"']+)["']/)?.[1]?.replace(/&amp;/g, '&');
          return { url: src || undefined, html: src ? undefined : html || undefined, platform: el.platform || undefined };
        });
        return new Response(JSON.stringify({ previews }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_ad_copy': {
        // Ad copy per creative: intro text (the post commentary), headline,
        // description, destination URL and CTA label.
        //
        // For sponsored content the copy lives on the underlying post, not on the
        // creative, so references are resolved through /v2/ugcPosts and /v2/shares —
        // the non-partner-gated endpoints. (/rest/posts returns 403
        // partnerApiPostsExternal without Marketing Partner status; see CLAUDE.md →
        // Known constraints. That gate costs us thumbnails, not text.)
        // For non-post formats (text, spotlight, follower, jobs, message ads) the
        // copy is on the creative itself, in variables.data.
        const {
          accountId: copyAccountId,
          status: copyStatus,
          campaignIds: copyCampaignIds,
          creativeIds: copyCreativeIds,
          limit: copyLimit,
        } = params || {};

        if (!copyAccountId) {
          return new Response(JSON.stringify({ error: 'accountId is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const copyMax = Math.min(Math.max(Number(copyLimit) || 100, 1), 500);
        const idOf = (v: any) => String(v ?? '').split(':').pop() || '';
        const wantCampaigns = new Set(
          (Array.isArray(copyCampaignIds) ? copyCampaignIds : []).map(idOf).filter(Boolean),
        );
        const wantCreatives = new Set(
          (Array.isArray(copyCreativeIds) ? copyCreativeIds : []).map(idOf).filter(Boolean),
        );

        // ── 1. List creatives (paginated, same shape as get_creatives) ──────────
        const copyBase = `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${copyAccountId}` +
          (copyStatus ? `&search.status.values[0]=${copyStatus}` : '');
        const copyAll: any[] = [];
        for (let i = 0, start = 0; i < 100; i++, start += 100) {
          const r = await fetch(`${copyBase}&start=${start}&count=100`, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
          });
          if (!r.ok) {
            const errText = await r.text();
            if (start === 0) {
              return new Response(JSON.stringify({
                error: `LinkedIn adCreativesV2 error ${r.status}`,
                details: errText.slice(0, 300),
              }), { status: r.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
            }
            break;
          }
          const p = await r.json();
          const els = p?.elements || [];
          copyAll.push(...els);
          if (els.length < 100) break;
        }

        const copySelected = copyAll.filter((c: any) => {
          const cid = idOf(c?.id);
          const campId = idOf(c?.campaign);
          if (wantCreatives.size && !wantCreatives.has(cid)) return false;
          if (wantCampaigns.size && !wantCampaigns.has(campId)) return false;
          return true;
        }).slice(0, copyMax);

        console.log(`[get_ad_copy] ${copyAll.length} creatives fetched, ${copySelected.length} selected`);

        const extractCopyRef = (c: any): string => {
          if (typeof c?.reference === 'string' && c.reference) return c.reference;
          if (typeof c?.content?.reference === 'string') return c.content.reference;
          try {
            const m = JSON.stringify(c ?? {}).match(/urn:li:(?:ugcPost|share|activity):[0-9]+/);
            if (m) return m[0];
          } catch { /* ignore */ }
          return '';
        };
        const clean = (v: any): string => (typeof v === 'string' ? v.replace(/\r/g, '').trim() : '');

        // Copy carried directly on the creative — everything that is not a
        // sponsored post. Each variant stores its text under its own key.
        const copyFromVariables = (c: any) => {
          const d = c?.variables?.data || {};
          const v = (k: string) => d[`com.linkedin.ads.${k}`];
          const out: any = { adType: c?.type || 'UNKNOWN' };

          const textAd = v('TextAdCreativeVariables');
          const spotlight = v('SpotlightCreativeVariables');
          const follower = v('FollowerCreativeVariables');
          const jobs = v('JobsCreativeVariables');
          const inMail = v('SponsoredInMailCreativeVariables') || v('MessageAdCreativeVariables');
          const carousel = v('CarouselCreativeVariables') || v('CarouselAdCreativeVariables');

          if (textAd) {
            out.adType = 'TEXT_AD';
            out.headline = clean(textAd.title);
            out.introText = clean(textAd.text);
            out.destinationUrl = clean(textAd.landingPage);
          } else if (spotlight) {
            out.adType = 'SPOTLIGHT_AD';
            out.headline = clean(spotlight.headline);
            out.introText = clean(spotlight.description);
            out.ctaLabel = clean(spotlight.callToAction || spotlight.ctaLabel);
            out.destinationUrl = clean(spotlight.landingPage);
          } else if (follower) {
            out.adType = 'FOLLOWER_AD';
            out.headline = clean(follower.headline);
            out.introText = clean(follower.description);
            out.ctaLabel = clean(follower.callToAction || follower.ctaLabel);
          } else if (jobs) {
            out.adType = 'JOBS_AD';
            out.headline = clean(jobs.headline);
            out.introText = clean(jobs.description);
          } else if (inMail) {
            out.adType = 'MESSAGE_AD';
            out.headline = clean(inMail.subject);
            out.introText = clean(inMail.body);
            out.ctaLabel = clean(inMail.ctaLabel || inMail.actionButtonLabel);
          } else if (carousel) {
            out.adType = 'CAROUSEL_AD';
            out.headline = clean(carousel.headline);
            out.cardCount = Array.isArray(carousel.cards) ? carousel.cards.length : undefined;
          }
          return out;
        };

        // ── 2. REST creatives: friendly name + the lead gen CTA label ───────────
        const copyRestById: Record<string, { name?: string; ctaLabel?: string; destination?: string }> = {};
        try {
          const restHeaders = {
            'Authorization': `Bearer ${accessToken}`,
            'LinkedIn-Version': CREATIVE_READ_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          };
          const copyIds = copySelected.map((c: any) => idOf(c?.id)).filter(Boolean);
          for (let i = 0; i < copyIds.length; i += 50) {
            const idList = copyIds.slice(i, i + 50)
              .map((id: string) => encodeURIComponent(`urn:li:sponsoredCreative:${id}`))
              .join(',');
            const resp = await fetch(
              `https://api.linkedin.com/rest/adAccounts/${copyAccountId}/creatives?ids=List(${idList})`,
              { headers: restHeaders },
            );
            if (!resp.ok) {
              console.log(`[get_ad_copy] REST batch-get failed: HTTP ${resp.status}`);
              await resp.text();
              continue;
            }
            const json = await resp.json();
            for (const [urn, obj] of Object.entries<any>(json?.results || {})) {
              const cid = idOf(urn);
              if (!cid) continue;
              copyRestById[cid] = {
                name: clean(obj?.name) || undefined,
                ctaLabel: clean(obj?.leadgenCallToAction?.label) || undefined,
                destination: clean(obj?.leadgenCallToAction?.destination) || undefined,
              };
            }
          }
        } catch (e) {
          console.error('[get_ad_copy] REST creative lookup error:', e);
        }

        const metadataById = new Map<string, ReturnType<typeof metadataCopy>>();
        const metadataErrors: Array<{ creativeId: string; status: number }> = [];
        await mapWithConcurrency(copySelected, 8, async (c: any) => {
          const id = idOf(c.id);
          try {
            const response = await readCreative(String(copyAccountId), id);
            if (!response.ok) { metadataErrors.push({ creativeId: id, status: response.status }); await response.body?.cancel(); return; }
            const detail = await response.json();
            metadataById.set(id, metadataCopy(detail));
            if (detail.name) copyRestById[id] = { ...copyRestById[id], name: detail.name };
          } catch { metadataErrors.push({ creativeId: id, status: 0 }); }
        });

        // ── 3. Resolve post copy per unique content reference ───────────────────
        type PostCopy = {
          introText: string; headline: string; description: string; destinationUrl: string;
        };
        const copyByRef = new Map<string, PostCopy>();
        const copyRefs = [...new Set(
          copySelected.filter((c: any) => { const m = metadataById.get(idOf(c.id)); return !m?.introText || !m?.headline || !m?.description || !m?.destinationUrl; }).map(extractCopyRef).filter((r: string) =>
            r.includes('ugcPost') || r.includes('share') || r.includes('activity')),
        )] as string[];

        const CONCURRENCY = 8;
        let copyRefFailures = 0;
        // Keep the status. "Empty copy" and "LinkedIn refused the post" are very
        // different answers, and indistinguishable once the response is discarded.
        const copyRefErrors: Array<{ reference: string; status: number; message: string }> = [];
        for (let i = 0; i < copyRefs.length; i += CONCURRENCY) {
          await Promise.all(copyRefs.slice(i, i + CONCURRENCY).map(async (ref) => {
            const isUgc = ref.includes('ugcPost');
            const url = isUgc
              ? `https://api.linkedin.com/v2/ugcPosts/${encodeURIComponent(ref)}`
              : `https://api.linkedin.com/v2/shares/${encodeURIComponent(ref)}`;
            try {
              const r = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` } });
              if (!r.ok) {
                const body = await r.text();
                copyRefFailures++;
                copyRefErrors.push({ reference: ref, status: r.status, message: body.slice(0, 200) });
                return;
              }
              const d = await r.json();
              let entry: PostCopy;
              if (isUgc) {
                const sc = d?.specificContent?.['com.linkedin.ugc.ShareContent'];
                const media = sc?.media?.[0] || {};
                entry = {
                  introText: clean(sc?.shareCommentary?.text),
                  headline: clean(media?.title?.text),
                  description: clean(media?.description?.text),
                  destinationUrl: clean(media?.originalUrl),
                };
              } else {
                const ce = d?.content?.contentEntities?.[0] || {};
                entry = {
                  introText: clean(d?.text?.text || d?.commentary),
                  headline: clean(d?.content?.title || ce?.title),
                  description: clean(d?.content?.description || ce?.description),
                  destinationUrl: clean(ce?.entityLocation || d?.content?.landingPageUrl),
                };
              }
              copyByRef.set(ref, entry);
            } catch (e) {
              copyRefFailures++;
              copyRefErrors.push({ reference: ref, status: 0, message: String(e).slice(0, 200) });
            }
          }));
        }
        console.log(`[get_ad_copy] resolved ${copyByRef.size}/${copyRefs.length} post references (${copyRefFailures} failed)`);

        // ── 3b. Message Ad content (subject, body, sender, CTA) ─────────────────
        const messageByRef = new Map<string, MessageAdContent>();
        const messageErrors: Array<{ reference: string; status: number }> = [];
        const messageRefs = [...new Set(copySelected.map(extractCopyRef).filter(isInMailRef))] as string[];
        await mapWithConcurrency(messageRefs, 8, async (ref: string) => {
          try {
            const r = await readInMailContent(accessToken, ref);
            if (r.content) messageByRef.set(ref, r.content); else messageErrors.push({ reference: ref, status: r.status });
          } catch { messageErrors.push({ reference: ref, status: 0 }); }
        });
        if (messageRefs.length) console.log(`[get_ad_copy] message content ${messageByRef.size}/${messageRefs.length}`);

        // ── 4. Merge ───────────────────────────────────────────────────────────
        const copyElements = copySelected.map((c: any) => {
          const creativeId = idOf(c?.id);
          const ref = extractCopyRef(c);
          const fromVars = copyFromVariables(c);
          const post = copyByRef.get(ref);
          const rest = copyRestById[creativeId] || {};

          const metadata = metadataById.get(creativeId);
          const msg = messageByRef.get(ref);
          const introText = msg?.bodyText || metadata?.introText || post?.introText || fromVars.introText || '';
          const headline = msg?.subject || metadata?.headline || post?.headline || fromVars.headline || '';
          return {
            creativeId,
            campaignId: idOf(c?.campaign),
            status: c?.status || '',
            adType: msg ? (msg.messageType === 'CONVERSATION' ? 'CONVERSATION_AD' : 'MESSAGE_AD') : fromVars.adType,
            name: rest.name || '',
            reference: ref || undefined,
            introText,
            headline,
            description: metadata?.description || post?.description || '',
            destinationUrl: msg?.destinationUrl || metadata?.destinationUrl || post?.destinationUrl || fromVars.destinationUrl || '',
            adFormat: metadata?.adFormat || undefined,
            assetUrl: metadata?.assetUrl || undefined,
            imageUrl: metadata?.imageUrl || undefined,
            ctaLabel: rest.ctaLabel || msg?.ctaLabel || fromVars.ctaLabel || '',
            leadFormUrn: rest.destination && rest.destination.includes('adForm') ? rest.destination : undefined,
            cardCount: fromVars.cardCount,
            message: msg ? {
              type: msg.messageType, subject: msg.subject, bodyText: msg.bodyText, bodyHtml: msg.bodyHtml,
              sender: msg.sender, footer: msg.footer, conversationUrn: msg.conversationUrn || undefined,
            } : undefined,
            // A creative with a reference we could not resolve is not "no copy" —
            // say so, so callers do not report an empty ad as an empty ad.
            copyResolved: !!(introText || headline) ,
          };
        });

        return new Response(JSON.stringify({
          accountId: String(copyAccountId),
          count: copyElements.length,
          totalCreatives: copyAll.length,
          truncated: copyAll.length > copySelected.length && !wantCreatives.size && !wantCampaigns.size,
          unresolvedReferences: copyRefFailures,
          resolutionErrors: copyRefErrors.slice(0, 5),
          metadataErrors: metadataErrors.slice(0, 5),
          messageAds: { found: messageRefs.length, resolved: messageByRef.size, errors: messageErrors.slice(0, 5) },
          creativeApiVersion: CREATIVE_READ_VERSION,
          elements: copyElements,
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'probe_ad_copy_sources': {
        // Diagnostic for get_ad_copy. Ad copy lives on the post behind a creative's
        // content reference, and every endpoint we try can fail for a different
        // reason (deprecated, partner-gated, or missing an OAuth scope) — all of
        // which look identical from the outside once the status code is discarded.
        // This action keeps the status and body, so "empty copy" becomes a
        // specific, quotable failure. Read-only.
        const { accountId: probeAccountId, creativeId: probeCreativeId } = params || {};
        if (!probeAccountId) {
          return new Response(JSON.stringify({ error: 'accountId is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const probeIdOf = (v: any) => String(v ?? '').split(':').pop() || '';
        const probeList = await fetch(
          `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${probeAccountId}&count=100`,
          { headers: { 'Authorization': `Bearer ${accessToken}` } },
        );
        if (!probeList.ok) {
          const t = await probeList.text();
          return new Response(JSON.stringify({
            error: `adCreativesV2 failed: ${probeList.status}`, details: t.slice(0, 300),
          }), { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const probeEls = (await probeList.json())?.elements || [];

        const probeRefOf = (c: any): string => {
          try {
            const m = JSON.stringify(c ?? {}).match(/urn:li:(?:ugcPost|share|activity):[0-9]+/);
            return m ? m[0] : '';
          } catch { return ''; }
        };
        const probeTarget = probeCreativeId
          ? probeEls.find((c: any) => probeIdOf(c?.id) === probeIdOf(probeCreativeId))
          : probeEls.find((c: any) => probeRefOf(c));
        if (!probeTarget) {
          return new Response(JSON.stringify({ error: 'No creative with a content reference found on this account' }), {
            status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const probeRef = probeRefOf(probeTarget);
        const probeNum = probeIdOf(probeRef);
        const probeEnc = encodeURIComponent(probeRef);
        const probeCid = probeIdOf(probeTarget?.id);
        const restHdr = {
          'Authorization': `Bearer ${accessToken}`,
          'LinkedIn-Version': LINKEDIN_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
        };
        const v2Hdr = { 'Authorization': `Bearer ${accessToken}` };

        // The account's owning organization — several DSC/post finders are
        // owner-scoped rather than post-scoped, which is a different permission
        // path than GETting the post directly.
        let probeOrg = '';
        try {
          const accResp = await fetch(`https://api.linkedin.com/v2/adAccountsV2/${probeAccountId}`, { headers: v2Hdr });
          if (accResp.ok) probeOrg = String((await accResp.json())?.reference || '');
        } catch { /* org stays unknown */ }
        const encOrg = encodeURIComponent(probeOrg);
        const encAcct = encodeURIComponent(`urn:li:sponsoredAccount:${probeAccountId}`);
        const encCre = encodeURIComponent(`urn:li:sponsoredCreative:${probeCid}`);

        const candidates: Array<{ label: string; url: string; headers: Record<string, string> }> = [
          // --- direct GETs (known 403, kept as the control) ---
          { label: 'v2 ugcPosts (encoded urn)', url: `https://api.linkedin.com/v2/ugcPosts/${probeEnc}`, headers: v2Hdr },
          { label: 'rest posts (encoded urn)', url: `https://api.linkedin.com/rest/posts/${probeEnc}`, headers: restHdr },

          // --- batch finders: sometimes a different ACL path than a single GET ---
          { label: 'v2 ugcPosts ids=List', url: `https://api.linkedin.com/v2/ugcPosts?ids=List(${probeEnc})`, headers: v2Hdr },
          { label: 'rest posts ids=List', url: `https://api.linkedin.com/rest/posts?ids=List(${probeEnc})`, headers: restHdr },

          // --- URN decoration: ask the ADS api to resolve the post for us, which
          //     is the same trick that makes related entities appear inline ---
          { label: 'rest creative + content decoration', url: `https://api.linkedin.com/rest/adAccounts/${probeAccountId}/creatives?ids=List(${encCre})&fields=id,content:(reference~)`, headers: restHdr },
          { label: 'v2 adCreativesV2 + share decoration', url: `https://api.linkedin.com/v2/adCreativesV2/${probeCid}?projection=(id,variables(data(*(share~(text,content),activity~(text,content)))))`, headers: v2Hdr },
          { label: 'v2 adCreativesV2 search + decoration', url: `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=${encAcct}&count=1&projection=(elements*(id,variables(data(*(share~(text)))))) `.trim(), headers: v2Hdr },

          // --- direct sponsored content finders (owner-scoped) ---
          { label: 'v2 adDirectSponsoredContents (account+owner)', url: `https://api.linkedin.com/v2/adDirectSponsoredContents?q=account&account=${encAcct}&owner=${encOrg}`, headers: v2Hdr },
          { label: 'rest adAccounts/{a}/dscAdAccountPosts', url: `https://api.linkedin.com/rest/adAccounts/${probeAccountId}/dscAdAccountPosts?q=account`, headers: restHdr },

          // --- owner-scoped post finders ---
          { label: 'rest posts q=author (org)', url: `https://api.linkedin.com/rest/posts?q=author&author=${encOrg}&count=1`, headers: restHdr },
          { label: 'v2 shares q=owners (org)', url: `https://api.linkedin.com/v2/shares?q=owners&owners=${encOrg}&count=1`, headers: v2Hdr },
        ];

        const attempts: any[] = [];
        for (const c of candidates) {
          try {
            const r = await fetch(c.url, { headers: c.headers });
            const body = await r.text();
            attempts.push({
              endpoint: c.label,
              status: r.status,
              ok: r.ok,
              // Enough to see the shape and the error message, not the whole post.
              bodyPreview: body.slice(0, 400),
            });
          } catch (e) {
            attempts.push({ endpoint: c.label, status: 0, ok: false, bodyPreview: `threw: ${e}` });
          }
        }

        return new Response(JSON.stringify({
          accountId: String(probeAccountId),
          creativeId: probeCid,
          creativeType: probeTarget?.type || 'UNKNOWN',
          reference: probeRef,
          // The legacy creative object as-is: if any copy is carried on the
          // creative rather than the post, it is visible here.
          ownerOrganization: probeOrg || null,
          creativeVariables: probeTarget?.variables ?? null,
          attempts,
        }, null, 2), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'probe_ad_library': {
        // Diagnostic for the LinkedIn Ad Library API (vetted product, no extra
        // OAuth scope — it rides on whatever member token the provisioned app
        // issued). Answers one question before we build on it: does THIS app's
        // token reach /rest/adLibrary and /rest/jobLibrary, and on which
        // LinkedIn-Version? A 403 here means the product is on a different
        // developer app; a 426/400 version error means the version has sunset.
        // Read-only, keeps status + body like probe_ad_copy_sources.
        const { advertiser: libAdvertiser, keyword: libKeyword, days: libDays } = params || {};
        const advertiserQ = String(libAdvertiser || 'LinkedIn').trim();
        const span = Math.min(Math.max(Number(libDays) || 30, 1), 365);
        // The API defaults to Today-2..Today-1, so always pass an explicit range.
        const libEnd = new Date();
        const libStart = new Date(libEnd.getTime() - span * 24 * 60 * 60 * 1000);
        const restliDate = (d: Date) => `(day:${d.getUTCDate()},month:${d.getUTCMonth() + 1},year:${d.getUTCFullYear()})`;
        const libRange = `dateRange=(start:${restliDate(libStart)},end:${restliDate(libEnd)})`;
        const libKw = libKeyword ? `&keyword=${encodeURIComponent(String(libKeyword))}` : '';

        // First live run (Nov 2): adLibrary answered 200 with total 0 for HubSpot
        // over 90 days while the public site showed 468 ads in 30 — so the
        // query shape, not access, is wrong. Each variant isolates one suspect
        // (dateRange syntax, the advertiser filter, missing countries).
        const libAdv = encodeURIComponent(advertiserQ);
        const libUs = `countries=(value:List(${encodeURIComponent('urn:li:country:us')}))`;
        const libAdsBase = 'https://api.linkedin.com/rest/adLibrary?q=criteria';
        const libTargets = [
          { label: 'adLibrary', url: `${libAdsBase}&advertiser=${libAdv}${libKw}&${libRange}&start=0&count=5` },
          { label: 'adLibrary: advertiser, default dates', url: `${libAdsBase}&advertiser=${libAdv}&start=0&count=5` },
          { label: 'adLibrary: advertiser + countries + dateRange', url: `${libAdsBase}&advertiser=${libAdv}&${libUs}&${libRange}&start=0&count=5` },
          { label: 'adLibrary: keyword only + dateRange', url: `${libAdsBase}&keyword=${libAdv}&${libRange}&start=0&count=5` },
          { label: 'adLibrary: keyword only, default dates', url: `${libAdsBase}&keyword=${libAdv}&start=0&count=5` },
          { label: 'jobLibrary', url: `https://api.linkedin.com/rest/jobLibrary?q=criteria&organization=${libAdv}${libKw}&${libRange}&start=0&count=5` },
        ];
        // Docs samples use 202602 (ads) and 202607 (jobs); LINKEDIN_VERSION is what the
        // rest of this function sends. First one that answers wins per endpoint.
        const libVersions = [LINKEDIN_VERSION, '202602', '202607'];

        const libAttempts: any[] = [];
        const libSummary: Record<string, any> = {};
        for (const t of libTargets) {
          for (const v of libVersions) {
            try {
              const r = await fetch(t.url, {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'LinkedIn-Version': v,
                  'X-Restli-Protocol-Version': '2.0.0',
                },
              });
              const body = await r.text();
              libAttempts.push({ endpoint: t.label, version: v, status: r.status, ok: r.ok, bodyPreview: body.slice(0, 400) });
              if (r.ok) {
                let parsed: any = null;
                try { parsed = JSON.parse(body); } catch { /* keep preview only */ }
                const els = parsed?.elements || [];
                // An empty 200 is not proof the version is right — keep trying
                // the next version, but don't let it overwrite a non-empty hit.
                if (!libSummary[t.label] || els.length > 0) {
                  libSummary[t.label] = {
                    version: v,
                    returned: els.length,
                    total: parsed?.paging?.total ?? null,
                    sample: els.slice(0, 2),
                  };
                }
                if (els.length > 0) break;
              }
            } catch (e) {
              libAttempts.push({ endpoint: t.label, version: v, status: 0, ok: false, bodyPreview: `threw: ${e}` });
            }
          }
        }

        return new Response(JSON.stringify({
          advertiser: advertiserQ,
          keyword: libKeyword || null,
          range: { start: libStart.toISOString().split('T')[0], end: libEnd.toISOString().split('T')[0] },
          reachable: { adLibrary: !!libSummary.adLibrary, jobLibrary: !!libSummary.jobLibrary },
          // Which ads query shapes actually return rows — the one to build on.
          adsVariantsWithResults: Object.keys(libSummary).filter((k) => k.startsWith('adLibrary') && libSummary[k].returned > 0),
          summary: libSummary,
          attempts: libAttempts,
        }, null, 2), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'get_competitor_ads': {
        // Competitor ads from the public LinkedIn Ad Library. Read-only; query
        // shape, throttling and caching live in ad-library.ts.
        const { advertiser: compAdvertiser, keyword: compKeyword, days: compDays, maxAds: compMax, exactAdvertiser } = params || {};
        if (!String(compAdvertiser || '').trim()) {
          return new Response(JSON.stringify({ error: 'advertiser is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        try {
          const result = await fetchCompetitorAds(accessToken, {
            advertiser: compAdvertiser, keyword: compKeyword, days: compDays, maxAds: compMax, exactAdvertiser: exactAdvertiser === true,
          });
          return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (e) {
          return new Response(JSON.stringify({ error: String((e as Error)?.message || e) }), {
            status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      // ---- Competitor monitor (competitor_watch / competitor_ad) ----
      // Per-account competitor lists. Checked on visit, at most once a day per
      // competitor, one competitor per call so the browser can pace the Ad
      // Library's ~10 calls/min. Detection rules live in ad-library.ts.
      case 'get_competitor_watch':
      case 'add_competitor_watch':
      case 'remove_competitor_watch':
      case 'check_competitor_watch':
      case 'mark_competitor_ads_seen': {
        const cj = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        const cwAccount = String(params?.accountId ?? '').replace(/\D/g, '');
        if (!cwAccount) return cj({ error: 'accountId required' }, 400);
        if (!(await canAccessAdAccount(accessToken, cwAccount))) return cj({ error: 'No access to this ad account' }, 403);
        const watchId = Number(params?.watchId) || null;

        if (action === 'get_competitor_watch') {
          const { data: watches, error: wErr } = await supabaseClient.from('competitor_watch')
            .select('id, advertiser_name, advertiser_url, created_at, last_checked_at, last_error')
            .eq('account_id', cwAccount).order('created_at');
          if (wErr) return cj({ error: wErr.message }, 500);
          const ids = (watches ?? []).map((w) => w.id);
          const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
          const { data: ads, error: aErr } = ids.length
            ? await supabaseClient.from('competitor_ad')
              .select('watch_id, ad_url, ad_id, format, first_impression_at, last_impression_at, impressions_from, impressions_to, locations, first_seen_at, is_new')
              .in('watch_id', ids).or(`is_new.eq.true,first_seen_at.gte.${since}`)
              .order('ad_id', { ascending: false }).limit(3000)
            : { data: [], error: null };
          if (aErr) return cj({ error: aErr.message }, 500);
          // Logos: one organizationsLookup for the pinned company pages, cached 12h.
          const orgIdOf = (url: string | null) => /\/company\/(\d+)/.exec(url || '')?.[1] ?? null;
          const needed = [...new Set((watches ?? []).map((w) => orgIdOf(w.advertiser_url)).filter((id): id is string => !!id && !(Date.now() - (competitorOrgCache.get(id)?.at ?? 0) < 12 * 3_600_000)))];
          if (needed.length) {
            const idsParam = needed.map((id, i) => `ids[${i}]=${id}`).join('&');
            const lookup = (projection: string) => fetch(`https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(${projection}))`, { headers: { Authorization: `Bearer ${accessToken}` } });
            try {
              let res = await lookup('id,localizedName,localizedWebsite,vanityName,logoV2(original~:playableStreams)');
              if (!res.ok) res = await lookup('id,localizedName,localizedWebsite,vanityName');
              if (res.ok) {
                const json = await res.json();
                for (const id of needed) {
                  const org = json.results?.[id];
                  const els = org?.logoV2?.['original~']?.elements;
                  const sized = (Array.isArray(els) ? els : [])
                    .map((e: any) => ({ w: e?.data?.['com.linkedin.digitalmedia.mediaartifact.StillImage']?.storageSize?.width ?? 0, url: e?.identifiers?.[0]?.identifier }))
                    .filter((e: any) => e.url).sort((x: any, y: any) => x.w - y.w);
                  competitorOrgCache.set(id, {
                    logoUrl: (sized.find((e: any) => e.w >= 100) ?? sized[sized.length - 1])?.url ?? null,
                    website: org?.localizedWebsite || null,
                    at: Date.now(),
                  });
                }
              }
            } catch (e) {
              console.log('[get_competitor_watch] organizationsLookup failed:', (e as Error).message);
            }
          }
          return cj({
            watches: (watches ?? []).map((w) => {
              const mine = (ads ?? []).filter((a) => a.watch_id === w.id);
              const org = competitorOrgCache.get(orgIdOf(w.advertiser_url) ?? '');
              return { ...w, logoUrl: org?.logoUrl ?? null, website: org?.website ?? null, newCount: mine.filter((a) => a.is_new).length, ads: mine.slice(0, 200) };
            }),
          });
        }

        if (action === 'add_competitor_watch') {
          const name = String(params?.advertiser ?? '').trim();
          if (!name) return cj({ error: 'advertiser required' }, 400);
          let pick: { advertiserName: string; advertiserUrl: string } | null =
            params?.advertiserUrl ? { advertiserName: name, advertiserUrl: String(params.advertiserUrl) } : null;
          if (!pick) {
            const found = await lookupAdvertisers(accessToken, name);
            if (found.rateLimited && !found.candidates.length) return cj({ error: 'LinkedIn Ad Library is busy, try again in a minute' }, 429);
            if (!found.exact) return cj({ needsPick: true, candidates: found.candidates.slice(0, 8) });
            pick = found.exact;
          }
          const { data, error } = await supabaseClient.from('competitor_watch').insert({
            account_id: cwAccount, advertiser_name: pick.advertiserName, advertiser_url: pick.advertiserUrl || null,
            added_by: memberAccess?.memberId ?? null,
          }).select('id, advertiser_name, advertiser_url').single();
          if (error) return cj({ error: error.code === '23505' ? 'Already on this account\'s list' : error.message }, error.code === '23505' ? 409 : 500);
          return cj({ watch: data });
        }

        if (action === 'remove_competitor_watch') {
          if (!watchId) return cj({ error: 'watchId required' }, 400);
          const { error } = await supabaseClient.from('competitor_watch').delete().eq('id', watchId).eq('account_id', cwAccount);
          return error ? cj({ error: error.message }, 500) : cj({ ok: true });
        }

        if (action === 'mark_competitor_ads_seen') {
          let q = supabaseClient.from('competitor_ad').update({ is_new: false, seen_at: new Date().toISOString() }).eq('is_new', true);
          if (watchId) {
            const { data: w } = await supabaseClient.from('competitor_watch').select('id').eq('id', watchId).eq('account_id', cwAccount).maybeSingle();
            if (!w) return cj({ error: 'Not found' }, 404);
            q = q.eq('watch_id', watchId);
          } else {
            const { data: ws } = await supabaseClient.from('competitor_watch').select('id').eq('account_id', cwAccount);
            q = q.in('watch_id', (ws ?? []).map((w) => w.id));
          }
          const { error } = await q;
          return error ? cj({ error: error.message }, 500) : cj({ ok: true });
        }

        // check_competitor_watch: claim the row atomically (stale > 20h, nobody
        // mid-check), fetch, classify, store. A 429 or partial fetch stores nothing
        // and releases the claim, so it never baselines from half a result.
        if (!watchId) return cj({ error: 'watchId required' }, 400);
        const nowIso = new Date().toISOString();
        const staleBefore = new Date(Date.now() - (params?.force === true ? 0 : 20 * 3_600_000)).toISOString();
        const claimBefore = new Date(Date.now() - 5 * 60_000).toISOString();
        const { data: claimed } = await supabaseClient.from('competitor_watch')
          .update({ checking_since: nowIso })
          .eq('id', watchId).eq('account_id', cwAccount)
          .or(`last_checked_at.is.null,last_checked_at.lt.${staleBefore}`)
          .or(`checking_since.is.null,checking_since.lt.${claimBefore}`)
          .select('id, advertiser_name, advertiser_url, last_checked_at, high_water_id').maybeSingle();
        if (!claimed) return cj({ skipped: true });
        const release = (patch: Record<string, unknown> = {}) =>
          supabaseClient.from('competitor_watch').update({ checking_since: null, ...patch }).eq('id', watchId);
        try {
          const got = await fetchWatchAds(accessToken, claimed.advertiser_name, claimed.advertiser_url);
          if (got.partial) {
            await release({ last_error: got.rateLimited ? 'Ad Library busy, will retry' : got.error });
            return cj({ partial: true, rateLimited: got.rateLimited });
          }
          const { data: knownRows } = await supabaseClient.from('competitor_ad').select('ad_url').eq('watch_id', watchId);
          const result = classifyAds(got.ads, {
            lastCheckedAt: claimed.last_checked_at, highWaterId: claimed.high_water_id ? Number(claimed.high_water_id) : null,
            known: new Set((knownRows ?? []).map((r) => r.ad_url)),
          });
          const rows = result.rows.map(({ ad, adId, known, isNew }) => ({
            watch_id: watchId, ad_url: ad.adUrl, ad_id: adId, format: ad.format,
            first_impression_at: ad.firstImpressionAt, last_impression_at: ad.lastImpressionAt,
            impressions_from: ad.impressions?.from ?? null, impressions_to: ad.impressions?.to ?? null,
            locations: ad.locations, last_seen_at: nowIso,
            // Known rows keep their first_seen_at / is_new (columns omitted below).
            ...(known ? {} : { first_seen_at: nowIso, is_new: isNew }),
          }));
          const fresh = rows.filter((r) => 'first_seen_at' in r);
          const seen = rows.filter((r) => !('first_seen_at' in r));
          if (fresh.length) {
            const { error } = await supabaseClient.from('competitor_ad').upsert(fresh, { onConflict: 'watch_id,ad_url', ignoreDuplicates: true });
            if (error) throw new Error(error.message);
          }
          if (seen.length) {
            const { error } = await supabaseClient.from('competitor_ad').upsert(seen, { onConflict: 'watch_id,ad_url' });
            if (error) throw new Error(error.message);
          }
          await release({ last_checked_at: nowIso, high_water_id: result.highWaterId, last_error: null });
          return cj({ checked: true, newCount: result.newCount, fetched: got.fetched, matched: got.ads.length, total: got.total, pages: pageStats(result.rows) });
        } catch (e) {
          await release({ last_error: String((e as Error)?.message || e).slice(0, 300) });
          return cj({ error: String((e as Error)?.message || e) }, 502);
        }
      }

      case 'get_creative_analytics': {
        const { accountId, dateRange, timeGranularity, campaignIds } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const granularity = timeGranularity || 'DAILY';

        // Parse dates by splitting string to avoid timezone issues
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        // First fetch campaigns if not provided
        let campaigns = campaignIds || [];
        if (campaigns.length === 0) {
          const campaignsResponse = await fetch(
            `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=100`,
            { headers: { 'Authorization': `Bearer ${accessToken}` } }
          );
          const campaignsData = await campaignsResponse.json();
          campaigns = (campaignsData.elements || []).map((c: any) => c.id.toString());
          console.log('Fetched campaigns for creative analytics:', campaigns.length);
        }

        if (campaigns.length === 0) {
          console.log('No campaigns found, returning empty creative analytics');
          return new Response(JSON.stringify({ elements: [] }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Build URL with campaigns for CREATIVE pivot
        let url = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=${granularity}&` +
          `pivot=CREATIVE&` +
          `fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens,dateRange,pivotValue`;

        // Add campaigns to query (required for CREATIVE pivot)
        campaigns.slice(0, 20).forEach((id: string, i: number) => {
          url += `&campaigns[${i}]=urn:li:sponsoredCampaign:${id}`;
        });
        
        console.log('Fetching creative analytics with', Math.min(campaigns.length, 20), 'campaigns');
        const analyticsResponse = await fetch(url, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
        });
        const analytics = await analyticsResponse.json();
        console.log('Creative analytics fetched:', analytics.elements?.length || 0);
        
        return new Response(JSON.stringify(analytics), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_creative_report': {
        // Fetches creative-level analytics with legacy name resolution + fallbacks
        const { accountId, dateRange, timeGranularity } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const granularity = timeGranularity || 'ALL';
        
        console.log(`[get_creative_report] Starting for account ${accountId}, date range: ${startDate} to ${endDate}, granularity: ${granularity}`);

        // Resolution stats for logging
        const resolutionStats = {
          legacyApi: 0,
          versionedApiFallback: 0,
          referenceResolved: 0,
          placeholder: 0,
          total: 0
        };

        // Helper: Extract name from legacy adCreativesV2 creative object
        function extractCreativeNameFromLegacy(creative: any): string | null {
          // Try creativeDscName field first (descriptive name field)
          if (creative.creativeDscName && typeof creative.creativeDscName === 'string' && creative.creativeDscName.trim()) {
            return creative.creativeDscName.trim();
          }
          
          // Try top-level 'name' field 
          if (creative.name && typeof creative.name === 'string' && creative.name.trim()) {
            return creative.name.trim();
          }
          
          // Try nested creative content/variables
          const variables = creative.variables || {};
          const data = variables.data || {};
          
          // Check for creativeDscName in nested structure
          if (data.creativeDscName && typeof data.creativeDscName === 'string' && data.creativeDscName.trim()) {
            return data.creativeDscName.trim();
          }
          
          // Check for sponsored content text
          if (data.com?.linkedin?.ads?.SponsoredVideoCreativeVariables?.userGeneratedContentPost) {
            // UGC Post reference - would need separate resolution
            return null;
          }
          
          // Check for text-based creative content
          if (data.com?.linkedin?.ads?.TextAdCreativeVariables?.text) {
            return data.com.linkedin.ads.TextAdCreativeVariables.text;
          }
          
          // Check for InMail subject
          if (data.com?.linkedin?.ads?.MessageAdCreativeVariables?.subject) {
            return data.com.linkedin.ads.MessageAdCreativeVariables.subject;
          }
          
          // Check for carousel headline
          if (data.com?.linkedin?.ads?.CarouselAdCreativeVariables?.headline) {
            return data.com.linkedin.ads.CarouselAdCreativeVariables.headline;
          }
          
          // Try reference field for UGC content
          if (creative.reference && typeof creative.reference === 'string') {
            // Reference contains URN to share/ugcPost - could resolve but skip for now
            return null;
          }
          
          return null;
        }

        // Helper: Fetch creative names via LEGACY adCreativesV2 endpoint
        async function fetchCreativeNamesLegacy(accountId: string, token: string): Promise<Map<string, { name: string; source: string; campaignId: string; status: string; type: string }>> {
          const creativeData = new Map<string, { name: string; source: string; campaignId: string; status: string; type: string }>();
          
          console.log('[Legacy API] Fetching creatives from adCreativesV2...');
          const url = `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500`;
          
          try {
            const response = await fetch(url, {
              headers: { 'Authorization': `Bearer ${token}` }
            });
            
            if (!response.ok) {
              console.log(`[Legacy API] Failed with status ${response.status}`);
              return creativeData;
            }
            
            const data = await response.json();
            const elements = data.elements || [];
            console.log(`[Legacy API] Retrieved ${elements.length} creatives`);
            
            // Log first 3 creatives' raw structure for debugging
            if (elements.length > 0) {
              console.log('[Legacy API] === SAMPLE RAW CREATIVE DATA (first 3) ===');
              elements.slice(0, 3).forEach((creative: any, idx: number) => {
                console.log(`[Legacy API] Creative ${idx + 1} ID: ${creative.id}`);
                console.log(`[Legacy API] Creative ${idx + 1} Keys: ${Object.keys(creative).join(', ')}`);
                console.log(`[Legacy API] Creative ${idx + 1} name: ${creative.name || 'MISSING'}`);
                console.log(`[Legacy API] Creative ${idx + 1} creativeDscName: ${creative.creativeDscName || 'MISSING'}`);
                console.log(`[Legacy API] Creative ${idx + 1} status: ${creative.status || 'MISSING'}`);
                console.log(`[Legacy API] Creative ${idx + 1} type: ${creative.type || 'MISSING'}`);
                if (creative.variables) {
                  console.log(`[Legacy API] Creative ${idx + 1} variables.type: ${creative.variables.type || 'MISSING'}`);
                  console.log(`[Legacy API] Creative ${idx + 1} variables keys: ${Object.keys(creative.variables).join(', ')}`);
                }
                if (creative.reference) {
                  console.log(`[Legacy API] Creative ${idx + 1} reference: ${creative.reference}`);
                }
              });
              console.log('[Legacy API] === END SAMPLE RAW CREATIVE DATA ===');
            }
            
            for (const creative of elements) {
              const creativeId = creative.id?.toString() || '';
              if (!creativeId) continue;
              
              const campaignUrn = creative.campaign || '';
              const campaignId = campaignUrn.split(':').pop() || '';
              
              let creativeType = 'SPONSORED_CONTENT';
              if (creative.type) creativeType = creative.type;
              else if (creative.variables?.type) creativeType = creative.variables.type;
              
              const extractedName = extractCreativeNameFromLegacy(creative);
              
              creativeData.set(creativeId, {
                name: extractedName || '', // Empty if not found - will use fallback later
                source: extractedName ? 'legacy_api' : 'pending',
                campaignId,
                status: creative.status || 'UNKNOWN',
                type: creativeType,
              });
            }
            
            console.log(`[Legacy API] Extracted names for ${[...creativeData.values()].filter(v => v.name).length} of ${creativeData.size} creatives`);
          } catch (err) {
            console.error('[Legacy API] Error:', err);
          }
          
          return creativeData;
        }

        // Helper: Fetch ALL creatives via V2 adCreativesV2 API (this works reliably)
        // Then fetch names from individual creative lookup if needed
        async function fetchCreativesVersioned(accountId: string, token: string): Promise<Map<string, { name: string; campaignId: string; status: string; type: string; reference: string; imageUrl: string }>> {
          // Track image URNs found in creative content for batch resolution
          const creativeImageUrns = new Map<string, string[]>(); // creativeId -> URNs
          const creativeData = new Map<string, { name: string; campaignId: string; status: string; type: string; reference: string; imageUrl: string }>();
          
          console.log('[Creative Metadata] Fetching creatives from V2 adCreativesV2 API...');
          
          // Use V2 API which works reliably
          const url = `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500`;
          
          try {
            const response = await fetch(url, {
              headers: { 'Authorization': `Bearer ${token}` }
            });
            
            if (!response.ok) {
              console.log(`[Creative Metadata] V2 API failed with status ${response.status}`);
              return creativeData;
            }
            
            const data = await response.json();
            const elements = data.elements || [];
            console.log(`[Creative Metadata] V2 API returned ${elements.length} creatives`);
            
            // Log sample for debugging
            if (elements.length > 0) {
              console.log('[Creative Metadata] === SAMPLE CREATIVE DATA ===');
              const sample = elements[0];
              console.log(`[Creative Metadata] Keys: ${Object.keys(sample).join(', ')}`);
              console.log(`[Creative Metadata] id: ${sample.id}`);
              console.log(`[Creative Metadata] campaign: ${sample.campaign}`);
              console.log(`[Creative Metadata] status: ${sample.status}`);
              console.log(`[Creative Metadata] type: ${sample.type}`);
              console.log(`[Creative Metadata] reference: ${sample.reference}`);
              if (sample.variables) {
                console.log(`[Creative Metadata] variables.type: ${sample.variables?.type}`);
              }
              console.log('[Creative Metadata] === END SAMPLE ===');
            }
            
            // Collect all creative IDs to fetch names via individual lookup
            const creativeIds: string[] = [];
            
            for (const creative of elements) {
              const creativeId = creative.id?.toString() || '';
              if (!creativeId) continue;
              
              creativeIds.push(creativeId);
              
              const campaignUrn = creative.campaign || '';
              const campaignId = campaignUrn.split(':').pop() || '';
              
              let creativeType = 'SPONSORED_CONTENT';
              if (creative.type) creativeType = creative.type;
              else if (creative.variables?.type) creativeType = creative.variables.type;
              
              creativeData.set(creativeId, {
                name: '', // Will be resolved below
                campaignId,
                status: creative.status || 'UNKNOWN',
                type: creativeType,
                reference: creative.reference || '',
                imageUrl: '', // Will be resolved below
              });
            }
            
            // Now fetch names using individual creative lookup via versioned API
            // This is more reliable than batch endpoint
            console.log(`[Creative Metadata] Fetching names for ${creativeIds.length} creatives...`);
            
            let namesResolved = 0;
            const batchSize = 10;
            
            for (let i = 0; i < Math.min(creativeIds.length, 200); i += batchSize) {
              const batch = creativeIds.slice(i, i + batchSize);
              
              await Promise.all(batch.map(async (creativeId) => {
                try {
                  // Use exact endpoint format: /rest/adAccounts/{accountId}/creatives/{creativeUrn}
                  const creativeUrn = encodeURIComponent(`urn:li:sponsoredCreative:${creativeId}`);
                  const creativeUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${creativeUrn}`;
                  const creativeResp = await readCreative(accountId, creativeId);
                  
                  if (creativeResp.ok) {
                    const creativeDetail = await creativeResp.json();
                    const existing = creativeData.get(creativeId);
                    if (existing) {
                      if (creativeDetail.name) {
                        existing.name = creativeDetail.name;
                        namesResolved++;
                      }
                      // Extract reference URN for image resolution via share/UGC content
                      const ref = creativeDetail.content?.reference;
                      if (ref) existing.reference = ref;
                      // Extract image URL from creative content
                      // Try multiple paths where LinkedIn stores image data
                      const metadata = metadataCopy(creativeDetail);
                      if (!existing.name) existing.name = metadata.headline || metadata.introText.slice(0, 80);
                      let imageUrl = metadata.imageUrl;
                      const content = creativeDetail.content;
                      if (content) {
                        // Standard single image
                        imageUrl = imageUrl || content.media?.downloadUrl || '';
                        // Try landingPage thumbnail
                        if (!imageUrl && content.landingPage?.landingPageMedia?.thumbnail) {
                          imageUrl = content.landingPage.landingPageMedia.thumbnail;
                        }
                        // Try spotlight format
                        if (!imageUrl && content.spotlight?.logo?.downloadUrl) {
                          imageUrl = content.spotlight.logo.downloadUrl;
                        }
                        // Try follow company format
                        if (!imageUrl && content.followCompany?.logo?.downloadUrl) {
                          imageUrl = content.followCompany.logo.downloadUrl;
                        }
                      }
                      // If no direct URL found, extract image URNs for batch resolution
                      if (!imageUrl && content) {
                        const urns = extractImageUrns(content);
                        if (urns.length > 0) {
                          creativeImageUrns.set(creativeId, urns);
                        }
                      }
                      // Log first creative's structure for debugging
                      if (namesResolved === 0) {
                        console.log(`[Creative Detail] Sample content keys: ${content ? JSON.stringify(Object.keys(content)) : 'null'}`);
                        console.log(`[Creative Detail] Extracted imageUrl: ${imageUrl || 'none'}`);
                        const urns = extractImageUrns(content);
                        console.log(`[Creative Detail] Image URNs found: ${urns.length > 0 ? urns.join(', ') : 'none'}`);
                      }
                      existing.imageUrl = imageUrl;
                      creativeData.set(creativeId, existing);
                    }
                  } else {
                    console.log(`[Creative Metadata] Failed to fetch creative ${creativeId}: ${creativeResp.status}`);
                  }
                } catch (err) {
                  console.log(`[Creative Metadata] Error fetching creative ${creativeId}:`, err);
                }
              }));
            }
            
            console.log(`[Creative Metadata] Resolved ${namesResolved} creative names via individual lookup`);
            
            // Batch resolve image URNs for creatives without direct URLs
            if (creativeImageUrns.size > 0) {
              const allUrns = new Set<string>();
              for (const urns of creativeImageUrns.values()) {
                for (const u of urns) allUrns.add(u);
              }
              console.log(`[Creative Metadata] Resolving ${allUrns.size} unique image URNs via /rest/images...`);
              const resolvedUrls = await resolveImageUrnsBatch([...allUrns], token);
              
              // Apply resolved URLs to creatives
              let resolvedCount = 0;
              for (const [cid, urns] of creativeImageUrns) {
                const existing = creativeData.get(cid);
                if (existing && !existing.imageUrl) {
                  for (const urn of urns) {
                    const url = resolvedUrls.get(urn);
                    if (url) {
                      existing.imageUrl = url;
                      resolvedCount++;
                      break;
                    }
                  }
                }
              }
              console.log(`[Creative Metadata] Applied ${resolvedCount} resolved image URLs from URNs`);
            }
            
          } catch (err) {
            console.error('[Creative Metadata] Error:', err);
          }
          
          const totalWithNames = [...creativeData.values()].filter(v => v.name).length;
          const totalWithImages = [...creativeData.values()].filter(v => v.imageUrl).length;
          console.log(`[Creative Metadata] Total creatives: ${creativeData.size}, with names: ${totalWithNames}, with images: ${totalWithImages}`);
          return creativeData;
        }
        
        // Helper: Fetch post/share content to extract readable text and image URLs for creatives
        async function fetchShareContent(shareUrns: string[], token: string): Promise<Map<string, { text: string; imageUrl: string }>> {
          const shareData = new Map<string, { text: string; imageUrl: string }>();
          if (shareUrns.length === 0) return shareData;

          console.log(`[Share API] Fetching content for ${shareUrns.length} shares...`);

          // URN type breakdown
          const ugcCount = shareUrns.filter(u => u.includes('ugcPost')).length;
          const shareCount = shareUrns.filter(u => u.includes(':share:')).length;
          const otherCount = shareUrns.length - ugcCount - shareCount;
          console.log(`[Share API] URN breakdown: ugcPost=${ugcCount}, share=${shareCount}, other=${otherCount}; sample=${JSON.stringify(shareUrns.slice(0, 3))}`);

          // Track URNs that have a media ID but no direct URL, for batch resolution later
          const unresolvedMediaIds = new Map<string, string>(); // shareUrn -> imageUrn

          let postsFirstFailureLogged = false;
          let v2FirstFailureLogged = false;
          let postsOkCount = 0;
          let v2OkCount = 0;

          for (const urn of shareUrns.slice(0, 100)) { // Limit to first 100
            try {
              // First, try the versioned /rest/posts API which returns richer media data (including downloadUrl)
              let data: any = null;
              let usedPostsApi = false;

              try {
                const postsResp = await fetch(`https://api.linkedin.com/rest/posts/${encodeURIComponent(urn)}`, {
                  headers: {
                    'Authorization': `Bearer ${token}`,
                    'LinkedIn-Version': LINKEDIN_VERSION,
                    'X-Restli-Protocol-Version': '2.0.0',
                  }
                });
                if (postsResp.ok) {
                  data = await postsResp.json();
                  usedPostsApi = true;
                  postsOkCount++;
                } else if (!postsFirstFailureLogged) {
                  const errText = await postsResp.text().catch(() => '');
                  console.log(`[Share API] /rest/posts first failure: urn=${urn} status=${postsResp.status} body=${errText.substring(0, 300)}`);
                  postsFirstFailureLogged = true;
                }
              } catch (e) {
                if (!postsFirstFailureLogged) {
                  console.log(`[Share API] /rest/posts first failure (throw): urn=${urn} err=${(e as Error).message}`);
                  postsFirstFailureLogged = true;
                }
              }

              // Fallback: v2 shares/ugcPosts API
              if (!data) {
                const isUgc = urn.includes('ugcPost');
                const endpoint = isUgc
                  ? `https://api.linkedin.com/v2/ugcPosts/${encodeURIComponent(urn)}`
                  : `https://api.linkedin.com/v2/shares/${encodeURIComponent(urn)}`;

                const response: Response = await fetch(endpoint, {
                  headers: { 'Authorization': `Bearer ${token}` }
                });

                if (response.ok) {
                  data = await response.json();
                  v2OkCount++;
                } else if (!v2FirstFailureLogged) {
                  const errText = await response.text().catch(() => '');
                  console.log(`[Share API] v2 first failure: urn=${urn} endpoint=${isUgc ? 'ugcPosts' : 'shares'} status=${response.status} body=${errText.substring(0, 300)}`);
                  v2FirstFailureLogged = true;
                }
              }

              if (!data) continue;


              // Debug: log first share response structure
              if (shareData.size === 0) {
                console.log(`[Share API] Sample response keys for ${urn} (postsApi=${usedPostsApi}):`, JSON.stringify(Object.keys(data)));
                if (usedPostsApi) {
                  console.log(`[Share API] Posts API content:`, JSON.stringify(data.content || {}).substring(0, 500));
                } else if (urn.includes('ugcPost')) {
                  const sc = data.specificContent?.['com.linkedin.ugc.ShareContent'];
                  console.log(`[Share API] UGC specificContent keys:`, sc ? JSON.stringify(Object.keys(sc)) : 'null');
                  console.log(`[Share API] UGC media:`, sc?.media ? JSON.stringify(sc.media[0]?.thumbnails?.[0] || sc.media[0]?.originalUrl || 'no-thumb-or-url') : 'no-media');
                } else {
                  console.log(`[Share API] Share content keys:`, data.content ? JSON.stringify(Object.keys(data.content)) : 'null');
                  console.log(`[Share API] Full content sample:`, JSON.stringify(data.content || data).substring(0, 500));
                }
              }

              // Extract text and image URL
              let text = '';
              let imageUrl = '';
              const isUgc = urn.includes('ugcPost');

              if (usedPostsApi) {
                // /rest/posts response structure
                text = data.commentary || '';
                const mediaContent = data.content?.media;
                if (mediaContent) {
                  // The Posts API may include the image ID directly
                  const mediaId = mediaContent.id || '';
                  if (mediaId.startsWith('urn:li:image:')) {
                    // Collect for batch resolution via /rest/images
                    unresolvedMediaIds.set(urn, mediaId);
                  }
                }
              } else if (isUgc) {
                // UGC Post structure
                const shareContent = data.specificContent?.['com.linkedin.ugc.ShareContent'];
                text = shareContent?.shareCommentary?.text || '';
                const media = shareContent?.media?.[0];
                if (media) {
                  imageUrl = media.thumbnails?.[0]?.url || media.originalUrl || '';
                  // If no direct URL, check for media URN
                  if (!imageUrl) {
                    const mediaUrn = media.media || media.id || '';
                    if (typeof mediaUrn === 'string' && mediaUrn.startsWith('urn:li:image:')) {
                      unresolvedMediaIds.set(urn, mediaUrn);
                    }
                  }
                }
              } else {
                // v2 Share structure
                text = data.text?.text || data.commentary || '';
                const contentEntity = data.content?.contentEntities?.[0];
                if (contentEntity) {
                  imageUrl = contentEntity.thumbnails?.[0]?.resolvedUrl || '';
                }
                if (!imageUrl && data.content?.multiImage?.images?.[0]) {
                  const img = data.content.multiImage.images[0];
                  imageUrl = img.resolvedUrl || img.url || '';
                }
                if (!imageUrl && data.content?.media?.id) {
                  const mediaId = data.content.media.id;
                  if (typeof mediaId === 'string' && mediaId.startsWith('urn:li:image:')) {
                    unresolvedMediaIds.set(urn, mediaId);
                  } else {
                    console.log(`[Share API] Share has non-image media ID: ${mediaId}`);
                  }
                }
              }

              // Store what we have so far (imageUrl may still be empty, will be filled after batch resolution)
              const truncated = text.length > 80 ? text.substring(0, 77) + '...' : text;
              if (text || imageUrl) {
                shareData.set(urn, { text: truncated, imageUrl });
              } else {
                // Still store entry with empty values so batch resolution can fill imageUrl later
                shareData.set(urn, { text: truncated, imageUrl: '' });
              }
            } catch (err) {
              console.error(`[Share API] Error fetching ${urn}:`, err);
            }
          }

          console.log(`[Share API] Fetch summary: /rest/posts ok=${postsOkCount}, v2 fallback ok=${v2OkCount}, total attempted=${Math.min(shareUrns.length, 100)}`);


          // Batch resolve all unresolved media IDs via /rest/images API
          if (unresolvedMediaIds.size > 0) {
            console.log(`[Share API] Batch resolving ${unresolvedMediaIds.size} unresolved media IDs via /rest/images...`);
            const uniqueUrns = [...new Set(unresolvedMediaIds.values())];
            const resolvedUrls = await resolveImageUrnsBatch(uniqueUrns, token);

            let resolvedCount = 0;
            for (const [shareUrn, imageUrn] of unresolvedMediaIds) {
              const downloadUrl = resolvedUrls.get(imageUrn);
              if (downloadUrl) {
                const existing = shareData.get(shareUrn);
                if (existing) {
                  existing.imageUrl = downloadUrl;
                  shareData.set(shareUrn, existing);
                } else {
                  shareData.set(shareUrn, { text: '', imageUrl: downloadUrl });
                }
                resolvedCount++;
              }
            }
            console.log(`[Share API] Batch resolution: resolved ${resolvedCount} of ${unresolvedMediaIds.size} media IDs`);
          }

          const withImages = [...shareData.values()].filter(v => v.imageUrl).length;
          console.log(`[Share API] Resolved ${shareData.size} share entries, ${withImages} with images`);
          return shareData;
        }

        // Step 1: Fetch campaigns for campaign name resolution
        console.log('[Step 1] Fetching campaigns...');
        const campaignsResponse = await fetch(
          `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=100`,
          { headers: { 'Authorization': `Bearer ${accessToken}` } }
        );
        
        if (!campaignsResponse.ok) {
          const errorText = await campaignsResponse.text();
          console.error('[get_creative_report] Failed to fetch campaigns:', campaignsResponse.status, errorText);
          return new Response(JSON.stringify({ error: `Failed to fetch campaigns: ${campaignsResponse.status}`, elements: [] }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        
        const campaignsData = await campaignsResponse.json();
        const campaignMap = new Map<string, string>();
        (campaignsData.elements || []).forEach((c: any) => {
          campaignMap.set(c.id?.toString() || '', c.name || `Campaign ${c.id}`);
        });
        const campaignIds = Array.from(campaignMap.keys());
        console.log(`[Step 1] Found ${campaignIds.length} campaigns`);

        if (campaignIds.length === 0) {
          return new Response(JSON.stringify({ elements: [], metadata: { accountId, totalCreatives: 0 } }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Step 2: Fetch creatives via VERSIONED Creatives API: /rest/adAccounts/{accountId}/creatives
        // The `name` field from this API is the ONLY valid source for creative names
        console.log('[Step 2] Fetching creative metadata via versioned Creatives API (/rest/adAccounts/{id}/creatives)...');
        const versionedCreativeData = await fetchCreativesVersioned(accountId, accessToken);
        console.log(`[Step 2] Versioned Creatives API returned ${versionedCreativeData.size} creatives`);

        // Step 3: Fetch Ad Analytics pivoted by CREATIVE
        console.log('[Step 3] Fetching analytics with pivot=CREATIVE...');
        // Parse dates explicitly to avoid timezone issues
        const startDateObj = new Date(startDate);
        const endDateObj = new Date(endDate);
        const startDay = startDateObj.getDate();
        const startMonth = startDateObj.getMonth() + 1;
        const startYear = startDateObj.getFullYear();
        const endDay = endDateObj.getDate();
        const endMonth = endDateObj.getMonth() + 1;
        const endYear = endDateObj.getFullYear();
        
        // Use account-level query ONLY (no campaigns[] filter) for Business Manager compatibility
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=${granularity}&` +
          `pivot=CREATIVE&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,costInUsd,oneClickLeads,oneClickLeadFormOpens,externalWebsiteConversions,pivotValue&` +
          `count=10000`;

        console.log(`[Step 3] Analytics URL: ${analyticsUrl}`);

        const analyticsResponse = await fetch(analyticsUrl, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
        });

        const analyticsData = analyticsResponse.ok ? await analyticsResponse.json() : { elements: [] };
        console.log(`[Step 3] Received ${analyticsData.elements?.length || 0} analytics records`);

        // Step 4: Aggregate analytics by creative ID
        const analyticsMap = new Map<string, { impressions: number; clicks: number; spent: number; spentUsd: number; leads: number; conversions: number; formOpens: number }>();

        (analyticsData.elements || []).forEach((el: any) => {
          const pivotValue = el.pivotValue || '';
          if (pivotValue) {
            const creativeId = pivotValue.split(':').pop() || pivotValue;
            const existing = analyticsMap.get(creativeId) || { impressions: 0, clicks: 0, spent: 0, spentUsd: 0, leads: 0, conversions: 0, formOpens: 0 };
            analyticsMap.set(creativeId, {
              impressions: existing.impressions + (el.impressions || 0),
              clicks: existing.clicks + (el.clicks || 0),
              spent: existing.spent + parseFloat(el.costInLocalCurrency || '0'),
              spentUsd: existing.spentUsd + parseFloat(el.costInUsd || '0'),
              leads: existing.leads + (el.oneClickLeads || 0),
              conversions: existing.conversions + (el.externalWebsiteConversions || 0),
              formOpens: existing.formOpens + (el.oneClickLeadFormOpens || 0),
            });
          }
        });
        console.log(`[Step 4] Aggregated ${analyticsMap.size} unique creatives with analytics`);

        // Step 5: Collect ALL share URNs for image extraction + unresolved ones for name fallback
        const allShareUrns: string[] = [];
        const unresolvedShareUrns: string[] = [];
        versionedCreativeData.forEach((data, creativeId) => {
          if (data.reference) {
            allShareUrns.push(data.reference);
          }
          if (!data.name && data.reference) {
            unresolvedShareUrns.push(data.reference);
          }
        });
        console.log(`[Step 5] ${allShareUrns.length} total share references, ${unresolvedShareUrns.length} need name resolution`);

        // Step 6: Fetch share content for ALL references (for images + name fallback)
        let shareContentData = new Map<string, { text: string; imageUrl: string }>();
        if (allShareUrns.length > 0) {
          shareContentData = await fetchShareContent(allShareUrns, accessToken);
          console.log(`[Step 6] Share API resolved ${shareContentData.size} share entries`);
        }

        // Step 7: Build final report with resolution tracking
        console.log('[Step 7] Building final report...');
        const reportElements: any[] = [];
        
        versionedCreativeData.forEach((meta, creativeId) => {
          resolutionStats.total++;
          
          let creativeName = '';
          let resolutionSource = '';
          
          // Priority 1: Versioned API name (canonical source)
          if (meta.name) {
            creativeName = meta.name;
            resolutionSource = 'versioned_api';
            resolutionStats.legacyApi++; // Reusing counter for versioned_api
          }
          // Priority 2: Share/Post text fallback
          else if (meta.reference && shareContentData.has(meta.reference)) {
            creativeName = shareContentData.get(meta.reference)!.text;
            resolutionSource = 'share_api';
            resolutionStats.versionedApiFallback++; // Reusing counter for share_api
          }
          // Priority 3: Placeholder with campaign context
          else {
            const campaignName = campaignMap.get(meta.campaignId) || 'Unknown Campaign';
            creativeName = `${campaignName} - Creative ${creativeId}`;
            resolutionSource = 'placeholder';
            resolutionStats.placeholder++;
          }
          
          // Extract imageUrl - prefer versioned API, fallback to share content
          let imageUrl = meta.imageUrl || '';
          if (!imageUrl && meta.reference && shareContentData.has(meta.reference)) {
            imageUrl = shareContentData.get(meta.reference)!.imageUrl;
          }
          
          const campaignName = campaignMap.get(meta.campaignId) || 'Unknown Campaign';
          const metrics = analyticsMap.get(creativeId) || { impressions: 0, clicks: 0, spent: 0, spentUsd: 0, leads: 0, conversions: 0, formOpens: 0 };

          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const cpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpm = metrics.impressions > 0 ? (metrics.spent / metrics.impressions) * 1000 : 0;

          reportElements.push({
            creativeId,
            creativeName,
            campaignName,
            status: meta.status || 'UNKNOWN',
            type: meta.type || 'UNKNOWN',
            imageUrl: imageUrl || undefined,
            // The post this ad promotes. The same post run in several campaigns is several
            // creatives with one reference, so the Overview merges on it.
            reference: meta.reference || undefined,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            costInLocalCurrency: metrics.spent.toFixed(2),
            costInUsd: metrics.spentUsd.toFixed(2),
            leads: metrics.leads,
            conversions: metrics.conversions,
            formOpens: metrics.formOpens,
            ctr: ctr.toFixed(2),
            cpc: cpc.toFixed(2),
            cpm: cpm.toFixed(2),
            _resolutionSource: resolutionSource,
          });
        });

        // Sort by spend descending
        reportElements.sort((a, b) => parseFloat(b.costInLocalCurrency) - parseFloat(a.costInLocalCurrency));
        
        // Log resolution statistics
        console.log('[Resolution Stats] Creative name resolution breakdown:');
        console.log(`  - Versioned API (name field): ${resolutionStats.legacyApi}`);
        console.log(`  - Share/Post API fallback: ${resolutionStats.versionedApiFallback}`);
        console.log(`  - Placeholder (unresolved): ${resolutionStats.placeholder}`);
        console.log(`  - Total creatives: ${resolutionStats.total}`);
        
        const creativesWithData = reportElements.filter(r => r.impressions > 0 || parseFloat(r.costInLocalCurrency) > 0).length;
        const creativesWithImages = reportElements.filter(r => r.imageUrl).length;
        
        console.log(`[get_creative_report] Complete. Total: ${reportElements.length}, with data: ${creativesWithData}, with images: ${creativesWithImages}`);
        
        return new Response(JSON.stringify({ 
          elements: reportElements,
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            timeGranularity: granularity,
            totalCreatives: reportElements.length,
            creativesWithData,
            resolutionStats,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_ad_analytics': {
        const { accountId, dateRange, timeGranularity } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const granularity = timeGranularity || 'ALL';
        
        console.log(`[get_ad_analytics] Starting for account ${accountId}, date range: ${startDate} to ${endDate}, granularity: ${granularity}`);

        // Step 1: Call Ad Analytics API with q=statistics and pivot=CREATIVE
        console.log('[Step 1] Fetching analytics with pivot=CREATIVE...');
        
        // First need campaigns for the CREATIVE pivot
        const campaignsResponse = await fetch(
          `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=100`,
          { headers: { 'Authorization': `Bearer ${accessToken}` } }
        );
        
        if (!campaignsResponse.ok) {
          const errorText = await campaignsResponse.text();
          console.error('[get_ad_analytics] Failed to fetch campaigns:', campaignsResponse.status, errorText);
          return new Response(JSON.stringify({ error: `Failed to fetch campaigns: ${campaignsResponse.status}`, elements: [] }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        
        const campaignsData = await campaignsResponse.json();
        const campaignMap = new Map((campaignsData.elements || []).map((c: any) => [c.id.toString(), c.name]));
        const campaignIds = (campaignsData.elements || []).map((c: any) => c.id.toString());
        console.log(`[Step 1] Found ${campaignIds.length} campaigns`);

        if (campaignIds.length === 0) {
          console.log('[Warning] No campaigns found, returning empty result');
          return new Response(JSON.stringify({ elements: [] }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Engagement + video counts, passed through per creative under the same names LinkedIn uses
        const AD_ENGAGEMENT_FIELDS = ['landingPageClicks', 'totalEngagements', 'likes', 'comments', 'shares', 'follows', 'videoViews', 'videoStarts'] as const;
        type EngagementCounts = Record<typeof AD_ENGAGEMENT_FIELDS[number], number>;
        const zeroEngagement = (): EngagementCounts => Object.fromEntries(AD_ENGAGEMENT_FIELDS.map(f => [f, 0])) as EngagementCounts;

        // Build analytics URL with pagination support - must include accounts parameter
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${new Date(startDate).getDate()}&` +
          `dateRange.start.month=${new Date(startDate).getMonth() + 1}&` +
          `dateRange.start.year=${new Date(startDate).getFullYear()}&` +
          `dateRange.end.day=${new Date(endDate).getDate()}&` +
          `dateRange.end.month=${new Date(endDate).getMonth() + 1}&` +
          `dateRange.end.year=${new Date(endDate).getFullYear()}&` +
          `timeGranularity=${granularity === 'ALL' ? 'ALL' : granularity}&` +
          `pivot=CREATIVE&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,costInUsd,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens,${AD_ENGAGEMENT_FIELDS.join(',')},pivotValue&` +
          `count=500&` +
          campaignIds.slice(0, 20).map((id: string, i: number) => `campaigns[${i}]=urn:li:sponsoredCampaign:${id}`).join('&');

        console.log(`[Step 1] Calling Ad Analytics API with ${Math.min(campaignIds.length, 20)} campaigns...`);
        const analyticsResponse = await fetch(analyticsUrl, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
        });

        if (!analyticsResponse.ok) {
          const errorText = await analyticsResponse.text();
          console.error('[Error] Failed to fetch analytics:', analyticsResponse.status, errorText);
          throw new Error(`Failed to fetch analytics: ${analyticsResponse.status}`);
        }

        const analyticsData = await analyticsResponse.json();
        console.log(`[Step 1] Received ${analyticsData.elements?.length || 0} analytics records`);

        // Aggregate analytics by creative URN
        const analyticsMap = new Map<string, { impressions: number; clicks: number; spent: number; spentUsd: number; leads: number; conversions: number; formOpens: number; engagement: EngagementCounts }>();
        (analyticsData.elements || []).forEach((el: any) => {
          const creativeUrn = el.pivotValue || '';
          const creativeId = creativeUrn.split(':').pop() || '';
          if (!creativeId) return;

          const existing = analyticsMap.get(creativeId) || { impressions: 0, clicks: 0, spent: 0, spentUsd: 0, leads: 0, conversions: 0, formOpens: 0, engagement: zeroEngagement() };
          const engagement = zeroEngagement();
          AD_ENGAGEMENT_FIELDS.forEach(f => { engagement[f] = existing.engagement[f] + (el[f] || 0); });
          analyticsMap.set(creativeId, {
            impressions: existing.impressions + (el.impressions || 0),
            clicks: existing.clicks + (el.clicks || 0),
            spent: existing.spent + parseFloat(el.costInLocalCurrency || '0'),
            spentUsd: existing.spentUsd + parseFloat(el.costInUsd || '0'),
            leads: existing.leads + (el.oneClickLeads || 0),
            conversions: existing.conversions + (el.externalWebsiteConversions || 0),
            formOpens: existing.formOpens + (el.oneClickLeadFormOpens || 0),
            engagement,
          });
        });
        console.log(`[Step 1] Aggregated analytics for ${analyticsMap.size} unique creatives`);

        // Step 2: Resolve creative URNs to names by calling Ad Creatives metadata endpoint
        console.log('[Step 2] Fetching creative metadata to resolve names...');
        const creativesResponse = await fetch(
          `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500`,
          { headers: { 'Authorization': `Bearer ${accessToken}` } }
        );
        
        if (!creativesResponse.ok) {
          const errorText = await creativesResponse.text();
          console.error('[Error] Failed to fetch creatives:', creativesResponse.status, errorText);
          throw new Error(`Failed to fetch creatives: ${creativesResponse.status}`);
        }
        
        const creativesData = await creativesResponse.json();
        console.log(`[Step 2] Fetched ${creativesData.elements?.length || 0} creative metadata records`);

        // Collect share URNs that need resolution
        const shareUrnsToResolve: string[] = [];
        const creativeToShareMap = new Map<string, string>(); // creativeId -> shareUrn
        
        // First pass: identify share URNs that need fetching
        (creativesData.elements || []).forEach((c: any) => {
          const creativeId = c.id?.toString() || '';
          if (c.variables?.data) {
            const variablesData = c.variables.data;
            const dsContent = variablesData['com.linkedin.ads.DirectSponsoredContentCreativeVariables'];
            const sponsoredUpdate = variablesData['com.linkedin.ads.SponsoredUpdateCreativeVariables'];
            
            if (dsContent?.share) {
              shareUrnsToResolve.push(dsContent.share);
              creativeToShareMap.set(creativeId, dsContent.share);
            } else if (sponsoredUpdate?.activity) {
              shareUrnsToResolve.push(sponsoredUpdate.activity);
              creativeToShareMap.set(creativeId, sponsoredUpdate.activity);
            }
          }
        });
        
        console.log(`[Step 2b] Found ${shareUrnsToResolve.length} shares to resolve for post content`);
        
        // Batch fetch share/post content to get human-readable titles and image URLs
        const shareContentMap = new Map<string, { text: string; imageUrl: string }>(); // shareUrn -> { text, imageUrl }
        
        if (shareUrnsToResolve.length > 0) {
          const uniqueShareUrns = [...new Set(shareUrnsToResolve)];
          const batchSize = 10;
          
          for (let i = 0; i < uniqueShareUrns.length; i += batchSize) {
            const batch = uniqueShareUrns.slice(i, i + batchSize);
            
            const sharePromises = batch.map(async (shareUrn) => {
              try {
                // Try shares endpoint first
                const shareResponse = await fetch(
                  `https://api.linkedin.com/v2/shares/${shareUrn}`,
                  { headers: { 'Authorization': `Bearer ${accessToken}` } }
                );
                
                if (shareResponse.ok) {
                  const shareData = await shareResponse.json();
                  let text = shareData.text?.text || '';
                  if (!text && shareData.content?.title) {
                    text = shareData.content.title;
                  }
                  if (!text && shareData.content?.description) {
                    text = shareData.content.description;
                  }
                  if (text && text.length > 60) {
                    text = text.substring(0, 57) + '...';
                  }
                  // Extract image from share content
                  const contentEntity = shareData.content?.contentEntities?.[0];
                  const imageUrl = contentEntity?.thumbnails?.[0]?.resolvedUrl || '';
                  return { urn: shareUrn, text: text || null, imageUrl };
                }
                
                // Try ugcPosts endpoint as fallback (for ugcPost URNs)
                if (shareUrn.includes('ugcPost')) {
                  const ugcResponse = await fetch(
                    `https://api.linkedin.com/v2/ugcPosts/${shareUrn}`,
                    { headers: { 'Authorization': `Bearer ${accessToken}` } }
                  );
                  
                  if (ugcResponse.ok) {
                    const ugcData = await ugcResponse.json();
                    const shareContent = ugcData.specificContent?.['com.linkedin.ugc.ShareContent'];
                    let text = shareContent?.shareCommentary?.text || '';
                    if (!text) {
                      const media = shareContent?.media?.[0];
                      text = media?.title?.text || media?.description?.text || '';
                    }
                    if (text && text.length > 60) {
                      text = text.substring(0, 57) + '...';
                    }
                    // Extract image from UGC post media
                    const media = shareContent?.media?.[0];
                    const imageUrl = media?.thumbnails?.[0]?.url || media?.originalUrl || '';
                    return { urn: shareUrn, text: text || null, imageUrl };
                  }
                }
                
                return { urn: shareUrn, text: null, imageUrl: '' };
              } catch (e) {
                console.log(`[Warning] Share lookup error for ${shareUrn}:`, e);
                return { urn: shareUrn, text: null, imageUrl: '' };
              }
            });
            
            const results = await Promise.all(sharePromises);
            results.forEach(result => {
              if (result.text || result.imageUrl) {
                shareContentMap.set(result.urn, { text: result.text || '', imageUrl: result.imageUrl });
              }
            });
          }
          console.log(`[Step 2b] Resolved ${shareContentMap.size} share entries`);
        }

        // Build creative metadata map with resolved names
        const creativeMetadataMap = new Map<string, { name: string; campaignId: string; campaignName: string; status: string; type: string; imageUrl: string }>();
        (creativesData.elements || []).forEach((c: any) => {
          const creativeId = c.id?.toString() || '';
          const campaignUrn = c.campaign || '';
          const campaignId = campaignUrn.split(':').pop() || '';
          
          let creativeName = '';
          let creativeType = 'UNKNOWN';
          
          if (c.variables?.data) {
            const variablesData = c.variables.data;
            const dsContent = variablesData['com.linkedin.ads.DirectSponsoredContentCreativeVariables'];
            const sponsoredUpdate = variablesData['com.linkedin.ads.SponsoredUpdateCreativeVariables'];
            const textAd = variablesData['com.linkedin.ads.TextAdCreativeVariables'];
            const spotlightAd = variablesData['com.linkedin.ads.SpotlightCreativeVariables'];
            const followerAd = variablesData['com.linkedin.ads.FollowerCreativeVariables'];
            const jobsAd = variablesData['com.linkedin.ads.JobsCreativeVariables'];
            const videoAd = variablesData['com.linkedin.ads.VideoCreativeVariables'];
            const carouselAd = variablesData['com.linkedin.ads.CarouselCreativeVariables'];
            
            // Check for explicit name field first
            if (dsContent?.name) {
              creativeName = dsContent.name;
              creativeType = 'SPONSORED_CONTENT';
            } else if (dsContent?.share) {
              // Try to get share content text
              const shareEntry = shareContentMap.get(dsContent.share);
              if (shareEntry?.text) {
                creativeName = shareEntry.text;
              } else {
                creativeName = `Sponsored Content #${dsContent.share.split(':').pop() || creativeId}`;
              }
              creativeType = 'SPONSORED_CONTENT';
            } else if (sponsoredUpdate?.activity) {
              // Try to get activity content text  
              const activityEntry = shareContentMap.get(sponsoredUpdate.activity);
              if (activityEntry?.text) {
                creativeName = activityEntry.text;
              } else {
                creativeName = `Sponsored Update #${sponsoredUpdate.activity.split(':').pop() || creativeId}`;
              }
              creativeType = 'SPONSORED_UPDATE';
            } else if (textAd) {
              // Text ads have title and description
              creativeName = textAd.title || textAd.text || `Text Ad #${creativeId}`;
              creativeType = 'TEXT_AD';
            } else if (spotlightAd) {
              // Spotlight/Dynamic ads
              creativeName = spotlightAd.headline || spotlightAd.ctaLabel || `Spotlight Ad #${creativeId}`;
              creativeType = 'SPOTLIGHT_AD';
            } else if (followerAd) {
              creativeName = followerAd.headline || `Follower Ad #${creativeId}`;
              creativeType = 'FOLLOWER_AD';
            } else if (jobsAd) {
              creativeName = jobsAd.headline || `Jobs Ad #${creativeId}`;
              creativeType = 'JOBS_AD';
            } else if (videoAd) {
              creativeName = videoAd.name || videoAd.title || `Video Ad #${creativeId}`;
              creativeType = 'VIDEO_AD';
            } else if (carouselAd) {
              const cardCount = carouselAd.cards?.length || 0;
              creativeName = `Carousel Ad (${cardCount} cards) #${creativeId}`;
              creativeType = 'CAROUSEL_AD';
            }
          }
          
          // Fallback naming based on creative reference or type
          if (!creativeName) {
            if (c.reference) {
              const refType = c.reference.split(':')[2] || '';
              if (refType === 'share') {
                creativeName = `Share Ad #${c.reference.split(':').pop()}`;
              } else if (refType === 'ugcPost') {
                creativeName = `UGC Post Ad #${c.reference.split(':').pop()}`;
              } else {
                creativeName = `Ad #${creativeId}`;
              }
            } else {
              creativeName = `Ad #${creativeId}`;
            }
          }
          
          // Resolve imageUrl from share content
          const shareUrn = creativeToShareMap.get(creativeId);
          const shareEntry = shareUrn ? shareContentMap.get(shareUrn) : undefined;
          const imageUrl = shareEntry?.imageUrl || '';
          
          const resolvedCampaignName = campaignMap.get(campaignId);
          creativeMetadataMap.set(creativeId, {
            name: creativeName,
            campaignId,
            campaignName: typeof resolvedCampaignName === 'string' ? resolvedCampaignName : `Campaign ${campaignId}`,
            status: c.status || 'UNKNOWN',
            type: creativeType !== 'UNKNOWN' ? creativeType : (c.type || 'UNKNOWN'),
            imageUrl,
          });
        });
        console.log(`[Step 2] Built metadata map for ${creativeMetadataMap.size} creatives`);

        // Step 3: Merge analytics metrics with resolved ad names
        console.log('[Step 3] Merging analytics with creative metadata...');
        const reportElements: any[] = [];
        
        analyticsMap.forEach((metrics, creativeId) => {
          const metadata = creativeMetadataMap.get(creativeId) || {
            name: `Creative ${creativeId}`,
            campaignId: '',
            campaignName: 'Unknown Campaign',
            status: 'UNKNOWN',
            type: 'UNKNOWN',
            imageUrl: '',
          };
          
          // Calculate derived metrics
          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const cpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpm = metrics.impressions > 0 ? (metrics.spent / metrics.impressions) * 1000 : 0;
          
          reportElements.push({
            adId: creativeId,
            adName: metadata.name,
            campaignName: metadata.campaignName,
            status: metadata.status,
            type: metadata.type,
            imageUrl: metadata.imageUrl || undefined,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            costInLocalCurrency: metrics.spent.toFixed(2),
            costInUsd: metrics.spentUsd.toFixed(2),
            leads: metrics.leads,
            conversions: metrics.conversions,
            formOpens: metrics.formOpens,
            ...metrics.engagement,
            ctr: ctr.toFixed(2),
            cpc: cpc.toFixed(2),
            cpm: cpm.toFixed(2),
          });
        });

        // Also include creatives with metadata but no analytics (zero metrics)
        creativeMetadataMap.forEach((metadata, creativeId) => {
          if (!analyticsMap.has(creativeId)) {
            reportElements.push({
              adId: creativeId,
              adName: metadata.name,
              campaignName: metadata.campaignName,
              status: metadata.status,
              type: metadata.type,
              imageUrl: metadata.imageUrl || undefined,
              impressions: 0,
              clicks: 0,
              costInLocalCurrency: '0.00',
              costInUsd: '0.00',
              leads: 0,
              conversions: 0,
              formOpens: 0,
              ...zeroEngagement(),
              ctr: '0.00',
              cpc: '0.00',
              cpm: '0.00',
            });
          }
        });

        // Sort by spend descending
        reportElements.sort((a, b) => parseFloat(b.costInLocalCurrency) - parseFloat(a.costInLocalCurrency));
        
        console.log(`[Step 3] Final report contains ${reportElements.length} ads`);
        console.log(`[get_ad_analytics] Complete. Total ads: ${reportElements.length}`);
        
        return new Response(JSON.stringify({ 
          elements: reportElements,
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            timeGranularity: granularity,
            totalAds: reportElements.length,
            adsWithData: analyticsMap.size,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'update_campaign_status': {
        const { campaignId, status } = params;
        const updateResponse = await fetch(
          `https://api.linkedin.com/v2/adCampaignsV2/${campaignId}`,
          {
            method: 'PATCH',
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'X-Restli-Method': 'partial_update',
            },
            body: JSON.stringify({ patch: { $set: { status } } }),
          }
        );
        
        console.log('Campaign status update:', updateResponse.ok ? 'success' : 'failed');
        return new Response(JSON.stringify({ success: updateResponse.ok }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_demographic_analytics': {
        const { accountId, dateRange, timeGranularity, pivot, campaignIds } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const granularity = timeGranularity || 'ALL';
        const selectedPivot = pivot || 'MEMBER_COMPANY';
        
        console.log(`[get_demographic_analytics] Starting for account ${accountId}, pivot: ${selectedPivot}, date range: ${startDate} to ${endDate}, campaigns: ${campaignIds?.length || 'all'}`);

        // Build campaign filter params if campaigns are specified
        let campaignParams = '';
        if (campaignIds && campaignIds.length > 0) {
          campaignParams = campaignIds.map((id: string, idx: number) => 
            `campaigns[${idx}]=urn:li:sponsoredCampaign:${id}`
          ).join('&') + '&';
        }

        // Build analytics URL with specified pivot
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${new Date(startDate).getDate()}&` +
          `dateRange.start.month=${new Date(startDate).getMonth() + 1}&` +
          `dateRange.start.year=${new Date(startDate).getFullYear()}&` +
          `dateRange.end.day=${new Date(endDate).getDate()}&` +
          `dateRange.end.month=${new Date(endDate).getMonth() + 1}&` +
          `dateRange.end.year=${new Date(endDate).getFullYear()}&` +
          `timeGranularity=${granularity === 'ALL' ? 'ALL' : granularity}&` +
          `pivot=${selectedPivot}&` +
          `${campaignParams}` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,costInUsd,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens,pivotValue&` +
          `count=10000`;

        console.log(`[get_demographic_analytics] Fetching analytics with pivot=${selectedPivot}...`);
        
        // Paginated fetch to get all demographic records
        let allElements: any[] = [];
        let startOffset = 0;
        const pageSize = 10000;
        let hasMore = true;
        
        while (hasMore) {
          const paginatedUrl = `${analyticsUrl}&start=${startOffset}`;
          console.log(`[get_demographic_analytics] Fetching page at offset ${startOffset}...`);
          
          const analyticsResponse = await fetch(paginatedUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
          });
          
          if (!analyticsResponse.ok) {
            const errorText = await analyticsResponse.text();
            console.error('[Error] Failed to fetch demographic analytics:', analyticsResponse.status, errorText);
            
            if (analyticsResponse.status === 400) {
              return new Response(JSON.stringify({ 
                error: `${selectedPivot} pivot may not be available for this account or requires additional permissions`,
                details: errorText,
                elements: [] 
              }), {
                status: 400,
                headers: { ...corsHeaders, 'Content-Type': 'application/json' },
              });
            }
            throw new Error(`Demographic Analytics API error: ${analyticsResponse.status}`);
          }
          
          const analyticsData = await analyticsResponse.json();
          const pageElements = analyticsData.elements || [];
          allElements = allElements.concat(pageElements);
          
          console.log(`[get_demographic_analytics] Page returned ${pageElements.length} records, total so far: ${allElements.length}`);
          
          // Continue only while the page came back completely full. Do NOT trust
          // paging.total — for demographic pivots LinkedIn reports the underlying
          // record count (not pivot-row count), and re-requesting with &start=
          // can return the same rows again, which we would then double-count.
          if (pageElements.length >= pageSize) {
            startOffset += pageSize;
          } else {
            hasMore = false;
          }
          
          // Safety limit to prevent infinite loops
          if (startOffset > 100000) {
            console.log(`[get_demographic_analytics] Reached safety limit at offset ${startOffset}`);
            hasMore = false;
          }
        }
        
        console.log(`[get_demographic_analytics] Total received: ${allElements.length} demographic records`);

        // Aggregate by pivot value
        const entityMap = new Map<string, {
          entityUrn: string;
          impressions: number;
          clicks: number;
          spent: number;
          spentUsd: number;
          leads: number;
          conversions: number;
          formOpens: number;
        }>();

        allElements.forEach((el: any) => {
          const entityUrn = el.pivotValue || '';
          if (!entityUrn) return;

          const existing = entityMap.get(entityUrn) || {
            entityUrn,
            impressions: 0,
            clicks: 0,
            spent: 0,
            spentUsd: 0,
            leads: 0,
            conversions: 0,
            formOpens: 0,
          };
          entityMap.set(entityUrn, {
            entityUrn,
            impressions: existing.impressions + (el.impressions || 0),
            clicks: existing.clicks + (el.clicks || 0),
            spent: existing.spent + parseFloat(el.costInLocalCurrency || '0'),
            spentUsd: existing.spentUsd + parseFloat(el.costInUsd || '0'),
            leads: existing.leads + (el.oneClickLeads || 0),
            conversions: existing.conversions + (el.externalWebsiteConversions || 0),
            formOpens: existing.formOpens + (el.oneClickLeadFormOpens || 0),
          });
        });

        console.log(`[get_demographic_analytics] Aggregated data for ${entityMap.size} unique entities`);

        // Resolve entity names based on pivot type
        const entityNames = new Map<string, string>();
        const entityUrns = Array.from(entityMap.keys());
        
        if (selectedPivot === 'MEMBER_COMPANY' && entityUrns.length > 0) {
          // Resolve company URNs to names via Organization API
          const companyIds = entityUrns
            .map(urn => urn.split(':').pop())
            .filter(id => id && !isNaN(Number(id)));
          
          if (companyIds.length > 0) {
            const batchSize = 50;
            for (let i = 0; i < companyIds.length; i += batchSize) {
              const batch = companyIds.slice(i, i + batchSize);
              const idsParam = batch.map((id, idx) => `ids[${idx}]=${id}`).join('&');
              
              try {
                const orgResponse = await fetch(
                  `https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(id,localizedName))`,
                  { headers: { 'Authorization': `Bearer ${accessToken}` } }
                );
                
                if (orgResponse.ok) {
                  const orgData = await orgResponse.json();
                  const results = orgData.results || {};
                  Object.entries(results).forEach(([id, org]: [string, any]) => {
                    if (org?.localizedName) {
                      entityNames.set(`urn:li:organization:${id}`, org.localizedName);
                    }
                  });
                }
              } catch (e) {
                console.log('[Warning] Organization lookup failed:', e);
              }
            }
          }
        } else if (selectedPivot === 'MEMBER_JOB_TITLE') {
          // Resolve job title URNs using LinkedIn Standardized Titles batch API + DB cache
          // Format: urn:li:title:X -> /v2/standardizedTitles?ids=List(X,Y,...)
          const titleIds: string[] = [];
          entityUrns.forEach(urn => {
            const match = urn.match(/^urn:li:title:(\d+)$/);
            if (match) {
              titleIds.push(match[1]);
            } else {
              entityNames.set(urn, urn || 'Unknown Job Title');
            }
          });

          console.log(`[get_demographic_analytics] Resolving ${titleIds.length} job title URNs`);

          // 1) DB cache lookup (30-day TTL)
          const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
          const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
          const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
          const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
          const resolvedNames = new Map<string, string>();

          if (titleIds.length > 0) {
            const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
            const { data: cachedRows } = await supabaseAdmin
              .from('title_metadata_cache')
              .select('title_id, name')
              .in('title_id', titleIds)
              .gte('updated_at', thirtyDaysAgo);
            for (const row of (cachedRows || [])) {
              if (row.name) resolvedNames.set(row.title_id, row.name);
            }
            console.log(`[get_demographic_analytics] Title cache hits: ${resolvedNames.size}/${titleIds.length}`);

            // 2) Fetch uncached via batch standardizedTitles
            const uncachedIds = titleIds.filter(id => !resolvedNames.has(id));
            const newMetadata: any[] = [];
            const batchSize = 50;
            for (let i = 0; i < uncachedIds.length; i += batchSize) {
              const batchIds = uncachedIds.slice(i, i + batchSize);
              const url = `https://api.linkedin.com/v2/standardizedTitles?ids=List(${batchIds.join(',')})`;
              try {
                const resp = await fetch(url, {
                  headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'X-Restli-Protocol-Version': '2.0.0',
                  },
                });
                if (!resp.ok) {
                  const errText = await resp.text();
                  console.error(`[get_demographic_analytics] standardizedTitles ${resp.status}: ${errText.slice(0, 200)}`);
                  continue;
                }
                const data = await resp.json();
                const results = data.results || {};
                for (const [titleId, info] of Object.entries(results)) {
                  if (!info) continue;
                  const i2 = info as any;
                  const name = i2.name?.localized?.en_US || i2.name?.preferredLocale?.name || null;
                  if (name) {
                    resolvedNames.set(titleId, name);
                    newMetadata.push({
                      title_id: titleId,
                      name,
                      function_urn: i2.jobFunction || null,
                      super_title_urn: i2.superTitle || null,
                    });
                  }
                }
              } catch (e) {
                console.error(`[get_demographic_analytics] standardizedTitles fetch error:`, e);
              }
            }

            if (newMetadata.length > 0) {
              await supabaseAdmin
                .from('title_metadata_cache')
                .upsert(newMetadata, { onConflict: 'title_id' });
            }
          }

          titleIds.forEach(id => {
            entityNames.set(`urn:li:title:${id}`, resolvedNames.get(id) || `Title ${id}`);
          });
        } else {
          // For other pivots, extract human-readable name from URN or use as-is
          entityUrns.forEach(urn => {
            if (urn.includes(':')) {
              // URN format like "urn:li:function:1"
              entityNames.set(urn, formatPivotValue(urn, selectedPivot));
            } else {
              // Plain text value
              entityNames.set(urn, urn || 'Unknown');
            }
          });
        }

        console.log(`[get_demographic_analytics] Resolved ${entityNames.size} entity names`);

        // Build final report
        const reportElements: any[] = [];
        entityMap.forEach((metrics, entityUrn) => {
          const entityName = entityNames.get(entityUrn) || extractNameFromUrn(entityUrn);
          
          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const cpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpm = metrics.impressions > 0 ? (metrics.spent / metrics.impressions) * 1000 : 0;
          
          reportElements.push({
            entityUrn,
            entityName,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            costInLocalCurrency: metrics.spent.toFixed(2),
            costInUsd: metrics.spentUsd.toFixed(2),
            leads: metrics.leads,
            conversions: metrics.conversions,
            formOpens: metrics.formOpens,
            ctr: ctr.toFixed(2),
            cpc: cpc.toFixed(2),
            cpm: cpm.toFixed(2),
          });
        });

        reportElements.sort((a, b) => b.impressions - a.impressions);
        
        console.log(`[get_demographic_analytics] Complete. Total entities: ${reportElements.length}`);

        // Job titles: add super title + job function from LinkedIn's targeting workbook (additive)
        let demoElements: any[] = reportElements;
        let taxonomyMatched: number | undefined;
        if (selectedPivot === 'MEMBER_JOB_TITLE') {
          const { enrichWithTaxonomy } = await import('./job-title-taxonomy.ts');
          const enriched = enrichWithTaxonomy(reportElements, 'entityName');
          demoElements = enriched.rows;
          taxonomyMatched = enriched.matched;
        }
        
        return new Response(JSON.stringify({ 
          elements: demoElements,
          metadata: {
            accountId,
            pivot: selectedPivot,
            dateRange: { start: startDate, end: endDate },
            timeGranularity: granularity,
            totalEntities: reportElements.length,
            ...(taxonomyMatched !== undefined ? { taxonomyMatched } : {}),
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_company_intelligence': {
        // Company Intelligence API: companies engaging with the account, paid +
        // organic. Filters, paging and error kinds live in account-intel.ts.
        const ai = params || {};
        try {
          // Company Journey: all six lookback windows (bucketed client-side), and one company's daily paid data.
          if (ai.breakdown === 'windows' || ai.breakdown === 'daily') {
            const result = ai.breakdown === 'windows'
              ? await fetchWindowSeries(accessToken, { accountId: ai.accountId })
              : await fetchCompanyDaily(accessToken, { accountId: ai.accountId, lookbackWindow: ai.lookbackWindow, companyPageUrl: ai.companyPageUrl, companyWebsite: ai.companyWebsite, companyName: ai.companyName });
            return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          // Matched audiences the account's campaigns target — options for the adSegments filter.
          if (ai.breakdown === 'segments') {
            const result = await fetchAdSegments(accessToken, { accountId: ai.accountId });
            return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          // Influence Matcher: daily paid touches for many orgs over an explicit range (deal alignment).
          if (ai.breakdown === 'touches' || ai.breakdown === 'touch_campaigns') {
            const q = { accountId: ai.accountId, orgIds: ai.orgIds, from: ai.from, to: ai.to };
            const result = ai.breakdown === 'touches' ? await fetchCompanyTouches(accessToken, q) : await fetchTouchCampaigns(accessToken, q);
            return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          // Campaign → creative drill-down comes from Ad Analytics (Account Intel has no creative filter).
          if (ai.breakdown === 'creative') {
            const result = await fetchCreativeBreakdown(accessToken, { accountId: ai.accountId, campaignId: ai.campaignId, lookbackWindow: ai.lookbackWindow });
            return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          if (ai.breakdown === 'campaign_title') {
            const result = await fetchCampaignTitle(accessToken, { accountId: ai.accountId, lookbackWindow: ai.lookbackWindow, from: ai.from, to: ai.to, campaignIds: Array.isArray(ai.campaignIds) ? ai.campaignIds.map(String) : [] });
            return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          if (ai.breakdown === 'campaign_seniority') {
            const result = await fetchCampaignSeniority(accessToken, { accountId: ai.accountId, lookbackWindow: ai.lookbackWindow, campaignIds: Array.isArray(ai.campaignIds) ? ai.campaignIds.map(String) : [] });
            return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          // Per-company breakdowns: one call per campaign / seniority / job function, pivoted.
          if (ai.breakdown === 'campaign' || ai.breakdown === 'audience') {
            const result = ai.breakdown === 'campaign'
              ? await fetchCampaignBreakdown(accessToken, { accountId: ai.accountId, lookbackWindow: ai.lookbackWindow })
              : await fetchAudienceBreakdown(accessToken, { accountId: ai.accountId });
            return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
          const result = await fetchAccountIntel(accessToken, {
            accountId: ai.accountId, lookbackWindow: ai.lookbackWindow, campaignId: ai.campaignId,
            campaignGroupId: ai.campaignGroupId, objectiveType: ai.objectiveType, seniority: ai.seniority,
            seniorities: Array.isArray(ai.seniorities) ? ai.seniorities.map(String) : undefined,
            jobFunction: ai.jobFunction, adSegmentIds: Array.isArray(ai.adSegmentIds) ? ai.adSegmentIds.map(String) : undefined,
            check: ai.check === true, scanStart: ai.scanStart,
          });
          return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (e) {
          const err = e as AccountIntelError;
          return new Response(JSON.stringify({ error: String(err?.message || e), kind: err?.kind || 'error', details: err?.details || '' }), {
            status: err?.status || 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      // Company matched audience from a company list (Account momentum lists) via
      // LinkedIn's CSV list upload. Creates the list only — attaches it to no campaign.
      // Not platform-gated: the dashboard doesn't require sign-in, and LinkedIn
      // itself refuses audience management to VIEWER roles. Not in the product
      // MCP allowlist.
      case 'create_company_audience':
      case 'get_company_audience': {
        try {
          const p = params || {};
          const result = action === 'create_company_audience'
            ? await createCompanyAudience(accessToken, { accountId: p.accountId, name: p.name, companies: p.companies })
            : await getCompanyAudience(accessToken, { segmentId: p.segmentId });
          return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (e) {
          const err = e as AccountIntelError;
          return new Response(JSON.stringify({ error: String(err?.message || e), kind: err?.kind || 'error', details: err?.details || '' }), {
            status: err?.status || 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_company_demographic': {
        const { accountId, dateRange, timeGranularity, campaignIds, offset: reqOffset, limit: reqLimit } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const granularity = timeGranularity || 'ALL';
        const batchOffset = typeof reqOffset === 'number' ? reqOffset : 0;
        const batchLimit = typeof reqLimit === 'number' ? reqLimit : 2000;
        
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
        
        console.log(`[get_company_demographic] Starting for account ${accountId}, date range: ${startDate} to ${endDate}, campaigns: ${campaignIds?.length || 'all'}, offset: ${batchOffset}, limit: ${batchLimit}`);

        // Step 1: Fetch demographic analytics with MEMBER_COMPANY pivot (account-level aggregation)
        let analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=${granularity === 'ALL' ? 'ALL' : granularity}&` +
          `pivot=MEMBER_COMPANY&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,landingPageClicks,costInLocalCurrency,costInUsd,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens,totalEngagements,likes,comments,reactions,shares,pivotValue&` +
          `count=10000`;

        if (campaignIds && campaignIds.length > 0) {
          campaignIds.forEach((id: string, i: number) => {
            analyticsUrl += `&campaigns[${i}]=urn:li:sponsoredCampaign:${id}`;
          });
        }

        console.log('[get_company_demographic] Step 1: Fetching company demographic analytics...');

        // Aggregate by company URN directly during pagination to reduce peak memory
        const companyMap = new Map<string, {
          entityUrn: string;
          impressions: number;
          clicks: number;
          spent: number;
          spentUsd: number;
          leads: number;
          conversions: number;
          formOpens: number;
          engagements: number;
          landingPageClicks: number;
          likes: number;
          comments: number;
          reactions: number;
          shares: number;
        }>();
        
        let startOffset = 0;
        const pageSize = 10000;
        let hasMore = true;
        let totalReceived = 0;
        let prevPageSig = '';

        while (hasMore) {
          const paginatedUrl = `${analyticsUrl}&start=${startOffset}`;
          const analyticsResponse = await fetch(paginatedUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
          });

          if (!analyticsResponse.ok) {
            const errorText = await analyticsResponse.text();
            console.error('[Error] Failed to fetch company demographic:', analyticsResponse.status, errorText);
            return new Response(JSON.stringify({
              error: 'MEMBER_COMPANY pivot may not be available for this account',
              details: errorText,
              elements: []
            }), {
              status: 200,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }

          const analyticsData = await analyticsResponse.json();
          const pageElements = analyticsData.elements || [];

          // LinkedIn's adAnalytics finder does not reliably honor &start= for
          // aggregated pivot queries — it can return the SAME page again. If this
          // page is identical to the previous one, stop instead of re-summing
          // (which would inflate every company's metrics by a whole-number factor).
          const pageSig = pageElements.length > 0
            ? `${pageElements.length}:${pageElements[0]?.pivotValue || ''}:${pageElements[pageElements.length - 1]?.pivotValue || ''}`
            : 'empty';
          if (pageElements.length > 0 && pageSig === prevPageSig) {
            console.warn('[get_company_demographic] Duplicate page detected (LinkedIn ignored &start=); stopping pagination to avoid double-counting.');
            break;
          }
          prevPageSig = pageSig;

          totalReceived += pageElements.length;

          // Aggregate immediately instead of collecting all elements
          for (const el of pageElements) {
            const entityUrn = el.pivotValue || '';
            if (!entityUrn) continue;
            
            const existing = companyMap.get(entityUrn);
            if (existing) {
              existing.impressions += (el.impressions || 0);
              existing.clicks += (el.clicks || 0);
              existing.spent += parseFloat(el.costInLocalCurrency || '0');
              existing.spentUsd += parseFloat(el.costInUsd || '0');
              existing.leads += (el.oneClickLeads || 0);
              existing.conversions += (el.externalWebsiteConversions || 0);
              existing.formOpens += (el.oneClickLeadFormOpens || 0);
              existing.landingPageClicks += (el.landingPageClicks || 0);
              existing.engagements += (el.totalEngagements || 0);
              existing.likes += (el.likes || 0);
              existing.comments += (el.comments || 0);
              existing.reactions += (el.reactions || 0);
              existing.shares += (el.shares || 0);
            } else {
              companyMap.set(entityUrn, {
                entityUrn,
                impressions: el.impressions || 0,
                clicks: el.clicks || 0,
                spent: parseFloat(el.costInLocalCurrency || '0'),
                spentUsd: parseFloat(el.costInUsd || '0'),
                leads: el.oneClickLeads || 0,
                conversions: el.externalWebsiteConversions || 0,
                formOpens: el.oneClickLeadFormOpens || 0,
                landingPageClicks: el.landingPageClicks || 0,
                engagements: el.totalEngagements || 0,
                likes: el.likes || 0,
                comments: el.comments || 0,
                reactions: el.reactions || 0,
                shares: el.shares || 0,
              });
            }
          }
          
          // Only continue while the page came back completely full — the one
          // trustworthy signal that more rows may exist. Do NOT consult
          // paging.total: for demographic pivots LinkedIn reports the underlying
          // record count (campaign×creative×company), not the pivot-row count,
          // so trusting it made this loop re-request and re-sum the same
          // companies, inflating every metric ~N×.
          if (pageElements.length >= pageSize) {
            startOffset += pageElements.length;
          } else {
            hasMore = false;
          }

          if (startOffset > 100000) {
            hasMore = false;
          }
        }

        console.log(`[get_company_demographic] Total received: ${totalReceived} records, aggregated to ${companyMap.size} unique companies (ratio should be ~1:1 for timeGranularity=ALL)`);

        // Filter out zero-metric entries before sorting/slicing so totalCompanies and hasMore are accurate
        const allCompaniesSorted = Array.from(companyMap.entries())
          .filter(([, m]) => m.impressions > 0 || m.clicks > 0 || m.spent > 0 || m.leads > 0)
          .sort((a, b) => b[1].impressions - a[1].impressions);
        const totalCompaniesCount = allCompaniesSorted.length;
        const slicedCompanies = allCompaniesSorted.slice(batchOffset, batchOffset + batchLimit);
        const hasMoreCompanies = (batchOffset + batchLimit) < totalCompaniesCount;
        
        // Build a trimmed companyMap for this batch only
        const batchCompanyMap = new Map(slicedCompanies);
        console.log(`[get_company_demographic] Returning batch: offset=${batchOffset}, limit=${batchLimit}, batchSize=${slicedCompanies.length}, total=${totalCompaniesCount}, hasMore=${hasMoreCompanies}`);

        // Run name resolution (Steps 2+3) — objective breakdown is always lazy-loaded via get_objective_breakdowns
        const companyUrns = Array.from(batchCompanyMap.keys());
        const companyNames = new Map<string, string>();
        const companyWebsites = new Map<string, { website: string | null; linkedInUrl: string | null; status: string }>();

        // Name resolution task (Steps 2+3)
        const nameResolutionTask = async () => {
          const orgIdToUrn = new Map<string, string>();
          companyUrns.forEach(urn => {
            const match = urn.match(/^urn:li:organization:(\d+)$/);
            if (match) orgIdToUrn.set(match[1], urn);
          });
          
          const orgIds = Array.from(orgIdToUrn.keys());
          console.log(`[get_company_demographic] Step 2: Resolving ${orgIds.length} organization IDs...`);

          if (orgIds.length > 0) {
            const batchSize = 50;
            for (let i = 0; i < orgIds.length; i += batchSize) {
              const batch = orgIds.slice(i, i + batchSize);
              const idsParam = batch.map((id, idx) => `ids[${idx}]=${id}`).join('&');
              
              try {
                const orgResponse = await fetch(
                  `https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(id,localizedName,localizedWebsite,vanityName))`,
                  { headers: { 'Authorization': `Bearer ${accessToken}` } }
                );
                
                if (orgResponse.ok) {
                  const orgData = await orgResponse.json();
                  const results = orgData.results || {};
                  
                  Object.entries(results).forEach(([id, org]: [string, any]) => {
                    const urn = orgIdToUrn.get(id);
                    if (!urn) return;
                    if (org?.localizedName) companyNames.set(urn, org.localizedName);
                    const website = org?.localizedWebsite || null;
                    const vanityName = org?.vanityName || null;
                    const linkedInUrl = vanityName ? `https://www.linkedin.com/company/${vanityName}` : null;
                    companyWebsites.set(urn, {
                      website, linkedInUrl,
                      status: website ? 'resolved' : (vanityName ? 'fallback' : 'unresolved'),
                    });
                  });
                }
              } catch (e) {
                console.log('[Warning] Organization lookup failed:', e);
              }
            }
          }
          
          console.log(`[get_company_demographic] Resolved ${companyNames.size} company names`);

          // Step 3: Vanity lookups for unresolved companies
          const unresolvedUrns = companyUrns.filter(urn => {
            const info = companyWebsites.get(urn);
            return !info || info.status === 'unresolved';
          });
          
          if (unresolvedUrns.length > 0) {
            console.log(`[get_company_demographic] Step 3: Vanity lookup for ${unresolvedUrns.length} unresolved companies...`);
            const batchSize = 10;
            for (let i = 0; i < Math.min(unresolvedUrns.length, 50); i += batchSize) {
              const batch = unresolvedUrns.slice(i, i + batchSize);
              const vanityPromises = batch.map(async (urn) => {
                const companyName = companyNames.get(urn);
                if (!companyName) return { urn, result: null };
                const vanityGuess = companyName.toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-').slice(0, 50);
                try {
                  const vanityResponse = await fetch(
                    `https://api.linkedin.com/rest/organizations?q=vanityName&vanityName=${encodeURIComponent(vanityGuess)}`,
                    { headers: { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' } }
                  );
                  if (vanityResponse.ok) {
                    const vanityData = await vanityResponse.json();
                    if (vanityData.elements && vanityData.elements.length > 0) {
                      const org = vanityData.elements[0];
                      return { urn, result: { website: org.localizedWebsite || null, linkedInUrl: org.vanityName ? `https://www.linkedin.com/company/${org.vanityName}` : null, status: org.localizedWebsite ? 'resolved' : 'fallback' } };
                    }
                  }
                  return { urn, result: null };
                } catch (e) { return { urn, result: null }; }
              });
              const results = await Promise.all(vanityPromises);
              results.forEach(({ urn, result }) => { if (result) companyWebsites.set(urn, result); });
            }
          }
        };

        // Objective breakdowns are always lazy-loaded via get_objective_breakdowns action
        // Just run name resolution
        console.log(`[get_company_demographic] Running name resolution for ${companyUrns.length} companies...`);
        await nameResolutionTask();

        // Build final report
        const reportElements: any[] = [];
        batchCompanyMap.forEach((metrics, entityUrn) => {
          const entityName = companyNames.get(entityUrn) || extractNameFromUrn(entityUrn);
          const websiteInfo = companyWebsites.get(entityUrn) || { website: null, linkedInUrl: null, status: 'unresolved' };
          
          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const cpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpm = metrics.impressions > 0 ? (metrics.spent / metrics.impressions) * 1000 : 0;
          
          reportElements.push({
            entityUrn, entityName,
            website: websiteInfo.website,
            linkedInUrl: websiteInfo.linkedInUrl,
            enrichmentStatus: websiteInfo.status,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            landingPageClicks: metrics.landingPageClicks,
            costInLocalCurrency: metrics.spent.toFixed(2),
            costInUsd: metrics.spentUsd.toFixed(2),
            leads: metrics.leads,
            conversions: metrics.conversions,
            formOpens: metrics.formOpens,
            engagements: metrics.engagements,
            likes: metrics.likes,
            comments: metrics.comments,
            reactions: metrics.reactions,
            shares: metrics.shares,
            ctr: ctr.toFixed(2), cpc: cpc.toFixed(2), cpm: cpm.toFixed(2),
          });
        });

        const filteredElements = reportElements;
        filteredElements.sort((a, b) => b.impressions - a.impressions);
        
        const resolvedCount = filteredElements.filter(r => r.enrichmentStatus === 'resolved').length;
        const unresolvedCount = filteredElements.filter(r => r.enrichmentStatus === 'unresolved').length;
        
        console.log(`[get_company_demographic] Complete. Batch: ${filteredElements.length}, Total: ${totalCompaniesCount}, HasMore: ${hasMoreCompanies}`);
        
        return new Response(JSON.stringify({ 
          elements: filteredElements,
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            timeGranularity: granularity,
            totalCompanies: totalCompaniesCount,
            batchSize: filteredElements.length,
            offset: batchOffset,
            hasMore: hasMoreCompanies,
            resolvedCount, unresolvedCount,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_objective_breakdowns': {
        // Lazy-load objective breakdowns; optionally scoped to specific company URNs
        const { accountId, dateRange, campaignIds: filterCampaignIds, companyUrns: filterCompanyUrns } = params || {};
        const companyUrnSet: Set<string> | null = filterCompanyUrns && filterCompanyUrns.length > 0 ? new Set(filterCompanyUrns) : null;
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
        const analyticsFields = 'impressions,clicks,landingPageClicks,costInLocalCurrency,oneClickLeads,oneClickLeadFormOpens,externalWebsiteConversions,totalEngagements,likes,comments,reactions,shares,pivotValue';
        const buildAnalyticsQuery = (extraParams: string[]) => [
          'q=analytics',
          `dateRange.start.day=${startDay}`,
          `dateRange.start.month=${startMonth}`,
          `dateRange.start.year=${startYear}`,
          `dateRange.end.day=${endDay}`,
          `dateRange.end.month=${endMonth}`,
          `dateRange.end.year=${endYear}`,
          'timeGranularity=ALL',
          ...extraParams,
        ].join('&');

        console.log(`[get_objective_breakdowns] Starting for account ${accountId}`);

        try {
          // Step 1: Fetch all campaigns with pagination
          const allCampaigns: any[] = [];
          let campStart = 0;
          const campPageSize = 500;
          let hasMoreCamps = true;
          while (hasMoreCamps) {
            const campUrl = `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=${campPageSize}&start=${campStart}`;
            const campResponse = await fetch(campUrl, { headers: { 'Authorization': `Bearer ${accessToken}` } });
            if (!campResponse.ok) { hasMoreCamps = false; break; }
            const campData = await campResponse.json();
            const pageCamps = campData.elements || [];
            allCampaigns.push(...pageCamps);
            if (pageCamps.length < campPageSize) { hasMoreCamps = false; } else { campStart += campPageSize; }
          }
          console.log(`[get_objective_breakdowns] Fetched ${allCampaigns.length} campaigns`);

          // Step 1.5: Find campaigns that actually delivered in the date range (paginated)
          const campaignsActiveInRange = new Set<string>();
          try {
            const actPageSize = 10000;
            let actStart = 0;
            let actHasMore = true;
            while (actHasMore && actStart <= 100000) {
              const actQuery = buildAnalyticsQuery([
                'pivot=CAMPAIGN',
                `accounts[0]=urn:li:sponsoredAccount:${accountId}`,
                'fields=pivotValue,impressions',
                `count=${actPageSize}`,
                `start=${actStart}`,
              ]);
              const actResp = await fetch(`https://api.linkedin.com/v2/adAnalyticsV2?${actQuery}`, {
                headers: { 'Authorization': `Bearer ${accessToken}` },
              });
              if (!actResp.ok) { actHasMore = false; break; }
              const actData = await actResp.json();
              const actEls = actData.elements || [];
              for (const el of actEls) {
                if ((el.impressions || 0) > 0 && el.pivotValue) {
                  const m = el.pivotValue.match(/:(\d+)$/);
                  if (m) campaignsActiveInRange.add(m[1]);
                }
              }
              const paging = actData.paging;
              if (actEls.length === 0) { actHasMore = false; }
              else if (paging?.total && (actStart + actEls.length) < paging.total) { actStart += actEls.length; }
              else if (!paging?.total && actEls.length >= actPageSize) { actStart += actEls.length; }
              else { actHasMore = false; }
            }
            console.log(`[get_objective_breakdowns] Activity probe paged: ${campaignsActiveInRange.size} campaigns active in range`);
          } catch (e) {
            console.log('[get_objective_breakdowns] Campaign activity query failed, using all campaigns');
          }

          // Step 2: Group campaigns by objective. Keep UNCLASSIFIED bucket so deleted/objectiveless campaigns still count.
          const objectiveToCampaigns = new Map<string, string[]>();
          const campaignNameMap = new Map<string, string>();
          const filteredCampaignSet = filterCampaignIds && filterCampaignIds.length > 0 ? new Set(filterCampaignIds.map(String)) : null;
          const seenCampaignIds = new Set<string>();

          for (const campaign of allCampaigns) {
            const campaignId = campaign.id?.toString() || '';
            if (!campaignId) continue;
            // Bucket by objectiveType, fall back to type, fall back to UNCLASSIFIED
            const objective = campaign.objectiveType || campaign.type || 'UNCLASSIFIED';
            const campaignName = campaign.name || `Campaign ${campaignId}`;
            if (filteredCampaignSet && !filteredCampaignSet.has(campaignId)) continue;
            // NOTE: do NOT filter by campaignsActiveInRange here — the activity probe can
            // miss campaigns due to paging/limits, which would drop their companies (e.g. US NAVY)
            // from the breakdown even though they appear in the main demographic query.
            // We still use the probe below to backfill deleted/archived orphan campaigns.
            campaignNameMap.set(campaignId, campaignName);
            seenCampaignIds.add(campaignId);
            const existing = objectiveToCampaigns.get(objective) || [];
            existing.push(campaignId);
            objectiveToCampaigns.set(objective, existing);
          }

          // Step 2.5: Backfill campaigns that delivered impressions but aren't in /adCampaignsV2
          // (deleted/archived). Bucket them under UNCLASSIFIED so their company impressions show up.
          if (campaignsActiveInRange.size > 0) {
            const orphanIds: string[] = [];
            for (const id of campaignsActiveInRange) {
              if (seenCampaignIds.has(id)) continue;
              if (filteredCampaignSet && !filteredCampaignSet.has(id)) continue;
              orphanIds.push(id);
              campaignNameMap.set(id, `Campaign ${id}`);
            }
            if (orphanIds.length > 0) {
              const existing = objectiveToCampaigns.get('UNCLASSIFIED') || [];
              objectiveToCampaigns.set('UNCLASSIFIED', existing.concat(orphanIds));
              console.log(`[get_objective_breakdowns] Backfilled ${orphanIds.length} orphan campaigns into UNCLASSIFIED`);
            }
          }

          const uniqueObjectives = Array.from(objectiveToCampaigns.keys());
          console.log(`[get_objective_breakdowns] Found ${uniqueObjectives.length} objectives: ${uniqueObjectives.join(', ')}`);

          // Step 2.6: Probe creatives that delivered in range, then resolve names + parent campaigns
          // (LinkedIn doesn't allow MEMBER_COMPANY × CREATIVE dual pivot, so we list creatives that
          //  ran inside the matched campaigns instead of attributing per-company-per-creative.)
          // creativeId -> { name, campaignId }
          const creativeIdToInfo = new Map<string, { name: string; campaignId: string }>();
          try {
            const activeCreativeIds = new Set<string>();
            const crPageSize = 10000;
            let crStart = 0;
            let crHasMore = true;
            while (crHasMore && crStart <= 100000) {
              const crQuery = buildAnalyticsQuery([
                'pivot=CREATIVE',
                `accounts[0]=urn:li:sponsoredAccount:${accountId}`,
                'fields=pivotValue,impressions',
                `count=${crPageSize}`,
                `start=${crStart}`,
              ]);
              const crResp = await fetch(`https://api.linkedin.com/v2/adAnalyticsV2?${crQuery}`, {
                headers: { 'Authorization': `Bearer ${accessToken}` },
              });
              if (!crResp.ok) { crHasMore = false; break; }
              const crData = await crResp.json();
              const crEls = crData.elements || [];
              for (const el of crEls) {
                if ((el.impressions || 0) > 0 && el.pivotValue) {
                  const m = el.pivotValue.match(/:(\d+)$/);
                  if (m) activeCreativeIds.add(m[1]);
                }
              }
              const paging = crData.paging;
              if (crEls.length === 0) { crHasMore = false; }
              else if (paging?.total && (crStart + crEls.length) < paging.total) { crStart += crEls.length; }
              else if (!paging?.total && crEls.length >= crPageSize) { crStart += crEls.length; }
              else { crHasMore = false; }
            }
            console.log(`[get_objective_breakdowns] Creative probe: ${activeCreativeIds.size} creatives active in range`);

            // Resolve names + parent campaign for each active creative (cap 500, batches of 10)
            const creativeIdList = Array.from(activeCreativeIds).slice(0, 500);
            const batchSize = 10;
            for (let i = 0; i < creativeIdList.length; i += batchSize) {
              const batch = creativeIdList.slice(i, i + batchSize);
              await Promise.all(batch.map(async (cid) => {
                try {
                  const cUrn = encodeURIComponent(`urn:li:sponsoredCreative:${cid}`);
                  const cUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${cUrn}`;
                  const cResp = await fetch(cUrl, {
                    headers: {
                      'Authorization': `Bearer ${accessToken}`,
                      'LinkedIn-Version': LINKEDIN_VERSION,
                      'X-Restli-Protocol-Version': '2.0.0',
                    },
                  });
                  if (!cResp.ok) {
                    creativeIdToInfo.set(cid, { name: `Creative ${cid}`, campaignId: '' });
                    return;
                  }
                  const cd = await cResp.json();
                  const campaignUrn = cd.campaign || '';
                  const campaignId = campaignUrn.split(':').pop() || '';
                  const name = cd.name || `Creative ${cid}`;
                  creativeIdToInfo.set(cid, { name, campaignId });
                } catch {
                  creativeIdToInfo.set(cid, { name: `Creative ${cid}`, campaignId: '' });
                }
              }));
            }
            console.log(`[get_objective_breakdowns] Resolved ${creativeIdToInfo.size} creative names`);
          } catch (e) {
            console.log('[get_objective_breakdowns] Creative probe failed:', e);
          }

          // Build campaignId -> objective lookup for grouping creatives
          const campaignIdToObjective = new Map<string, string>();
          for (const [obj, ids] of objectiveToCampaigns.entries()) {
            for (const id of ids) campaignIdToObjective.set(id, obj);
          }
          // objective -> { creativeIds, creativeNames, creativeCampaignMap }
          const objectiveCreativeInfo: Record<string, { creativeIds: string[]; creativeNames: Record<string, string>; creativeCampaignMap: Record<string, string> }> = {};
          for (const [cid, info] of creativeIdToInfo.entries()) {
            const obj = campaignIdToObjective.get(info.campaignId) || 'UNCLASSIFIED';
            if (!objectiveCreativeInfo[obj]) objectiveCreativeInfo[obj] = { creativeIds: [], creativeNames: {}, creativeCampaignMap: {} };
            objectiveCreativeInfo[obj].creativeIds.push(cid);
            objectiveCreativeInfo[obj].creativeNames[cid] = info.name;
            if (info.campaignId) objectiveCreativeInfo[obj].creativeCampaignMap[cid] = info.campaignId;
          }

          // Step 3: Query per objective group in parallel (avoids 150s edge timeout)
          // companyUrn -> [{objective, metrics, campaignIds, campaignNames, creativeIds, creativeNames}]
          const result: Record<string, any[]> = {};
          const objectiveCampaignInfo: Record<string, { campaignIds: string[]; campaignNames: Record<string, string> }> = {};

          const objectivesWithCampaigns = uniqueObjectives
            .map(objective => ({ objective, campIds: objectiveToCampaigns.get(objective) || [] }))
            .filter(o => o.campIds.length > 0);

          for (const { objective, campIds } of objectivesWithCampaigns) {
            const names: Record<string, string> = {};
            campIds.forEach(id => { names[id] = campaignNameMap.get(id) || `Campaign ${id}`; });
            objectiveCampaignInfo[objective] = { campaignIds: campIds, campaignNames: names };
          }

          // Run all objective queries concurrently. Each objective can return more than
          // one LinkedIn page; paginate so large accounts don't miss companies that fall
          // beyond the first 10k rows (which caused blank objective drill-downs).
          const objectiveResults = await Promise.all(objectivesWithCampaigns.map(async ({ objective, campIds }) => {
            try {
              const baseUrl = 'https://api.linkedin.com/v2/adAnalyticsV2';
              const pageSize = 10000;
              const allElements: any[] = [];
              let pageStart = 0;
              let hasMorePages = true;
              const requestedUrns = companyUrnSet ? new Set(companyUrnSet) : null;

              while (hasMorePages && pageStart <= 250000) {
                const campaignParams = campIds.map((id, idx) => `campaigns[${idx}]=urn:li:sponsoredCampaign:${id}`);
                const queryString = buildAnalyticsQuery([
                  'pivot=MEMBER_COMPANY',
                  `accounts[0]=urn:li:sponsoredAccount:${accountId}`,
                  `fields=${analyticsFields}`,
                  `count=${pageSize}`,
                  `start=${pageStart}`,
                  ...campaignParams,
                ]);
                const fullUrl = `${baseUrl}?${queryString}`;

                let response: Response;
                if (fullUrl.length > 4000) {
                  response = await fetch(baseUrl, {
                    method: 'POST',
                    headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/x-www-form-urlencoded', 'X-HTTP-Method-Override': 'GET' },
                    body: queryString,
                  });
                } else {
                  response = await fetch(fullUrl, { headers: { 'Authorization': `Bearer ${accessToken}` } });
                }

                if (!response.ok) {
                  console.log(`[get_objective_breakdowns] Objective ${objective} failed: ${response.status}`);
                  break;
                }

                const data = await response.json();
                const pageElements = data.elements || [];
                allElements.push(...pageElements);

                if (requestedUrns) {
                  for (const el of pageElements) requestedUrns.delete(el.pivotValue || '');
                  if (requestedUrns.size === 0) break;
                }

                // Continue only on a completely full page; never trust
                // paging.total (LinkedIn's offset pagination is unreliable for
                // pivot queries and re-returns rows we would double-count).
                if (pageElements.length >= pageSize) pageStart += pageElements.length;
                else hasMorePages = false;
              }

              return { objective, elements: allElements };
            } catch (e) {
              console.log(`[get_objective_breakdowns] Objective ${objective} error:`, e);
              return { objective, elements: [] as any[] };
            }
          }));

          for (const { objective, elements } of objectiveResults) {
            for (const el of elements) {
              const entityUrn = el.pivotValue || '';
              if (!entityUrn) continue;
              const impressions = el.impressions || 0;
              const clicks = el.clicks || 0;
              const spent = parseFloat(el.costInLocalCurrency || '0');
              const leads = el.oneClickLeads || 0;
              const conversions = el.externalWebsiteConversions || 0;
              const formOpens = el.oneClickLeadFormOpens || 0;
              const landingPageClicks = el.landingPageClicks || 0;
              const engagements = el.totalEngagements || 0;
              const likes = el.likes || 0;
              const comments = el.comments || 0;
              const reactions = el.reactions || 0;
              const shares = el.shares || 0;
              if (impressions === 0 && clicks === 0 && spent === 0 && leads === 0 && conversions === 0 && engagements === 0 && landingPageClicks === 0) continue;

              if (!result[entityUrn]) result[entityUrn] = [];
              const existing = result[entityUrn].find((e: any) => e.objective === objective);
              if (existing) {
                existing.impressions += impressions; existing.clicks += clicks; existing.spent += spent;
                existing.leads += leads; existing.conversions += conversions; existing.formOpens += formOpens;
                existing.landingPageClicks += landingPageClicks;
                existing.engagements += engagements; existing.likes += likes;
                existing.comments += comments; existing.reactions += reactions; existing.shares += shares;
              } else {
                result[entityUrn].push({ objective, impressions, clicks, spent: parseFloat(spent.toFixed(2)), leads, conversions, formOpens, landingPageClicks, engagements, likes, comments, reactions, shares });
              }
            }
            console.log(`[get_objective_breakdowns] Objective ${objective}: processed ${elements.length} elements`);
          }

          // Compute derived metrics and attach campaign info
          const finalResult: Record<string, any[]> = {};
          for (const [entityUrn, breakdowns] of Object.entries(result)) {
            finalResult[entityUrn] = breakdowns.map((b: any) => {
              const info = objectiveCampaignInfo[b.objective] || { campaignIds: [], campaignNames: {} };
              const cInfo = objectiveCreativeInfo[b.objective] || { creativeIds: [], creativeNames: {}, creativeCampaignMap: {} };
              return {
                ...b,
                ctr: b.impressions > 0 ? parseFloat(((b.clicks / b.impressions) * 100).toFixed(2)) : 0,
                cpc: b.clicks > 0 ? parseFloat((b.spent / b.clicks).toFixed(2)) : 0,
                cpm: b.impressions > 0 ? parseFloat(((b.spent / b.impressions) * 1000).toFixed(2)) : 0,
                campaignIds: info.campaignIds,
                campaignNames: info.campaignNames,
                creativeIds: cInfo.creativeIds,
                creativeNames: cInfo.creativeNames,
                creativeCampaignMap: cInfo.creativeCampaignMap,
              };
            });
          }

          const filteredResult = companyUrnSet
            ? Object.fromEntries(Object.entries(finalResult).filter(([urn]) => companyUrnSet.has(urn)))
            : finalResult;
          console.log(`[get_objective_breakdowns] Complete. ${Object.keys(finalResult).length} companies in data, returning ${Object.keys(filteredResult).length}`);

          return new Response(JSON.stringify({ breakdowns: filteredResult }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        } catch (e: any) {
          console.error(`[get_objective_breakdowns] Fatal error:`, e);
          return new Response(JSON.stringify({ error: e.message || 'Failed to fetch objective breakdowns' }), {
            status: 200,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_creative_company_breakdown': {
        // Per-creative MEMBER_COMPANY pivot, one query per creative, optionally filtered to companyUrns.
        const { accountId, dateRange, creativeIds: rawCreativeIds, companyUrns } = params || {};
        const creativeIds: string[] = Array.isArray(rawCreativeIds) ? rawCreativeIds.filter((x: any) => typeof x === 'string' && x) : [];
        const companyUrnSet: Set<string> | undefined = Array.isArray(companyUrns) && companyUrns.length > 0 ? new Set(companyUrns as string[]) : undefined;
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        if (!accountId || creativeIds.length === 0) {
          return new Response(JSON.stringify({ breakdowns: {} }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        console.log(`[get_creative_company_breakdown] ${creativeIds.length} creatives × ${companyUrnSet ? companyUrnSet.size : 'all'} companies, concurrency=5`);

        const result: Record<string, Record<string, any>> = {};

        const fetchOne = async (creativeId: string) => {
          try {
            const pageSize = 10000;
            let start = 0;
            let hasMore = true;
            while (hasMore && start <= 100000) {
              const qp = new URLSearchParams();
              qp.set('q', 'analytics');
              qp.set('dateRange.start.day', String(startDay));
              qp.set('dateRange.start.month', String(startMonth));
              qp.set('dateRange.start.year', String(startYear));
              qp.set('dateRange.end.day', String(endDay));
              qp.set('dateRange.end.month', String(endMonth));
              qp.set('dateRange.end.year', String(endYear));
              qp.set('timeGranularity', 'ALL');
              qp.set('pivot', 'MEMBER_COMPANY');
              qp.set('accounts[0]', `urn:li:sponsoredAccount:${accountId}`);
              qp.set('creatives[0]', `urn:li:sponsoredCreative:${creativeId}`);
              qp.set('fields', 'pivotValue,impressions,clicks,landingPageClicks,costInLocalCurrency,oneClickLeads,oneClickLeadFormOpens,externalWebsiteConversions,totalEngagements');
              qp.set('count', String(pageSize));
              qp.set('start', String(start));
              const resp = await fetch(`https://api.linkedin.com/v2/adAnalyticsV2?${qp.toString()}`, {
                headers: { 'Authorization': `Bearer ${accessToken}` },
              });
              if (!resp.ok) {
                console.log(`[get_creative_company_breakdown] Creative ${creativeId} failed: ${resp.status}`);
                hasMore = false;
                break;
              }
              const data = await resp.json();
              const els = data.elements || [];
              for (const el of els) {
                const companyUrn = el.pivotValue || '';
                if (!companyUrn) continue;
                if (companyUrnSet && !companyUrnSet.has(companyUrn)) continue;
                const impressions = el.impressions || 0;
                const clicks = el.clicks || 0;
                const spent = parseFloat(el.costInLocalCurrency || '0');
                const leads = el.oneClickLeads || 0;
                const conversions = el.externalWebsiteConversions || 0;
                const formOpens = el.oneClickLeadFormOpens || 0;
                if (impressions === 0 && clicks === 0 && spent === 0 && leads === 0 && conversions === 0) continue;
                if (!result[companyUrn]) result[companyUrn] = {};
                result[companyUrn][creativeId] = {
                  impressions,
                  clicks,
                  landingPageClicks: el.landingPageClicks || 0,
                  spent: parseFloat(spent.toFixed(2)),
                  leads,
                  conversions,
                  formOpens,
                  engagements: el.totalEngagements || 0,
                  ctr: impressions > 0 ? parseFloat(((clicks / impressions) * 100).toFixed(2)) : 0,
                  cpc: clicks > 0 ? parseFloat((spent / clicks).toFixed(2)) : 0,
                  cpm: impressions > 0 ? parseFloat(((spent / impressions) * 1000).toFixed(2)) : 0,
                  costPerLead: leads > 0 ? parseFloat((spent / leads).toFixed(2)) : 0,
                };
              }
              const paging = data.paging;
              if (els.length === 0) hasMore = false;
              else if (paging?.total && (start + els.length) < paging.total) start += els.length;
              else if (!paging?.total && els.length >= pageSize) start += els.length;
              else hasMore = false;
            }
          } catch (e) {
            console.log(`[get_creative_company_breakdown] Creative ${creativeId} error:`, e);
          }
        };

        const concurrency = 5;
        let idx = 0;
        const workers = Array.from({ length: Math.min(concurrency, creativeIds.length) }, async () => {
          while (idx < creativeIds.length) {
            const myIdx = idx++;
            await fetchOne(creativeIds[myIdx]);
          }
        });
        await Promise.all(workers);

        console.log(`[get_creative_company_breakdown] Complete: ${Object.keys(result).length} companies have creative-level data`);
        return new Response(JSON.stringify({ breakdowns: result }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_company_campaign_breakdown': {
        // Lazy-load campaign-level breakdown for a specific objective's campaigns
        const { accountId, dateRange, campaignIds: objCampaignIds, campaignNames: objCampaignNames } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
        const campaignBreakdownFields = 'impressions,clicks,landingPageClicks,costInLocalCurrency,oneClickLeads,oneClickLeadFormOpens,externalWebsiteConversions,totalEngagements,likes,comments,reactions,shares,pivotValue';
        const buildCampaignBreakdownQuery = (campaignId: string, pageSize: number, pageStart: number) => [
          'q=analytics',
          `dateRange.start.day=${startDay}`,
          `dateRange.start.month=${startMonth}`,
          `dateRange.start.year=${startYear}`,
          `dateRange.end.day=${endDay}`,
          `dateRange.end.month=${endMonth}`,
          `dateRange.end.year=${endYear}`,
          'timeGranularity=ALL',
          'pivot=MEMBER_COMPANY',
          `accounts[0]=urn:li:sponsoredAccount:${accountId}`,
          `campaigns[0]=urn:li:sponsoredCampaign:${campaignId}`,
          `fields=${campaignBreakdownFields}`,
          `count=${pageSize}`,
          `start=${pageStart}`,
        ].join('&');
        
        console.log(`[get_company_campaign_breakdown] Starting for ${objCampaignIds?.length || 0} campaigns`);
        
        if (!objCampaignIds || objCampaignIds.length === 0) {
          return new Response(JSON.stringify({ breakdowns: {} }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        
        // Query each campaign individually with MEMBER_COMPANY pivot, in batches of 5.
        // Paginate every campaign so low-volume companies are not dropped after the
        // first 10k rows.
        const BATCH_SIZE = 5;
        const allResults: Array<{ campaignId: string; elements: any[] }> = [];
        
        for (let i = 0; i < objCampaignIds.length; i += BATCH_SIZE) {
          const batch = objCampaignIds.slice(i, i + BATCH_SIZE);
          const promises = batch.map(async (campaignId: string) => {
            try {
              const elements: any[] = [];
              const pageSize = 10000;
              let pageStart = 0;
              let hasMorePages = true;

              while (hasMorePages && pageStart <= 250000) {
                const url = `https://api.linkedin.com/v2/adAnalyticsV2?${buildCampaignBreakdownQuery(campaignId, pageSize, pageStart)}`;

                const response = await fetch(url, {
                  headers: { 'Authorization': `Bearer ${accessToken}` },
                });

                if (!response.ok) break;
                const data = await response.json();
                const pageElements = data.elements || [];
                elements.push(...pageElements);

                // Continue only on a completely full page; never trust
                // paging.total (LinkedIn's offset pagination is unreliable for
                // pivot queries and re-returns rows we would double-count).
                if (pageElements.length >= pageSize) pageStart += pageElements.length;
                else hasMorePages = false;
              }

              return { campaignId, elements };
            } catch (e) {
              return { campaignId, elements: [] };
            }
          });
          
          const results = await Promise.all(promises);
          allResults.push(...results);
        }
        
        console.log(`[get_company_campaign_breakdown] Completed ${allResults.length} campaign queries`);
        
        // Build breakdowns: companyUrn -> [{ campaignId, campaignName, metrics }]
        const breakdowns: Record<string, Array<{ campaignId: string; campaignName: string; impressions: number; clicks: number; landingPageClicks: number; spent: number; leads: number; conversions: number; formOpens: number; engagements: number; likes: number; comments: number; reactions: number; shares: number; ctr: number; cpc: number; cpm: number }>> = {};
        const nameMap = objCampaignNames || {};
        
        for (const { campaignId, elements } of allResults) {
          const campName = nameMap[campaignId] || `Campaign ${campaignId}`;
          
          for (const el of elements) {
            const entityUrn = el.pivotValue || '';
            if (!entityUrn) continue;
            
            const impressions = el.impressions || 0;
            const clicks = el.clicks || 0;
            const spent = parseFloat(el.costInLocalCurrency || '0');
            const leads = el.oneClickLeads || 0;
            const conversions = el.externalWebsiteConversions || 0;
            const formOpens = el.oneClickLeadFormOpens || 0;
            const landingPageClicks = el.landingPageClicks || 0;
            const engagements = el.totalEngagements || 0;
            const likes = el.likes || 0;
            const comments = el.comments || 0;
            const reactions = el.reactions || 0;
            const shares = el.shares || 0;

            if (impressions === 0 && clicks === 0 && spent === 0 && leads === 0 && conversions === 0 && engagements === 0 && landingPageClicks === 0) continue;

            if (!breakdowns[entityUrn]) breakdowns[entityUrn] = [];

            const existing = breakdowns[entityUrn].find(e => e.campaignId === campaignId);
            if (existing) {
              existing.impressions += impressions;
              existing.clicks += clicks;
              existing.spent += spent;
              existing.leads += leads;
              existing.conversions += conversions;
              existing.formOpens += formOpens;
              existing.landingPageClicks += landingPageClicks;
              existing.engagements += engagements;
              existing.likes += likes;
              existing.comments += comments;
              existing.reactions += reactions;
              existing.shares += shares;
              existing.ctr = existing.impressions > 0 ? parseFloat(((existing.clicks / existing.impressions) * 100).toFixed(2)) : 0;
              existing.cpc = existing.clicks > 0 ? parseFloat((existing.spent / existing.clicks).toFixed(2)) : 0;
              existing.cpm = existing.impressions > 0 ? parseFloat(((existing.spent / existing.impressions) * 1000).toFixed(2)) : 0;
            } else {
              breakdowns[entityUrn].push({
                campaignId,
                campaignName: campName,
                impressions,
                clicks,
                landingPageClicks,
                spent: parseFloat(spent.toFixed(2)),
                leads,
                conversions,
                formOpens,
                engagements,
                likes,
                comments,
                reactions,
                shares,
                ctr: impressions > 0 ? parseFloat(((clicks / impressions) * 100).toFixed(2)) : 0,
                cpc: clicks > 0 ? parseFloat((spent / clicks).toFixed(2)) : 0,
                cpm: impressions > 0 ? parseFloat(((spent / impressions) * 1000).toFixed(2)) : 0,
              });
            }
          }
        }
        
        console.log(`[get_company_campaign_breakdown] Built breakdowns for ${Object.keys(breakdowns).length} companies`);
        
        return new Response(JSON.stringify({ breakdowns }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_creative_names_report': {
        // Fetches creative names with performance metrics and status info
        const { accountId, dateRange, timeGranularity } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const granularity = timeGranularity || 'ALL';
        
        // Parse date strings directly to avoid timezone issues
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
        
        console.log(`[get_creative_names_report] Starting for account ${accountId}, date range: ${startDate} to ${endDate}, granularity: ${granularity}`);
        console.log(`[get_creative_names_report] Parsed dates: start=${startYear}-${startMonth}-${startDay}, end=${endYear}-${endMonth}-${endDay}`);
        
        // Step 1: Fetch campaigns to get campaign names
        console.log('[Step 1] Fetching campaigns...');
        const campaignsUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/adCampaigns?q=search&sortOrder=DESCENDING&count=100`;
        const campaignsResponse = await fetch(campaignsUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'LinkedIn-Version': LINKEDIN_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          },
        });
        
        const campaignNames = new Map<string, string>();
        if (campaignsResponse.ok) {
          const campaignsData = await campaignsResponse.json();
          const campaigns = campaignsData.elements || [];
          console.log(`[Step 1] Found ${campaigns.length} campaigns`);
          
          for (const campaign of campaigns) {
            const campaignId = campaign.id?.toString() || campaign.$URN?.split(':').pop();
            if (campaignId) {
              campaignNames.set(campaignId, campaign.name || `Campaign ${campaignId}`);
            }
          }
        } else {
          // Fallback to V2 API
          const v2Url = `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=100`;
          const v2Response = await fetch(v2Url, { headers: { 'Authorization': `Bearer ${accessToken}` } });
          if (v2Response.ok) {
            const v2Data = await v2Response.json();
            const campaigns = v2Data.elements || [];
            for (const campaign of campaigns) {
              const campaignId = campaign.id?.toString();
              if (campaignId) {
                campaignNames.set(campaignId, campaign.name || `Campaign ${campaignId}`);
              }
            }
          }
        }
        
        // Step 2: Fetch analytics FIRST to know which creatives have data
        console.log('[Step 2] Fetching analytics to identify active creatives...');
        
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=${granularity}&` +
          `pivot=CREATIVE&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens,dateRange,pivotValue&` +
          `count=10000`;
        
        console.log(`[Step 2] Analytics URL:`, analyticsUrl);
        
        // Aggregate analytics by creative
        const creativeMetrics = new Map<string, { impressions: number; clicks: number; spent: number; leads: number; conversions: number; lgfFormOpens: number }>();
        const creativeIdsWithData = new Set<string>();
        let totalAnalyticsRows = 0;
        
        try {
          const analyticsResponse = await fetch(analyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });
          
          if (analyticsResponse.ok) {
            const analyticsData = await analyticsResponse.json();
            const elements = analyticsData.elements || [];
            console.log(`[Step 2] Analytics returned ${elements.length} rows`);
            totalAnalyticsRows = elements.length;
            
            for (const element of elements) {
              const pivotValue = element.pivotValue;
              const creativeId = pivotValue?.split(':').pop() || '';
              
              if (!creativeId) continue;
              
              creativeIdsWithData.add(creativeId);
              const existing = creativeMetrics.get(creativeId) || { impressions: 0, clicks: 0, spent: 0, leads: 0, conversions: 0, lgfFormOpens: 0 };
              existing.impressions += element.impressions || 0;
              existing.clicks += element.clicks || 0;
              existing.spent += parseFloat(element.costInLocalCurrency || '0');
              existing.leads += element.oneClickLeads || 0;
              existing.conversions += element.externalWebsiteConversions || 0;
              existing.lgfFormOpens += element.oneClickLeadFormOpens || 0;
              creativeMetrics.set(creativeId, existing);
            }
          } else {
            const errorText = await analyticsResponse.text();
            console.error(`[Step 2] Analytics request failed: ${analyticsResponse.status} - ${errorText}`);
          }
        } catch (err) {
          console.error(`[Step 2] Analytics request error:`, err);
        }
        
        console.log(`[Step 2] Found ${creativeIdsWithData.size} creatives with analytics data`);
        
        if (totalAnalyticsRows === 0) {
          console.warn(`[Step 2] WARNING: Analytics API returned zero rows! Date range: ${startDate} to ${endDate}`);
          // Return empty result early
          return new Response(JSON.stringify({
            elements: [],
            metadata: {
              accountId,
              dateRange: { start: startDate, end: endDate },
              timeGranularity: granularity,
              totalCreatives: 0,
              totalAnalyticsRows: 0,
              warning: 'No analytics data found for this date range'
            }
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        
        // Step 3: Fetch creative metadata ONLY for creatives with analytics data
        console.log(`[Step 3] Fetching metadata for ${creativeIdsWithData.size} creatives with data...`);
        
        interface CreativeInfo {
          id: string;
          name: string;
          campaignId: string;
          campaignName: string;
          status: string;
          type: string;
          reference?: string;
          imageUrl?: string;
        }

        const creativeInfoMap = new Map<string, CreativeInfo>();
        const referenceNameCache = new Map<string, string>();
        const referenceImageCache = new Map<string, string>();
        
        // Step 3: Create placeholder entries for all creatives with analytics data
        // (Step 4 will fetch names + references via versioned REST API)
        console.log(`[Step 3] Creating placeholders for ${creativeIdsWithData.size} creatives with data...`);
        
        for (const creativeId of creativeIdsWithData) {
          creativeInfoMap.set(String(creativeId), {
            id: String(creativeId),
            name: '',
            campaignId: '',
            campaignName: 'Unknown Campaign',
            status: 'UNKNOWN',
            type: 'SPONSORED_CONTENT',
            reference: '',
          });
        }
        
        console.log(`[Step 3] Mapped ${creativeInfoMap.size} creatives with analytics`);
        
        // Step 4: Fetch names via versioned API ONLY for creatives with data (much smaller set)
        console.log(`[Step 4] Fetching names for ${creativeInfoMap.size} creatives...`);
        const creativeIdsToFetch = [...creativeInfoMap.keys()];
        
        const nameBatchSize = 10;
        for (let i = 0; i < creativeIdsToFetch.length; i += nameBatchSize) {
          const batch = creativeIdsToFetch.slice(i, i + nameBatchSize);
          
          await Promise.all(batch.map(async (creativeId) => {
            try {
              const creativeUrn = encodeURIComponent(`urn:li:sponsoredCreative:${creativeId}`);
              const creativeUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${creativeUrn}`;
              const creativeResp = await readCreative(String(accountId), creativeId);
              
              if (creativeResp.ok) {
                const creativeDetail = await creativeResp.json();
                const existing = creativeInfoMap.get(creativeId);
                if (existing) {
                  const metadata = metadataCopy(creativeDetail);
                  existing.name = creativeDetail.name || metadata.headline || metadata.introText.slice(0, 80) || existing.name;
                  existing.imageUrl = metadata.imageUrl || existing.imageUrl;
                  // Extract campaign info
                  const campaignUrn = creativeDetail.campaign || '';
                  const campaignId = campaignUrn.split(':').pop() || '';
                  if (campaignId) {
                    existing.campaignId = campaignId;
                    existing.campaignName = campaignNames.get(campaignId) || `Campaign ${campaignId}`;
                  }
                  if (creativeDetail.intendedStatus || creativeDetail.status) existing.status = creativeDetail.intendedStatus || creativeDetail.status;
                  // Extract reference URN for image resolution
                  const ref = creativeDetail.content?.reference;
                  if (ref) existing.reference = ref;
                  creativeInfoMap.set(creativeId, existing);
                }
              }
            } catch (err) {
              // Silently ignore individual fetch errors
            }
          }));
        }
        
        const namesResolved = [...creativeInfoMap.values()].filter(c => c.name).length;
        console.log(`[Step 4] Resolved ${namesResolved} of ${creativeInfoMap.size} creative names`);
        
        // Step 5: Resolve post text AND images for ALL creatives with references
        const uniqueReferences = new Set<string>();
        for (const [_, info] of creativeInfoMap) {
          if (info.reference) {
            uniqueReferences.add(info.reference);
          }
        }

        console.log(`[Step 5] Resolving ${uniqueReferences.size} unique post references for names + images...`);

        for (const reference of uniqueReferences) {
          try {
            if (reference.includes('ugcPost')) {
              const postId = reference.split(':').pop();
              const postUrl = `https://api.linkedin.com/v2/ugcPosts/${postId}`;
              const postResp = await fetch(postUrl, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
              });
              if (postResp.ok) {
                const post = await postResp.json();
                const shareContent = post.specificContent?.['com.linkedin.ugc.ShareContent'];
                const text = shareContent?.shareCommentary?.text || '';
                if (text.trim()) {
                  referenceNameCache.set(reference, text.replace(/\s+/g, ' ').trim().slice(0, 80));
                }
                // Extract image from media array
                const media = shareContent?.media?.[0];
                if (media) {
                  const imgUrl = media.thumbnails?.[0]?.url || media.thumbnails?.[0]?.resolvedUrl || media.originalUrl || '';
                  if (imgUrl) referenceImageCache.set(reference, imgUrl);
                }
              }
            } else if (reference.includes('share')) {
              const shareId = reference.split(':').pop();
              const shareUrl = `https://api.linkedin.com/v2/shares/${shareId}`;
              const shareResp = await fetch(shareUrl, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
              });
              if (shareResp.ok) {
                const share = await shareResp.json();
                const text = share.text?.text || '';
                if (text.trim()) {
                  referenceNameCache.set(reference, text.replace(/\s+/g, ' ').trim().slice(0, 80));
                }
                // Extract image from content entities
                const contentEntity = share.content?.contentEntities?.[0];
                const imgUrl = contentEntity?.thumbnails?.[0]?.resolvedUrl || contentEntity?.thumbnails?.[0]?.url || '';
                if (imgUrl) referenceImageCache.set(reference, imgUrl);
                }
              }
          } catch (err) {
            // Silently ignore reference fetch errors
          }
        }

        // Apply cached names and images
        for (const [creativeId, info] of creativeInfoMap) {
          if (info.reference) {
            if (!info.name) {
              const cachedName = referenceNameCache.get(info.reference);
              if (cachedName) {
                info.name = cachedName;
              }
            }
            const cachedImage = referenceImageCache.get(info.reference);
            if (cachedImage && !info.imageUrl) {
              info.imageUrl = cachedImage;
            }
            creativeInfoMap.set(creativeId, info);
          }
        }
        const imagesResolved = Array.from(referenceImageCache.values()).filter(v => v).length;
        console.log(`[Image Debug] referenceImageCache size: ${referenceImageCache.size}, images resolved: ${imagesResolved}, creativeInfoMap size: ${creativeInfoMap.size}`);
        
        // Step 5: Build final report
        console.log('[Step 5] Building final report...');
        
        const reportElements: any[] = [];
        
        for (const [creativeId, info] of creativeInfoMap) {
          const metrics = creativeMetrics.get(creativeId) || { impressions: 0, clicks: 0, spent: 0, leads: 0, conversions: 0, lgfFormOpens: 0 };

          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const cpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpm = metrics.impressions > 0 ? (metrics.spent / metrics.impressions) * 1000 : 0;
          const costPerLead = metrics.leads > 0 ? metrics.spent / metrics.leads : 0;
          const lgfCompletionRate = metrics.lgfFormOpens > 0 ? (metrics.leads / metrics.lgfFormOpens) * 100 : 0;

          const imageUrl = info.reference ? (referenceImageCache.get(info.reference) || '') : '';

          reportElements.push({
            creativeId,
            creativeName: info.name || 'Sponsored Image Ad',
            campaignName: info.campaignName,
            status: info.status,
            type: info.type,
            imageUrl: imageUrl || undefined,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            spent: metrics.spent.toFixed(2),
            leads: metrics.leads,
            conversions: metrics.conversions,
            formOpens: metrics.lgfFormOpens,
            lgfFormOpens: metrics.lgfFormOpens,
            lgfCompletionRate: lgfCompletionRate.toFixed(2),
            ctr: ctr.toFixed(2),
            cpc: cpc.toFixed(2),
            cpm: cpm.toFixed(2),
            costPerLead: costPerLead.toFixed(2),
          });
        }
        
        // Sort by impressions descending
        reportElements.sort((a, b) => b.impressions - a.impressions);
        
        console.log(`[get_creative_names_report] Complete. Total creatives: ${reportElements.length}, Analytics rows: ${totalAnalyticsRows}`);
        
        // Build response with warning if no analytics data
        const response: any = {
          elements: reportElements,
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            timeGranularity: granularity,
            totalCreatives: reportElements.length,
            totalAnalyticsRows,
          }
        };
        
        if (totalAnalyticsRows === 0) {
          response.warning = `Analytics API returned zero rows for date range ${startDate} to ${endDate}. This may indicate no ad activity during this period.`;
        }
        
        return new Response(JSON.stringify(response), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_creative_performance_report': {
        // Batched multi-period creative report: fetches metadata ONCE, analytics for multiple date ranges in parallel
        const { accountId, dateRanges } = params || {};
        if (!accountId || !dateRanges || !Array.isArray(dateRanges)) {
          return new Response(JSON.stringify({ error: 'accountId and dateRanges[] required' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        console.log(`[get_creative_performance_report] Starting for account ${accountId}, ${dateRanges.length} periods`);

        // Step 1: Fetch ALL campaigns (paginated) - store name + status + type
        const cpCampaignNames = new Map<string, string>();
        const cpCampaignStatuses = new Map<string, string>();
        const cpCampaignTypes = new Map<string, string>();
        try {
          let cpCampStart = 0;
          let cpCampTotal = 0;
          do {
            const cpCampaignsUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/adCampaigns?q=search&sortOrder=DESCENDING&count=100&start=${cpCampStart}`;
            const cpCampaignsResp = await fetch(cpCampaignsUrl, {
              headers: { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
            });
            if (cpCampaignsResp.ok) {
              const cpCampaignsData = await cpCampaignsResp.json();
              const elements = cpCampaignsData.elements || [];
              cpCampTotal = cpCampaignsData.paging?.total || elements.length;
              for (const c of elements) {
                const cid = c.id?.toString() || c.$URN?.split(':').pop();
                if (cid) {
                  cpCampaignNames.set(cid, c.name || `Campaign ${cid}`);
                  // Normalize status to uppercase
                  const rawStatus = c.status || c.runSchedule?.status || 'UNKNOWN';
                  cpCampaignStatuses.set(cid, String(rawStatus).toUpperCase());
                  // Capture campaign type for creative type detection
                  if (c.type) cpCampaignTypes.set(cid, String(c.type).toUpperCase());
                }
              }
              cpCampStart += elements.length;
              if (elements.length === 0) break;
            } else { break; }
          } while (cpCampStart < cpCampTotal);
          console.log(`[Step 1] Fetched ${cpCampaignNames.size} campaigns, campaign types:`, Object.fromEntries([...cpCampaignTypes.entries()].slice(0, 10)));
        } catch (e) { console.error('[Step 1] campaign fetch error', e); }

        // Step 2: Run analytics for ALL periods in parallel
        const periodResults = await Promise.all(dateRanges.map(async (range: { start: string; end: string; key: string }) => {
          const [sY, sM, sD] = range.start.split('-').map(Number);
          const [eY, eM, eD] = range.end.split('-').map(Number);
          const url = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&dateRange.start.day=${sD}&dateRange.start.month=${sM}&dateRange.start.year=${sY}&dateRange.end.day=${eD}&dateRange.end.month=${eM}&dateRange.end.year=${eY}&timeGranularity=ALL&pivot=CREATIVE&accounts[0]=urn:li:sponsoredAccount:${accountId}&fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,pivotValue&count=10000`;
          try {
            const resp = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` } });
            if (resp.ok) {
              const data = await resp.json();
              return { key: range.key, elements: data.elements || [] };
            }
          } catch (e) { /* ignore */ }
          return { key: range.key, elements: [] };
        }));

        // Collect ALL unique creative IDs across all periods
        const allCreativeIds = new Set<string>();
        const periodMetrics = new Map<string, Map<string, { impressions: number; clicks: number; spent: number; leads: number }>>();

        for (const pr of periodResults) {
          const metricsMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();
          for (const el of pr.elements) {
            const cid = el.pivotValue?.split(':').pop() || '';
            if (!cid) continue;
            allCreativeIds.add(cid);
            const ex = metricsMap.get(cid) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
            ex.impressions += el.impressions || 0;
            ex.clicks += el.clicks || 0;
            ex.spent += parseFloat(el.costInLocalCurrency || '0');
            ex.leads += (el.oneClickLeads || 0);
            metricsMap.set(cid, ex);
          }
          periodMetrics.set(pr.key, metricsMap);
        }

        console.log(`[Step 2] Found ${allCreativeIds.size} unique creatives across all periods`);

        if (allCreativeIds.size === 0) {
          return new Response(JSON.stringify({ periods: dateRanges.map((r: any) => r.key), elements: [] }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // Step 3: Fetch creative metadata ONCE for all creatives (large parallel batches)
        interface CPCreativeInfo { name: string; campaignId: string; campaignName: string; campaignStatus: string; creativeStatus: string; type: string; reference?: string; imageUrl?: string; }
        const cpCreativeInfo = new Map<string, CPCreativeInfo>();
        const cpRefImageCache = new Map<string, string>();
        const cpCreativeImageUrns = new Map<string, string[]>(); // creativeId -> image URNs for batch resolution

        const cpIds = [...allCreativeIds];
        // Fire ALL creative metadata fetches in parallel (max 50 concurrent)
        const cpBatchSize = 8;
        for (let i = 0; i < cpIds.length; i += cpBatchSize) {
          const batch = cpIds.slice(i, i + cpBatchSize);
          await Promise.all(batch.map(async (creativeId) => {
            try {
              const urn = encodeURIComponent(`urn:li:sponsoredCreative:${creativeId}`);
              const url = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${urn}`;
              const resp = await readCreative(String(accountId), creativeId);
              if (resp.ok) {
                const d = await resp.json();
                const campId = (d.campaign || '').split(':').pop() || '';
                const creativeStatus = String(d.intendedStatus || d.status || d.servingStatus || 'UNKNOWN').toUpperCase();
                
                // Detect creative type from campaign type (reliable) + content hints
                const campaignType = cpCampaignTypes.get(campId) || '';
                const content = d.content || {};
                const ref = (typeof content === 'string' ? content : content.reference) || '';
                let creativeType = 'SPONSORED_CONTENT';
                const metadata = metadataCopy(d);
                let imageUrl = metadata.imageUrl;

                // Extract image URL directly from creative detail content first
                // (most reliable for sponsored creatives)
                if (content && typeof content === 'object') {
                  imageUrl = imageUrl || content.media?.downloadUrl || '';

                  if (!imageUrl && content.landingPage?.landingPageMedia?.thumbnail) {
                    imageUrl = content.landingPage.landingPageMedia.thumbnail;
                  }

                  if (!imageUrl && content.spotlight?.logo?.downloadUrl) {
                    imageUrl = content.spotlight.logo.downloadUrl;
                  }

                  if (!imageUrl && content.followCompany?.logo?.downloadUrl) {
                    imageUrl = content.followCompany.logo.downloadUrl;
                  }

                  if (!imageUrl && Array.isArray(content.mediaContent) && content.mediaContent[0]) {
                    imageUrl = content.mediaContent[0]?.media?.downloadUrl || content.mediaContent[0]?.downloadUrl || '';
                  }
                  // If no direct URL, collect image URNs for batch resolution
                  if (!imageUrl && content && typeof content === 'object') {
                    const urns = extractImageUrns(content);
                    if (urns.length > 0) {
                      cpCreativeImageUrns.set(creativeId, urns);
                    }
                  }
                }

                if (campaignType === 'TEXT_AD') {
                  creativeType = 'TEXT_AD';
                } else if (campaignType === 'SPONSORED_INMAILS' || campaignType === 'SPONSORED_MESSAGING') {
                  creativeType = 'MESSAGE_AD';
                } else if (campaignType === 'DYNAMIC') {
                  // Dynamic ads do have content sub-fields
                  if (content.followerAd) creativeType = 'FOLLOWER_AD';
                  else if (content.jobsAd) creativeType = 'JOBS_AD';
                  else creativeType = 'SPOTLIGHT_AD';
                } else if (campaignType === 'SPONSORED_UPDATES' || campaignType === 'SPONSORED_STATUS_UPDATE' || !campaignType) {
                  // Use content reference to distinguish sub-types
                  if (ref.includes('video') || ref.includes('ugcVideo')) {
                    creativeType = 'VIDEO';
                  } else if (content.carouselCards || content.carouselAd || (Array.isArray(content.mediaContent) && content.mediaContent.length > 1)) {
                    creativeType = 'CAROUSEL';
                  } else if (ref.includes('document')) {
                    creativeType = 'DOCUMENT_AD';
                  } else {
                    creativeType = 'SPONSORED_CONTENT';
                  }
                } else {
                  // Fallback: map any other campaign type directly if recognized
                  const directTypes = ['VIDEO_AD', 'CAROUSEL_AD', 'SPOTLIGHT_AD', 'FOLLOWER_AD', 'JOBS_AD'];
                  if (directTypes.includes(campaignType)) {
                    creativeType = campaignType;
                  }
                }

                cpCreativeInfo.set(creativeId, {
                  name: d.name || metadata.headline || metadata.introText.slice(0, 80) || '',
                  campaignId: campId,
                  campaignName: cpCampaignNames.get(campId) || `Campaign ${campId}`,
                  campaignStatus: cpCampaignStatuses.get(campId) || 'UNKNOWN',
                  creativeStatus,
                  type: creativeType,
                  reference: content.reference || undefined,
                  imageUrl: imageUrl || undefined,
                });
              } else { await resp.text(); }
            } catch (e) { /* ignore */ }
          }));
        }

        // Log type distribution for debugging
        const typeDistribution: Record<string, number> = {};
        for (const [, info] of cpCreativeInfo) {
          typeDistribution[info.type] = (typeDistribution[info.type] || 0) + 1;
        }
        console.log(`[Step 3] Creative type distribution:`, JSON.stringify(typeDistribution));

        // Step 3b: Batch resolve image URNs for creatives without direct URLs
        if (cpCreativeImageUrns.size > 0) {
          const allCpUrns = new Set<string>();
          for (const urns of cpCreativeImageUrns.values()) {
            for (const u of urns) allCpUrns.add(u);
          }
          console.log(`[Step 3b] Resolving ${allCpUrns.size} unique image URNs via /rest/images...`);
          const cpResolvedUrls = await resolveImageUrnsBatch([...allCpUrns], accessToken);
          
          let cpResolvedCount = 0;
          for (const [cid, urns] of cpCreativeImageUrns) {
            const info = cpCreativeInfo.get(cid);
            if (info && !info.imageUrl) {
              for (const urn of urns) {
                const url = cpResolvedUrls.get(urn);
                if (url) {
                  info.imageUrl = url;
                  cpResolvedCount++;
                  break;
                }
              }
            }
          }
          console.log(`[Step 3b] Applied ${cpResolvedCount} resolved image URLs from URNs`);
        }

        // Step 4: Resolve references for images/names in parallel
        const cpUniqueRefs = new Set<string>();
        for (const [, info] of cpCreativeInfo) {
          if (info.reference) cpUniqueRefs.add(info.reference);
        }

        const cpRefNameCache = new Map<string, string>();
        const refArray = [...cpUniqueRefs];
        const refBatchSize = 30;
        for (let i = 0; i < refArray.length; i += refBatchSize) {
          const batch = refArray.slice(i, i + refBatchSize);
          await Promise.all(batch.map(async (reference) => {
            try {
              if (reference.includes('ugcPost')) {
                const pid = reference.split(':').pop();
                const resp = await fetch(`https://api.linkedin.com/v2/ugcPosts/${pid}`, { headers: { 'Authorization': `Bearer ${accessToken}` } });
                if (resp.ok) {
                  const post = await resp.json();
                  const sc = post.specificContent?.['com.linkedin.ugc.ShareContent'];
                  const txt = sc?.shareCommentary?.text || '';
                  if (txt.trim()) cpRefNameCache.set(reference, txt.replace(/\s+/g, ' ').trim().slice(0, 80));
                  const media = sc?.media?.[0];
                  if (media) {
                    const img = media.thumbnails?.[0]?.url || media.thumbnails?.[0]?.resolvedUrl || media.originalUrl || '';
                    if (img) cpRefImageCache.set(reference, img);
                  }
                } else { await resp.text(); }
              } else if (reference.includes('share')) {
                const sid = reference.split(':').pop();
                const resp = await fetch(`https://api.linkedin.com/v2/shares/${sid}`, { headers: { 'Authorization': `Bearer ${accessToken}` } });
                if (resp.ok) {
                  const share = await resp.json();
                  const txt = share.text?.text || '';
                  if (txt.trim()) cpRefNameCache.set(reference, txt.replace(/\s+/g, ' ').trim().slice(0, 80));
                  const ce = share.content?.contentEntities?.[0];
                  const img = ce?.thumbnails?.[0]?.resolvedUrl || ce?.thumbnails?.[0]?.url || '';
                  if (img) cpRefImageCache.set(reference, img);
                } else { await resp.text(); }
              }
            } catch (e) { /* ignore */ }
          }));
        }

        // Apply cached names/images
        for (const [, info] of cpCreativeInfo) {
          if (info.reference) {
            if (!info.name) info.name = cpRefNameCache.get(info.reference) || '';
            if (!info.imageUrl) info.imageUrl = cpRefImageCache.get(info.reference) || undefined;
          }
        }

        // Step 5: Build merged elements - one per creative with all period metrics
        const cpElements: any[] = [];
        for (const creativeId of allCreativeIds) {
          const info = cpCreativeInfo.get(creativeId);
          const campaignNames2 = new Set<string>();
          const periodData: Record<string, any> = {};

          for (const pr of periodResults) {
            const m = periodMetrics.get(pr.key)?.get(creativeId);
            if (m) {
              campaignNames2.add(info?.campaignName || '');
              periodData[pr.key] = {
                impressions: m.impressions,
                clicks: m.clicks,
                spent: m.spent,
                leads: m.leads,
                costInLocalCurrency: m.spent.toFixed(2),
              };
            }
          }

          cpElements.push({
            creativeId,
            creativeName: info?.name || `Creative ${creativeId}`,
            campaignId: info?.campaignId || '',
            campaignName: info?.campaignName || 'Unknown',
            campaignStatus: info?.campaignStatus || 'UNKNOWN',
            creativeStatus: info?.creativeStatus || 'UNKNOWN',
            type: info?.type || 'UNKNOWN',
            imageUrl: info?.imageUrl || undefined,
            periods: periodData,
          });
        }

        console.log(`[get_creative_performance_report] Complete. ${cpElements.length} creatives, ${dateRanges.length} periods`);

        return new Response(JSON.stringify({ periods: dateRanges.map((r: any) => r.key), elements: cpElements }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_campaign_performance_report': {
        // Multi-period campaign trend report: fetches campaign metadata ONCE, analytics for multiple date ranges in parallel
        // Each campaign row expands to show its individual ad (creative) breakdown
        const { accountId: campPerfAccountId, dateRanges: campPerfDateRanges } = params || {};
        if (!campPerfAccountId || !campPerfDateRanges || !Array.isArray(campPerfDateRanges)) {
          return new Response(JSON.stringify({ error: 'accountId and dateRanges[] required' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        console.log(`[get_campaign_performance_report] Starting for account ${campPerfAccountId}, ${campPerfDateRanges.length} periods`);

        // Step 1: Fetch ALL campaigns (paginated) - name, status, objective
        const campPerfCampaigns = new Map<string, { name: string; status: string; objectiveType: string; groupId: string }>();
        try {
          let cpStart = 0; let cpTotal = 0;
          do {
            const url = `https://api.linkedin.com/rest/adAccounts/${campPerfAccountId}/adCampaigns?q=search&sortOrder=DESCENDING&count=100&start=${cpStart}`;
            const r = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' } });
            if (r.ok) {
              const d = await r.json();
              const els = d.elements || [];
              cpTotal = d.paging?.total || els.length;
              for (const c of els) {
                const cid = c.id?.toString() || c.$URN?.split(':').pop();
                if (cid) {
                  const groupId = (c.campaignGroup || '').split(':').pop() || '';
                  campPerfCampaigns.set(cid, {
                    name: c.name || `Campaign ${cid}`,
                    status: String(c.status || 'UNKNOWN').toUpperCase(),
                    objectiveType: String(c.objectiveType || 'UNKNOWN').toUpperCase(),
                    groupId,
                  });
                }
              }
              cpStart += els.length;
              if (els.length === 0) break;
            } else { break; }
          } while (cpStart < cpTotal);
          console.log(`[get_campaign_performance_report Step 1] Fetched ${campPerfCampaigns.size} campaigns`);
        } catch (e) { console.error('[get_campaign_performance_report Step 1] error', e); }

        // Step 2: Fetch campaign-pivot analytics for all periods in parallel
        const campPerfPeriodResults = await Promise.all(campPerfDateRanges.map(async (range: { start: string; end: string; key: string }) => {
          const [sY, sM, sD] = range.start.split('-').map(Number);
          const [eY, eM, eD] = range.end.split('-').map(Number);
          const url = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&dateRange.start.day=${sD}&dateRange.start.month=${sM}&dateRange.start.year=${sY}&dateRange.end.day=${eD}&dateRange.end.month=${eM}&dateRange.end.year=${eY}&timeGranularity=ALL&pivot=CAMPAIGN&accounts[0]=urn:li:sponsoredAccount:${campPerfAccountId}&fields=impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,pivotValue&count=10000`;
          try {
            const resp = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` } });
            if (resp.ok) { const d = await resp.json(); return { key: range.key, elements: d.elements || [] }; }
          } catch (e) { /* ignore */ }
          return { key: range.key, elements: [] };
        }));

        // Step 3: Fetch creative-pivot analytics for all periods (for ad breakdown)
        const campPerfCreativePeriodResults = await Promise.all(campPerfDateRanges.map(async (range: { start: string; end: string; key: string }) => {
          const [sY, sM, sD] = range.start.split('-').map(Number);
          const [eY, eM, eD] = range.end.split('-').map(Number);
          const url = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&dateRange.start.day=${sD}&dateRange.start.month=${sM}&dateRange.start.year=${sY}&dateRange.end.day=${eD}&dateRange.end.month=${eM}&dateRange.end.year=${eY}&timeGranularity=ALL&pivot=CREATIVE&accounts[0]=urn:li:sponsoredAccount:${campPerfAccountId}&fields=impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,pivotValue&count=10000`;
          try {
            const resp = await fetch(url, { headers: { 'Authorization': `Bearer ${accessToken}` } });
            if (resp.ok) { const d = await resp.json(); return { key: range.key, elements: d.elements || [] }; }
          } catch (e) { /* ignore */ }
          return { key: range.key, elements: [] };
        }));

        // Build campaign-level metrics map
        const campPerfMetrics = new Map<string, Map<string, { impressions: number; clicks: number; spent: number; leads: number }>>();
        const allCampIds = new Set<string>();
        for (const pr of campPerfPeriodResults) {
          const m = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();
          for (const el of pr.elements) {
            const cid = el.pivotValue?.split(':').pop() || '';
            if (!cid) continue;
            allCampIds.add(cid);
            const ex = m.get(cid) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
            ex.impressions += el.impressions || 0;
            ex.clicks += el.clicks || 0;
            ex.spent += parseFloat(el.costInLocalCurrency || '0');
            ex.leads += (el.oneClickLeads || 0);
            m.set(cid, ex);
          }
          campPerfMetrics.set(pr.key, m);
        }

        // Step 4: Fetch creative metadata for all creatives seen in analytics
        const campCreativeMetrics = new Map<string, Map<string, { impressions: number; clicks: number; spent: number; leads: number }>>();
        const allCreativeIdsForCamp = new Set<string>();
        for (const pr of campPerfCreativePeriodResults) {
          const m = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();
          for (const el of pr.elements) {
            const cid = el.pivotValue?.split(':').pop() || '';
            if (!cid) continue;
            allCreativeIdsForCamp.add(cid);
            const ex = m.get(cid) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
            ex.impressions += el.impressions || 0;
            ex.clicks += el.clicks || 0;
            ex.spent += parseFloat(el.costInLocalCurrency || '0');
            ex.leads += (el.oneClickLeads || 0);
            m.set(cid, ex);
          }
          campCreativeMetrics.set(pr.key, m);
        }

        console.log(`[get_campaign_performance_report Step 3] ${allCreativeIdsForCamp.size} unique creatives`);

        // Fetch creative metadata (name + campaign association) in parallel batches
        const campPerfCreativeInfo = new Map<string, { name: string; campaignId: string; status: string; reference: string }>();
        const cpCreativeIds = [...allCreativeIdsForCamp];
        for (let i = 0; i < cpCreativeIds.length; i += 50) {
          const batch = cpCreativeIds.slice(i, i + 50);
          await Promise.all(batch.map(async (creativeId) => {
            try {
              const urn = encodeURIComponent(`urn:li:sponsoredCreative:${creativeId}`);
              const r = await fetch(`https://api.linkedin.com/rest/adAccounts/${campPerfAccountId}/creatives/${urn}`, {
                headers: { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
              });
              if (r.ok) {
                const d = await r.json();
                const campaignId = (d.campaign || '').split(':').pop() || '';
                let name = d.name || '';
                // Extract reference URN for UGC/share name resolution
                const content = d.content || {};
                const reference = typeof content === 'string' ? content : (content.reference || d.reference || '');
                campPerfCreativeInfo.set(creativeId, { name, campaignId, status: String(d.status || 'UNKNOWN').toUpperCase(), reference: String(reference) });
              }
            } catch (e) { /* ignore */ }
          }));
        }

        // Resolve creative names from UGC posts / shares for any without a direct name
        const campPerfRefNameCache = new Map<string, string>();
        const refsToResolve = new Set<string>();
        for (const [, info] of campPerfCreativeInfo) {
          if (!info.name && info.reference && (info.reference.includes('ugcPost') || info.reference.includes('share'))) {
            refsToResolve.add(info.reference);
          }
        }
        if (refsToResolve.size > 0) {
          await Promise.all([...refsToResolve].slice(0, 80).map(async (ref) => {
            try {
              const isUgc = ref.includes('ugcPost');
              const endpoint = isUgc
                ? `https://api.linkedin.com/v2/ugcPosts/${encodeURIComponent(ref)}`
                : `https://api.linkedin.com/v2/shares/${encodeURIComponent(ref)}`;
              const resp = await fetch(endpoint, { headers: { 'Authorization': `Bearer ${accessToken}` } });
              if (resp.ok) {
                const data = await resp.json();
                let text = '';
                if (isUgc) {
                  text = data.specificContent?.['com.linkedin.ugc.ShareContent']?.shareCommentary?.text || '';
                } else {
                  text = data.text?.text || '';
                }
                if (text.trim()) {
                  campPerfRefNameCache.set(ref, text.replace(/\s+/g, ' ').trim().slice(0, 80));
                }
              }
            } catch (e) { /* ignore */ }
          }));
        }
        // Apply resolved names
        for (const [creativeId, info] of campPerfCreativeInfo) {
          if (!info.name && info.reference) {
            const resolved = campPerfRefNameCache.get(info.reference);
            if (resolved) info.name = resolved;
          }
          if (!info.name) info.name = `Ad ${creativeId}`;
        }

        // Build per-campaign ad breakdown
        const campPerfAdsByCampaign = new Map<string, Array<{ creativeId: string; name: string; status: string; periods: Record<string, any> }>>();
        for (const creativeId of allCreativeIdsForCamp) {
          const info = campPerfCreativeInfo.get(creativeId);
          const campaignId = info?.campaignId || '';
          if (!campaignId) continue;
          if (!campPerfAdsByCampaign.has(campaignId)) campPerfAdsByCampaign.set(campaignId, []);
          const adPeriods: Record<string, any> = {};
          for (const pr of campPerfCreativePeriodResults) {
            const m = campCreativeMetrics.get(pr.key)?.get(creativeId);
            if (m) adPeriods[pr.key] = m;
          }
          campPerfAdsByCampaign.get(campaignId)!.push({
            creativeId,
            name: info?.name || `Ad ${creativeId}`,
            status: info?.status || 'UNKNOWN',
            periods: adPeriods,
          });
        }

        // Step 5: Build final campaign elements
        const campPerfElements: any[] = [];
        for (const campId of allCampIds) {
          const meta = campPerfCampaigns.get(campId);
          const periodData: Record<string, any> = {};
          for (const pr of campPerfPeriodResults) {
            const m = campPerfMetrics.get(pr.key)?.get(campId);
            if (m) periodData[pr.key] = m;
          }
          const ads = campPerfAdsByCampaign.get(campId) || [];
          campPerfElements.push({
            campaignId: campId,
            campaignName: meta?.name || `Campaign ${campId}`,
            campaignStatus: meta?.status || 'UNKNOWN',
            objectiveType: meta?.objectiveType || 'UNKNOWN',
            adCount: ads.length,
            ads,
            periods: periodData,
          });
        }

        console.log(`[get_campaign_performance_report] Complete. ${campPerfElements.length} campaigns`);
        return new Response(JSON.stringify({ periods: campPerfDateRanges.map((r: any) => r.key), elements: campPerfElements }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_account_structure': {
        // Fetches the complete account hierarchy: Campaign Groups -> Campaigns -> Creatives
        const { accountId } = params || {};
        
        console.log(`[get_account_structure] Starting for account ${accountId}`);
        
        // Step 1: Fetch all Campaign Groups using versioned API
        console.log('[Step 1] Fetching campaign groups...');
        const campaignGroupsUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/adCampaignGroups?q=search&sortOrder=DESCENDING`;
        const campaignGroupsResponse = await fetch(campaignGroupsUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'LinkedIn-Version': LINKEDIN_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          },
        });
        
        let campaignGroups: any[] = [];
        if (campaignGroupsResponse.ok) {
          const groupsData = await campaignGroupsResponse.json();
          campaignGroups = groupsData.elements || [];
          console.log(`[Step 1] Found ${campaignGroups.length} campaign groups`);
        } else {
          // Fallback to v2 API if versioned API fails
          console.log('[Step 1] Versioned API failed, trying v2 API...');
          const v2GroupsUrl = `https://api.linkedin.com/v2/adCampaignGroupsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}`;
          const v2GroupsResponse = await fetch(v2GroupsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
          });
          if (v2GroupsResponse.ok) {
            const v2Data = await v2GroupsResponse.json();
            campaignGroups = v2Data.elements || [];
            console.log(`[Step 1] V2 API found ${campaignGroups.length} campaign groups`);
          }
        }

        // Step 2: Fetch all Campaigns using versioned API
        console.log('[Step 2] Fetching campaigns...');
        const campaignsUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/adCampaigns?q=search&sortOrder=DESCENDING&count=100`;
        const campaignsResponse = await fetch(campaignsUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'LinkedIn-Version': LINKEDIN_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          },
        });
        
        let campaigns: any[] = [];
        if (campaignsResponse.ok) {
          const campaignsData = await campaignsResponse.json();
          campaigns = campaignsData.elements || [];
          console.log(`[Step 2] Found ${campaigns.length} campaigns`);
        } else {
          // Fallback to v2 API
          console.log('[Step 2] Versioned API failed, trying v2 API...');
          const v2CampaignsUrl = `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=100`;
          const v2CampaignsResponse = await fetch(v2CampaignsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
          });
          if (v2CampaignsResponse.ok) {
            const v2Data = await v2CampaignsResponse.json();
            campaigns = v2Data.elements || [];
            console.log(`[Step 2] V2 API found ${campaigns.length} campaigns`);
          }
        }

        // Step 3: Fetch all Creatives using versioned REST API
        console.log('[Step 3] Fetching creatives using versioned API...');
        
        // First, get all creatives for this account using the versioned API
        const creativesListUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives?q=search&sortOrder=DESCENDING&count=100`;
        const creativesListResponse = await fetch(creativesListUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'LinkedIn-Version': LINKEDIN_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          },
        });
        
        let creatives: any[] = [];
        if (creativesListResponse.ok) {
          const creativesData = await creativesListResponse.json();
          creatives = creativesData.elements || [];
          console.log(`[Step 3] Found ${creatives.length} creatives from list endpoint`);
        } else {
          console.log(`[Step 3] Failed to fetch creatives list: ${creativesListResponse.status}`);
        }
        
        // Step 3b: Fetch individual creative details to get the 'name' field
        console.log('[Step 3b] Fetching individual creative names...');
        
        const creativesWithNames: any[] = [];
        for (const creative of creatives) {
          const creativeId = creative.id || creative.$URN?.split(':').pop();
          const creativeUrn = `urn:li:sponsoredCreative:${creativeId}`;
          
          try {
            const encodedUrn = encodeURIComponent(creativeUrn);
            const creativeDetailUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${encodedUrn}`;
            
            const creativeDetailResponse = await fetch(creativeDetailUrl, {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'LinkedIn-Version': LINKEDIN_VERSION,
                'X-Restli-Protocol-Version': '2.0.0',
              },
            });
            
            if (creativeDetailResponse.ok) {
              const creativeDetail = await creativeDetailResponse.json();
              creativesWithNames.push({
                ...creative,
                name: creativeDetail.name || `Creative ${creativeId}`,
              });
              console.log(`[Step 3b] Creative ${creativeId} name: ${creativeDetail.name || 'not found'}`);
            } else {
              creativesWithNames.push({
                ...creative,
                name: `Creative ${creativeId}`,
              });
            }
          } catch (err) {
            console.log(`[Step 3b] Error fetching creative ${creativeId}:`, err);
            creativesWithNames.push({
              ...creative,
              name: `Creative ${creativeId}`,
            });
          }
        }
        
        console.log(`[Step 3] Found ${creativesWithNames.length} total creatives with names`);

        // Step 4: Build the hierarchy
        console.log('[Step 4] Building account structure hierarchy...');
        
        // Create creative lookup by campaign
        const creativesByCampaign: Record<string, any[]> = {};
        for (const creative of creativesWithNames) {
          // Extract campaign ID from the creative's campaign URN
          const campaignUrn = creative.campaign;
          const campaignId = campaignUrn?.split(':').pop();
          
          if (campaignId) {
            if (!creativesByCampaign[campaignId]) {
              creativesByCampaign[campaignId] = [];
            }
            
            creativesByCampaign[campaignId].push({
              id: (creative.id || creative.$URN?.split(':').pop())?.toString() || 'unknown',
              name: creative.name,
              status: creative.status || 'UNKNOWN',
            });
          }
        }

        // Create campaign lookup by campaign group
        const campaignsByGroup: Record<string, any[]> = {};
        const ungroupedCampaigns: any[] = [];
        
        for (const campaign of campaigns) {
          const campaignGroupUrn = campaign.campaignGroup;
          const campaignId = campaign.id?.toString() || campaign.$URN?.split(':').pop() || 'unknown';
          
          const campaignData = {
            id: campaignId,
            name: campaign.name || `Campaign ${campaignId}`,
            status: campaign.status || 'UNKNOWN',
            type: campaign.type || campaign.objectiveType || '-',
            creatives: creativesByCampaign[campaignId] || [],
          };
          
          if (campaignGroupUrn) {
            const groupId = campaignGroupUrn.split(':').pop();
            if (!campaignsByGroup[groupId]) {
              campaignsByGroup[groupId] = [];
            }
            campaignsByGroup[groupId].push(campaignData);
          } else {
            ungroupedCampaigns.push(campaignData);
          }
        }

        // Build final structure
        const structure: any[] = [];
        
        for (const group of campaignGroups) {
          const groupId = group.id?.toString() || group.$URN?.split(':').pop() || 'unknown';
          structure.push({
            id: groupId,
            name: group.name || `Campaign Group ${groupId}`,
            status: group.status || 'UNKNOWN',
            campaigns: campaignsByGroup[groupId] || [],
          });
        }
        
        // Add ungrouped campaigns as a pseudo-group if any exist
        if (ungroupedCampaigns.length > 0) {
          structure.push({
            id: 'ungrouped',
            name: '(Ungrouped Campaigns)',
            status: 'ACTIVE',
            campaigns: ungroupedCampaigns,
          });
        }

        const totalCampaigns = structure.reduce((sum, g) => sum + (g.campaigns?.length || 0), 0);
        const totalCreatives = structure.reduce((sum, g) => 
          sum + (g.campaigns?.reduce((cSum: number, c: any) => cSum + (c.creatives?.length || 0), 0) || 0), 0
        );
        
        console.log(`[get_account_structure] Complete. Groups: ${structure.length}, Campaigns: ${totalCampaigns}, Creatives: ${totalCreatives}`);

        return new Response(JSON.stringify({
          accountId,
          accountName: `Account ${accountId}`,
          campaignGroups: structure,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_campaign_report': {
        // Fetches campaign-level analytics with performance metrics
        const { accountId, dateRange, timeGranularity } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const granularity = timeGranularity || 'ALL';
        
        console.log(`[get_campaign_report] Starting for account ${accountId}, date range: ${startDate} to ${endDate}`);
        
        // Step 1: Fetch ALL campaigns with pagination
        const allCampaigns: any[] = [];
        let campaignsStart = 0;
        const campaignsPageSize = 500;
        let hasMoreCampaigns = true;
        
        while (hasMoreCampaigns) {
          const campaignsUrl = `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=${campaignsPageSize}&start=${campaignsStart}`;
          const campaignsResponse = await fetch(campaignsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });
          
          if (!campaignsResponse.ok) {
            const errorText = await campaignsResponse.text();
            console.error(`[get_campaign_report] Campaigns fetch failed:`, errorText);
            return new Response(JSON.stringify({ error: 'Failed to fetch campaigns', details: errorText }), {
              status: campaignsResponse.status,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
          
          const campaignsData = await campaignsResponse.json();
          const pageCampaigns = campaignsData.elements || [];
          allCampaigns.push(...pageCampaigns);
          
          console.log(`[get_campaign_report] Fetched ${pageCampaigns.length} campaigns (total: ${allCampaigns.length})`);
          
          // Check if there are more pages
          if (pageCampaigns.length < campaignsPageSize) {
            hasMoreCampaigns = false;
          } else {
            campaignsStart += campaignsPageSize;
          }
        }
        
        const campaigns = allCampaigns;
        console.log(`[get_campaign_report] Total campaigns fetched: ${campaigns.length}`);
        
        if (campaigns.length === 0) {
          return new Response(JSON.stringify({ 
            elements: [],
            metadata: { accountId, dateRange: { start: startDate, end: endDate } }
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        // Build campaign info map
        const campaignInfoMap = new Map<string, any>();
        for (const campaign of campaigns) {
          const campaignId = campaign.id?.toString() || '';
          campaignInfoMap.set(campaignId, {
            id: campaignId,
            name: campaign.name || `Campaign ${campaignId}`,
            status: campaign.status || 'UNKNOWN',
            type: campaign.type || 'UNKNOWN',
            objectiveType: campaign.objectiveType || 'UNKNOWN',
            costType: campaign.costType || 'UNKNOWN',
            dailyBudget: campaign.dailyBudget,
            totalBudget: campaign.totalBudget,
          });
        }
        
        // Step 2: Fetch analytics with CAMPAIGN pivot using account-level query
        // Use account-level query pattern for Business Manager compatibility
        const startDateObj = new Date(startDate);
        const endDateObj = new Date(endDate);
        
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDateObj.getDate()}&` +
          `dateRange.start.month=${startDateObj.getMonth() + 1}&` +
          `dateRange.start.year=${startDateObj.getFullYear()}&` +
          `dateRange.end.day=${endDateObj.getDate()}&` +
          `dateRange.end.month=${endDateObj.getMonth() + 1}&` +
          `dateRange.end.year=${endDateObj.getFullYear()}&` +
          `timeGranularity=${granularity}&` +
          `pivot=CAMPAIGN&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens,pivotValue,dateRange`;
        
        console.log(`[get_campaign_report] Analytics URL (account-level):`, analyticsUrl);
        
        const analyticsResponse = await fetch(analyticsUrl, {
          headers: { 'Authorization': `Bearer ${accessToken}` }
        });
        
        const allAnalytics: any[] = [];
        if (analyticsResponse.ok) {
          const analyticsData = await analyticsResponse.json();
          allAnalytics.push(...(analyticsData.elements || []));
        } else {
          const errText = await analyticsResponse.text();
          console.error(`[get_campaign_report] Analytics fetch failed: ${analyticsResponse.status}`, errText);
        }
        
        console.log(`[get_campaign_report] Fetched ${allAnalytics.length} analytics rows`);
        
        // Step 3: Aggregate metrics - by campaign only for ALL, by campaign+date for DAILY
        if (granularity === 'DAILY') {
          // For DAILY granularity, return raw rows with date info for daily spend analysis
          const dailyElements: any[] = [];
          
          for (const row of allAnalytics) {
            const pivotValue = row.pivotValue || '';
            const campaignId = pivotValue.split(':').pop() || '';
            if (!campaignId) continue;
            
            const info = campaignInfoMap.get(campaignId) || {};
            const spent = parseFloat(row.costInLocalCurrency || '0');
            const isLeadGen = (info.objectiveType === 'LEAD_GENERATION');
            const leads = isLeadGen ? (row.oneClickLeads || 0) : 0;
            
            dailyElements.push({
              campaignId,
              campaignName: info.name || `Campaign ${campaignId}`,
              status: info.status || 'UNKNOWN',
              objectiveType: info.objectiveType || 'UNKNOWN',
              costType: info.costType || 'UNKNOWN',
              dailyBudget: info.dailyBudget,
              totalBudget: info.totalBudget,
              impressions: row.impressions || 0,
              clicks: row.clicks || 0,
              costInLocalCurrency: spent.toFixed(2),
              leads,
              dateRange: row.dateRange, // Include the date range from LinkedIn API
            });
          }
          
          console.log(`[get_campaign_report] DAILY granularity - returning ${dailyElements.length} daily rows`);
          
          return new Response(JSON.stringify({
            elements: dailyElements,
            metadata: {
              accountId,
              dateRange: { start: startDate, end: endDate },
              timeGranularity: granularity,
              totalRows: dailyElements.length,
            }
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        // For ALL granularity, aggregate by campaign
        const campaignMetrics = new Map<string, { impressions: number; clicks: number; spent: number; leads: number; conversions: number; lgfFormOpens: number }>();

        for (const row of allAnalytics) {
          const pivotValue = row.pivotValue || '';
          const campaignId = pivotValue.split(':').pop() || '';
          if (!campaignId) continue;

          const existing = campaignMetrics.get(campaignId) || { impressions: 0, clicks: 0, spent: 0, leads: 0, conversions: 0, lgfFormOpens: 0 };
          existing.impressions += row.impressions || 0;
          existing.clicks += row.clicks || 0;
          existing.spent += parseFloat(row.costInLocalCurrency || '0');
          const info = campaignInfoMap.get(campaignId) || {};
          const isLeadGen = (info.objectiveType === 'LEAD_GENERATION');
          existing.leads += isLeadGen ? (row.oneClickLeads || 0) : 0;
          existing.conversions += row.externalWebsiteConversions || 0;
          existing.lgfFormOpens += isLeadGen ? (row.oneClickLeadFormOpens || 0) : 0;
          campaignMetrics.set(campaignId, existing);
        }

        // Step 4: Build final report
        const reportElements: any[] = [];

        for (const [campaignId, info] of campaignInfoMap) {
          const metrics = campaignMetrics.get(campaignId) || { impressions: 0, clicks: 0, spent: 0, leads: 0, conversions: 0, lgfFormOpens: 0 };
          
          // Include all campaigns (even newly-launched ones with no analytics yet)
          // so they appear in pickers like the Campaign Editor.
          
          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const cpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpm = metrics.impressions > 0 ? (metrics.spent / metrics.impressions) * 1000 : 0;
          const costPerLead = metrics.leads > 0 ? metrics.spent / metrics.leads : 0;
          const lgfCompletionRate = metrics.lgfFormOpens > 0 ? (metrics.leads / metrics.lgfFormOpens) * 100 : 0;
          
          reportElements.push({
            campaignId,
            campaignName: info.name,
            status: info.status,
            objectiveType: info.objectiveType,
            costType: info.costType,
            dailyBudget: info.dailyBudget,
            totalBudget: info.totalBudget,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            costInLocalCurrency: metrics.spent.toFixed(2),
            leads: metrics.leads,
            conversions: metrics.conversions,
            formOpens: metrics.lgfFormOpens,
            lgfFormOpens: metrics.lgfFormOpens,
            lgfCompletionRate: lgfCompletionRate.toFixed(2),
            ctr: ctr.toFixed(2),
            cpc: cpc.toFixed(2),
            cpm: cpm.toFixed(2),
            costPerLead: costPerLead.toFixed(2),
          });
        }

        // Sort by impressions descending
        reportElements.sort((a, b) => b.impressions - a.impressions);
        
        console.log(`[get_campaign_report] Complete. Campaigns with data: ${reportElements.length}`);
        
        return new Response(JSON.stringify({
          elements: reportElements,
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            timeGranularity: granularity,
            totalCampaigns: reportElements.length,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_job_seniority_matrix': {
        // Fetches Job Function x Seniority matrix using two separate pivot calls
        // LinkedIn API doesn't support dual pivots in a single call
        const { accountId, dateRange, campaignIds } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        
        // Parse date strings directly to avoid timezone issues
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
        
        console.log(`[get_job_seniority_matrix] Starting for account ${accountId}, date range: ${startDate} to ${endDate}`);

        // Build base URL parameters
        const baseParams = 
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=ALL&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,pivotValue&` +
          `count=10000`;
        
        // Add campaign filter if provided
        let campaignParams = '';
        if (campaignIds && campaignIds.length > 0) {
          campaignIds.slice(0, 20).forEach((id: string, idx: number) => {
            campaignParams += `&campaigns[${idx}]=urn:li:sponsoredCampaign:${id}`;
          });
          console.log(`[get_job_seniority_matrix] Filtering by ${Math.min(campaignIds.length, 20)} campaigns`);
        }
        
        // Make two parallel API calls - one for each pivot
        const jobFunctionUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&pivot=MEMBER_JOB_FUNCTION&${baseParams}${campaignParams}`;
        const seniorityUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&pivot=MEMBER_SENIORITY&${baseParams}${campaignParams}`;
        
        console.log(`[get_job_seniority_matrix] Fetching job function and seniority data in parallel...`);
        
        const [jobFunctionResponse, seniorityResponse] = await Promise.all([
          fetch(jobFunctionUrl, { headers: { 'Authorization': `Bearer ${accessToken}` } }),
          fetch(seniorityUrl, { headers: { 'Authorization': `Bearer ${accessToken}` } })
        ]);
        
        if (!jobFunctionResponse.ok || !seniorityResponse.ok) {
          const errorText = !jobFunctionResponse.ok 
            ? await jobFunctionResponse.text() 
            : await seniorityResponse.text();
          console.error(`[get_job_seniority_matrix] Analytics API error:`, errorText);
          return new Response(JSON.stringify({ 
            error: `LinkedIn API error`,
            elements: []
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        const [jobFunctionData, seniorityData] = await Promise.all([
          jobFunctionResponse.json(),
          seniorityResponse.json()
        ]);
        
        console.log(`[get_job_seniority_matrix] Job functions: ${jobFunctionData.elements?.length || 0}, Seniorities: ${seniorityData.elements?.length || 0}`);
        
        // Process job function data - store URNs for drill-down
        const jobFunctionMetrics: Record<string, { impressions: number; clicks: number; spent: number; leads: number; urn: string }> = {};
        let totalImpressions = 0;
        
        for (const row of (jobFunctionData.elements || [])) {
          const pivotValue = row.pivotValue || '';
          const jobFunction = formatPivotValue(pivotValue, 'MEMBER_JOB_FUNCTION');
          
          const impressions = row.impressions || 0;
          const clicks = row.clicks || 0;
          const spent = parseFloat(row.costInLocalCurrency || '0');
          const leads = (row.oneClickLeads || 0);
          
          totalImpressions += impressions;
          jobFunctionMetrics[jobFunction] = { impressions, clicks, spent, leads, urn: pivotValue };
        }
        
        // Process seniority data
        const seniorityMetrics: Record<string, { impressions: number; clicks: number; spent: number; leads: number }> = {};
        
        for (const row of (seniorityData.elements || [])) {
          const pivotValue = row.pivotValue || '';
          const seniority = formatPivotValue(pivotValue, 'MEMBER_SENIORITY');
          
          const impressions = row.impressions || 0;
          const clicks = row.clicks || 0;
          const spent = parseFloat(row.costInLocalCurrency || '0');
          const leads = (row.oneClickLeads || 0);
          
          seniorityMetrics[seniority] = { impressions, clicks, spent, leads };
        }
        
        // Create matrix by distributing proportionally
        // This is an approximation since we can't get true cross-tabulated data
        const matrixElements: any[] = [];
        const jobFunctions = Object.keys(jobFunctionMetrics);
        const seniorities = Object.keys(seniorityMetrics);
        
        for (const jobFunction of jobFunctions) {
          const jfMetrics = jobFunctionMetrics[jobFunction];
          const jfProportion = totalImpressions > 0 ? jfMetrics.impressions / totalImpressions : 0;
          
          for (const seniority of seniorities) {
            const sMetrics = seniorityMetrics[seniority];
            
            // Approximate cell values using proportional distribution
            const impressions = Math.round(sMetrics.impressions * jfProportion);
            const clicks = Math.round(sMetrics.clicks * jfProportion);
            const spent = sMetrics.spent * jfProportion;
            const leads = Math.round(sMetrics.leads * jfProportion);
            
            // Only add cells with some data
            if (impressions > 0 || spent > 0) {
              const ctr = impressions > 0 ? (clicks / impressions) * 100 : 0;
              const cpc = clicks > 0 ? spent / clicks : 0;
              const cpm = impressions > 0 ? (spent / impressions) * 1000 : 0;
              const cpl = leads > 0 ? spent / leads : 0;
              
              matrixElements.push({
                jobFunction,
                jobFunctionUrn: jfMetrics.urn,
                seniority,
                impressions,
                clicks,
                spent: spent.toFixed(2),
                leads,
                ctr: ctr.toFixed(2),
                cpc: cpc.toFixed(2),
                cpm: cpm.toFixed(2),
                cpl: cpl.toFixed(2),
              });
            }
          }
        }
        
        console.log(`[get_job_seniority_matrix] Complete. Matrix cells: ${matrixElements.length}`);
        
        return new Response(JSON.stringify({
          elements: matrixElements,
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            totalCells: matrixElements.length,
            note: 'Matrix values are proportionally estimated from separate job function and seniority data'
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_job_titles_index': {
        // Fetches ALL job titles with metrics using stable single-pivot endpoint
        // Then resolves title IDs to human-readable names via Standardized Titles API
        const { accountId, dateRange, campaignIds } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        
        // Parse date strings directly to avoid timezone issues
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
        
        console.log(`[get_job_titles_index] Starting for account ${accountId}, date range: ${startDate} to ${endDate}`);

        // Build stable /v2/adAnalyticsV2 URL with single MEMBER_JOB_TITLE pivot
        let analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `pivot=MEMBER_JOB_TITLE&timeGranularity=ALL&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,pivotValue&` +
          `count=10000`;
        
        // Add campaign filter if provided
        if (campaignIds?.length) {
          campaignIds.slice(0, 20).forEach((id: string, i: number) => {
            analyticsUrl += `&campaigns[${i}]=urn:li:sponsoredCampaign:${id}`;
          });
        }
        
        console.log(`[get_job_titles_index] Fetching job titles...`);
        const analyticsResponse = await fetch(analyticsUrl, {
          headers: { 'Authorization': `Bearer ${accessToken}` },
        });
        
        if (!analyticsResponse.ok) {
          const errorText = await analyticsResponse.text();
          console.error(`[get_job_titles_index] Analytics API error (${analyticsResponse.status}): ${errorText}`);
          return new Response(JSON.stringify({ 
            error: `LinkedIn API error: ${analyticsResponse.status}`,
            status: analyticsResponse.status,
            details: errorText,
            titles: []
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        const analyticsData = await analyticsResponse.json();
        console.log(`[get_job_titles_index] Received ${analyticsData.elements?.length || 0} title rows`);
        
        // Extract title IDs from pivot values
        // Format: urn:li:title:12345 -> 12345
        const extractTitleId = (pivotValue: string): string => {
          if (!pivotValue) return '';
          if (pivotValue.startsWith('urn:li:title:')) {
            return pivotValue.split(':').pop() || '';
          }
          return pivotValue;
        };
        
        // Build map of titleId -> metrics
        const titleMetrics: Record<string, any> = {};
        const titleIds: string[] = [];
        
        for (const row of (analyticsData.elements || [])) {
          const titleUrn = row.pivotValue || '';
          const titleId = extractTitleId(titleUrn);
          if (!titleId) continue;
          
          const impressions = row.impressions || 0;
          const clicks = row.clicks || 0;
          const spent = Number(row.costInLocalCurrency || 0);
          const leads = (row.oneClickLeads || 0);
          
          // Skip rows with no activity
          if (impressions === 0 && spent === 0) continue;
          
          const ctr = impressions > 0 ? (clicks / impressions) * 100 : 0;
          const cpc = clicks > 0 ? spent / clicks : 0;
          const cpm = impressions > 0 ? (spent / impressions) * 1000 : 0;
          const cpl = leads > 0 ? spent / leads : 0;
          
          titleMetrics[titleId] = {
            titleId,
            titleUrn,
            impressions,
            clicks,
            spent,
            leads,
            ctr,
            cpc,
            cpm,
            cpl,
          };
          titleIds.push(titleId);
        }
        
        console.log(`[get_job_titles_index] Found ${titleIds.length} title IDs with activity`);
        
        if (titleIds.length === 0) {
          return new Response(JSON.stringify({
            titles: [],
            metadata: {
              accountId,
              dateRange: { start: startDate, end: endDate },
              totalTitles: 0,
            }
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        // Check DB cache for resolved title metadata
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
        const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
        const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
        const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
        
        // Check cache for existing metadata (TTL: 30 days)
        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
        const { data: cachedMetadata, error: cacheError } = await supabaseAdmin
          .from('title_metadata_cache')
          .select('*')
          .in('title_id', titleIds)
          .gte('updated_at', thirtyDaysAgo);
        
        if (cacheError) {
          console.error(`[get_job_titles_index] Cache lookup error:`, cacheError);
        }
        
        const cachedMap = new Map<string, any>();
        for (const row of (cachedMetadata || [])) {
          cachedMap.set(row.title_id, row);
        }
        console.log(`[get_job_titles_index] Found ${cachedMap.size} cached title metadata entries`);
        
        // Find title IDs that need resolution
        const uncachedIds = titleIds.filter(id => !cachedMap.has(id));
        console.log(`[get_job_titles_index] Need to resolve ${uncachedIds.length} title IDs`);
        
        // Resolve uncached titles via LinkedIn Standardized Titles API
        const newMetadata: any[] = [];
        
        if (uncachedIds.length > 0) {
          // Process in batches of 50
          const batchSize = 50;
          
          for (let i = 0; i < uncachedIds.length; i += batchSize) {
            const batchIds = uncachedIds.slice(i, i + batchSize);
            
            // Build batch request URL for Standardized Titles API
            // GET https://api.linkedin.com/v2/standardizedTitles?ids=List(123,456,789)
            const idsParam = `ids=List(${batchIds.join(',')})`;
            const titlesApiUrl = `https://api.linkedin.com/v2/standardizedTitles?${idsParam}`;
            
            console.log(`[get_job_titles_index] Fetching batch ${Math.floor(i/batchSize) + 1}, ${batchIds.length} titles`);
            
            try {
              const titlesResponse = await fetch(titlesApiUrl, {
                headers: { 
                  'Authorization': `Bearer ${accessToken}`,
                  'X-Restli-Protocol-Version': '2.0.0',
                },
              });
              
              if (titlesResponse.status === 403) {
                console.error(`[get_job_titles_index] Titles API access denied (403)`);
                // Return what we have with an error flag
                return new Response(JSON.stringify({
                  error: 'Titles API access required to resolve job title IDs to names. Please ensure your LinkedIn app has the required permissions.',
                  titles: [],
                  requiresTitlesApiAccess: true,
                }), {
                  headers: { ...corsHeaders, 'Content-Type': 'application/json' }
                });
              }
              
              if (!titlesResponse.ok) {
                const errorText = await titlesResponse.text();
                console.error(`[get_job_titles_index] Titles API error (${titlesResponse.status}): ${errorText}`);
                // Continue with cached data only
                continue;
              }
              
              const titlesData = await titlesResponse.json();
              const results = titlesData.results || {};
              
              // Process each resolved title
              for (const [titleId, titleInfo] of Object.entries(results)) {
                if (!titleInfo) continue;
                const info = titleInfo as any;
                
                // Extract name and function URN
                const name = info.name?.localized?.en_US || info.name?.preferredLocale?.name || `Title ${titleId}`;
                const functionUrn = info.jobFunction || null;
                const superTitleUrn = info.superTitle || null;
                
                cachedMap.set(titleId, {
                  title_id: titleId,
                  name,
                  function_urn: functionUrn,
                  super_title_urn: superTitleUrn,
                });
                
                newMetadata.push({
                  title_id: titleId,
                  name,
                  function_urn: functionUrn,
                  super_title_urn: superTitleUrn,
                });
              }
            } catch (fetchError) {
              console.error(`[get_job_titles_index] Titles API fetch error:`, fetchError);
              // Continue with cached data only
            }
          }
          
          // Cache new metadata
          if (newMetadata.length > 0) {
            console.log(`[get_job_titles_index] Caching ${newMetadata.length} new title metadata entries`);
            const { error: insertError } = await supabaseAdmin
              .from('title_metadata_cache')
              .upsert(newMetadata, { onConflict: 'title_id' });
            
            if (insertError) {
              console.error(`[get_job_titles_index] Cache insert error:`, insertError);
            }
          }
        }
        
        // Build final titles array with resolved names and metrics
        const titles = titleIds.map(titleId => {
          const metrics = titleMetrics[titleId];
          const metadata = cachedMap.get(titleId);
          
          return {
            titleId,
            title: metadata?.name || `Title ID: ${titleId}`,
            functionUrn: metadata?.function_urn || null,
            superTitleUrn: metadata?.super_title_urn || null,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            spent: metrics.spent,
            leads: metrics.leads,
            ctr: metrics.ctr,
            cpc: metrics.cpc,
            cpm: metrics.cpm,
            cpl: metrics.cpl,
          };
        }).filter((t: any) => t.impressions > 0 || t.spent > 0);
        
        // Sort by impressions descending
        titles.sort((a: any, b: any) => b.impressions - a.impressions);
        
        // Count how many have resolved names vs fallback
        const resolvedCount = titles.filter(t => !t.title.startsWith('Title ID:')).length;
        console.log(`[get_job_titles_index] Complete. ${titles.length} titles, ${resolvedCount} with resolved names`);

        // Super title + job function from LinkedIn's targeting workbook (additive fields)
        const { enrichWithTaxonomy } = await import('./job-title-taxonomy.ts');
        const enrichedTitles = enrichWithTaxonomy(titles, 'title');
        
        return new Response(JSON.stringify({
          titles: enrichedTitles.rows,
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            totalTitles: titles.length,
            resolvedTitles: resolvedCount,
            taxonomyMatched: enrichedTitles.matched,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'lookup_job_titles': {
        // LinkedIn's job title taxonomy (title → super title → job function), from LinkedIn's
        // targeting workbook. Static reference data: no LinkedIn call, no user data.
        // titles[] → classify each; query / jobFunction / superTitle (+ offset, limit) → list;
        // no params → summary of functions and their super titles.
        const { queryTaxonomy } = await import('./job-title-taxonomy.ts');
        return new Response(JSON.stringify(queryTaxonomy(params || {})), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'resolve_titles_to_functions': {
        // Maps job titles to job functions using DB cache + rules classifier
        const { titles } = params || {};
        
        if (!titles || !Array.isArray(titles) || titles.length === 0) {
          return new Response(JSON.stringify({ mappings: {} }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        console.log(`[resolve_titles_to_functions] Resolving ${titles.length} titles`);
        
        // Helper: Normalize title for consistent matching
        const normalizeTitle = (title: string): string => {
          return title.toLowerCase().trim().replace(/\s+/g, ' ');
        };
        
        // Job function keywords for rules-based classification
        const FUNCTION_KEYWORDS: Record<string, { id: string; keywords: string[] }> = {
          'Accounting': { id: '1', keywords: ['accountant', 'accounting', 'bookkeeper', 'auditor', 'cpa', 'controller', 'accounts payable', 'accounts receivable'] },
          'Administrative': { id: '2', keywords: ['administrative', 'admin', 'secretary', 'receptionist', 'office manager', 'executive assistant', 'office coordinator'] },
          'Arts and Design': { id: '3', keywords: ['designer', 'artist', 'creative director', 'ux', 'ui', 'graphic', 'illustrator', 'art director', 'visual designer'] },
          'Business Development': { id: '4', keywords: ['business development', 'bd', 'partnerships', 'strategic partnerships', 'alliance'] },
          'Community & Social Services': { id: '5', keywords: ['social worker', 'community', 'nonprofit', 'counselor', 'case manager', 'outreach'] },
          'Consulting': { id: '6', keywords: ['consultant', 'consulting', 'advisor', 'advisory'] },
          'Education': { id: '7', keywords: ['teacher', 'professor', 'instructor', 'educator', 'tutor', 'academic', 'dean', 'principal'] },
          'Engineering': { id: '8', keywords: ['engineer', 'developer', 'architect', 'devops', 'sre', 'software', 'backend', 'frontend', 'fullstack', 'qa engineer', 'test engineer', 'data engineer', 'ml engineer', 'platform engineer'] },
          'Entrepreneurship': { id: '9', keywords: ['founder', 'co-founder', 'entrepreneur', 'startup'] },
          'Finance': { id: '10', keywords: ['finance', 'financial', 'analyst', 'investment', 'portfolio', 'treasury', 'risk', 'cfo', 'financial analyst'] },
          'Healthcare Services': { id: '11', keywords: ['nurse', 'doctor', 'physician', 'medical', 'healthcare', 'clinical', 'therapist', 'pharmacist', 'surgeon'] },
          'Human Resources': { id: '12', keywords: ['hr', 'human resources', 'recruiter', 'talent', 'people operations', 'hrbp', 'benefits', 'compensation', 'learning and development'] },
          'Information Technology': { id: '13', keywords: ['it', 'information technology', 'system administrator', 'network', 'helpdesk', 'support engineer', 'infrastructure', 'security analyst', 'cybersecurity'] },
          'Legal': { id: '14', keywords: ['lawyer', 'attorney', 'legal', 'paralegal', 'counsel', 'compliance', 'contracts'] },
          'Marketing': { id: '15', keywords: ['marketing', 'growth', 'brand', 'content', 'seo', 'demand gen', 'digital marketing', 'social media', 'performance marketing', 'cmo', 'marketing manager'] },
          'Media & Communications': { id: '16', keywords: ['journalist', 'writer', 'editor', 'communications', 'pr', 'public relations', 'media', 'copywriter'] },
          'Military & Protective Services': { id: '17', keywords: ['military', 'police', 'security', 'veteran', 'officer', 'guard'] },
          'Operations': { id: '18', keywords: ['operations', 'ops', 'logistics', 'supply chain', 'warehouse', 'fulfillment', 'coo', 'operations manager'] },
          'Product Management': { id: '19', keywords: ['product manager', 'product owner', 'product lead', 'head of product', 'vp product', 'cpo', 'product director'] },
          'Program & Project Management': { id: '20', keywords: ['project manager', 'program manager', 'scrum master', 'pmo', 'delivery manager', 'agile coach'] },
          'Purchasing': { id: '21', keywords: ['purchasing', 'procurement', 'buyer', 'sourcing', 'vendor management'] },
          'Quality Assurance': { id: '22', keywords: ['quality assurance', 'qa', 'quality control', 'qc', 'testing', 'test engineer', 'quality manager'] },
          'Real Estate': { id: '23', keywords: ['real estate', 'realtor', 'broker', 'property manager', 'leasing'] },
          'Research': { id: '24', keywords: ['researcher', 'research', 'scientist', 'r&d', 'lab', 'phd', 'postdoc'] },
          'Sales': { id: '25', keywords: ['sales', 'account executive', 'sdr', 'bdr', 'business development rep', 'closer', 'sales manager', 'ae', 'account manager', 'sales director', 'vp sales'] },
          'Support': { id: '26', keywords: ['support', 'customer success', 'customer service', 'help desk', 'technical support', 'customer experience'] },
        };
        
        // Rules classifier
        const classifyTitle = (title: string): { functionId: string; functionLabel: string; confidence: number } => {
          const lower = title.toLowerCase();
          const scores: Record<string, number> = {};
          
          for (const [func, config] of Object.entries(FUNCTION_KEYWORDS)) {
            let score = 0;
            for (const kw of config.keywords) {
              if (lower.includes(kw)) {
                // Longer keywords get higher score
                score += kw.length / 5;
              }
            }
            if (score > 0) scores[func] = score;
          }
          
          const sorted = Object.entries(scores).sort((a, b) => b[1] - a[1]);
          if (sorted.length === 0) {
            return { functionId: '0', functionLabel: 'Unknown', confidence: 0 };
          }
          
          const [bestFunc, bestScore] = sorted[0];
          const confidence = Math.min(bestScore / 3, 1);
          
          return {
            functionId: FUNCTION_KEYWORDS[bestFunc].id,
            functionLabel: bestFunc,
            confidence: Math.round(confidence * 100) / 100,
          };
        };
        
        // Normalize all titles
        const normalizedTitles = titles.map((t: string) => normalizeTitle(t));
        const { lookupJobTitle } = await import('./job-title-taxonomy.ts');
        
        // Check DB cache for existing mappings (use service role for insert/select)
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
        const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
        
        const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
        const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
        
        const { data: cachedData, error: cacheError } = await supabaseAdmin
          .from('title_function_map')
          .select('*')
          .in('normalized_title', normalizedTitles);
        
        if (cacheError) {
          console.error(`[resolve_titles_to_functions] Cache lookup error:`, cacheError);
        }
        
        const cachedMap = new Map<string, any>();
        for (const row of (cachedData || [])) {
          cachedMap.set(row.normalized_title, row);
        }
        
        console.log(`[resolve_titles_to_functions] Found ${cachedMap.size} cached mappings`);
        
        // Process each title
        const mappings: Record<string, any> = {};
        const newMappings: any[] = [];
        
        for (let i = 0; i < titles.length; i++) {
          const originalTitle = titles[i];
          const normalized = normalizedTitles[i];
          
          const cached = cachedMap.get(normalized);
          // Precedence: user override → LinkedIn's taxonomy → cached rules guess → rules.
          // Taxonomy hits are not written back; the table keeps only guesses and overrides.
          const taxonomy = cached?.method === 'user_override' ? null : lookupJobTitle(originalTitle);
          if (taxonomy) {
            mappings[originalTitle] = {
              job_function_id: taxonomy.jobFunctionId ?? '0',
              job_function_label: taxonomy.jobFunction ?? 'Unknown',
              super_title: taxonomy.superTitle,
              confidence: taxonomy.jobFunctionId ? 1 : 0,
              method: 'linkedin_taxonomy',
            };
          } else if (cached) {
            mappings[originalTitle] = {
              job_function_id: cached.job_function_id,
              job_function_label: cached.job_function_label,
              confidence: cached.confidence,
              method: cached.method,
            };
          } else {
            // Classify using rules
            const classification = classifyTitle(originalTitle);
            mappings[originalTitle] = {
              job_function_id: classification.functionId,
              job_function_label: classification.functionLabel,
              confidence: classification.confidence,
              method: 'rules',
            };
            
            // Prepare for DB insert
            newMappings.push({
              normalized_title: normalized,
              original_title: originalTitle,
              job_function_id: classification.functionId,
              job_function_label: classification.functionLabel,
              confidence: classification.confidence,
              method: 'rules',
            });
          }
        }
        
        // Bulk insert new mappings
        if (newMappings.length > 0) {
          console.log(`[resolve_titles_to_functions] Inserting ${newMappings.length} new mappings`);
          const { error: insertError } = await supabaseAdmin
            .from('title_function_map')
            .upsert(newMappings, { onConflict: 'normalized_title' });
          
          if (insertError) {
            console.error(`[resolve_titles_to_functions] Insert error:`, insertError);
          }
        }
        
        console.log(`[resolve_titles_to_functions] Complete. Resolved ${Object.keys(mappings).length} titles`);
        
        return new Response(JSON.stringify({ mappings }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'override_title_mapping': {
        // Allow users to correct title-to-function mappings
        const { normalizedTitle, originalTitle, newFunctionId, newFunctionLabel, reason, userId } = params || {};
        
        if (!normalizedTitle || !newFunctionId || !newFunctionLabel) {
          return new Response(JSON.stringify({ error: 'Missing required parameters' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        console.log(`[override_title_mapping] Overriding ${normalizedTitle} to ${newFunctionLabel}`);
        
        const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
        const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
        
        const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
        const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);
        
        const { error: updateError } = await supabaseAdmin
          .from('title_function_map')
          .upsert({
            normalized_title: normalizedTitle,
            original_title: originalTitle || normalizedTitle,
            job_function_id: newFunctionId,
            job_function_label: newFunctionLabel,
            confidence: 1.0,
            method: 'user_override',
            overridden_by: userId || null,
            override_reason: reason || null,
            updated_at: new Date().toISOString(),
          }, { onConflict: 'normalized_title' });
        
        if (updateError) {
          console.error(`[override_title_mapping] Update error:`, updateError);
          return new Response(JSON.stringify({ error: updateError.message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        console.log(`[override_title_mapping] Successfully overridden`);
        
        return new Response(JSON.stringify({ success: true }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_lead_gen_forms': {
        // V2 API approach: Creative analytics + V2 Creatives API + Lead Forms API
        const { accountId, dateRange, campaignIds } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);
        
        console.log(`[get_lead_gen_forms] Starting for account ${accountId}, date range: ${startDate} to ${endDate}`);
        
        // Debug counters
        let totalLeads = 0;
        let numCreativesWithLeads = 0;
        
        // Step 1: Fetch creative-level analytics (source of truth for activity)
        console.log('[Step 1] Fetching creative-level analytics with CREATIVE pivot...');
        const lgfCreativeAnalytics = new Map<string, {
          creativeUrn: string;
          impressions: number;
          clicks: number;
          spent: number;
          leads: number;
          formOpens: number;
        }>();
        
        let creativeAnalyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=ALL&` +
          `pivot=CREATIVE&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens,pivotValue&` +
          `count=10000`;
        
        if (campaignIds && campaignIds.length > 0) {
          campaignIds.forEach((id: string, i: number) => {
            creativeAnalyticsUrl += `&campaigns[${i}]=urn:li:sponsoredCampaign:${id}`;
          });
        }
        
        try {
          const creativeResponse = await fetch(creativeAnalyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });
          
          if (creativeResponse.ok) {
            const creativeData = await creativeResponse.json();
            const elements = creativeData.elements || [];
            console.log(`[Step 1] CREATIVE pivot returned ${elements.length} rows`);
            
            for (const el of elements) {
              const pivotValue = el.pivotValue || '';
              const leads = (el.oneClickLeads || 0);
              
              lgfCreativeAnalytics.set(pivotValue, {
                creativeUrn: pivotValue,
                impressions: el.impressions || 0,
                clicks: el.clicks || 0,
                spent: parseFloat(el.costInLocalCurrency || '0'),
                leads,
                formOpens: el.oneClickLeadFormOpens || 0,
              });
              
              if (leads > 0) {
                numCreativesWithLeads++;
                totalLeads += leads;
              }
            }
          } else {
            const errorText = await creativeResponse.text();
            console.error(`[Step 1] CREATIVE pivot failed: ${creativeResponse.status} - ${errorText.substring(0, 200)}`);
          }
        } catch (err) {
          console.error(`[Step 1] CREATIVE pivot error:`, err);
        }
        
        console.log(`[Step 1] Found ${lgfCreativeAnalytics.size} creatives, ${numCreativesWithLeads} with leads > 0, ${totalLeads} total leads`);
        
        // Step 2: Fetch creative metadata from V2 API (with pagination)
        console.log('[Step 2] Fetching creative metadata from V2 adCreativesV2 API...');
        const creativeMetadata = new Map<string, { name: string; campaignId: string; leadFormUrn?: string; status?: string }>();
        const discoveredFormUrns = new Set<string>();
        
        // Helper function to extract lead form URN from V2 creative
        const extractLeadFormUrn = (creative: any): string | undefined => {
          let leadFormUrn: string | undefined;
          
          // V2: Check direct leadGenFormUrn field
          if (creative.leadGenFormUrn) {
            leadFormUrn = creative.leadGenFormUrn;
          }
          
          // V2: Check variables.data for sponsored content types
          const variables = creative.variables || {};
          const data = variables.data || {};
          
          // Check various nested locations in V2 structure
          const sponsoredContentVars = data['com.linkedin.ads.SponsoredContentCreativeVariables'];
          const sponsoredVideoVars = data['com.linkedin.ads.SponsoredVideoCreativeVariables'];
          const sponsoredUpdateVars = data['com.linkedin.ads.SponsoredUpdateCreativeVariables'];
          
          if (!leadFormUrn && sponsoredContentVars?.leadGenerationContext?.leadGenFormUrn) {
            leadFormUrn = sponsoredContentVars.leadGenerationContext.leadGenFormUrn;
          }
          if (!leadFormUrn && sponsoredVideoVars?.leadGenerationContext?.leadGenFormUrn) {
            leadFormUrn = sponsoredVideoVars.leadGenerationContext.leadGenFormUrn;
          }
          if (!leadFormUrn && sponsoredUpdateVars?.leadGenerationContext?.leadGenFormUrn) {
            leadFormUrn = sponsoredUpdateVars.leadGenerationContext.leadGenFormUrn;
          }
          
          // Check reference field for lead gen form URN
          const reference = creative.reference || '';
          if (!leadFormUrn && typeof reference === 'string' && reference.includes('leadGenForm')) {
            const formMatch = reference.match(/urn:li:leadGenForm:\(?(\d+)(?:,\d+\))?/);
            if (formMatch) leadFormUrn = `urn:li:leadGenForm:${formMatch[1]}`;
          }
          
          // Deep search fallback: search entire creative JSON for form URN pattern
          if (!leadFormUrn) {
            const creativeJson = JSON.stringify(creative);
            // Match both plain and versioned adForm/leadGenForm URNs
            const formMatch = creativeJson.match(/urn:li:(?:adForm|leadGenForm):\(?(\d+)(?:,\d+\))?/);
            if (formMatch) {
              const formId = formMatch[1];
              // Normalize to plain leadGenForm URN for consistent key usage
              leadFormUrn = `urn:li:leadGenForm:${formId}`;
            }
          }
          
          return leadFormUrn;
        };
        
        // Helper function to extract creative name from V2 creative
        const extractCreativeName = (creative: any, creativeId: string): string => {
          // Try creativeDscName (descriptive name field in V2)
          if (creative.creativeDscName) {
            return creative.creativeDscName;
          }
          if (creative.name) {
            return creative.name;
          }
          
          // Try variables.data for display name
          const variables = creative.variables || {};
          const data = variables.data || {};
          if (data.creativeDscName) {
            return data.creativeDscName;
          }
          
          // Extract from content/commentary if available
          const sponsoredContentVars = data['com.linkedin.ads.SponsoredContentCreativeVariables'];
          if (sponsoredContentVars?.share?.commentary?.text) {
            const text = sponsoredContentVars.share.commentary.text;
            return text.substring(0, 80) + (text.length > 80 ? '...' : '');
          }
          
          return `Creative ${creativeId}`;
        };
        
        try {
          let hasMoreCreatives = true;
          let creativesStart = 0;
          const creativesCount = 500;
          
          while (hasMoreCreatives) {
            const creativesUrl = `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=${creativesCount}&start=${creativesStart}`;
            
            const creativesResponse = await fetch(creativesUrl, {
              headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            
            if (creativesResponse.ok) {
              const creativesData = await creativesResponse.json();
              const creatives = creativesData.elements || [];
              console.log(`[Step 2] V2 API returned ${creatives.length} creatives (start=${creativesStart})`);
              
              // Log first creative structure for debugging on first page
              if (creativesStart === 0 && creatives.length > 0) {
                console.log(`[Step 2] Sample V2 creative keys:`, Object.keys(creatives[0]).join(', '));
                console.log(`[Step 2] Sample V2 creative:`, JSON.stringify(creatives[0], null, 2).substring(0, 3000));
              }
              
              for (const creative of creatives) {
                // V2 uses $URN format or id field
                const creativeId = creative.id?.toString() || creative.$URN?.split(':').pop();
                if (!creativeId) continue;
                
                const creativeUrn = `urn:li:sponsoredCreative:${creativeId}`;
                const campaignUrn = creative.campaign || '';
                const campaignId = campaignUrn.split(':').pop() || '';
                
                const creativeName = extractCreativeName(creative, creativeId);
                const leadFormUrn = extractLeadFormUrn(creative);
                
                const creativeStatus = creative.status || 'UNKNOWN';
                creativeMetadata.set(creativeUrn, { name: creativeName, campaignId, leadFormUrn, status: creativeStatus });
                if (leadFormUrn) discoveredFormUrns.add(leadFormUrn);
              }
              
              // Check if there are more pages
              if (creatives.length < creativesCount) {
                hasMoreCreatives = false;
              } else {
                creativesStart += creativesCount;
                // Safety limit
                if (creativesStart > 5000) {
                  console.log(`[Step 2] Reached pagination limit at ${creativesStart}`);
                  hasMoreCreatives = false;
                }
              }
            } else {
              const errorText = await creativesResponse.text();
              console.log(`[Step 2] V2 Creatives API returned ${creativesResponse.status}: ${errorText.substring(0, 200)}`);
              hasMoreCreatives = false;
            }
          }
        } catch (err) {
          console.log(`[Step 2] V2 Creatives API error:`, err);
        }

        console.log(`[Step 2] Mapped ${creativeMetadata.size} creatives, discovered ${discoveredFormUrns.size} form URNs from metadata`);

        // Step 2b: Resolve proper creative names via versioned REST API for all LGF creatives.
        // adCreativesV2 batch endpoint rarely includes a meaningful name; the versioned endpoint always does.
        console.log('[Step 2b] Fetching creative names via versioned REST API...');
        const lgfCreativeUrns = Array.from(lgfCreativeAnalytics.keys());
        const BATCH_SIZE = 10;
        for (let bi = 0; bi < lgfCreativeUrns.length; bi += BATCH_SIZE) {
          await Promise.all(lgfCreativeUrns.slice(bi, bi + BATCH_SIZE).map(async (creativeUrn) => {
            try {
              const resp = await fetch(
                `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${encodeURIComponent(creativeUrn)}`,
                { headers: { 'Authorization': `Bearer ${accessToken}`, 'X-Restli-Protocol-Version': '2.0.0', 'LinkedIn-Version': LINKEDIN_VERSION } }
              );
              if (resp.ok) {
                const cd = await resp.json();
                const resolvedName = cd.name || cd.creativeDscName;
                const resolvedLeadFormUrn = extractLeadFormUrn(cd);

                const existing = creativeMetadata.get(creativeUrn) || { name: '', campaignId: '' };
                creativeMetadata.set(creativeUrn, {
                  ...existing,
                  name: resolvedName || existing.name,
                  leadFormUrn: existing.leadFormUrn || resolvedLeadFormUrn,
                });

                if (resolvedLeadFormUrn) discoveredFormUrns.add(resolvedLeadFormUrn);
              }
            } catch (_) { /* non-fatal */ }
          }));
        }
        console.log(`[Step 2b] Versioned name resolution done for ${lgfCreativeUrns.length} creatives`);

        // Step 3: Resolve form names — multi-strategy approach
        console.log('[Step 3] Resolving lead form names...');
        console.log(`[Step 3] Discovered ${discoveredFormUrns.size} form URNs from creatives:`, Array.from(discoveredFormUrns).join(', '));

        const lgfFormNames = new Map<string, string>();

        // Helper to extract numeric form ID from any URN format
        const extractFormId = (urn: string): string => {
          if (!urn) return '';
          const versionedMatch = urn.match(/(?:adForm|leadGenForm|leadForm):\((\d+),\d+\)/);
          if (versionedMatch) return versionedMatch[1];
          const plainMatch = urn.match(/(?:adForm|leadGenForm|leadForm):(\d+)/);
          if (plainMatch) return plainMatch[1];
          return urn.split(':').pop() || '';
        };

        // Helper to extract name from a form object (handles plain string, multi-locale, localized variants)
        const extractFormName = (form: any): string | null => {
          if (!form) return null;
          // Try direct 'name' field
          const nameField = form.name;
          if (typeof nameField === 'string' && nameField.trim()) return nameField.trim();
          if (nameField && typeof nameField === 'object') {
            // Multi-locale: { localized: { en_US: "Form Name" }, preferredLocale: {...} }
            const localized = nameField.localized;
            if (localized && typeof localized === 'object') {
              const pref = nameField.preferredLocale;
              const prefKey = pref ? `${pref.language}_${pref.country}` : null;
              const fromPref = prefKey ? localized[prefKey] : null;
              if (typeof fromPref === 'string') return fromPref;
              for (const val of Object.values(localized)) {
                if (typeof val === 'string' && val.trim()) return val.trim();
              }
            }
            // Flat localized (no wrapper): { en_US: "Form Name" }
            for (const val of Object.values(nameField)) {
              if (typeof val === 'string' && val.trim()) return val.trim();
            }
          }
          // Fallback: headline field
          if (form.headline) {
            const h = form.headline;
            if (typeof h === 'string' && h.trim()) return h.trim();
            if (h?.localized) {
              for (const val of Object.values(h.localized)) {
                if (typeof val === 'string' && val.trim()) return val.trim();
              }
            }
          }
          // Fallback: description
          if (form.description) {
            const d = form.description;
            if (typeof d === 'string' && d.trim()) return d.trim();
            if (d?.localized) {
              for (const val of Object.values(d.localized)) {
                if (typeof val === 'string' && val.trim()) return val.trim();
              }
            }
          }
          return null;
        };

        // Strategy A: Bulk fetch via /rest/leadForms?q=owner (Lead Sync API)
        try {
          const ownerParam = `(sponsoredAccount:urn%3Ali%3AsponsoredAccount%3A${accountId})`;
          const leadFormsUrl = `https://api.linkedin.com/rest/leadForms?q=owner&owner=${ownerParam}&count=500`;
          console.log(`[Step 3A] Bulk: ${leadFormsUrl}`);

          const resp = await fetch(leadFormsUrl, {
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'X-Restli-Protocol-Version': '2.0.0',
              'LinkedIn-Version': LINKEDIN_VERSION,
            },
          });

          const respText = await resp.text();
          console.log(`[Step 3A] Status: ${resp.status}, body length: ${respText.length}`);

          if (resp.ok) {
            let data: any;
            try { data = JSON.parse(respText); } catch { data = null; }
            const elements = data?.elements || [];
            console.log(`[Step 3A] Got ${elements.length} forms`);

            if (elements.length > 0) {
              console.log(`[Step 3A] Sample form keys:`, Object.keys(elements[0]).join(', '));
              console.log(`[Step 3A] Sample form (raw):`, JSON.stringify(elements[0]).substring(0, 2000));
            }

            for (const form of elements) {
              // Extract ID — could be plain number, versioned "(id,version)", or from entityUrn
              const rawId = String(form.id ?? '').trim();
              const vMatch = rawId.match(/^\((\d+),\d+\)$/);
              const formId = vMatch ? vMatch[1] : (rawId || extractFormId(form.entityUrn || form['$URN'] || ''));
              if (!formId) continue;

              const name = extractFormName(form);
              console.log(`[Step 3A] Form id=${formId}, resolved name="${name}", raw name=${JSON.stringify(form.name)?.substring(0, 200)}`);
              if (name) lgfFormNames.set(formId, name);
            }
          } else {
            console.log(`[Step 3A] Failed: ${resp.status} - ${respText.substring(0, 500)}`);
          }
        } catch (err) {
          console.log(`[Step 3A] Error:`, (err as Error).message);
        }

        // Strategy B: Individual lookups for any forms still unresolved
        const unresolvedFormIds = Array.from(discoveredFormUrns)
          .map(urn => extractFormId(urn))
          .filter(id => id && !lgfFormNames.has(id));

        if (unresolvedFormIds.length > 0) {
          console.log(`[Step 3B] ${unresolvedFormIds.length} forms still unresolved, trying individual lookups: ${unresolvedFormIds.join(', ')}`);

          // Try /rest/leadForms/{id} individually (parallel, batched)
          const BATCH = 5;
          for (let i = 0; i < unresolvedFormIds.length && i < 30; i += BATCH) {
            await Promise.all(unresolvedFormIds.slice(i, i + BATCH).map(async (formId) => {
              try {
                const resp = await fetch(`https://api.linkedin.com/rest/leadForms/${formId}`, {
                  headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'X-Restli-Protocol-Version': '2.0.0',
                    'LinkedIn-Version': LINKEDIN_VERSION,
                  },
                });
                if (resp.ok) {
                  const formData = await resp.json();
                  const name = extractFormName(formData);
                  console.log(`[Step 3B] /rest/leadForms/${formId} → "${name}", keys: ${Object.keys(formData).join(',')}`);
                  if (name) lgfFormNames.set(formId, name);
                } else {
                  const errText = await resp.text();
                  console.log(`[Step 3B] /rest/leadForms/${formId} → ${resp.status}: ${errText.substring(0, 200)}`);
                }
              } catch (_) {}
            }));
          }
        }

        // Strategy C: Try old /v2/adForms endpoint for any still unresolved
        const stillUnresolved = Array.from(discoveredFormUrns)
          .map(urn => extractFormId(urn))
          .filter(id => id && !lgfFormNames.has(id));

        if (stillUnresolved.length > 0) {
          console.log(`[Step 3C] ${stillUnresolved.length} forms still unresolved, trying /v2/adForms...`);
          try {
            const v2Url = `https://api.linkedin.com/v2/adForms?q=account&account=urn:li:sponsoredAccount:${accountId}&count=500`;
            const resp = await fetch(v2Url, {
              headers: { 'Authorization': `Bearer ${accessToken}` },
            });
            if (resp.ok) {
              const data = await resp.json();
              const elements = data?.elements || [];
              console.log(`[Step 3C] /v2/adForms returned ${elements.length} forms`);
              if (elements.length > 0) {
                console.log(`[Step 3C] Sample keys:`, Object.keys(elements[0]).join(', '));
                console.log(`[Step 3C] Sample:`, JSON.stringify(elements[0]).substring(0, 1000));
              }
              for (const form of elements) {
                const formId = extractFormId(form.id?.toString() || form.entityUrn || form['$URN'] || '');
                if (!formId || lgfFormNames.has(formId)) continue;
                const name = extractFormName(form);
                if (name) lgfFormNames.set(formId, name);
              }
            } else {
              const errText = await resp.text();
              console.log(`[Step 3C] /v2/adForms failed: ${resp.status} - ${errText.substring(0, 300)}`);
            }
          } catch (err) {
            console.log(`[Step 3C] Error:`, (err as Error).message);
          }
        }

        // Strategy D: Try old /v2/adFormsV2 (another deprecated variant)
        const finalUnresolved = Array.from(discoveredFormUrns)
          .map(urn => extractFormId(urn))
          .filter(id => id && !lgfFormNames.has(id));

        if (finalUnresolved.length > 0) {
          console.log(`[Step 3D] ${finalUnresolved.length} forms still unresolved. Trying individual /v2/adFormsV2...`);
          for (const formId of finalUnresolved.slice(0, 10)) {
            try {
              // Try fetching by direct URN
              const resp = await fetch(`https://api.linkedin.com/v2/adForms/urn:li:adForm:(${accountId},${formId})`, {
                headers: { 'Authorization': `Bearer ${accessToken}` },
              });
              if (resp.ok) {
                const formData = await resp.json();
                const name = extractFormName(formData);
                console.log(`[Step 3D] adForm ${formId} → "${name}"`);
                if (name) lgfFormNames.set(formId, name);
              } else {
                console.log(`[Step 3D] adForm ${formId} → ${resp.status}`);
              }
            } catch (_) {}
          }
        }

        console.log(`[Step 3] Final: resolved ${lgfFormNames.size}/${discoveredFormUrns.size} form names:`,
          Array.from(lgfFormNames.entries()).map(([id, name]) => `${id}="${name}"`).join(', '));
        
        // Step 3d: Fetch campaign names for all campaigns referenced by creatives
        const lgfCampaignNames = new Map<string, string>();
        const allCampaignIds = new Set<string>();
        for (const meta of creativeMetadata.values()) {
          if (meta.campaignId) allCampaignIds.add(meta.campaignId);
        }
        if (allCampaignIds.size > 0) {
          try {
            const campParams = new URLSearchParams();
            campParams.set('q', 'search');
            campParams.set('search.account.values[0]', `urn:li:sponsoredAccount:${accountId}`);
            campParams.set('count', '500');
            const campResponse = await fetch(`https://api.linkedin.com/v2/adCampaignsV2?${campParams.toString()}`, {
              headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            if (campResponse.ok) {
              const campData = await campResponse.json();
              for (const c of campData.elements || []) {
                const id = c.id?.toString() || '';
                if (id) lgfCampaignNames.set(id, c.name || `Campaign ${id}`);
              }
              console.log(`[Step 3d] Resolved ${lgfCampaignNames.size} campaign names`);
            }
          } catch (err) {
            console.log(`[Step 3d] Campaign name fetch error:`, err);
          }
        }

        // Step 4: Join + Aggregate - group creatives by form URN
        console.log('[Step 4] Building form aggregates from creatives...');
        
        const formAggregates = new Map<string, {
          formUrn: string;
          formName: string;
          impressions: number;
          clicks: number;
          spent: number;
          leads: number;
          formOpens: number;
          creatives: Array<{
            creativeId: string;
            creativeName: string;
            campaignId: string;
            campaignName: string;
            impressions: number;
            clicks: number;
            spent: number;
            leads: number;
            formOpens: number;
            ctr: number;
            cpc: number;
            cpl: number;
            lgfRate: number;
          }>;
        }>();
        
        const lgfCreativesWithoutForm: any[] = [];
        let inferredFormAssignments = 0;

        const normalizeFormName = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');

        const inferFormNameFromCreativeName = (creativeName: string): string | null => {
          if (!creativeName) return null;

          const bracketMatch = creativeName.match(/^\[([^\]]+)\]/);
          if (bracketMatch?.[1]?.trim()) return bracketMatch[1].trim();

          const pipeIdx = creativeName.indexOf(' | ');
          if (pipeIdx > 0) return creativeName.slice(0, pipeIdx).trim() || null;

          const dashIdx = creativeName.indexOf(' - ');
          if (dashIdx > 0) {
            const candidate = creativeName.slice(0, dashIdx).trim();
            if (candidate && candidate.length <= 80 && !candidate.toLowerCase().includes('campaign')) return candidate;
          }

          const colonIdx = creativeName.indexOf(': ');
          if (colonIdx > 0) {
            const candidate = creativeName.slice(0, colonIdx).trim();
            if (candidate && candidate.length <= 80) return candidate;
          }

          return null;
        };

        const formIdByNormalizedName = new Map<string, string>();
        for (const [formId, formName] of lgfFormNames.entries()) {
          formIdByNormalizedName.set(normalizeFormName(formName), formId);
        }

        const addCreativeToFormAggregate = (targetFormUrn: string, targetFormName: string, metrics: any, creativeData: any) => {
          let formData = formAggregates.get(targetFormUrn);
          if (!formData) {
            formData = {
              formUrn: targetFormUrn,
              formName: targetFormName,
              impressions: 0,
              clicks: 0,
              spent: 0,
              leads: 0,
              formOpens: 0,
              creatives: [],
            };
            formAggregates.set(targetFormUrn, formData);
          }

          formData.creatives.push(creativeData);
          formData.impressions += metrics.impressions;
          formData.clicks += metrics.clicks;
          formData.spent += metrics.spent;
          formData.leads += metrics.leads;
          formData.formOpens += metrics.formOpens;
        };
        
        const campaignToResolvedFormUrns = new Map<string, Set<string>>();
        for (const meta of creativeMetadata.values()) {
          if (!meta.campaignId || !meta.leadFormUrn) continue;
          if (!campaignToResolvedFormUrns.has(meta.campaignId)) {
            campaignToResolvedFormUrns.set(meta.campaignId, new Set<string>());
          }
          campaignToResolvedFormUrns.get(meta.campaignId)!.add(meta.leadFormUrn);
        }

        const globallyResolvedFormUrns = new Set<string>();
        for (const meta of creativeMetadata.values()) {
          if (meta.leadFormUrn) globallyResolvedFormUrns.add(meta.leadFormUrn);
        }

        // Process each creative with analytics
        for (const [creativeUrn, metrics] of lgfCreativeAnalytics.entries()) {
          const meta = creativeMetadata.get(creativeUrn) || { name: `Creative ${creativeUrn.split(':').pop()}`, campaignId: '' };
          const creativeId = creativeUrn.split(':').pop() || '';
          
          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const cpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpl = metrics.leads > 0 ? metrics.spent / metrics.leads : 0;
          const lgfRate = metrics.formOpens > 0 ? (metrics.leads / metrics.formOpens) * 100 : 0;
          
          const creativeData = {
            creativeId,
            creativeName: meta.name,
            campaignId: meta.campaignId,
            campaignName: lgfCampaignNames.get(meta.campaignId) || `Campaign ${meta.campaignId}`,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            spent: metrics.spent,
            leads: metrics.leads,
            formOpens: metrics.formOpens,
            ctr,
            cpc,
            cpl,
            lgfRate,
            status: meta.status || 'UNKNOWN',
          };
          
          const formUrn = meta.leadFormUrn;

          if (formUrn) {
            const formId = extractFormId(formUrn);
            addCreativeToFormAggregate(formUrn, lgfFormNames.get(formId) || `Form ${formId}`, metrics, creativeData);
            continue;
          }

          if (metrics.leads > 0 || metrics.formOpens > 0) {
            const inferredFormName = inferFormNameFromCreativeName(meta.name);

            if (inferredFormName) {
              const normalized = normalizeFormName(inferredFormName);
              const matchedFormId = formIdByNormalizedName.get(normalized);

              if (matchedFormId) {
                addCreativeToFormAggregate(`urn:li:leadGenForm:${matchedFormId}`, lgfFormNames.get(matchedFormId) || inferredFormName, metrics, creativeData);
              } else {
                addCreativeToFormAggregate(`inferred:${normalized}`, inferredFormName, metrics, creativeData);
              }

              inferredFormAssignments++;
              continue;
            }

            const campaignResolvedUrns = meta.campaignId ? Array.from(campaignToResolvedFormUrns.get(meta.campaignId) || []) : [];
            if (campaignResolvedUrns.length === 1) {
              const campaignFormUrn = campaignResolvedUrns[0];
              const campaignFormId = extractFormId(campaignFormUrn);
              addCreativeToFormAggregate(campaignFormUrn, lgfFormNames.get(campaignFormId) || `Form ${campaignFormId}`, metrics, creativeData);
              inferredFormAssignments++;
              continue;
            }

            if (globallyResolvedFormUrns.size === 1) {
              const onlyFormUrn = Array.from(globallyResolvedFormUrns)[0];
              const onlyFormId = extractFormId(onlyFormUrn);
              addCreativeToFormAggregate(onlyFormUrn, lgfFormNames.get(onlyFormId) || `Form ${onlyFormId}`, metrics, creativeData);
              inferredFormAssignments++;
              continue;
            }

            lgfCreativesWithoutForm.push(creativeData);
          }
        }

        console.log(`[Step 4] Fallback inferred form assignments: ${inferredFormAssignments}`);
        
        // If we have creatives with leads but no form associations, create an "Unknown Form" bucket
        if (lgfCreativesWithoutForm.length > 0) {
          const unknownFormMetrics = lgfCreativesWithoutForm.reduce((acc, c) => ({
            impressions: acc.impressions + c.impressions,
            clicks: acc.clicks + c.clicks,
            spent: acc.spent + c.spent,
            leads: acc.leads + c.leads,
            formOpens: acc.formOpens + c.formOpens,
          }), { impressions: 0, clicks: 0, spent: 0, leads: 0, formOpens: 0 });
          
          formAggregates.set('unknown', {
            formUrn: 'unknown',
            formName: 'Unknown Form (creatives with leads)',
            ...unknownFormMetrics,
            creatives: lgfCreativesWithoutForm,
          });
        }
        
        // Build final array with calculated metrics
        const lgfForms = Array.from(formAggregates.values()).map(form => {
          const ctr = form.impressions > 0 ? (form.clicks / form.impressions) * 100 : 0;
          const cpc = form.clicks > 0 ? form.spent / form.clicks : 0;
          const cpl = form.leads > 0 ? form.spent / form.leads : 0;
          const lgfRate = form.formOpens > 0 ? (form.leads / form.formOpens) * 100 : 0;
          
          form.creatives.sort((a, b) => b.leads - a.leads);
          
          return { ...form, ctr, cpc, cpl, lgfRate };
        });
        
        // Sort forms by leads descending
        lgfForms.sort((a, b) => b.leads - a.leads);
        
        const lgfTotals = lgfForms.reduce((acc, form) => ({
          impressions: acc.impressions + form.impressions,
          clicks: acc.clicks + form.clicks,
          spent: acc.spent + form.spent,
          leads: acc.leads + form.leads,
          formOpens: acc.formOpens + form.formOpens,
        }), { impressions: 0, clicks: 0, spent: 0, leads: 0, formOpens: 0 });
        
        console.log(`[get_lead_gen_forms] Complete. ${lgfForms.length} forms, ${lgfTotals.leads} total leads, ${lgfCreativesWithoutForm.length} creatives without form`);
        
        return new Response(JSON.stringify({
          forms: lgfForms,
          creativesWithoutForm: lgfCreativesWithoutForm,
          totals: lgfTotals,
          debug: {
            totalLeads,
            numCreativesWithLeads,
            numCreativesTotal: lgfCreativeAnalytics.size,
            numFormsDiscoveredFromCreatives: discoveredFormUrns.size,
            numFormNamesResolved: lgfFormNames.size,
          },
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            totalForms: lgfForms.length,
            totalCreativesWithForms: lgfForms.reduce((sum, f) => sum + f.creatives.length, 0),
            creativesWithoutFormCount: lgfCreativesWithoutForm.length,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_form_creative_analytics': {
        // Extracts form names from creative names and groups analytics by form
        // Supports multiple naming conventions: "FormName | Creative", "FormName - Creative", "[FormName] Creative"
        const { accountId, dateRange, separator } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];

        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        console.log(`[get_form_creative_analytics] Starting for account ${accountId}, date range: ${startDate} to ${endDate}`);

        // Helper function to extract form name from creative name
        const extractFormName = (creativeName: string, customSeparator?: string): { formName: string; creativePart: string } => {
          if (!creativeName) {
            return { formName: 'Unknown Form', creativePart: creativeName };
          }

          // Try custom separator first if provided
          if (customSeparator && creativeName.includes(customSeparator)) {
            const parts = creativeName.split(customSeparator);
            return {
              formName: parts[0].trim(),
              creativePart: parts.slice(1).join(customSeparator).trim()
            };
          }

          // Pattern 1: "FormName | CreativeDescription"
          if (creativeName.includes(' | ')) {
            const parts = creativeName.split(' | ');
            return {
              formName: parts[0].trim(),
              creativePart: parts.slice(1).join(' | ').trim()
            };
          }

          // Pattern 2: "FormName - CreativeDescription" (but not "Campaign - Creative" patterns)
          // Only split on " - " if the first part looks like a form name (shorter, no "Campaign" word)
          if (creativeName.includes(' - ')) {
            const parts = creativeName.split(' - ');
            const firstPart = parts[0].trim();
            // Heuristic: form names are usually shorter and don't contain "Campaign"
            if (firstPart.length <= 50 && !firstPart.toLowerCase().includes('campaign')) {
              return {
                formName: firstPart,
                creativePart: parts.slice(1).join(' - ').trim()
              };
            }
          }

          // Pattern 3: "[FormName] CreativeDescription"
          const bracketMatch = creativeName.match(/^\[([^\]]+)\]\s*(.*)$/);
          if (bracketMatch) {
            return {
              formName: bracketMatch[1].trim(),
              creativePart: bracketMatch[2].trim()
            };
          }

          // Pattern 4: "FormName: CreativeDescription"
          if (creativeName.includes(': ')) {
            const parts = creativeName.split(': ');
            const firstPart = parts[0].trim();
            if (firstPart.length <= 50) {
              return {
                formName: firstPart,
                creativePart: parts.slice(1).join(': ').trim()
              };
            }
          }

          // No pattern matched - return as unknown
          return { formName: 'Unknown Form', creativePart: creativeName };
        };

        // Step 1: Fetch creative-level analytics
        console.log('[Step 1] Fetching creative-level analytics...');
        const creativeAnalytics = new Map<string, {
          creativeUrn: string;
          impressions: number;
          clicks: number;
          spent: number;
          leads: number;
          formOpens: number;
          videoViews: number;
          videoCompletions: number;
        }>();

        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
          `timeGranularity=ALL&pivot=CREATIVE&accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,oneClickLeadFormOpens,videoViews,videoCompletions,pivotValue&count=10000`;

        try {
          const response = await fetch(analyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (response.ok) {
            const data = await response.json();
            for (const el of (data.elements || [])) {
              const pivotValue = el.pivotValue || '';
              creativeAnalytics.set(pivotValue, {
                creativeUrn: pivotValue,
                impressions: el.impressions || 0,
                clicks: el.clicks || 0,
                spent: parseFloat(el.costInLocalCurrency || '0'),
                leads: (el.oneClickLeads || 0),
                formOpens: el.oneClickLeadFormOpens || 0,
                videoViews: el.videoViews || 0,
                videoCompletions: el.videoCompletions || 0,
              });
            }
          }
        } catch (err) {
          console.error('[Step 1] Analytics fetch error:', err);
        }

        console.log(`[Step 1] Found ${creativeAnalytics.size} creatives with analytics`);

        // Step 2: Fetch creative metadata (names)
        console.log('[Step 2] Fetching creative metadata...');
        const creativeMetadata = new Map<string, { name: string; campaignId: string; status: string }>();

        try {
          let hasMore = true;
          let start = 0;
          const count = 500;

          while (hasMore) {
            const creativesUrl = `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=${count}&start=${start}`;
            const response = await fetch(creativesUrl, {
              headers: { 'Authorization': `Bearer ${accessToken}` }
            });

            if (response.ok) {
              const data = await response.json();
              const elements = data.elements || [];

              for (const creative of elements) {
                const creativeId = creative.id?.toString();
                if (!creativeId) continue;

                const creativeUrn = `urn:li:sponsoredCreative:${creativeId}`;
                const campaignId = (creative.campaign || '').split(':').pop() || '';

                // Extract name from creative
                let name = creative.creativeDscName || creative.name || '';

                // If no name, try variables
                if (!name && creative.variables?.data) {
                  const data = creative.variables.data;
                  if (data.creativeDscName) name = data.creativeDscName;
                }

                creativeMetadata.set(creativeUrn, {
                  name: name || `Creative ${creativeId}`,
                  campaignId,
                  status: creative.status || 'UNKNOWN'
                });
              }

              hasMore = elements.length === count;
              start += count;
              if (start > 5000) hasMore = false; // Safety limit
            } else {
              hasMore = false;
            }
          }
        } catch (err) {
          console.error('[Step 2] Creative metadata fetch error:', err);
        }

        console.log(`[Step 2] Found ${creativeMetadata.size} creative metadata records`);

        // Step 3: Fetch creative names via versioned API for better accuracy
        console.log('[Step 3] Enhancing creative names via versioned API...');
        const creativesToEnhance = Array.from(creativeMetadata.keys()).slice(0, 200);

        for (let i = 0; i < creativesToEnhance.length; i += 10) {
          const batch = creativesToEnhance.slice(i, i + 10);
          await Promise.all(batch.map(async (creativeUrn) => {
            try {
              const creativeId = creativeUrn.split(':').pop();
              const encodedUrn = encodeURIComponent(creativeUrn);
              const url = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${encodedUrn}`;

              const response = await fetch(url, {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'LinkedIn-Version': LINKEDIN_VERSION,
                  'X-Restli-Protocol-Version': '2.0.0'
                }
              });

              if (response.ok) {
                const data = await response.json();
                if (data.name) {
                  const existing = creativeMetadata.get(creativeUrn);
                  if (existing) {
                    existing.name = data.name;
                    creativeMetadata.set(creativeUrn, existing);
                  }
                }
              }
            } catch {}
          }));
        }

        // Step 4: Group creatives by extracted form name
        console.log('[Step 4] Grouping creatives by form name...');
        const formGroups = new Map<string, {
          formName: string;
          impressions: number;
          clicks: number;
          spent: number;
          leads: number;
          formOpens: number;
          videoViews: number;
          videoCompletions: number;
          creatives: Array<{
            creativeId: string;
            creativeName: string;
            creativePart: string;
            campaignId: string;
            status: string;
            impressions: number;
            clicks: number;
            spent: number;
            leads: number;
            formOpens: number;
            ctr: number;
            cpc: number;
            cpl: number;
            lgfRate: number;
          }>;
        }>();

        // Track form name detection stats
        const detectionStats = {
          pipe: 0,
          dash: 0,
          bracket: 0,
          colon: 0,
          custom: 0,
          unknown: 0
        };

        for (const [creativeUrn, metrics] of creativeAnalytics.entries()) {
          const meta = creativeMetadata.get(creativeUrn) || { name: `Creative ${creativeUrn.split(':').pop()}`, campaignId: '', status: 'UNKNOWN' };
          const creativeId = creativeUrn.split(':').pop() || '';

          // Extract form name from creative name
          const { formName, creativePart } = extractFormName(meta.name, separator);

          // Track detection method
          if (meta.name.includes(' | ')) detectionStats.pipe++;
          else if (meta.name.includes(' - ') && formName !== 'Unknown Form') detectionStats.dash++;
          else if (meta.name.match(/^\[/)) detectionStats.bracket++;
          else if (meta.name.includes(': ') && formName !== 'Unknown Form') detectionStats.colon++;
          else if (separator && meta.name.includes(separator)) detectionStats.custom++;
          else detectionStats.unknown++;

          // Calculate creative-level metrics
          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const cpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpl = metrics.leads > 0 ? metrics.spent / metrics.leads : 0;
          const lgfRate = metrics.formOpens > 0 ? (metrics.leads / metrics.formOpens) * 100 : 0;

          const creativeData = {
            creativeId,
            creativeName: meta.name,
            creativePart,
            campaignId: meta.campaignId,
            status: meta.status,
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            spent: metrics.spent,
            leads: metrics.leads,
            formOpens: metrics.formOpens,
            ctr,
            cpc,
            cpl,
            lgfRate,
          };

          // Add to form group
          let group = formGroups.get(formName);
          if (!group) {
            group = {
              formName,
              impressions: 0,
              clicks: 0,
              spent: 0,
              leads: 0,
              formOpens: 0,
              videoViews: 0,
              videoCompletions: 0,
              creatives: []
            };
            formGroups.set(formName, group);
          }

          group.creatives.push(creativeData);
          group.impressions += metrics.impressions;
          group.clicks += metrics.clicks;
          group.spent += metrics.spent;
          group.leads += metrics.leads;
          group.formOpens += metrics.formOpens;
          group.videoViews += metrics.videoViews;
          group.videoCompletions += metrics.videoCompletions;
        }

        // Build final response with calculated metrics
        const forms = Array.from(formGroups.values()).map(form => {
          const ctr = form.impressions > 0 ? (form.clicks / form.impressions) * 100 : 0;
          const cpc = form.clicks > 0 ? form.spent / form.clicks : 0;
          const cpl = form.leads > 0 ? form.spent / form.leads : 0;
          const lgfRate = form.formOpens > 0 ? (form.leads / form.formOpens) * 100 : 0;

          // Sort creatives by leads then spend
          form.creatives.sort((a, b) => b.leads - a.leads || b.spent - a.spent);

          return {
            ...form,
            ctr,
            cpc,
            cpl,
            lgfRate,
            creativeCount: form.creatives.length
          };
        });

        // Sort forms by leads then spend
        forms.sort((a, b) => b.leads - a.leads || b.spent - a.spent);

        // Calculate totals
        const totals = forms.reduce((acc, form) => ({
          impressions: acc.impressions + form.impressions,
          clicks: acc.clicks + form.clicks,
          spent: acc.spent + form.spent,
          leads: acc.leads + form.leads,
          formOpens: acc.formOpens + form.formOpens,
        }), { impressions: 0, clicks: 0, spent: 0, leads: 0, formOpens: 0 });

        console.log(`[get_form_creative_analytics] Complete. ${forms.length} forms extracted from ${creativeAnalytics.size} creatives`);
        console.log(`[Detection Stats] pipe: ${detectionStats.pipe}, dash: ${detectionStats.dash}, bracket: ${detectionStats.bracket}, colon: ${detectionStats.colon}, unknown: ${detectionStats.unknown}`);

        return new Response(JSON.stringify({
          forms,
          totals: {
            ...totals,
            ctr: totals.impressions > 0 ? (totals.clicks / totals.impressions) * 100 : 0,
            cpc: totals.clicks > 0 ? totals.spent / totals.clicks : 0,
            cpl: totals.leads > 0 ? totals.spent / totals.leads : 0,
            lgfRate: totals.formOpens > 0 ? (totals.leads / totals.formOpens) * 100 : 0,
          },
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            totalForms: forms.length,
            totalCreatives: creativeAnalytics.size,
            detectionStats,
            separatorUsed: separator || 'auto-detect'
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'test_titles_api': {
        // Test the LinkedIn Standardized Titles API access
        // GET https://api.linkedin.com/v2/standardizedTitles?q=criteria&name=Engineer
        console.log('[test_titles_api] Testing Titles API access...');
        
        const titlesTestUrl = new URL('https://api.linkedin.com/v2/standardizedTitles');
        titlesTestUrl.searchParams.set('q', 'criteria');
        titlesTestUrl.searchParams.set('name', 'Engineer');
        
        const titlesTestResponse = await fetch(titlesTestUrl.toString(), {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_VERSION
          }
        });
        
        const statusCode = titlesTestResponse.status;
        console.log(`[test_titles_api] Response status: ${statusCode}`);
        
        if (statusCode === 200) {
          const data = await titlesTestResponse.json();
          console.log(`[test_titles_api] Success - found ${data.elements?.length || 0} titles`);
          return new Response(JSON.stringify({ 
            success: true, 
            titlesApiEnabled: true,
            message: 'Titles API access confirmed',
            sampleCount: data.elements?.length || 0
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        } else if (statusCode === 403) {
          const errorText = await titlesTestResponse.text();
          console.log(`[test_titles_api] 403 Forbidden - Titles API not accessible:`, errorText);
          return new Response(JSON.stringify({ 
            success: true, 
            titlesApiEnabled: false,
            message: 'Titles API access denied (403). Using local classification fallback.',
            error: errorText
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        } else {
          // For 404 or other errors, treat as API not available (not a hard error)
          const errorText = await titlesTestResponse.text();
          console.log(`[test_titles_api] Status ${statusCode} - API not available:`, errorText);
          return new Response(JSON.stringify({ 
            success: true, 
            titlesApiEnabled: false,
            message: `Titles API not available (${statusCode}). Using local classification fallback.`,
            error: errorText
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
      }

      case 'search_job_titles': {
        // Search for targetable job titles using LinkedIn's adTargetingEntities typeahead API
        const { query, accountId } = params;
        
        if (!query || query.trim().length < 2) {
          return new Response(JSON.stringify({ 
            titles: [],
            message: 'Query must be at least 2 characters'
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        console.log(`[search_job_titles] Searching for: "${query}"`);
        
        // Use the adTargetingEntities typeahead API for job titles
        // The facet for job titles is "titles"
        const searchParams = new URLSearchParams({
          q: 'typeahead',
          facet: 'urn:li:adTargetingFacet:titles',
          query: query.trim(),
          count: '50',
        });
        
        const searchUrl = `https://api.linkedin.com/rest/adTargetingEntities?${searchParams.toString()}`;
        console.log(`[search_job_titles] API URL: ${searchUrl}`);
        
        const searchResponse = await fetch(searchUrl, {
          headers: { 
            'Authorization': `Bearer ${accessToken}`,
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_VERSION,
          },
        });
        
        if (!searchResponse.ok) {
          const errorText = await searchResponse.text();
          console.error(`[search_job_titles] Error ${searchResponse.status}:`, errorText);
          
          // Try fallback to standardizedTitles endpoint
          console.log('[search_job_titles] Trying standardizedTitles fallback...');
          const fallbackParams = new URLSearchParams({
            q: 'criteria',
            name: query.trim(),
          });
          
          const fallbackUrl = `https://api.linkedin.com/v2/standardizedTitles?${fallbackParams.toString()}`;
          const fallbackResponse = await fetch(fallbackUrl, {
            headers: { 
              'Authorization': `Bearer ${accessToken}`,
              'X-Restli-Protocol-Version': '2.0.0',
            },
          });
          
          if (!fallbackResponse.ok) {
            const fallbackError = await fallbackResponse.text();
            console.error(`[search_job_titles] Fallback also failed ${fallbackResponse.status}:`, fallbackError);
            return new Response(JSON.stringify({ 
              error: 'Job title search not available',
              details: errorText,
              titles: []
            }), {
              status: searchResponse.status,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
          
          const fallbackData = await fallbackResponse.json();
          console.log(`[search_job_titles] Fallback returned ${fallbackData.elements?.length || 0} results`);
          
          const titles = (fallbackData.elements || []).map((el: any) => ({
            id: el.id,
            urn: `urn:li:title:${el.id}`,
            name: el.name?.localized?.en_US || el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] || `Title ${el.id}`,
            targetable: true, // Assume targetable if returned by API
          }));
          
          return new Response(JSON.stringify({ 
            titles,
            source: 'standardizedTitles',
            count: titles.length
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        const searchData = await searchResponse.json();
        console.log(`[search_job_titles] Typeahead returned ${searchData.elements?.length || 0} results`);
        
        // Log a sample of URN formats to debug super title detection
        const sampleUrns = (searchData.elements || []).slice(0, 5).map((el: any) => el.urn || el.entity || 'no-urn');
        console.log(`[search_job_titles] Sample URNs: ${JSON.stringify(sampleUrns)}`);
        
        // DIAGNOSTIC: Log first typeahead element to see what fields are available
        if (searchData.elements?.length > 0) {
          console.log('[search_job_titles] TYPEAHEAD_SAMPLE:', JSON.stringify(searchData.elements[0], null, 2));
        }
        
        // Define type for parsed titles - includes superTitleId for proper parent resolution
        type ParsedTitle = {
          id: string;
          urn: string;
          name: string;
          targetable: boolean;
          facetUrn: string;
          isSuperTitle: boolean;
          superTitleId: string | null;
          superTitleUrn: string | null;
          parentSuperTitle: { urn: string; name: string } | null;
        };
        
        // Parse the adTargetingEntities response - extract parent references from typeahead
        const parsedTitles: ParsedTitle[] = (searchData.elements || []).map((el: any) => {
          // URN format: urn:li:title:123 or urn:li:adTargetingEntity:...
          const urn = el.urn || el.entity || '';
          const name = el.name?.localized?.en_US || 
                       el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
                       el.displayName ||
                       el.name ||
                       'Unknown Title';
          
          // Extract numeric ID from URN if present
          let id = '';
          const titleMatch = urn.match(/urn:li:title:(\d+)/);
          const superTitleMatchUrn = urn.match(/urn:li:superTitle:(\d+)/);
          
          if (titleMatch) {
            id = titleMatch[1];
          } else if (superTitleMatchUrn) {
            id = superTitleMatchUrn[1];
          }
          
          // Check if this is a super title based on URN format
          const isSuperTitle = urn.includes(':superTitle:');
          
          // IMPORTANT: Extract parent super title reference from typeahead payload
          // LinkedIn may return this in various fields
          const superTitleRef = el.superTitleUrn || el.superTitle || el.parentSuperTitle || el.parent || null;
          let superTitleUrn: string | null = null;
          let superTitleId: string | null = null;
          
          if (superTitleRef) {
            if (typeof superTitleRef === 'string') {
              superTitleUrn = superTitleRef;
              const idMatch = superTitleRef.match(/:(\d+)$/);
              if (idMatch) {
                superTitleId = idMatch[1];
              } else if (/^\d+$/.test(superTitleRef)) {
                superTitleId = superTitleRef;
                superTitleUrn = `urn:li:superTitle:${superTitleRef}`;
              }
            } else if (typeof superTitleRef === 'object' && superTitleRef !== null) {
              superTitleUrn = superTitleRef.urn || superTitleRef.entityUrn || null;
              superTitleId = superTitleRef.id ? String(superTitleRef.id) : 
                             (superTitleUrn?.match(/:(\d+)$/)?.[1] || null);
            } else if (typeof superTitleRef === 'number') {
              superTitleId = String(superTitleRef);
              superTitleUrn = `urn:li:superTitle:${superTitleId}`;
            }
            
            if (superTitleId) {
              console.log(`[search_job_titles] Typeahead element "${name}" has parent from payload: superTitleId=${superTitleId}`);
            }
          }
          
          return {
            id,
            urn,
            name: typeof name === 'string' ? name : JSON.stringify(name),
            targetable: true, // All returned results are targetable
            facetUrn: el.facetUrn || 'urn:li:adTargetingFacet:titles',
            isSuperTitle,
            superTitleId,
            superTitleUrn,
            parentSuperTitle: null,
          };
        });
        
        // For standard titles, try to fetch super title metadata
        const standardTitleIds = (parsedTitles as ParsedTitle[])
          .filter((t: ParsedTitle) => !t.isSuperTitle && t.id)
          .map((t: ParsedTitle) => t.id);

        // Extended type to include _superTitleId and _functionUrn for internal resolution
        let superTitleMetadata: Record<string, { urn: string; name: string; _superTitleId?: string; _functionUrn?: string }> = {};

        // Dynamic super title name cache - fetched from API
        const superTitleNamesCache: Record<string, string> = {};

        if (standardTitleIds.length > 0) {
          try {
            // Batch fetch metadata from standardizedTitles API
            const batchSize = 50;
            const uniqueSuperTitleIds = new Set<string>();

            for (let i = 0; i < standardTitleIds.length; i += batchSize) {
              const batchIds = standardTitleIds.slice(i, i + batchSize);
              const idsParam = `ids=List(${batchIds.join(',')})`;
              const metadataUrl = `https://api.linkedin.com/v2/standardizedTitles?${idsParam}`;

              console.log(`[search_job_titles] Fetching metadata for ${batchIds.length} titles`);

              const metadataResponse = await fetch(metadataUrl, {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'X-Restli-Protocol-Version': '2.0.0',
                },
              });

              if (metadataResponse.ok) {
                const metadataData = await metadataResponse.json();
                const results = metadataData.results || {};

                // Debug: log ALL keys from API response
                const allKeys = Object.keys(results);
                console.log(`[search_job_titles] Requested IDs: ${JSON.stringify(batchIds)}`);
                console.log(`[search_job_titles] API returned ${allKeys.length} results with keys: ${JSON.stringify(allKeys)}`);

                for (const [titleId, titleData] of Object.entries(results)) {
                  const data = titleData as any;
                  const normalizedTitleId = titleId.replace(/^urn:li:title:/, '');
                  const wasRequested = batchIds.includes(normalizedTitleId) || batchIds.includes(titleId);

                  // Extract title name from API response for debugging
                  const apiTitleName = data.name?.localized?.en_US ||
                                       data.name?.localized?.[Object.keys(data.name?.localized || {})[0]] ||
                                       data.name ||
                                       'UNKNOWN';

                  console.log(`[search_job_titles] Result key="${titleId}", normalized="${normalizedTitleId}", wasRequested=${wasRequested}, hasSuperTitle=${!!data.superTitle}, apiName="${apiTitleName}"`);

                  if (data.superTitle) {
                    // Debug: log the actual superTitle value to understand its format
                    console.log(`[search_job_titles] Title "${normalizedTitleId}" superTitle value:`, JSON.stringify(data.superTitle));

                    // Handle multiple superTitle formats
                    let superTitleUrn: string | null = null;
                    let superTitleId: string | null = null;

                    if (typeof data.superTitle === 'string') {
                      // Format: "urn:li:superTitle:407" or just "407"
                      superTitleUrn = data.superTitle;
                      const idMatch = data.superTitle.match(/:(\d+)$/);
                      if (idMatch) {
                        superTitleId = idMatch[1];
                      } else if (/^\d+$/.test(data.superTitle)) {
                        superTitleId = data.superTitle;
                        superTitleUrn = `urn:li:superTitle:${data.superTitle}`;
                      }
                    } else if (typeof data.superTitle === 'object' && data.superTitle !== null) {
                      // Format: { id: "407", ... } or { urn: "urn:li:superTitle:407", ... }
                      console.log(`[search_job_titles] superTitle is object with keys: ${Object.keys(data.superTitle).join(', ')}`);
                      if (data.superTitle.urn) {
                        superTitleUrn = data.superTitle.urn;
                        const idMatch = data.superTitle.urn.match(/:(\d+)$/);
                        if (idMatch) superTitleId = idMatch[1];
                      } else if (data.superTitle.id) {
                        superTitleId = String(data.superTitle.id);
                        superTitleUrn = `urn:li:superTitle:${superTitleId}`;
                      }
                    } else if (typeof data.superTitle === 'number') {
                      // Format: 407 (numeric)
                      superTitleId = String(data.superTitle);
                      superTitleUrn = `urn:li:superTitle:${superTitleId}`;
                    }

                    console.log(`[search_job_titles] Parsed: superTitleUrn="${superTitleUrn}", superTitleId="${superTitleId}"`);

                    if (superTitleUrn && superTitleId) {
                      // ONLY store if this was actually a requested ID
                      if (wasRequested) {
                        // KEY FIX: Store mapping from TITLE ID to its SUPER TITLE ID
                        // This allows us to look up by title.id and get the correct parent
                        const titleFunctionUrn = data.jobFunction || data.function || null;
                        superTitleMetadata[normalizedTitleId] = {
                          urn: superTitleUrn,
                          name: '', // Will be resolved below by fetching from API
                          _superTitleId: superTitleId,
                          _functionUrn: typeof titleFunctionUrn === 'string' ? titleFunctionUrn : undefined,
                        };
                        uniqueSuperTitleIds.add(superTitleId);
                        console.log(`[search_job_titles] ✓ Stored: title "${normalizedTitleId}" -> superTitleId "${superTitleId}" (${superTitleUrn})`);
                      } else {
                        console.log(`[search_job_titles] ✗ Skipped unrequested result: "${normalizedTitleId}"`);
                      }
                    } else {
                      console.log(`[search_job_titles] ✗ Could not parse superTitle for "${normalizedTitleId}"`);
                    }
                  } else {
                    // No superTitle, but still capture jobFunction if present
                    if (wasRequested) {
                      const titleFunctionUrn = data.jobFunction || data.function || null;
                      if (titleFunctionUrn && !superTitleMetadata[normalizedTitleId]) {
                        superTitleMetadata[normalizedTitleId] = {
                          urn: '',
                          name: '',
                          _functionUrn: typeof titleFunctionUrn === 'string' ? titleFunctionUrn : undefined,
                        };
                      }
                    }
                    console.log(`[search_job_titles] Title "${normalizedTitleId}" has no superTitle field`);
                  }
                }

                // Debug: show what we stored vs what title.id values look like
                const storedKeys = Object.keys(superTitleMetadata);
                const titleIdsSample = (parsedTitles as ParsedTitle[]).slice(0, 5).map((t: ParsedTitle) => t.id);
                console.log(`[search_job_titles] Final stored metadata keys: ${JSON.stringify(storedKeys)}`);
                console.log(`[search_job_titles] Title IDs that need lookup: ${JSON.stringify(titleIdsSample)}`);
              } else {
                console.log(`[search_job_titles] Metadata fetch returned ${metadataResponse.status} - skipping super title detection`);
              }
            }

            // Fetch super title names from dedicated LinkedIn API endpoint
            if (uniqueSuperTitleIds.size > 0) {
              console.log(`[search_job_titles] Fetching names for ${uniqueSuperTitleIds.size} unique super titles: ${JSON.stringify([...uniqueSuperTitleIds])}`);

              const superTitleIdsParam = `ids=List(${[...uniqueSuperTitleIds].join(',')})`;
              const superTitlesUrl = `https://api.linkedin.com/v2/superTitles?${superTitleIdsParam}`;

              console.log(`[search_job_titles] Calling /v2/superTitles: ${superTitlesUrl}`);

              const superTitlesResponse = await fetch(superTitlesUrl, {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'X-Restli-Protocol-Version': '2.0.0',
                },
              });

              if (superTitlesResponse.ok) {
                const superTitlesData = await superTitlesResponse.json();
                const results = superTitlesData.results || {};

                console.log(`[search_job_titles] /v2/superTitles returned ${Object.keys(results).length} results`);

                for (const [key, value] of Object.entries(results)) {
                  const stData = value as any;
                  // Key could be "407" or "urn:li:superTitle:407"
                  const stId = key.replace(/^urn:li:superTitle:/, '');

                  let name = '';
                  if (stData.name) {
                    if (typeof stData.name === 'string') {
                      name = stData.name;
                    } else if (stData.name.localized) {
                      name = stData.name.localized.en_US ||
                             stData.name.localized[Object.keys(stData.name.localized)[0]] || '';
                    }
                  }

                  if (name) {
                    superTitleNamesCache[stId] = name;
                    console.log(`[search_job_titles] ✓ Super title "${stId}" = "${name}"`);
                  }
                }
              } else {
                const errorText = await superTitlesResponse.text();
                console.log(`[search_job_titles] /v2/superTitles failed ${superTitlesResponse.status}: ${errorText.slice(0, 200)}`);
              }

              // Log final cache state
              console.log(`[search_job_titles] Super title cache after fetching: ${JSON.stringify(superTitleNamesCache)}`);
            }

            // Resolve super title names from cache
            const entriesWithSuperTitle = Object.entries(superTitleMetadata).filter(([_, v]) => (v as any)._superTitleId);
            for (const [titleId, metadata] of entriesWithSuperTitle) {
              const superTitleId = (metadata as any)._superTitleId;
              if (superTitleId && superTitleNamesCache[superTitleId]) {
                superTitleMetadata[titleId].name = superTitleNamesCache[superTitleId];
                console.log(`[search_job_titles] ✓ Resolved: title "${titleId}" -> "${superTitleNamesCache[superTitleId]}"`);
              }
            }
          } catch (metadataError) {
            console.log('[search_job_titles] Error fetching super title metadata:', metadataError);
            // Continue without super title info
          }
        }

        // Build reverse mapping from fetched super title names for isSuperTitle detection
        const superTitleNameToId: Record<string, string> = {};
        for (const [id, name] of Object.entries(superTitleNamesCache)) {
          superTitleNameToId[name.toLowerCase()] = id;
        }

        // Log full state before building final titles
        console.log(`[search_job_titles] FINAL STATE - superTitleNamesCache:`, JSON.stringify(superTitleNamesCache));
        console.log(`[search_job_titles] FINAL STATE - superTitleMetadata keys:`, Object.keys(superTitleMetadata));

        // Enhance titles with parent super title info and determine if title IS a super title
        const titles = parsedTitles.map((title: ParsedTitle) => {
          // Get the super title metadata for this title
          const metadata = superTitleMetadata[title.id] || null;
          const superTitleId = metadata ? (metadata as any)._superTitleId : null;

          // Log for each title
          console.log(`[search_job_titles] Processing "${title.name}" (id=${title.id}): metadata=${metadata ? 'found' : 'null'}, superTitleId=${superTitleId}, cachedName=${superTitleId ? superTitleNamesCache[superTitleId] : 'N/A'}`);

          // Determine if this title IS a super title:
          // 1. URN contains :superTitle: (already checked in isSuperTitle)
          // 2. Title name matches a known super title name AND its superTitle points to that category
          let isSuperTitle = title.isSuperTitle; // From URN check

          if (!isSuperTitle && superTitleId) {
            const normalizedName = title.name.toLowerCase().trim();
            const matchingSuperTitleId = superTitleNameToId[normalizedName];

            // If title name matches a super title name and the API confirms it belongs to that category
            if (matchingSuperTitleId && matchingSuperTitleId === superTitleId) {
              isSuperTitle = true;
              console.log(`[search_job_titles] "${title.name}" IS a super title (name matches and superTitleId=${superTitleId})`);
            }
          }

          // Build parent super title info (only for non-super-titles)
          let parentSuperTitle: { urn: string; name: string } | null = null;

          if (!isSuperTitle && metadata && superTitleId) {
            const superTitleName = superTitleNamesCache[superTitleId] || '';
            console.log(`[search_job_titles] "${title.name}" -> superTitleId "${superTitleId}" -> resolved name: "${superTitleName}"`);
            if (superTitleName) {
              parentSuperTitle = {
                urn: metadata.urn,
                name: superTitleName,
              };
            }
          }

          // Build job function info
          const functionUrn = metadata?._functionUrn || null;
          const stFunctionNames: Record<string, string> = {
            'urn:li:function:1': 'Accounting', 'urn:li:function:2': 'Administrative',
            'urn:li:function:3': 'Arts & Design', 'urn:li:function:4': 'Business Development',
            'urn:li:function:5': 'Community & Social Services', 'urn:li:function:6': 'Consulting',
            'urn:li:function:7': 'Education', 'urn:li:function:8': 'Engineering',
            'urn:li:function:9': 'Entrepreneurship', 'urn:li:function:10': 'Finance',
            'urn:li:function:11': 'Healthcare Services', 'urn:li:function:12': 'Human Resources',
            'urn:li:function:13': 'Information Technology', 'urn:li:function:14': 'Legal',
            'urn:li:function:15': 'Marketing', 'urn:li:function:16': 'Media & Communications',
            'urn:li:function:17': 'Military & Protective Services', 'urn:li:function:18': 'Operations',
            'urn:li:function:19': 'Product Management', 'urn:li:function:20': 'Program & Project Management',
            'urn:li:function:21': 'Purchasing', 'urn:li:function:22': 'Quality Assurance',
            'urn:li:function:23': 'Real Estate', 'urn:li:function:24': 'Research',
            'urn:li:function:25': 'Sales', 'urn:li:function:26': 'Support',
          };
          const jobFunction = functionUrn ? {
            urn: functionUrn,
            name: stFunctionNames[functionUrn] || functionUrn,
          } : null;

          return {
            ...title,
            isSuperTitle,
            parentSuperTitle,
            jobFunction,
          };
        });

        // Final summary log: show all title-to-superTitle mappings for debugging
        const mappingSummary = titles
          .filter((t: any) => t.parentSuperTitle?.name)
          .map((t: any) => `"${t.name}" (${t.id}) -> "${t.parentSuperTitle.name}"`)
          .join(', ');
        console.log(`[search_job_titles] FINAL MAPPINGS: ${mappingSummary || 'none'}`);

        // LinkedIn's targeting-workbook grouping, alongside the API's own fields
        const { lookupJobTitle: stLookup } = await import('./job-title-taxonomy.ts');
        const titlesWithTaxonomy = titles.map((t: any) => {
          const tx = stLookup(t.name);
          return { ...t, taxonomy: tx ? { superTitle: tx.superTitle, jobFunction: tx.jobFunction, jobFunctionId: tx.jobFunctionId } : null };
        });

        return new Response(JSON.stringify({
          titles: titlesWithTaxonomy,
          source: 'adTargetingEntities',
          count: titles.length
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_title_details': {
        // Search titles via typeahead, then fetch full details from /v2/titles API
        // Returns each title with its resolved function name and super title name
        const { query: tdQuery } = params || {};
        if (!tdQuery || tdQuery.trim().length < 2) {
          return new Response(JSON.stringify({ titles: [], message: 'Query must be at least 2 characters' }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        console.log(`[get_title_details] Searching for: "${tdQuery}"`);

        // Step 1: Use typeahead to find matching title IDs
        const tdSearchParams = new URLSearchParams({
          q: 'typeahead',
          facet: 'urn:li:adTargetingFacet:titles',
          query: tdQuery.trim(),
          count: '50',
        });
        const tdSearchUrl = `https://api.linkedin.com/rest/adTargetingEntities?${tdSearchParams.toString()}`;
        const tdSearchResp = await fetch(tdSearchUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_VERSION,
          },
        });

        if (!tdSearchResp.ok) {
          const errText = await tdSearchResp.text();
          console.error(`[get_title_details] Typeahead failed ${tdSearchResp.status}: ${errText.slice(0, 200)}`);
          return new Response(JSON.stringify({ error: 'Title search not available', titles: [] }), {
            status: tdSearchResp.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const tdSearchData = await tdSearchResp.json();
        const tdElements = tdSearchData.elements || [];
        console.log(`[get_title_details] Typeahead returned ${tdElements.length} results`);

        // Extract title IDs from typeahead results
        const tdParsed = tdElements.map((el: any) => {
          const urn = el.urn || el.entity || '';
          const name = el.name?.localized?.en_US ||
                       el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
                       el.displayName || el.name || '';
          const titleMatch = urn.match(/urn:li:title:(\d+)/);
          const superTitleMatch = urn.match(/urn:li:superTitle:(\d+)/);
          const id = titleMatch ? titleMatch[1] : (superTitleMatch ? superTitleMatch[1] : '');
          const isSuperTitle = urn.includes(':superTitle:');
          return { id, urn, name: typeof name === 'string' ? name : JSON.stringify(name), isSuperTitle };
        }).filter((t: any) => t.id);

        // Step 2: Batch fetch full title details from /v2/titles API
        // This returns { function: "urn:li:function:8", superTitle: "urn:li:superTitle:407", name: {...} }
        const titleIds = tdParsed.filter((t: any) => !t.isSuperTitle).map((t: any) => t.id);
        const tdFunctionMap: Record<string, string> = {};
        const tdSuperTitleUrnMap: Record<string, string> = {};

        if (titleIds.length > 0) {
          // Batch in groups of 20 (using ids=X&ids=Y format from LinkedIn docs)
          for (let i = 0; i < titleIds.length; i += 20) {
            const batch = titleIds.slice(i, i + 20);
            const idsParam = batch.map((id: string) => `ids=${id}`).join('&');
            const titlesUrl = `https://api.linkedin.com/v2/titles?${idsParam}&locale=en_US`;
            console.log(`[get_title_details] Fetching /v2/titles batch: ${batch.length} IDs`);

            try {
              const titlesResp = await fetch(titlesUrl, {
                headers: { 'Authorization': `Bearer ${accessToken}`, 'X-Restli-Protocol-Version': '2.0.0' },
              });
              if (titlesResp.ok) {
                const titlesData = await titlesResp.json();
                const results = titlesData.results || {};
                for (const [key, value] of Object.entries(results)) {
                  const d = value as any;
                  const tid = key.replace(/^urn:li:title:/, '');
                  if (d.function) tdFunctionMap[tid] = d.function;
                  if (d.superTitle) tdSuperTitleUrnMap[tid] = d.superTitle;
                }
                console.log(`[get_title_details] /v2/titles batch returned ${Object.keys(results).length} results`);
              } else {
                console.log(`[get_title_details] /v2/titles batch failed: ${titlesResp.status}`);
              }
            } catch (e) {
              console.log(`[get_title_details] /v2/titles batch error:`, e);
            }
          }
        }

        // Step 3: Batch resolve super title names
        const tdUniqueSuperTitleIds = new Set<string>();
        for (const stUrn of Object.values(tdSuperTitleUrnMap)) {
          const stId = stUrn.replace(/^urn:li:superTitle:/, '');
          if (stId) tdUniqueSuperTitleIds.add(stId);
        }

        const tdSuperTitleNames: Record<string, string> = {};
        if (tdUniqueSuperTitleIds.size > 0) {
          const stUrl = `https://api.linkedin.com/v2/superTitles?ids=List(${[...tdUniqueSuperTitleIds].join(',')})`;
          console.log(`[get_title_details] Resolving ${tdUniqueSuperTitleIds.size} super titles`);
          try {
            const stResp = await fetch(stUrl, {
              headers: { 'Authorization': `Bearer ${accessToken}`, 'X-Restli-Protocol-Version': '2.0.0' },
            });
            if (stResp.ok) {
              const stData = await stResp.json();
              for (const [key, value] of Object.entries(stData.results || {})) {
                const d = value as any;
                const stId = key.replace(/^urn:li:superTitle:/, '');
                let name = '';
                if (d.name) {
                  if (typeof d.name === 'string') name = d.name;
                  else if (d.name.localized) name = d.name.localized.en_US || d.name.localized[Object.keys(d.name.localized)[0]] || '';
                }
                if (name) tdSuperTitleNames[stId] = name;
              }
              console.log(`[get_title_details] Resolved ${Object.keys(tdSuperTitleNames).length} super title names`);
            }
          } catch (e) {
            console.log(`[get_title_details] Super titles error:`, e);
          }
        }

        // Step 4: Build enriched response
        const tdFunctionNames: Record<string, string> = {
          'urn:li:function:1': 'Accounting', 'urn:li:function:2': 'Administrative',
          'urn:li:function:3': 'Arts & Design', 'urn:li:function:4': 'Business Development',
          'urn:li:function:5': 'Community & Social Services', 'urn:li:function:6': 'Consulting',
          'urn:li:function:7': 'Education', 'urn:li:function:8': 'Engineering',
          'urn:li:function:9': 'Entrepreneurship', 'urn:li:function:10': 'Finance',
          'urn:li:function:11': 'Healthcare Services', 'urn:li:function:12': 'Human Resources',
          'urn:li:function:13': 'Information Technology', 'urn:li:function:14': 'Legal',
          'urn:li:function:15': 'Marketing', 'urn:li:function:16': 'Media & Communications',
          'urn:li:function:17': 'Military & Protective Services', 'urn:li:function:18': 'Operations',
          'urn:li:function:19': 'Product Management', 'urn:li:function:20': 'Program & Project Management',
          'urn:li:function:21': 'Purchasing', 'urn:li:function:22': 'Quality Assurance',
          'urn:li:function:23': 'Real Estate', 'urn:li:function:24': 'Research',
          'urn:li:function:25': 'Sales', 'urn:li:function:26': 'Support',
        };

        const tdTitles = tdParsed.map((t: any) => {
          const funcUrn = tdFunctionMap[t.id] || null;
          const stUrn = tdSuperTitleUrnMap[t.id] || null;
          const stId = stUrn ? stUrn.replace(/^urn:li:superTitle:/, '') : null;

          return {
            id: t.id,
            urn: t.urn,
            name: t.name,
            isSuperTitle: t.isSuperTitle,
            jobFunction: funcUrn ? { urn: funcUrn, name: tdFunctionNames[funcUrn] || funcUrn } : null,
            parentSuperTitle: stId && tdSuperTitleNames[stId] ? { urn: stUrn, name: tdSuperTitleNames[stId] } : null,
          };
        });

        console.log(`[get_title_details] Complete: ${tdTitles.length} titles with ${Object.keys(tdFunctionMap).length} functions resolved, ${Object.keys(tdSuperTitleNames).length} super titles resolved`);
        return new Response(JSON.stringify({ titles: tdTitles, count: tdTitles.length }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'search_skills': {
        const { query } = params;
        
        if (!query || query.trim().length < 2) {
          return new Response(JSON.stringify({ 
            skills: [],
            message: 'Query must be at least 2 characters'
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        
        console.log(`[search_skills] Searching for skills matching "${query}"`);
        
        // Use adTargetingEntities typeahead API with skills facet
        const searchParams = new URLSearchParams({
          q: 'typeahead',
          facet: 'urn:li:adTargetingFacet:skills',
          query: query.trim(),
          count: '50',
        });
        
        const searchUrl = `https://api.linkedin.com/rest/adTargetingEntities?${searchParams}`;
        console.log(`[search_skills] Calling API: ${searchUrl}`);
        
        const searchResponse = await fetch(searchUrl, {
          headers: { 
            'Authorization': `Bearer ${accessToken}`,
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_VERSION,
          },
        });
        
        if (!searchResponse.ok) {
          const errorText = await searchResponse.text();
          console.error(`[search_skills] API error ${searchResponse.status}:`, errorText);
          return new Response(JSON.stringify({ 
            error: `LinkedIn API error: ${searchResponse.status}`,
            details: errorText
          }), { 
            status: searchResponse.status,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' } 
          });
        }
        
        const searchData = await searchResponse.json();
        console.log(`[search_skills] Typeahead returned ${searchData.elements?.length || 0} results`);
        
        // Parse the adTargetingEntities response
        const skills = (searchData.elements || []).map((el: any) => {
          const urn = el.urn || el.entity || '';
          const name = el.name?.localized?.en_US || 
                       el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
                       el.displayName ||
                       el.name ||
                       'Unknown Skill';
          
          // Extract numeric ID from URN (urn:li:skill:123)
          let id = '';
          const skillMatch = urn.match(/urn:li:skill:(\d+)/);
          if (skillMatch) {
            id = skillMatch[1];
          }
          
          return {
            id,
            urn,
            name: typeof name === 'string' ? name : JSON.stringify(name),
            targetable: true, // All returned results are targetable
            facetUrn: el.facetUrn || 'urn:li:adTargetingFacet:skills',
          };
        });
        
        return new Response(JSON.stringify({ 
          skills,
          source: 'adTargetingEntities',
          count: skills.length
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'search_companies': {
        const { query } = params;

        if (!query || query.trim().length < 2) {
          return new Response(JSON.stringify({
            companies: [],
            message: 'Query must be at least 2 characters'
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        console.log(`[search_companies] Searching for companies matching "${query}"`);

        // adTargetingEntities typeahead with the employers facet (company targeting)
        const companySearchUrl = `https://api.linkedin.com/rest/adTargetingEntities?q=typeahead&facet=urn%3Ali%3AadTargetingFacet%3Aemployers&query=${encodeURIComponent(query.trim())}&count=50`;

        const companyResponse = await fetch(companySearchUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_VERSION,
          },
        });

        if (!companyResponse.ok) {
          const errorText = await companyResponse.text();
          console.error(`[search_companies] API error ${companyResponse.status}:`, errorText);
          return new Response(JSON.stringify({
            error: `LinkedIn API error: ${companyResponse.status}`,
            details: errorText,
            companies: []
          }), {
            status: companyResponse.status,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const companyData = await companyResponse.json();
        console.log(`[search_companies] Typeahead returned ${companyData.elements?.length || 0} results`);

        const companies = (companyData.elements || []).map((el: any) => {
          const urn = el.urn || el.entity || '';
          const rawName = el.name?.localized?.en_US ||
            el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
            el.displayName ||
            el.name ||
            'Unknown Company';
          const idMatch = urn.match(/:(\d+)$/);
          return {
            id: idMatch ? idMatch[1] : '',
            urn,
            name: typeof rawName === 'string' ? rawName : JSON.stringify(rawName),
            targetable: true,
            facetUrn: el.facetUrn || 'urn:li:adTargetingFacet:employers',
          };
        }).filter((c: any) => !!c.urn);

        return new Response(JSON.stringify({
          companies,
          source: 'adTargetingEntities',
          count: companies.length
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'search_industries': {
        const { query } = params;

        if (!query || query.trim().length < 2) {
          return new Response(JSON.stringify({
            industries: [],
            message: 'Query must be at least 2 characters'
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        console.log(`[search_industries] Searching for industries matching "${query}"`);

        const industrySearchUrl = `https://api.linkedin.com/rest/adTargetingEntities?q=typeahead&facet=urn%3Ali%3AadTargetingFacet%3Aindustries&query=${encodeURIComponent(query.trim())}&count=50`;

        const industryResponse = await fetch(industrySearchUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_VERSION,
          },
        });

        if (!industryResponse.ok) {
          const errorText = await industryResponse.text();
          console.error(`[search_industries] API error ${industryResponse.status}:`, errorText);
          return new Response(JSON.stringify({
            error: `LinkedIn API error: ${industryResponse.status}`,
            details: errorText,
            industries: []
          }), {
            status: industryResponse.status,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const industryData = await industryResponse.json();
        console.log(`[search_industries] Typeahead returned ${industryData.elements?.length || 0} results`);

        const industries = (industryData.elements || []).map((el: any) => {
          const urn = el.urn || el.entity || '';
          const rawName = el.name?.localized?.en_US ||
            el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
            el.displayName ||
            el.name ||
            'Unknown Industry';
          const idMatch = urn.match(/:(\d+)$/);
          return {
            id: idMatch ? idMatch[1] : '',
            urn,
            name: typeof rawName === 'string' ? rawName : JSON.stringify(rawName),
            targetable: true,
            facetUrn: el.facetUrn || 'urn:li:adTargetingFacet:industries',
          };
        }).filter((c: any) => !!c.urn);

        return new Response(JSON.stringify({
          industries,
          source: 'adTargetingEntities',
          count: industries.length
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }




      case 'sync_ad_accounts': {
        // Sync all ad accounts to database for the authenticated user
        // This reuses get_ad_accounts logic but also persists to DB
        
        console.log('[sync_ad_accounts] Starting account sync...');
        
        // Get user from authorization header
        const authHeader = req.headers.get('Authorization');
        const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
        const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
        
        // Import Supabase client dynamically
        const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
        const supabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          global: { headers: { Authorization: authHeader || '' } }
        });
        
        const { data: { user }, error: userError } = await supabaseClient.auth.getUser();
        if (userError || !user) {
          console.error('[sync_ad_accounts] Failed to get user:', userError);
          return new Response(JSON.stringify({ 
            success: false, 
            error: 'Authentication required' 
          }), {
            status: 401,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        // Discover accounts using same logic as get_ad_accounts
        const accountsMap = new Map<string, any>();
        const userRoles = new Map<string, { role: string; accessSource: string }>();
        
        let adAccountUsersOk = false;

        // Step 1: Try REST adAccountUsers
        try {
          const usersResponse = await fetch(
            'https://api.linkedin.com/rest/adAccountUsers?q=authenticatedUser',
            {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'LinkedIn-Version': LINKEDIN_VERSION,
                'X-Restli-Protocol-Version': '2.0.0',
              },
            }
          );
          
          if (usersResponse.ok) {
            adAccountUsersOk = true;
            const usersData = await usersResponse.json();
            for (const el of (usersData?.elements || [])) {
              const accountUrn = el.account || '';
              const accountId = accountUrn.split(':').pop();
              if (accountId) {
                userRoles.set(accountId, { role: el.role || 'UNKNOWN', accessSource: 'authenticatedUser' });
              }
            }
          } else {
            console.log(`[sync_ad_accounts] adAccountUsers failed: ${usersResponse.status}`);
          }
        } catch (err) {
          console.error('[sync_ad_accounts] Error fetching adAccountUsers:', err);
        }
        
        // Step 2: Fetch via search
        try {
          const searchResponse = await fetch(
            'https://api.linkedin.com/v2/adAccountsV2?q=search&search.status.values[0]=ACTIVE',
            { headers: { 'Authorization': `Bearer ${accessToken}` } }
          );
          
          if (searchResponse.ok) {
            const searchData = await searchResponse.json();
            for (const acc of (searchData?.elements || [])) {
              if (acc.id) {
                const accId = String(acc.id);
                const roleInfo = userRoles.get(accId);
                acc.userRole = roleInfo?.role || 'DIRECT_ACCESS';
                acc.accessSource = roleInfo?.accessSource || 'search';
                accountsMap.set(accId, acc);
              }
            }
          }
        } catch (err) {
          console.error('[sync_ad_accounts] Error fetching via search:', err);
        }
        
        // Step 3: Fetch missing accounts individually
        const missingAccountIds = [...userRoles.keys()].filter(id => !accountsMap.has(id));
        for (const accId of missingAccountIds) {
          try {
            const accResponse = await fetch(
              `https://api.linkedin.com/v2/adAccountsV2/${accId}`,
              { headers: { 'Authorization': `Bearer ${accessToken}` } }
            );
            
            if (accResponse.ok) {
              const acc = await accResponse.json();
              if (acc && acc.status === 'ACTIVE') {
                const roleInfo = userRoles.get(accId);
                acc.userRole = roleInfo?.role || 'UNKNOWN';
                acc.accessSource = 'authenticatedUser';
                accountsMap.set(accId, acc);
              }
            }
          } catch (err) {
            // Continue
          }
        }
        
        const writeCapableRoles = ['ACCOUNT_MANAGER', 'CAMPAIGN_MANAGER', 'CREATIVE_MANAGER'];
        
        const allAccounts = Array.from(accountsMap.values())
          .filter((acc: any) => acc.status === 'ACTIVE')
          .map((acc: any) => ({
            id: String(acc.id),
            accountUrn: `urn:li:sponsoredAccount:${acc.id}`,
            name: acc.name || `Account ${acc.id}`,
            currency: acc.currency || 'USD',
            status: acc.status,
            type: acc.type || 'UNKNOWN',
            userRole: acc.userRole || 'DIRECT_ACCESS',
            accessSource: acc.accessSource || 'unknown',
            canWrite: adAccountUsersOk ? writeCapableRoles.includes(acc.userRole || '') : true,
          }));
        
        console.log(`[sync_ad_accounts] Discovered ${allAccounts.length} accounts`);
        
        // Upsert all accounts to database
        const now = new Date().toISOString();
        const { error: upsertError } = await supabaseClient
          .from('linkedin_ad_accounts')
          .upsert(
            allAccounts.map(acc => ({
              user_id: user.id,
              account_id: acc.id,
              account_urn: acc.accountUrn,
              name: acc.name,
              status: acc.status,
              type: acc.type,
              currency: acc.currency,
              user_role: acc.userRole,
              can_write: acc.canWrite,
              last_synced_at: now,
            })),
            { onConflict: 'user_id,account_id' }
          );
        
        if (upsertError) {
          console.error('[sync_ad_accounts] Error upserting accounts:', upsertError);
        }
        
        // Check if user's default account still exists
        const { data: defaultAcc } = await supabaseClient
          .from('user_linked_accounts')
          .select('account_id')
          .eq('user_id', user.id)
          .eq('is_default', true)
          .single();
        
        const defaultStillExists = defaultAcc && 
          allAccounts.some(a => a.id === defaultAcc.account_id);
        
        if (!defaultStillExists && defaultAcc) {
          // Unset default if account no longer accessible
          await supabaseClient
            .from('user_linked_accounts')
            .update({ is_default: false })
            .eq('user_id', user.id)
            .eq('account_id', defaultAcc.account_id);
          
          console.log(`[sync_ad_accounts] Invalidated default account ${defaultAcc.account_id} - no longer accessible`);
        }
        
        return new Response(JSON.stringify({
          success: true,
          accounts: allAccounts,
          syncedAt: now,
          defaultInvalidated: !defaultStillExists && !!defaultAcc,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'bulk_search_titles': {
        // Bulk resolve job titles - accepts array of title strings, returns matched entities
        const { titles } = params;
        
        if (!titles || !Array.isArray(titles) || titles.length === 0) {
          return new Response(JSON.stringify({ 
            results: [],
            notFound: [],
            message: 'No titles provided'
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        
        // Limit to 50 titles per request
        const limitedTitles = titles.slice(0, 50);
        console.log(`[bulk_search_titles] Processing ${limitedTitles.length} titles`);
        
        const results: any[] = [];
        const notFound: string[] = [];
        
        // Process titles sequentially with small delay to avoid rate limiting
        for (const title of limitedTitles) {
          const trimmedTitle = title.trim();
          if (!trimmedTitle || trimmedTitle.length < 2) {
            notFound.push(title);
            continue;
          }
          
          try {
            const searchParams = new URLSearchParams({
              q: 'typeahead',
              facet: 'urn:li:adTargetingFacet:titles',
              query: trimmedTitle,
              count: '5', // Get top 5 matches for each
            });
            
            const searchUrl = `https://api.linkedin.com/rest/adTargetingEntities?${searchParams}`;
            const response = await fetch(searchUrl, {
              headers: { 
                'Authorization': `Bearer ${accessToken}`,
                'X-Restli-Protocol-Version': '2.0.0',
                'LinkedIn-Version': LINKEDIN_VERSION,
              },
            });
            
            if (response.ok) {
              const data = await response.json();
              const elements = data.elements || [];
              
              // Find best match (exact or closest)
              const lowerTitle = trimmedTitle.toLowerCase();
              let bestMatch = null;
              
              for (const el of elements) {
                const name = el.name?.localized?.en_US || 
                             el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
                             el.displayName || '';
                
                if (typeof name === 'string' && name.toLowerCase() === lowerTitle) {
                  bestMatch = el;
                  break;
                }
              }
              
              // If no exact match, use first result
              if (!bestMatch && elements.length > 0) {
                bestMatch = elements[0];
              }
              
              if (bestMatch) {
                const urn = bestMatch.urn || bestMatch.entity || '';
                const name = bestMatch.name?.localized?.en_US || 
                             bestMatch.name?.localized?.[Object.keys(bestMatch.name?.localized || {})[0]] ||
                             bestMatch.displayName || trimmedTitle;
                
                let id = '';
                const titleMatch = urn.match(/urn:li:title:(\d+)/);
                if (titleMatch) id = titleMatch[1];
                
                results.push({
                  id,
                  urn,
                  name: typeof name === 'string' ? name : String(name),
                  type: 'title',
                  targetable: true,
                  originalQuery: trimmedTitle,
                });
              } else {
                notFound.push(trimmedTitle);
              }
            } else {
              console.log(`[bulk_search_titles] Failed for "${trimmedTitle}": ${response.status}`);
              notFound.push(trimmedTitle);
            }
          } catch (err) {
            console.log(`[bulk_search_titles] Error for "${trimmedTitle}":`, err);
            notFound.push(trimmedTitle);
          }
          
          // Small delay between requests
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        
        console.log(`[bulk_search_titles] Done: ${results.length} matched, ${notFound.length} not found`);
        
        return new Response(JSON.stringify({ 
          results,
          notFound,
          count: results.length
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_title_suggestions': {
        const { titleNames, excludeUrns: excludeTitleUrns } = params || {};

        if (!titleNames || !Array.isArray(titleNames) || titleNames.length === 0) {
          return new Response(JSON.stringify({ suggestions: [] }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const excludeTitleSet = new Set<string>(excludeTitleUrns || []);
        const titleSuggestionMap = new Map<string, any>();

        // Build queries: full title + first word for broader results
        const titleQueries = new Set<string>();
        for (const titleName of titleNames.slice(0, 3)) {
          const trimmed = titleName.trim();
          if (!trimmed || trimmed.length < 2) continue;
          titleQueries.add(trimmed);
          const firstWord = trimmed.split(/\s+/)[0];
          if (firstWord.length >= 3 && firstWord !== trimmed) titleQueries.add(firstWord);
        }

        for (const query of titleQueries) {
          try {
            const searchParams = new URLSearchParams({
              q: 'typeahead',
              facet: 'urn:li:adTargetingFacet:titles',
              query,
              count: '20',
            });

            const response = await fetch(
              `https://api.linkedin.com/rest/adTargetingEntities?${searchParams}`,
              {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'X-Restli-Protocol-Version': '2.0.0',
                  'LinkedIn-Version': LINKEDIN_VERSION,
                },
              }
            );

            if (response.ok) {
              const data = await response.json();
              console.log(`[get_title_suggestions] query="${query}" returned ${data.elements?.length || 0} elements`);
              for (const el of (data.elements || [])) {
                const urn = el.urn || el.entity || '';
                if (!urn || titleSuggestionMap.has(urn)) continue;
                const name = el.name?.localized?.en_US ||
                             el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
                             el.displayName ||
                             (typeof el.name === 'string' ? el.name : '') || '';
                if (!name) continue;
                let id = '';
                const titleMatch = urn.match(/urn:li:title:(\d+)/);
                if (titleMatch) id = titleMatch[1];
                titleSuggestionMap.set(urn, {
                  id,
                  urn,
                  name: typeof name === 'string' ? name : String(name),
                  type: 'title',
                  targetable: true,
                  excluded: excludeTitleSet.has(urn),
                });
              }
            }
          } catch (err) {
            console.log(`[get_title_suggestions] Error for "${query}":`, err);
          }

          await new Promise(resolve => setTimeout(resolve, 50));
        }

        const titleSuggestions = Array.from(titleSuggestionMap.values())
          .filter(s => !s.excluded)
          .map(({ excluded: _excluded, ...s }) => s)
          .slice(0, 20);
        console.log(`[get_title_suggestions] Returning ${titleSuggestions.length} suggestions for ${titleNames.length} seed titles`);

        return new Response(JSON.stringify({ suggestions: titleSuggestions }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'bulk_search_skills': {
        const { skills } = params;

        if (!skills || !Array.isArray(skills) || skills.length === 0) {
          return new Response(JSON.stringify({
            results: [],
            notFound: [],
            message: 'No skills provided'
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        const limitedSkills = skills.slice(0, 50);
        console.log(`[bulk_search_skills] Processing ${limitedSkills.length} skills`);

        const results: any[] = [];
        const notFound: string[] = [];

        for (const skill of limitedSkills) {
          const trimmedSkill = skill.trim();
          if (!trimmedSkill || trimmedSkill.length < 2) {
            notFound.push(skill);
            continue;
          }

          try {
            const searchParams = new URLSearchParams({
              q: 'typeahead',
              facet: 'urn:li:adTargetingFacet:skills',
              query: trimmedSkill,
              count: '5',
            });

            const searchUrl = `https://api.linkedin.com/rest/adTargetingEntities?${searchParams}`;
            const response = await fetch(searchUrl, {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'X-Restli-Protocol-Version': '2.0.0',
                'LinkedIn-Version': LINKEDIN_VERSION,
              },
            });

            if (response.ok) {
              const data = await response.json();
              const elements = data.elements || [];

              const lowerSkill = trimmedSkill.toLowerCase();
              let bestMatch = null;

              for (const el of elements) {
                const name = el.name?.localized?.en_US ||
                             el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
                             el.displayName || '';
                if (typeof name === 'string' && name.toLowerCase() === lowerSkill) {
                  bestMatch = el;
                  break;
                }
              }

              if (!bestMatch && elements.length > 0) bestMatch = elements[0];

              if (bestMatch) {
                const urn = bestMatch.urn || bestMatch.entity || '';
                const name = bestMatch.name?.localized?.en_US ||
                             bestMatch.name?.localized?.[Object.keys(bestMatch.name?.localized || {})[0]] ||
                             bestMatch.displayName || trimmedSkill;
                let id = '';
                const skillMatch = urn.match(/urn:li:skill:(\d+)/);
                if (skillMatch) id = skillMatch[1];

                results.push({
                  id,
                  urn,
                  name: typeof name === 'string' ? name : String(name),
                  type: 'skill',
                  targetable: true,
                  originalQuery: trimmedSkill,
                });
              } else {
                notFound.push(trimmedSkill);
              }
            } else {
              console.log(`[bulk_search_skills] Failed for "${trimmedSkill}": ${response.status}`);
              notFound.push(trimmedSkill);
            }
          } catch (err) {
            console.log(`[bulk_search_skills] Error for "${trimmedSkill}":`, err);
            notFound.push(trimmedSkill);
          }

          await new Promise(resolve => setTimeout(resolve, 100));
        }

        console.log(`[bulk_search_skills] Done: ${results.length} matched, ${notFound.length} not found`);

        return new Response(JSON.stringify({
          results,
          notFound,
          count: results.length
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'get_skill_suggestions': {
        const { skillNames, excludeUrns } = params || {};

        if (!skillNames || !Array.isArray(skillNames) || skillNames.length === 0) {
          return new Response(JSON.stringify({ suggestions: [] }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const excludeSet = new Set<string>(excludeUrns || []);
        const suggestionMap = new Map<string, any>();

        // Build a deduplicated set of queries: for each skill, use the full name
        // AND the first word (e.g. "Okta Identity Cloud" → also search "Okta")
        // This casts a wider net when the full name returns only exact matches.
        const queries = new Set<string>();
        for (const skillName of skillNames.slice(0, 3)) {
          const trimmed = skillName.trim();
          if (!trimmed || trimmed.length < 2) continue;
          queries.add(trimmed);
          const firstWord = trimmed.split(/\s+/)[0];
          if (firstWord.length >= 3 && firstWord !== trimmed) queries.add(firstWord);
        }

        for (const query of queries) {
          try {
            const searchParams = new URLSearchParams({
              q: 'typeahead',
              facet: 'urn:li:adTargetingFacet:skills',
              query,
              count: '20',
            });

            const response = await fetch(
              `https://api.linkedin.com/rest/adTargetingEntities?${searchParams}`,
              {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'X-Restli-Protocol-Version': '2.0.0',
                  'LinkedIn-Version': LINKEDIN_VERSION,
                },
              }
            );

            if (response.ok) {
              const data = await response.json();
              console.log(`[get_skill_suggestions] query="${query}" returned ${data.elements?.length || 0} elements`);
              for (const el of (data.elements || [])) {
                const urn = el.urn || el.entity || '';
                if (!urn || suggestionMap.has(urn)) continue;
                const name = el.name?.localized?.en_US ||
                             el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
                             el.displayName ||
                             (typeof el.name === 'string' ? el.name : '') || '';
                if (!name) continue;
                let id = '';
                const skillMatch = urn.match(/urn:li:skill:(\d+)/);
                if (skillMatch) id = skillMatch[1];
                suggestionMap.set(urn, {
                  id,
                  urn,
                  name: typeof name === 'string' ? name : String(name),
                  type: 'skill',
                  targetable: true,
                  excluded: excludeSet.has(urn),
                });
              }
            }
          } catch (err) {
            console.log(`[get_skill_suggestions] Error for "${query}":`, err);
          }

          await new Promise(resolve => setTimeout(resolve, 50));
        }

        // Return all results; frontend filters out already-selected ones
        const suggestions = Array.from(suggestionMap.values())
          .filter(s => !s.excluded)
          .map(({ excluded: _excluded, ...s }) => s)
          .slice(0, 20);
        console.log(`[get_skill_suggestions] Returning ${suggestions.length} suggestions for ${skillNames.length} seed skills`);

        return new Response(JSON.stringify({ suggestions }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_skills_for_titles': {
        // Derive skill suggestions from job title names.
        // LinkedIn has no direct cross-facet API, so we extract functional keywords
        // from titles (skipping common title stop words) and run skills typeahead.
        const { titleNames, excludeUrns: stExcludeUrns = [] } = params || {};

        if (!titleNames || !Array.isArray(titleNames) || titleNames.length === 0) {
          return new Response(JSON.stringify({ suggestions: [] }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        // Stop words: common title qualifiers that don't map to skills
        const titleStopWords = new Set([
          'chief', 'vice', 'vp', 'president', 'director', 'manager', 'head',
          'lead', 'senior', 'junior', 'associate', 'assistant', 'officer',
          'executive', 'global', 'regional', 'national', 'principal', 'staff',
          'the', 'of', 'and', 'for', 'in', 'at', 'to', 'a', 'an', 'de',
          'general', 'group', 'corporate', 'enterprise', 'business', 'strategic',
        ]);

        const stExcludeSet = new Set<string>(stExcludeUrns);
        const stSuggestionMap = new Map<string, any>();
        const stQueries = new Set<string>();

        for (const titleName of titleNames.slice(0, 5)) {
          const words = titleName.toLowerCase().split(/[\s\-&/,]+/);
          for (const word of words) {
            const cleaned = word.replace(/[^a-z]/g, '');
            if (cleaned.length >= 4 && !titleStopWords.has(cleaned)) {
              stQueries.add(cleaned.charAt(0).toUpperCase() + cleaned.slice(1)); // capitalize
            }
          }
        }

        console.log(`[get_skills_for_titles] titles=${titleNames.length} → queries: ${JSON.stringify([...stQueries])}`);

        for (const query of stQueries) {
          try {
            const sp = new URLSearchParams({ q: 'typeahead', facet: 'urn:li:adTargetingFacet:skills', query, count: '15' });
            const resp = await fetch(`https://api.linkedin.com/rest/adTargetingEntities?${sp}`, {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'X-Restli-Protocol-Version': '2.0.0',
                'LinkedIn-Version': LINKEDIN_VERSION,
              },
            });
            if (resp.ok) {
              const d = await resp.json();
              for (const el of (d.elements || [])) {
                const urn = el.urn || el.entity || '';
                if (!urn || stSuggestionMap.has(urn)) continue;
                const name = el.name?.localized?.en_US ||
                             el.name?.localized?.[Object.keys(el.name?.localized || {})[0]] ||
                             el.displayName ||
                             (typeof el.name === 'string' ? el.name : '') || '';
                if (!name) continue;
                const skillMatch = urn.match(/urn:li:skill:(\d+)/);
                stSuggestionMap.set(urn, {
                  id: skillMatch ? skillMatch[1] : '',
                  urn,
                  name: typeof name === 'string' ? name : String(name),
                  type: 'skill',
                  targetable: true,
                  excluded: stExcludeSet.has(urn),
                });
              }
            }
          } catch (err) {
            console.log(`[get_skills_for_titles] Error for "${query}":`, err);
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }

        const stSuggestions = Array.from(stSuggestionMap.values())
          .filter(s => !s.excluded)
          .map(({ excluded: _, ...s }) => s)
          .slice(0, 20);

        console.log(`[get_skills_for_titles] Returning ${stSuggestions.length} skill suggestions`);
        return new Response(JSON.stringify({ suggestions: stSuggestions }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_audience_count': {
        // LinkedIn Audience Counts API - estimate reach for targeting criteria
        // Docs: https://learn.microsoft.com/en-us/linkedin/marketing/integrations/ads/advertising-targeting/audience-counts
        const { titleUrns = [], skillUrns = [], locationUrns = [], staffCountRangeUrns = [], industryUrns = [], seniorityUrns = [], excludeTitleUrns = [] } = params;

        if (titleUrns.length === 0 && skillUrns.length === 0 && locationUrns.length === 0 && staffCountRangeUrns.length === 0 && industryUrns.length === 0 && seniorityUrns.length === 0) {
          return new Response(JSON.stringify({ total: 0, active: 0 }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        // URL-encode URN colons per Restli 2.0 requirement
        const e = (urn: string) => urn.replace(/:/g, '%3A');

        const facets: string[] = [];
        if (titleUrns.length > 0) {
          const facetKey = e('urn:li:adTargetingFacet:titles');
          const titleList = titleUrns.map((u: string) => e(u)).join(',');
          facets.push(`(or:(${facetKey}:List(${titleList})))`);
        }
        if (skillUrns.length > 0) {
          const facetKey = e('urn:li:adTargetingFacet:skills');
          const skillList = skillUrns.map((u: string) => e(u)).join(',');
          facets.push(`(or:(${facetKey}:List(${skillList})))`);
        }
        if (locationUrns.length > 0) {
          const facetKey = e('urn:li:adTargetingFacet:locations');
          const locationList = locationUrns.map((u: string) => e(u)).join(',');
          facets.push(`(or:(${facetKey}:List(${locationList})))`);
        }
        for (const [facetName, urns] of [['staffCountRanges', staffCountRangeUrns], ['industries', industryUrns], ['seniorities', seniorityUrns]] as [string, string[]][]) {
          if (urns.length > 0) {
            const facetKey = e(`urn:li:adTargetingFacet:${facetName}`);
            facets.push(`(or:(${facetKey}:List(${urns.map((u: string) => e(u)).join(',')})))`);
          }
        }

        const includePart = `include:(and:List(${facets.join(',')}))`;
        const targetingCriteria = excludeTitleUrns.length > 0
          ? `(${includePart},exclude:(or:(${e('urn:li:adTargetingFacet:titles')}:List(${excludeTitleUrns.map((u: string) => e(u)).join(',')}))))`
          : `(${includePart})`;
        const url = `https://api.linkedin.com/rest/audienceCounts?q=targetingCriteriaV2&targetingCriteria=${targetingCriteria}`;

        console.log(`[get_audience_count] titles=${titleUrns.length} skills=${skillUrns.length} locations=${locationUrns.length} staffCountRanges=${staffCountRangeUrns.length} industries=${industryUrns.length} seniorities=${seniorityUrns.length} excludeTitles=${excludeTitleUrns.length}`);
        const acResponse = await fetch(url, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'X-Restli-Protocol-Version': '2.0.0',
            'LinkedIn-Version': LINKEDIN_VERSION,
          }
        });

        if (!acResponse.ok) {
          const errText = await acResponse.text();
          console.error(`[get_audience_count] API error ${acResponse.status}: ${errText}`);
          return new Response(JSON.stringify({ error: `API error ${acResponse.status}`, detail: errText, total: 0, active: 0 }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const acData = await acResponse.json();
        const element = acData.elements?.[0];
        console.log(`[get_audience_count] total=${element?.total} active=${element?.active}`);

        return new Response(JSON.stringify({
          total: element?.total ?? 0,
          active: element?.active ?? 0,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      // Read a campaign's current targeting and return it as named entities
      // (titles / skills / companies / industries, split into include + exclude)
      // so the UI can seed an Audience Template from an existing campaign.
      case 'get_campaign_targeting_entities': {
        const { campaignId } = params || {};
        if (!campaignId) {
          return new Response(JSON.stringify({ error: 'campaignId is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const liHeaders = {
          'Authorization': `Bearer ${accessToken}`,
          'X-Restli-Protocol-Version': '2.0.0',
          'LinkedIn-Version': LINKEDIN_VERSION,
        };

        const campResp = await fetch(
          `https://api.linkedin.com/v2/adCampaignsV2/${campaignId}?fields=id,name,targetingCriteria`,
          { headers: liHeaders }
        );
        if (!campResp.ok) {
          const errText = await campResp.text();
          console.error(`[get_campaign_targeting_entities] campaign fetch ${campResp.status}: ${errText.slice(0, 300)}`);
          return new Response(JSON.stringify({ error: `Could not fetch campaign (${campResp.status})` }), {
            status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        const campJson = await campResp.json();
        const tc = campJson.targetingCriteria || {};

        // Legacy short names kept for the four original kinds so saved templates keep working.
        const LEGACY_KIND: Record<string, string> = {
          'urn:li:adTargetingFacet:titles': 'title',
          'urn:li:adTargetingFacet:skills': 'skill',
          'urn:li:adTargetingFacet:employers': 'company',
          'urn:li:adTargetingFacet:industries': 'industry',
        };
        const kindOf = (facet: string) => LEGACY_KIND[facet] || (facet.split(':').pop() || facet);

        type Row = { urn: string; facet: string };
        const collect = (orMap: any, out: Map<string, Row>) => {
          if (!orMap) return;
          for (const [facet, values] of Object.entries(orMap)) {
            if (!Array.isArray(values)) continue;
            for (const v of values as string[]) if (typeof v === 'string') out.set(v, { urn: v, facet });
          }
        };

        const includeMap = new Map<string, Row>();
        const excludeMap = new Map<string, Row>();
        for (const clause of (tc?.include?.and || [])) collect(clause?.or, includeMap);
        collect(tc?.exclude?.or, excludeMap);

        const allRows = [...new Map([...includeMap, ...excludeMap]).values()];
        const allUrns = allRows.map((r) => r.urn);
        const names = new Map<string, string>();

        // 1) Titles via standardizedTitles batch
        const titleIds = allRows
          .filter((r) => r.facet === 'urn:li:adTargetingFacet:titles')
          .map((r) => r.urn.split(':').pop() as string);
        for (let i = 0; i < titleIds.length; i += 50) {
          const batch = titleIds.slice(i, i + 50);
          try {
            const r = await fetch(
              `https://api.linkedin.com/v2/standardizedTitles?ids=List(${batch.join(',')})`,
              { headers: { 'Authorization': `Bearer ${accessToken}`, 'X-Restli-Protocol-Version': '2.0.0' } }
            );
            if (!r.ok) continue;
            const d = await r.json();
            for (const [id, info] of Object.entries(d.results || {})) {
              const i2 = info as any;
              const nm = i2?.name?.localized?.en_US || i2?.name?.preferredLocale?.name;
              if (nm) names.set(`urn:li:title:${id}`, nm);
            }
          } catch (e) {
            console.error('[get_campaign_targeting_entities] title resolve error:', e);
          }
        }

        // 2) Everything else via adTargetingEntities batch-by-urn
        const remaining = allUrns.filter((u) => !names.has(u));
        for (let i = 0; i < remaining.length; i += 30) {
          const batch = remaining.slice(i, i + 30);
          try {
            const listParam = batch.map((u) => encodeURIComponent(u)).join(',');
            const r = await fetch(
              `https://api.linkedin.com/rest/adTargetingEntities?q=urns&urns=List(${listParam})`,
              { headers: liHeaders }
            );
            if (!r.ok) continue;
            const d = await r.json();
            for (const el of (d.elements || [])) {
              const urn = el?.urn || el?.facetUrn;
              const nm = el?.name || el?.localizedName;
              if (urn && nm) names.set(urn, nm);
            }
          } catch (e) {
            console.error('[get_campaign_targeting_entities] entity resolve error:', e);
          }
        }

        // 3) Enumerable facets (seniorities, company size, revenue, functions, degrees…)
        //    don't resolve through q=urns — pull the facet's full value list and map by urn.
        const stillMissing = allRows.filter((r) => !names.has(r.urn));
        const missingFacets = [...new Set(stillMissing.map((r) => r.facet))];
        for (const facet of missingFacets) {
          try {
            const r = await fetch(
              `https://api.linkedin.com/rest/adTargetingEntities?q=adTargetingFacet&facet=${encodeURIComponent(facet)}&count=1000`,
              { headers: liHeaders }
            );
            if (!r.ok) continue;
            const d = await r.json();
            for (const el of (d.elements || [])) {
              const urn = el?.urn || el?.facetUrn;
              const nm = el?.name || el?.localizedName;
              if (urn && nm && !names.has(urn)) names.set(urn, nm);
            }
          } catch (e) {
            console.error('[get_campaign_targeting_entities] facet list resolve error:', facet, e);
          }
        }

        const toEntities = (m: Map<string, Row>) =>
          [...m.values()].map(({ urn, facet }) => ({
            id: urn.split(':').pop() as string,
            urn,
            facet,
            name: names.get(urn) || urn.split(':').pop() as string,
            type: kindOf(facet),
            targetable: true,
          }));

        return new Response(JSON.stringify({
          campaignId: String(campaignId),
          campaignName: campJson.name || null,
          include: toEntities(includeMap),
          exclude: toEntities(excludeMap),
          facets: [...new Set(allRows.map((r) => r.facet))],
          unresolved: allUrns.filter((u) => !names.has(u)).length,
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      // Generic targeting-entity search across ANY LinkedIn facet.
      // Typeahead facets use q=typeahead; enumerable ones (seniority, company size,
      // revenue, function, degrees, matched-audience lists…) return their full value set.
      case 'search_targeting_entities': {
        const { facet, query } = params || {};
        if (!facet || typeof facet !== 'string') {
          return new Response(JSON.stringify({ error: 'facet is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const liHeaders = {
          'Authorization': `Bearer ${accessToken}`,
          'X-Restli-Protocol-Version': '2.0.0',
          'LinkedIn-Version': LINKEDIN_VERSION,
        };

        const TYPEAHEAD = new Set([
          'urn:li:adTargetingFacet:titles',
          'urn:li:adTargetingFacet:skills',
          'urn:li:adTargetingFacet:employers',
          'urn:li:adTargetingFacet:industries',
          'urn:li:adTargetingFacet:schools',
          'urn:li:adTargetingFacet:fieldsOfStudy',
          'urn:li:adTargetingFacet:degrees',
          'urn:li:adTargetingFacet:groups',
          'urn:li:adTargetingFacet:followedCompanies',
          'urn:li:adTargetingFacet:memberBehaviors',
          'urn:li:adTargetingFacet:interests',
          'urn:li:adTargetingFacet:locations',
          'urn:li:adTargetingFacet:profileLocations',
          'urn:li:adTargetingFacet:interfaceLocales',
          'urn:li:adTargetingFacet:employersPast',
          'urn:li:adTargetingFacet:employersAll',
          'urn:li:adTargetingFacet:titlesPast',
          'urn:li:adTargetingFacet:titlesAll',
          'urn:li:adTargetingFacet:jobTitles',
        ]);

        const q = typeof query === 'string' ? query.trim() : '';
        const useTypeahead = TYPEAHEAD.has(facet) && q.length >= 2;

        const url = useTypeahead
          ? `https://api.linkedin.com/rest/adTargetingEntities?q=typeahead&facet=${encodeURIComponent(facet)}&query=${encodeURIComponent(q)}&count=50`
          : `https://api.linkedin.com/rest/adTargetingEntities?q=adTargetingFacet&facet=${encodeURIComponent(facet)}&count=1000`;

        const r = await fetch(url, { headers: liHeaders });
        if (!r.ok) {
          const t = await r.text();
          console.error(`[search_targeting_entities] ${facet} ${r.status}: ${t.slice(0, 300)}`);
          return new Response(JSON.stringify({
            entities: [],
            error: `LinkedIn returned ${r.status} for ${facet.split(':').pop()}`,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const d = await r.json();
        let entities = (d.elements || [])
          .map((el: any) => {
            const urn = el?.urn || el?.facetUrn;
            const name = el?.name || el?.localizedName || (urn ? String(urn).split(':').pop() : '');
            return urn ? { id: String(urn).split(':').pop(), urn, facet, name, targetable: el?.targetable !== false } : null;
          })
          .filter(Boolean);

        if (!useTypeahead && q.length) {
          const needle = q.toLowerCase();
          entities = entities.filter((e: any) => String(e.name).toLowerCase().includes(needle));
        }

        return new Response(JSON.stringify({ facet, entities: entities.slice(0, 300) }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }



      case 'preflight_campaign_targeting':
      case 'update_campaign_targeting': {
        // Support both single campaignId and array of campaignIds
        // NOTE: accountId is no longer required - derived from campaign
        let { campaignId, campaignIds, titleUrns, skillUrns, companyUrns, industryUrns, mode } = params;
        // Generic facet map: { "urn:li:adTargetingFacet:seniorities": ["urn:li:seniority:7", ...] }
        // Any LinkedIn facet can be pushed through this — the four legacy params are just shortcuts.
        const genericFacets: Record<string, string[]> = (params?.facets && typeof params.facets === 'object')
          ? params.facets as Record<string, string[]>
          : {};
        const isTitleRemoval = mode === 'remove';
        if (isTitleRemoval) {
          const titlesFacet = 'urn:li:adTargetingFacet:titles';
          const hasNonTitleValues = Boolean(
            skillUrns?.length || companyUrns?.length || industryUrns?.length ||
            Object.entries(genericFacets).some(([facet, urns]) => facet !== titlesFacet && Array.isArray(urns) && urns.length)
          );
          const hasTitleValues = Boolean(titleUrns?.length || genericFacets[titlesFacet]?.length);
          if (hasNonTitleValues || !hasTitleValues) {
            return new Response(JSON.stringify({
              success: false,
              message: 'Remove mode accepts job titles only. Select at least one title and no other targeting types.',
            }), {
              status: 400,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
        }

        // Read-only capacity check: same merge math, no write to LinkedIn.
        const isPreflight = action === 'preflight_campaign_targeting';
        // "Fill to the limit instead of skipping" — trim additions to what fits.
        const fillToLimit = params?.fillToLimit === true;
        // LinkedIn hard-caps each targeting facet at 100 values per campaign.
        const MAX_FACET_VALUES = 100;
        // Dedupe URNs — LinkedIn rejects targeting facets with duplicate values (INVALID_VALUE_DUPLICATE_EXIST)
        if (Array.isArray(titleUrns)) titleUrns = Array.from(new Set(titleUrns));
        if (Array.isArray(skillUrns)) skillUrns = Array.from(new Set(skillUrns));
        if (Array.isArray(companyUrns)) companyUrns = Array.from(new Set(companyUrns));
        if (Array.isArray(industryUrns)) industryUrns = Array.from(new Set(industryUrns));

        
        // Normalize to array
        const idsToUpdate: string[] = campaignIds && Array.isArray(campaignIds) 
          ? campaignIds 
          : (campaignId ? [campaignId] : []);
        
        if (idsToUpdate.length === 0) {
          return new Response(JSON.stringify({ 
            success: false, 
            message: 'Campaign ID(s) are required' 
          }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        console.log(`[update_campaign_targeting] Updating ${idsToUpdate.length} campaigns, Mode: ${mode}`);
        console.log(`[update_campaign_targeting] Titles: ${titleUrns?.length || 0}, Skills: ${skillUrns?.length || 0}`);
        
        // The LinkedIn access token is the authorization for this operation.
        // Resolve account roles directly from LinkedIn so reconnecting there is
        // sufficient and a separate app session is not required.
        const accountRoles = new Map<string, string>();
        try {
          const rolesResponse = await fetch(
            'https://api.linkedin.com/rest/adAccountUsers?q=authenticatedUser',
            {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'LinkedIn-Version': LINKEDIN_VERSION,
                'X-Restli-Protocol-Version': '2.0.0',
              },
            }
          );
          if (rolesResponse.ok) {
            const rolesData = await rolesResponse.json();
            for (const entry of (rolesData?.elements || [])) {
              const roleAccountId = String(entry?.account || '').split(':').pop();
              if (roleAccountId) accountRoles.set(roleAccountId, entry?.role || 'DIRECT_ACCESS');
            }
          }
        } catch (roleError) {
          console.warn('[update_campaign_targeting] Could not resolve account roles:', roleError);
        }
        
        type FacetStat = { facet: string; existing: number; requested: number; willAdd: number; total: number; room: number; overLimit: boolean; dropped: number; willRemove?: number; notIncluded?: number };
        type TargetingRemoval = { facet: string; removed: string[]; notIncluded: string[] };
        const results: { campaignId: string; success: boolean; message: string; errorCode?: string; accountId?: string; facets?: FacetStat[]; moves?: TargetingMove[]; removals?: TargetingRemoval[]; rejectedFacets?: string[] }[] = [];
        
        for (const currentCampaignId of idsToUpdate) {
          try {
            // Step 1: Fetch campaign to get targeting AND derive account
            let existingTargeting: any = null;
            let campaignAccountUrn: string | null = null;
            
            const campaignUrl = `https://api.linkedin.com/v2/adCampaignsV2/${currentCampaignId}`;
            const campaignResponse = await fetch(campaignUrl, {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'X-Restli-Protocol-Version': '2.0.0',
                'LinkedIn-Version': LINKEDIN_VERSION,
              }
            });
            
            if (campaignResponse.ok) {
              const campaignData = await campaignResponse.json();
              existingTargeting = campaignData.targetingCriteria || {};
              
              // Extract account URN from campaign (commonly: account or accountUrn field)
              campaignAccountUrn = campaignData.account || campaignData.accountUrn || null;
              console.log(`[update_campaign_targeting] Campaign ${currentCampaignId} belongs to account: ${campaignAccountUrn}`);
            } else {
              const errText = await campaignResponse.text();
              console.error(`[update_campaign_targeting] Failed to fetch campaign ${currentCampaignId}: ${campaignResponse.status}`, errText);
              results.push({
                campaignId: currentCampaignId,
                success: false,
                message: `Could not fetch campaign: ${campaignResponse.status}`,
                errorCode: 'CAMPAIGN_FETCH_FAILED'
              });
              continue;
            }
            
            // Step 2: Derive accountId from URN
            const derivedAccountId = campaignAccountUrn?.split(':').pop() || null;
            
            if (!derivedAccountId) {
              console.error(`[update_campaign_targeting] Missing account URN on campaign ${currentCampaignId}`);
              results.push({
                campaignId: currentCampaignId,
                success: false,
                message: 'Could not determine ad account for this campaign.',
                errorCode: 'ACCOUNT_NOT_FOUND_ON_CAMPAIGN'
              });
              continue;
            }
            
            // Step 3: Gate on the role reported by LinkedIn. If role discovery is
            // unavailable, let LinkedIn's campaign PATCH make the final decision.
            const userRole = accountRoles.get(derivedAccountId) || 'DIRECT_ACCESS';
            const writeCapableRoles = ['ACCOUNT_MANAGER', 'CAMPAIGN_MANAGER', 'CREATIVE_MANAGER'];
            if (userRole !== 'DIRECT_ACCESS' && !writeCapableRoles.includes(userRole)) {
              console.log(`[update_campaign_targeting] User lacks write permission on account ${derivedAccountId} (role: ${userRole})`);
              results.push({
                campaignId: currentCampaignId,
                success: false,
                message: `You don't have a write-capable role on this ad account (role: ${userRole}). Needs Account/Campaign Manager.`,
                errorCode: 'ROLE_INSUFFICIENT',
                accountId: derivedAccountId
              });
              continue;
            }
            
            // Step 4: Build targeting criteria

            const FACET_TITLES = 'urn:li:adTargetingFacet:titles';
            const FACET_SKILLS = 'urn:li:adTargetingFacet:skills';
            const FACET_EMPLOYERS = 'urn:li:adTargetingFacet:employers';
            const FACET_INDUSTRIES = 'urn:li:adTargetingFacet:industries';

            const mergedFacets = new Map<string, string[]>();
            const addFacet = (facet: string, urns: unknown) => {
              if (!facet || !Array.isArray(urns) || !urns.length) return;
              const clean = Array.from(new Set(urns.filter((u) => typeof u === 'string'))) as string[];
              if (!clean.length) return;
              const prev = mergedFacets.get(facet) || [];
              mergedFacets.set(facet, Array.from(new Set([...prev, ...clean])));
            };
            addFacet(FACET_TITLES, titleUrns);
            addFacet(FACET_SKILLS, skillUrns);
            addFacet(FACET_EMPLOYERS, companyUrns);
            addFacet(FACET_INDUSTRIES, industryUrns);
            for (const [facet, urns] of Object.entries(genericFacets)) addFacet(facet, urns);

            const facetPayload: Array<[string, string[]]> = [...mergedFacets.entries()];

            // Removal is deliberately not an include/exclude conflict move: selected titles
            // leave inclusions, absent titles are reported, and exclusions stay byte-for-byte intact.
            const removalsFor = (payload: Array<[string, string[]]>): TargetingRemoval[] => {
              if (mode !== 'remove') return [];
              const clauses: any[] = existingTargeting?.include?.and || [];
              return payload.map(([facet, urns]) => {
                const included = new Set<string>();
                for (const clause of clauses) {
                  const values = clause?.or?.[facet];
                  if (Array.isArray(values)) for (const value of values) included.add(value);
                }
                const requested = Array.from(new Set(urns));
                return {
                  facet,
                  removed: requested.filter((urn) => included.has(urn)),
                  notIncluded: requested.filter((urn) => !included.has(urn)),
                };
              });
            };

            // Step 5a: Capacity check — LinkedIn caps each facet at 100 values per campaign.
            // Compute the merged size BEFORE touching LinkedIn so we can report or trim.
            const facetStats: FacetStat[] = [];
            let campaignOverLimit = false;

            for (const entry of facetPayload) {
              const [facet, urns] = entry;
              let existingValues: string[] = [];

              if (mode === 'remove') {
                const included = new Set<string>();
                for (const clause of (existingTargeting?.include?.and || [])) {
                  const values = clause?.or?.[facet];
                  if (Array.isArray(values)) for (const value of values) included.add(value);
                }
                const requested = Array.from(new Set(urns));
                const willRemove = requested.filter((urn) => included.has(urn)).length;
                facetStats.push({
                  facet,
                  existing: included.size,
                  requested: requested.length,
                  willAdd: 0,
                  total: included.size - willRemove,
                  room: MAX_FACET_VALUES - included.size + willRemove,
                  overLimit: false,
                  dropped: 0,
                  willRemove,
                  notIncluded: requested.length - willRemove,
                });
                continue;
              }

              if (mode === 'exclude') {
                existingValues = (existingTargeting?.exclude?.or || {})[facet] || [];
              } else if (mode === 'replace_exclude') {
                // Audience templates are authoritative for the facets they contain.
                // Replacing exclusions must not count the campaign's old values.
                existingValues = [];
              } else if (mode !== 'replace') {
                // Append: the destination is whichever include clause already holds this facet.
                const clauses: any[] = existingTargeting?.include?.and || [];
                const holder = clauses.find((c: any) => c?.or && Array.isArray(c.or[facet]));
                existingValues = holder ? holder.or[facet] : [];
              }
              // Replace mode overwrites the facet, so existing values don't count.

              const existingSet = new Set(existingValues);
              const netNew = urns.filter((u) => !existingSet.has(u));
              const room = Math.max(0, MAX_FACET_VALUES - existingSet.size);
              const total = existingSet.size + netNew.length;
              const overLimit = total > MAX_FACET_VALUES;
              let dropped = 0;

              if (overLimit && fillToLimit) {
                const kept = netNew.slice(0, room);
                dropped = netNew.length - kept.length;
                // Keep already-present values (harmless) plus only what fits.
                entry[1] = [...urns.filter((u) => existingSet.has(u)), ...kept];
              } else if (overLimit) {
                campaignOverLimit = true;
              }

              facetStats.push({
                facet,
                existing: existingSet.size,
                requested: urns.length,
                willAdd: netNew.length,
                total,
                room,
                overLimit,
                dropped,
              });
            }

            const facetLabel = (f: string) => f.split(':').pop() || f;

            if (campaignOverLimit && !isPreflight) {
              const offenders = facetStats.filter((s) => s.overLimit);
              results.push({
                campaignId: currentCampaignId,
                success: false,
                errorCode: 'FACET_LIMIT_EXCEEDED',
                accountId: derivedAccountId,
                facets: facetStats,
                message: offenders
                  .map((s) => `Would exceed LinkedIn's ${MAX_FACET_VALUES}-value limit for ${facetLabel(s.facet)} (currently ${s.existing}, adding ${s.willAdd} → ${s.total}). Room for ${s.room} more.`)
                  .join(' '),
              });
              continue;
            }

            // Build the criteria from an arbitrary subset of the requested facets, so a
            // LinkedIn rejection can be narrowed down to the exact offending facet.
            const buildBaseCriteria = (payload: Array<[string, string[]]>): any => {
              if (mode === 'remove') {
                const existingAndClauses: any[] = existingTargeting?.include?.and || [];
                const newAndClauses = existingAndClauses.map((clause: any) => {
                  if (!clause?.or) return clause;
                  const or = { ...clause.or };
                  for (const [facet, urns] of payload) {
                    const current = or[facet];
                    if (!Array.isArray(current)) continue;
                    const removing = new Set(urns);
                    const kept = current.filter((urn: string) => !removing.has(urn));
                    if (kept.length) or[facet] = kept;
                    else delete or[facet];
                  }
                  return { ...clause, or };
                }).filter((clause: any) => !clause?.or || Object.keys(clause.or).length > 0);

                return {
                  include: { ...(existingTargeting?.include || {}), and: newAndClauses },
                  exclude: { ...existingTargeting?.exclude, or: existingTargeting?.exclude?.or || {} }
                };
              }

              if (mode === 'exclude') {
                // EXCLUDE MODE — leave include untouched, merge into exclusion facets (single OR map).
                const existingExcludeOr: Record<string, string[]> = existingTargeting?.exclude?.or || {};
                const mergedOr: Record<string, string[]> = { ...existingExcludeOr };

                for (const [facet, urns] of payload) {
                  const current = Array.isArray(mergedOr[facet]) ? mergedOr[facet] : [];
                  mergedOr[facet] = Array.from(new Set([...current, ...urns]));
                }

                return {
                  include: existingTargeting?.include || { and: [] },
                  exclude: { or: mergedOr }
                };
              }

              if (mode === 'replace_exclude') {
                // AUDIENCE TEMPLATE EXCLUSION REPLACE — preserve exclusion facets not supplied
                // by this template, but make every supplied facet exactly match the template.
                const existingExcludeOr: Record<string, string[]> = existingTargeting?.exclude?.or || {};
                const replacedOr: Record<string, string[]> = { ...existingExcludeOr };

                for (const [facet, urns] of payload) {
                  replacedOr[facet] = urns;
                }

                return {
                  include: existingTargeting?.include || { and: [] },
                  exclude: { or: replacedOr }
                };
              }

              if (mode === 'replace') {
                // Preserve ALL existing facets except the ones we're explicitly replacing.
                const existingAndClauses: any[] = existingTargeting?.include?.and || [];
                const replacedFacets = payload.map(([facet]) => facet);

                const preservedClauses = existingAndClauses.filter((clause: any) => {
                  if (!clause.or) return true;
                  const facetKeys = Object.keys(clause.or);
                  return !facetKeys.some(key => replacedFacets.includes(key));
                });

                const newAndClauses = [...preservedClauses];
                for (const [facet, urns] of payload) {
                  newAndClauses.push({ or: { [facet]: urns } });
                }

                return {
                  include: { and: newAndClauses },
                  exclude: { ...existingTargeting?.exclude, or: existingTargeting?.exclude?.or || {} }
                };
              }

              // APPEND MODE — widen an existing facet (OR within the same facet) instead of
              // pushing a brand new AND clause, which would intersect and collapse the audience.
              const existingAndClauses: any[] = existingTargeting?.include?.and || [];
              const newAndClauses = existingAndClauses.map((clause: any) =>
                clause?.or ? { ...clause, or: { ...clause.or } } : clause
              );

              // LinkedIn stores uploaded company lists as an audience/segment facet, not as
              // `employers`. A newly selected company must be ORed into that same organization
              // clause; adding a separate employers clause would mean
              // "company list AND employer" and can collapse the audience below 300.
              const organizationFacets = new Set([FACET_EMPLOYERS, FACET_INDUSTRIES]);
              const isOrganizationClause = (clause: any) => {
                const facetKeys = Object.keys(clause?.or || {});
                return facetKeys.some((key) =>
                  organizationFacets.has(key) || /audience|segment|employer|industr/i.test(key)
                );
              };

              for (const [facet, urns] of payload) {
                const exactTarget = newAndClauses.find((clause: any) => clause?.or && Array.isArray(clause.or[facet]));
                const target = exactTarget || (
                  organizationFacets.has(facet)
                    ? newAndClauses.find(isOrganizationClause)
                    : undefined
                );
                if (target) {
                  const current = Array.isArray(target.or[facet]) ? target.or[facet] : [];
                  target.or[facet] = Array.from(new Set([...current, ...urns]));
                } else {
                  newAndClauses.push({ or: { [facet]: urns } });
                }
              }

              return {
                include: { and: newAndClauses },
                exclude: { ...existingTargeting?.exclude, or: existingTargeting?.exclude?.or || {} }
              };
            };
            // Including something that is excluded (or the reverse) moves it to the
            // requested side instead of conflicting; the move is reported per campaign.
            const conflictDirection: 'include' | 'exclude' = (mode === 'exclude' || mode === 'replace_exclude') ? 'exclude' : 'include';
            const buildCriteria = (payload: Array<[string, string[]]>): any => {
              const base = buildBaseCriteria(payload);
              return mode === 'remove' ? base : resolveTargetingConflicts(base, payload, conflictDirection).criteria;
            };
            const movesFor = (payload: Array<[string, string[]]>): TargetingMove[] =>
              mode === 'remove' ? [] : resolveTargetingConflicts(buildBaseCriteria(payload), payload, conflictDirection).moves;

            if (mode === 'remove' && !removalsFor(facetPayload).some((removal) => removal.removed.length > 0)) {
              results.push({
                campaignId: currentCampaignId,
                success: true,
                accountId: derivedAccountId,
                facets: facetStats,
                removals: removalsFor(facetPayload),
                message: 'None of the selected titles are included; no targeting changed.',
              });
              continue;
            }

            const compatibilityError = targetingCompatibilityError(buildCriteria(facetPayload));
            if (compatibilityError) {
              results.push({ campaignId: currentCampaignId, success: false,
                errorCode: 'INCOMPATIBLE_TARGETING_COMBINATION', accountId: derivedAccountId,
                facets: facetStats, message: compatibilityError });
              continue;
            }

            if (isPreflight) {
              const offenders = facetStats.filter((s) => s.overLimit);
              results.push({
                campaignId: currentCampaignId,
                success: offenders.length === 0,
                errorCode: offenders.length ? 'FACET_LIMIT_EXCEEDED' : undefined,
                accountId: derivedAccountId,
                facets: facetStats,
                moves: movesFor(facetPayload),
                removals: mode === 'remove' ? removalsFor(facetPayload) : undefined,
                message: offenders.length
                  ? offenders.map((s) => `${facetLabel(s.facet)}: ${s.existing} existing + ${s.willAdd} new = ${s.total} (max ${MAX_FACET_VALUES}, room for ${s.room})`).join('; ')
                  : mode === 'remove'
                    ? `Ready to remove ${removalsFor(facetPayload).reduce((sum, removal) => sum + removal.removed.length, 0)} included title(s); no exclusions will be added.`
                    : 'Fits within LinkedIn limits',
              });
              continue;
            }

            // Step 6: Perform PATCH update.
            // Use the versioned REST campaign endpoint — the legacy /v2/adCampaignsV2 route
            // rejects company (employers) exclusions with INVALID_VALUE_FOR_FIELD. Fall back
            // to v2 only if the REST route is unavailable for this campaign.
            const restUpdateUrl = derivedAccountId
              ? `https://api.linkedin.com/rest/adAccounts/${derivedAccountId}/adCampaigns/${currentCampaignId}`
              : '';
            const legacyUpdateUrl = `https://api.linkedin.com/v2/adCampaignsV2/${currentCampaignId}`;
            const sendPatch = async (url: string, criteria: any) => {
              const res = await fetch(url, {
                method: 'POST',
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'Content-Type': 'application/json',
                  'X-Restli-Method': 'partial_update',
                  'X-Restli-Protocol-Version': '2.0.0',
                  'LinkedIn-Version': LINKEDIN_VERSION,
                },
                body: JSON.stringify({ patch: { $set: { targetingCriteria: criteria } } })
              });
              if (res.ok) return { ok: true, status: res.status, text: '' };
              return { ok: false, status: res.status, text: await res.text() };
            };
            const applyCriteria = async (payload: Array<[string, string[]]>) => {
              const criteria = buildCriteria(payload);
              if (restUpdateUrl) {
                const res = await sendPatch(restUpdateUrl, criteria);
                if (res.ok || (res.status !== 404 && res.status !== 405)) return res;
              }
              return await sendPatch(legacyUpdateUrl, criteria);
            };

            let attempt = await applyCriteria(facetPayload);
            let appliedPayload: Array<[string, string[]]> = facetPayload;
            const rejectedFacets: string[] = [];

            // LinkedIn answers one unacceptable value with a 400 on the WHOLE criteria, so a
            // single bad company/industry silently kills the entire update. Narrow it down
            // facet by facet: apply everything LinkedIn accepts and name what it refused.
            if (!attempt.ok && attempt.status === 400 && facetPayload.length > 1 && facetPayload.length <= 8) {
              console.warn(`[update_campaign_targeting] 400 on campaign ${currentCampaignId} — isolating the rejected facet`);
              const accepted: Array<[string, string[]]> = [];
              let lastAttempt = attempt;
              for (const entry of facetPayload) {
                const probe = await applyCriteria([...accepted, entry]);
                if (probe.ok) {
                  accepted.push(entry);
                  lastAttempt = probe;
                } else {
                  rejectedFacets.push(entry[0]);
                }
                await new Promise((r) => setTimeout(r, 150));
              }
              if (accepted.length && rejectedFacets.length) {
                lastAttempt = await applyCriteria(accepted);
              }
              if (accepted.length) attempt = lastAttempt;
              appliedPayload = accepted;
            }

            const updateResponse = { ok: attempt.ok, status: attempt.status };
            const rejectedNote = rejectedFacets.length
              ? ` LinkedIn refused: ${rejectedFacets.map((f) => f.split(':').pop()).join(', ')}.`
              : '';
            
            if (updateResponse.ok) {
              const appliedRemovals = removalsFor(appliedPayload);
              const removedTitleCount = appliedRemovals.reduce((sum, removal) => sum + removal.removed.length, 0);
              results.push({ 
                campaignId: currentCampaignId, 
                success: true, 
                message: rejectedFacets.length
                  ? `Partially updated.${rejectedNote}`
                  : mode === 'remove'
                    ? `Removed ${removedTitleCount} title(s) from inclusions; no exclusions added.`
                    : 'Updated',
                accountId: derivedAccountId,
                facets: facetStats.filter((st) => appliedPayload.some(([f]) => f === st.facet)),
                moves: movesFor(appliedPayload),
                removals: mode === 'remove' ? appliedRemovals : undefined,
                rejectedFacets: rejectedFacets.length ? rejectedFacets : undefined,
              });
            } else {
              const errorText = attempt.text;
              console.error(`[update_campaign_targeting] LinkedIn error for campaign ${currentCampaignId}: ${updateResponse.status}`, errorText);
              
              let errorMessage = `Failed: ${updateResponse.status}`;
              let errorCode = 'UNKNOWN_ERROR';
              
              if (updateResponse.status === 401) {
                errorMessage = 'Your LinkedIn session has expired. Please re-authenticate.';
                errorCode = 'TOKEN_EXPIRED';
              } else if (updateResponse.status === 403) {
                // Robust 403 classification based on actual LinkedIn error messages
                const txt = (errorText || '').toLowerCase();
                
                const isTierOrAllowlist =
                  txt.includes('account management list') ||
                  txt.includes('added the account id') ||
                  txt.includes('add the account id') ||
                  txt.includes('not authorized for this account') ||
                  txt.includes('application is not authorized') ||
                  txt.includes('not configured to access') ||
                  txt.includes('not approved');
                
                const isRoleIssue =
                  txt.includes('insufficient') ||
                  txt.includes('do not have permission') ||
                  txt.includes('does not have the required role') ||
                  txt.includes('not have permission');
                
                if (isTierOrAllowlist) {
                  errorMessage = 'LinkedIn blocked this write because the app isn\'t authorized for this ad account (Account Management allowlist / tier restriction).';
                  errorCode = 'APP_NOT_AUTHORIZED_FOR_ACCOUNT';
                } else if (isRoleIssue) {
                  errorMessage = 'You don\'t have a write-capable role on this ad account (needs Account/Campaign/Creative Manager).';
                  errorCode = 'ROLE_INSUFFICIENT';
                } else {
                  errorMessage = 'LinkedIn denied this action (403). See error details for the exact restriction.';
                  errorCode = 'FORBIDDEN';
                }
              } else if (updateResponse.status === 400 || updateResponse.status === 404) {
                // Surface LinkedIn's actual reason instead of a generic message.
                let liMsg = '';
                try {
                  const errorJson = JSON.parse(errorText);
                  liMsg = (errorJson.errorDetails?.inputErrors || [])
                    .map((entry: any) => entry.description).filter(Boolean).join('; ')
                    || errorJson.message || errorJson.error || '';
                } catch {}
                if (updateResponse.status === 404) {
                  errorMessage = `Campaign not found (404)${liMsg ? `: ${liMsg}` : ''}`;
                  errorCode = 'INVALID_RESOURCE';
                } else {
                  errorMessage = liMsg
                    ? `LinkedIn rejected the update (400): ${liMsg}`
                    : `LinkedIn rejected the update (400). Raw: ${errorText.slice(0, 300)}`;
                  errorCode = 'BAD_REQUEST';
                }
              } else {
                try {
                  const errorJson = JSON.parse(errorText);
                  errorMessage = errorJson.message || errorMessage;
                } catch {}
              }
              
              results.push({ 
                campaignId: currentCampaignId, 
                success: false, 
                message: errorMessage,
                errorCode,
                accountId: derivedAccountId,
                facets: facetStats,
              });
            }
          } catch (err) {
            const message = err instanceof Error ? err.message : 'Unknown error';
            results.push({ campaignId: currentCampaignId, success: false, message });
          }
          
          // Small delay between campaign updates (not needed for read-only preflight)
          if (idsToUpdate.length > 1 && !isPreflight) {
            await new Promise(resolve => setTimeout(resolve, 200));
          }
        }
        
        const successCount = results.filter(r => r.success).length;
        const allSuccess = successCount === idsToUpdate.length;
        const overLimitCount = results.filter(r => r.errorCode === 'FACET_LIMIT_EXCEEDED').length;
        const removalCampaignCount = results.filter((result) =>
          result.removals?.some((removal) => removal.removed.length > 0)).length;
        const removedTitleCount = results.reduce((sum, result) =>
          sum + (result.removals || []).reduce((facetSum, removal) => facetSum + removal.removed.length, 0), 0);
        
        console.log(`[${action}] Completed: ${successCount}/${idsToUpdate.length} successful (${overLimitCount} over facet limit)`);
        
        return new Response(JSON.stringify({ 
          success: allSuccess,
          preflight: isPreflight,
          overLimitCount,
          maxFacetValues: MAX_FACET_VALUES,
          message: isPreflight
            ? (overLimitCount
                ? `${overLimitCount} of ${idsToUpdate.length} campaigns would exceed LinkedIn's ${MAX_FACET_VALUES}-value facet limit`
              : allSuccess ? `All ${idsToUpdate.length} campaigns fit within LinkedIn limits`
                : `${idsToUpdate.length - successCount} campaign(s) have targeting conflicts; see per-campaign details`)
            : allSuccess 
              ? mode === 'remove'
                ? `Removed ${removedTitleCount} included title(s) on ${removalCampaignCount} campaign(s); no exclusions added`
                : `Targeting ${mode === 'append' ? 'appended' : mode === 'exclude' ? 'excluded' : 'replaced'} on ${successCount} campaign(s)`
              : `${successCount}/${idsToUpdate.length} campaigns updated`,
          results,
          titlesAdded: mode === 'remove' ? 0 : titleUrns?.length || 0,
          titlesRemoved: mode === 'remove' ? removedTitleCount : 0,
          skillsAdded: skillUrns?.length || 0,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'exclude_companies_from_campaigns': {
        // Exclude companies from campaign targeting
        const { campaignIds: excludeCampaignIds, companyUrns } = params || {};
        
        if (!excludeCampaignIds || excludeCampaignIds.length === 0) {
          return new Response(JSON.stringify({ error: 'campaignIds required' }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        if (!companyUrns || companyUrns.length === 0) {
          return new Response(JSON.stringify({ error: 'companyUrns required' }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        
        console.log(`[exclude_companies] Excluding ${companyUrns.length} companies from ${excludeCampaignIds.length} campaigns`);
        
        const excludeResults: any[] = [];
        
        for (const campaignId of excludeCampaignIds) {
          try {
            // Fetch existing campaign targeting
            const campUrl = `https://api.linkedin.com/v2/adCampaignsV2/${campaignId}?fields=targetingCriteria`;
            const campResp = await fetch(campUrl, {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'X-Restli-Protocol-Version': '2.0.0',
                'LinkedIn-Version': LINKEDIN_VERSION,
              },
            });
            
            if (!campResp.ok) {
              const errText = await campResp.text();
              excludeResults.push({ campaignId, success: false, message: `Failed to fetch campaign: ${campResp.status}` });
              continue;
            }
            
            const campData = await campResp.json();
            const existingTargeting = campData.targetingCriteria || {};
            
            // Build new exclude criteria - merge with existing
            const existingExclude = existingTargeting.exclude || {};
            const existingExcludeOr = existingExclude.or || {};
            
            // LinkedIn uses "urn:li:adTargetingFacet:employers" for company exclusions
            const existingEmployerExclusions: string[] = existingExcludeOr['urn:li:adTargetingFacet:employers'] || [];
            
            // Merge new company URNs (avoid duplicates)
            const newExclusions = [...new Set([...existingEmployerExclusions, ...companyUrns])];
            
            const targetingCriteria = {
              include: existingTargeting.include || { and: [] },
              exclude: {
                or: {
                  ...existingExcludeOr,
                  'urn:li:adTargetingFacet:employers': newExclusions,
                }
              }
            };
            
            // PATCH update
            const updateUrl = `https://api.linkedin.com/v2/adCampaignsV2/${campaignId}`;
            const updatePayload = {
              patch: {
                $set: { targetingCriteria }
              }
            };
            
            const updateResp = await fetch(updateUrl, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                'X-Restli-Method': 'partial_update',
                'X-Restli-Protocol-Version': '2.0.0',
                'LinkedIn-Version': LINKEDIN_VERSION,
              },
              body: JSON.stringify(updatePayload),
            });
            
            if (updateResp.ok) {
              excludeResults.push({ campaignId, success: true });
            } else {
              const errText = await updateResp.text();
              console.error(`[exclude_companies] LinkedIn error for ${campaignId}: ${updateResp.status}`, errText);
              excludeResults.push({ campaignId, success: false, message: `LinkedIn error: ${updateResp.status}` });
            }
            
            // Rate limit delay
            if (excludeCampaignIds.length > 1) {
              await new Promise(r => setTimeout(r, 200));
            }
          } catch (err) {
            excludeResults.push({ campaignId, success: false, message: (err as Error).message || 'Unknown error' });
          }
        }
        
        const excSuccessCount = excludeResults.filter(r => r.success).length;
        console.log(`[exclude_companies] Completed: ${excSuccessCount}/${excludeCampaignIds.length} successful`);
        
        return new Response(JSON.stringify({
          success: excSuccessCount === excludeCampaignIds.length,
          results: excludeResults,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'save_account_budget': {
        // Persist monthly budgets (LinkedIn / Google / Additional) without requiring a Supabase app session.
        const { accountId, amount, currency, month, googleAmount, additionalAmount, googleSpend, additionalSpend } = params || {};
        if (!accountId) {
          return new Response(JSON.stringify({ error: 'accountId is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const numOrUndef = (v: unknown) =>
          v === undefined || v === null || v === '' || isNaN(Number(v)) ? undefined : Number(v);

        const linkedinAmt = numOrUndef(amount);
        const googleAmt = numOrUndef(googleAmount);
        const additionalAmt = numOrUndef(additionalAmount);
        const googleSp = numOrUndef(googleSpend);
        const additionalSp = numOrUndef(additionalSpend);

        if (
          linkedinAmt === undefined && googleAmt === undefined && additionalAmt === undefined &&
          googleSp === undefined && additionalSp === undefined
        ) {
          return new Response(JSON.stringify({ error: 'At least one numeric budget or spend value is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const nowB = new Date();
        const monthStrB = month || `${nowB.getFullYear()}-${String(nowB.getMonth() + 1).padStart(2, '0')}-01`;

        const { createClient: createClientB } = await import('https://esm.sh/@supabase/supabase-js@2');
        const admin = createClientB(
          Deno.env.get('SUPABASE_URL')!,
          Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
        );

        // Prefer the signed-in app user when available, else reuse the row's owner.
        let ownerId: string | null = null;
        try {
          const authHeader = req.headers.get('Authorization') || '';
          const jwt = authHeader.replace('Bearer ', '');
          if (jwt) {
            const { data: userData } = await admin.auth.getUser(jwt);
            ownerId = userData?.user?.id || null;
          }
        } catch (_e) { /* no app session — fall through */ }

        const patch: Record<string, unknown> = { currency: currency || 'USD' };
        if (linkedinAmt !== undefined) patch.budget_amount = linkedinAmt;
        if (googleAmt !== undefined) patch.google_budget_amount = googleAmt;
        if (additionalAmt !== undefined) patch.additional_budget_amount = additionalAmt;
        if (googleSp !== undefined) patch.google_spend = googleSp;
        if (additionalSp !== undefined) patch.additional_spend = additionalSp;

        const { data: existing } = await admin
          .from('account_budgets')
          .select('id, user_id')
          .eq('account_id', accountId)
          .eq('month', monthStrB)
          .maybeSingle();

        if (existing) {
          const { error: updErr } = await admin
            .from('account_budgets')
            .update(patch)
            .eq('id', existing.id);
          if (updErr) {
            return new Response(JSON.stringify({ error: updErr.message }), {
              status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
        } else {
          const { error: insErr } = await admin
            .from('account_budgets')
            .insert({
              account_id: accountId,
              month: monthStrB,
              budget_amount: linkedinAmt ?? 0,
              ...patch,
              user_id: ownerId || '00000000-0000-0000-0000-000000000000',
            });
          if (insErr) {
            return new Response(JSON.stringify({ error: insErr.message }), {
              status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
        }

        return new Response(JSON.stringify({ success: true, accountId, month: monthStrB, ...patch }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'list_google_ads_accounts': {
        // Every non-manager Google Ads account reachable from the connected Google account,
        // including all clients under any MCC it manages.
        try {
          const listRes = await fetch(
            `${GOOGLE_ADS_GATEWAY}/${GOOGLE_ADS_API_VERSION}/customers:listAccessibleCustomers`,
            { headers: googleAdsHeaders() }
          );
          if (!listRes.ok) {
            const body = await listRes.text();
            return new Response(JSON.stringify({ error: `Google Ads request failed [${listRes.status}]`, details: body.slice(0, 500) }), {
              status: listRes.status, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
          const listData = await listRes.json();
          const rootIds: string[] = (listData?.resourceNames || []).map((rn: string) => rn.split('/')[1]);

          const byId = new Map<string, { id: string; name: string; currency: string; loginCustomerId: string; manager: boolean }>();
          const clientQuery =
            `SELECT customer_client.id, customer_client.descriptive_name, customer_client.manager, ` +
            `customer_client.currency_code, customer_client.level FROM customer_client ` +
            `WHERE customer_client.status = 'ENABLED'`;

          await Promise.all(rootIds.map(async (rootId) => {
            try {
              const rows = await googleAdsSearch(rootId, clientQuery, rootId);
              for (const row of rows) {
                const c = row?.customerClient;
                if (!c?.id) continue;
                const id = String(c.id);
                if (c.manager) continue;
                if (!byId.has(id)) {
                  byId.set(id, {
                    id,
                    name: c.descriptiveName || `Account ${id}`,
                    currency: c.currencyCode || '',
                    loginCustomerId: rootId,
                    manager: false,
                  });
                }
              }
            } catch (e) {
              console.warn(`[list_google_ads_accounts] ${rootId} failed:`, (e as Error).message);
            }
          }));

          const accounts = Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
          return new Response(JSON.stringify({ accounts }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        } catch (e) {
          return new Response(JSON.stringify({ error: (e as Error).message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
      }

      case 'get_google_ads_links': {
        const { accountIds: linkAccountIds } = params || {};
        const ownerForLinks = await resolveOwnerId(req);
        let linkQuery = supabaseClient
          .from('account_google_links')
          .select('account_id, google_customer_id, google_customer_name, login_customer_id, currency_code');
        if (Array.isArray(linkAccountIds) && linkAccountIds.length > 0) {
          linkQuery = linkQuery.in('account_id', linkAccountIds);
        }
        if (ownerForLinks) linkQuery = linkQuery.eq('user_id', ownerForLinks);
        const { data: linkRows, error: linkErr } = await linkQuery;
        if (linkErr) {
          return new Response(JSON.stringify({ error: linkErr.message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({
          links: (linkRows || []).map(r => ({
            accountId: r.account_id,
            googleCustomerId: r.google_customer_id,
            googleCustomerName: r.google_customer_name,
            loginCustomerId: r.login_customer_id,
            currencyCode: r.currency_code,
          }))
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'save_google_ads_link': {
        const { accountId: linkAcct, googleCustomerId, googleCustomerName, loginCustomerId, currencyCode } = params || {};
        if (!linkAcct) {
          return new Response(JSON.stringify({ error: 'accountId is required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        // Works without an app session (LinkedIn-only users) — fall back to the shared owner.
        const ownerForSave = (await resolveOwnerId(req)) || '00000000-0000-0000-0000-000000000000';

        if (!googleCustomerId) {
          const { error: delErr } = await supabaseClient
            .from('account_google_links')
            .delete()
            .eq('user_id', ownerForSave)
            .eq('account_id', linkAcct);
          if (delErr) {
            return new Response(JSON.stringify({ error: delErr.message }), {
              status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
          return new Response(JSON.stringify({ success: true, accountId: linkAcct, googleCustomerId: null }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const { error: upErr } = await supabaseClient
          .from('account_google_links')
          .upsert({
            user_id: ownerForSave,
            account_id: linkAcct,
            google_customer_id: String(googleCustomerId).replace(/-/g, ''),
            google_customer_name: googleCustomerName || null,
            login_customer_id: loginCustomerId ? String(loginCustomerId).replace(/-/g, '') : null,
            currency_code: currencyCode || null,
          }, { onConflict: 'user_id,account_id' });

        if (upErr) {
          return new Response(JSON.stringify({ error: upErr.message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ success: true, accountId: linkAcct, googleCustomerId }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_google_spend': {
        const { accountIds: spendAccountIds, month: spendMonth } = params || {};
        if (!Array.isArray(spendAccountIds) || spendAccountIds.length === 0) {
          return new Response(JSON.stringify({ error: 'accountIds array required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        const gNow = new Date();
        const gYear = spendMonth ? Number(spendMonth.slice(0, 4)) : gNow.getFullYear();
        const gMonth = spendMonth ? Number(spendMonth.slice(5, 7)) : gNow.getMonth() + 1;
        const gStart = `${gYear}-${String(gMonth).padStart(2, '0')}-01`;
        const isCurrent = gYear === gNow.getFullYear() && gMonth === gNow.getMonth() + 1;
        const gEnd = isCurrent
          ? `${gYear}-${String(gMonth).padStart(2, '0')}-${String(gNow.getDate()).padStart(2, '0')}`
          : `${gYear}-${String(gMonth).padStart(2, '0')}-${String(new Date(gYear, gMonth, 0).getDate()).padStart(2, '0')}`;

        const ownerForSpend = await resolveOwnerId(req);
        const spendLinks = await getGoogleLinks(spendAccountIds, ownerForSpend);
        const spendByCustomer = await fetchGoogleSpend(
          spendLinks.map(l => ({ customerId: l.google_customer_id, loginCustomerId: l.login_customer_id })),
          gStart,
          gEnd,
        );

        const byAccount: Record<string, number> = {};
        for (const l of spendLinks) {
          const v = spendByCustomer[String(l.google_customer_id).replace(/-/g, '')];
          if (v !== undefined) byAccount[l.account_id] = v;
        }

        return new Response(JSON.stringify({ month: gStart, spend: byAccount }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }




      // ── Google Ads reads for the MCP surface ──────────────────────────────
      // Read-only, gateway-backed, every one scoped to an explicit customerId.
      //
      // Deliberately NOT exposed to MCP: get_google_ads_links and
      // get_google_spend. Both apply their user_id filter only `if (ownerId)`,
      // on a service-role client that bypasses RLS — and an MCP caller never
      // sends a user JWT, so through MCP they would return every user's rows.
      // Claude gets the customer IDs from list_google_ads_accounts instead,
      // which is scoped by the connected Google account rather than by table.

      case 'get_google_campaigns': {
        const gqRows = await googleAdsSearch(params?.customerId, `
          SELECT campaign.id, campaign.name, campaign.status,
                 campaign.advertising_channel_type, campaign.bidding_strategy_type,
                 campaign.start_date_time, campaign.end_date_time,
                 campaign_budget.amount_micros, campaign_budget.delivery_method
          FROM campaign
          ${params?.status ? `WHERE campaign.status = '${gEnum(params.status)}'` : ''}
          ORDER BY campaign.name
        `, params?.loginCustomerId);
        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          campaigns: gqRows.map((r: any) => ({
            id: String(r.campaign?.id ?? ''),
            name: r.campaign?.name ?? null,
            status: r.campaign?.status ?? null,
            channel: r.campaign?.advertisingChannelType ?? null,
            biddingStrategy: r.campaign?.biddingStrategyType ?? null,
            // v25 dropped campaign.start_date / end_date (UNRECOGNIZED_FIELD) for
            // *_date_time ("YYYY-MM-DD HH:MM:SS"); keep the date part so the
            // response shape is unchanged. No end date → field absent → null.
            startDate: r.campaign?.startDateTime?.slice(0, 10) ?? null,
            endDate: r.campaign?.endDateTime?.slice(0, 10) ?? null,
            dailyBudget: gMicros(r.campaignBudget?.amountMicros),
            budgetDelivery: r.campaignBudget?.deliveryMethod ?? null,
          })),
        });
      }

      case 'get_google_campaign_report': {
        const { start: gcrStart, end: gcrEnd } = gDates(params);
        const gcrRows = await googleAdsSearch(params?.customerId, `
          SELECT campaign.id, campaign.name, campaign.status,
                 campaign.advertising_channel_type, campaign_budget.amount_micros,
                 metrics.impressions, metrics.clicks, metrics.cost_micros,
                 metrics.conversions, metrics.conversions_value
          FROM campaign
          WHERE segments.date BETWEEN '${gcrStart}' AND '${gcrEnd}'
          ORDER BY metrics.cost_micros DESC
        `, params?.loginCustomerId);
        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          dateRange: { start: gcrStart, end: gcrEnd },
          campaigns: gcrRows.map((r: any) => ({
            id: String(r.campaign?.id ?? ''),
            name: r.campaign?.name ?? null,
            status: r.campaign?.status ?? null,
            channel: r.campaign?.advertisingChannelType ?? null,
            dailyBudget: gMicros(r.campaignBudget?.amountMicros),
            ...gMetrics(r.metrics),
          })),
        });
      }

      case 'get_google_ad_group_report': {
        const { start: gagStart, end: gagEnd } = gDates(params);
        const gagCampaigns = gIds(params?.campaignIds);
        const gagRows = await googleAdsSearch(params?.customerId, `
          SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.type,
                 campaign.id, campaign.name,
                 metrics.impressions, metrics.clicks, metrics.cost_micros,
                 metrics.conversions, metrics.conversions_value
          FROM ad_group
          WHERE segments.date BETWEEN '${gagStart}' AND '${gagEnd}'
          ${gagCampaigns.length ? `AND campaign.id IN (${gagCampaigns.join(',')})` : ''}
          ORDER BY metrics.cost_micros DESC
        `, params?.loginCustomerId);
        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          dateRange: { start: gagStart, end: gagEnd },
          adGroups: gagRows.map((r: any) => ({
            id: String(r.adGroup?.id ?? ''),
            name: r.adGroup?.name ?? null,
            status: r.adGroup?.status ?? null,
            type: r.adGroup?.type ?? null,
            campaignId: String(r.campaign?.id ?? ''),
            campaignName: r.campaign?.name ?? null,
            ...gMetrics(r.metrics),
          })),
        });
      }

      case 'get_google_ad_report': {
        const { start: garStart, end: garEnd } = gDates(params);
        const garRows = await googleAdsSearch(params?.customerId, `
          SELECT ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type,
                 ad_group_ad.status, ad_group.id, ad_group.name,
                 campaign.id, campaign.name,
                 metrics.impressions, metrics.clicks, metrics.cost_micros,
                 metrics.conversions, metrics.conversions_value
          FROM ad_group_ad
          WHERE segments.date BETWEEN '${garStart}' AND '${garEnd}'
          ORDER BY metrics.cost_micros DESC
        `, params?.loginCustomerId);
        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          dateRange: { start: garStart, end: garEnd },
          ads: garRows.map((r: any) => ({
            id: String(r.adGroupAd?.ad?.id ?? ''),
            name: r.adGroupAd?.ad?.name ?? null,
            type: r.adGroupAd?.ad?.type ?? null,
            status: r.adGroupAd?.status ?? null,
            adGroupId: String(r.adGroup?.id ?? ''),
            adGroupName: r.adGroup?.name ?? null,
            campaignId: String(r.campaign?.id ?? ''),
            campaignName: r.campaign?.name ?? null,
            ...gMetrics(r.metrics),
          })),
        });
      }

      case 'get_google_ad_copy': {
        // No date filter and no metrics: this answers "what does the ad say".
        // Segmenting by date would multiply rows per ad for no gain — ad-level
        // performance is get_google_ad_report.
        const gacFilters: string[] = ["ad_group_ad.status != 'REMOVED'"];
        if (params?.status) gacFilters.push(`ad_group_ad.status = '${gEnum(params.status)}'`);
        const gacCampaigns = gIds(params?.campaignIds);
        if (gacCampaigns.length) gacFilters.push(`campaign.id IN (${gacCampaigns.join(',')})`);
        const gacAdGroups = gIds(params?.adGroupIds);
        if (gacAdGroups.length) gacFilters.push(`ad_group.id IN (${gacAdGroups.join(',')})`);
        const gacLimit = gLimit(params?.limit, 200, 2000);

        const gacRows = await googleAdsSearch(params?.customerId, `
          SELECT ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type,
                 ad_group_ad.ad.final_urls,
                 ad_group_ad.ad.responsive_search_ad.headlines,
                 ad_group_ad.ad.responsive_search_ad.descriptions,
                 ad_group_ad.ad.responsive_search_ad.path1,
                 ad_group_ad.ad.responsive_search_ad.path2,
                 ad_group_ad.ad.responsive_display_ad.headlines,
                 ad_group_ad.ad.responsive_display_ad.descriptions,
                 ad_group_ad.ad.responsive_display_ad.long_headline,
                 ad_group_ad.status, ad_group_ad.ad_strength,
                 ad_group.id, ad_group.name, campaign.id, campaign.name
          FROM ad_group_ad
          WHERE ${gacFilters.join(' AND ')}
          LIMIT ${gacLimit}
        `, params?.loginCustomerId);

        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          ads: gacRows.map((r: any) => {
            const gacAd = r.adGroupAd?.ad;
            return {
              id: String(gacAd?.id ?? ''),
              name: gacAd?.name ?? null,
              type: gacAd?.type ?? null,
              status: r.adGroupAd?.status ?? null,
              adStrength: r.adGroupAd?.adStrength ?? null,
              campaignId: String(r.campaign?.id ?? ''),
              campaignName: r.campaign?.name ?? null,
              adGroupId: String(r.adGroup?.id ?? ''),
              adGroupName: r.adGroup?.name ?? null,
              finalUrls: gacAd?.finalUrls ?? [],
              ...gAdCopy(gacAd),
            };
          }),
        });
      }

      case 'get_google_keywords': {
        const { start: gkStart, end: gkEnd } = gDates(params);
        // metrics.search_impression_share could not be verified as selectable
        // on keyword_view (Google's field reference renders client-side, so it
        // is not checkable without a live call). If Google rejects it, drop the
        // column and return the rest — one unverified metric should not fail the
        // whole report. The response says which happened.
        // Zero-impression keywords are dropped and the list is capped: an old
        // account carries every keyword it ever had (Hyro: 1,702, 1,648 of them
        // idle in a week), which made one call ~750k characters, too big for MCP.
        const gkLimit = gLimit(params?.limit, 500, 5000);
        const gkQuery = (withShare: boolean) => `
          SELECT ad_group_criterion.criterion_id, ad_group_criterion.keyword.text,
                 ad_group_criterion.keyword.match_type, ad_group_criterion.status,
                 ad_group.id, ad_group.name, campaign.id, campaign.name,
                 metrics.impressions, metrics.clicks, metrics.cost_micros,
                 metrics.conversions, metrics.conversions_value${withShare ? ',\n                 metrics.search_impression_share' : ''}
          FROM keyword_view
          WHERE segments.date BETWEEN '${gkStart}' AND '${gkEnd}'
            AND metrics.impressions > 0
          ORDER BY metrics.cost_micros DESC
          LIMIT ${gkLimit}
        `;
        let gkRows: any[];
        let gkShareAvailable = true;
        try {
          gkRows = await googleAdsSearch(params?.customerId, gkQuery(true), params?.loginCustomerId);
        } catch (gkErr) {
          const gkMsg = (gkErr as Error).message || '';
          // Only a field-selection complaint earns the retry. A bad customer id,
          // an auth failure or a sunset version must surface as itself.
          if (!/field|selectable|unrecognized|unknown|not found in|INVALID/i.test(gkMsg)) throw gkErr;
          console.warn('[get_google_keywords] retrying without search_impression_share:', gkMsg.slice(0, 200));
          gkShareAvailable = false;
          gkRows = await googleAdsSearch(params?.customerId, gkQuery(false), params?.loginCustomerId);
        }
        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          dateRange: { start: gkStart, end: gkEnd },
          impressionShareAvailable: gkShareAvailable,
          keywords: gkRows.map((r: any) => ({
            id: String(r.adGroupCriterion?.criterionId ?? ''),
            text: r.adGroupCriterion?.keyword?.text ?? null,
            matchType: r.adGroupCriterion?.keyword?.matchType ?? null,
            status: r.adGroupCriterion?.status ?? null,
            adGroupName: r.adGroup?.name ?? null,
            campaignName: r.campaign?.name ?? null,
            impressionShare: r.metrics?.searchImpressionShare ?? null,
            ...gMetrics(r.metrics),
          })),
        });
      }

      case 'get_google_search_terms': {
        const { start: gstStart, end: gstEnd } = gDates(params);
        const gstLimit = gLimit(params?.limit, 500, 5000);
        const gstRows = await googleAdsSearch(params?.customerId, `
          SELECT search_term_view.search_term, search_term_view.status,
                 campaign.name, ad_group.name,
                 metrics.impressions, metrics.clicks, metrics.cost_micros,
                 metrics.conversions, metrics.conversions_value
          FROM search_term_view
          WHERE segments.date BETWEEN '${gstStart}' AND '${gstEnd}'
          ORDER BY metrics.cost_micros DESC
          LIMIT ${gstLimit}
        `, params?.loginCustomerId);
        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          dateRange: { start: gstStart, end: gstEnd },
          searchTerms: gstRows.map((r: any) => ({
            term: r.searchTermView?.searchTerm ?? null,
            status: r.searchTermView?.status ?? null,
            campaignName: r.campaign?.name ?? null,
            adGroupName: r.adGroup?.name ?? null,
            ...gMetrics(r.metrics),
          })),
        });
      }

      case 'get_google_change_history': {
        // change_event: who changed what, when, from where, with before/after values.
        // Google keeps ~30 days and rejects a range older than that, and requires a
        // LIMIT (max 10,000), so the start is clamped to 29 days back and the
        // response says when that happened.
        const { start: gchStartRaw, end: gchEnd } = gDates({
          ...params,
          dateRange: params?.dateRange || {
            start: params?.startDate || new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10),
            end: params?.endDate,
          },
        });
        const gchFloor = new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
        const gchStart = gchStartRaw < gchFloor ? gchFloor : gchStartRaw;
        const gchDate = (d: string) => String(d).replace(/[^0-9-]/g, '').slice(0, 10);
        const gchCampaigns = gIds(params?.campaignIds);
        const gchTypes = (Array.isArray(params?.resourceTypes) ? params.resourceTypes : [])
          .map(gEnum).filter(Boolean);
        const gchLimit = gLimit(params?.limit, 200, 10000);
        const gchRows = await googleAdsSearch(params?.customerId, `
          SELECT change_event.change_date_time, change_event.change_resource_type,
                 change_event.change_resource_name, change_event.resource_change_operation,
                 change_event.changed_fields, change_event.user_email, change_event.client_type,
                 change_event.old_resource, change_event.new_resource,
                 campaign.id, campaign.name, ad_group.id, ad_group.name
          FROM change_event
          WHERE change_event.change_date_time >= '${gchDate(gchStart)} 00:00:00'
            AND change_event.change_date_time <= '${gchDate(gchEnd)} 23:59:59'
            ${gchCampaigns.length ? `AND campaign.id IN (${gchCampaigns.join(',')})` : ''}
            ${gchTypes.length ? `AND change_event.change_resource_type IN (${gchTypes.map((t: string) => `'${t}'`).join(',')})` : ''}
          ORDER BY change_event.change_date_time DESC
          LIMIT ${gchLimit}
        `, params?.loginCustomerId);
        // old_resource / new_resource carry the whole object wrapped in its type
        // ({ campaign: {...} }); keep only the fields the event says changed.
        const gchPick = (wrapped: any, fields: string[]) => {
          const inner = wrapped && typeof wrapped === 'object' ? Object.values(wrapped)[0] as any : null;
          const out: Record<string, unknown> = {};
          if (!inner) return out;
          for (const f of fields) {
            const v = f.split('.').reduce((o: any, k) => (o == null ? undefined : o[k]), inner);
            if (v !== undefined) out[f] = v;
          }
          return out;
        };
        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          dateRange: { start: gchStart, end: gchEnd },
          ...(gchStart !== gchStartRaw ? { note: `Google keeps about 30 days of change history; start moved from ${gchStartRaw} to ${gchStart}.` } : {}),
          changes: gchRows.map((r: any) => {
            const ce = r.changeEvent || {};
            const fields = String(ce.changedFields || '').split(',').map((f: string) => f.trim())
              .filter((f: string) => f && f !== 'resourceName');
            return {
              time: ce.changeDateTime ?? null,
              user: ce.userEmail ?? null,
              client: ce.clientType ?? null,
              resourceType: ce.changeResourceType ?? null,
              operation: ce.resourceChangeOperation ?? null,
              resource: ce.changeResourceName ?? null,
              campaignId: r.campaign?.id ? String(r.campaign.id) : null,
              campaignName: r.campaign?.name ?? null,
              adGroupName: r.adGroup?.name ?? null,
              changedFields: fields,
              oldValues: gchPick(ce.oldResource, fields),
              newValues: gchPick(ce.newResource, fields),
            };
          }),
        });
      }

      case 'google_ads_search': {
        // Raw GAQL escape hatch, SELECT-only. Rows are returned exactly as
        // Google sends them so a caller can reach any resource without waiting
        // for a named action here.
        const gasRaw = String(params?.query ?? '');
        if (!gasRaw) throw new Error('A GAQL `query` is required.');
        gAssertSelect(gasRaw);
        const gasLimit = gLimit(params?.limit, 2000, 10000);
        // Push the limit into GAQL when the caller gave none. Slicing after the
        // fetch meant every row was streamed first: a 30-day placement view on a
        // large Demand Gen account blew the worker's memory (WORKER_RESOURCE_LIMIT)
        // even with limit 4. One extra row tells us whether it was truncated.
        let gasQuery = gasRaw.trim().replace(/;\s*$/, '');
        if (!/\blimit\s+\d+\s*$/i.test(gasQuery)) gasQuery += ` LIMIT ${gasLimit + 1}`;
        const gasRows = await googleAdsSearch(params?.customerId, gasQuery, params?.loginCustomerId);
        return gJson({
          customerId: String(params?.customerId ?? '').replace(/-/g, ''),
          rowCount: Math.min(gasRows.length, gasLimit),
          truncated: gasRows.length > gasLimit,
          rows: gasRows.slice(0, gasLimit),
        });
      }

      case 'get_budget_pacing': {
        // Budget Pacing Dashboard - compares actual spend vs planned budget
        const { accountId, dateRange } = params || {};
        const now = new Date();
        // Format as YYYY-MM-01 for date column compatibility
        const currentMonthDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
        const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

        // Default to current month if no date range specified
        const startDate = dateRange?.start || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
        const endDate = dateRange?.end || now.toISOString().split('T')[0];

        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        console.log(`[get_budget_pacing] Account ${accountId}, period: ${startDate} to ${endDate}`);

        // Step 1: Fetch daily spend data
        const dailySpendUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
          `timeGranularity=DAILY&pivot=ACCOUNT&accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=dateRange,costInLocalCurrency,impressions,clicks,oneClickLeads,externalWebsiteConversions&count=100`;

        const dailyData: Array<{
          date: string;
          spend: number;
          impressions: number;
          clicks: number;
          leads: number;
        }> = [];

        try {
          const response = await fetch(dailySpendUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (response.ok) {
            const data = await response.json();
            for (const el of (data.elements || [])) {
              const dr = el.dateRange?.start;
              if (dr) {
                const dateStr = `${dr.year}-${String(dr.month).padStart(2, '0')}-${String(dr.day).padStart(2, '0')}`;
                dailyData.push({
                  date: dateStr,
                  spend: parseFloat(el.costInLocalCurrency || '0'),
                  impressions: el.impressions || 0,
                  clicks: el.clicks || 0,
                  leads: (el.oneClickLeads || 0),
                });
              }
            }
          }
        } catch (err) {
          console.error('[get_budget_pacing] Daily spend fetch error:', err);
        }

        // Sort by date
        dailyData.sort((a, b) => a.date.localeCompare(b.date));

        // Step 2: Fetch budget from Supabase (if exists)
        let budgetAmount = 0;
        let budgetCurrency = 'USD';
        let googleBudgetAmount = 0;
        let googleSpendAmount = 0;
        let additionalBudgetAmount = 0;
        let additionalSpendAmount = 0;

        try {
          const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
          const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
          const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
          const supabase = createClient(supabaseUrl, supabaseKey);

          // Query with YYYY-MM-01 format for the date column
          const { data: budgetData, error: budgetError } = await supabase
            .from('account_budgets')
            .select('budget_amount, currency, google_budget_amount, google_spend, additional_budget_amount, additional_spend')
            .eq('account_id', accountId)
            .eq('month', currentMonthDate)
            .maybeSingle();

          console.log(`[get_budget_pacing] Budget query for ${accountId}, month ${currentMonthDate}:`, budgetData, budgetError);

          if (budgetData) {
            budgetAmount = Number(budgetData.budget_amount) || 0;
            budgetCurrency = budgetData.currency || 'USD';
            googleBudgetAmount = Number(budgetData.google_budget_amount) || 0;
            googleSpendAmount = Number(budgetData.google_spend) || 0;
            additionalBudgetAmount = Number(budgetData.additional_budget_amount) || 0;
            additionalSpendAmount = Number(budgetData.additional_spend) || 0;
          }
        } catch (err) {
          console.log('[get_budget_pacing] Budget fetch error (may not exist):', err);
        }

        // Live Google Ads spend when this account is linked to a Google Ads customer.
        let googleLinkedAccountName: string | null = null;
        let googleSpendIsLive = false;
        try {
          const pacingOwnerId = await resolveOwnerId(req);
          const pacingLinks = googleAllowed ? await getGoogleLinks([accountId], pacingOwnerId) : [];
          const pacingLink = pacingLinks[0];
          if (pacingLink) {
            googleLinkedAccountName = pacingLink.google_customer_name;
            const byCustomer = await fetchGoogleSpend(
              [{ customerId: pacingLink.google_customer_id, loginCustomerId: pacingLink.login_customer_id }],
              `${currentMonth}-01`,
              endDate,
            );
            const live = byCustomer[String(pacingLink.google_customer_id).replace(/-/g, '')];
            if (live !== undefined) {
              googleSpendAmount = live;
              googleSpendIsLive = true;
            }
          }
        } catch (err) {
          console.warn('[get_budget_pacing] Google spend fetch failed:', (err as Error).message);
        }


        // Step 3: Calculate pacing metrics
        const totalSpent = dailyData.reduce((sum, d) => sum + d.spend, 0);
        const totalImpressions = dailyData.reduce((sum, d) => sum + d.impressions, 0);
        const totalClicks = dailyData.reduce((sum, d) => sum + d.clicks, 0);
        const totalLeads = dailyData.reduce((sum, d) => sum + d.leads, 0);

        const daysElapsed = dailyData.length;
        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const daysRemaining = daysInMonth - now.getDate();

        const avgDailySpend = daysElapsed > 0 ? totalSpent / daysElapsed : 0;
        const projectedMonthSpend = avgDailySpend * daysInMonth;
        const idealDailySpend = budgetAmount > 0 ? budgetAmount / daysInMonth : 0;
        const idealSpentToDate = idealDailySpend * now.getDate();

        // Pacing status
        let pacingStatus: 'on_track' | 'underspend' | 'overspend' = 'on_track';
        let pacingPercent = 0;

        if (budgetAmount > 0) {
          pacingPercent = (totalSpent / idealSpentToDate) * 100;
          if (pacingPercent < 85) pacingStatus = 'underspend';
          else if (pacingPercent > 115) pacingStatus = 'overspend';
        }

        // Calculate 7-day trend
        const last7Days = dailyData.slice(-7);
        const prev7Days = dailyData.slice(-14, -7);
        const last7Spend = last7Days.reduce((sum, d) => sum + d.spend, 0);
        const prev7Spend = prev7Days.reduce((sum, d) => sum + d.spend, 0);
        const spendTrend = prev7Spend > 0 ? ((last7Spend - prev7Spend) / prev7Spend) * 100 : 0;

        // Generate recommendations
        const recommendations: string[] = [];

        if (budgetAmount > 0) {
          if (pacingStatus === 'underspend') {
            const deficit = idealSpentToDate - totalSpent;
            const increasedDaily = (budgetAmount - totalSpent) / Math.max(daysRemaining, 1);
            recommendations.push(`Increase daily spend by $${(increasedDaily - avgDailySpend).toFixed(0)} to hit budget`);
            recommendations.push(`Consider increasing bids or expanding audience`);
          } else if (pacingStatus === 'overspend') {
            const surplus = totalSpent - idealSpentToDate;
            recommendations.push(`Currently $${surplus.toFixed(0)} over pace - consider reducing bids`);
            recommendations.push(`Projected to exceed budget by $${(projectedMonthSpend - budgetAmount).toFixed(0)}`);
          }
        }

        if (totalLeads > 0) {
          const cpl = totalSpent / totalLeads;
          recommendations.push(`Current CPL: $${cpl.toFixed(2)} - ${cpl < 100 ? 'Good efficiency' : 'Consider optimization'}`);
        }

        console.log(`[get_budget_pacing] Complete. ${daysElapsed} days, $${totalSpent.toFixed(2)} spent, ${pacingStatus}`);

        return new Response(JSON.stringify({
          period: { start: startDate, end: endDate, month: currentMonth },
          budget: {
            amount: budgetAmount,
            currency: budgetCurrency,
            isSet: budgetAmount > 0,
            google: googleBudgetAmount,
            additional: additionalBudgetAmount,
            total: budgetAmount + googleBudgetAmount + additionalBudgetAmount,
          },
          channels: {
            linkedin: { budget: budgetAmount, spent: totalSpent },
            google: {
              budget: googleBudgetAmount,
              spent: googleSpendAmount,
              linked: googleSpendIsLive || !!googleLinkedAccountName,
              accountName: googleLinkedAccountName,
              live: googleSpendIsLive,
            },
            additional: { budget: additionalBudgetAmount, spent: additionalSpendAmount },
            total: {
              budget: budgetAmount + googleBudgetAmount + additionalBudgetAmount,
              spent: totalSpent + googleSpendAmount + additionalSpendAmount,
            },
          },
          spending: {
            total: totalSpent,
            daily: dailyData,
            avgDaily: avgDailySpend,
            projected: projectedMonthSpend,
          },
          pacing: {
            status: pacingStatus,
            percent: pacingPercent,
            idealSpentToDate,
            daysElapsed,
            daysRemaining,
            daysInMonth,
          },
          performance: {
            impressions: totalImpressions,
            clicks: totalClicks,
            leads: totalLeads,
            ctr: totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0,
            cpl: totalLeads > 0 ? totalSpent / totalLeads : 0,
          },
          trends: {
            last7DaysSpend: last7Spend,
            prev7DaysSpend: prev7Spend,
            spendTrendPercent: spendTrend,
          },
          recommendations,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_creative_fatigue': {
        // Creative Fatigue Detector - analyzes performance trends over time
        const { accountId, dateRange, thresholds } = params || {};
        const now = new Date();
        const startDate = dateRange?.start || new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || now.toISOString().split('T')[0];

        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        // Configurable thresholds
        const ctrDeclineThreshold = thresholds?.ctrDecline || 20; // % decline to flag
        const cplIncreaseThreshold = thresholds?.cplIncrease || 30; // % increase to flag
        const minImpressions = thresholds?.minImpressions || 1000; // Min impressions to analyze

        console.log(`[get_creative_fatigue] Account ${accountId}, period: ${startDate} to ${endDate}`);

        // Step 1: Fetch creative-level daily analytics
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
          `timeGranularity=DAILY&pivot=CREATIVE&accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=dateRange,pivotValue,impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,oneClickLeadFormOpens&count=10000`;

        const creativeDaily = new Map<string, Array<{
          date: string;
          impressions: number;
          clicks: number;
          spend: number;
          leads: number;
          formOpens: number;
        }>>();

        try {
          const response = await fetch(analyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (response.ok) {
            const data = await response.json();
            for (const el of (data.elements || [])) {
              const creativeUrn = el.pivotValue || '';
              const dr = el.dateRange?.start;
              if (!creativeUrn || !dr) continue;

              const dateStr = `${dr.year}-${String(dr.month).padStart(2, '0')}-${String(dr.day).padStart(2, '0')}`;

              if (!creativeDaily.has(creativeUrn)) {
                creativeDaily.set(creativeUrn, []);
              }

              creativeDaily.get(creativeUrn)!.push({
                date: dateStr,
                impressions: el.impressions || 0,
                clicks: el.clicks || 0,
                spend: parseFloat(el.costInLocalCurrency || '0'),
                leads: (el.oneClickLeads || 0),
                formOpens: el.oneClickLeadFormOpens || 0,
              });
            }
          }
        } catch (err) {
          console.error('[get_creative_fatigue] Analytics fetch error:', err);
        }

        console.log(`[get_creative_fatigue] Found ${creativeDaily.size} creatives with daily data`);

        // Step 2: Fetch creative names using multi-stage resolution (matching creative report approach)
        const creativeNames = new Map<string, string>();
        const creativeMetadata = new Map<string, { name: string; reference: string; campaignUrn: string }>();
        const creativeUrns = Array.from(creativeDaily.keys());
        console.log(`[get_creative_fatigue] Need names for ${creativeUrns.length} creatives`);

        let namesResolved = 0;

        // Step 2A: Try batch fetch from adCreativesV2 API first (fast batch fetch)
        try {
          const batchUrl = `https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500`;
          const batchResp = await fetch(batchUrl, {
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'LinkedIn-Version': LINKEDIN_VERSION,
              'X-Restli-Protocol-Version': '2.0.0'
            }
          });

          if (batchResp.ok) {
            const batchData = await batchResp.json();
            for (const creative of (batchData.elements || [])) {
              const creativeId = creative.id?.toString() || '';
              const name = creative.name || creative.creativeDscName || '';
              const reference = creative.reference || '';
              const campaignUrn = creative.campaign || '';
              const urn = `urn:li:sponsoredCreative:${creativeId}`;
              creativeMetadata.set(urn, { name, reference, campaignUrn });
              
              if (name) {
                creativeNames.set(urn, name);
                namesResolved++;
              }
            }
            console.log(`[get_creative_fatigue] adCreativesV2 batch: got metadata for ${creativeMetadata.size} creatives, ${namesResolved} with names`);
          } else {
            console.log(`[get_creative_fatigue] adCreativesV2 batch returned ${batchResp.status}`);
          }
        } catch (err) {
          console.error('[get_creative_fatigue] adCreativesV2 batch fetch error:', err);
        }

        // Step 2B: Individual REST API lookup for creatives without names
        const needsLookup = creativeUrns.filter(urn => !creativeNames.has(urn));
        console.log(`[get_creative_fatigue] Need individual lookup for ${needsLookup.length} creatives`);

        const batchSize = 10;
        for (let i = 0; i < needsLookup.length && i < 50; i += batchSize) {
          const batch = needsLookup.slice(i, i + batchSize);

          await Promise.all(batch.map(async (creativeUrn) => {
            try {
              const encodedUrn = encodeURIComponent(creativeUrn);
              const creativeUrl = `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${encodedUrn}`;

              const creativeResp = await fetch(creativeUrl, {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'LinkedIn-Version': LINKEDIN_VERSION,
                  'X-Restli-Protocol-Version': '2.0.0'
                }
              });

              if (creativeResp.ok) {
                const creativeDetail = await creativeResp.json();
                if (creativeDetail.name && typeof creativeDetail.name === 'string') {
                  creativeNames.set(creativeUrn, creativeDetail.name);
                  namesResolved++;
                }
                // Store reference and campaign for share/ugc fallback
                if (!creativeMetadata.has(creativeUrn)) {
                  creativeMetadata.set(creativeUrn, { 
                    name: creativeDetail.name || '', 
                    reference: creativeDetail.reference || '',
                    campaignUrn: creativeDetail.campaign || ''
                  });
                }
              }
            } catch (err) {
              // Silently continue on error
            }
          }));
        }

        console.log(`[get_creative_fatigue] After REST lookups: ${namesResolved} names resolved`);

        // Step 2C: Share/UGC text fallback for creatives with reference but no name
        const needsShareFallback = creativeUrns.filter(urn => {
          if (creativeNames.has(urn)) return false;
          const meta = creativeMetadata.get(urn);
          return meta?.reference && (meta.reference.includes('share') || meta.reference.includes('ugcPost'));
        });

        console.log(`[get_creative_fatigue] Trying share/UGC fallback for ${needsShareFallback.length} creatives`);

        for (let i = 0; i < needsShareFallback.length && i < 30; i += 5) {
          const batch = needsShareFallback.slice(i, i + 5);

          await Promise.all(batch.map(async (creativeUrn) => {
            const meta = creativeMetadata.get(creativeUrn);
            if (!meta?.reference) return;

            try {
              const isUgc = meta.reference.includes('ugcPost');
              const endpoint = isUgc
                ? `https://api.linkedin.com/v2/ugcPosts/${encodeURIComponent(meta.reference)}`
                : `https://api.linkedin.com/v2/shares/${encodeURIComponent(meta.reference)}`;

              const resp = await fetch(endpoint, {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'LinkedIn-Version': LINKEDIN_VERSION,
                  'X-Restli-Protocol-Version': '2.0.0'
                }
              });

              if (resp.ok) {
                const data = await resp.json();
                let text = '';
                if (isUgc) {
                  text = data.specificContent?.['com.linkedin.ugc.ShareContent']?.shareCommentary?.text || '';
                } else {
                  text = data.text?.text || '';
                }
                if (text) {
                  // Truncate to first 60 chars
                  const truncatedText = text.slice(0, 60) + (text.length > 60 ? '...' : '');
                  creativeNames.set(creativeUrn, truncatedText);
                  namesResolved++;
                }
              }
            } catch (e) {
              // Continue on error
            }
          }));
        }

        console.log(`[get_creative_fatigue] FINAL: Resolved ${namesResolved} creative names out of ${creativeUrns.length}`);

        // Step 2D: Fetch ALL campaigns for this account to get objectives
        // Use V2 API which is more reliable for campaign metadata
        const campaignObjectives = new Map<string, string>();

        try {
          const campaignsUrl = `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500`;
          const campaignsResp = await fetch(campaignsUrl, {
            headers: {
              'Authorization': `Bearer ${accessToken}`
            }
          });

          if (campaignsResp.ok) {
            const campaignsData = await campaignsResp.json();
            for (const campaign of (campaignsData.elements || [])) {
              const campaignId = campaign.id?.toString() || '';
              const campaignUrn = `urn:li:sponsoredCampaign:${campaignId}`;
              const objectiveType = campaign.objectiveType || campaign.type || '';
              if (campaignId && objectiveType) {
                campaignObjectives.set(campaignUrn, objectiveType);
                // Also store by ID for fallback
                campaignObjectives.set(campaignId, objectiveType);
              }
            }
            console.log(`[get_creative_fatigue] Got objectives for ${campaignObjectives.size / 2} campaigns`);
          } else {
            console.log(`[get_creative_fatigue] Campaigns API returned ${campaignsResp.status}`);
          }
        } catch (err) {
          console.error('[get_creative_fatigue] Campaign objectives fetch error:', err);
        }

        // Step 3: Analyze each creative for fatigue signals
        const fatigueAnalysis: Array<{
          creativeId: string;
          creativeName: string;
          campaignId?: string;
           objectiveType?: string;
          primaryMetric?: string;
          status: 'healthy' | 'warning' | 'fatigued';
          signals: string[];
          metrics: {
            totalImpressions: number;
            totalSpend: number;
            totalLeads: number;
            avgCtr: number;
            avgCpl: number;
            ctrTrend: number;
            cplTrend: number;
            impressionTrend: number;
          };
          recommendation: string;
          dailyData: Array<{ date: string; ctr: number; cpl: number; impressions: number }>;
        }> = [];

        for (const [creativeUrn, dailyData] of creativeDaily.entries()) {
          // Sort by date
          dailyData.sort((a, b) => a.date.localeCompare(b.date));

          // Calculate totals
          const totalImpressions = dailyData.reduce((sum, d) => sum + d.impressions, 0);
          const totalClicks = dailyData.reduce((sum, d) => sum + d.clicks, 0);
          const totalSpend = dailyData.reduce((sum, d) => sum + d.spend, 0);
          const totalLeads = dailyData.reduce((sum, d) => sum + d.leads, 0);

          // Skip low-volume creatives
          if (totalImpressions < minImpressions) continue;

          const avgCtr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;
          const avgCpl = totalLeads > 0 ? totalSpend / totalLeads : 0;

          // Calculate weekly trends (compare last 7 days vs previous 7 days)
          const last7 = dailyData.slice(-7);
          const prev7 = dailyData.slice(-14, -7);

          const last7Impr = last7.reduce((sum, d) => sum + d.impressions, 0);
          const last7Clicks = last7.reduce((sum, d) => sum + d.clicks, 0);
          const last7Spend = last7.reduce((sum, d) => sum + d.spend, 0);
          const last7Leads = last7.reduce((sum, d) => sum + d.leads, 0);

          const prev7Impr = prev7.reduce((sum, d) => sum + d.impressions, 0);
          const prev7Clicks = prev7.reduce((sum, d) => sum + d.clicks, 0);
          const prev7Spend = prev7.reduce((sum, d) => sum + d.spend, 0);
          const prev7Leads = prev7.reduce((sum, d) => sum + d.leads, 0);

          const last7Ctr = last7Impr > 0 ? (last7Clicks / last7Impr) * 100 : 0;
          const prev7Ctr = prev7Impr > 0 ? (prev7Clicks / prev7Impr) * 100 : 0;
          const last7Cpl = last7Leads > 0 ? last7Spend / last7Leads : 0;
          const prev7Cpl = prev7Leads > 0 ? prev7Spend / prev7Leads : 0;

          // Calculate trend percentages
          const ctrTrend = prev7Ctr > 0 ? ((last7Ctr - prev7Ctr) / prev7Ctr) * 100 : 0;
          const cplTrend = prev7Cpl > 0 ? ((last7Cpl - prev7Cpl) / prev7Cpl) * 100 : 0;
          const impressionTrend = prev7Impr > 0 ? ((last7Impr - prev7Impr) / prev7Impr) * 100 : 0;

          // Get campaign/objective info for this creative (needed for objective-specific fatigue detection)
          const creativeMeta = creativeMetadata.get(creativeUrn);
          const campaignUrn = creativeMeta?.campaignUrn || '';
          const campaignId = campaignUrn.split(':').pop() || '';
          // Try both URN and ID lookup for objectiveType
          const objectiveType = campaignObjectives.get(campaignUrn) || campaignObjectives.get(campaignId) || '';

          // Detect fatigue signals - OBJECTIVE-SPECIFIC LOGIC
          const signals: string[] = [];
          let status: 'healthy' | 'warning' | 'fatigued' = 'healthy';
          let primaryMetric = 'CTR'; // Default primary metric

          // Apply different thresholds and focus metrics based on campaign objective
          if (objectiveType === 'LEAD_GENERATION') {
            // Lead Generation: Focus primarily on CPL (Cost Per Lead)
            primaryMetric = 'CPL';
            const cplThreshold = cplIncreaseThreshold * 0.8; // More sensitive to CPL changes (24% instead of 30%)

            if (cplTrend > cplThreshold && totalLeads > 0) {
              signals.push(`CPL increased ${cplTrend.toFixed(0)}% ($${prev7Cpl.toFixed(0)} → $${last7Cpl.toFixed(0)}) - Lead costs rising`);
              status = cplTrend > cplThreshold * 1.5 ? 'fatigued' : 'warning';
            }
            // Secondary check: CTR with higher tolerance
            if (ctrTrend < -ctrDeclineThreshold * 1.25 && status !== 'fatigued') {
              signals.push(`CTR declined ${Math.abs(ctrTrend).toFixed(0)}% (${prev7Ctr.toFixed(2)}% → ${last7Ctr.toFixed(2)}%)`);
              if (status === 'healthy') status = 'warning';
            }
          } else if (objectiveType === 'ENGAGEMENT') {
            // Engagement: Focus primarily on CTR (Click-Through Rate)
            primaryMetric = 'CTR';
            const ctrThreshold = ctrDeclineThreshold * 0.8; // More sensitive to CTR changes (16% instead of 20%)

            if (ctrTrend < -ctrThreshold) {
              signals.push(`CTR declined ${Math.abs(ctrTrend).toFixed(0)}% (${prev7Ctr.toFixed(2)}% → ${last7Ctr.toFixed(2)}%) - Engagement dropping`);
              status = ctrTrend < -ctrThreshold * 1.5 ? 'fatigued' : 'warning';
            }
            // Secondary check: Impression trend
            if (impressionTrend < -30 && status !== 'fatigued') {
              signals.push(`Impressions dropped ${Math.abs(impressionTrend).toFixed(0)}% - Reach declining`);
              if (status === 'healthy') status = 'warning';
            }
          } else {
            // Default/Other objectives: Use balanced approach
            if (ctrTrend < -ctrDeclineThreshold) {
              signals.push(`CTR declined ${Math.abs(ctrTrend).toFixed(0)}% (${prev7Ctr.toFixed(2)}% → ${last7Ctr.toFixed(2)}%)`);
              status = ctrTrend < -ctrDeclineThreshold * 1.5 ? 'fatigued' : 'warning';
            }

            if (cplTrend > cplIncreaseThreshold && totalLeads > 0) {
              signals.push(`CPL increased ${cplTrend.toFixed(0)}% ($${prev7Cpl.toFixed(0)} → $${last7Cpl.toFixed(0)})`);
              status = cplTrend > cplIncreaseThreshold * 1.5 ? 'fatigued' : status === 'fatigued' ? 'fatigued' : 'warning';
            }

            if (impressionTrend < -30 && last7Impr < 500) {
              signals.push(`Impressions dropped ${Math.abs(impressionTrend).toFixed(0)}% - losing auction competitiveness`);
              if (status !== 'fatigued') status = 'warning';
            }
          }

          // Generate objective-specific recommendation
          let recommendation = 'Creative performing well - no action needed';
          if (status === 'fatigued') {
            if (objectiveType === 'LEAD_GENERATION') {
              recommendation = 'Lead costs too high - pause and test new creative variants with different messaging';
            } else if (objectiveType === 'ENGAGEMENT') {
              recommendation = 'Engagement declining - refresh creative with new visuals or copy';
            } else {
              recommendation = 'Consider pausing this creative and launching new variants';
            }
          } else if (status === 'warning') {
            if (objectiveType === 'LEAD_GENERATION') {
              recommendation = 'Monitor CPL closely - prepare replacement creative optimized for leads';
            } else if (objectiveType === 'ENGAGEMENT') {
              recommendation = 'Monitor CTR closely - prepare replacement creative to maintain engagement';
            } else {
              recommendation = 'Monitor closely - prepare replacement creative';
            }
          }

          // Daily CTR/CPL for charts
          const chartData = dailyData.map(d => ({
            date: d.date,
            ctr: d.impressions > 0 ? (d.clicks / d.impressions) * 100 : 0,
            cpl: d.leads > 0 ? d.spend / d.leads : 0,
            impressions: d.impressions,
          }));

          fatigueAnalysis.push({
            creativeId: creativeUrn.split(':').pop() || '',
            creativeName: creativeNames.get(creativeUrn) || `Creative ${creativeUrn.split(':').pop()}`,
            campaignId,
            objectiveType,
            primaryMetric,
            status,
            signals,
            metrics: {
              totalImpressions,
              totalSpend,
              totalLeads,
              avgCtr,
              avgCpl,
              ctrTrend,
              cplTrend,
              impressionTrend,
            },
            recommendation,
            dailyData: chartData,
          });
        }

        // Sort by status severity
        const statusOrder = { fatigued: 0, warning: 1, healthy: 2 };
        fatigueAnalysis.sort((a, b) => statusOrder[a.status] - statusOrder[b.status]);

        // Summary stats
        const summary = {
          total: fatigueAnalysis.length,
          fatigued: fatigueAnalysis.filter(c => c.status === 'fatigued').length,
          warning: fatigueAnalysis.filter(c => c.status === 'warning').length,
          healthy: fatigueAnalysis.filter(c => c.status === 'healthy').length,
        };

        // Get unique objectives from creatives for the filter dropdown
        const uniqueObjectives = [...new Set(fatigueAnalysis.map(c => c.objectiveType).filter(Boolean))].sort();

        console.log(`[get_creative_fatigue] Complete. ${summary.fatigued} fatigued, ${summary.warning} warning, ${summary.healthy} healthy. Objectives: ${uniqueObjectives.join(', ')}`);

        return new Response(JSON.stringify({
          period: { start: startDate, end: endDate },
          thresholds: { ctrDeclineThreshold, cplIncreaseThreshold, minImpressions },
          summary,
          creatives: fatigueAnalysis,
          availableObjectives: uniqueObjectives,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_campaign_group_performance': {
        // Campaign Group Performance Report - aggregates metrics by campaign group
        // Only counts leads from LEAD_GENERATION objective campaigns
        const { accountId, dateRange } = params || {};
        const now = new Date();
        const startDate = dateRange?.start || new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || now.toISOString().split('T')[0];

        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        console.log(`[get_campaign_group_performance] Account ${accountId}, period: ${startDate} to ${endDate}`);

        // Step 1: Fetch all campaign groups for this account
        const campaignGroupMap = new Map<string, { id: string; name: string; status: string }>();

        try {
          const groupsUrl = `https://api.linkedin.com/v2/adCampaignGroupsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500`;
          const groupsResp = await fetch(groupsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (groupsResp.ok) {
            const groupsData = await groupsResp.json();
            for (const group of (groupsData.elements || [])) {
              const groupId = group.id?.toString() || '';
              const groupName = group.name || `Campaign Group ${groupId}`;
              const groupStatus = group.status || 'UNKNOWN';
              if (groupId) {
                campaignGroupMap.set(`urn:li:sponsoredCampaignGroup:${groupId}`, {
                  id: groupId,
                  name: groupName,
                  status: groupStatus
                });
              }
            }
            console.log(`[get_campaign_group_performance] Found ${campaignGroupMap.size} campaign groups`);
          } else {
            const errorText = await groupsResp.text();
            console.error(`[get_campaign_group_performance] Campaign groups API error: ${groupsResp.status}`, errorText.slice(0, 300));
            return new Response(JSON.stringify({
              error: `LinkedIn API error: ${groupsResp.status}`,
              details: errorText.slice(0, 200)
            }), {
              status: groupsResp.status,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
        } catch (err) {
          console.error('[get_campaign_group_performance] Campaign groups fetch error:', err);
        }

        // Step 2: Fetch analytics by CAMPAIGN_GROUP pivot (main metrics)
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
          `timeGranularity=ALL&pivot=CAMPAIGN_GROUP&accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=pivotValue,impressions,clicks,costInLocalCurrency&count=500`;

        // Store main metrics per group (without leads)
        const groupMainMetrics = new Map<string, { impressions: number; clicks: number; spent: number }>();

        try {
          const analyticsResp = await fetch(analyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (analyticsResp.ok) {
            const analyticsData = await analyticsResp.json();
            for (const el of (analyticsData.elements || [])) {
              const groupUrn = el.pivotValue || '';
              if (!groupUrn) continue;
              groupMainMetrics.set(groupUrn, {
                impressions: el.impressions || 0,
                clicks: el.clicks || 0,
                spent: parseFloat(el.costInLocalCurrency || '0'),
              });
            }
            console.log(`[get_campaign_group_performance] Got main metrics for ${groupMainMetrics.size} campaign groups`);
          } else {
            const errorText = await analyticsResp.text();
            console.error(`[get_campaign_group_performance] Analytics API error: ${analyticsResp.status}`, errorText.slice(0, 300));
            return new Response(JSON.stringify({
              error: `LinkedIn API error: ${analyticsResp.status}`,
              details: errorText.slice(0, 200)
            }), {
              status: analyticsResp.status,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
        } catch (err) {
          console.error('[get_campaign_group_performance] Analytics fetch error:', err);
          return new Response(JSON.stringify({
            error: 'Failed to fetch campaign group analytics',
            details: err instanceof Error ? err.message : 'Unknown error'
          }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        // Step 3: Fetch campaigns to get objectiveType + campaignGroup mapping
        const campaignInfoMap = new Map<string, { objectiveType: string; campaignGroupUrn: string }>();
        try {
          let campaignStart = 0;
          let hasMoreCampaigns = true;
          while (hasMoreCampaigns) {
            const campaignsUrl = `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500&start=${campaignStart}`;
            const campaignsResp = await fetch(campaignsUrl, {
              headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            if (campaignsResp.ok) {
              const campaignsData = await campaignsResp.json();
              const elements = campaignsData.elements || [];
              for (const c of elements) {
                const cId = c.id?.toString() || '';
                if (cId) {
                  campaignInfoMap.set(`urn:li:sponsoredCampaign:${cId}`, {
                    objectiveType: c.objectiveType || '',
                    campaignGroupUrn: c.campaignGroup || ''
                  });
                }
              }
              hasMoreCampaigns = elements.length === 500;
              campaignStart += 500;
            } else {
              hasMoreCampaigns = false;
            }
          }
          console.log(`[get_campaign_group_performance] Fetched ${campaignInfoMap.size} campaigns for lead objective filtering`);
        } catch (err) {
          console.error('[get_campaign_group_performance] Campaigns fetch error:', err);
        }

        // Step 4: Fetch CAMPAIGN-level leads analytics, filter by LEAD_GENERATION, aggregate to group
        const leadsPerGroup = new Map<string, number>();
        try {
          const leadsAnalyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
            `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
            `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
            `timeGranularity=ALL&pivot=CAMPAIGN&accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
            `fields=pivotValue,oneClickLeads&count=10000`;

          const leadsResp = await fetch(leadsAnalyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (leadsResp.ok) {
            const leadsData = await leadsResp.json();
            console.log(`[get_campaign_group_performance] Total campaign-level lead elements: ${(leadsData.elements || []).length}`);
            for (const el of (leadsData.elements || [])) {
              const campaignUrn = el.pivotValue || '';
              if (!campaignUrn) continue;
              const cInfo = campaignInfoMap.get(campaignUrn);
              const leads = el.oneClickLeads || 0;
              console.log(`[get_campaign_group_performance] Campaign ${campaignUrn}: objective=${cInfo?.objectiveType || 'NOT_FOUND'}, oneClickLeads=${leads}`);
              if (!cInfo || cInfo.objectiveType !== 'LEAD_GENERATION') continue;
              if (leads > 0) {
                const groupUrn = cInfo.campaignGroupUrn;
                leadsPerGroup.set(groupUrn, (leadsPerGroup.get(groupUrn) || 0) + leads);
              }
            }
            console.log(`[get_campaign_group_performance] Lead gen leads aggregated for ${leadsPerGroup.size} groups, totals:`, JSON.stringify(Object.fromEntries(leadsPerGroup)));
          } else {
            const errorText = await leadsResp.text();
            console.error(`[get_campaign_group_performance] Leads analytics error: ${leadsResp.status}`, errorText.slice(0, 300));
          }
        } catch (err) {
          console.error('[get_campaign_group_performance] Leads analytics fetch error:', err);
        }

        // Step 5: Build final performance array
        const groupPerformance: Array<{
          campaignGroupId: string;
          campaignGroupName: string;
          status: string;
          impressions: number;
          clicks: number;
          spent: number;
          leads: number;
          ctr: number;
          avgCpc: number;
          cpl: number;
        }> = [];

        for (const [groupUrn, metrics] of groupMainMetrics.entries()) {
          const groupInfo = campaignGroupMap.get(groupUrn);
          const groupId = groupUrn.split(':').pop() || '';
          const leads = leadsPerGroup.get(groupUrn) || 0;

          const ctr = metrics.impressions > 0 ? (metrics.clicks / metrics.impressions) * 100 : 0;
          const avgCpc = metrics.clicks > 0 ? metrics.spent / metrics.clicks : 0;
          const cpl = leads > 0 ? metrics.spent / leads : 0;

          groupPerformance.push({
            campaignGroupId: groupId,
            campaignGroupName: groupInfo?.name || `Campaign Group ${groupId}`,
            status: groupInfo?.status || 'UNKNOWN',
            impressions: metrics.impressions,
            clicks: metrics.clicks,
            spent: metrics.spent,
            leads,
            ctr,
            avgCpc,
            cpl,
          });
        }

        // Sort by spent descending
        groupPerformance.sort((a, b) => b.spent - a.spent);

        // Calculate totals
        const totals = {
          impressions: groupPerformance.reduce((sum, g) => sum + g.impressions, 0),
          clicks: groupPerformance.reduce((sum, g) => sum + g.clicks, 0),
          spent: groupPerformance.reduce((sum, g) => sum + g.spent, 0),
          leads: groupPerformance.reduce((sum, g) => sum + g.leads, 0),
        };

        return new Response(JSON.stringify({
          period: { start: startDate, end: endDate },
          totals,
          campaignGroups: groupPerformance,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_audience_expansion': {
        // Smart Audience Expander - suggests similar titles/skills based on top performers
        const { accountId, dateRange, topN } = params || {};
        const now = new Date();
        const startDate = dateRange?.start || new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || now.toISOString().split('T')[0];
        const topCount = topN || 10;

        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        console.log(`[get_audience_expansion] Account ${accountId}, period: ${startDate} to ${endDate}, top ${topCount}`);

        // Step 1: Get job title performance data
        const titleAnalyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
          `timeGranularity=ALL&pivot=MEMBER_JOB_TITLE&accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=pivotValue,impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions&count=500`;

        const titlePerformance: Array<{
          titleUrn: string;
          titleId: string;
          impressions: number;
          clicks: number;
          spend: number;
          leads: number;
          ctr: number;
          cpl: number;
        }> = [];

        try {
          const response = await fetch(titleAnalyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (response.ok) {
            const data = await response.json();
            for (const el of (data.elements || [])) {
              const titleUrn = el.pivotValue || '';
              if (!titleUrn) continue;

              const impressions = el.impressions || 0;
              const clicks = el.clicks || 0;
              const spend = parseFloat(el.costInLocalCurrency || '0');
              const leads = (el.oneClickLeads || 0);

              titlePerformance.push({
                titleUrn,
                titleId: titleUrn.split(':').pop() || '',
                impressions,
                clicks,
                spend,
                leads,
                ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
                cpl: leads > 0 ? spend / leads : Infinity,
              });
            }
          }
        } catch (err) {
          console.error('[get_audience_expansion] Title analytics fetch error:', err);
        }

        // Step 2: Get job function performance for context
        const functionAnalyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
          `timeGranularity=ALL&pivot=MEMBER_JOB_FUNCTION&accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=pivotValue,impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions&count=100`;

        const topFunctions: Array<{ functionUrn: string; leads: number; cpl: number }> = [];

        try {
          const response = await fetch(functionAnalyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (response.ok) {
            const data = await response.json();
            for (const el of (data.elements || [])) {
              const leads = (el.oneClickLeads || 0);
              const spend = parseFloat(el.costInLocalCurrency || '0');
              if (leads > 0) {
                topFunctions.push({
                  functionUrn: el.pivotValue || '',
                  leads,
                  cpl: spend / leads,
                });
              }
            }
          }
        } catch (err) {
          console.error('[get_audience_expansion] Function analytics fetch error:', err);
        }

        // Sort functions by CPL (lower is better)
        topFunctions.sort((a, b) => a.cpl - b.cpl);

        // Step 3: Identify top performing titles (by CPL, with min lead threshold)
        const titlesWithLeads = titlePerformance.filter(t => t.leads >= 1);
        titlesWithLeads.sort((a, b) => a.cpl - b.cpl);
        const topTitles = titlesWithLeads.slice(0, topCount);

        console.log(`[get_audience_expansion] Found ${titlesWithLeads.length} titles with leads, top ${topTitles.length} selected`);

        // Step 4: Resolve title names and find similar titles
        const suggestions: Array<{
          basedOn: {
            titleId: string;
            titleName: string;
            cpl: number;
            leads: number;
          };
          suggestedTitles: Array<{
            titleId: string;
            titleName: string;
            reason: string;
          }>;
        }> = [];

        // Resolve top title names via title_metadata_cache first, then API as fallback
        const titleNames = new Map<string, string>();
        const allTitleIds = topTitles.map(t => t.titleId);

        // First, try to get cached titles from Supabase (this is the primary source)
        try {
          const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
          const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
          const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
          const supabase = createClient(supabaseUrl, supabaseKey);

          const { data: cachedTitles, error: cacheError } = await supabase
            .from('title_metadata_cache')
            .select('title_id, name')
            .in('title_id', allTitleIds);

          if (cachedTitles && !cacheError) {
            for (const cached of cachedTitles) {
              if (cached.name && cached.name.trim()) {
                titleNames.set(cached.title_id, cached.name);
              }
            }
          }
          console.log(`[get_audience_expansion] Found ${titleNames.size} cached title names out of ${allTitleIds.length}`);
        } catch (cacheErr) {
          console.log('[get_audience_expansion] Cache lookup error:', cacheErr);
        }

        // Resolve missing titles via LinkedIn API (only for those not in cache)
        const missingTitleIds = allTitleIds.filter(id => !titleNames.has(id));
        console.log(`[get_audience_expansion] Need to resolve ${missingTitleIds.length} titles from API`);

        for (const titleId of missingTitleIds.slice(0, 20)) { // Limit API calls
          const titleObj = topTitles.find(t => t.titleId === titleId);
          if (!titleObj) continue;

          try {
            const titleUrl = `https://api.linkedin.com/v2/standardizedTitles/${encodeURIComponent(titleObj.titleUrn)}`;
            const response = await fetch(titleUrl, {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'X-Restli-Protocol-Version': '2.0.0',
              }
            });

            if (response.ok) {
              const data = await response.json();
              const name = data.name?.localized?.en_US || data.name || null;
              if (name && typeof name === 'string' && name.trim()) {
                titleNames.set(titleId, name);
                
                // Also save to cache for future use
                try {
                  const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2');
                  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
                  const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
                  const supabase = createClient(supabaseUrl, supabaseKey);
                  
                  await supabase.from('title_metadata_cache').upsert({
                    title_id: titleId,
                    name: name,
                  }, { onConflict: 'title_id' });
                } catch (saveErr) {
                  // Ignore cache save errors
                }
              }
            } else if (response.status === 403) {
              console.log(`[get_audience_expansion] Titles API access denied (403) for ${titleId}`);
              // Don't set a fallback - we'll handle unknown titles at the end
            } else {
              console.log(`[get_audience_expansion] Title API returned ${response.status} for ${titleId}`);
            }
          } catch (err) {
            console.log(`[get_audience_expansion] Title name lookup error for ${titleId}:`, err);
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }

        console.log(`[get_audience_expansion] Resolved ${titleNames.size} total title names`)

        // Then, search for similar titles for the top 5
        for (const title of topTitles.slice(0, 5)) {
          const name = titleNames.get(title.titleId) || `Title ${title.titleId}`;
          
          try {
            // Search for similar titles
            const searchUrl = `https://api.linkedin.com/v2/standardizedTitles?q=search&keywords=${encodeURIComponent(name.split(' ')[0])}&count=20`;
            const searchResponse = await fetch(searchUrl, {
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'X-Restli-Protocol-Version': '2.0.0',
              }
            });

            if (searchResponse.ok) {
              const searchData = await searchResponse.json();
              const similarTitles: Array<{ titleId: string; titleName: string; reason: string }> = [];

              for (const st of (searchData.elements || []).slice(0, 5)) {
                const stId = st.id?.toString() || st.$URN?.split(':').pop();
                const stName = st.name?.localized?.en_US || st.name || '';

                // Skip if it's the same title or already in targeting
                if (stId === title.titleId) continue;
                if (titlePerformance.some(t => t.titleId === stId)) continue;

                similarTitles.push({
                  titleId: stId,
                  titleName: stName,
                  reason: `Similar to "${name}" (top performer with $${title.cpl.toFixed(0)} CPL)`,
                });
              }

              if (similarTitles.length > 0) {
                suggestions.push({
                  basedOn: {
                    titleId: title.titleId,
                    titleName: name,
                    cpl: title.cpl,
                    leads: title.leads,
                  },
                  suggestedTitles: similarTitles,
                });
              }
            }
          } catch (err) {
            console.log(`[get_audience_expansion] Title search error for ${title.titleId}:`, err);
          }

          // Small delay between API calls
          await new Promise(resolve => setTimeout(resolve, 100));
        }

        // Step 5: Generate function-based suggestions
        const functionSuggestions: Array<{
          functionName: string;
          currentPerformance: { leads: number; cpl: number };
          suggestion: string;
        }> = [];

        // Job function name mapping (simplified)
        const functionNames: Record<string, string> = {
          'urn:li:function:1': 'Accounting', 'urn:li:function:2': 'Administrative',
          'urn:li:function:3': 'Arts & Design', 'urn:li:function:4': 'Business Development',
          'urn:li:function:5': 'Community & Social Services', 'urn:li:function:6': 'Consulting',
          'urn:li:function:7': 'Education', 'urn:li:function:8': 'Engineering',
          'urn:li:function:9': 'Entrepreneurship', 'urn:li:function:10': 'Finance',
          'urn:li:function:11': 'Healthcare Services', 'urn:li:function:12': 'Human Resources',
          'urn:li:function:13': 'Information Technology', 'urn:li:function:14': 'Legal',
          'urn:li:function:15': 'Marketing', 'urn:li:function:16': 'Media & Communications',
          'urn:li:function:17': 'Military & Protective Services', 'urn:li:function:18': 'Operations',
          'urn:li:function:19': 'Product Management', 'urn:li:function:20': 'Program & Project Management',
          'urn:li:function:21': 'Purchasing', 'urn:li:function:22': 'Quality Assurance',
          'urn:li:function:23': 'Real Estate', 'urn:li:function:24': 'Research',
          'urn:li:function:25': 'Sales', 'urn:li:function:26': 'Support',
        };

        for (const func of topFunctions.slice(0, 3)) {
          const funcName = functionNames[func.functionUrn] || func.functionUrn;
          functionSuggestions.push({
            functionName: funcName,
            currentPerformance: { leads: func.leads, cpl: func.cpl },
            suggestion: `Expand targeting within ${funcName} - currently your best performing function at $${func.cpl.toFixed(0)} CPL`,
          });
        }

        // Summary
        const totalSuggestedTitles = suggestions.reduce((sum, s) => sum + s.suggestedTitles.length, 0);

        console.log(`[get_audience_expansion] Complete. ${suggestions.length} expansion groups, ${totalSuggestedTitles} suggested titles`);

        // Filter out titles without resolved names - only show titles with proper names
        const titlesWithNames = topTitles.slice(0, 10)
          .map(t => ({
            ...t,
            titleName: titleNames.get(t.titleId) || null,
          }))
          .filter(t => t.titleName && !t.titleName.startsWith('Title '));

        // If we have fewer than expected, add the ones with IDs but mark them clearly
        const titlesToShow = titlesWithNames.length > 0 
          ? titlesWithNames 
          : topTitles.slice(0, 10).map(t => ({
              ...t,
              titleName: titleNames.get(t.titleId) || `Unknown (ID: ${t.titleId})`,
            }));

        console.log(`[get_audience_expansion] Returning ${titlesToShow.length} titles with names`);

        return new Response(JSON.stringify({
          period: { start: startDate, end: endDate },
          topPerformers: {
            titles: titlesToShow,
            functions: topFunctions.slice(0, 5).map(f => ({
              ...f,
              functionName: functionNames[f.functionUrn] || f.functionUrn,
            })),
          },
          suggestions,
          functionSuggestions,
          summary: {
            totalTitlesAnalyzed: titlePerformance.length,
            titlesWithLeads: titlesWithLeads.length,
            expansionSuggestions: totalSuggestedTitles,
          },
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_company_influence': {
        // Company Influence Report - uses EXACT same pattern as working get_company_demographic
        const { accountId, dateRange, minImpressions } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const impressionThreshold = minImpressions || 100;

        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        console.log(`[get_company_influence] Account ${accountId}, period: ${startDate} to ${endDate}`);

        // Step 1: Fetch all campaigns to get objective types (v2 API)
        const campaignsUrl = `https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=200`;
        const campaignMeta = new Map<string, { name: string; objective: string; status: string }>();

        try {
          const response = await fetch(campaignsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });
          if (response.ok) {
            const data = await response.json();
            for (const c of (data.elements || [])) {
              const id = c.id?.toString();
              if (id) {
                campaignMeta.set(id, {
                  name: c.name || `Campaign ${id}`,
                  objective: c.objectiveType || 'UNKNOWN',
                  status: c.status || 'UNKNOWN',
                });
              }
            }
          }
        } catch (err) {
          console.error('[get_company_influence] Campaign fetch error:', err);
        }

        console.log(`[get_company_influence] Found ${campaignMeta.size} campaigns`);

        // Step 2: Fetch company analytics (v2 API - same as demographic)
        const companyData = new Map<string, {
          companyUrn: string;
          companyName: string;
          totalImpressions: number;
          totalClicks: number;
          totalSpend: number;
          totalLeads: number;
          totalFormOpens: number;
          objectiveMix: Set<string>;
        }>();

        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=ALL&` +
          `pivot=MEMBER_COMPANY&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,oneClickLeadFormOpens,pivotValue&` +
          `count=10000`;

        try {
          const response = await fetch(analyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (response.ok) {
            const data = await response.json();
            console.log(`[get_company_influence] Analytics returned ${(data.elements || []).length} entries`);

            for (const el of (data.elements || [])) {
              const companyUrn = el.pivotValue || '';
              if (!companyUrn) continue;

              const impressions = el.impressions || 0;
              const clicks = el.clicks || 0;
              const spend = parseFloat(el.costInLocalCurrency || '0');
              const leads = (el.oneClickLeads || 0);
              const formOpens = el.oneClickLeadFormOpens || 0;

              let company = companyData.get(companyUrn);
              if (!company) {
                company = {
                  companyUrn,
                  companyName: '',
                  totalImpressions: 0,
                  totalClicks: 0,
                  totalSpend: 0,
                  totalLeads: 0,
                  totalFormOpens: 0,
                  objectiveMix: new Set(),
                };
                companyData.set(companyUrn, company);
              }

              company.totalImpressions += impressions;
              company.totalClicks += clicks;
              company.totalSpend += spend;
              company.totalLeads += leads;
              company.totalFormOpens += formOpens;
            }
          } else {
            const errorText = await response.text();
            console.error(`[get_company_influence] Analytics API error: ${response.status}`, errorText);
          }
        } catch (err) {
          console.error('[get_company_influence] Analytics fetch error:', err);
        }

        console.log(`[get_company_influence] Found ${companyData.size} unique companies`);

        // Step 3: Three-step company name resolution pipeline
        // Step 3A: Load cached names from Supabase first
        // Step 3B: Query LinkedIn API only for missing IDs
        // Step 3C: Upsert resolved names to cache
        
        const companyUrns = Array.from(companyData.keys()).slice(0, 200);
        const companyNames = new Map<string, string>();

        console.log(`[get_company_influence] Resolving names for ${companyUrns.length} companies...`);

        // Extract organization IDs from URNs
        const orgIdToUrn = new Map<string, string>();
        companyUrns.forEach(urn => {
          const { id } = normalizeCompanyUrn(urn);
          if (id) {
            orgIdToUrn.set(id, urn);
          }
        });
        
        const orgIds = Array.from(orgIdToUrn.keys());
        console.log(`[get_company_influence] Extracted ${orgIds.length} valid org IDs from ${companyUrns.length} URNs`);

        // Step 3A: Load cached names from Supabase first
        try {
          const { data: cached, error: cacheError } = await supabaseClient
            .from('linkedin_company_cache')
            .select('org_id, name, vanity_name')
            .in('org_id', orgIds);

          if (!cacheError && cached) {
            console.log(`[get_company_influence] Loaded ${cached.length} cached company names`);
            cached.forEach((row: { org_id: string; name: string; vanity_name: string | null }) => {
              const displayName = row.name || row.vanity_name || '';
              if (displayName) {
                companyNames.set(row.org_id, displayName);
                companyNames.set(`urn:li:organization:${row.org_id}`, displayName);
                companyNames.set(`urn:li:company:${row.org_id}`, displayName);
                companyNames.set(`urn:li:memberCompany:${row.org_id}`, displayName);
              }
            });
          } else if (cacheError) {
            console.error('[get_company_influence] Cache lookup error:', cacheError);
          }
        } catch (e) {
          console.error('[get_company_influence] Cache lookup error:', e);
        }

        // Step 3B: Only query LinkedIn for IDs not in cache
        const idsMissing = orgIds.filter(id => !companyNames.has(id));
        console.log(`[get_company_influence] ${orgIds.length - idsMissing.length} from cache, ${idsMissing.length} need API lookup`);

        // Track if name resolution failed due to permissions
        let namesResolutionFailed = false;
        let namesResolutionError: string | null = null;

        // Use batch organizationsLookup for missing IDs (same approach as working get_company_demographic)
        if (idsMissing.length > 0) {
          console.log(`[get_company_influence] Resolving ${idsMissing.length} org names via batch lookup...`);

          const idsToResolve = idsMissing.slice(0, 500);
          let successCount = 0;
          const newlyResolved: Array<{ id: string; name: string; vanityName: string | null }> = [];

          // Batch fetch organization data (same as get_company_demographic)
          const batchSize = 50;
          for (let i = 0; i < idsToResolve.length; i += batchSize) {
            const batch = idsToResolve.slice(i, i + batchSize);
            const idsParam = batch.map((id, idx) => `ids[${idx}]=${id}`).join('&');

            try {
              const orgResponse = await fetch(
                `https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(id,localizedName,localizedWebsite,vanityName))`,
                { headers: { 'Authorization': `Bearer ${accessToken}` } }
              );

              if (orgResponse.ok) {
                const orgData = await orgResponse.json();
                const results = orgData.results || {};

                Object.entries(results).forEach(([id, org]: [string, any]) => {
                  const originalUrn = orgIdToUrn.get(id);
                  const name = org?.localizedName || org?.vanityName;
                  const vanityName = org?.vanityName || null;

                  if (name) {
                    if (originalUrn) companyNames.set(originalUrn, name);
                    companyNames.set(`urn:li:organization:${id}`, name);
                    companyNames.set(`urn:li:company:${id}`, name);
                    companyNames.set(`urn:li:memberCompany:${id}`, name);
                    companyNames.set(id, name);
                    successCount++;
                    newlyResolved.push({ id, name, vanityName });
                  }
                });
              } else {
                const errorText = await orgResponse.text();
                console.log(`[get_company_influence] Org lookup batch failed: ${orgResponse.status}`, errorText.slice(0, 200));
                if (orgResponse.status === 403) {
                  namesResolutionFailed = true;
                  namesResolutionError = errorText.slice(0, 200);
                }
              }
            } catch (e) {
              console.log('[get_company_influence] Organization lookup failed:', e);
            }
          }

          console.log(`[get_company_influence] Batch lookups complete: ${successCount} resolved`);
          
          // Step 3C: Upsert newly resolved names to cache
          if (newlyResolved.length > 0) {
            console.log(`[get_company_influence] Caching ${newlyResolved.length} newly resolved names...`);
            try {
              const upsertData = newlyResolved.map(r => ({
                org_id: r.id,
                name: r.name,
                vanity_name: r.vanityName,
                source: 'linkedin_org_api',
                last_seen_at: new Date().toISOString(),
              }));
              
              const { error: upsertError } = await supabaseClient
                .from('linkedin_company_cache')
                .upsert(upsertData, { onConflict: 'org_id' });
              
              if (upsertError) {
                console.error('[get_company_influence] Cache upsert error:', upsertError);
              } else {
                console.log(`[get_company_influence] Cached ${newlyResolved.length} company names`);
              }
            } catch (e) {
              console.error('[get_company_influence] Cache upsert error:', e);
            }
          }
          
          // Only mark as failed if ALL lookups failed with 403
          if (successCount === 0 && namesResolutionFailed) {
            namesResolutionError = 'All organization lookups returned 403 Forbidden';
          } else if (successCount > 0) {
            namesResolutionFailed = false;
          }
        }

        console.log(`[get_company_influence] FINAL: Resolved ${companyNames.size} company names out of ${companyUrns.length}`);

        // Step 4: Fetch campaign-level breakdown per company (using per-campaign analytics)
        // Fetch analytics for each active campaign to build company breakdown
        const campaignCompanyData = new Map<string, Map<string, {
          campaignId: string;
          campaignName: string;
          objective: string;
          impressions: number;
          clicks: number;
          spend: number;
          leads: number;
        }>>();

        // Only process top 50 campaigns to avoid rate limits
        const campaignIds = Array.from(campaignMeta.keys()).slice(0, 50);
        console.log(`[get_company_influence] Fetching company breakdown for ${campaignIds.length} campaigns...`);

        for (let i = 0; i < campaignIds.length; i += 5) {
          const batch = campaignIds.slice(i, i + 5);
          
          await Promise.all(batch.map(async (campaignId) => {
            const meta = campaignMeta.get(campaignId);
            if (!meta) return;

            try {
              const campaignAnalyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
                `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
                `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
                `timeGranularity=ALL&pivot=MEMBER_COMPANY&campaigns[0]=urn:li:sponsoredCampaign:${campaignId}&` +
                `fields=pivotValue,impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions&count=1000`;

              const response = await fetch(campaignAnalyticsUrl, {
                headers: { 'Authorization': `Bearer ${accessToken}` }
              });

              if (response.ok) {
                const data = await response.json();
                for (const el of (data.elements || [])) {
                  const companyUrn = el.pivotValue || '';
                  if (!companyUrn || !companyData.has(companyUrn)) continue;

                  if (!campaignCompanyData.has(companyUrn)) {
                    campaignCompanyData.set(companyUrn, new Map());
                  }

                  const existing = campaignCompanyData.get(companyUrn)!.get(campaignId);
                  const impressions = el.impressions || 0;
                  const clicks = el.clicks || 0;
                  const spend = parseFloat(el.costInLocalCurrency || '0');
                  const leads = (el.oneClickLeads || 0);

                  if (existing) {
                    existing.impressions += impressions;
                    existing.clicks += clicks;
                    existing.spend += spend;
                    existing.leads += leads;
                  } else {
                    campaignCompanyData.get(companyUrn)!.set(campaignId, {
                      campaignId,
                      campaignName: meta.name,
                      objective: meta.objective,
                      impressions,
                      clicks,
                      spend,
                      leads,
                    });
                  }
                }
              }
            } catch (err) {
              // Silent fail for individual campaign lookups
            }
          }));
        }

        console.log(`[get_company_influence] Built campaign breakdown for ${campaignCompanyData.size} companies`);

        // Step 5: Add objective data from campaigns (aggregate by campaign objective)
        const allObjectives = Array.from(campaignMeta.values()).map(c => c.objective);
        const uniqueObjectives = [...new Set(allObjectives)];

        // Step 6: Build final report with engagement scoring
        const companies: Array<{
          companyUrn: string;
          companyName: string;
          engagementScore: number;
          totalImpressions: number;
          totalClicks: number;
          totalSpend: number;
          totalLeads: number;
          totalFormOpens: number;
          ctr: number;
          cpl: number;
          campaignDepth: number;
          objectiveTypes: string[];
          campaignBreakdown: Array<{
            campaignId: string;
            campaignName: string;
            objective: string;
            impressions: number;
            clicks: number;
            spend: number;
            leads: number;
          }>;
        }> = [];

        for (const [companyUrn, data] of companyData.entries()) {
          // Filter by minimum impressions
          if (data.totalImpressions < impressionThreshold) continue;

          // Calculate engagement score
          const engagementScore = (data.totalLeads * 100) + (data.totalClicks * 5) + (data.totalImpressions * 0.01);

          // Get company name - use multi-key lookup
          const { id: companyId } = normalizeCompanyUrn(companyUrn);
          const lookupKeys = [
            companyUrn,
            companyId ?? '',
            `urn:li:organization:${companyId}`,
            `urn:li:company:${companyId}`,
            `urn:li:memberCompany:${companyId}`,
          ].filter(Boolean);
          
          let companyName = lookupKeys.map(k => companyNames.get(k)).find(Boolean);
          
          // Final fallback: show "Company" + ID from URN
          if (!companyName) {
            companyName = companyId ? `Company ${companyId}` : 'Unknown Company';
          }

          // Get campaign breakdown for this company
          const breakdown = campaignCompanyData.get(companyUrn);
          const campaignBreakdown = breakdown ? Array.from(breakdown.values()) : [];

          // Get unique objectives from this company's campaigns
          const companyObjectives = campaignBreakdown.length > 0 
            ? [...new Set(campaignBreakdown.map(c => c.objective))]
            : uniqueObjectives;

          companies.push({
            companyUrn,
            companyName,
            engagementScore: Math.round(engagementScore),
            totalImpressions: data.totalImpressions,
            totalClicks: data.totalClicks,
            totalSpend: data.totalSpend,
            totalLeads: data.totalLeads,
            totalFormOpens: data.totalFormOpens,
            ctr: data.totalImpressions > 0 ? (data.totalClicks / data.totalImpressions) * 100 : 0,
            cpl: data.totalLeads > 0 ? data.totalSpend / data.totalLeads : 0,
            campaignDepth: campaignBreakdown.length || uniqueObjectives.length,
            objectiveTypes: companyObjectives,
            campaignBreakdown: campaignBreakdown.sort((a, b) => b.impressions - a.impressions),
          });
        }

        // Sort by engagement score
        companies.sort((a, b) => b.engagementScore - a.engagementScore);

        // Calculate summary metrics
        const summary = {
          totalCompanies: companies.length,
          companiesEngaged: companies.filter(c => c.totalClicks > 0).length,
          companiesConverted: companies.filter(c => c.totalLeads > 0).length,
          totalImpressions: companies.reduce((sum, c) => sum + c.totalImpressions, 0),
          totalClicks: companies.reduce((sum, c) => sum + c.totalClicks, 0),
          totalSpend: companies.reduce((sum, c) => sum + c.totalSpend, 0),
          totalLeads: companies.reduce((sum, c) => sum + c.totalLeads, 0),
        };

        // Objective breakdown — aggregate metrics from per-company campaign breakdowns
        const objectiveStats = new Map<string, { companies: number; impressions: number; clicks: number; spend: number; leads: number }>();
        for (const company of companies) {
          const seenObjectives = new Set<string>();
          for (const cb of company.campaignBreakdown) {
            const obj = cb.objective;
            if (!obj) continue;
            const stats = objectiveStats.get(obj) || { companies: 0, impressions: 0, clicks: 0, spend: 0, leads: 0 };
            if (!seenObjectives.has(obj)) { stats.companies++; seenObjectives.add(obj); }
            stats.impressions += cb.impressions || 0;
            stats.clicks += cb.clicks || 0;
            stats.spend += cb.spend || 0;
            stats.leads += cb.leads || 0;
            objectiveStats.set(obj, stats);
          }
          // Fallback: if no campaign breakdown, just count company per objective
          if (company.campaignBreakdown.length === 0) {
            for (const obj of company.objectiveTypes) {
              const stats = objectiveStats.get(obj) || { companies: 0, impressions: 0, clicks: 0, spend: 0, leads: 0 };
              stats.companies++;
              objectiveStats.set(obj, stats);
            }
          }
        }

        console.log(`[get_company_influence] FINAL: Resolved ${companyNames.size} company names. Resolution failed: ${namesResolutionFailed}`);
        console.log(`[get_company_influence] Complete. ${companies.length} companies above threshold`);

        return new Response(JSON.stringify({
          period: { start: startDate, end: endDate },
          summary,
          companies: companies.slice(0, 500), // Limit response size
          objectiveBreakdown: Array.from(objectiveStats.entries()).map(([objective, stats]) => ({
            objective,
            ...stats,
          })),
          metadata: {
            accountId,
            impressionThreshold,
            totalCampaignsAnalyzed: campaignMeta.size,
            namesResolutionFailed,
            namesResolutionError,
            namesResolvedCount: companyNames.size,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_company_engagement_timeline': {
        // Company Engagement Timeline - uses EXACT same v2 API pattern as working get_company_demographic
        const { accountId, dateRange, companyIds } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];

        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        console.log(`[get_company_engagement_timeline] Account ${accountId}, period: ${startDate} to ${endDate}`);

        // Step 1: Fetch daily company analytics with MEMBER_COMPANY pivot (v2 API - same as demographic)
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=DAILY&` +
          `pivot=MEMBER_COMPANY&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=dateRange,pivotValue,impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions&` +
          `count=10000`;

        let allElements: any[] = [];
        try {
          const response = await fetch(analyticsUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` }
          });

          if (response.ok) {
            const data = await response.json();
            allElements = data.elements || [];
            console.log(`[get_company_engagement_timeline] Fetched ${allElements.length} daily records`);
          } else {
            const errorText = await response.text();
            console.error(`[get_company_engagement_timeline] API error: ${response.status}`, errorText.slice(0, 300));
            return new Response(JSON.stringify({
              error: `LinkedIn API error: ${response.status}`,
              details: errorText.slice(0, 200)
            }), {
              status: response.status,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }
        } catch (err) {
          console.error('[get_company_engagement_timeline] Fetch error:', err);
          return new Response(JSON.stringify({ 
            error: 'Failed to fetch analytics data',
            details: err instanceof Error ? err.message : 'Unknown error'
          }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        // Step 2: Aggregate data by date and company
        const dailyData = new Map<string, Map<string, {
          impressions: number;
          clicks: number;
          spend: number;
          leads: number;
        }>>();

        const companyTotals = new Map<string, {
          impressions: number;
          clicks: number;
          spend: number;
          leads: number;
        }>();

        for (const el of allElements) {
          // v2 API returns pivotValue
          const companyUrn = el.pivotValue || '';
          if (!companyUrn) continue;

          // Extract date from dateRange
          const dr = el.dateRange?.start;
          if (!dr) continue;
          const dateKey = `${dr.year}-${String(dr.month).padStart(2, '0')}-${String(dr.day).padStart(2, '0')}`;

          const impressions = el.impressions || 0;
          const clicks = el.clicks || 0;
          const spend = parseFloat(el.costInLocalCurrency || '0');
          const leads = (el.oneClickLeads || 0);

          // Update daily data
          if (!dailyData.has(dateKey)) {
            dailyData.set(dateKey, new Map());
          }
          const dayMap = dailyData.get(dateKey)!;
          const existing = dayMap.get(companyUrn) || { impressions: 0, clicks: 0, spend: 0, leads: 0 };
          dayMap.set(companyUrn, {
            impressions: existing.impressions + impressions,
            clicks: existing.clicks + clicks,
            spend: existing.spend + spend,
            leads: existing.leads + leads,
          });

          // Update company totals
          const total = companyTotals.get(companyUrn) || { impressions: 0, clicks: 0, spend: 0, leads: 0 };
          companyTotals.set(companyUrn, {
            impressions: total.impressions + impressions,
            clicks: total.clicks + clicks,
            spend: total.spend + spend,
            leads: total.leads + leads,
          });
        }

        // Step 3: Three-step company name resolution pipeline
        // Step 3A: Load cached names from Supabase first
        // Step 3B: Query LinkedIn API only for missing IDs
        // Step 3C: Upsert resolved names to cache
        
        const topCompanyUrns = Array.from(companyTotals.entries())
          .sort((a, b) => b[1].impressions - a[1].impressions)
          .slice(0, 100)
          .map(([urn]) => urn);

        const companyNames = new Map<string, string>();
        const orgIdToUrn = new Map<string, string>();
        let namesResolutionFailed = false;
        let namesResolutionError: string | null = null;

        // Use normalizeCompanyUrn to extract IDs from all URN formats
        topCompanyUrns.forEach(urn => {
          const { id, originalUrn } = normalizeCompanyUrn(urn);
          if (id) {
            orgIdToUrn.set(id, originalUrn);
          }
        });

        const orgIds = Array.from(orgIdToUrn.keys());
        console.log(`[get_company_engagement_timeline] Extracted ${orgIds.length} valid org IDs from ${topCompanyUrns.length} URNs`);

        // Step 3A: Load cached names from Supabase first
        try {
          const { data: cached, error: cacheError } = await supabaseClient
            .from('linkedin_company_cache')
            .select('org_id, name, vanity_name')
            .in('org_id', orgIds);

          if (!cacheError && cached) {
            console.log(`[get_company_engagement_timeline] Loaded ${cached.length} cached company names`);
            cached.forEach((row: { org_id: string; name: string; vanity_name: string | null }) => {
              const displayName = row.name || row.vanity_name || '';
              if (displayName) {
                companyNames.set(row.org_id, displayName);
                companyNames.set(`urn:li:organization:${row.org_id}`, displayName);
                companyNames.set(`urn:li:company:${row.org_id}`, displayName);
                companyNames.set(`urn:li:memberCompany:${row.org_id}`, displayName);
              }
            });
          } else if (cacheError) {
            console.error('[get_company_engagement_timeline] Cache lookup error:', cacheError);
          }
        } catch (e) {
          console.error('[get_company_engagement_timeline] Cache lookup error:', e);
        }

        // Step 3B: Only query LinkedIn for IDs not in cache
        const idsMissing = orgIds.filter(id => !companyNames.has(id));
        console.log(`[get_company_engagement_timeline] ${orgIds.length - idsMissing.length} from cache, ${idsMissing.length} need API lookup`);

        if (idsMissing.length > 0) {
          console.log(`[get_company_engagement_timeline] Resolving ${idsMissing.length} org names via batch lookup...`);

          const idsToResolve = idsMissing.slice(0, 500);
          let successCount = 0;
          const newlyResolved: Array<{ id: string; name: string; vanityName: string | null }> = [];

          // Batch fetch organization data (same as get_company_demographic)
          const batchSize = 50;
          for (let i = 0; i < idsToResolve.length; i += batchSize) {
            const batch = idsToResolve.slice(i, i + batchSize);
            const idsParam = batch.map((id, idx) => `ids[${idx}]=${id}`).join('&');

            try {
              const orgResponse = await fetch(
                `https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(id,localizedName,localizedWebsite,vanityName))`,
                { headers: { 'Authorization': `Bearer ${accessToken}` } }
              );

              if (orgResponse.ok) {
                const orgData = await orgResponse.json();
                const results = orgData.results || {};

                Object.entries(results).forEach(([id, org]: [string, any]) => {
                  const originalUrn = orgIdToUrn.get(id);
                  const name = org?.localizedName || org?.vanityName;
                  const vanityName = org?.vanityName || null;

                  if (name) {
                    if (originalUrn) companyNames.set(originalUrn, name);
                    companyNames.set(`urn:li:organization:${id}`, name);
                    companyNames.set(`urn:li:company:${id}`, name);
                    companyNames.set(`urn:li:memberCompany:${id}`, name);
                    companyNames.set(id, name);
                    successCount++;
                    newlyResolved.push({ id, name, vanityName });
                  }
                });
              } else {
                const errorText = await orgResponse.text();
                console.log(`[get_company_engagement_timeline] Org lookup batch failed: ${orgResponse.status}`, errorText.slice(0, 200));
                if (orgResponse.status === 403) {
                  namesResolutionFailed = true;
                  namesResolutionError = errorText.slice(0, 200);
                }
              }
            } catch (e) {
              console.log('[get_company_engagement_timeline] Organization lookup failed:', e);
            }
          }

          console.log(`[get_company_engagement_timeline] Batch lookups complete: ${successCount} resolved`);
          
          // Step 3C: Upsert newly resolved names to cache
          if (newlyResolved.length > 0) {
            console.log(`[get_company_engagement_timeline] Caching ${newlyResolved.length} newly resolved names...`);
            try {
              // Cache is service-role only (no client RLS policies)
              const upsertData = newlyResolved.map(r => ({
                org_id: r.id,
                name: r.name,
                vanity_name: r.vanityName,
                source: 'linkedin_org_api',
                last_seen_at: new Date().toISOString(),
              }));
              
              const { error: upsertError } = await supabaseClient
                .from('linkedin_company_cache')
                .upsert(upsertData, { onConflict: 'org_id' });
              
              if (upsertError) {
                console.error('[get_company_engagement_timeline] Cache upsert error:', upsertError);
              } else {
                console.log(`[get_company_engagement_timeline] Cached ${newlyResolved.length} company names`);
              }
            } catch (e) {
              console.error('[get_company_engagement_timeline] Cache upsert error:', e);
            }
          }
          
          // Only mark as failed if we have NO names at all (from cache or API)
          const totalNamesResolved = companyNames.size;
          if (totalNamesResolved === 0 && namesResolutionFailed) {
            namesResolutionFailed = true;
            namesResolutionError = 'All organization lookups returned 403 Forbidden and no cached names available';
          } else if (totalNamesResolved > 0) {
            namesResolutionFailed = false;
          }
        }

        console.log(`[get_company_engagement_timeline] FINAL: Resolved ${companyNames.size} company names. Resolution failed: ${namesResolutionFailed}`);

        // Step 4: Build timeline data
        const dates = Array.from(dailyData.keys()).sort();

        // Daily aggregates (all companies combined)
        const dailyAggregates = dates.map(date => {
          const dayMap = dailyData.get(date)!;
          let totalImpressions = 0;
          let totalClicks = 0;
          let totalSpend = 0;
          let totalLeads = 0;
          let companyCount = 0;

          dayMap.forEach((metrics) => {
            totalImpressions += metrics.impressions;
            totalClicks += metrics.clicks;
            totalSpend += metrics.spend;
            totalLeads += metrics.leads;
            companyCount++;
          });

          return {
            date,
            impressions: totalImpressions,
            clicks: totalClicks,
            spend: totalSpend,
            leads: totalLeads,
            companyCount,
            ctr: totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0,
          };
        });

        // Top companies with their daily data
        const topCompanies = topCompanyUrns.slice(0, 20).map(urn => {
          const totals = companyTotals.get(urn)!;
          
          // Use multi-key lookup
          const { id: companyId } = normalizeCompanyUrn(urn);
          const lookupKeys = [
            urn,
            companyId ?? '',
            `urn:li:organization:${companyId}`,
            `urn:li:company:${companyId}`,
            `urn:li:memberCompany:${companyId}`,
          ].filter(Boolean);
          
          let name = lookupKeys.map(k => companyNames.get(k)).find(Boolean);
          if (!name) {
            name = companyId ? `Company ${companyId}` : 'Unknown Company';
          }

          // Get daily data for this company
          const timeline = dates.map(date => {
            const dayMap = dailyData.get(date);
            const metrics = dayMap?.get(urn) || { impressions: 0, clicks: 0, spend: 0, leads: 0 };
            return {
              date,
              ...metrics,
            };
          });

          return {
            companyUrn: urn,
            companyName: name,
            totals: {
              impressions: totals.impressions,
              clicks: totals.clicks,
              spend: totals.spend,
              leads: totals.leads,
              ctr: totals.impressions > 0 ? (totals.clicks / totals.impressions) * 100 : 0,
            },
            timeline,
          };
        });

        // Summary
        const summary = {
          totalCompanies: companyTotals.size,
          totalImpressions: Array.from(companyTotals.values()).reduce((sum, c) => sum + c.impressions, 0),
          totalClicks: Array.from(companyTotals.values()).reduce((sum, c) => sum + c.clicks, 0),
          totalSpend: Array.from(companyTotals.values()).reduce((sum, c) => sum + c.spend, 0),
          totalLeads: Array.from(companyTotals.values()).reduce((sum, c) => sum + c.leads, 0),
          dateRange: { start: startDate, end: endDate },
          daysInRange: dates.length,
        };

        console.log(`[get_company_engagement_timeline] Complete. ${topCompanies.length} companies, ${dates.length} days`);

        return new Response(JSON.stringify({
          summary,
          dailyAggregates,
          topCompanies,
          metadata: {
            accountId,
            companiesResolved: companyNames.size,
            namesResolutionFailed,
            namesResolutionError,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'get_company_engagement_report': {
        // Combined Company Engagement Report - uses EXACT same pattern as working get_company_demographic
        const { accountId, dateRange, minImpressions, campaignIds } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const impressionThreshold = minImpressions || 100;

        // Parse date strings directly (same as demographic)
        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        console.log(`[get_company_engagement_report] Account ${accountId}, period: ${startDate} to ${endDate}`);

        // Step 1: Fetch company analytics with MEMBER_COMPANY pivot (SAME as demographic)
        let analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
          `dateRange.start.day=${startDay}&` +
          `dateRange.start.month=${startMonth}&` +
          `dateRange.start.year=${startYear}&` +
          `dateRange.end.day=${endDay}&` +
          `dateRange.end.month=${endMonth}&` +
          `dateRange.end.year=${endYear}&` +
          `timeGranularity=ALL&` +
          `pivot=MEMBER_COMPANY&` +
          `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
          `fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,oneClickLeads,oneClickLeadFormOpens,pivotValue&` +
          `count=10000`;

        // Add campaign filter if provided
        if (campaignIds && campaignIds.length > 0) {
          campaignIds.forEach((id: string, i: number) => {
            analyticsUrl += `&campaigns[${i}]=urn:li:sponsoredCampaign:${id}`;
          });
        }

        console.log('[get_company_engagement_report] Step 1: Fetching company analytics...');

        // Paginated fetch (same as demographic)
        let allElements: any[] = [];
        let startOffset = 0;
        const pageSize = 10000;
        let hasMore = true;

        while (hasMore) {
          const paginatedUrl = `${analyticsUrl}&start=${startOffset}`;

          const analyticsResponse = await fetch(paginatedUrl, {
            headers: { 'Authorization': `Bearer ${accessToken}` },
          });

          if (!analyticsResponse.ok) {
            const errorText = await analyticsResponse.text();
            console.error('[get_company_engagement_report] Analytics error:', analyticsResponse.status, errorText);
            return new Response(JSON.stringify({
              error: 'Failed to fetch company analytics',
              details: errorText,
              companies: []
            }), {
              status: analyticsResponse.status,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' },
            });
          }

          const analyticsData = await analyticsResponse.json();
          const pageElements = analyticsData.elements || [];
          allElements = allElements.concat(pageElements);

          console.log(`[get_company_engagement_report] Page at offset ${startOffset}: ${pageElements.length} records, total: ${allElements.length}`);

          // Continue only on a completely full page; never trust paging.total
          // (LinkedIn's offset pagination is unreliable for pivot queries and
          // re-returns rows we would double-count).
          if (pageElements.length >= pageSize) {
            startOffset += pageSize;
          } else {
            hasMore = false;
          }

          if (startOffset > 100000) {
            hasMore = false;
          }
        }

        console.log(`[get_company_engagement_report] Total: ${allElements.length} company records`);

        // Aggregate by company URN (same as demographic)
        const companyMap = new Map<string, {
          entityUrn: string;
          impressions: number;
          clicks: number;
          spend: number;
          leads: number;
          formOpens: number;
        }>();

        allElements.forEach((el: any) => {
          const entityUrn = el.pivotValue || '';
          if (!entityUrn) return;

          const existing = companyMap.get(entityUrn) || {
            entityUrn,
            impressions: 0,
            clicks: 0,
            spend: 0,
            leads: 0,
            formOpens: 0,
          };
          companyMap.set(entityUrn, {
            entityUrn,
            impressions: existing.impressions + (el.impressions || 0),
            clicks: existing.clicks + (el.clicks || 0),
            spend: existing.spend + parseFloat(el.costInLocalCurrency || '0'),
            leads: existing.leads + (el.oneClickLeads || 0),
            formOpens: existing.formOpens + (el.oneClickLeadFormOpens || 0),
          });
        });

        console.log(`[get_company_engagement_report] Aggregated ${companyMap.size} unique companies`);

        // Step 2: Resolve company names via Organization Lookup (SAME as demographic)
        const companyNames = new Map<string, string>();
        const companyUrns = Array.from(companyMap.keys());

        // Extract organization IDs from URNs
        const orgIdToUrn = new Map<string, string>();
        companyUrns.forEach(urn => {
          const match = urn.match(/^urn:li:organization:(\d+)$/);
          if (match) {
            orgIdToUrn.set(match[1], urn);
          }
        });

        const orgIds = Array.from(orgIdToUrn.keys());
        console.log(`[get_company_engagement_report] Step 2: Resolving ${orgIds.length} organization names...`);

        // Batch fetch organization data (SAME as demographic)
        if (orgIds.length > 0) {
          const batchSize = 50;
          for (let i = 0; i < orgIds.length; i += batchSize) {
            const batch = orgIds.slice(i, i + batchSize);
            const idsParam = batch.map((id, idx) => `ids[${idx}]=${id}`).join('&');

            try {
              const orgResponse = await fetch(
                `https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(id,localizedName,localizedWebsite,vanityName))`,
                { headers: { 'Authorization': `Bearer ${accessToken}` } }
              );

              if (orgResponse.ok) {
                const orgData = await orgResponse.json();
                const results = orgData.results || {};

                Object.entries(results).forEach(([id, org]: [string, any]) => {
                  const urn = orgIdToUrn.get(id);
                  if (!urn) return;

                  if (org?.localizedName) {
                    companyNames.set(urn, org.localizedName);
                  }
                });
              } else {
                console.log(`[get_company_engagement_report] Org lookup batch failed: ${orgResponse.status}`);
              }
            } catch (e) {
              console.log('[get_company_engagement_report] Organization lookup error:', e);
            }
          }
        }

        console.log(`[get_company_engagement_report] Resolved ${companyNames.size} company names`);

        // Step 3: Build final report with engagement scoring
        const companies: Array<{
          companyUrn: string;
          companyName: string;
          engagementScore: number;
          impressions: number;
          clicks: number;
          spend: number;
          leads: number;
          formOpens: number;
          ctr: number;
          cpc: number;
          cpm: number;
          cpl: number;
        }> = [];

        for (const [companyUrn, data] of companyMap.entries()) {
          // Filter by minimum impressions
          if (data.impressions < impressionThreshold) continue;

          // Calculate engagement score
          const engagementScore = (data.leads * 100) + (data.clicks * 5) + (data.impressions * 0.01);

          // Get company name - use resolved name or extract from URN
          const companyName = companyNames.get(companyUrn) || extractNameFromUrn(companyUrn);

          // Calculate metrics
          const ctr = data.impressions > 0 ? (data.clicks / data.impressions) * 100 : 0;
          const cpc = data.clicks > 0 ? data.spend / data.clicks : 0;
          const cpm = data.impressions > 0 ? (data.spend / data.impressions) * 1000 : 0;
          const cpl = data.leads > 0 ? data.spend / data.leads : 0;

          companies.push({
            companyUrn,
            companyName,
            engagementScore: Math.round(engagementScore),
            impressions: data.impressions,
            clicks: data.clicks,
            spend: data.spend,
            leads: data.leads,
            formOpens: data.formOpens,
            ctr,
            cpc,
            cpm,
            cpl,
          });
        }

        // Sort by engagement score
        companies.sort((a, b) => b.engagementScore - a.engagementScore);

        // Calculate summary metrics
        const summary = {
          totalCompanies: companies.length,
          companiesEngaged: companies.filter(c => c.clicks > 0).length,
          companiesConverted: companies.filter(c => c.leads > 0).length,
          totalImpressions: companies.reduce((sum, c) => sum + c.impressions, 0),
          totalClicks: companies.reduce((sum, c) => sum + c.clicks, 0),
          totalSpend: companies.reduce((sum, c) => sum + c.spend, 0),
          totalLeads: companies.reduce((sum, c) => sum + c.leads, 0),
          avgCtr: companies.length > 0 ? companies.reduce((sum, c) => sum + c.ctr, 0) / companies.length : 0,
          avgCpc: companies.filter(c => c.clicks > 0).length > 0
            ? companies.filter(c => c.clicks > 0).reduce((sum, c) => sum + c.cpc, 0) / companies.filter(c => c.clicks > 0).length
            : 0,
        };

        // Engagement tiers
        const sortedByScore = [...companies].sort((a, b) => b.engagementScore - a.engagementScore);
        const hotThreshold = sortedByScore[Math.floor(sortedByScore.length * 0.1)]?.engagementScore || Infinity;
        const warmThreshold = sortedByScore[Math.floor(sortedByScore.length * 0.3)]?.engagementScore || 0;

        const engagementTiers = {
          hot: companies.filter(c => c.engagementScore >= hotThreshold && c.leads > 0).length,
          warm: companies.filter(c => c.engagementScore >= warmThreshold && c.engagementScore < hotThreshold).length,
          cold: companies.filter(c => c.engagementScore < warmThreshold).length,
        };

        console.log(`[get_company_engagement_report] Complete. ${companies.length} companies, ${companyNames.size} names resolved`);

        return new Response(JSON.stringify({
          period: { start: startDate, end: endDate },
          summary,
          engagementTiers,
          companies: companies.slice(0, 500),
          metadata: {
            accountId,
            impressionThreshold,
            namesResolved: companyNames.size,
            namesUnresolved: companies.length - companyNames.size,
          }
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      case 'update_company_name': {
        // Manual override for company names - stores in cache with source='manual'
        const { orgId, name, source = 'manual' } = params || {};

        if (!orgId || !name) {
          return new Response(JSON.stringify({ error: 'orgId and name are required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        console.log(`[update_company_name] Saving name for ${orgId}: "${name}" (source: ${source})`);

        try {
          // Cache is service-role only (no client RLS policies)
          const { data, error } = await supabaseClient
            .from('linkedin_company_cache')
            .upsert({
              org_id: orgId,
              name: name.trim(),
              source,
              last_seen_at: new Date().toISOString()
            }, { onConflict: 'org_id' })
            .select()
            .single();

          if (error) throw error;

          console.log(`[update_company_name] Saved name for ${orgId}: "${name}" (source: ${source})`);

          return new Response(JSON.stringify({ success: true, data }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        } catch (e) {
          console.error('[update_company_name] Error:', e);
          return new Response(JSON.stringify({ error: 'Failed to save company name' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
      }

      case 'get_budget_pacing_summary': {
        // Lightweight multi-account budget pacing summary
        const { accountIds } = params || {};
        if (!accountIds || !Array.isArray(accountIds) || accountIds.length === 0) {
          return new Response(JSON.stringify({ error: 'accountIds array required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const now = new Date();
        const year = now.getFullYear();
        const month = now.getMonth() + 1;
        const daysInMonth = new Date(year, month, 0).getDate();
        const currentDay = now.getDate();
        const daysRemaining = daysInMonth - currentDay;
        const monthStr = `${year}-${String(month).padStart(2, '0')}-01`;

        console.log(`[get_budget_pacing_summary] Fetching ${accountIds.length} accounts, month ${monthStr}`);

        // Live Google Ads spend for accounts linked to a Google Ads customer.
        const summaryOwnerId = await resolveOwnerId(req);
        const summaryLinks = googleAllowed ? await getGoogleLinks(accountIds, summaryOwnerId) : [];
        const googleSpendByAccount: Record<string, number> = {};
        const googleNameByAccount: Record<string, string | null> = {};
        if (summaryLinks.length > 0) {
          const gStart = `${year}-${String(month).padStart(2, '0')}-01`;
          const gEnd = `${year}-${String(month).padStart(2, '0')}-${String(currentDay).padStart(2, '0')}`;
          try {
            const byCustomer = await fetchGoogleSpend(
              summaryLinks.map(l => ({ customerId: l.google_customer_id, loginCustomerId: l.login_customer_id })),
              gStart, gEnd,
            );
            for (const l of summaryLinks) {
              googleNameByAccount[l.account_id] = l.google_customer_name;
              const v = byCustomer[String(l.google_customer_id).replace(/-/g, '')];
              if (v !== undefined) googleSpendByAccount[l.account_id] = v;
            }
          } catch (e) {
            console.warn('[get_budget_pacing_summary] Google spend failed:', (e as Error).message);
          }
        }

        const results = await Promise.allSettled(accountIds.map(async (acctId: string) => {

          // Monthly spend params
          const spendParams = new URLSearchParams();
          spendParams.set('q', 'analytics');
          spendParams.set('dateRange.start.day', '1');
          spendParams.set('dateRange.start.month', String(month));
          spendParams.set('dateRange.start.year', String(year));
          spendParams.set('dateRange.end.day', String(currentDay));
          spendParams.set('dateRange.end.month', String(month));
          spendParams.set('dateRange.end.year', String(year));
          spendParams.set('timeGranularity', 'MONTHLY');
          spendParams.set('pivot', 'ACCOUNT');
          spendParams.set('accounts[0]', `urn:li:sponsoredAccount:${acctId}`);
          spendParams.set('fields', 'costInLocalCurrency');

          // Last 3 full days (excluding today) - DAILY granularity
          const threeDaysAgo = new Date(now);
          threeDaysAgo.setDate(now.getDate() - 3);
          const dailyParams = new URLSearchParams();
          dailyParams.set('q', 'analytics');
          dailyParams.set('dateRange.start.day', String(threeDaysAgo.getDate()));
          dailyParams.set('dateRange.start.month', String(threeDaysAgo.getMonth() + 1));
          dailyParams.set('dateRange.start.year', String(threeDaysAgo.getFullYear()));
          // End = yesterday
          const yesterday = new Date(now);
          yesterday.setDate(now.getDate() - 1);
          dailyParams.set('dateRange.end.day', String(yesterday.getDate()));
          dailyParams.set('dateRange.end.month', String(yesterday.getMonth() + 1));
          dailyParams.set('dateRange.end.year', String(yesterday.getFullYear()));
          dailyParams.set('timeGranularity', 'DAILY');
          dailyParams.set('pivot', 'ACCOUNT');
          dailyParams.set('accounts[0]', `urn:li:sponsoredAccount:${acctId}`);
          dailyParams.set('fields', 'costInLocalCurrency,dateRange');

          const [spendRes, dailyRes, budgetRes] = await Promise.all([
            fetch(`https://api.linkedin.com/v2/adAnalyticsV2?${spendParams.toString()}`, {
              headers: { 'Authorization': `Bearer ${accessToken}` }
            }),
            fetch(`https://api.linkedin.com/v2/adAnalyticsV2?${dailyParams.toString()}`, {
              headers: { 'Authorization': `Bearer ${accessToken}` }
            }),
            supabaseClient
              .from('account_budgets')
              .select('budget_amount, currency, google_budget_amount, google_spend, additional_budget_amount, additional_spend')
              .eq('account_id', acctId)
              .eq('month', monthStr)
              .maybeSingle()
          ]);

          let spent = 0;
          if (spendRes.ok) {
            const spendData = await spendRes.json();
            const el = spendData?.elements?.[0];
            if (el) spent = parseFloat(el.costInLocalCurrency || '0');
          }

          // Parse last 3 days daily data
          const last3Days: Array<{ date: string; spend: number }> = [];
          let last3Total = 0;
          if (dailyRes.ok) {
            const dailyData = await dailyRes.json();
            for (const el of (dailyData?.elements || [])) {
              const ds = el.dateRange?.start;
              const daySpend = parseFloat(el.costInLocalCurrency || '0');
              const dateStr = ds ? `${ds.year}-${String(ds.month).padStart(2,'0')}-${String(ds.day).padStart(2,'0')}` : '';
              last3Days.push({ date: dateStr, spend: daySpend });
              last3Total += daySpend;
            }
          }
          // Sort by date ascending
          last3Days.sort((a, b) => a.date.localeCompare(b.date));

          const budgetAmount = Number(budgetRes.data?.budget_amount) || 0;
          const currency = budgetRes.data?.currency || 'USD';
          const googleBudget = Number(budgetRes.data?.google_budget_amount) || 0;
          const liveGoogleSpend = googleSpendByAccount[acctId];
          const googleLinked = Object.prototype.hasOwnProperty.call(googleNameByAccount, acctId);
          const googleSpent = liveGoogleSpend !== undefined
            ? liveGoogleSpend
            : (Number(budgetRes.data?.google_spend) || 0);
          const additionalBudget = Number(budgetRes.data?.additional_budget_amount) || 0;
          const additionalSpent = Number(budgetRes.data?.additional_spend) || 0;

          const avgDaily = currentDay > 0 ? spent / currentDay : 0;
          const projected = avgDaily * daysInMonth;

          const daysWithData = last3Days.filter(d => d.spend > 0).length || last3Days.length;
          const avgDaily3d = daysWithData > 0 ? last3Total / daysWithData : avgDaily;
          const projected3d = avgDaily3d * daysInMonth;

          let pacingPercent = 0;
          let pacingStatus: 'on_track' | 'underspend' | 'overspend' = 'on_track';
          if (budgetAmount > 0) {
            const idealSpent = (budgetAmount / daysInMonth) * currentDay;
            pacingPercent = idealSpent > 0 ? (spent / idealSpent) * 100 : 0;
            if (pacingPercent < 85) pacingStatus = 'underspend';
            else if (pacingPercent > 115) pacingStatus = 'overspend';
          }

          const totalBudget = budgetAmount + googleBudget + additionalBudget;
          const totalSpentAll = spent + googleSpent + additionalSpent;
          let totalPacingPercent = 0;
          let totalPacingStatus: 'on_track' | 'underspend' | 'overspend' = 'on_track';
          if (totalBudget > 0) {
            const idealTotal = (totalBudget / daysInMonth) * currentDay;
            totalPacingPercent = idealTotal > 0 ? (totalSpentAll / idealTotal) * 100 : 0;
            if (totalPacingPercent < 85) totalPacingStatus = 'underspend';
            else if (totalPacingPercent > 115) totalPacingStatus = 'overspend';
          }

          return {
            accountId: acctId,
            budget: budgetAmount,
            spent,
            currency,
            googleBudget,
            googleSpent,
            googleLinked,
            googleAccountName: googleNameByAccount[acctId] || null,
            additionalBudget,
            additionalSpent,
            totalBudget,
            totalSpent: totalSpentAll,
            totalPacingPercent: Math.round(totalPacingPercent * 10) / 10,
            totalPacingStatus,
            pacingPercent: Math.round(pacingPercent * 10) / 10,
            pacingStatus,
            daysRemaining,
            daysInMonth,
            projected: Math.round(projected * 100) / 100,
            avgDaily: Math.round(avgDaily * 100) / 100,
            avgDaily3d: Math.round(avgDaily3d * 100) / 100,
            projected3d: Math.round(projected3d * 100) / 100,
            last3Days,
          };
        }));

        const summaries = results
          .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled')
          .map(r => r.value);

        const errors = results
          .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
          .map((r, i) => ({ accountId: accountIds[i], error: r.reason?.message || 'Unknown error' }));

        if (errors.length > 0) {
          console.warn(`[get_budget_pacing_summary] ${errors.length} accounts failed:`, errors);
        }

        console.log(`[get_budget_pacing_summary] Done. ${summaries.length} succeeded, ${errors.length} failed`);

        return new Response(JSON.stringify(summaries), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }

      // ============ CUSTOM FIELDS CRUD ============

      case 'get_custom_fields': {
        // Get all custom fields for an account, optionally filtered by entity type
        const { accountId, entityType, entityId } = params || {};

        if (!accountId) {
          return new Response(JSON.stringify({ error: 'accountId is required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        try {
          // Use user-scoped client for RLS
          const authHeader = req.headers.get('Authorization');
          const userClient = createClient(
            Deno.env.get('SUPABASE_URL')!,
            Deno.env.get('SUPABASE_ANON_KEY')!,
            { global: { headers: { Authorization: authHeader || '' } } }
          );

          let query = userClient
            .from('custom_fields')
            .select('*')
            .eq('account_id', accountId);

          if (entityType) {
            query = query.eq('entity_type', entityType);
          }
          if (entityId) {
            query = query.eq('entity_id', entityId);
          }

          const { data, error } = await query.order('field_name');

          if (error) throw error;

          // Group by entity for easier consumption
          const grouped: Record<string, Record<string, string>> = {};
          for (const field of (data || [])) {
            const key = `${field.entity_type}:${field.entity_id}`;
            if (!grouped[key]) {
              grouped[key] = {};
            }
            grouped[key][field.field_name] = field.field_value;
          }

          return new Response(JSON.stringify({
            fields: data || [],
            grouped
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        } catch (e) {
          console.error('[get_custom_fields] Error:', e);
          return new Response(JSON.stringify({ error: 'Failed to fetch custom fields' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
      }

      case 'set_custom_field': {
        // Create or update a custom field
        const { accountId, entityType, entityId, fieldName, fieldValue } = params || {};

        if (!accountId || !entityType || !entityId || !fieldName) {
          return new Response(JSON.stringify({
            error: 'accountId, entityType, entityId, and fieldName are required'
          }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        if (!['campaign', 'campaign_group'].includes(entityType)) {
          return new Response(JSON.stringify({
            error: 'entityType must be "campaign" or "campaign_group"'
          }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        try {
          // Get user from auth header
          const authHeader = req.headers.get('Authorization');
          const userClient = createClient(
            Deno.env.get('SUPABASE_URL')!,
            Deno.env.get('SUPABASE_ANON_KEY')!,
            { global: { headers: { Authorization: authHeader || '' } } }
          );
          const { data: { user }, error: userError } = await userClient.auth.getUser();
          if (userError || !user) {
            console.error('[set_custom_field] Auth error:', userError);
            return new Response(JSON.stringify({ error: 'Authentication required' }), {
              status: 401,
              headers: { ...corsHeaders, 'Content-Type': 'application/json' }
            });
          }

          console.log('[set_custom_field] User:', user.id, 'Account:', accountId, 'Entity:', entityType, entityId, 'Field:', fieldName);

          const { data, error } = await userClient
            .from('custom_fields')
            .upsert({
              account_id: accountId,
              entity_type: entityType,
              entity_id: entityId,
              field_name: fieldName,
              field_value: fieldValue || null,
              user_id: user.id
            }, {
              onConflict: 'account_id,entity_type,entity_id,field_name,user_id'
            })
            .select()
            .single();

          if (error) {
            console.error('[set_custom_field] DB error:', error);
            throw error;
          }

          console.log('[set_custom_field] Success:', data?.id);
          return new Response(JSON.stringify({ success: true, field: data }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        } catch (e) {
          console.error('[set_custom_field] Error:', e);
          return new Response(JSON.stringify({ error: 'Failed to save custom field' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
      }

      case 'delete_custom_field': {
        // Delete a custom field
        const { accountId, entityType, entityId, fieldName } = params || {};

        if (!accountId || !entityType || !entityId || !fieldName) {
          return new Response(JSON.stringify({
            error: 'accountId, entityType, entityId, and fieldName are required'
          }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        try {
          const authHeader = req.headers.get('Authorization');
          const userClient = createClient(
            Deno.env.get('SUPABASE_URL')!,
            Deno.env.get('SUPABASE_ANON_KEY')!,
            { global: { headers: { Authorization: authHeader || '' } } }
          );

          const { error } = await userClient
            .from('custom_fields')
            .delete()
            .eq('account_id', accountId)
            .eq('entity_type', entityType)
            .eq('entity_id', entityId)
            .eq('field_name', fieldName);

          if (error) throw error;

          return new Response(JSON.stringify({ success: true }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        } catch (e) {
          console.error('[delete_custom_field] Error:', e);
          return new Response(JSON.stringify({ error: 'Failed to delete custom field' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
      }

      case 'bulk_set_custom_fields': {
        // Set multiple custom fields at once
        const { accountId, fields } = params || {};

        if (!accountId || !fields || !Array.isArray(fields)) {
          return new Response(JSON.stringify({
            error: 'accountId and fields array are required'
          }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        try {
          const records = fields.map((f: any) => ({
            account_id: accountId,
            entity_type: f.entityType,
            entity_id: f.entityId,
            field_name: f.fieldName,
            field_value: f.fieldValue || null
          }));

          const { data, error } = await supabaseClient
            .from('custom_fields')
            .upsert(records, {
              onConflict: 'account_id,entity_type,entity_id,field_name'
            })
            .select();

          if (error) throw error;

          return new Response(JSON.stringify({ success: true, count: data?.length || 0 }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        } catch (e) {
          console.error('[bulk_set_custom_fields] Error:', e);
          return new Response(JSON.stringify({ error: 'Failed to save custom fields' }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
      }

      case 'get_conversion_breakdown': {
        // Conversions per named conversion rule, split by campaign and click / view (conversions.ts).
        const { accountId, dateRange, campaignIds } = params || {};
        const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86400000).toISOString().split('T')[0];
        try {
          const result = await fetchConversionBreakdown(accessToken, {
            accountId: String(accountId ?? ''), from: dateRange?.start || day(30), to: dateRange?.end || day(0),
            campaignIds: Array.isArray(campaignIds) ? campaignIds.map(String) : undefined,
          }, LINKEDIN_VERSION);
          return new Response(JSON.stringify(result), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (e) {
          const err = e as ConversionsError;
          return new Response(JSON.stringify({ error: String(err?.message || e), details: err?.details || '' }), {
            status: err?.status === 401 || err?.status === 400 ? err.status : 502,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_company_conversion_breakdown': {
        const { accountId, dateRange, maxConversions } = params || {};
        const startDate = dateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const endDate = dateRange?.end || new Date().toISOString().split('T')[0];
        const conversionCap = Math.min(typeof maxConversions === 'number' ? maxConversions : 20, 20);

        const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
        const [endYear, endMonth, endDay] = endDate.split('-').map(Number);

        console.log(`[get_company_conversion_breakdown] Account ${accountId}, ${startDate} to ${endDate}, cap ${conversionCap}`);

        // Step 1: Fetch conversion definitions
        // URN must be URL-encoded in the query string (colons are special chars)
        const accountUrn = encodeURIComponent(`urn:li:sponsoredAccount:${accountId}`);
        const convDefsUrl = `https://api.linkedin.com/rest/conversions?q=account&account=${accountUrn}`;
        const convDefsResponse = await fetch(convDefsUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'LinkedIn-Version': LINKEDIN_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          },
        });

        if (!convDefsResponse.ok) {
          const errorText = await convDefsResponse.text();
          console.error('[get_company_conversion_breakdown] Failed to fetch conversions:', convDefsResponse.status, errorText);
          return new Response(JSON.stringify({ error: `Failed to fetch conversion definitions (HTTP ${convDefsResponse.status})`, details: errorText, conversions: [], companies: [] }), {
            status: 200,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const convDefsData = await convDefsResponse.json();
        const allConvDefs: Array<{ id: string; urn: string; name: string; type: string; enabled: boolean }> =
          (convDefsData.elements || [])
            .filter((c: any) => c.enabled !== false)
            .slice(0, conversionCap)
            .map((c: any) => ({
              id: String(c.id),
              urn: c.id ? `urn:li:conversion:${c.id}` : (c.$URN || ''),
              name: c.name || `Conversion ${c.id}`,
              type: c.type || 'UNKNOWN',
              enabled: c.enabled !== false,
            }));

        console.log(`[get_company_conversion_breakdown] Found ${allConvDefs.length} enabled conversions`);

        if (allConvDefs.length === 0) {
          return new Response(JSON.stringify({ conversions: [], companies: [] }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Step 2: Parallel adAnalyticsV2 calls — one per conversion with MEMBER_COMPANY pivot
        // LinkedIn adAnalyticsV2 uses List() notation for the conversions filter
        const analyticsResults = await Promise.all(allConvDefs.map(async (conv) => {
          const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&` +
            `dateRange.start.day=${startDay}&dateRange.start.month=${startMonth}&dateRange.start.year=${startYear}&` +
            `dateRange.end.day=${endDay}&dateRange.end.month=${endMonth}&dateRange.end.year=${endYear}&` +
            `timeGranularity=ALL&pivot=MEMBER_COMPANY&` +
            `accounts[0]=urn:li:sponsoredAccount:${accountId}&` +
            `conversions=List(${encodeURIComponent(conv.urn)})&` +
            `fields=externalWebsiteConversions,pivotValue&` +
            `count=10000`;

          try {
            const resp = await fetch(analyticsUrl, {
              headers: { 'Authorization': `Bearer ${accessToken}` },
            });
            if (!resp.ok) {
              console.warn(`[get_company_conversion_breakdown] Analytics failed for conversion ${conv.id}: ${resp.status}`);
              return { convId: conv.id, elements: [] };
            }
            const data = await resp.json();
            return { convId: conv.id, elements: data.elements || [] };
          } catch (e) {
            console.warn(`[get_company_conversion_breakdown] Error for conversion ${conv.id}:`, e);
            return { convId: conv.id, elements: [] };
          }
        }));

        // Step 3: Aggregate into { companyUrn -> { convId -> count } }
        const companyMap = new Map<string, Record<string, number>>();

        for (const { convId, elements } of analyticsResults) {
          for (const el of elements) {
            const entityUrn = el.pivotValue || '';
            if (!entityUrn) continue;
            const count = el.externalWebsiteConversions || 0;
            if (!companyMap.has(entityUrn)) companyMap.set(entityUrn, {});
            const entry = companyMap.get(entityUrn)!;
            entry[convId] = (entry[convId] || 0) + count;
          }
        }

        console.log(`[get_company_conversion_breakdown] Aggregated ${companyMap.size} companies`);

        // Step 4: Resolve company names via organizationsLookup
        const companyUrns = Array.from(companyMap.keys());
        const companyNames = new Map<string, string>();

        if (companyUrns.length > 0) {
          const orgIdToUrn = new Map<string, string>();
          companyUrns.forEach(urn => {
            const match = urn.match(/^urn:li:organization:(\d+)$/);
            if (match) orgIdToUrn.set(match[1], urn);
          });

          const orgIds = Array.from(orgIdToUrn.keys());
          const batchSize = 50;
          for (let i = 0; i < orgIds.length; i += batchSize) {
            const batch = orgIds.slice(i, i + batchSize);
            const idsParam = batch.map((id, idx) => `ids[${idx}]=${id}`).join('&');
            try {
              const orgResponse = await fetch(
                `https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(id,localizedName))`,
                { headers: { 'Authorization': `Bearer ${accessToken}` } }
              );
              if (orgResponse.ok) {
                const orgData = await orgResponse.json();
                const results = orgData.results || {};
                Object.entries(results).forEach(([id, org]: [string, any]) => {
                  const urn = orgIdToUrn.get(id);
                  if (urn && org?.localizedName) companyNames.set(urn, org.localizedName);
                });
              }
            } catch (e) {
              console.warn('[get_company_conversion_breakdown] Organization lookup failed:', e);
            }
          }
        }

        console.log(`[get_company_conversion_breakdown] Resolved ${companyNames.size} company names`);

        // Step 5: Build flat result array sorted by total conversions desc
        const companies = Array.from(companyMap.entries()).map(([entityUrn, byConversion]) => {
          const totalConversions = Object.values(byConversion).reduce((sum, v) => sum + v, 0);
          return {
            entityUrn,
            entityName: companyNames.get(entityUrn) || extractNameFromUrn(entityUrn),
            totalConversions,
            byConversion,
          };
        });
        companies.sort((a, b) => b.totalConversions - a.totalConversions);

        return new Response(JSON.stringify({
          conversions: allConvDefs,
          companies,
          metadata: {
            accountId,
            dateRange: { start: startDate, end: endDate },
            cappedAt: conversionCap,
          },
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_lead_company_journey': {
        const { accountId, orgName, email, submittedAtMs, lookbackDays = 90 } = params || {};

        if (!accountId || (!orgName && !email)) {
          return new Response(JSON.stringify({ error: 'accountId and orgName or email are required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        console.log(`[get_lead_company_journey] account=${accountId} org="${orgName}" submittedAt=${submittedAtMs} lookback=${lookbackDays}d`);

        // --- Date window: the lookback before the submission ---
        const endMs = submittedAtMs ? Number(submittedAtMs) : Date.now();
        const startMs = endMs - lookbackDays * 24 * 60 * 60 * 1000;
        const toDate = (ms: number) => new Date(ms).toISOString().split('T')[0];
        const windowStart = toDate(startMs);
        const windowEnd = toDate(Math.min(endMs, Date.now()));

        // --- Match the lead's company among the orgs the ads reached in the window ---
        // Name search on LinkedIn's org API often found nothing, or a different
        // page than the one in the analytics, so the journey came back empty.
        let resolvedOrgId: string | null = null;
        let resolvedOrgName: string = orgName || '';
        try {
          const org = await resolveLeadOrg(accessToken, { accountId: String(accountId), companyName: orgName, email, from: windowStart, to: windowEnd });
          if (org) { resolvedOrgId = org.id; resolvedOrgName = org.name || resolvedOrgName; }
        } catch (e) {
          console.error('[get_lead_company_journey] org match error:', e);
          if (e instanceof AccountIntelError && e.kind === 'token_invalid') {
            return new Response(JSON.stringify({ error: e.message }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
        }

        if (!resolvedOrgId) {
          console.log(`[get_lead_company_journey] No engaged org matched "${orgName}" / ${email ? email.split('@')[1] : 'no email'}`);
          return new Response(JSON.stringify({
            orgResolved: false,
            orgName: orgName || (email ? email.split('@')[1] : ''),
            window: { start: windowStart, end: windowEnd, days: lookbackDays },
            total: { impressions: 0, clicks: 0, spend: 0 },
            campaigns: [],
          }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // --- Company's own paid activity in the window ---
        // Ad Analytics has no member-company filter (a memberCompanies param is
        // ignored, which made the old totals and campaign list account-wide), so
        // use the account-wide CAMPAIGN × MEMBER_COMPANY daily rows that Deal
        // Influence uses and keep only this org's.
        let totalImpressions = 0, totalClicks = 0, totalSpend = 0;
        const campaigns: Array<{ id: string; name: string; objectiveType: string; impressions: number; clicks: number; spend: number }> = [];
        let campaignSplit = true;
        let journeyError: string | undefined;
        try {
          const touches = await fetchCompanyTouches(accessToken, { accountId: String(accountId), orgIds: [resolvedOrgId], from: windowStart, to: windowEnd });
          campaignSplit = touches.meta.campaignSplit;
          const byCampaign = new Map<string, { impressions: number; clicks: number; spend: number }>();
          for (const r of touches.rows) {
            totalImpressions += r.impressions;
            totalClicks += r.clicks;
            totalSpend += r.spend;
            if (!r.campaignId) continue;
            const m = byCampaign.get(r.campaignId) || { impressions: 0, clicks: 0, spend: 0 };
            m.impressions += r.impressions; m.clicks += r.clicks; m.spend += r.spend;
            byCampaign.set(r.campaignId, m);
          }
          for (const [id, m] of byCampaign) {
            if (!m.impressions && !m.clicks && !m.spend) continue;
            const meta = touches.campaigns[id];
            campaigns.push({ id, name: meta?.name || `Campaign ${id}`, objectiveType: meta?.objectiveType || '', ...m });
          }
          if (touches.meta.truncated || touches.meta.failedRanges?.length) journeyError = 'Partial data: LinkedIn returned only part of the window.';
        } catch (e) {
          console.error('[get_lead_company_journey] Company touches error:', e);
          journeyError = e instanceof AccountIntelError ? e.message : 'Could not load this company\'s ad activity.';
        }

        // Sort by impressions desc
        campaigns.sort((a, b) => b.impressions - a.impressions);

        console.log(`[get_lead_company_journey] Done: org=${resolvedOrgName}(${resolvedOrgId}), ${totalImpressions} impr, ${campaigns.length} campaigns`);

        return new Response(JSON.stringify({
          orgResolved: true,
          orgUrn: `urn:li:organization:${resolvedOrgId}`,
          orgName: resolvedOrgName,
          window: { start: windowStart, end: windowEnd, days: lookbackDays },
          total: { impressions: totalImpressions, clicks: totalClicks, spend: totalSpend },
          campaigns,
          campaignSplit,
          error: journeyError,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_lead_form_responses': {
        const { accountId, formUrn, dateRange: leadsDateRange, offset: leadsOffset = 0 } = params || {};

        if (!accountId) {
          return new Response(JSON.stringify({ error: 'accountId is required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const leadsStartDate = leadsDateRange?.start || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
        const leadsEndDate = leadsDateRange?.end || new Date().toISOString().split('T')[0];

        // Convert YYYY-MM-DD to epoch ms (start of day UTC / end of day UTC)
        const leadsStartMs = new Date(leadsStartDate + 'T00:00:00Z').getTime();
        const leadsEndMs = new Date(leadsEndDate + 'T23:59:59Z').getTime();

        const accountUrn = `urn:li:sponsoredAccount:${accountId}`;
        // Per official docs, the URN inside the owner param must be percent-encoded
        // but the Rest.li object wrapper (parentheses, key:) must NOT be encoded.
        // Example from docs: owner=(sponsoredAccount:urn%3Ali%3AsponsoredAccount%3A522529623)
        const encodedAccountUrn = encodeURIComponent(accountUrn);

        const leadsPageUrl = (start: number) => `https://api.linkedin.com/rest/leadFormResponses?q=owner`
          + `&owner=(sponsoredAccount:${encodedAccountUrn})`
          + `&leadType=(leadType:SPONSORED)`
          + `&count=100`
          + `&start=${start}`;

        const fetchLeadsPage = async (start: number) => {
          const resp = await fetch(leadsPageUrl(start), {
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'LinkedIn-Version': LINKEDIN_VERSION,
              'X-Restli-Protocol-Version': '2.0.0',
            },
          });
          if (!resp.ok) return { error: { status: resp.status, text: (await resp.text()).substring(0, 300) } };
          const data = await resp.json();
          const elements = data.elements || [];
          const paging = data.paging || {};
          const total = paging.total ?? elements.length;
          const count = paging.count ?? 100;
          const pageStart = paging.start ?? start;
          // paging.total / paging.count aren't reliable here (Opti and Hyro both stopped at exactly 100),
          // so a full page of 100 always means "try the next page"; the callers stop on a short or repeated page.
          void count; void pageStart;
          return { elements, total, hasMore: elements.length >= 100 };
        };

        console.log(`[get_lead_form_responses] Fetching leads for account ${accountId}, offset ${leadsOffset}, formUrn: ${formUrn || 'all'}`);

        let leadsElements: any[];
        let leadsTotal: number;
        let leadsHasMore: boolean;
        let leadsError: { status: number; text: string } | undefined;

        if (formUrn) {
          // LinkedIn's versionedLeadGenFormUrn filter needs a versioned URN and
          // 500s on the plain urn:li:leadGenForm:<id> the UI has; even versioned
          // it would miss leads from the form's other versions. So page through
          // the account's leads and keep this form's, across all versions.
          const formId = (String(formUrn).match(/leadGenForm:\(?(\d+)/) || [])[1] || String(formUrn).split(':').pop();
          const MAX_PAGES = 30;
          const matches: any[] = [];
          const seenFirst = new Set<string>();
          let start = 0;
          let more = true;
          let pages = 0;
          while (more && pages < MAX_PAGES) {
            const page = await fetchLeadsPage(start);
            if (page.error) { leadsError = page.error; break; }
            const firstKey = page.elements[0] ? JSON.stringify([page.elements[0].id ?? '', page.elements[0].submittedAt ?? '']) : '';
            if (firstKey && seenFirst.has(firstKey)) { more = false; break; }   // LinkedIn ignored &start=
            seenFirst.add(firstKey);
            for (const el of page.elements) {
              if ((String(el.versionedLeadGenFormUrn || '').match(/leadGenForm:\(?(\d+)/) || [])[1] === formId) matches.push(el);
            }
            more = page.hasMore;
            start += 100;
            pages++;
          }
          leadsElements = matches.slice(leadsOffset, leadsOffset + 100);
          leadsTotal = matches.length;
          leadsHasMore = matches.length > leadsOffset + 100;
          if (more && !leadsError) console.warn(`[get_lead_form_responses] Stopped after ${MAX_PAGES} pages; older leads for form ${formId} not scanned`);
        } else {
          // No form filter: page through all of the account's leads and keep the date range.
          // Reading only the page at `offset` and filtering it afterwards missed every lead
          // past LinkedIn's first 100 (Hyro showed 5 leads for a week that had many).
          const MAX_PAGES = 30;
          const inRange: any[] = [];
          const seenFirst = new Set<string>();
          let start = 0;
          let more = true;
          let pages = 0;
          while (more && pages < MAX_PAGES) {
            const page = await fetchLeadsPage(start);
            if (page.error) { leadsError = page.error; break; }
            const firstKey = page.elements[0] ? JSON.stringify([page.elements[0].id ?? '', page.elements[0].submittedAt ?? '']) : '';
            if (firstKey && seenFirst.has(firstKey)) { more = false; break; }   // LinkedIn ignored &start=
            seenFirst.add(firstKey);
            for (const el of page.elements) {
              if (!el.submittedAt || (el.submittedAt >= leadsStartMs && el.submittedAt <= leadsEndMs)) inRange.push(el);
            }
            more = page.hasMore;
            start += 100;
            pages++;
          }
          inRange.sort((x: any, y: any) => (x.submittedAt || 0) - (y.submittedAt || 0));
          leadsElements = inRange.slice(leadsOffset, leadsOffset + 100);
          leadsTotal = inRange.length;
          leadsHasMore = inRange.length > leadsOffset + 100;
          if (more && !leadsError) console.warn(`[get_lead_form_responses] Stopped after ${MAX_PAGES} pages; older leads not scanned`);
        }

        if (leadsError) {
          console.error(`[get_lead_form_responses] API error: ${leadsError.status} - ${leadsError.text}`);
          return new Response(JSON.stringify({
            error: `LinkedIn API error: ${leadsError.status}`,
            details: leadsError.text,
          }), {
            status: 200,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // Client-side date filtering
        const filteredElements = leadsElements.filter((el: any) => {
          if (!el.submittedAt) return true;
          return el.submittedAt >= leadsStartMs && el.submittedAt <= leadsEndMs;
        });

        const associatedCreativeUrn = (el: any): string => {
          const entity = el.associatedEntity;
          if (!entity) return '';
          if (typeof entity === 'string') return entity.includes('sponsoredCreative') ? entity : '';
          return entity.associatedCreative || entity.creative || '';
        };

        const creativeMetadata = new Map<string, { creativeName: string; campaignUrn: string }>();
        const campaignNames = new Map<string, string>();
        const creativeUrns: string[] = Array.from(new Set<string>(filteredElements.map(associatedCreativeUrn).filter(Boolean)));

        if (creativeUrns.length > 0) {
          const batchSize = 10;
          for (let i = 0; i < creativeUrns.length; i += batchSize) {
            const batch = creativeUrns.slice(i, i + batchSize);
            await Promise.all(batch.map(async (creativeUrn) => {
              try {
                const creativeResp = await fetch(`https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${encodeURIComponent(creativeUrn)}`, {
                  headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'LinkedIn-Version': LINKEDIN_VERSION,
                    'X-Restli-Protocol-Version': '2.0.0',
                  },
                });
                if (!creativeResp.ok) return;
                const creative = await creativeResp.json();
                creativeMetadata.set(creativeUrn, {
                  creativeName: creative.name || creative.creativeDscName || '',
                  campaignUrn: creative.campaign || '',
                });
              } catch (e) {
                console.error('[get_lead_form_responses] Creative attribution lookup failed:', e);
              }
            }));
          }

          const campaignUrns = Array.from(new Set(Array.from(creativeMetadata.values()).map((meta) => meta.campaignUrn).filter(Boolean)));
          if (campaignUrns.length > 0) {
            // Bulk search (limited to 1000 per account, may miss archived/cross-account)
            try {
              const campaignsResp = await fetch(`https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=1000&fields=id,name`, {
                headers: { 'Authorization': `Bearer ${accessToken}` },
              });
              if (campaignsResp.ok) {
                const campaignsData = await campaignsResp.json();
                for (const campaign of (campaignsData.elements || [])) {
                  const campaignId = campaign.id?.toString() || '';
                  const campaignUrn = campaignId ? `urn:li:sponsoredCampaign:${campaignId}` : '';
                  if (campaignId) campaignNames.set(campaignId, campaign.name || `Campaign ${campaignId}`);
                  if (campaignUrn) campaignNames.set(campaignUrn, campaign.name || `Campaign ${campaignId}`);
                }
              }
            } catch (e) {
              console.error('[get_lead_form_responses] Campaign bulk lookup failed:', e);
            }

            // Fallback: fetch any unresolved campaigns individually
            const unresolved = campaignUrns.filter((urn) => {
              const id = urn.split(':').pop() || '';
              return !campaignNames.has(id) && !campaignNames.has(urn);
            });
            if (unresolved.length > 0) {
              console.log(`[get_lead_form_responses] Resolving ${unresolved.length} campaign names individually`);
              for (let i = 0; i < unresolved.length; i += 10) {
                const batch = unresolved.slice(i, i + 10);
                await Promise.all(batch.map(async (campaignUrn) => {
                  const campaignId = campaignUrn.split(':').pop() || '';
                  if (!campaignId) return;
                  const endpoints = [
                    `https://api.linkedin.com/rest/adAccounts/${accountId}/adCampaigns/${campaignId}`,
                    `https://api.linkedin.com/v2/adCampaignsV2/${campaignId}`,
                  ];
                  for (const url of endpoints) {
                    try {
                      const r = await fetch(url, {
                        headers: {
                          'Authorization': `Bearer ${accessToken}`,
                          'LinkedIn-Version': LINKEDIN_VERSION,
                          'X-Restli-Protocol-Version': '2.0.0',
                        },
                      });
                      if (!r.ok) continue;
                      const c = await r.json();
                      const name = c.name || '';
                      if (name) {
                        campaignNames.set(campaignId, name);
                        campaignNames.set(campaignUrn, name);
                        return;
                      }
                    } catch (e) {
                      console.error(`[get_lead_form_responses] Direct campaign lookup failed for ${campaignId}:`, e);
                    }
                  }
                }));
              }
            }
          }
        }

        // Resolve real question labels from each unique lead-gen form definition
        const extractLocalized = (field: any): string => {
          if (!field) return '';
          if (typeof field === 'string') return field;
          if (field.localized) {
            const pref = field.preferredLocale;
            const key = pref ? `${pref.language}_${pref.country}` : null;
            if (key && field.localized[key]) return field.localized[key];
            for (const v of Object.values(field.localized)) {
              if (typeof v === 'string') return v as string;
            }
          }
          return '';
        };
        const extractFormId = (urn: string): string => {
          if (!urn) return '';
          const m1 = urn.match(/(?:adForm|leadGenForm|leadForm):\((\d+),\d+\)/);
          if (m1) return m1[1];
          const m2 = urn.match(/(?:adForm|leadGenForm|leadForm):(\d+)/);
          if (m2) return m2[1];
          return urn.split(':').pop() || '';
        };

        const formQuestionMap = new Map<string, { byId: Map<string, string>; ordered: string[]; predefinedById: Map<string, string> }>();
        const uniqueFormIds: string[] = Array.from(
          new Set<string>(filteredElements.map((el: any) => extractFormId(el.versionedLeadGenFormUrn || '')).filter(Boolean))
        );
        for (let i = 0; i < uniqueFormIds.length; i += 5) {
          await Promise.all(uniqueFormIds.slice(i, i + 5).map(async (formId) => {
            try {
              const r = await fetch(`https://api.linkedin.com/rest/leadForms/${formId}`, {
                headers: {
                  'Authorization': `Bearer ${accessToken}`,
                  'LinkedIn-Version': LINKEDIN_VERSION,
                  'X-Restli-Protocol-Version': '2.0.0',
                },
              });
              if (!r.ok) return;
              const form = await r.json();
              const byId = new Map<string, string>();
              const predefinedById = new Map<string, string>();
              const ordered: string[] = [];
              const questions =
                form.questions ||
                form.fields ||
                form.content?.questions ||
                form.formQuestions ||
                form.questionDetails ||
                [];
              for (const q of questions) {
                const qid = String(q.id ?? q.questionId ?? q.fieldId ?? '').trim();
                const label =
                  extractLocalized(q.name) ||
                  extractLocalized(q.question) ||
                  extractLocalized(q.questionText) ||
                  extractLocalized(q.questionDetails?.question) ||
                  extractLocalized(q.questionDetails?.questionText) ||
                  extractLocalized(q.questionDetails?.text) ||
                  extractLocalized(q.text) ||
                  extractLocalized(q.label) ||
                  extractLocalized(q.title) || '';
                if (qid) byId.set(qid, label);
                // Answers often omit predefinedField; the form's question carries it.
                const predefined = q.predefinedField ?? q.questionDetails?.predefinedField;
                if (qid && predefined) predefinedById.set(qid, String(predefined));
                ordered.push(label);
              }
              if (ordered.length === 0) {
                console.log(`[get_lead_form_responses] Form ${formId} keys:`, Object.keys(form).join(','), '— sample:', JSON.stringify(form).substring(0, 500));
              }
              formQuestionMap.set(formId, { byId, ordered, predefinedById });
            } catch (e) {
              console.error('[get_lead_form_responses] Form question lookup failed:', e);
            }
          }));
        }

        // Last resort when neither the answer nor the form tags a standard field.
        const leadFieldFromLabel = (label: string): string => {
          const l = label.toLowerCase().trim();
          if (/e-?mail/.test(l)) return 'EMAIL';
          if (/^first[\s_-]?name$/.test(l)) return 'FIRST_NAME';
          if (/^(last[\s_-]?name|surname)$/.test(l)) return 'LAST_NAME';
          if (/^(company|company[\s_-]?name|organi[sz]ation)$/.test(l)) return 'COMPANY';
          return '';
        };

        const CORE_LEAD_FIELDS = new Set(['FIRST_NAME', 'LAST_NAME', 'EMAIL', 'WORK_EMAIL', 'COMPANY', 'COMPANY_NAME']);
        const humanizeLeadField = (f: string) => f.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

        const leads = filteredElements.map((el: any) => {
          const fieldMap: Record<string, string> = {};
          const customAnswers: Record<string, string> = {};
          const answers: Array<{ label: string; value: string; predefinedField?: string; questionId?: string }> = [];

          const formId = extractFormId(el.versionedLeadGenFormUrn || '');
          const fq = formQuestionMap.get(formId);

          // Parse answers — each answer may have predefinedField or be custom
          for (const [answerIndex, answer] of (el.formResponse?.answers || []).entries()) {
            const value =
              answer.answerDetails?.textQuestionAnswer?.answer ||
              (answer.answerDetails?.multipleChoiceAnswer?.options || []).join(', ') ||
              '';
            const qid = String(answer.questionId ?? '').trim();
            const resolvedLabel =
              (qid && fq?.byId.get(qid)) ||
              fq?.ordered[answerIndex] ||
              '';
            const predefinedField = answer.predefinedField
              || (qid && fq?.predefinedById.get(qid))
              || leadFieldFromLabel(resolvedLabel);
            const fieldKey = String(predefinedField || '').toUpperCase();
            if (fieldKey) fieldMap[fieldKey] = value;
            // Name/email/company have their own columns; every other answer
            // (job title, phone, custom questions) is a question column.
            if (!CORE_LEAD_FIELDS.has(fieldKey)) {
              const label = resolvedLabel || (fieldKey ? humanizeLeadField(fieldKey) : `Custom ${answerIndex + 1}`);
              customAnswers[label] = value;
            }
            answers.push({
              label: resolvedLabel || predefinedField || `Custom ${answerIndex + 1}`,
              value,
              predefinedField: predefinedField || undefined,
              questionId: answer.questionId,
            });
          }

          const creativeUrn = associatedCreativeUrn(el);
          const creativeMeta = creativeMetadata.get(creativeUrn);
          const campaignUrn = creativeMeta?.campaignUrn || '';
          const campaignId = campaignUrn.split(':').pop() || '';

          // Also try leadMetadata fields as fallback
          if (!fieldMap['FIRST_NAME'] && el.leadMetadata?.firstName) fieldMap['FIRST_NAME'] = el.leadMetadata.firstName;
          if (!fieldMap['LAST_NAME'] && el.leadMetadata?.lastName) fieldMap['LAST_NAME'] = el.leadMetadata.lastName;
          if (!fieldMap['EMAIL'] && el.leadMetadata?.email) fieldMap['EMAIL'] = el.leadMetadata.email;
          if (!fieldMap['COMPANY'] && el.leadMetadata?.companyName) fieldMap['COMPANY'] = el.leadMetadata.companyName;

          return {
            leadUrn: el.id || '',
            formUrn: el.versionedLeadGenFormUrn || '',
            campaignUrn,
            campaignName: campaignNames.get(campaignUrn) || campaignNames.get(campaignId) || '',
            creativeUrn,
            creativeName: creativeMeta?.creativeName || '',
            firstName: fieldMap['FIRST_NAME'] || '',
            lastName: fieldMap['LAST_NAME'] || '',
            email: fieldMap['EMAIL'] || fieldMap['WORK_EMAIL'] || '',
            company: fieldMap['COMPANY'] || fieldMap['COMPANY_NAME'] || '',
            submittedAt: el.submittedAt || 0,
            testLead: el.testLead || false,
            customAnswers,
            answers,
          };
        });

        console.log(`[get_lead_form_responses] Returning ${leads.length} leads (filtered from ${leadsElements.length}), total: ${leadsTotal}, hasMore: ${leadsHasMore}`);

        return new Response(JSON.stringify({ leads, total: leadsTotal, hasMore: leadsHasMore }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_account_overview': {
        // Overview tab: per-campaign totals for a period and the equal-length period
        // before it, plus a daily account series. Carries the video and form-open
        // fields the other report actions leave out, so the Overview can adapt to
        // lead gen, video and engagement accounts from one call.
        const { accountId, dateRange } = params || {};
        if (!accountId || !dateRange?.start || !dateRange?.end) {
          return new Response(JSON.stringify({ error: 'accountId and dateRange required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const authHdr = { 'Authorization': `Bearer ${accessToken}` };
        const DAY = 86400000;
        const toDate = (s: string) => new Date(`${s}T00:00:00Z`);
        const fmt = (d: Date) => d.toISOString().split('T')[0];
        const start = toDate(dateRange.start);
        const end = toDate(dateRange.end);
        const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / DAY) + 1);
        const prevEnd = new Date(start.getTime() - DAY);
        const prevStart = new Date(prevEnd.getTime() - (days - 1) * DAY);

        const BASE = ['impressions', 'clicks', 'landingPageClicks', 'costInLocalCurrency', 'oneClickLeads',
          'oneClickLeadFormOpens', 'externalWebsiteConversions', 'totalEngagements'];
        // Optional: video quartiles and InMail sends/opens. If LinkedIn rejects any, the call retries without them.
        const VIDEO = ['videoViews', 'videoStarts', 'videoFirstQuartileCompletions', 'videoMidpointCompletions',
          'videoThirdQuartileCompletions', 'videoCompletions', 'sends', 'opens'];
        const range = (s: Date, e: Date) =>
          `dateRange.start.day=${s.getUTCDate()}&dateRange.start.month=${s.getUTCMonth() + 1}&dateRange.start.year=${s.getUTCFullYear()}` +
          `&dateRange.end.day=${e.getUTCDate()}&dateRange.end.month=${e.getUTCMonth() + 1}&dateRange.end.year=${e.getUTCFullYear()}`;
        // If LinkedIn rejects a video field, retry without them rather than failing the whole Overview.
        let videoAvailable = true;
        const analytics = async (s: Date, e: Date, pivot: string, gran: string, extra: string[] = []) => {
          const url = (fields: string[]) => `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&${range(s, e)}` +
            `&timeGranularity=${gran}&pivot=${pivot}&accounts[0]=urn:li:sponsoredAccount:${accountId}` +
            `&fields=${[...fields, ...extra, 'pivotValue'].join(',')}&count=10000`;
          let res = await fetch(url([...BASE, ...VIDEO]), { headers: authHdr });
          if (res.status === 400) {
            videoAvailable = false;
            res = await fetch(url(BASE), { headers: authHdr });
          }
          const json = await res.json();
          if (!res.ok) throw new Error(json?.message || `LinkedIn analytics ${res.status}`);
          return (json.elements || []) as any[];
        };
        const metrics = (el: any) => {
          const out: Record<string, number> = { spend: parseFloat(el.costInLocalCurrency || '0') || 0 };
          for (const f of [...BASE, ...VIDEO]) if (f !== 'costInLocalCurrency') out[f] = Number(el[f] || 0);
          return out;
        };
        const idOf = (urn: string) => String(urn || '').split(':').pop() || '';

        try {
          const campaigns: any[] = [];
          for (let startAt = 0; startAt < 5000; startAt += 500) {
            const r = await fetch(`https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}` +
              `&start=${startAt}&count=500&fields=id,name,status,objectiveType,format,type,campaignGroup,changeAuditStamps,runSchedule,dailyBudget,totalBudget`, { headers: authHdr });
            const j = await r.json();
            const els = j.elements || [];
            campaigns.push(...els);
            if (els.length < 500) break;
          }
          const [current, previous, daily] = await Promise.all([
            analytics(start, end, 'CAMPAIGN', 'ALL'),
            analytics(prevStart, prevEnd, 'CAMPAIGN', 'ALL'),
            analytics(start, end, 'ACCOUNT', 'DAILY', ['dateRange']),
          ]);
          const byCampaign = (els: any[]) => Object.fromEntries(els.map((el) => [idOf(el.pivotValue), metrics(el)]));
          const pad = (n: number) => String(n).padStart(2, '0');
          return new Response(JSON.stringify({
            period: { start: fmt(start), end: fmt(end), days },
            previousPeriod: { start: fmt(prevStart), end: fmt(prevEnd) },
            videoAvailable,
            campaigns: campaigns.map((c) => ({
              id: String(c.id),
              name: c.name || String(c.id),
              status: c.status,
              objectiveType: c.objectiveType || null,
              format: c.format || null,
              type: c.type || null,
              // For "What moved": launches, edits, schedule ends and budget delivery.
              createdAt: c.changeAuditStamps?.created?.time ?? null,
              modifiedAt: c.changeAuditStamps?.lastModified?.time ?? null,
              startAt: c.runSchedule?.start ?? null,
              endAt: c.runSchedule?.end ?? null,
              dailyBudget: c.dailyBudget?.amount ? parseFloat(c.dailyBudget.amount) : null,
              totalBudget: c.totalBudget?.amount ? parseFloat(c.totalBudget.amount) : null,
            })),
            current: byCampaign(current),
            previous: byCampaign(previous),
            daily: daily
              .filter((el) => el.dateRange?.start)
              .map((el) => {
                const d = el.dateRange.start;
                return { date: `${d.year}-${pad(d.month)}-${pad(d.day)}`, ...metrics(el) };
              })
              .sort((a, b) => a.date.localeCompare(b.date)),
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (error) {
          console.error('[get_account_overview]', error);
          return new Response(JSON.stringify({ error: (error as Error).message }), {
            status: 500,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_overview_companies': {
        // Overview → Companies most engaged. One MEMBER_COMPANY query per delivering
        // campaign, aggregated per company, and only the top N get resolved (name,
        // LinkedIn page, logo). Resolving just those is what keeps this fast:
        // get_demographic_analytics resolves every company reached.
        const { accountId, dateRange, campaignIds, limit } = params || {};
        if (!accountId || !dateRange?.start || !dateRange?.end || !Array.isArray(campaignIds)) {
          return new Response(JSON.stringify({ error: 'accountId, dateRange and campaignIds required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const authHdr = { 'Authorization': `Bearer ${accessToken}` };
        const top = Math.min(Math.max(Number(limit) || 10, 1), 25);
        const [sy, sm, sd] = String(dateRange.start).split('-').map(Number);
        const [ey, em, ed] = String(dateRange.end).split('-').map(Number);
        const ids = campaignIds.map(String).filter((id: string) => /^\d+$/.test(id)).slice(0, 60);

        type Agg = { impressions: number; clicks: number; engagements: number; leads: number; conversions: number;
          activities: Record<string, { impressions: number; clicks: number; engagements: number; leads: number; conversions: number }> };
        const byCompany = new Map<string, Agg>();
        let failed = 0;
        await mapWithConcurrency(ids, 6, async (campaignId: string) => {
          const url = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics` +
            `&dateRange.start.day=${sd}&dateRange.start.month=${sm}&dateRange.start.year=${sy}` +
            `&dateRange.end.day=${ed}&dateRange.end.month=${em}&dateRange.end.year=${ey}` +
            `&timeGranularity=ALL&pivot=MEMBER_COMPANY&accounts[0]=urn:li:sponsoredAccount:${accountId}` +
            `&campaigns[0]=urn:li:sponsoredCampaign:${campaignId}` +
            `&fields=impressions,clicks,totalEngagements,oneClickLeads,externalWebsiteConversions,pivotValue&count=10000`;
          try {
            const res = await fetch(url, { headers: authHdr });
            if (!res.ok) { failed++; return; }
            const json = await res.json();
            for (const el of json.elements || []) {
              const id = String(el.pivotValue || '').split(':').pop();
              if (!id || !/^\d+$/.test(id)) continue;
              const m = {
                impressions: Number(el.impressions || 0), clicks: Number(el.clicks || 0),
                engagements: Number(el.totalEngagements || 0), leads: Number(el.oneClickLeads || 0),
                conversions: Number(el.externalWebsiteConversions || 0),
              };
              const a = byCompany.get(id) ?? { impressions: 0, clicks: 0, engagements: 0, leads: 0, conversions: 0, activities: {} };
              a.impressions += m.impressions; a.clicks += m.clicks; a.engagements += m.engagements;
              a.leads += m.leads; a.conversions += m.conversions;
              a.activities[campaignId] = m;
              byCompany.set(id, a);
            }
          } catch { failed++; }
        });

        const ranked = [...byCompany.entries()]
          .filter(([, a]) => a.clicks + a.engagements + a.leads + a.conversions > 0)
          .sort((x, y) => (y[1].leads + y[1].conversions) - (x[1].leads + x[1].conversions)
            || y[1].clicks - x[1].clicks || y[1].engagements - x[1].engagements)
          .slice(0, top);

        // Resolve only the top companies. logoV2 needs a decoration some tokens can't
        // read, so retry without it; the browser then falls back to the website's icon.
        const orgs = new Map<string, any>();
        if (ranked.length) {
          const idsParam = ranked.map(([id], i) => `ids[${i}]=${id}`).join('&');
          const lookup = (projection: string) => fetch(
            `https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(${projection}))`, { headers: authHdr });
          try {
            let res = await lookup('id,localizedName,localizedWebsite,vanityName,logoV2(original~:playableStreams)');
            if (!res.ok) res = await lookup('id,localizedName,localizedWebsite,vanityName');
            if (res.ok) {
              const json = await res.json();
              for (const [id, org] of Object.entries(json.results || {})) orgs.set(String(id), org);
            }
          } catch (e) {
            console.log('[get_overview_companies] organizationsLookup failed:', (e as Error).message);
          }
        }
        const logoOf = (org: any): string | null => {
          const els = org?.logoV2?.['original~']?.elements;
          if (!Array.isArray(els) || !els.length) return null;
          // Smallest rendition that is at least 100px wide, else the largest available.
          const sized = els
            .map((e: any) => ({ w: e?.data?.['com.linkedin.digitalmedia.mediaartifact.StillImage']?.storageSize?.width ?? 0, url: e?.identifiers?.[0]?.identifier }))
            .filter((e: any) => e.url)
            .sort((a: any, b: any) => a.w - b.w);
          return (sized.find((e: any) => e.w >= 100) ?? sized[sized.length - 1])?.url ?? null;
        };

        return new Response(JSON.stringify({
          failedCampaigns: failed,
          companies: ranked.map(([id, a]) => {
            const org = orgs.get(id);
            return {
              id,
              name: org?.localizedName || org?.vanityName || `Company ${id}`,
              linkedinUrl: org?.vanityName ? `https://www.linkedin.com/company/${org.vanityName}` : `https://www.linkedin.com/company/${id}`,
              website: org?.localizedWebsite || null,
              logoUrl: logoOf(org),
              impressions: a.impressions, clicks: a.clicks, engagements: a.engagements, leads: a.leads, conversions: a.conversions,
              activities: Object.entries(a.activities)
                .map(([campaignId, m]) => ({ campaignId, ...m }))
                .sort((x, y) => y.clicks - x.clicks || y.engagements - x.engagements || y.impressions - x.impressions),
            };
          }),
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'get_overview_influence': {
        // Overview → CRM influence. The browser matches an uploaded CRM CSV to the
        // companies LinkedIn reached (get_company_demographic) and sends their org ids;
        // this returns which campaigns and which ads reached each of them in the period.
        // Campaigns: one MEMBER_COMPANY query per delivering campaign. Ads: LinkedIn has
        // no CREATIVE × MEMBER_COMPANY pivot, so the top ads by spend get one
        // MEMBER_COMPANY query each, and copies of one post are merged.
        const { accountId, dateRange, campaignIds, orgIds, adLimit } = params || {};
        const acct = String(accountId ?? '').replace(/\D/g, '');
        if (!acct || !dateRange?.start || !dateRange?.end || !Array.isArray(campaignIds) || !Array.isArray(orgIds)) {
          return new Response(JSON.stringify({ error: 'accountId, dateRange, campaignIds and orgIds required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const wanted = new Set(orgIds.map((x: unknown) => String(x).split(':').pop() || '').filter((id: string) => /^\d+$/.test(id)));
        const authHdr = { 'Authorization': `Bearer ${accessToken}` };
        const [sy, sm, sd] = String(dateRange.start).split('-').map(Number);
        const [ey, em, ed] = String(dateRange.end).split('-').map(Number);
        const range = `&dateRange.start.day=${sd}&dateRange.start.month=${sm}&dateRange.start.year=${sy}` +
          `&dateRange.end.day=${ed}&dateRange.end.month=${em}&dateRange.end.year=${ey}`;
        const companyQuery = (filter: string) => `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics${range}` +
          `&timeGranularity=ALL&pivot=MEMBER_COMPANY&accounts[0]=urn:li:sponsoredAccount:${acct}&${filter}` +
          `&fields=impressions,clicks,totalEngagements,costInLocalCurrency,pivotValue&count=10000`;
        type Touch = { impressions: number; clicks: number; engagements: number; spend: number };
        // Only the matched orgs are kept, so the response stays small on big accounts.
        const readOrgs = async (url: string): Promise<Record<string, Touch> | null> => {
          const res = await fetch(url, { headers: authHdr });
          if (!res.ok) { await res.body?.cancel(); return null; }
          const out: Record<string, Touch> = {};
          for (const el of (await res.json()).elements || []) {
            const id = String(el.pivotValue || '').split(':').pop() || '';
            if (!wanted.has(id)) continue;
            const t = { impressions: Number(el.impressions || 0), clicks: Number(el.clicks || 0),
              engagements: Number(el.totalEngagements || 0), spend: parseFloat(el.costInLocalCurrency || '0') || 0 };
            if (t.impressions + t.clicks + t.engagements > 0) out[id] = t;
          }
          return out;
        };
        if (wanted.size === 0) {
          return new Response(JSON.stringify({ campaigns: [], ads: [], meta: { failedCampaigns: 0, failedAds: 0, adsAnalysed: 0 } }), {
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        const ids = campaignIds.map(String).filter((id: string) => /^\d+$/.test(id)).slice(0, 60);
        let failedCampaigns = 0;
        let failedAds = 0;
        const topAds = Math.min(Math.max(Number(adLimit) || 25, 1), 40);

        const campaignsP = mapWithConcurrency(ids, 6, async (campaignId: string) => {
          try {
            const orgs = await readOrgs(companyQuery(`campaigns[0]=urn:li:sponsoredCampaign:${campaignId}`));
            if (!orgs) { failedCampaigns++; return null; }
            return { campaignId, orgs };
          } catch { failedCampaigns++; return null; }
        });

        const adsP = (async () => {
          const res = await fetch(`https://api.linkedin.com/v2/adAnalyticsV2?q=analytics${range}` +
            `&timeGranularity=ALL&pivot=CREATIVE&accounts[0]=urn:li:sponsoredAccount:${acct}` +
            `&fields=impressions,costInLocalCurrency,pivotValue&count=10000`, { headers: authHdr });
          if (!res.ok) { await res.body?.cancel(); return { ads: [], analysed: 0 }; }
          const ranked = ((await res.json()).elements || [])
            .map((el: any) => ({ creativeId: String(el.pivotValue || '').split(':').pop() || '',
              impressions: Number(el.impressions || 0), spend: parseFloat(el.costInLocalCurrency || '0') || 0 }))
            .filter((r: any) => /^\d+$/.test(r.creativeId) && r.impressions > 0)
            .sort((a: any, b: any) => b.spend - a.spend || b.impressions - a.impressions)
            .slice(0, topAds);
          const reached = await mapWithConcurrency(ranked, 6, async (r: any) => {
            try {
              const orgs = await readOrgs(companyQuery(`creatives[0]=urn:li:sponsoredCreative:${r.creativeId}`));
              if (!orgs) { failedAds++; return null; }
              return Object.keys(orgs).length ? { ...r, orgs } : null;
            } catch { failedAds++; return null; }
          });
          const hits = reached.filter(Boolean) as any[];
          // Names and post references only for ads that reached a matched account.
          const meta = new Map<string, { name: string; campaignId: string; reference: string; imageUrl: string }>();
          await mapWithConcurrency(hits, 8, async (r: any) => {
            const base = { name: '', campaignId: '', reference: '', imageUrl: '' };
            try {
              const cr = await readCreative(acct, r.creativeId);
              if (cr.ok) {
                const c = await cr.json();
                const md = metadataCopy(c);
                base.name = (typeof c.name === 'string' ? c.name.trim() : '') || md.headline || md.introText.slice(0, 80);
                base.campaignId = String(c.campaign || '').split(':').pop() || '';
                base.reference = typeof c.content?.reference === 'string' ? c.content.reference : '';
                base.imageUrl = md.imageUrl;
              } else await cr.body?.cancel();
            } catch { /* keep the id */ }
            meta.set(r.creativeId, base);
          });
          // One row per post: copies across campaigns are summed, per org too.
          const groups = new Map<string, any>();
          for (const r of hits) {
            const m = meta.get(r.creativeId)!;
            const key = m.reference ? `ref:${m.reference}` : m.name ? `txt:${m.name.toLowerCase().replace(/\s+/g, ' ')}` : `id:${r.creativeId}`;
            const g = groups.get(key) ?? { creativeId: r.creativeId, name: m.name || `Ad ${r.creativeId}`, imageUrl: m.imageUrl || undefined,
              reference: m.reference || undefined, campaignIds: [] as string[], creativeIds: [] as string[], impressions: 0, spend: 0, orgs: {} as Record<string, Touch> };
            g.creativeIds.push(r.creativeId);
            if (m.campaignId && !g.campaignIds.includes(m.campaignId)) g.campaignIds.push(m.campaignId);
            g.impressions += r.impressions; g.spend += r.spend;
            if (!g.imageUrl && m.imageUrl) g.imageUrl = m.imageUrl;
            for (const [id, t] of Object.entries(r.orgs as Record<string, Touch>)) {
              const cur = g.orgs[id] ?? { impressions: 0, clicks: 0, engagements: 0, spend: 0 };
              cur.impressions += t.impressions; cur.clicks += t.clicks; cur.engagements += t.engagements; cur.spend += t.spend;
              g.orgs[id] = cur;
            }
            groups.set(key, g);
          }
          return { ads: [...groups.values()], analysed: ranked.length };
        })();

        try {
          const [campaignRows, adRes] = await Promise.all([campaignsP, adsP]);
          return new Response(JSON.stringify({
            campaigns: campaignRows.filter(Boolean),
            ads: adRes.ads,
            meta: { failedCampaigns, failedAds, adsAnalysed: adRes.analysed, campaignsAnalysed: ids.length },
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (error) {
          return new Response(JSON.stringify({ error: (error as Error).message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_account_brand': {
        // Sidebar header: the company page behind an ad account (its `reference`),
        // with name and logo, so each account shows its own brand.
        const accountId = String(params?.accountId ?? '').replace(/\D/g, '');
        if (!accountId) {
          return new Response(JSON.stringify({ error: 'accountId required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const authHdr = { 'Authorization': `Bearer ${accessToken}` };
        try {
          const accRes = await fetch(`https://api.linkedin.com/rest/adAccounts/${accountId}`, {
            headers: { ...authHdr, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' },
          });
          const acc = accRes.ok ? await accRes.json() : {};
          const orgId = String(acc?.reference ?? '').match(/organization:(\d+)/)?.[1] ?? null;
          let org: any = null;
          if (orgId) {
            const lookup = (projection: string) => fetch(
              `https://api.linkedin.com/v2/organizationsLookup?ids[0]=${orgId}&projection=(results*(${projection}))`, { headers: authHdr });
            let res = await lookup('id,localizedName,vanityName,localizedWebsite,logoV2(original~:playableStreams)');
            if (!res.ok) res = await lookup('id,localizedName,vanityName,localizedWebsite');
            if (res.ok) org = (await res.json())?.results?.[orgId] ?? null;
          }
          const els = org?.logoV2?.['original~']?.elements;
          const logos = Array.isArray(els)
            ? els
              .map((e: any) => ({ w: e?.data?.['com.linkedin.digitalmedia.mediaartifact.StillImage']?.storageSize?.width ?? 0, url: e?.identifiers?.[0]?.identifier }))
              .filter((e: any) => e.url)
              .sort((a: any, b: any) => a.w - b.w)
            : [];
          const logo = logos.find((e: any) => e.w >= 100) ?? logos[logos.length - 1];
          return new Response(JSON.stringify({
            accountName: acc?.name ?? null,
            organizationId: orgId,
            organizationName: org?.localizedName ?? null,
            website: org?.localizedWebsite ?? null,
            linkedinUrl: org?.vanityName ? `https://www.linkedin.com/company/${org.vanityName}` : null,
            logoUrl: logo?.url ?? null,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (error) {
          return new Response(JSON.stringify({ error: (error as Error).message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_overview_top_ads': {
        // Overview → Top ads, fast path. get_creative_report resolves every creative in
        // the account (per-creative reads, then a serial post-content loop that mostly
        // 403s); here: one CREATIVE-pivot analytics call, metadata for the top
        // candidates only (parallel), merge copies of one post, and the previews for
        // the winners in the same round trip.
        const { accountId, dateRange, rankBy, limit } = params || {};
        const acct = String(accountId ?? '').replace(/\D/g, '');
        if (!acct || !dateRange?.start || !dateRange?.end) {
          return new Response(JSON.stringify({ error: 'accountId and dateRange required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const top = Math.min(Math.max(Number(limit) || 6, 1), 12);
        const byResults = rankBy !== 'ctr';
        const authHdr = { 'Authorization': `Bearer ${accessToken}` };
        const [sy, sm, sd] = String(dateRange.start).split('-').map(Number);
        const [ey, em, ed] = String(dateRange.end).split('-').map(Number);
        try {
          const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics` +
            `&dateRange.start.day=${sd}&dateRange.start.month=${sm}&dateRange.start.year=${sy}` +
            `&dateRange.end.day=${ed}&dateRange.end.month=${em}&dateRange.end.year=${ey}` +
            `&timeGranularity=ALL&pivot=CREATIVE&accounts[0]=urn:li:sponsoredAccount:${acct}` +
            `&fields=impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,pivotValue&count=10000`;
          // The v2 creative list carries each ad's post reference and campaign in one call;
          // the single-creative read below often has no reference for direct sponsored content.
          const [aRes, cRes, lRes] = await Promise.all([
            fetch(analyticsUrl, { headers: authHdr }),
            fetch(`https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${acct}&count=500&fields=id,name`, { headers: authHdr }),
            fetch(`https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${acct}&count=500&fields=id,campaign,reference`, { headers: authHdr }),
          ]);
          const aJson = await aRes.json();
          if (!aRes.ok) throw new Error(aJson?.message || `LinkedIn analytics ${aRes.status}`);
          const campaignNames = new Map<string, string>();
          if (cRes.ok) for (const c of (await cRes.json()).elements || []) campaignNames.set(String(c.id), c.name);
          const listed = new Map<string, { reference: string; campaignId: string }>();
          if (lRes.ok) for (const c of (await lRes.json()).elements || []) {
            listed.set(String(c.id), { reference: typeof c.reference === 'string' ? c.reference : '', campaignId: String(c.campaign || '').split(':').pop() || '' });
          }

          type Row = { creativeId: string; impressions: number; clicks: number; spend: number; results: number };
          const rows: Row[] = (aJson.elements || []).map((el: any) => ({
            creativeId: String(el.pivotValue || '').split(':').pop() || '',
            impressions: Number(el.impressions || 0),
            clicks: Number(el.clicks || 0),
            spend: parseFloat(el.costInLocalCurrency || '0') || 0,
            results: Number(el.oneClickLeads || 0) + Number(el.externalWebsiteConversions || 0),
          })).filter((r: Row) => /^\d+$/.test(r.creativeId) && r.impressions > 0);

          // Candidates: enough to find every copy of the winning posts.
          const candidates = [...rows]
            .sort((a, b) => b.results - a.results || b.impressions - a.impressions)
            .slice(0, 30);
          type Copy = { introText: string; headline: string; cta: string };
          const meta = new Map<string, { name: string; campaignId: string; reference: string; imageUrl: string; copy: Copy }>();
          await mapWithConcurrency(candidates, 8, async (r) => {
            const l = listed.get(r.creativeId);
            const base = { name: '', campaignId: l?.campaignId || '', reference: l?.reference || '', imageUrl: '', copy: { introText: '', headline: '', cta: '' } };
            try {
              const res = await readCreative(acct, r.creativeId);
              if (res.ok) {
                const c = await res.json();
                const md = metadataCopy(c);
                // Same naming as get_creative_report: the ad name, else headline, else intro text.
                base.name = (typeof c.name === 'string' ? c.name.trim() : '') || md.headline || md.introText.slice(0, 80);
                base.campaignId = String(c.campaign || '').split(':').pop() || base.campaignId;
                base.reference = (typeof c.content?.reference === 'string' ? c.content.reference : '') || base.reference;
                base.imageUrl = md.imageUrl;
                // Ad copy, for rebuilding a preview when LinkedIn won't render one (lead gen ads 422).
                const ctaRaw = typeof c.leadgenCallToAction?.label === 'string' ? c.leadgenCallToAction.label : '';
                base.copy = {
                  introText: md.introText,
                  headline: md.headline,
                  cta: ctaRaw ? ctaRaw.toLowerCase().replace(/_/g, ' ').replace(/^./, (x: string) => x.toUpperCase()) : '',
                };
              }
            } catch { /* fall back to the list's reference and campaign */ }
            meta.set(r.creativeId, base);
          });

          // One row per post: copies of the same post across campaigns are summed.
          const groups = new Map<string, Row[]>();
          for (const r of candidates) {
            const m = meta.get(r.creativeId);
            const key = m?.reference ? `ref:${m.reference}` : m?.name ? `txt:${m.name.toLowerCase().replace(/\s+/g, ' ')}` : `id:${r.creativeId}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key)!.push(r);
          }
          const merged = [...groups.values()].map((g) => {
            const lead = [...g].sort((a, b) => b.spend - a.spend || b.impressions - a.impressions)[0];
            const m = meta.get(lead.creativeId);
            const campaigns = [...new Set(g.map((r) => campaignNames.get(meta.get(r.creativeId)?.campaignId || '') || '').filter(Boolean))];
            return {
              creativeId: lead.creativeId,
              creativeName: m?.name || `Ad ${lead.creativeId}`,
              campaignName: campaignNames.get(m?.campaignId || '') || '',
              campaigns,
              reference: m?.reference || undefined,
              imageUrl: m?.imageUrl || g.map((r) => meta.get(r.creativeId)?.imageUrl).find(Boolean) || undefined,
              copy: m?.copy,
              impressions: g.reduce((s, r) => s + r.impressions, 0),
              clicks: g.reduce((s, r) => s + r.clicks, 0),
              spend: g.reduce((s, r) => s + r.spend, 0),
              results: g.reduce((s, r) => s + r.results, 0),
            };
          });
          const winners = merged
            .filter((r) => r.impressions >= 200)
            .sort((a, b) => (byResults ? b.results - a.results : 0) || b.clicks / b.impressions - a.clicks / a.impressions)
            .slice(0, top);

          // Previews for the winners, in parallel, in this same response.
          const accountUrn = encodeURIComponent(`urn:li:sponsoredAccount:${acct}`);
          await mapWithConcurrency(winners, 6, async (w: any) => {
            try {
              const res = await fetch(
                `https://api.linkedin.com/rest/adPreviews?q=creative&creative=${encodeURIComponent(`urn:li:sponsoredCreative:${w.creativeId}`)}&account=${accountUrn}`,
                { headers: { ...authHdr, 'LinkedIn-Version': CREATIVE_READ_VERSION, 'X-Restli-Protocol-Version': '2.0.0' }, signal: AbortSignal.timeout(8000) },
              );
              if (!res.ok) { w.preview = null; return; }
              const el = ((await res.json()).elements || []).find((e: any) => e.preview);
              const html: string = el?.preview || '';
              const src = html.match(/src=["']([^"']+)["']/)?.[1]?.replace(/&amp;/g, '&');
              w.preview = src ? { url: src } : html ? { html } : null;
            } catch { w.preview = null; }
          });

          return new Response(JSON.stringify({ ads: winners }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (error) {
          return new Response(JSON.stringify({ error: (error as Error).message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_post_ads': {
        // ThoughtOS space: every LinkedIn post this account advertises, with all its ads summed.
        // get_overview_top_ads only covers the top ads, so most posts had no spend.
        const acct = String(params?.accountId ?? '').replace(/\D/g, '');
        const start = String(params?.start ?? '');
        if (!acct || !/^\d{4}-\d{2}-\d{2}$/.test(start)) {
          return new Response(JSON.stringify({ error: 'accountId and start (YYYY-MM-DD) required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const authHdr = { 'Authorization': `Bearer ${accessToken}` };
        const [sy, sm, sd] = start.split('-').map(Number);
        try {
          const readAds = async () => {
            const all: any[] = [];
            const size = 500;
            // Four pages at a time: large accounts hold thousands of ads.
            for (let first = 0; first < 20000; first += size * 4) {
              const pages = await Promise.all([0, 1, 2, 3].map(async (i) => {
                const res = await fetch(`https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${acct}&count=${size}&start=${first + i * size}&fields=id,reference,status`, { headers: authHdr });
                const json = await res.json().catch(() => null);
                return res.ok && Array.isArray(json?.elements) ? json.elements : new Error(json?.message || `LinkedIn ads ${res.status}`);
              }));
              for (const page of pages) {
                if (page instanceof Error) throw page;
                all.push(...page);
                if (page.length < size) return all; // the pages after the last one don't matter
              }
            }
            return all;
          };
          const readTotals = async () => {
            const res = await fetch(`https://api.linkedin.com/v2/adAnalyticsV2?q=analytics` +
              `&dateRange.start.day=${sd}&dateRange.start.month=${sm}&dateRange.start.year=${sy}` +
              `&timeGranularity=ALL&pivot=CREATIVE&accounts[0]=urn:li:sponsoredAccount:${acct}` +
              `&fields=impressions,costInLocalCurrency,pivotValue&count=10000`, { headers: authHdr });
            const json = await res.json().catch(() => null);
            if (!res.ok || !Array.isArray(json?.elements)) throw new Error(json?.message || `LinkedIn analytics ${res.status}`);
            return new Map<string, any>(json.elements.map((el: any) => [String(el.pivotValue || '').split(':').pop() || '', el]));
          };
          const [ads, totals] = await Promise.all([
            readAds(),
            // Without the numbers the ad counts still show.
            readTotals().catch((e) => { console.error('[get_post_ads] totals:', (e as Error).message); return null; }),
          ]);
          const posts = new Map<string, { reference: string; ads: number; active: number; spend: number | null; impressions: number | null }>();
          for (const ad of ads) {
            const reference = typeof ad.reference === 'string' ? ad.reference : '';
            if (!/^urn:li:(share|ugcPost|activity):/.test(reference)) continue;
            const row = posts.get(reference) ?? { reference, ads: 0, active: 0, spend: totals ? 0 : null, impressions: totals ? 0 : null };
            row.ads += 1;
            if (ad.status === 'ACTIVE') row.active += 1;
            const t = totals?.get(String(ad.id));
            if (t) {
              row.spend = (row.spend ?? 0) + (parseFloat(t.costInLocalCurrency || '0') || 0);
              row.impressions = (row.impressions ?? 0) + Number(t.impressions || 0);
            }
            posts.set(reference, row);
          }
          return new Response(JSON.stringify({ posts: [...posts.values()] }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (error) {
          return new Response(JSON.stringify({ error: (error as Error).message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_overview_videos': {
        // Overview → Video: the funnel per video, aggregated by video name (the same
        // video often runs as several ads across campaigns). One CREATIVE-pivot call
        // with the video fields, then metadata reads for the video ads only.
        const { accountId, dateRange } = params || {};
        const acct = String(accountId ?? '').replace(/\D/g, '');
        if (!acct || !dateRange?.start || !dateRange?.end) {
          return new Response(JSON.stringify({ error: 'accountId and dateRange required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
        const authHdr = { 'Authorization': `Bearer ${accessToken}` };
        const [sy, sm, sd] = String(dateRange.start).split('-').map(Number);
        const [ey, em, ed] = String(dateRange.end).split('-').map(Number);
        try {
          const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics` +
            `&dateRange.start.day=${sd}&dateRange.start.month=${sm}&dateRange.start.year=${sy}` +
            `&dateRange.end.day=${ed}&dateRange.end.month=${em}&dateRange.end.year=${ey}` +
            `&timeGranularity=ALL&pivot=CREATIVE&accounts[0]=urn:li:sponsoredAccount:${acct}` +
            `&fields=impressions,costInLocalCurrency,videoStarts,videoViews,videoFirstQuartileCompletions,videoMidpointCompletions,videoThirdQuartileCompletions,videoCompletions,pivotValue&count=10000`;
          const [aRes, cRes, lRes] = await Promise.all([
            fetch(analyticsUrl, { headers: authHdr }),
            fetch(`https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${acct}&count=500&fields=id,name`, { headers: authHdr }),
            fetch(`https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${acct}&count=500&fields=id,campaign`, { headers: authHdr }),
          ]);
          const aJson = await aRes.json();
          if (!aRes.ok) throw new Error(aJson?.message || `LinkedIn analytics ${aRes.status}`);
          const campaignNames = new Map<string, string>();
          if (cRes.ok) for (const c of (await cRes.json()).elements || []) campaignNames.set(String(c.id), c.name);
          const listedCampaign = new Map<string, string>();
          if (lRes.ok) for (const c of (await lRes.json()).elements || []) listedCampaign.set(String(c.id), String(c.campaign || '').split(':').pop() || '');

          type VRow = { creativeId: string; impressions: number; spend: number; starts: number; views: number; q1: number; q2: number; q3: number; completions: number };
          const rows: VRow[] = (aJson.elements || []).map((el: any) => ({
            creativeId: String(el.pivotValue || '').split(':').pop() || '',
            impressions: Number(el.impressions || 0),
            spend: parseFloat(el.costInLocalCurrency || '0') || 0,
            starts: Number(el.videoStarts || 0),
            views: Number(el.videoViews || 0),
            q1: Number(el.videoFirstQuartileCompletions || 0),
            q2: Number(el.videoMidpointCompletions || 0),
            q3: Number(el.videoThirdQuartileCompletions || 0),
            completions: Number(el.videoCompletions || 0),
          })).filter((r: VRow) => /^\d+$/.test(r.creativeId) && r.starts + r.views > 0)
            .sort((a: VRow, b: VRow) => b.views - a.views || b.starts - a.starts)
            .slice(0, 60);

          const meta = new Map<string, { name: string; campaignId: string }>();
          await mapWithConcurrency(rows, 8, async (r) => {
            const base = { name: '', campaignId: listedCampaign.get(r.creativeId) || '' };
            try {
              const res = await readCreative(acct, r.creativeId);
              if (res.ok) {
                const c = await res.json();
                const md = metadataCopy(c);
                base.name = (typeof c.name === 'string' ? c.name.trim() : '') || md.headline || md.introText.slice(0, 80);
                base.campaignId = String(c.campaign || '').split(':').pop() || base.campaignId;
              }
            } catch { /* keep the list's campaign; unnamed ads stay separate */ }
            meta.set(r.creativeId, base);
          });

          // One row per video name; unnamed ads stay on their own.
          const groups = new Map<string, VRow[]>();
          for (const r of rows) {
            const name = meta.get(r.creativeId)?.name || '';
            const key = name ? name.toLowerCase().replace(/\s+/g, ' ') : `id:${r.creativeId}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key)!.push(r);
          }
          const sumOf = (g: VRow[], k: keyof Omit<VRow, 'creativeId'>) => g.reduce((s, r) => s + (r[k] as number), 0);
          const videos = [...groups.values()].map((g) => {
            const lead = [...g].sort((a, b) => b.views - a.views)[0];
            return {
              name: meta.get(lead.creativeId)?.name || `Ad ${lead.creativeId}`,
              ads: g.length,
              campaigns: [...new Set(g.map((r) => campaignNames.get(meta.get(r.creativeId)?.campaignId || '') || '').filter(Boolean))],
              impressions: sumOf(g, 'impressions'),
              spend: sumOf(g, 'spend'),
              starts: sumOf(g, 'starts'),
              views: sumOf(g, 'views'),
              q1: sumOf(g, 'q1'),
              q2: sumOf(g, 'q2'),
              q3: sumOf(g, 'q3'),
              completions: sumOf(g, 'completions'),
            };
          }).sort((a, b) => b.views - a.views);

          return new Response(JSON.stringify({ videos }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (error) {
          return new Response(JSON.stringify({ error: (error as Error).message }), {
            status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }
      }

      case 'get_weekly_report': {
        const { accountId } = params || {};
        if (!accountId) {
          return new Response(JSON.stringify({ error: 'accountId required' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          });
        }

        // ── Date ranges (last full Sun–Sat week + the week before) ────────
        const now = new Date();
        const dayOfWeek = now.getDay(); // 0=Sun
        // Find the most recent Saturday (end of last full week)
        const daysToLastSat = dayOfWeek === 6 ? 0 : dayOfWeek + 1; // if today is Sat(6) it's 0, Sun(0)->1, Mon(1)->2 …
        const lastSaturday = new Date(now);
        lastSaturday.setDate(now.getDate() - daysToLastSat);
        lastSaturday.setHours(0, 0, 0, 0);

        // Sunday of the last full week = lastSaturday - 6
        const reportSunday = new Date(lastSaturday);
        reportSunday.setDate(lastSaturday.getDate() - 6);

        // Previous week for comparison
        const prevSaturday = new Date(reportSunday);
        prevSaturday.setDate(reportSunday.getDate() - 1);
        const prevSunday = new Date(prevSaturday);
        prevSunday.setDate(prevSaturday.getDate() - 6);

        const fmtD = (d: Date) =>
          `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

        const thisWeekRange = { start: fmtD(reportSunday), end: fmtD(lastSaturday) };
        const lastWeekRange = { start: fmtD(prevSunday), end: fmtD(prevSaturday) };

        console.log(`[get_weekly_report] thisWeek: ${thisWeekRange.start} → ${thisWeekRange.end}`);
        console.log(`[get_weekly_report] lastWeek: ${lastWeekRange.start} → ${lastWeekRange.end}`);

        // ── URL builder ─────────────────────────────────────────────────────
        function wrBuildUrl(start: string, end: string, pivot: string, gran: string, extraFields = '') {
          const [sy, sm, sd] = start.split('-').map(Number);
          const [ey, em, ed] = end.split('-').map(Number);
          const baseFields = 'impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,pivotValue';
          return `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics` +
            `&dateRange.start.day=${sd}&dateRange.start.month=${sm}&dateRange.start.year=${sy}` +
            `&dateRange.end.day=${ed}&dateRange.end.month=${em}&dateRange.end.year=${ey}` +
            `&timeGranularity=${gran}&pivot=${pivot}` +
            `&accounts[0]=urn:li:sponsoredAccount:${accountId}` +
            `&fields=${baseFields}${extraFields ? ',' + extraFields : ''}&count=10000`;
        }

        const authHdr = { 'Authorization': `Bearer ${accessToken}` };

        // Build daily URL with dateRange field
        const [dsy, dsm, dsd] = thisWeekRange.start.split('-').map(Number);
        const [dey, dem, ded] = thisWeekRange.end.split('-').map(Number);
        const dailyUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics` +
          `&dateRange.start.day=${dsd}&dateRange.start.month=${dsm}&dateRange.start.year=${dsy}` +
          `&dateRange.end.day=${ded}&dateRange.end.month=${dem}&dateRange.end.year=${dey}` +
          `&timeGranularity=DAILY&pivot=CREATIVE` +
          `&accounts[0]=urn:li:sponsoredAccount:${accountId}` +
          `&fields=impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,pivotValue,dateRange&count=10000`;

        // ── Parallel analytics + campaign fetch ──────────────────────────────
        console.log('[get_weekly_report] Fetching analytics in parallel...');
        const [
          r_creativeThis, r_creativeLast,
          r_campaignThis, r_campaignLast,
          r_dailyThis,
          r_jobTitle, r_seniority, r_industry, r_companySize,
          r_campaigns,
          r_campGroupThis, r_campGroupLast,
        ] = await Promise.allSettled([
          fetch(wrBuildUrl(thisWeekRange.start, thisWeekRange.end, 'CREATIVE', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(lastWeekRange.start, lastWeekRange.end, 'CREATIVE', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(thisWeekRange.start, thisWeekRange.end, 'CAMPAIGN', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(lastWeekRange.start, lastWeekRange.end, 'CAMPAIGN', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(dailyUrl, { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(thisWeekRange.start, thisWeekRange.end, 'MEMBER_JOB_TITLE', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(thisWeekRange.start, thisWeekRange.end, 'MEMBER_SENIORITY', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(thisWeekRange.start, thisWeekRange.end, 'MEMBER_INDUSTRY', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(thisWeekRange.start, thisWeekRange.end, 'MEMBER_COMPANY_SIZE', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(`https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500&fields=id,name,status,objectiveType,campaignGroup,type`, { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(thisWeekRange.start, thisWeekRange.end, 'CAMPAIGN_GROUP', 'ALL'), { headers: authHdr }).then(r => r.json()),
          fetch(wrBuildUrl(lastWeekRange.start, lastWeekRange.end, 'CAMPAIGN_GROUP', 'ALL'), { headers: authHdr }).then(r => r.json()),
        ]);

        function wrEls(r: PromiseSettledResult<any>): any[] {
          return r.status === 'fulfilled' ? (r.value?.elements || []) : [];
        }

        console.log(`[get_weekly_report] Creative this week: ${wrEls(r_creativeThis).length}, last week: ${wrEls(r_creativeLast).length}`);
        console.log(`[get_weekly_report] Campaign this week: ${wrEls(r_campaignThis).length}, last week: ${wrEls(r_campaignLast).length}`);

        // ── Build analytics maps first ───────────────────────────────────────
        const creativeThisMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();
        const creativeLastMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();

        for (const el of wrEls(r_creativeThis)) {
          const p = wrParseEl(el);
          creativeThisMap.set(p.urn, { impressions: p.impressions, clicks: p.clicks, spent: p.spent, leads: p.leads });
        }
        for (const el of wrEls(r_creativeLast)) {
          const p = wrParseEl(el);
          creativeLastMap.set(p.urn, { impressions: p.impressions, clicks: p.clicks, spent: p.spent, leads: p.leads });
        }

        // ── Creative metadata (names, images, form URNs) ─────────────────────
        const creativeMetaMap = new Map<string, { name: string; imageUrl: string; type: string; status: string; formUrn: string; campaignId: string }>();

        // Step A: Fetch individual creative details (name + image + reference) for every creative
        // that appears in the analytics — same approach as get_creative_performance_report
        const wrAllCreativeIds = new Set<string>();
        for (const urn of [...creativeThisMap.keys(), ...creativeLastMap.keys()]) {
          const id = urn.split(':').pop();
          if (id) wrAllCreativeIds.add(id);
        }
        const wrCreativeIdArr = [...wrAllCreativeIds];
        const wrRefMap = new Map<string, string>(); // creativeId → reference URN

        const wrDetailBatch = 50;
        for (let i = 0; i < wrCreativeIdArr.length; i += wrDetailBatch) {
          const batch = wrCreativeIdArr.slice(i, i + wrDetailBatch);
          await Promise.all(batch.map(async (creativeId) => {
            try {
              const urn = encodeURIComponent(`urn:li:sponsoredCreative:${creativeId}`);
              const resp = await fetch(
                `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${urn}`,
                { headers: { ...authHdr, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' } }
              );
              if (!resp.ok) { await resp.text(); return; }
              const d = await resp.json();
              const content = d.content || {};
              const ref = content.reference || '';
              if (ref) wrRefMap.set(creativeId, ref);
              let imageUrl = content.media?.downloadUrl || '';
              if (!imageUrl && content.landingPage?.landingPageMedia?.thumbnail) imageUrl = content.landingPage.landingPageMedia.thumbnail;
              if (!imageUrl && content.spotlight?.logo?.downloadUrl) imageUrl = content.spotlight.logo.downloadUrl;
              if (!imageUrl && content.followCompany?.logo?.downloadUrl) imageUrl = content.followCompany.logo.downloadUrl;
              if (!imageUrl && Array.isArray(content.mediaContent) && content.mediaContent[0]) {
                imageUrl = content.mediaContent[0]?.media?.downloadUrl || content.mediaContent[0]?.downloadUrl || '';
              }
              const formUrn = content.leadGenerationForm || '';
              const campId = (d.campaign || '').split(':').pop() || '';

              // Determine creative type from content structure
              let resolvedType = 'SPONSORED_CONTENT';
              if (content.spotlight) resolvedType = 'SPOTLIGHT_AD';
              else if (content.followCompany) resolvedType = 'FOLLOWER_AD';
              else if (content.jobs) resolvedType = 'JOBS_AD';
              else if (content.textAd) resolvedType = 'TEXT_AD';
              else if (Array.isArray(content.mediaContent) && content.mediaContent.length > 1) resolvedType = 'CAROUSEL';
              else if (ref && (ref.includes('video') || ref.includes('ugcVideo'))) resolvedType = 'VIDEO';
              else if (ref && ref.includes('document')) resolvedType = 'DOCUMENT_AD';
              // else stays SPONSORED_CONTENT (single image)

              creativeMetaMap.set(creativeId, {
                name: d.name || '',
                imageUrl,
                type: resolvedType,
                status: d.status || 'UNKNOWN',
                formUrn,
                campaignId: campId,
              });
            } catch (e) { /* ignore */ }
          }));
        }

        // Step B: Resolve UGC post / share text for creatives still missing a name
        const wrNeedRef = wrCreativeIdArr.filter(id => !creativeMetaMap.get(id)?.name && wrRefMap.has(id));
        const wrUniqueRefs = [...new Set(wrNeedRef.map(id => wrRefMap.get(id)!))];
        const wrRefNameCache = new Map<string, string>();
        const wrRefImageCache = new Map<string, string>();

        const wrRefBatch = 30;
        for (let i = 0; i < wrUniqueRefs.length; i += wrRefBatch) {
          await Promise.all(wrUniqueRefs.slice(i, i + wrRefBatch).map(async (reference) => {
            try {
              if (reference.includes('ugcPost')) {
                const pid = reference.split(':').pop();
                const resp = await fetch(`https://api.linkedin.com/v2/ugcPosts/${pid}`, { headers: authHdr });
                if (resp.ok) {
                  const post = await resp.json();
                  const sc = post.specificContent?.['com.linkedin.ugc.ShareContent'];
                  const txt = sc?.shareCommentary?.text || '';
                  if (txt.trim()) wrRefNameCache.set(reference, txt.replace(/\s+/g, ' ').trim().slice(0, 80));
                  const media = sc?.media?.[0];
                  const img = media?.thumbnails?.[0]?.url || media?.originalUrl || '';
                  if (img) wrRefImageCache.set(reference, img);
                } else { await resp.text(); }
              } else if (reference.includes('share')) {
                const sid = reference.split(':').pop();
                const resp = await fetch(`https://api.linkedin.com/v2/shares/${sid}`, { headers: authHdr });
                if (resp.ok) {
                  const share = await resp.json();
                  const txt = share.text?.text || '';
                  if (txt.trim()) wrRefNameCache.set(reference, txt.replace(/\s+/g, ' ').trim().slice(0, 80));
                  const ce = share.content?.contentEntities?.[0];
                  const img = ce?.thumbnails?.[0]?.resolvedUrl || ce?.thumbnails?.[0]?.url || '';
                  if (img) wrRefImageCache.set(reference, img);
                } else { await resp.text(); }
              }
            } catch (e) { /* ignore */ }
          }));
        }

        // Apply resolved names/images from share content
        for (const creativeId of wrCreativeIdArr) {
          const meta = creativeMetaMap.get(creativeId);
          const ref = wrRefMap.get(creativeId);
          if (meta && ref) {
            if (!meta.name) meta.name = wrRefNameCache.get(ref) || '';
            if (!meta.imageUrl) meta.imageUrl = wrRefImageCache.get(ref) || '';
          }
        }

        console.log(`[get_weekly_report] Creative metadata: ${creativeMetaMap.size} resolved, refs fetched: ${wrUniqueRefs.length}`);

        // ── Campaign names + objective + group ────────────────────────────
        const campaignNameMap = new Map<string, { name: string; status: string; objectiveType: string; campaignGroupId: string; type: string }>();
        for (const camp of wrEls(r_campaigns)) {
          const cgUrn = camp.campaignGroup || '';
          const cgId = cgUrn.split(':').pop() || '';
          campaignNameMap.set(camp.id?.toString() || '', {
            name: camp.name || `Campaign ${camp.id}`,
            status: camp.status || 'UNKNOWN',
            objectiveType: camp.objectiveType || 'UNKNOWN',
            campaignGroupId: cgId,
            type: camp.type || 'SPONSORED_UPDATES',
          });
        }

        // ── Lead form names ──────────────────────────────────────────────────
        const formNameMap = new Map<string, string>();
        try {
          const ownerParam = encodeURIComponent(`urn:li:sponsoredAccount:${accountId}`);
          const resp = await fetch(
            `https://api.linkedin.com/rest/leadForms?q=owner&owner=${ownerParam}&count=500`,
            { headers: { ...authHdr, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0' } }
          );
          if (resp.ok) {
            const data = await resp.json();
            for (const form of (data.elements || [])) {
              const id = (form.id || '').toString().split(':').pop() || '';
              const localized = form.name?.localized || form.name || {};
              const name = typeof localized === 'string' ? localized : ((Object.values(localized)[0] as string) || `Form ${id}`);
              if (id) formNameMap.set(id, name);
              if (form.id) formNameMap.set(form.id.toString(), name);
              if (form.leadGenerationFormUrn) formNameMap.set(form.leadGenerationFormUrn, name);
            }
          }
        } catch (err) { console.error('[get_weekly_report] Lead form names error:', err); }

        // ── Analytics parse helpers ──────────────────────────────────────────
        function wrParseEl(el: any) {
          return {
            urn: el.pivotValue || '',
            impressions: el.impressions || 0,
            clicks: el.clicks || 0,
            spent: parseFloat(el.costInLocalCurrency || '0'),
            leads: (el.oneClickLeads || 0),
          };
        }

        function wrPct(current: number, previous: number): number | null {
          if (previous === 0) return null;
          return ((current - previous) / previous) * 100;
        }

        function wrMetrics(m: { impressions: number; clicks: number; spent: number; leads: number }) {
          return {
            ...m,
            ctr: m.impressions > 0 ? (m.clicks / m.impressions) * 100 : 0,
            cpl: m.leads > 0 ? m.spent / m.leads : 0,
          };
        }

        // ── By creative (maps already built above) ──────────────────────────

        // Daily trend per creative
        const creativeTrendMap = new Map<string, { date: string; spent: number; clicks: number; leads: number; impressions: number }[]>();
        for (const el of wrEls(r_dailyThis)) {
          const urn = el.pivotValue || '';
          const dr = el.dateRange?.start;
          if (!dr) continue;
          const date = `${dr.year}-${String(dr.month).padStart(2, '0')}-${String(dr.day).padStart(2, '0')}`;
          if (!creativeTrendMap.has(urn)) creativeTrendMap.set(urn, []);
          creativeTrendMap.get(urn)!.push({
            date,
            spent: parseFloat(el.costInLocalCurrency || '0'),
            clicks: el.clicks || 0,
            leads: (el.oneClickLeads || 0),
            impressions: el.impressions || 0,
          });
        }

        // Build per-URN rows then aggregate by creative name
        const allCreativeUrns = new Set([...creativeThisMap.keys(), ...creativeLastMap.keys()]);

        type NameAgg = {
          creativeName: string; imageUrl: string; type: string; status: string; formUrn: string; campaignId: string;
          thisW: { impressions: number; clicks: number; spent: number; leads: number };
          lastW: { impressions: number; clicks: number; spent: number; leads: number };
          trendByDate: Map<string, { spent: number; clicks: number; leads: number; impressions: number }>;
        };
        const byNameAgg = new Map<string, NameAgg>();

        for (const urn of allCreativeUrns) {
          const id = urn.split(':').pop() || urn;
          const meta = creativeMetaMap.get(id) || { name: '', imageUrl: '', type: 'UNKNOWN', status: 'UNKNOWN', formUrn: '', campaignId: '' };
          const creativeName = meta.name || `Creative ${id}`;
          const thisW = creativeThisMap.get(urn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          const lastW = creativeLastMap.get(urn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          const trendPoints = (creativeTrendMap.get(urn) || []).sort((a, b) => a.date.localeCompare(b.date));

          // Refine type using campaign info
          let finalType = meta.type;
          const campInfo = campaignNameMap.get(meta.campaignId);
          if (campInfo) {
            if (campInfo.type === 'SPONSORED_INMAILS') finalType = 'MESSAGE_AD';
            else if (campInfo.type === 'TEXT_AD') finalType = 'TEXT_AD';
            else if (campInfo.type === 'DYNAMIC') {
              if (finalType === 'SPONSORED_CONTENT') finalType = 'SPOTLIGHT_AD';
            }
          }
          // Determine gated vs engagement using formUrn OR campaign objective
          const hasForm = !!(meta.formUrn);
          const isLeadGenCampaign = campInfo?.objectiveType === 'LEAD_GENERATION';
          const isGated = hasForm || isLeadGenCampaign;
          if (isGated && (finalType === 'SPONSORED_CONTENT' || finalType === 'VIDEO' || finalType === 'DOCUMENT_AD' || finalType === 'CAROUSEL')) {
            if (finalType === 'VIDEO') finalType = 'VIDEO_GATED';
            else if (finalType === 'DOCUMENT_AD') finalType = 'DOC_GATED';
            else if (finalType === 'CAROUSEL') finalType = 'CAROUSEL_GATED';
            else finalType = 'IMAGE_GATED';
          } else if (!isGated && finalType === 'SPONSORED_CONTENT') {
            finalType = 'IMAGE_ENG';
          }

          if (!byNameAgg.has(creativeName)) {
            byNameAgg.set(creativeName, {
              creativeName,
              imageUrl: meta.imageUrl || '',
              type: finalType,
              status: meta.status,
              formUrn: meta.formUrn,
              campaignId: meta.campaignId,
              thisW: { ...thisW },
              lastW: { ...lastW },
              trendByDate: new Map(trendPoints.map(t => [t.date, { spent: t.spent, clicks: t.clicks, leads: t.leads, impressions: t.impressions }])),
            });
          } else {
            const agg = byNameAgg.get(creativeName)!;
            if (!agg.imageUrl && meta.imageUrl) agg.imageUrl = meta.imageUrl;
            agg.thisW.spent += thisW.spent;
            agg.thisW.impressions += thisW.impressions;
            agg.thisW.clicks += thisW.clicks;
            agg.thisW.leads += thisW.leads;
            agg.lastW.spent += lastW.spent;
            agg.lastW.impressions += lastW.impressions;
            agg.lastW.clicks += lastW.clicks;
            agg.lastW.leads += lastW.leads;
            for (const pt of trendPoints) {
              const ex = agg.trendByDate.get(pt.date);
              if (ex) { ex.spent += pt.spent; ex.clicks += pt.clicks; ex.leads += pt.leads; ex.impressions += pt.impressions; }
              else agg.trendByDate.set(pt.date, { spent: pt.spent, clicks: pt.clicks, leads: pt.leads, impressions: pt.impressions });
            }
          }
        }

        const byCreative = [...byNameAgg.values()].map(agg => ({
          creativeName: agg.creativeName,
          imageUrl: agg.imageUrl,
          type: agg.type,
          status: agg.status,
          formUrn: agg.formUrn,
          campaignId: agg.campaignId,
          thisWeek: wrMetrics(agg.thisW),
          lastWeek: wrMetrics(agg.lastW),
          pctSpentChange: wrPct(agg.thisW.spent, agg.lastW.spent),
          pctCplChange: wrPct(
            agg.thisW.leads > 0 ? agg.thisW.spent / agg.thisW.leads : 0,
            agg.lastW.leads > 0 ? agg.lastW.spent / agg.lastW.leads : 0
          ),
          trend: [...agg.trendByDate.entries()]
            .map(([date, pt]) => ({ date, ...pt }))
            .sort((a, b) => a.date.localeCompare(b.date)),
        })).sort((a, b) => b.thisWeek.spent - a.thisWeek.spent);

        // ── By campaign ──────────────────────────────────────────────────────
        const campThisMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();
        const campLastMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();

        for (const el of wrEls(r_campaignThis)) {
          const p = wrParseEl(el);
          campThisMap.set(p.urn, { impressions: p.impressions, clicks: p.clicks, spent: p.spent, leads: p.leads });
        }
        for (const el of wrEls(r_campaignLast)) {
          const p = wrParseEl(el);
          campLastMap.set(p.urn, { impressions: p.impressions, clicks: p.clicks, spent: p.spent, leads: p.leads });
        }

        const allCampUrns = new Set([...campThisMap.keys(), ...campLastMap.keys()]);
        const byCampaign = [...allCampUrns].map(urn => {
          const id = urn.split(':').pop() || urn;
          const meta = campaignNameMap.get(id) || { name: `Campaign ${id}`, status: 'UNKNOWN', objectiveType: 'UNKNOWN', campaignGroupId: '' };
          const thisW = campThisMap.get(urn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          const lastW = campLastMap.get(urn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          return {
            campaignId: id,
            campaignName: meta.name,
            status: meta.status,
            objectiveType: meta.objectiveType,
            campaignGroupId: meta.campaignGroupId,
            thisWeek: wrMetrics(thisW),
            lastWeek: wrMetrics(lastW),
            pctSpentChange: wrPct(thisW.spent, lastW.spent),
            pctCplChange: wrPct(
              thisW.leads > 0 ? thisW.spent / thisW.leads : 0,
              lastW.leads > 0 ? lastW.spent / lastW.leads : 0
            ),
          };
        }).sort((a, b) => b.thisWeek.spent - a.thisWeek.spent);

        // ── By campaign group ────────────────────────────────────────────────
        const campGroupNameMap = new Map<string, string>();
        try {
          const cgResp = await fetch(
            `https://api.linkedin.com/v2/adCampaignGroupsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}&count=500`,
            { headers: authHdr }
          );
          if (cgResp.ok) {
            const cgData = await cgResp.json();
            for (const g of (cgData.elements || [])) {
              campGroupNameMap.set(g.id?.toString() || '', g.name || `Group ${g.id}`);
            }
          }
        } catch (e) { console.error('[get_weekly_report] Campaign group names error:', e); }

        const cgThisMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();
        const cgLastMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();
        for (const el of wrEls(r_campGroupThis)) {
          const p = wrParseEl(el);
          cgThisMap.set(p.urn, { impressions: p.impressions, clicks: p.clicks, spent: p.spent, leads: p.leads });
        }
        for (const el of wrEls(r_campGroupLast)) {
          const p = wrParseEl(el);
          cgLastMap.set(p.urn, { impressions: p.impressions, clicks: p.clicks, spent: p.spent, leads: p.leads });
        }
        const allCgUrns = new Set([...cgThisMap.keys(), ...cgLastMap.keys()]);
        const byCampaignGroup = [...allCgUrns].map(urn => {
          const id = urn.split(':').pop() || urn;
          const groupName = campGroupNameMap.get(id) || `Group ${id}`;
          const thisW = cgThisMap.get(urn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          const lastW = cgLastMap.get(urn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          return {
            campaignGroupId: id,
            campaignGroupName: groupName,
            thisWeek: wrMetrics(thisW),
            lastWeek: wrMetrics(lastW),
            pctSpentChange: wrPct(thisW.spent, lastW.spent),
            pctCplChange: wrPct(
              thisW.leads > 0 ? thisW.spent / thisW.leads : 0,
              lastW.leads > 0 ? lastW.spent / lastW.leads : 0
            ),
          };
        }).sort((a, b) => b.thisWeek.spent - a.thisWeek.spent);

        // ── By lead form (group creative analytics by form URN) ───────────────
        const formThisMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();
        const formLastMap = new Map<string, { impressions: number; clicks: number; spent: number; leads: number }>();

        for (const [urn, thisW] of creativeThisMap) {
          const id = urn.split(':').pop() || urn;
          const meta = creativeMetaMap.get(id);
          if (!meta?.formUrn) continue;
          const existing = formThisMap.get(meta.formUrn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          existing.impressions += thisW.impressions;
          existing.clicks += thisW.clicks;
          existing.spent += thisW.spent;
          existing.leads += thisW.leads;
          formThisMap.set(meta.formUrn, existing);
        }
        for (const [urn, lastW] of creativeLastMap) {
          const id = urn.split(':').pop() || urn;
          const meta = creativeMetaMap.get(id);
          if (!meta?.formUrn) continue;
          const existing = formLastMap.get(meta.formUrn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          existing.impressions += lastW.impressions;
          existing.clicks += lastW.clicks;
          existing.spent += lastW.spent;
          existing.leads += lastW.leads;
          formLastMap.set(meta.formUrn, existing);
        }

        const allFormUrns = new Set([...formThisMap.keys(), ...formLastMap.keys()]);
        const byLeadForm = [...allFormUrns].map(formUrn => {
          const id = formUrn.split(':').pop() || formUrn;
          const formName = formNameMap.get(formUrn) || formNameMap.get(id) || `Form ${id}`;
          const thisW = formThisMap.get(formUrn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          const lastW = formLastMap.get(formUrn) || { impressions: 0, clicks: 0, spent: 0, leads: 0 };
          return {
            formId: id,
            formName,
            thisWeek: wrMetrics(thisW),
            lastWeek: wrMetrics(lastW),
            pctSpentChange: wrPct(thisW.spent, lastW.spent),
            pctCplChange: wrPct(
              thisW.leads > 0 ? thisW.spent / thisW.leads : 0,
              lastW.leads > 0 ? lastW.spent / lastW.leads : 0
            ),
          };
        }).sort((a, b) => b.thisWeek.spent - a.thisWeek.spent);

        // ── Demographics ─────────────────────────────────────────────────────
        // Resolve job title IDs to names
        const jobTitleElements = wrEls(r_jobTitle);
        const titleIds = jobTitleElements.map(el => {
          const raw = el.pivotValue || '';
          return raw.includes(':') ? raw.split(':').pop() || raw : raw;
        }).filter(Boolean);

        const titleNameMap = new Map<string, string>();
        if (titleIds.length > 0) {
          // Try title_metadata_cache first
          try {
            const { data: cachedTitles } = await supabaseClient
              .from('title_metadata_cache')
              .select('title_id, name')
              .in('title_id', titleIds);
            for (const t of (cachedTitles || [])) {
              titleNameMap.set(t.title_id, t.name);
            }
          } catch (e) { /* ignore cache errors */ }

          // Resolve remaining via LinkedIn API
          const unresolvedIds = titleIds.filter(id => !titleNameMap.has(id));
          if (unresolvedIds.length > 0) {
            const batchSize = 20;
            for (let i = 0; i < Math.min(unresolvedIds.length, 40); i += batchSize) {
              await Promise.all(unresolvedIds.slice(i, i + batchSize).map(async (titleId) => {
                try {
                  const resp = await fetch(
                    `https://api.linkedin.com/v2/standardizedTitles/${titleId}`,
                    { headers: authHdr }
                  );
                  if (resp.ok) {
                    const d = await resp.json();
                    const name = d.name?.localized?.en_US || d.name?.preferredLocale?.language
                      ? (d.name?.localized?.[Object.keys(d.name.localized)[0]] || `Title ${titleId}`)
                      : (d.name || `Title ${titleId}`);
                    titleNameMap.set(titleId, typeof name === 'string' ? name : `Title ${titleId}`);
                  }
                } catch (e) { /* ignore */ }
              }));
            }
          }
        }

        function wrParseDemos(items: any[], pivotType: string) {
          return items.map(el => {
            const rawValue = el.pivotValue || '';
            const idPart = rawValue.includes(':') ? rawValue.split(':').pop() || rawValue : rawValue;
            let resolvedName: string;
            if (pivotType === 'MEMBER_JOB_TITLE') {
              resolvedName = titleNameMap.get(idPart) || `Title ${idPart}`;
            } else {
              resolvedName = formatPivotValue(idPart, pivotType);
            }
            return {
              name: resolvedName,
              impressions: el.impressions || 0,
              clicks: el.clicks || 0,
              spent: parseFloat(el.costInLocalCurrency || '0'),
              leads: (el.oneClickLeads || 0),
            };
          }).sort((a, b) => b.impressions - a.impressions).slice(0, 20);
        }

        const demographics = {
          jobTitle: wrParseDemos(jobTitleElements, 'MEMBER_JOB_TITLE'),
          seniority: wrParseDemos(wrEls(r_seniority), 'MEMBER_SENIORITY'),
          industry: wrParseDemos(wrEls(r_industry), 'MEMBER_INDUSTRY'),
          companySize: wrParseDemos(wrEls(r_companySize), 'MEMBER_COMPANY_SIZE'),
        };

        // ── Account summary ───────────────────────────────────────────────────
        const sumReduce = (arr: typeof byCreative, period: 'thisWeek' | 'lastWeek') =>
          arr.reduce((acc, c) => ({
            spent: acc.spent + c[period].spent,
            impressions: acc.impressions + c[period].impressions,
            clicks: acc.clicks + c[period].clicks,
            leads: acc.leads + c[period].leads,
          }), { spent: 0, impressions: 0, clicks: 0, leads: 0 });

        const summaryThis = sumReduce(byCreative, 'thisWeek');
        const summaryLast = sumReduce(byCreative, 'lastWeek');

        const summary = {
          thisWeek: wrMetrics(summaryThis),
          lastWeek: wrMetrics(summaryLast),
          pctSpentChange: wrPct(summaryThis.spent, summaryLast.spent),
          pctImpressionsChange: wrPct(summaryThis.impressions, summaryLast.impressions),
          pctClicksChange: wrPct(summaryThis.clicks, summaryLast.clicks),
          pctLeadsChange: wrPct(summaryThis.leads, summaryLast.leads),
          pctCtrChange: wrPct(
            summaryThis.impressions > 0 ? (summaryThis.clicks / summaryThis.impressions) * 100 : 0,
            summaryLast.impressions > 0 ? (summaryLast.clicks / summaryLast.impressions) * 100 : 0
          ),
          pctCplChange: wrPct(
            summaryThis.leads > 0 ? summaryThis.spent / summaryThis.leads : 0,
            summaryLast.leads > 0 ? summaryLast.spent / summaryLast.leads : 0
          ),
        };

        console.log(`[get_weekly_report] Done. Creatives: ${byCreative.length}, Campaigns: ${byCampaign.length}, Groups: ${byCampaignGroup.length}, Forms: ${byLeadForm.length}`);

        return new Response(JSON.stringify({
          weekRange: { thisWeek: thisWeekRange, lastWeek: lastWeekRange },
          summary,
          byCreative,
          byCampaign,
          byCampaignGroup,
          byLeadForm,
          demographics,
        }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      case 'get_lead_gen_overview': {
        const { accountId, campaignIds } = params || {};
        if (!accountId) {
          return new Response(JSON.stringify({ error: 'accountId required' }), {
            status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }

        const now = new Date();
        const fmt2 = (d: Date) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
        const lgEnd = fmt2(now);
        const lgS30 = fmt2(new Date(now.getTime() - 30*864e5));
        const lgS7  = fmt2(new Date(now.getTime() -  7*864e5));

        const lgDp = (s: string, e: string) => {
          const [sy,sm,sd] = s.split('-').map(Number);
          const [ey,em,ed] = e.split('-').map(Number);
          return `dateRange.start.day=${sd}&dateRange.start.month=${sm}&dateRange.start.year=${sy}&dateRange.end.day=${ed}&dateRange.end.month=${em}&dateRange.end.year=${ey}`;
        };

        const lgH = { 'Authorization': `Bearer ${accessToken}` };
        const lgRH = { ...lgH, 'X-Restli-Protocol-Version': '2.0.0', 'LinkedIn-Version': LINKEDIN_VERSION };

        // Static label maps for audience insights
        const JOB_FUNCTIONS: Record<string, string> = {
          '1':'Accounting','2':'Administrative','3':'Arts & Design','4':'Business Development',
          '5':'Community & Social Services','6':'Consulting','7':'Education','8':'Engineering',
          '9':'Entrepreneurship','10':'Finance','11':'Healthcare Services','12':'Human Resources',
          '13':'Information Technology','14':'Legal','15':'Marketing','16':'Media & Communications',
          '17':'Military & Protective Services','18':'Operations','19':'Product Management',
          '20':'Program & Project Management','21':'Purchasing','22':'Quality Assurance',
          '23':'Real Estate','24':'Research','25':'Sales','26':'Support',
        };
        const SENIORITIES: Record<string, string> = {
          '1':'Unpaid','2':'Training','3':'Entry','4':'Senior','5':'Manager',
          '6':'Director','7':'VP','8':'CXO','9':'Partner','10':'Owner',
        };

        console.log(`[get_lead_gen_overview] Starting for account ${accountId}`);

        const lgGetJson = async (r: PromiseSettledResult<Response>) => {
          if (r.status === 'rejected' || !r.value.ok) return { elements: [] };
          try { return await r.value.json(); } catch { return { elements: [] }; }
        };

        // Step 1: Fetch campaigns + creatives, then filter objective locally.
        // LinkedIn's objectiveType search filter can return empty for some accounts even when LEAD_GENERATION campaigns exist.
        const lgFetchPaged = async (baseUrl: string, label: string, count = 500, maxStart = 5000) => {
          const elements: any[] = [];
          for (let start = 0; start <= maxStart; start += count) {
            const r = await fetch(`${baseUrl}&count=${count}&start=${start}`, { headers: lgH });
            if (!r.ok) {
              console.log(`[get_lead_gen_overview] ${label} fetch failed ${r.status}`);
              break;
            }
            const d = await r.json().catch(() => ({ elements: [] }));
            const page = d.elements || [];
            elements.push(...page);
            if (page.length < count) break;
          }
          console.log(`[get_lead_gen_overview] ${label}: fetched ${elements.length}`);
          return { elements };
        };

        const [dCampAll, dCreMeta] = await Promise.all([
          lgFetchPaged(`https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}`, 'campaigns', 100),
          lgFetchPaged(`https://api.linkedin.com/v2/adCreativesV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${accountId}`, 'creatives', 500),
        ]);

        const dCamp = {
          elements: (dCampAll.elements || []).filter((c: any) => String(c.objectiveType || c.type || '').toUpperCase() === 'LEAD_GENERATION'),
        };

        // Build the set of LEAD_GENERATION campaign IDs (intersected with caller's campaignIds if provided)
        let lgCampaignIds: string[] = (dCamp.elements||[])
          .map((c: any) => c.id?.toString())
          .filter(Boolean);
        if (Array.isArray(campaignIds) && campaignIds.length > 0) {
          const allowed = new Set(campaignIds.map(String));
          lgCampaignIds = lgCampaignIds.filter(id => allowed.has(id));
        }
        console.log(`[get_lead_gen_overview] Scoping to ${lgCampaignIds.length} LEAD_GENERATION campaign(s)`);

        // Restrict creatives to ones belonging to lead-gen campaigns
        const lgCampUrnSet = new Set(lgCampaignIds.map(id => `urn:li:sponsoredCampaign:${id}`));
        const lgCreativesFiltered = (dCreMeta.elements||[]).filter((c: any) => {
          const creativeCampaign = typeof c.campaign === 'string' ? c.campaign : '';
          return creativeCampaign ? lgCampUrnSet.has(creativeCampaign) : false;
        });
        const lgAllowedCreUrns = new Set<string>(
          lgCreativesFiltered.map((c: any) => `urn:li:sponsoredCreative:${c.id}`).filter(Boolean)
        );
        console.log(`[get_lead_gen_overview] ${lgCreativesFiltered.length} creatives belong to LEAD_GENERATION campaigns`);

        // Build campaigns[] filter for analytics — chunk to avoid URI-too-long
        const lgCampF = lgCampaignIds.length > 0
          ? lgCampaignIds.map((id, i) => `&campaigns[${i}]=urn:li:sponsoredCampaign:${id}`).join('')
          : '';

        const lgAUrl = (datePart: string, pivot: string) =>
          `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&${datePart}&timeGranularity=ALL&pivot=${pivot}` +
          `&accounts[0]=urn:li:sponsoredAccount:${accountId}` +
          `&fields=pivotValue,impressions,clicks,costInLocalCurrency,oneClickLeads,oneClickLeadFormOpens,externalWebsiteConversions` +
          `&count=10000${lgCampF}`;

        // If no lead-gen campaigns exist, short-circuit with empty payload
        if (lgCampaignIds.length === 0) {
          return new Response(JSON.stringify({
            campaigns: [], forms: [], topCreativesByCpl: [],
            audienceInsights: { byJobFunction: [], bySeniority: [] },
            summary: { totalLeads:0, totalSpend:0, avgCpl:0, leads7d:0, cpl7d:0, leads30d:0, cpl30d:0, totalForms:0, totalCampaigns:0 },
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // Step 2: Fetch analytics scoped to lead-gen campaigns
        // Use POST query tunneling to avoid 414 URI Too Long when many campaigns are filtered
        const lgFetchA = async (datePart: string, pivot: string): Promise<Response> => {
          const url = lgAUrl(datePart, pivot);
          if (url.length < 7000) {
            const r = await fetch(url, { headers: lgH });
            if (r.status !== 414) return r;
          }
          const qIdx = url.indexOf('?');
          const base = url.slice(0, qIdx);
          const qs = url.slice(qIdx + 1);
          return fetch(base, {
            method: 'POST',
            headers: { ...lgH, 'Content-Type': 'application/x-www-form-urlencoded', 'X-HTTP-Method-Override': 'GET' },
            body: qs,
          });
        };
        const [r30, r7, rFunc, rSen] = await Promise.allSettled([
          lgFetchA(lgDp(lgS30, lgEnd), 'CREATIVE'),
          lgFetchA(lgDp(lgS7, lgEnd), 'CREATIVE'),
          lgFetchA(lgDp(lgS30, lgEnd), 'MEMBER_JOB_FUNCTION'),
          lgFetchA(lgDp(lgS30, lgEnd), 'MEMBER_SENIORITY'),
        ]);
        const [d30, d7, dFunc, dSen] = await Promise.all([r30,r7,rFunc,rSen].map(lgGetJson));
        // Safety: also drop any creative rows not in our allowed set (defense-in-depth)
        if (lgAllowedCreUrns.size > 0) {
          d30.elements = (d30.elements||[]).filter((el: any) => !el.pivotValue || lgAllowedCreUrns.has(el.pivotValue));
          d7.elements  = (d7.elements ||[]).filter((el: any) => !el.pivotValue || lgAllowedCreUrns.has(el.pivotValue));
        }
        console.log(`[get_lead_gen_overview] Analytics30d: ${(d30.elements||[]).length}, 7d: ${(d7.elements||[]).length}, funcs: ${(dFunc.elements||[]).length}, sen: ${(dSen.elements||[]).length}`);
        // Replace dCreMeta.elements with the filtered list for downstream metadata loop
        dCreMeta.elements = lgCreativesFiltered;

        type LgAM = { impressions:number; clicks:number; spent:number; leads:number; formOpens:number };
        const lgParseA = (els: any[]): Map<string,LgAM> => {
          const m = new Map<string,LgAM>();
          for (const el of els) {
            if (!el.pivotValue) continue;
            m.set(el.pivotValue, {
              impressions: el.impressions||0,
              clicks: el.clicks||0,
              spent: parseFloat(el.costInLocalCurrency||'0'),
              // LEAD_GENERATION objective: leads = oneClickLeads only.
              // externalWebsiteConversions belong to website-conversion campaigns and would inflate leads / understate CPL.
              leads: el.oneClickLeads||0,
              formOpens: el.oneClickLeadFormOpens||0,
            });
          }
          return m;
        };

        const a30 = lgParseA(d30.elements||[]);
        const a7  = lgParseA(d7.elements||[]);

        // True totals across ALL lead-gen creatives (not just forms with leads).
        // Forms aggregate is intentionally form-scoped; summary must reflect full account spend on lead-gen.
        const lgSumAll = (m: Map<string,LgAM>) => {
          let impressions=0, clicks=0, spent=0, leads=0, formOpens=0;
          for (const v of m.values()) {
            impressions+=v.impressions; clicks+=v.clicks; spent+=v.spent; leads+=v.leads; formOpens+=v.formOpens;
          }
          return { impressions, clicks, spent, leads, formOpens };
        };
        const lgAll30 = lgSumAll(a30);
        const lgAll7  = lgSumAll(a7);

        // Creative metadata map: form URN + CTA + status
        const lgCMeta = new Map<string, { name:string; formUrn?:string; cta?:string; status?:string }>();

        const lgGetFormUrn = (c: any): string|undefined => {
          const v = c.variables?.data||{};
          const sc = v['com.linkedin.ads.SponsoredContentCreativeVariables'];
          const sv = v['com.linkedin.ads.SponsoredVideoCreativeVariables'];
          let u: string|undefined = c.leadGenFormUrn || sc?.leadGenerationContext?.leadGenFormUrn || sv?.leadGenerationContext?.leadGenFormUrn;
          if (!u) {
            const m = JSON.stringify(c).match(/urn:li:(?:adForm|leadGenForm):\(?(\d+)(?:,\d+\))?/);
            if (m) u = `urn:li:leadGenForm:${m[1]}`;
          }
          return u;
        };

        const lgGetCta = (c: any): string|undefined => {
          const v = c.variables?.data||{};
          const sc = v['com.linkedin.ads.SponsoredContentCreativeVariables'];
          return sc?.callToAction?.type || sc?.share?.content?.callToAction?.type || c.callToAction?.type;
        };

        for (const c of (dCreMeta.elements||[])) {
          const id = c.id?.toString();
          if (!id) continue;
          lgCMeta.set(`urn:li:sponsoredCreative:${id}`, {
            name: c.creativeDscName||c.name||`Creative ${id}`,
            formUrn: lgGetFormUrn(c),
            cta: lgGetCta(c),
            status: c.status||'UNKNOWN',
          });
        }

        // Discover form URNs; resolve active creatives via REST for better data
        const lgDiscoveredForms = new Set<string>();
        for (const [urn, meta] of lgCMeta) {
          if (meta.formUrn && (a30.has(urn)||a7.has(urn))) lgDiscoveredForms.add(meta.formUrn);
        }

        const lgActiveCreUrns = Array.from(a30.keys())
          .filter(u => { const m=a30.get(u)!; return m.leads>0||m.formOpens>0; })
          .slice(0, 60);

        for (let i=0; i<lgActiveCreUrns.length; i+=10) {
          await Promise.all(lgActiveCreUrns.slice(i,i+10).map(async (urn) => {
            try {
              const r = await fetch(
                `https://api.linkedin.com/rest/adAccounts/${accountId}/creatives/${encodeURIComponent(urn)}`,
                { headers: lgRH }
              );
              if (!r.ok) return;
              const cd = await r.json();
              const existing = lgCMeta.get(urn)||{name:''};
              const formUrn = lgGetFormUrn(cd);
              if (formUrn) lgDiscoveredForms.add(formUrn);
              lgCMeta.set(urn, {
                ...existing,
                name: cd.name||cd.creativeDscName||existing.name,
                formUrn: existing.formUrn||formUrn,
                cta: existing.cta||lgGetCta(cd),
              });
            } catch(_) {}
          }));
        }
        console.log(`[get_lead_gen_overview] Discovered ${lgDiscoveredForms.size} form URNs from ${lgActiveCreUrns.length} active creatives`);

        // Fetch form metadata (name, headline, description, fields)
        type LgFormMeta = { name:string; headline:string; description:string; fields:string[]; thankYouHeadline?:string };
        const lgFormMeta = new Map<string, LgFormMeta>();

        const lgExtFormId = (urn: string): string => {
          const m1 = urn.match(/(?:adForm|leadGenForm|leadForm):\((\d+),\d+\)/);
          if (m1) return m1[1];
          const m2 = urn.match(/(?:adForm|leadGenForm|leadForm):(\d+)/);
          if (m2) return m2[1];
          return urn.split(':').pop()||'';
        };

        const lgExtText = (field: any): string => {
          if (!field) return '';
          if (typeof field === 'string') return field;
          if (field.localized) {
            const pref = field.preferredLocale;
            const key = pref ? `${pref.language}_${pref.country}` : null;
            if (key && field.localized[key]) return field.localized[key];
            for (const v of Object.values(field.localized)) {
              if (typeof v === 'string') return v as string;
            }
          }
          return '';
        };

        const lgParseFields = (questions: any[]): string[] => {
          if (!Array.isArray(questions)) return [];
          return questions.map((q: any) =>
            q.questionDetails?.questionType || q.fieldType || q.type || q.questionType || ''
          ).filter(Boolean);
        };

        // Bulk fetch form metadata
        try {
          const ownerP = `(sponsoredAccount:urn%3Ali%3AsponsoredAccount%3A${accountId})`;
          const fr = await fetch(`https://api.linkedin.com/rest/leadForms?q=owner&owner=${ownerP}&count=500`, { headers: lgRH });
          if (fr.ok) {
            const fd = await fr.json();
            for (const form of (fd.elements||[])) {
              const rawId = String(form.id??'').trim();
              const vm = rawId.match(/^\((\d+),\d+\)$/);
              const formId = vm ? vm[1] : rawId;
              if (!formId) continue;
              lgFormMeta.set(formId, {
                name: lgExtText(form.name)||`Form ${formId}`,
                headline: lgExtText(form.headline)||'',
                description: lgExtText(form.description)||'',
                fields: lgParseFields(form.questions||form.fields||[]),
                thankYouHeadline: lgExtText(form.thankYouPage?.headline)||undefined,
              });
            }
            console.log(`[get_lead_gen_overview] Bulk form fetch: ${lgFormMeta.size} forms resolved`);
          }
        } catch(_) {}

        // Individual lookups for unresolved forms
        const lgUnresolved = Array.from(lgDiscoveredForms)
          .map(u => lgExtFormId(u)).filter(id => id && !lgFormMeta.has(id));
        for (let i=0; i<Math.min(lgUnresolved.length, 20); i+=5) {
          await Promise.all(lgUnresolved.slice(i,i+5).map(async (formId) => {
            try {
              const r = await fetch(`https://api.linkedin.com/rest/leadForms/${formId}`, { headers: lgRH });
              if (!r.ok) return;
              const form = await r.json();
              lgFormMeta.set(formId, {
                name: lgExtText(form.name)||`Form ${formId}`,
                headline: lgExtText(form.headline)||'',
                description: lgExtText(form.description)||'',
                fields: lgParseFields(form.questions||form.fields||[]),
                thankYouHeadline: lgExtText(form.thankYouPage?.headline)||undefined,
              });
            } catch(_) {}
          }));
        }

        // Build form aggregates
        type LgFormAgg = {
          formUrn:string; formId:string; formName:string;
          headline:string; description:string; fields:string[]; thankYouHeadline?:string;
          m30: LgAM; leads7d:number; spent7d:number;
          creatives: Array<{creativeId:string; name:string; cta:string; cpl:number; leads:number; spent:number; impressions:number; ctr:number; status:string}>;
        };
        const lgFormAgg = new Map<string, LgFormAgg>();

        for (const [creUrn, m30] of a30) {
          if (m30.leads===0 && m30.formOpens===0 && m30.impressions===0) continue;
          const meta = lgCMeta.get(creUrn);
          const formUrn = meta?.formUrn || 'unknown';
          const formId = lgExtFormId(formUrn);
          const fm = lgFormMeta.get(formId);

          if (!lgFormAgg.has(formUrn)) {
            lgFormAgg.set(formUrn, {
              formUrn, formId,
              formName: fm?.name||`Form ${formId}`,
              headline: fm?.headline||'', description: fm?.description||'',
              fields: fm?.fields||[], thankYouHeadline: fm?.thankYouHeadline,
              m30: { impressions:0, clicks:0, spent:0, leads:0, formOpens:0 },
              leads7d:0, spent7d:0,
              creatives:[],
            });
          }

          const agg = lgFormAgg.get(formUrn)!;
          agg.m30.impressions += m30.impressions;
          agg.m30.clicks      += m30.clicks;
          agg.m30.spent       += m30.spent;
          agg.m30.leads       += m30.leads;
          agg.m30.formOpens   += m30.formOpens;

          const m7 = a7.get(creUrn)||{leads:0,spent:0,impressions:0,clicks:0,formOpens:0};
          agg.leads7d += m7.leads;
          agg.spent7d += m7.spent;

          const creId = creUrn.split(':').pop()||'';
          if (m30.leads > 0 || m30.impressions > 0) {
            agg.creatives.push({
              creativeId: creId,
              name: meta?.name||`Creative ${creId}`,
              cta: meta?.cta||'',
              cpl: m30.leads>0 ? m30.spent/m30.leads : 0,
              leads: m30.leads,
              spent: m30.spent,
              impressions: m30.impressions,
              ctr: m30.impressions>0 ? (m30.clicks/m30.impressions)*100 : 0,
              status: meta?.status||'UNKNOWN',
            });
          }
        }

        const lgForms = Array.from(lgFormAgg.values())
          .filter(f => f.m30.leads>0||f.m30.formOpens>0)
          .map(f => {
            const cpl30 = f.m30.leads>0 ? f.m30.spent/f.m30.leads : 0;
            const cpl7  = f.leads7d>0 ? f.spent7d/f.leads7d : 0;
            f.creatives.sort((a,b) => a.leads>0&&b.leads>0 ? a.cpl-b.cpl : b.leads-a.leads);
            return {
              formUrn: f.formUrn,
              formName: f.formName,
              headline: f.headline,
              description: f.description,
              fields: f.fields,
              thankYouHeadline: f.thankYouHeadline,
              metrics: {
                impressions: f.m30.impressions,
                clicks: f.m30.clicks,
                spent: f.m30.spent,
                leads: f.m30.leads,
                formOpens: f.m30.formOpens,
                ctr: f.m30.impressions>0 ? (f.m30.clicks/f.m30.impressions)*100 : 0,
                cpl: cpl30,
                lgfRate: f.m30.formOpens>0 ? (f.m30.leads/f.m30.formOpens)*100 : 0,
                last7d: { leads:f.leads7d, cpl:cpl7, spent:f.spent7d },
                last30d: { leads:f.m30.leads, cpl:cpl30, spent:f.m30.spent },
              },
              creatives: f.creatives,
            };
          })
          .sort((a,b) => b.metrics.leads - a.metrics.leads);

        // Top creatives by CPL across all forms
        const lgTopCreatives = lgForms
          .flatMap(f => f.creatives.map(c => ({...c, formName:f.formName})))
          .filter(c => c.leads>0)
          .sort((a,b) => a.cpl-b.cpl)
          .slice(0, 20);

        // Audience insights
        const lgParseAudience = (els: any[], labelMap: Record<string,string>) => {
          return els
            .map((el: any) => {
              const leads = el.oneClickLeads||0;
              if (leads===0) return null;
              const spent = parseFloat(el.costInLocalCurrency||'0');
              const urnId = (el.pivotValue||'').split(':').pop()||'';
              return {
                name: labelMap[urnId]||urnId,
                leads,
                cpl: spent/leads,
                impressions: el.impressions||0,
                spent,
              };
            })
            .filter(Boolean)
            .sort((a: any, b: any) => a.cpl - b.cpl)
            .slice(0, 10);
        };

        const lgAudienceInsights = {
          byJobFunction: lgParseAudience(dFunc.elements||[], JOB_FUNCTIONS),
          bySeniority: lgParseAudience(dSen.elements||[], SENIORITIES),
        };

        // Campaigns
        const lgCampaigns = (dCamp.elements||[]).map((c: any) => ({
          id: c.id?.toString()||'',
          name: c.name||`Campaign ${c.id}`,
          status: c.status||'UNKNOWN',
          objectiveType: c.objectiveType||'LEAD_GENERATION',
          dailyBudget: c.dailyBudget ? { amount:c.dailyBudget.amount, currency:c.dailyBudget.currencyCode } : null,
          totalBudget: c.totalBudget ? { amount:c.totalBudget.amount, currency:c.totalBudget.currencyCode } : null,
        }));

        // Summary — use raw analytics totals so spend isn't lost when a creative's form can't be resolved.
        const lgTotalLeads = lgAll30.leads;
        const lgTotalSpend = lgAll30.spent;
        const lgLeads7d    = lgAll7.leads;
        const lgSpend7d    = lgAll7.spent;


        console.log(`[get_lead_gen_overview] Done. ${lgForms.length} forms, ${lgTotalLeads} total leads, ${lgCampaigns.length} lead gen campaigns`);

        return new Response(JSON.stringify({
          campaigns: lgCampaigns,
          forms: lgForms,
          topCreativesByCpl: lgTopCreatives,
          audienceInsights: lgAudienceInsights,
          summary: {
            totalLeads: lgTotalLeads,
            totalSpend: lgTotalSpend,
            avgCpl: lgTotalLeads>0 ? lgTotalSpend/lgTotalLeads : 0,
            leads7d: lgLeads7d,
            cpl7d: lgLeads7d>0 ? lgSpend7d/lgLeads7d : 0,
            leads30d: lgTotalLeads,
            cpl30d: lgTotalLeads>0 ? lgTotalSpend/lgTotalLeads : 0,
            totalForms: lgForms.length,
            totalCampaigns: lgCampaigns.length,
          },
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      // ─────────────────────────────────────────────────────────────────────
      // probe_creative_create — DIAGNOSTIC ONLY, not a product surface.
      //
      // Answers one question before any bulk-copy feature gets built: can this
      // app create a creative at all, or is it blocked by LinkedIn Marketing
      // Developer Platform Partner status (the same wall that makes
      // GET /rest/posts/{urn} return 403 partnerApiPostsExternal)?
      //
      // Creates ONE creative as DRAFT (never serves, never spends), reports
      // verbose diagnostics, then tries to archive it again. Delete when the
      // verdict is known.
      // ─────────────────────────────────────────────────────────────────────
      case 'probe_creative_create': {
        const { accountId: probeAccountId, sourceCreativeId, targetCampaignId } = params;

        if (!probeAccountId || !sourceCreativeId || !targetCampaignId) {
          return new Response(JSON.stringify({
            error: 'accountId, sourceCreativeId and targetCampaignId are required',
          }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // ---- JWT gate. Also what keeps MCP out: mcp-server sends the anon key,
        // ---- so auth.getUser() fails there and this action 401s by construction.
        const probeAuthHeader = req.headers.get('Authorization');
        const PROBE_SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
        const PROBE_SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
        const { createClient: createProbeClient } = await import('https://esm.sh/@supabase/supabase-js@2');

        const probeSupabase = createProbeClient(PROBE_SUPABASE_URL, PROBE_SUPABASE_ANON_KEY, {
          global: { headers: { Authorization: probeAuthHeader || '' } },
        });

        const { data: { user: probeUser }, error: probeUserError } = await probeSupabase.auth.getUser();
        if (probeUserError || !probeUser) {
          return new Response(JSON.stringify({
            ok: false,
            verdict: 'AUTH_REQUIRED',
            message: 'Authentication required. This action is platform-only and not reachable from MCP.',
          }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // ---- can_write gate, mirroring update_campaign_targeting (:8177-8283),
        // ---- including the self-healing discovery when the account isn't cached.
        let { data: probeAccRow } = await probeSupabase
          .from('linkedin_ad_accounts')
          .select('can_write, user_role')
          .eq('user_id', probeUser.id)
          .eq('account_id', probeAccountId)
          .maybeSingle();

        if (!probeAccRow) {
          console.log(`[probe_creative_create] Account ${probeAccountId} not cached, discovering...`);
          try {
            const accResp = await fetch(
              `https://api.linkedin.com/v2/adAccountsV2/${probeAccountId}`,
              { headers: { 'Authorization': `Bearer ${accessToken}` } }
            );
            if (accResp.ok) {
              const accData = await accResp.json();
              let probeRole = 'UNKNOWN';
              try {
                const usersResp = await fetch(
                  'https://api.linkedin.com/rest/adAccountUsers?q=authenticatedUser',
                  { headers: {
                      'Authorization': `Bearer ${accessToken}`,
                      'LinkedIn-Version': LINKEDIN_VERSION,
                      'X-Restli-Protocol-Version': '2.0.0',
                  } }
                );
                if (usersResp.ok) {
                  const usersData = await usersResp.json();
                  for (const el of (usersData?.elements || [])) {
                    if ((el.account || '').split(':').pop() === String(probeAccountId)) {
                      probeRole = el.role || 'UNKNOWN';
                      break;
                    }
                  }
                }
              } catch (e) {
                console.log('[probe_creative_create] Could not fetch user role:', e);
              }

              const probeWriteRoles = ['ACCOUNT_MANAGER', 'CAMPAIGN_MANAGER', 'CREATIVE_MANAGER'];
              await probeSupabase.from('linkedin_ad_accounts').upsert({
                user_id: probeUser.id,
                account_id: probeAccountId,
                account_urn: `urn:li:sponsoredAccount:${probeAccountId}`,
                name: accData.name || `Account ${probeAccountId}`,
                status: accData.status || 'ACTIVE',
                type: accData.type || 'UNKNOWN',
                currency: accData.currency || 'USD',
                user_role: probeRole,
                can_write: probeWriteRoles.includes(probeRole),
                last_synced_at: new Date().toISOString(),
              }, { onConflict: 'user_id,account_id' });

              const { data: probeAccRow2 } = await probeSupabase
                .from('linkedin_ad_accounts')
                .select('can_write, user_role')
                .eq('user_id', probeUser.id)
                .eq('account_id', probeAccountId)
                .maybeSingle();
              probeAccRow = probeAccRow2;
            }
          } catch (e) {
            console.error('[probe_creative_create] Discovery failed:', e);
          }
        }

        if (!probeAccRow) {
          return new Response(JSON.stringify({
            ok: false,
            verdict: 'ACCOUNT_NOT_ACCESSIBLE',
            message: 'This ad account is not accessible in this app.',
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // DIRECT_ACCESS means the role is unknown — let LinkedIn be the judge.
        if (!probeAccRow.can_write && probeAccRow.user_role !== 'DIRECT_ACCESS') {
          return new Response(JSON.stringify({
            ok: false,
            verdict: 'ROLE_INSUFFICIENT',
            message: `No write-capable role on this account (role: ${probeAccRow.user_role || 'UNKNOWN'}). Needs Account/Campaign/Creative Manager.`,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // ---- Step 1: read the source creative to get its content reference.
        const probeSrcUrn = encodeURIComponent(`urn:li:sponsoredCreative:${sourceCreativeId}`);
        const probeSrcUrl = `https://api.linkedin.com/rest/adAccounts/${probeAccountId}/creatives/${probeSrcUrn}`;
        const probeSrcResp = await fetch(probeSrcUrl, {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'LinkedIn-Version': LINKEDIN_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          },
        });

        if (!probeSrcResp.ok) {
          const srcErr = await probeSrcResp.text();
          return new Response(JSON.stringify({
            ok: false,
            verdict: 'SOURCE_FETCH_FAILED',
            httpStatus: probeSrcResp.status,
            bodyText: srcErr.slice(0, 1200),
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        const probeSrc = await probeSrcResp.json();
        // content is sometimes a bare string, sometimes an object (see :3985).
        const probeContent = probeSrc.content;
        const probeReference = (typeof probeContent === 'string' ? probeContent : probeContent?.reference) || '';

        // Reject before spending a write call.
        if (!probeReference) {
          return new Response(JSON.stringify({
            ok: false,
            verdict: 'NO_REFERENCE',
            message: 'Source creative has no content reference — it is inline content (text/spotlight/follower ad) and cannot be copied by reference.',
            sourceContent: probeContent ?? null,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        if (probeReference.includes('adInMailContent')) {
          return new Response(JSON.stringify({
            ok: false,
            verdict: 'UNSUPPORTED_REFERENCE',
            message: 'Message/InMail ads reference adInMailContent URNs, which never resolve. Not copyable.',
            reference: probeReference,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        if (!probeReference.includes('ugcPost') && !probeReference.includes('share')) {
          return new Response(JSON.stringify({
            ok: false,
            verdict: 'UNSUPPORTED_REFERENCE',
            message: `Reference is neither ugcPost nor share: ${probeReference}`,
            reference: probeReference,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // ---- Step 2: the actual probe. Plain POST — no X-RestLi-Method; `create`
        // ---- is not canonical for Rest.li creates and nothing else here uses it.
        const probeCreateUrl = `https://api.linkedin.com/rest/adAccounts/${probeAccountId}/creatives`;
        const probeBody = {
          campaign: `urn:li:sponsoredCampaign:${targetCampaignId}`,
          content: { reference: probeReference },
          intendedStatus: 'DRAFT',
        };

        console.log(`[probe_creative_create] POST ${probeCreateUrl} ref=${probeReference} -> campaign ${targetCampaignId}`);

        const probeResp = await fetch(probeCreateUrl, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'LinkedIn-Version': LINKEDIN_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          },
          body: JSON.stringify(probeBody),
        });

        const probeBodyText = await probeResp.text();
        let probeBodyJson: any = null;
        try { probeBodyJson = JSON.parse(probeBodyText); } catch { /* keep raw */ }

        // The new URN comes back in a HEADER, not the body. Nothing else in this
        // file reads response headers, so try every known spelling then fall back.
        const probeHeaderRestli = probeResp.headers.get('x-restli-id');
        const probeHeaderLinkedIn = probeResp.headers.get('x-linkedin-id');
        const probeHeaderLocation = probeResp.headers.get('location');

        let createdUrn: string | null = null;
        let headerSource: string | null = null;
        if (probeHeaderRestli) { createdUrn = probeHeaderRestli; headerSource = 'x-restli-id'; }
        else if (probeHeaderLinkedIn) { createdUrn = probeHeaderLinkedIn; headerSource = 'x-linkedin-id'; }
        else if (probeHeaderLocation) { createdUrn = probeHeaderLocation.split('/').pop() || null; headerSource = 'location'; }
        else if (probeBodyJson?.id || probeBodyJson?.['$URN']) {
          createdUrn = probeBodyJson.id || probeBodyJson['$URN'];
          headerSource = 'body';
        }

        // Don't hard-match 201 — some LinkedIn creates return 200.
        const probeOk = probeResp.ok && !!createdUrn;
        const probeErrText = probeBodyText.toLowerCase();

        let verdict: string;
        if (probeOk) {
          verdict = 'GO';
        } else if (probeResp.ok && !createdUrn) {
          verdict = 'CREATED_BUT_NO_URN';
        } else if (probeResp.status === 401) {
          verdict = 'TOKEN_EXPIRED';
        } else if (probeResp.status === 403) {
          verdict = (probeErrText.includes('partnerapi') || probeErrText.includes('marketing developer') || probeErrText.includes('partner'))
            ? 'PARTNER_GATED'
            : 'ROLE_INSUFFICIENT';
        } else if (probeResp.status === 422) {
          verdict = 'INCOMPATIBLE_CONTENT';
        } else if (probeResp.status === 429) {
          verdict = 'RATE_LIMITED';
        } else if (probeResp.status === 400) {
          verdict = 'PAYLOAD_SHAPE';
        } else {
          verdict = 'UNKNOWN';
        }

        // ---- Step 3: try to archive what we just made. The real feature needs
        // ---- this rollback path anyway; this is the cheapest place to learn it.
        let archiveAttempted = false;
        let archiveOk = false;
        let archiveStatus: number | null = null;
        let archiveBody: string | null = null;

        if (createdUrn) {
          archiveAttempted = true;
          try {
            const archiveUrl = `https://api.linkedin.com/rest/adAccounts/${probeAccountId}/creatives/${encodeURIComponent(createdUrn)}`;
            const archiveResp = await fetch(archiveUrl, {
              method: 'POST',
              headers: {
                'Authorization': `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                'X-Restli-Method': 'partial_update',
                'LinkedIn-Version': LINKEDIN_VERSION,
                'X-Restli-Protocol-Version': '2.0.0',
              },
              body: JSON.stringify({ patch: { $set: { intendedStatus: 'ARCHIVED' } } }),
            });
            archiveStatus = archiveResp.status;
            archiveOk = archiveResp.ok;
            archiveBody = (await archiveResp.text()).slice(0, 600);
          } catch (e) {
            archiveBody = `archive threw: ${e instanceof Error ? e.message : String(e)}`;
          }
        }

        console.log(`[probe_creative_create] verdict=${verdict} status=${probeResp.status} urn=${createdUrn || 'none'} archived=${archiveOk}`);

        return new Response(JSON.stringify({
          ok: probeOk,
          verdict,
          httpStatus: probeResp.status,
          createdUrn,
          headerSource,
          sourceReference: probeReference,
          requestBody: probeBody,
          rawHeaders: {
            'x-restli-id': probeHeaderRestli,
            'x-linkedin-id': probeHeaderLinkedIn,
            'location': probeHeaderLocation,
          },
          serviceErrorCode: probeBodyJson?.serviceErrorCode ?? null,
          linkedInMessage: probeBodyJson?.message ?? null,
          bodyText: probeBodyText.slice(0, 1200),
          cleanup: { archiveAttempted, archiveOk, archiveStatus, archiveBody },
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'list_lead_forms': {
        // Lightweight list of lead gen forms for an account, for the copy-with-form
        // picker. Reuses the Lead Sync finder that get_lead_gen_forms relies on.
        const { accountId: lfAccountId } = params || {};
        if (!lfAccountId) {
          return new Response(JSON.stringify({ error: 'accountId is required' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        const lfOwner = `(sponsoredAccount:urn%3Ali%3AsponsoredAccount%3A${lfAccountId})`;
        const lfUrl = `https://api.linkedin.com/rest/leadForms?q=owner&owner=${lfOwner}&count=500`;

        const lfName = (form: any): string | null => {
          const n = form?.name;
          if (typeof n === 'string' && n.trim()) return n.trim();
          if (n && typeof n === 'object') {
            const loc = n.localized || n;
            for (const v of Object.values(loc)) if (typeof v === 'string' && v.trim()) return v.trim();
          }
          const h = form?.headline;
          if (typeof h === 'string' && h.trim()) return h.trim();
          return null;
        };

        const lfForms: any[] = [];
        try {
          const resp = await fetch(lfUrl, {
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'X-Restli-Protocol-Version': '2.0.0',
              'LinkedIn-Version': LINKEDIN_VERSION,
            },
          });
          if (resp.ok) {
            const data = await resp.json();
            for (const form of (data?.elements || [])) {
              const rawId = String(form.id ?? '').trim();
              const vMatch = rawId.match(/^\((\d+),\d+\)$/);
              const formId = vMatch ? vMatch[1] : (rawId || String(form.entityUrn || form['$URN'] || '').split(':').pop() || '');
              if (!formId) continue;
              lfForms.push({ id: formId, name: lfName(form) || `Form ${formId}`, status: form.status || 'UNKNOWN' });
            }
          } else {
            console.log(`[list_lead_forms] HTTP ${resp.status}`);
          }
        } catch (e) {
          console.error('[list_lead_forms] error:', e);
        }
        console.log(`[list_lead_forms] ${lfForms.length} forms for account ${lfAccountId}`);
        return new Response(JSON.stringify({ forms: lfForms }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      case 'bulk_copy_creatives': {
        // Bulk "add existing ads to other campaigns". A LinkedIn creative is bound
        // to one campaign, so there is no move/share — we CREATE a new creative in
        // each target campaign that references the same content URN as the source.
        // Platform-only (JWT + can_write gated, exactly like probe_creative_create);
        // MCP sends the anon key, so auth.getUser() fails there and this 401s.
        const {
          accountId: bulkAccountId,
          sourceCreativeIds,
          targetCampaignIds,
          intendedStatus: bulkIntendedStatus,
          adFormId,          // optional: override lead gen form on lead-gen copies
          ctaLabel,          // optional: override the CTA label (e.g. DOWNLOAD)
        } = params || {};

        const bulkStatus = bulkIntendedStatus === 'ACTIVE' ? 'ACTIVE' : 'DRAFT';
        // A lead gen form/CTA can only be set while a creative is DRAFT. When the
        // caller asks to assign one, create as DRAFT, set it, then activate if they
        // chose Active. Destination is an adForm URN.
        const wantLeadgen = !!(adFormId || ctaLabel);
        const overrideDestination = adFormId ? `urn:li:adForm:${String(adFormId).replace(/\D/g, '')}` : null;
        const overrideLabel = ctaLabel ? String(ctaLabel) : null;

        if (!bulkAccountId || !Array.isArray(sourceCreativeIds) || !Array.isArray(targetCampaignIds)
            || sourceCreativeIds.length === 0 || targetCampaignIds.length === 0) {
          return new Response(JSON.stringify({
            error: 'accountId, a non-empty sourceCreativeIds array, and a non-empty targetCampaignIds array are required',
          }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // ---- JWT gate (platform-only) ----
        const bulkAuthHeader = req.headers.get('Authorization');
        const BULK_SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
        const BULK_SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
        const { createClient: createBulkClient } = await import('https://esm.sh/@supabase/supabase-js@2');
        const bulkSupabase = createBulkClient(BULK_SUPABASE_URL, BULK_SUPABASE_ANON_KEY, {
          global: { headers: { Authorization: bulkAuthHeader || '' } },
        });

        const { data: { user: bulkUser }, error: bulkUserError } = await bulkSupabase.auth.getUser();
        if (bulkUserError || !bulkUser) {
          return new Response(JSON.stringify({
            error: 'Authentication required. This action is platform-only and not reachable from MCP.',
            errorCode: 'AUTH_REQUIRED',
          }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // ---- can_write gate, mirroring probe_creative_create (self-healing discovery) ----
        let { data: bulkAccRow } = await bulkSupabase
          .from('linkedin_ad_accounts')
          .select('can_write, user_role')
          .eq('user_id', bulkUser.id)
          .eq('account_id', bulkAccountId)
          .maybeSingle();

        if (!bulkAccRow) {
          try {
            const accResp = await fetch(
              `https://api.linkedin.com/v2/adAccountsV2/${bulkAccountId}`,
              { headers: { 'Authorization': `Bearer ${accessToken}` } }
            );
            if (accResp.ok) {
              const accData = await accResp.json();
              let bulkRole = 'UNKNOWN';
              try {
                const usersResp = await fetch(
                  'https://api.linkedin.com/rest/adAccountUsers?q=authenticatedUser',
                  { headers: {
                      'Authorization': `Bearer ${accessToken}`,
                      'LinkedIn-Version': LINKEDIN_VERSION,
                      'X-Restli-Protocol-Version': '2.0.0',
                  } }
                );
                if (usersResp.ok) {
                  const usersData = await usersResp.json();
                  for (const el of (usersData?.elements || [])) {
                    if ((el.account || '').split(':').pop() === String(bulkAccountId)) {
                      bulkRole = el.role || 'UNKNOWN';
                      break;
                    }
                  }
                }
              } catch (_e) { /* role stays UNKNOWN */ }

              const bulkWriteRoles = ['ACCOUNT_MANAGER', 'CAMPAIGN_MANAGER', 'CREATIVE_MANAGER'];
              await bulkSupabase.from('linkedin_ad_accounts').upsert({
                user_id: bulkUser.id,
                account_id: bulkAccountId,
                account_urn: `urn:li:sponsoredAccount:${bulkAccountId}`,
                name: accData.name || `Account ${bulkAccountId}`,
                status: accData.status || 'ACTIVE',
                type: accData.type || 'UNKNOWN',
                currency: accData.currency || 'USD',
                user_role: bulkRole,
                can_write: bulkWriteRoles.includes(bulkRole),
                last_synced_at: new Date().toISOString(),
              }, { onConflict: 'user_id,account_id' });

              const { data: bulkAccRow2 } = await bulkSupabase
                .from('linkedin_ad_accounts')
                .select('can_write, user_role')
                .eq('user_id', bulkUser.id)
                .eq('account_id', bulkAccountId)
                .maybeSingle();
              bulkAccRow = bulkAccRow2;
            }
          } catch (e) {
            console.error('[bulk_copy_creatives] Discovery failed:', e);
          }
        }

        if (!bulkAccRow) {
          return new Response(JSON.stringify({
            error: 'This ad account is not accessible in this app.',
            errorCode: 'ACCOUNT_NOT_ACCESSIBLE',
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        // DIRECT_ACCESS means the role is unknown — let LinkedIn be the judge.
        if (!bulkAccRow.can_write && bulkAccRow.user_role !== 'DIRECT_ACCESS') {
          return new Response(JSON.stringify({
            error: `No write-capable role on this account (role: ${bulkAccRow.user_role || 'UNKNOWN'}). Needs Account/Campaign/Creative Manager.`,
            errorCode: 'ROLE_INSUFFICIENT',
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        const bulkVersionHeaders = {
          'Authorization': `Bearer ${accessToken}`,
          'LinkedIn-Version': LINKEDIN_VERSION,
          'X-Restli-Protocol-Version': '2.0.0',
        };
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

        // ---- Step 1: resolve each source creative's content reference ONCE. ----
        // A source with no usable reference fails all its targets with one reason.
        const sourceRefs: Record<string, {
          reference: string | null; error: string | null; name: string | null;
          leadgen: { destination: string; label: string } | null;
        }> = {};
        for (const rawId of sourceCreativeIds) {
          const sId = String(rawId);
          const srcUrn = encodeURIComponent(`urn:li:sponsoredCreative:${sId}`);
          try {
            const srcResp = await fetch(
              `https://api.linkedin.com/rest/adAccounts/${bulkAccountId}/creatives/${srcUrn}`,
              { headers: bulkVersionHeaders }
            );
            if (!srcResp.ok) {
              const t = await srcResp.text();
              sourceRefs[sId] = { reference: null, name: null, leadgen: null,
                error: `Could not read source creative (HTTP ${srcResp.status}). ${t.slice(0, 200)}` };
              continue;
            }
            const src = await srcResp.json();
            const content = src.content;
            const reference = (typeof content === 'string' ? content : content?.reference) || '';
            const name = src.name || src.creativeDscName || null;
            // Present only on lead gen ads; used to know the ad is lead gen and to
            // keep its existing form/label when the caller overrides only one of them.
            const lg = src.leadgenCallToAction;
            const leadgen = (lg && lg.destination)
              ? { destination: String(lg.destination), label: String(lg.label || '') }
              : null;

            if (!reference) {
              sourceRefs[sId] = { reference: null, name, leadgen,
                error: 'Inline content (text/spotlight/follower ad) has no shareable reference and cannot be copied.' };
            } else if (reference.includes('adInMailContent')) {
              sourceRefs[sId] = { reference: null, name, leadgen,
                error: 'Message/InMail ads reference adInMailContent URNs, which are not copyable.' };
            } else if (!reference.includes('ugcPost') && !reference.includes('share')) {
              sourceRefs[sId] = { reference: null, name, leadgen,
                error: `Unsupported content reference (${reference}).` };
            } else {
              sourceRefs[sId] = { reference, name, leadgen, error: null };
            }
          } catch (e) {
            sourceRefs[sId] = { reference: null, name: null, leadgen: null,
              error: `Failed to read source creative: ${e instanceof Error ? e.message : String(e)}` };
          }
          await sleep(80);
        }

        // ---- Step 2: for each (source × target), create a new creative. ----
        const bulkResults: any[] = [];
        const createUrl = `https://api.linkedin.com/rest/adAccounts/${bulkAccountId}/creatives`;

        for (const rawSid of sourceCreativeIds) {
          const sId = String(rawSid);
          const srcInfo = sourceRefs[sId];

          for (const rawCid of targetCampaignIds) {
            const cId = String(rawCid);

            if (!srcInfo || !srcInfo.reference) {
              bulkResults.push({
                sourceCreativeId: sId,
                sourceCreativeName: srcInfo?.name || null,
                targetCampaignId: cId,
                ok: false,
                verdict: 'SOURCE_UNUSABLE',
                createdUrn: null,
                message: srcInfo?.error || 'Source creative could not be resolved.',
              });
              continue;
            }

            // Assign a form/CTA when requested. Such copies must be created DRAFT
            // (the field is read-only once non-draft). We can apply overrides even
            // when the source didn't have a leadgen CTA, provided the caller
            // supplied BOTH form + label (otherwise we'd have nothing to merge with).
            const canApplyFromOverrideOnly = !!(overrideDestination && overrideLabel);
            const applyLeadgen = wantLeadgen && (!!srcInfo.leadgen || canApplyFromOverrideOnly);
            const createStatus = applyLeadgen ? 'DRAFT' : bulkStatus;

            try {
              const createResp = await fetch(createUrl, {
                method: 'POST',
                headers: { ...bulkVersionHeaders, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  campaign: `urn:li:sponsoredCampaign:${cId}`,
                  content: { reference: srcInfo.reference },
                  intendedStatus: createStatus,
                }),
              });

              const bodyText = await createResp.text();
              let bodyJson: any = null;
              try { bodyJson = JSON.parse(bodyText); } catch { /* keep raw */ }

              // New URN arrives in a header (id in body is unreliable for creates).
              const createdUrn = createResp.headers.get('x-restli-id')
                || createResp.headers.get('x-linkedin-id')
                || (createResp.headers.get('location')?.split('/').pop() || null)
                || bodyJson?.id || bodyJson?.['$URN'] || null;

              const ok = createResp.ok && !!createdUrn;
              const errText = bodyText.toLowerCase();
              let verdict: string;
              let message: string | null = null;
              if (ok) {
                verdict = 'CREATED';
              } else if (createResp.ok && !createdUrn) {
                verdict = 'CREATED_NO_URN';
                message = 'LinkedIn accepted the create but returned no creative URN.';
              } else if (createResp.status === 401) {
                verdict = 'TOKEN_EXPIRED';
                message = 'Your LinkedIn session expired. Reconnect and try again.';
              } else if (createResp.status === 403) {
                verdict = (errText.includes('partner') || errText.includes('marketing developer'))
                  ? 'PARTNER_GATED' : 'ROLE_INSUFFICIENT';
                message = bodyJson?.message || 'Permission denied by LinkedIn.';
              } else if (createResp.status === 422) {
                verdict = 'INCOMPATIBLE_CONTENT';
                message = bodyJson?.message || 'Target campaign is incompatible with this content type.';
              } else if (createResp.status === 429) {
                verdict = 'RATE_LIMITED';
                message = 'LinkedIn rate limit hit. Try again with fewer copies.';
              } else if (createResp.status === 400) {
                verdict = 'BAD_REQUEST';
                message = bodyJson?.message || bodyText.slice(0, 200);
              } else {
                verdict = 'UNKNOWN';
                message = bodyJson?.message || bodyText.slice(0, 200);
              }

              // ---- Assign lead gen form / CTA on the new DRAFT creative. ----
              let formApplied = false;
              let formNote: string | null = null;
              if (ok && createdUrn && wantLeadgen) {
                const destination = overrideDestination || srcInfo.leadgen?.destination || null;
                const label = overrideLabel || srcInfo.leadgen?.label || null;
                if (!destination || !label) {
                  formNote = !srcInfo.leadgen
                    ? 'Source is not a lead gen ad — provide BOTH a form and a CTA to assign one.'
                    : 'Form/CTA missing — nothing to apply.';
                } else {
                  try {
                    const patchResp = await fetch(
                      `${createUrl}/${encodeURIComponent(createdUrn)}`,
                      {
                        method: 'POST',
                        headers: { ...bulkVersionHeaders, 'Content-Type': 'application/json', 'X-Restli-Method': 'partial_update' },
                        body: JSON.stringify({ patch: { $set: { leadgenCallToAction: { destination, label } } } }),
                      },
                    );
                    if (patchResp.ok) {
                      formApplied = true;
                      // Honor an Active choice now that the form is set.
                      if (bulkStatus === 'ACTIVE') {
                        await fetch(`${createUrl}/${encodeURIComponent(createdUrn)}`, {
                          method: 'POST',
                          headers: { ...bulkVersionHeaders, 'Content-Type': 'application/json', 'X-Restli-Method': 'partial_update' },
                          body: JSON.stringify({ patch: { $set: { intendedStatus: 'ACTIVE' } } }),
                        });
                      }
                    } else {
                      const pt = await patchResp.text();
                      formNote = `Copied, but form/CTA not applied (HTTP ${patchResp.status}). ${pt.slice(0, 200)}`;
                      console.error('[bulk_copy_creatives] leadgen patch failed', patchResp.status, pt.slice(0, 400));
                    }
                  } catch (pe) {
                    formNote = `Copied, but form/CTA not applied: ${pe instanceof Error ? pe.message : String(pe)}`;
                  }
                }
              }

              bulkResults.push({
                sourceCreativeId: sId,
                sourceCreativeName: srcInfo.name,
                targetCampaignId: cId,
                ok,
                verdict,
                createdUrn,
                httpStatus: createResp.status,
                message: message || formNote,
                isLeadGen: !!srcInfo.leadgen,
                formApplied,
              });
            } catch (e) {
              bulkResults.push({
                sourceCreativeId: sId,
                sourceCreativeName: srcInfo.name,
                targetCampaignId: cId,
                ok: false,
                verdict: 'REQUEST_FAILED',
                createdUrn: null,
                message: e instanceof Error ? e.message : String(e),
                isLeadGen: !!srcInfo?.leadgen,
                formApplied: false,
              });
            }
            await sleep(120); // be gentle on the write rate limit
          }
        }

        const successCount = bulkResults.filter((r) => r.ok).length;
        const formsAppliedCount = bulkResults.filter((r) => r.formApplied).length;
        console.log(`[bulk_copy_creatives] ${successCount}/${bulkResults.length} copies created as ${bulkStatus}; forms applied: ${formsAppliedCount}`);

        return new Response(JSON.stringify({
          ok: successCount > 0,
          intendedStatus: bulkStatus,
          summary: {
            attempted: bulkResults.length,
            succeeded: successCount,
            failed: bulkResults.length - successCount,
            formsApplied: formsAppliedCount,
          },
          results: bulkResults,
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      // ---- Prospect Finder (MoltSets) ----------------------------------------
      // Both actions are platform-only: they require a real user JWT, and MCP
      // sends the anon key, so they 401 from there by construction — the same
      // gate as probe_creative_create / bulk_copy_creatives. MoltSets bills per
      // record, so the spend stays behind the dashboard where it is visible.

      case 'moltsets_status': {
        if (!(await prospectGate(req, accessToken))) {
          return new Response(JSON.stringify({
            error: 'Authentication required. This action is platform-only and not reachable from MCP.',
            errorCode: 'AUTH_REQUIRED',
          }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        if (!Deno.env.get('MOLTSETS_API_KEY')) {
          return new Response(JSON.stringify({
            connected: false,
            reason: 'MOLTSETS_API_KEY is not set on this function.',
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // The key is set, so the only thing that makes this "not connected" is
        // the key being rejected. A probe that fails for any other reason
        // (quota, a 422 on an empty body, a blip) says nothing about whether a
        // real search would work — don't report it as a missing credential.
        try {
          const msAccount = await moltsetsCall('get_account', {});
          return new Response(JSON.stringify({
            connected: true,
            account: msAccount?.results ?? null,
            budget: moltsetsBudget(msAccount?.results),
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        } catch (e) {
          const msErr = e as MoltSetsError;
          const rejected = msErr.status === 401 || msErr.status === 403;
          return new Response(JSON.stringify({
            connected: !rejected,
            reason: msErr.message,
            errorCode: msErr.code ?? null,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
      }

      case 'find_prospects': {
        const {
          companies: prospectCompanies,   // [{ urn?, name, domain? }] — ticked company demographic rows
          titles: prospectTitles,         // string[] — ticked job-title demographic rows, OR'd together
          seniority: prospectSeniority,   // optional string | string[]
          country: prospectCountry,       // optional string | string[]
          perCompanyLimit,                // 1..25, default 10
        } = params || {};

        // ---- Gate: app session OR dashboard LinkedIn session; never MCP ----
        if (!(await prospectGate(req, accessToken))) {
          return new Response(JSON.stringify({
            error: 'Authentication required. This action is platform-only and not reachable from MCP.',
            errorCode: 'AUTH_REQUIRED',
          }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        if (!Array.isArray(prospectCompanies) || prospectCompanies.length === 0) {
          return new Response(JSON.stringify({
            error: 'companies must be a non-empty array of { urn?, name, domain? }',
          }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        // Each company is one search, and MoltSets caps concurrency at 3 on the
        // lowest plans. 25 companies is ~9 waves — enough to stay inside the
        // edge function's execution window.
        const MAX_PROSPECT_COMPANIES = 25;
        const prospectTargets = prospectCompanies
          .slice(0, MAX_PROSPECT_COMPANIES)
          .map((c: any) => ({
            urn: c?.urn ? String(c.urn) : null,
            name: c?.name ? String(c.name) : null,
            domain: domainFromWebsite(c?.domain) || (c?.domain ? String(c.domain).toLowerCase() : null),
          }))
          .filter((c: any) => c.name || c.domain || c.urn);

        if (prospectTargets.length === 0) {
          return new Response(JSON.stringify({
            error: 'Every company entry needs at least a name, a domain, or an organization urn',
          }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        const prospectTitleList = (Array.isArray(prospectTitles) ? prospectTitles : [prospectTitles])
          .filter((t: unknown) => typeof t === 'string' && t.trim().length > 0)
          .map((t: string) => t.trim())
          .slice(0, 25);

        const prospectLimit = Math.min(25, Math.max(1, Number(perCompanyLimit) || 10));

        console.log(`[find_prospects] ${prospectTargets.length} companies × ${prospectTitleList.length} titles, limit ${prospectLimit}/company`);

        // ---- Step 1: fill in missing domains from LinkedIn ----
        // A company name alone matches the wrong "Acme" often enough to matter;
        // localizedWebsite is already proven on this token (get_company_demographic).
        const prospectNeedsDomain = prospectTargets.filter((c: any) => !c.domain && c.urn);
        if (prospectNeedsDomain.length > 0 && accessToken) {
          const prospectOrgIdToTarget = new Map<string, any>();
          for (const c of prospectNeedsDomain) {
            const m = String(c.urn).match(/^urn:li:organization:(\d+)$/);
            if (m) prospectOrgIdToTarget.set(m[1], c);
          }
          const prospectOrgIds = Array.from(prospectOrgIdToTarget.keys());
          for (let i = 0; i < prospectOrgIds.length; i += 50) {
            const batch = prospectOrgIds.slice(i, i + 50);
            const idsParam = batch.map((id, idx) => `ids[${idx}]=${id}`).join('&');
            try {
              const orgResponse = await fetch(
                `https://api.linkedin.com/v2/organizationsLookup?${idsParam}&projection=(results*(id,localizedName,localizedWebsite))`,
                { headers: { 'Authorization': `Bearer ${accessToken}` } },
              );
              if (orgResponse.ok) {
                const orgData = await orgResponse.json();
                Object.entries(orgData.results || {}).forEach(([id, org]: [string, any]) => {
                  const target = prospectOrgIdToTarget.get(id);
                  if (!target) return;
                  if (!target.name && org?.localizedName) target.name = org.localizedName;
                  const domain = domainFromWebsite(org?.localizedWebsite);
                  if (domain) target.domain = domain;
                });
              } else {
                console.log(`[find_prospects] organizationsLookup ${orgResponse.status} — falling back to company names`);
              }
            } catch (e) {
              console.log('[find_prospects] organizationsLookup failed:', (e as Error).message);
            }
          }
        }

        // Two LinkedIn company pages can resolve to one domain (a subsidiary, a
        // duplicate page). Searching both runs the same billed query twice for
        // the same rows, so collapse them and keep the first for attribution.
        const prospectSeenKeys = new Set<string>();
        const prospectSearchTargets = prospectTargets.filter((c: any) => {
          const key = (c.domain || c.name || c.urn || '').toLowerCase();
          if (!key || prospectSeenKeys.has(key)) return false;
          prospectSeenKeys.add(key);
          return true;
        });
        const prospectDuplicatesSkipped = prospectTargets.length - prospectSearchTargets.length;
        if (prospectDuplicatesSkipped > 0) {
          console.log(`[find_prospects] Collapsed ${prospectDuplicatesSkipped} duplicate target(s)`);
        }

        // ---- Step 2: one people search per company ----
        type ProspectCompanyResult = {
          urn: string | null;
          name: string | null;
          domain: string | null;
          matchedBy: 'domain' | 'name';
          status: 'ok' | 'not_found' | 'error';
          total: number;
          returned: number;
          error: string | null;
          retryAfter: number | null;
        };

        const prospectRows: any[] = [];
        let prospectBudget: ReturnType<typeof moltsetsBudget> | null = null;

        const prospectCompanyResults = await mapWithConcurrency<any, ProspectCompanyResult>(
          prospectSearchTargets,
          MOLTSETS_CONCURRENCY,
          async (target) => {
            const matchedBy: 'domain' | 'name' = target.domain ? 'domain' : 'name';
            const body: Record<string, unknown> = { limit: prospectLimit, offset: 0 };
            if (target.domain) body.company_domain = target.domain;
            else body.company = target.name;
            if (prospectTitleList.length > 0) body.title = prospectTitleList;
            if (prospectSeniority) body.seniority = prospectSeniority;
            if (prospectCountry) body.country = prospectCountry;

            try {
              const payload = await moltsetsCall('search_people', body);
              if (payload?.metadata) prospectBudget = moltsetsBudget(payload.metadata);

              const people = payload?.results?.results || [];
              for (const p of people) {
                // Deliberately no business_email / phone here — this feature
                // surfaces LinkedIn profiles only. Adding contact fields means
                // extra billed calls and a privacy decision, not a wider SELECT.
                prospectRows.push({
                  fullName: p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(' ') || 'Unknown',
                  title: p?.title || null,
                  headline: p?.headline || null,
                  seniority: p?.seniority || null,
                  city: p?.city || null,
                  state: p?.state || null,
                  country: p?.country || null,
                  linkedInUrl: p?.linkedin_url
                    ? (String(p.linkedin_url).startsWith('http') ? p.linkedin_url : `https://${p.linkedin_url}`)
                    : null,
                  companyName: p?.company?.name || null,
                  companyDomain: p?.company?.domain || null,
                  companySize: p?.company?.size || null,
                  companyIndustry: p?.company?.industry || null,
                  companyLinkedInUrl: p?.company?.linkedin_url
                    ? (String(p.company.linkedin_url).startsWith('http') ? p.company.linkedin_url : `https://${p.company.linkedin_url}`)
                    : null,
                  lastUpdatedAt: p?.last_updated_at || null,
                  score: typeof p?._score === 'number' ? p._score : null,
                  // Which demographic row this person was found for, so the UI
                  // can tie a profile back to the company that got impressions.
                  sourceCompanyUrn: target.urn,
                  sourceCompanyName: target.name,
                  matchedBy,
                });
              }

              return {
                urn: target.urn, name: target.name, domain: target.domain, matchedBy,
                status: payload?.status === 'ok' && people.length > 0 ? 'ok' : 'not_found',
                total: Number(payload?.results?.total || 0),
                returned: people.length,
                error: null,
                retryAfter: payload?.metadata?.retry_after ?? null,
              };
            } catch (e) {
              const msErr = e as MoltSetsError;
              console.error(`[find_prospects] ${target.domain || target.name}: ${msErr.message}`);
              return {
                urn: target.urn, name: target.name, domain: target.domain, matchedBy,
                status: 'error',
                total: 0,
                returned: 0,
                error: msErr.message,
                retryAfter: msErr.retryAfter ?? null,
              };
            }
          },
        );

        prospectRows.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

        const prospectErrored = prospectCompanyResults.filter(r => r.status === 'error');
        // Every company failing the same way is a credential or quota problem,
        // not a data miss — say so instead of rendering an empty table.
        if (prospectRows.length === 0 && prospectErrored.length === prospectCompanyResults.length) {
          return new Response(JSON.stringify({
            error: prospectErrored[0]?.error || 'Every MoltSets search failed.',
            errorCode: 'MOLTSETS_UNAVAILABLE',
            companies: prospectCompanyResults,
          }), { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        console.log(`[find_prospects] Complete. ${prospectRows.length} people from ${prospectCompanyResults.length} companies (${prospectErrored.length} errored)`);

        return new Response(JSON.stringify({
          prospects: prospectRows,
          companies: prospectCompanyResults,
          metadata: {
            titles: prospectTitleList,
            perCompanyLimit: prospectLimit,
            companiesRequested: prospectCompanies.length,
            companiesSearched: prospectCompanyResults.length,
            companiesTruncated: Math.max(0, prospectCompanies.length - prospectTargets.length),
            companiesErrored: prospectErrored.length,
            duplicatesSkipped: prospectDuplicatesSkipped,
            domainsResolved: prospectSearchTargets.filter((c: any) => !!c.domain).length,
            budget: prospectBudget,
            // What the plan actually returned, which on a trial key is capped
            // below whatever perCompanyLimit was asked for.
            peopleReturned: prospectRows.length,
          },
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      default:
        return new Response(JSON.stringify({ error: 'Unknown action' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
    }
  } catch (error: unknown) {
    console.error('LinkedIn API error:', error);
    const message = error instanceof Error ? error.message : 'Unknown error';
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
}

// ============ CLAUDE (MCP) CALL LOG ============
// The MCP servers call this function server-side, so their requests carry no
// browser Origin; dashboard calls always do, and the AI chat (analyze-data)
// uses the service key. Only MCP calls are logged, per LinkedIn member, for the
// Admin page's Claude activity view. Claude never sends the user's question, so
// the log holds the tool call (action + inputs), not the prompt.
const MCP_LOG_SKIP_PARAMS = new Set(['linkedinToken', 'apiKey', 'accessToken', 'token']);

function isMcpRequest(req: Request): boolean {
  if (req.method !== 'POST' || req.headers.get('origin')) return false;
  const auth = req.headers.get('Authorization') || '';
  return auth !== `Bearer ${supabaseServiceKey}`;
}

function accountOf(params: any): string | null {
  const id = params?.accountId ?? params?.account_id ?? (Array.isArray(params?.accountIds) ? params.accountIds[0] : null);
  return id == null ? null : String(id).replace('urn:li:sponsoredAccount:', '');
}

function cleanParams(params: any): unknown {
  if (!params || typeof params !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (!MCP_LOG_SKIP_PARAMS.has(k)) out[k] = v;
  }
  const json = JSON.stringify(out);
  return json.length > 4000 ? { truncated: json.slice(0, 4000) } : out;
}

// Many actions answer 200 with {"error": ...} or {"success": false}; peek at
// the start of the body (without reading all of it) to tell.
async function looksLikeError(res: Response): Promise<boolean> {
  if (res.status >= 400) return true;
  try {
    const reader = res.body?.getReader();
    if (!reader) return false;
    const { value } = await reader.read();
    await reader.cancel();
    const head = new TextDecoder().decode(value ?? new Uint8Array()).slice(0, 300);
    return /^\s*\{\s*"error"\s*:/.test(head) || /"success"\s*:\s*false/.test(head);
  } catch {
    return false;
  }
}

async function logMcpCall(body: any, res: Response, startedAt: number) {
  try {
    const member = body?.accessToken ? await resolveMember(String(body.accessToken)) : null;
    const failed = await looksLikeError(res);
    await supabaseClient.from('mcp_call_log').insert({
      member_id: member?.id ?? null,
      action: String(body?.action ?? 'unknown').slice(0, 100),
      account_id: accountOf(body?.params),
      params: cleanParams(body?.params),
      ok: !failed,
      status: res.status,
      duration_ms: Date.now() - startedAt,
    });
    // Keep 90 days. Roughly one insert in 200 also prunes.
    if (Math.random() < 0.005) {
      await supabaseClient.from('mcp_call_log').delete()
        .lt('created_at', new Date(Date.now() - 90 * 86_400_000).toISOString());
    }
  } catch (e) {
    console.warn('[mcp_log] failed:', (e as Error).message);
  }
}

serve(async (req) => {
  if (!isMcpRequest(req)) return handleRequest(req);
  const startedAt = Date.now();
  const body = await req.clone().json().catch(() => null);
  const res = await handleRequest(req);
  if (!body?.action) return res;
  const pending = logMcpCall(body, res.clone(), startedAt);
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(pending);
  else await pending;
  return res;
});
