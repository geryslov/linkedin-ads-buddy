/**
 * CRM influence (Overview). A CRM export is matched to the companies LinkedIn
 * reached in the period, then summarised: accounts influenced, the campaigns and
 * ads that reached them, and — when the CSV has them — pipeline by deal stage
 * against the period's spend. Pure functions so they can be tested in node.
 */
import { normalizeName, standardizeUrl } from "@/hooks/useCompanyInfluenceMatcher";

export interface CrmColumns {
  name: string | null;
  domain: string | null;
  amount: string | null;
  stage: string | null;
  date: string | null;
  id: string | null;
}

export interface CrmRow {
  name: string;
  domain: string;
  amount: number | null;
  stage: string;
  date: number | null;
}

/** A company LinkedIn reached in the period (get_company_demographic row). */
export interface ReachedCompany {
  entityUrn: string;
  entityName: string;
  website: string | null;
  impressions: number;
  clicks: number;
  engagements: number;
  spent: number;
}

export interface Touch { impressions: number; clicks: number; engagements: number; spend: number }
export interface InfluenceTouches {
  campaigns: { campaignId: string; orgs: Record<string, Touch> }[];
  ads: { creativeId: string; name: string; imageUrl?: string; campaignIds: string[]; impressions: number; spend: number; orgs: Record<string, Touch> }[];
}

export type StageKind = "won" | "lost" | "open";

const pick = (headers: string[], exact: string[], partial: string[]): string | null => {
  const lower = headers.map((h) => String(h ?? "").toLowerCase().trim());
  for (const p of exact) {
    const i = lower.indexOf(p);
    if (i !== -1) return headers[i];
  }
  for (const p of partial) {
    const i = lower.findIndex((h) => h.includes(p));
    if (i !== -1) return headers[i];
  }
  return null;
};

export function detectCrmColumns(headers: string[]): CrmColumns {
  return {
    name: pick(headers, ["company name", "company", "account name", "account", "organization", "organisation", "name"], ["company", "account name", "organization"]),
    domain: pick(headers, ["website", "domain", "company domain", "company domain name", "website url", "url"], ["website", "domain", "url", "email"]),
    amount: pick(headers, ["amount", "deal amount", "opportunity amount", "deal value", "value", "arr", "acv", "revenue"], ["amount", "value", "arr", "acv"]),
    stage: pick(headers, ["deal stage", "stage", "opportunity stage", "pipeline stage", "status"], ["stage"]),
    date: pick(headers, ["close date", "created date", "create date", "date", "deal date", "opportunity date"], ["close date", "create", "date"]),
    id: pick(headers, ["deal id", "opportunity id", "record id", "id"], ["deal id", "opportunity id", "record id"]),
  };
}

/** "$12,500.00", "€ 12.500,00", "12k", "(1,200)" → number. Blank or unreadable → null. No currency conversion. */
export function parseAmount(raw: unknown): number | null {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  const negative = /^\(.*\)$/.test(s) || s.startsWith("-");
  const suffix = s.match(/([kmb])\s*$/i)?.[1]?.toLowerCase();
  s = s.replace(/[^\d.,]/g, "");
  if (!s) return null;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  if (lastDot !== -1 && lastComma !== -1) {
    // Whichever comes last is the decimal mark.
    s = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma !== -1) {
    // "1,234" / "1,234,567" are thousands; "12,5" is a decimal.
    s = /^\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, "") : s.replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3}){2,}$/.test(s)) {
    s = s.replace(/\./g, "");
  }
  let n = Number(s);
  if (!Number.isFinite(n)) return null;
  if (suffix === "k") n *= 1e3;
  if (suffix === "m") n *= 1e6;
  if (suffix === "b") n *= 1e9;
  return negative ? -n : n;
}

export function parseDate(raw: unknown): number | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  // ISO first; then d/m/y vs m/d/y, read as m/d/y unless the first part can't be a month.
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return Date.UTC(+iso[1], +iso[2] - 1, +iso[3]);
  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (dmy) {
    const a = +dmy[1], b = +dmy[2];
    const y = +dmy[3] < 100 ? +dmy[3] + 2000 : +dmy[3];
    const [m, d] = a > 12 ? [b, a] : [a, b];
    return Date.UTC(y, m - 1, d);
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export function stageKind(stage: string): StageKind {
  const s = stage.toLowerCase();
  if (/lost|disqualif|churn|dead|no decision/.test(s)) return "lost";
  if (/won|signed|closed\s*-?\s*win|customer|booked/.test(s)) return "won";
  return "open";
}

/** CSV records → rows. Duplicate opportunities (same id, or identical rows) count once. */
export function toCrmRows(records: Record<string, string>[], cols: CrmColumns): CrmRow[] {
  const seen = new Set<string>();
  const rows: CrmRow[] = [];
  for (const r of records) {
    const name = cols.name ? String(r[cols.name] ?? "").trim() : "";
    const domain = cols.domain ? String(r[cols.domain] ?? "").trim() : "";
    if (!name && !domain) continue;
    const key = cols.id && String(r[cols.id] ?? "").trim() ? `id:${String(r[cols.id]).trim()}` : `row:${JSON.stringify(r)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      name,
      domain,
      amount: cols.amount ? parseAmount(r[cols.amount]) : null,
      stage: cols.stage ? String(r[cols.stage] ?? "").trim() || "No stage" : "",
      date: cols.date ? parseDate(r[cols.date]) : null,
    });
  }
  return rows;
}

export interface CrmAccount {
  key: string;
  label: string;
  rows: CrmRow[];
  company: ReachedCompany | null;
  orgId: string | null;
  matchedBy: "domain" | "name" | null;
}

const orgIdOf = (urn: string) => (String(urn).split(":").pop() || "").replace(/\D/g, "") || null;

/** Group rows into accounts and match each to a reached company: domain first (a wrong "Acme" inflates pipeline), then name. */
export function matchAccounts(rows: CrmRow[], reached: ReachedCompany[]): CrmAccount[] {
  const byDomain = new Map<string, ReachedCompany>();
  const byName = new Map<string, ReachedCompany>();
  for (const c of reached) {
    const d = c.website ? standardizeUrl(c.website) : "";
    if (d && !byDomain.has(d)) byDomain.set(d, c);
    const n = normalizeName(c.entityName);
    if (n && !byName.has(n)) byName.set(n, c);
  }
  const accounts = new Map<string, CrmAccount>();
  for (const row of rows) {
    const d = row.domain ? standardizeUrl(row.domain) : "";
    const n = row.name ? normalizeName(row.name) : "";
    let company: ReachedCompany | null = null;
    let matchedBy: CrmAccount["matchedBy"] = null;
    if (d && byDomain.has(d)) { company = byDomain.get(d)!; matchedBy = "domain"; }
    else if (n && byName.has(n)) { company = byName.get(n)!; matchedBy = "name"; }
    const key = company ? `org:${company.entityUrn}` : d ? `d:${d}` : `n:${n}`;
    const acc = accounts.get(key) ?? {
      key,
      label: company?.entityName || row.name || row.domain,
      rows: [],
      company,
      orgId: company ? orgIdOf(company.entityUrn) : null,
      matchedBy,
    };
    acc.rows.push(row);
    accounts.set(key, acc);
  }
  return [...accounts.values()];
}

export interface RankedItem {
  id: string;
  name: string;
  imageUrl?: string;
  campaignIds?: string[];
  accounts: number;
  engaged: number;
  pipeline: number;
  won: number;
  spendOnAccounts: number;
}

export interface StageRow { stage: string; kind: StageKind; deals: number; dealsInfluenced: number; amount: number; amountInfluenced: number }

export interface InfluenceSummary {
  crmAccounts: number;
  influenced: number;
  engaged: number;
  spendOnInfluenced: number;
  /** Deals dated before the period start: the period's ads came after them, so they aren't counted. */
  dealsBeforePeriod: number;
  hasAmount: boolean;
  hasStage: boolean;
  pipelineTotal: number;
  pipelineInfluenced: number;
  wonTotal: number;
  wonInfluenced: number;
  openInfluenced: number;
  stages: StageRow[];
  campaigns: RankedItem[];
  ads: RankedItem[];
  accounts: CrmAccount[];
}

export function summarizeInfluence(
  accounts: CrmAccount[],
  touches: InfluenceTouches | null,
  periodStart: number,
  cols: CrmColumns,
): InfluenceSummary {
  const hasAmount = !!cols.amount;
  const hasStage = !!cols.stage;
  // A row counts toward influence when its account was reached and the deal isn't dated before the period.
  const countable = (r: CrmRow) => r.date === null || r.date >= periodStart;
  const value = (r: CrmRow) => (r.amount !== null && r.amount > 0 ? r.amount : 0);

  let influenced = 0, engaged = 0, spendOnInfluenced = 0, dealsBeforePeriod = 0;
  let pipelineTotal = 0, pipelineInfluenced = 0, wonTotal = 0, wonInfluenced = 0, openInfluenced = 0;
  const stageMap = new Map<string, StageRow>();
  // Per org: the pipeline that counts as influenced, for crediting campaigns and ads.
  const orgValue = new Map<string, { pipeline: number; won: number }>();

  for (const a of accounts) {
    const reached = !!a.company && !!a.orgId;
    const live = a.rows.filter(countable);
    if (reached) dealsBeforePeriod += a.rows.length - live.length;
    const isInfluenced = reached && live.length > 0;
    if (isInfluenced) {
      influenced++;
      if (a.company!.clicks + a.company!.engagements > 0) engaged++;
      spendOnInfluenced += a.company!.spent;
    }
    let accPipeline = 0, accWon = 0;
    for (const r of a.rows) {
      const kind = stageKind(r.stage);
      const v = value(r);
      const counts = isInfluenced && countable(r);
      if (kind !== "lost") pipelineTotal += v;
      if (kind === "won") wonTotal += v;
      if (counts && kind !== "lost") { pipelineInfluenced += v; accPipeline += v; }
      if (counts && kind === "won") { wonInfluenced += v; accWon += v; }
      if (counts && kind === "open") openInfluenced += v;
      if (hasStage) {
        const s = stageMap.get(r.stage) ?? { stage: r.stage, kind, deals: 0, dealsInfluenced: 0, amount: 0, amountInfluenced: 0 };
        s.deals++;
        s.amount += v;
        if (counts) { s.dealsInfluenced++; s.amountInfluenced += v; }
        stageMap.set(r.stage, s);
      }
    }
    if (isInfluenced) orgValue.set(a.orgId!, { pipeline: accPipeline, won: accWon });
  }

  const rank = (orgs: Record<string, Touch>) => {
    let accountsN = 0, engagedN = 0, pipeline = 0, won = 0, spendOnAccounts = 0;
    for (const [id, t] of Object.entries(orgs)) {
      const v = orgValue.get(id);
      if (!v) continue;
      accountsN++;
      if (t.clicks + t.engagements > 0) engagedN++;
      pipeline += v.pipeline;
      won += v.won;
      spendOnAccounts += t.spend;
    }
    return { accounts: accountsN, engaged: engagedN, pipeline, won, spendOnAccounts };
  };
  const order = (a: RankedItem, b: RankedItem) => b.accounts - a.accounts || b.pipeline - a.pipeline || b.engaged - a.engaged;
  const campaigns = (touches?.campaigns ?? [])
    .map((c) => ({ id: c.campaignId, name: c.campaignId, ...rank(c.orgs) }))
    .filter((c) => c.accounts > 0)
    .sort(order);
  const ads = (touches?.ads ?? [])
    .map((ad) => ({ id: ad.creativeId, name: ad.name, imageUrl: ad.imageUrl, campaignIds: ad.campaignIds, ...rank(ad.orgs) }))
    .filter((ad) => ad.accounts > 0)
    .sort(order);

  const stageOrder: Record<StageKind, number> = { open: 0, won: 1, lost: 2 };
  const stages = [...stageMap.values()].sort((a, b) => stageOrder[a.kind] - stageOrder[b.kind] || b.amount - a.amount || b.deals - a.deals);

  return {
    crmAccounts: accounts.length,
    influenced,
    engaged,
    spendOnInfluenced,
    dealsBeforePeriod,
    hasAmount,
    hasStage,
    pipelineTotal,
    pipelineInfluenced,
    wonTotal,
    wonInfluenced,
    openInfluenced,
    stages,
    campaigns,
    ads,
    accounts,
  };
}
