// Conversions per conversion rule (by name) and campaign.
// Analytics identifies a rule only by id, and /rest/conversions?q=account pages 10
// at a time, so names are fetched by id: that also covers old and disabled rules.

const enc = (kind: string, id: string) => encodeURIComponent(`urn:li:${kind}:${id}`);
const lastPart = (urn: unknown) => String(urn ?? '').split(':').pop() || '';
const num = (v: unknown) => Number(v) || 0;
const NAME_BATCH = 50;

export type ConversionQuery = { accountId: string; from: string; to: string; campaignIds?: string[] };

export class ConversionsError extends Error {
  constructor(message: string, public status: number, public details = '') { super(message); }
}

type Counts = { conversions: number; postClick: number | null; postView: number | null };
export type ConversionRow = Counts & {
  id: string;
  /** null when LinkedIn did not return the rule. */
  name: string | null;
  type: string;
  enabled: boolean | null;
  /** The pages that trigger the rule, e.g. "CONTAINS /pricing". */
  urlRules: string[];
  campaigns: (Counts & { id: string; name: string })[];
};

const restDate = (d: string) => {
  const [year, month, day] = d.split('-').map(Number);
  return `(year:${year},month:${month},day:${day})`;
};

export async function fetchConversionBreakdown(accessToken: string, q: ConversionQuery, version: string, fetchImpl: typeof fetch = fetch) {
  if (!/^\d+$/.test(String(q.accountId ?? ''))) throw new ConversionsError('accountId is required.', 400);
  for (const d of [q.from, q.to]) if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new ConversionsError('Dates must be YYYY-MM-DD.', 400);
  const campaignIds = (q.campaignIds ?? []).map(String).filter((id) => /^\d+$/.test(id));
  if (q.campaignIds?.length && !campaignIds.length) throw new ConversionsError('campaignIds must be numeric campaign ids.', 400);
  const headers = { 'Authorization': `Bearer ${accessToken}`, 'LinkedIn-Version': version, 'X-Restli-Protocol-Version': '2.0.0' };
  const account = enc('sponsoredAccount', q.accountId);

  // One row per campaign × conversion rule. If LinkedIn rejects the click/view fields, ask again without them.
  const facet = campaignIds.length ? `&campaigns=List(${campaignIds.map((id) => enc('sponsoredCampaign', id)).join(',')})` : '';
  const analytics = (fields: string) => fetchImpl(
    `https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN,CONVERSION)&timeGranularity=ALL` +
    `&dateRange=(start:${restDate(q.from)},end:${restDate(q.to)})&accounts=List(${account})${facet}&fields=pivotValues,${fields}`, { headers });
  let split = true;
  let res = await analytics('externalWebsiteConversions,externalWebsitePostClickConversions,externalWebsitePostViewConversions');
  if (res.status === 400) { split = false; res = await analytics('externalWebsiteConversions'); }
  if (!res.ok) {
    throw new ConversionsError(
      res.status === 401 ? 'LinkedIn token is invalid or expired — reconnect LinkedIn.' : `Ad Analytics request failed (${res.status}).`,
      res.status, (await res.text()).slice(0, 500));
  }
  const elements: any[] = (await res.json()).elements || [];

  const rows = new Map<string, ConversionRow>();
  const add = (t: Counts, c: Counts) => {
    t.conversions += c.conversions;
    if (split) { t.postClick = num(t.postClick) + num(c.postClick); t.postView = num(t.postView) + num(c.postView); }
  };
  const zero = (): Counts => ({ conversions: 0, postClick: split ? 0 : null, postView: split ? 0 : null });
  const totals = zero();
  for (const el of elements) {
    const urns: string[] = el.pivotValues || [];
    const id = lastPart(urns.find((u) => /conversion/i.test(u)));
    const campaignId = lastPart(urns.find((u) => /sponsoredCampaign:/.test(u)));
    const counts: Counts = {
      conversions: num(el.externalWebsiteConversions),
      postClick: split ? num(el.externalWebsitePostClickConversions) : null,
      postView: split ? num(el.externalWebsitePostViewConversions) : null,
    };
    if (!id || !counts.conversions) continue;
    if (!rows.has(id)) rows.set(id, { id, name: null, type: '', enabled: null, urlRules: [], ...zero(), campaigns: [] });
    const row = rows.get(id)!;
    add(row, counts);
    add(totals, counts);
    row.campaigns.push({ id: campaignId, name: `Campaign ${campaignId}`, ...counts });
  }

  // Names. A failure keeps the numbers and is reported, never hidden.
  const warnings: string[] = [];
  const ids = [...rows.keys()];
  const loadRules = async () => {
    for (let i = 0; i < ids.length; i += NAME_BATCH) {
      const r = await fetchImpl(`https://api.linkedin.com/rest/conversions?account=${account}&ids=List(${ids.slice(i, i + NAME_BATCH).join(',')})`, { headers });
      if (!r.ok) { warnings.push(`Conversion names could not be loaded (${r.status}): ${(await r.text()).slice(0, 200)}`); continue; }
      const results = (await r.json()).results || {};
      for (const [key, c] of Object.entries<any>(results)) {
        const row = rows.get(String(c?.id ?? key));
        if (!row) continue;
        row.name = c.name || null;
        row.type = c.type || '';
        row.enabled = c.enabled ?? null;
        row.urlRules = (c.urlMatchRuleExpression?.length ? c.urlMatchRuleExpression.flat() : c.urlRules || [])
          .map((u: any) => `${u.matchType || u.type} ${u.matchValue}`);
      }
    }
    const missing = ids.filter((id) => !rows.get(id)!.name);
    if (missing.length && !warnings.length) warnings.push(`LinkedIn returned no name for: ${missing.join(', ')}`);
  };
  const loadCampaigns = async () => {
    const wanted = new Set([...rows.values()].flatMap((r) => r.campaigns.map((c) => c.id)));
    const names = new Map<string, string>();
    for (let start = 0; start < 5000 && names.size < wanted.size; start += 500) {
      const r = await fetchImpl(`https://api.linkedin.com/v2/adCampaignsV2?q=search&search.account.values[0]=urn:li:sponsoredAccount:${q.accountId}&start=${start}&count=500&fields=id,name`, { headers: { 'Authorization': `Bearer ${accessToken}` } });
      if (!r.ok) { warnings.push(`Campaign names could not be loaded (${r.status}).`); break; }
      const els: any[] = (await r.json()).elements || [];
      for (const c of els) if (wanted.has(String(c.id))) names.set(String(c.id), c.name);
      if (els.length < 500) break;
    }
    for (const row of rows.values()) for (const c of row.campaigns) c.name = names.get(c.id) || c.name;
  };
  if (ids.length) await Promise.all([loadRules(), loadCampaigns()]);

  const byCount = (a: Counts, b: Counts) => b.conversions - a.conversions;
  const conversions = [...rows.values()].sort(byCount);
  for (const r of conversions) r.campaigns.sort(byCount);
  return {
    totals,
    conversions,
    metadata: { accountId: String(q.accountId), dateRange: { start: q.from, end: q.to }, campaignIds, clickViewSplit: split, warnings },
  };
}
