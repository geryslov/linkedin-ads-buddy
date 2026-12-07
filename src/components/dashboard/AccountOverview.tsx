import { Fragment, useEffect, useMemo, useState } from "react";
import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { supabase } from "@/integrations/supabase/client";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { WidgetCard, EmptyState, SegmentedControl, ChartLegend } from "./widgets";
import { CreativeThumbnail } from "./CreativeThumbnail";
import { BarChart3, ChevronDown, ChevronRight, ExternalLink } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { invoke as intelInvoke, DECISION_MAKER_SENIORITIES } from "@/hooks/useCompanyIntelligence";
import { buildMovers, rankMovers, MOMENTUM_RULE, type EngagementSource, type Momentum, type Mover, type MoversResult } from "@/lib/accountMovers";
import type { CompanyIntelligence } from "@/hooks/useCompanyIntelligence";
import { adTypeOf } from "@/lib/campaignActivity";
import { CrmInfluence } from "./CrmInfluence";

/*
 * Account Overview — modelled on the reports we send clients. Every account gets
 * spend → delivery → results with benchmark pills, a headline, what moved, a
 * trend, top ads and who saw them. Sections for lead gen, video, conversions and
 * thought leadership appear according to where the money went in the period.
 */

type Kind = "lead_gen" | "inmail" | "video" | "conversions" | "tl" | "event" | "engagement" | "awareness" | "traffic";
type M = Record<string, number>;

interface OverviewData {
  period: { start: string; end: string; days: number };
  previousPeriod: { start: string; end: string };
  videoAvailable: boolean;
  campaigns: {
    id: string;
    name: string;
    status: string;
    objectiveType: string | null;
    format: string | null;
    type: string | null;
    createdAt?: number | null;
    modifiedAt?: number | null;
    startAt?: number | null;
    endAt?: number | null;
    dailyBudget?: number | null;
    totalBudget?: number | null;
  }[];
  current: Record<string, M>;
  previous: Record<string, M>;
  daily: (M & { date: string })[];
}

interface CreativeRow {
  creativeId: string;
  creativeName: string;
  campaignName: string;
  /** Post URN the ad promotes; shared by copies of one post across campaigns. */
  reference?: string;
  placeholderName?: boolean;
  /** After merging: every campaign this post ran in. */
  campaigns?: string[];
  /** Ad copy, used to rebuild a preview when LinkedIn returns none (lead gen ads). */
  copy?: { introText: string; headline: string; cta: string };
  /** Preview delivered with the row (fast path); undefined = fetch it, null = none. */
  preview?: { url?: string; html?: string } | null;
  imageUrl?: string;
  impressions: number;
  clicks: number;
  spend: number;
  results: number;
}

interface DemoRow { name: string; impressions: number; clicks: number; results: number }

interface LeadRow {
  leadUrn: string;
  firstName: string;
  lastName: string;
  email: string;
  company: string;
  campaignName?: string;
  submittedAt: number;
  testLead: boolean;
  answers?: { label: string; value: string; predefinedField?: string }[];
}

interface CompanyActivity { campaignId: string; impressions: number; clicks: number; engagements: number; leads: number; conversions: number }
interface CompanyRow {
  id: string;
  name: string;
  linkedinUrl: string;
  website: string | null;
  logoUrl: string | null;
  impressions: number;
  clicks: number;
  engagements: number;
  leads: number;
  conversions: number;
  activities: CompanyActivity[];
}

// Responses per account + period + section, kept for the session so returning to
// the tab or flipping back to a period is instant. Promises, so concurrent mounts share one call.
const cache = new Map<string, Promise<unknown>>();
function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  if (!cache.has(key)) {
    const p = load();
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return cache.get(key) as Promise<T>;
}
async function edge<T>(action: string, accessToken: string, params: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("linkedin-api", { body: { action, accessToken, params } });
  if (error || data?.error) throw new Error(data?.error || error?.message || `${action} failed`);
  return data as T;
}

const KIND_LABEL: Record<Kind, string> = {
  lead_gen: "Lead gen",
  inmail: "InMail",
  video: "Video",
  conversions: "Website conversions",
  tl: "Thought leadership",
  event: "Events",
  engagement: "Engagement",
  awareness: "Brand awareness",
  traffic: "Website visits",
};

// One colour per activity, used by the campaign tags so a name reads as "which activity" at a glance.
const KIND_COLOR: Record<Kind, string> = {
  lead_gen: "hsl(var(--chart-1))",
  inmail: "hsl(var(--chart-7))",
  video: "hsl(var(--chart-2))",
  conversions: "hsl(var(--chart-3))",
  tl: "hsl(var(--chart-5))",
  event: "hsl(var(--chart-4))",
  engagement: "hsl(var(--chart-6))",
  awareness: "hsl(var(--chart-8))",
  traffic: "hsl(var(--muted-foreground))",
};

type CampaignRef = { id: string; name: string; kind: Kind };

/** Campaign name as a label inside running text: activity dot + name, truncated, clickable to open it. */
function CampaignTag({ c, onOpen }: { c: CampaignRef; onOpen?: (id: string) => void }) {
  const body = (
    <>
      <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ background: KIND_COLOR[c.kind] }} />
      <span className="truncate">{c.name}</span>
    </>
  );
  const cls =
    "inline-flex h-6 max-w-[260px] items-center gap-1.5 align-middle rounded-md border border-border/70 bg-muted/60 px-2 text-xs font-medium text-foreground transition-colors";
  return onOpen ? (
    <button type="button" onClick={() => onOpen(c.id)} title={`${c.name} · ${KIND_LABEL[c.kind]}`} className={cn(cls, "hover:border-primary/40 hover:bg-primary/[0.06]")}>
      {body}
    </button>
  ) : (
    <span title={`${c.name} · ${KIND_LABEL[c.kind]}`} className={cls}>{body}</span>
  );
}

type MoveTag = "launched" | "stopped" | "paused" | "edited" | "ending" | "better" | "worse" | "watch" | "spend" | "mix";
/**
 * A "What moved" row: who (a campaign or a label), the one number that matters,
 * a short detail line, and optional advice. Numbers sit in one right-aligned
 * column so the list scans like the table in a client report.
 */
interface Move { tag: MoveTag; subject: CampaignRef | string; metric: string; detail: string; hint?: string; weight: number }

// Lines are grouped by what they ask of the reader; the group carries the meaning, not a pill.
const MOVE_GROUPS: { key: string; label: string; tags: MoveTag[]; dot: string }[] = [
  { key: "attention", label: "Needs attention", tags: ["watch", "worse", "ending"], dot: "bg-warning" },
  { key: "working", label: "Working", tags: ["better"], dot: "bg-success" },
  { key: "changes", label: "Changes", tags: ["launched", "stopped", "paused", "edited", "spend", "mix"], dot: "bg-muted-foreground/40" },
];
const shortDate = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });

// Benchmarks used in client reports.
const BENCH = { bannerCtr: 0.35, tlCtr: 3, formCompletion: 5 };

// Campaign activity. What a campaign is bought for (objective, then ad format) decides
// its results, so it wins over naming: a "tl_vv_video" campaign is video, not thought
// leadership. "TL" in the name only re-labels campaigns bought for clicks or engagement
// (engagement, website visits, awareness), which is how thought-leadership ads run.
function kindOf(c: { name: string; objectiveType: string | null; format?: string | null; type?: string | null }): Kind {
  if (c.objectiveType === "LEAD_GENERATION") return "lead_gen";
  if (c.type === "SPONSORED_INMAILS" || /INMAIL|SPONSORED_MESSAGE/.test(c.format ?? "")) return "inmail";
  if (c.objectiveType === "VIDEO_VIEW") return "video";
  if (c.objectiveType === "WEBSITE_CONVERSION") return "conversions";
  if (c.format === "SPONSORED_UPDATE_EVENT") return "event";
  if (/(^|[^a-z0-9])TL([^a-z0-9]|$)|thought[\s_-]?lead/i.test(c.name)) return "tl";
  if (c.objectiveType === "ENGAGEMENT") return "engagement";
  if (c.objectiveType === "BRAND_AWARENESS") return "awareness";
  return "traffic";
}

const sum = (rows: M[]): M => {
  const out: M = {};
  for (const r of rows) for (const [k, v] of Object.entries(r)) if (typeof v === "number") out[k] = (out[k] ?? 0) + v;
  return out;
};
const g = (m: M | undefined, k: string) => m?.[k] ?? 0;
const div = (a: number, b: number) => (b > 0 ? a / b : null);
const pctChange = (now: number | null, before: number | null) =>
  now === null || before === null || before === 0 ? null : ((now - before) / before) * 100;

// The result each activity is bought for. Without the optional fields (videoOk false:
// video views, InMail opens) those activities fall back to clicks.
const effective = (kind: Kind, videoOk: boolean): Kind => ((kind === "video" || kind === "inmail") && !videoOk ? "traffic" : kind);
const resultOf = (kind: Kind, m: M, videoOk = true) => {
  switch (effective(kind, videoOk)) {
    case "lead_gen": return g(m, "oneClickLeads");
    case "inmail": return g(m, "opens");
    case "video": return g(m, "videoViews");
    case "conversions": return g(m, "externalWebsiteConversions");
    case "engagement": return g(m, "totalEngagements");
    case "awareness": return g(m, "impressions");
    default: return g(m, "clicks");
  }
};
// [result word, cost label, cost multiplier] — CPM is cost per 1,000 impressions.
const RESULT_WORD: Record<Kind, [string, string, number]> = {
  lead_gen: ["lead", "CPL", 1],
  inmail: ["open", "Cost per open", 1],
  video: ["view", "CPV", 1],
  conversions: ["conversion", "CPA", 1],
  tl: ["click", "CPC", 1],
  event: ["click", "CPC", 1],
  engagement: ["engagement", "CPE", 1],
  awareness: ["impression", "CPM", 1000],
  traffic: ["click", "CPC", 1],
};
const words = (kind: Kind, videoOk = true) => RESULT_WORD[effective(kind, videoOk)];
const costPer = (kind: Kind, m: M, videoOk = true) => {
  const c = div(g(m, "spend"), resultOf(kind, m, videoOk));
  return c === null ? null : c * words(kind, videoOk)[2];
};

const fmtInt = (n: number) => Math.round(n).toLocaleString();
const fmtPct = (n: number | null, d = 2) => (n === null ? "—" : `${n.toFixed(d)}%`);
const plural = (n: number, w: string) => `${fmtInt(n)} ${w}${Math.round(n) === 1 ? "" : "s"}`;

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
type Period = "7" | "30" | "90" | "mtd";
function rangeFor(p: Period) {
  const end = new Date();
  const start = new Date(end);
  if (p === "mtd") start.setDate(1);
  else start.setDate(end.getDate() - (Number(p) - 1));
  return { start: iso(start), end: iso(end) };
}

function Benchmark({ value, bench }: { value: number | null; bench: number }) {
  if (value === null) return null;
  const tone = value >= bench ? "above" : value >= bench * 0.8 ? "close" : "below";
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
      <span
        className={cn(
          "px-1.5 py-px rounded-full font-medium",
          tone === "above" && "bg-success/[0.1] text-success",
          tone === "close" && "bg-warning/[0.1] text-warning",
          tone === "below" && "bg-destructive/[0.08] text-destructive",
        )}
      >
        {tone === "above" ? "Above" : tone === "close" ? "Close" : "Below"}
      </span>
      benchmark {bench}%
    </span>
  );
}

function Delta({ value, lowerIsBetter, label, onInk }: { value: number | null; lowerIsBetter?: boolean; label: string; onInk?: boolean }) {
  if (value === null || !isFinite(value)) return <span className={cn("text-xs", onInk ? "text-white/60" : "text-muted-foreground")}>No prior data</span>;
  const good = lowerIsBetter ? value < 0 : value > 0;
  return (
    <span className={cn("text-xs tabular-nums", onInk ? "text-white/60" : "text-muted-foreground")}>
      <span className={cn("font-medium", Math.abs(value) < 1 ? "" : onInk ? (good ? "text-lime" : "text-[#ff8a5c]") : good ? "text-success" : "text-destructive")}>
        {value > 0 ? "+" : ""}
        {value.toFixed(0)}%
      </span>{" "}
      vs {label}
    </span>
  );
}

export function AccountOverview({
  accessToken,
  accountId,
  currency = "USD",
  brand = null,
}: {
  accessToken: string | null;
  accountId: string | null;
  currency?: string;
  /** Advertiser name and logo, for ad previews rebuilt in code. */
  brand?: { name: string; logoUrl?: string | null } | null;
}) {
  const [period, setPeriod] = useState<Period>("30");
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [creatives, setCreatives] = useState<CreativeRow[] | null>(null);
  const [topAds, setTopAds] = useState<CreativeRow[] | null>(null);
  const [seniority, setSeniority] = useState<DemoRow[] | null>(null);
  const [jobFunction, setJobFunction] = useState<DemoRow[] | null>(null);
  const [companies, setCompanies] = useState<CompanyRow[] | null>(null);
  const [titles, setTitles] = useState<DemoRow[] | null>(null);
  const [leads, setLeads] = useState<{ rows: LeadRow[]; total: number } | null>(null);
  type MomentumRaw = { c30: CompanyIntelligence[]; c90: CompanyIntelligence[]; dm: CompanyIntelligence[] | null };
  const [momentumRaw, setMomentumRaw] = useState<MomentumRaw | null | "error">(null);
  const [momentumSource, setMomentumSource] = useState<EngagementSource>("both");
  // Re-classified in the browser from the raw runs when the paid / organic switch changes.
  const momentum = useMemo<MoversResult | null | "error">(
    () => {
      if (momentumRaw === null) return null;
      if (momentumRaw === "error") return "error";
      return buildMovers(momentumRaw.c30, momentumRaw.c90, momentumRaw.dm, momentumSource);
    },
    [momentumRaw, momentumSource],
  );
  const [openCampaign, setOpenCampaign] = useState<string | null>(null);
  const [chartMetric, setChartMetric] = useState<string | null>(null);

  const money = useMemo(() => {
    const f = (d: number) =>
      new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: d, minimumFractionDigits: d });
    const whole = f(0);
    const cents = f(2);
    return (n: number | null, exact = false) => (n === null ? "—" : (exact || Math.abs(n) < 100 ? cents : whole).format(n));
  }, [currency]);

  const dateRange = useMemo(() => rangeFor(period), [period]);
  const keyBase = `${accountId}|${dateRange.start}|${dateRange.end}`;

  useEffect(() => {
    if (!accessToken || !accountId) return;
    let cancelled = false;
    const params = { accountId, dateRange };
    setLoading(true);
    setError(null);
    setCreatives(null);
    setTopAds(null);
    setSeniority(null);
    setJobFunction(null);
    setCompanies(null);
    setTitles(null);
    setLeads(null);

    cached(`${keyBase}|overview`, () => edge<OverviewData>("get_account_overview", accessToken, params))
      .then((d) => !cancelled && setData(d))
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : "Could not load the overview"))
      .finally(() => !cancelled && setLoading(false));

    // Secondary sections load in parallel and each fills in when ready.
    // Top ads: one fast call that ranks, merges copies of a post and brings the previews.
    cached(`${keyBase}|topads`, () =>
      edge<{ ads?: CreativeRow[] }>("get_overview_top_ads", accessToken, { ...params, rankBy: "results", limit: 6 }).then((d) => d.ads ?? []),
    )
      .then((rows) => !cancelled && setTopAds(rows))
      .catch(() => !cancelled && setTopAds([]));

    const pivot = (p: string) =>
      cached(`${keyBase}|${p}`, () =>
        edge<{ elements?: any[] }>("get_demographic_analytics", accessToken, { ...params, pivot: p }).then(
          (d) =>
            (d?.elements ?? []).map((el: any) => ({
              name: el.entityName || "Unknown",
              impressions: Number(el.impressions || 0),
              clicks: Number(el.clicks || 0),
              results: Number(el.leads || 0) + Number(el.conversions || 0),
            })) as DemoRow[],
        ),
      ).catch(() => [] as DemoRow[]);
    pivot("MEMBER_SENIORITY").then((r) => !cancelled && setSeniority(r));
    pivot("MEMBER_JOB_FUNCTION").then((r) => !cancelled && setJobFunction(r));
    pivot("MEMBER_JOB_TITLE").then((r) => !cancelled && setTitles(r));

    cached(`${keyBase}|leads`, () =>
      edge<{ leads?: LeadRow[]; total?: number }>("get_lead_form_responses", accessToken, { ...params, offset: 0 }).then((d) => ({
        rows: (d.leads ?? []).filter((l) => !l.testLead),
        total: d.total ?? (d.leads ?? []).length,
      })),
    )
      .then((r) => !cancelled && setLeads(r))
      .catch(() => !cancelled && setLeads({ rows: [], total: 0 }));

    return () => {
      cancelled = true;
    };
  }, [accessToken, accountId, dateRange, keyBase, attempt]);

  // Account momentum — a fixed 30d vs prior 60d window, so it ignores the period picker.
  // Same three Account Intel calls and classification as the Account Intel tab.
  useEffect(() => {
    if (!accessToken || !accountId) return;
    let cancelled = false;
    setMomentumRaw(null);
    cached(`${accountId}|momentum`, async () => {
      const [r30, r90, rdm] = await Promise.allSettled([
        intelInvoke(accessToken, { accountId, lookbackWindow: "LAST_30_DAYS" }),
        intelInvoke(accessToken, { accountId, lookbackWindow: "LAST_90_DAYS" }),
        intelInvoke(accessToken, { accountId, lookbackWindow: "LAST_90_DAYS", seniorities: DECISION_MAKER_SENIORITIES }),
      ]);
      if (r30.status === "rejected") throw r30.reason;
      if (r90.status === "rejected") throw r90.reason;
      return { c30: r30.value.companies, c90: r90.value.companies, dm: rdm.status === "fulfilled" ? rdm.value.companies : null };
    })
      .then((r) => !cancelled && setMomentumRaw(r))
      .catch(() => !cancelled && setMomentumRaw("error"));
    return () => {
      cancelled = true;
    };
  }, [accessToken, accountId, attempt]);

  // The full creative report is heavy and only feeds a campaign's "ads" list, so it
  // loads the first time a campaign row is opened.
  useEffect(() => {
    if (!openCampaign || creatives !== null || !accessToken || !accountId) return;
    let cancelled = false;
    cached(`${keyBase}|creatives`, () =>
      edge<{ elements?: any[] }>("get_creative_report", accessToken, { accountId, dateRange }).then((d) =>
        (d?.elements ?? []).map((el: any) => ({
          creativeId: String(el.creativeId ?? ""),
          creativeName: el.creativeName || `Ad ${el.creativeId}`,
          campaignName: el.campaignName || "",
          reference: el.reference || undefined,
          placeholderName: el._resolutionSource === "placeholder",
          imageUrl: el.imageUrl || undefined,
          impressions: Number(el.impressions || 0),
          clicks: Number(el.clicks || 0),
          spend: parseFloat(el.costInLocalCurrency || el.spent || "0") || 0,
          results: Number(el.leads || 0) + Number(el.externalWebsiteConversions || el.conversions || 0),
        })) as CreativeRow[],
      ),
    )
      .then((rows) => !cancelled && setCreatives(rows))
      .catch(() => !cancelled && setCreatives([]));
    return () => {
      cancelled = true;
    };
  }, [openCampaign, creatives, accessToken, accountId, dateRange, keyBase]);

  // Companies need the delivering campaigns, so they start once the overview is in.
  useEffect(() => {
    if (!accessToken || !accountId || !data || data.period.start !== dateRange.start) return;
    let cancelled = false;
    const campaignIds = Object.entries(data.current)
      .filter(([, m]) => g(m, "impressions") > 0)
      .sort((a, b) => g(b[1], "spend") - g(a[1], "spend"))
      .map(([id]) => id);
    if (campaignIds.length === 0) {
      setCompanies([]);
      return;
    }
    cached(`${keyBase}|companies`, () =>
      edge<{ companies: CompanyRow[] }>("get_overview_companies", accessToken, { accountId, dateRange, campaignIds, limit: 10 }).then(
        (d) => d.companies ?? [],
      ),
    )
      .then((rows) => !cancelled && setCompanies(rows))
      .catch(() => !cancelled && setCompanies([]));
    return () => {
      cancelled = true;
    };
  }, [accessToken, accountId, data, dateRange, keyBase, attempt]);

  const model = useMemo(() => {
    if (!data) return null;
    const camps = data.campaigns.map((c) => ({
      ...c,
      kind: kindOf(c),
      now: data.current[c.id] ?? {},
      before: data.previous[c.id] ?? {},
    }));
    const total = sum(camps.map((c) => c.now));
    const prevTotal = sum(camps.map((c) => c.before));
    const spend = g(total, "spend");

    const programs = (Object.keys(KIND_LABEL) as Kind[])
      .map((kind) => {
        const list = camps.filter((c) => c.kind === kind);
        const now = sum(list.map((c) => c.now));
        const before = sum(list.map((c) => c.before));
        return { kind, now, before, share: spend > 0 ? g(now, "spend") / spend : 0, campaigns: list };
      })
      .filter((p) => g(p.now, "spend") > 0 || g(p.now, "impressions") > 0)
      .sort((a, b) => g(b.now, "spend") - g(a.now, "spend"));

    const primary = programs[0]?.kind ?? "traffic";
    const has = (k: Kind) => programs.some((p) => p.kind === k && p.share >= 0.05);
    const active = camps.filter((c) => g(c.now, "impressions") > 0);
    return { camps, active, total, prevTotal, spend, programs, primary, has };
  }, [data]);

  const retry = () => {
    for (const k of [...cache.keys()]) if (k.startsWith(keyBase) || k === `${accountId}|momentum`) cache.delete(k);
    setAttempt((n) => n + 1);
  };

  const prevLabel = data ? `prior ${data.period.days} days` : "prior period";

  if (!accountId) return <EmptyState icon={BarChart3} title="Pick an ad account" description="Choose an account above to see its overview." />;
  if (loading && !data) return <OverviewSkeleton />;
  if (error && !data)
    return (
      <WidgetCard>
        <EmptyState
          icon={BarChart3}
          title="Overview did not load"
          description={error}
          action={<Button size="sm" variant="outline" onClick={retry}>Try again</Button>}
        />
      </WidgetCard>
    );
  if (!model || !data) return null;
  const errorBanner = error && (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-4 py-2.5 text-sm">
      <span className="text-destructive">Could not refresh: {error}. Showing the last loaded period.</span>
      <Button size="sm" variant="ghost" onClick={retry}>Try again</Button>
    </div>
  );

  const { total, prevTotal, spend, programs, primary, has, active } = model;
  const vOk = data.videoAvailable;
  const ctr = div(g(total, "clicks"), g(total, "impressions"));
  const prevCtr = div(g(prevTotal, "clicks"), g(prevTotal, "impressions"));

  // KPI strip — the four every report opens with, then the ones this account is paying for.
  const kpis: { label: string; value: string; sub?: React.ReactNode; delta: number | null; lowerIsBetter?: boolean }[] = [
    { label: "Spend", value: money(spend), delta: pctChange(spend, g(prevTotal, "spend")) },
    { label: "Impressions", value: fmtInt(g(total, "impressions")), delta: pctChange(g(total, "impressions"), g(prevTotal, "impressions")) },
    {
      label: "Clicks",
      value: fmtInt(g(total, "clicks")),
      sub: <span className="text-xs text-muted-foreground tabular-nums">CTR {fmtPct(ctr === null ? null : ctr * 100)}</span>,
      delta: pctChange(g(total, "clicks"), g(prevTotal, "clicks")),
    },
    {
      label: "CPC",
      value: money(div(spend, g(total, "clicks")), true),
      delta: pctChange(div(spend, g(total, "clicks")), div(g(prevTotal, "spend"), g(prevTotal, "clicks"))),
      lowerIsBetter: true,
    },
  ];
  const lg = programs.find((p) => p.kind === "lead_gen");
  if (lg && has("lead_gen")) {
    const leads = g(lg.now, "oneClickLeads");
    const opens = g(lg.now, "oneClickLeadFormOpens");
    const completion = div(leads, opens);
    kpis.push(
      { label: "Leads", value: fmtInt(leads), delta: pctChange(leads, g(lg.before, "oneClickLeads")) },
      {
        label: "CPL",
        value: money(div(g(lg.now, "spend"), leads)),
        delta: pctChange(div(g(lg.now, "spend"), leads), div(g(lg.before, "spend"), g(lg.before, "oneClickLeads"))),
        lowerIsBetter: true,
      },
      {
        label: "Form completion",
        value: fmtPct(completion === null ? null : completion * 100, 1),
        sub: <Benchmark value={completion === null ? null : completion * 100} bench={BENCH.formCompletion} />,
        delta: pctChange(completion, div(g(lg.before, "oneClickLeads"), g(lg.before, "oneClickLeadFormOpens"))),
      },
    );
  }
  const vid = programs.find((p) => p.kind === "video");
  if (vid && has("video") && data.videoAvailable) {
    const views = g(vid.now, "videoViews");
    kpis.push(
      { label: "Video views", value: fmtInt(views), delta: pctChange(views, g(vid.before, "videoViews")) },
      {
        label: "CPV",
        value: money(div(g(vid.now, "spend"), views), true),
        delta: pctChange(div(g(vid.now, "spend"), views), div(g(vid.before, "spend"), g(vid.before, "videoViews"))),
        lowerIsBetter: true,
      },
    );
  }
  const im = programs.find((p) => p.kind === "inmail");
  if (im && has("inmail") && vOk) {
    kpis.push(
      { label: "InMail sends", value: fmtInt(g(im.now, "sends")), delta: pctChange(g(im.now, "sends"), g(im.before, "sends")) },
      {
        label: "Open rate",
        value: fmtPct((div(g(im.now, "opens"), g(im.now, "sends")) ?? 0) * 100, 1),
        delta: pctChange(div(g(im.now, "opens"), g(im.now, "sends")), div(g(im.before, "opens"), g(im.before, "sends"))),
      },
    );
  }
  const conv = programs.find((p) => p.kind === "conversions");
  if ((conv && has("conversions")) || g(total, "externalWebsiteConversions") > 0) {
    const n = g(total, "externalWebsiteConversions");
    kpis.push({ label: "Conversions", value: fmtInt(n), delta: pctChange(n, g(prevTotal, "externalWebsiteConversions")) });
  }

  // Headline: the main program's result, cost per result and how they moved, with the
  // strongest point highlighted. Figures are rounded: cents only under 10.
  const main = programs[0];
  const headMoney = (n: number | null) =>
    n === null
      ? "—"
      : new Intl.NumberFormat(undefined, { style: "currency", currency, maximumFractionDigits: Math.abs(n) < 10 ? 2 : 0, minimumFractionDigits: Math.abs(n) < 10 ? 2 : 0 }).format(n);
  const headline: { text: string; hl?: boolean }[] = (() => {
    if (!main) return [{ text: "No delivery in this period" }];
    const [word, costWord] = words(main.kind, vOk);
    const r = resultOf(main.kind, main.now, vOk);
    if (r === 0) return [{ text: `${headMoney(g(main.now, "spend"))} on ${KIND_LABEL[main.kind].toLowerCase()} with ` }, { text: `no ${word}s yet`, hl: true }];
    const rCh = pctChange(r, resultOf(main.kind, main.before, vOk));
    const cpr = costPer(main.kind, main.now, vOk);
    const ch = pctChange(cpr, costPer(main.kind, main.before, vOk));
    const resultPart = `${plural(r, word)}${rCh !== null && Math.abs(rCh) >= 10 ? `, ${rCh > 0 ? "up" : "down"} ${Math.round(Math.abs(rCh))}%` : ""}`;
    const costPart = `${headMoney(cpr)} ${costWord}`;
    const movePart = ch === null ? "" : Math.abs(ch) < 3 ? `flat on the ${prevLabel}` : `${costWord} ${ch < 0 ? "down" : "up"} ${Math.round(Math.abs(ch))}% on the ${prevLabel}`;
    // The best point: a falling cost, else growing results, else the result itself.
    const costWin = ch !== null && ch <= -3;
    const resultWin = !costWin && rCh !== null && rCh >= 10;
    return [
      { text: resultPart, hl: resultWin || (!costWin && !resultWin) },
      { text: ` at ${costPart}` },
      ...(movePart ? [{ text: ", " }, { text: movePart, hl: costWin }] : []),
    ];
  })();

  // What moved — rule-based observations, each tagged and weighted; strongest first.
  const moves: Move[] = [];
  {
    const add = (tag: MoveTag, weight: number, subject: CampaignRef | string, metric: string, detail: string, hint?: string) =>
      moves.push({ tag, weight, subject, metric, detail, hint });
    const DAY = 86400000;
    const pStart = Date.parse(`${data.period.start}T00:00:00Z`);
    const pEnd = Date.parse(`${data.period.end}T23:59:59Z`);
    const share = (m: M) => (spend > 0 ? g(m, "spend") / spend : 0);
    const meta = new Map(data.campaigns.map((c) => [c.id, c]));

    // Spend overall
    const ch = pctChange(spend, g(prevTotal, "spend"));
    if (ch !== null && Math.abs(ch) >= 10) add("spend", 40 + Math.min(Math.abs(ch), 100) / 5, "Total spend", `${ch > 0 ? "+" : "−"}${Math.abs(ch).toFixed(0)}%`, `${money(spend)} this period`);

    for (const c of model.camps) {
      const info = meta.get(c.id);
      const nowSpend = g(c.now, "spend");
      const prevSpend = g(c.before, "spend");
      const live = g(c.now, "impressions") > 0;
      const wasLive = g(c.before, "impressions") > 0;
      const big = share(c.now);
      const [word, costWord] = words(c.kind, vOk);
      const r = resultOf(c.kind, c.now, vOk);

      // Launched: first delivery this period
      if (live && !wasLive && nowSpend > 0) {
        const when = info?.startAt && info.startAt >= pStart ? ` on ${shortDate(info.startAt)}` : "";
        add("launched", 60 + big * 100, c, plural(r, word), `Launched${when} · ${money(costPer(c.kind, c.now, vOk), true)} ${costWord} so far`);
        continue;
      }
      // Stopped: delivered before, nothing now
      if (!live && wasLive && prevSpend > 0) {
        add("stopped", 45 + Math.min(prevSpend / Math.max(g(prevTotal, "spend"), 1), 1) * 60, c, money(prevSpend), `No delivery this period · spent in the ${prevLabel}`);
        continue;
      }
      if (!live) continue;
      // Paused during the period (still delivered some of it)
      if (info?.status === "PAUSED") {
        const when = info.modifiedAt && info.modifiedAt >= pStart ? ` on ${shortDate(info.modifiedAt)}` : "";
        add("paused", 40 + big * 60, c, money(nowSpend), `Paused${when} · ${plural(r, word)} before that`);
      }
      // Ending soon
      if (info?.status === "ACTIVE" && info.endAt && info.endAt > Date.now() && info.endAt - Date.now() < 7 * DAY) {
        add("ending", 50 + big * 60, c, shortDate(info.endAt), "Scheduled to end", "Extend the schedule or plan what replaces it");
      }
      // Edited during the period, with what happened since compared with before
      if (info?.status === "ACTIVE" && info.modifiedAt && info.modifiedAt >= pStart && info.modifiedAt <= pEnd && wasLive && big >= 0.05) {
        const cpr = pctChange(costPer(c.kind, c.now, vOk), costPer(c.kind, c.before, vOk));
        const tail = cpr === null || Math.abs(cpr) < 10 ? "" : ` · ${costWord} ${cpr < 0 ? "down" : "up"} ${Math.abs(cpr).toFixed(0)}% on the ${prevLabel}`;
        add("edited", 30 + big * 50, c, shortDate(info.modifiedAt), `Settings changed${tail}`);
      }
      // Under-delivering against its daily budget (whole-period campaigns only)
      if (info?.status === "ACTIVE" && info.dailyBudget && (!info.startAt || info.startAt < pStart)) {
        const perDay = nowSpend / data.period.days;
        if (perDay < info.dailyBudget * 0.5 && info.dailyBudget >= 20)
          add("watch", 55 + big * 60, c, `${money(perDay, true)}/day`, `Of a ${money(info.dailyBudget)} daily budget`, "The audience may be too narrow or the bid too low");
      }
      if (big < 0.05) continue;
      // Cost per result moved
      const cpr = pctChange(costPer(c.kind, c.now, vOk), costPer(c.kind, c.before, vOk));
      if (cpr !== null && cpr <= -20) add("better", 50 + Math.min(-cpr, 80) / 2 + big * 40, c, `−${Math.abs(cpr).toFixed(0)}%`, `Cost per ${word}, now ${money(costPer(c.kind, c.now, vOk), true)} ${costWord}`);
      if (cpr !== null && cpr >= 25) add("worse", 55 + Math.min(cpr, 100) / 2 + big * 40, c, `+${cpr.toFixed(0)}%`, `Cost per ${word}, now ${money(costPer(c.kind, c.now, vOk), true)} ${costWord}`);
      // Creative fatigue: CTR falling on steady delivery
      const ctrNow = div(g(c.now, "clicks"), g(c.now, "impressions"));
      const ctrBefore = div(g(c.before, "clicks"), g(c.before, "impressions"));
      const ctrCh = pctChange(ctrNow, ctrBefore);
      if (ctrCh !== null && ctrCh <= -30 && g(c.now, "impressions") >= 2000 && g(c.before, "impressions") >= 2000)
        add("watch", 50 + big * 50, c, `−${Math.abs(ctrCh).toFixed(0)}%`, `CTR, now ${fmtPct(ctrNow! * 100)}`, "The ads may be wearing out. Fresh creative usually helps");
      // Audience getting expensive
      const cpmCh = pctChange(div(nowSpend, g(c.now, "impressions")), div(prevSpend, g(c.before, "impressions")));
      if (cpmCh !== null && cpmCh >= 35 && g(c.before, "impressions") >= 2000)
        add("watch", 35 + big * 40, c, `+${cpmCh.toFixed(0)}%`, `CPM, now ${money(div(nowSpend * 1000, g(c.now, "impressions")), true)}`, "Each impression costs more than before");
      // Spend with no results
      if (r === 0 && (c.kind === "lead_gen" || c.kind === "conversions") && nowSpend >= 100)
        add("watch", 65 + big * 60, c, money(nowSpend), `Spent with no ${word}s yet`);
    }

    // Best performer of the main activity
    const best = model.active
      .filter((c) => c.kind === primary && resultOf(c.kind, c.now, vOk) > 0)
      .sort((a, b) => resultOf(b.kind, b.now, vOk) - resultOf(a.kind, a.now, vOk))[0];
    if (best && model.active.filter((c) => c.kind === primary).length > 1) {
      const [word, costWord] = words(best.kind, vOk);
      add("better", 58, best, plural(resultOf(best.kind, best.now, vOk), word), `Most in ${KIND_LABEL[best.kind].toLowerCase()} · ${money(costPer(best.kind, best.now, vOk), true)} ${costWord}`);
    }

    // Activity mix shift
    for (const prog of programs) {
      const before = g(prevTotal, "spend") > 0 ? g(prog.before, "spend") / g(prevTotal, "spend") : 0;
      const pts = (prog.share - before) * 100;
      if (Math.abs(pts) >= 15) add("mix", 35 + Math.abs(pts) / 2, KIND_LABEL[prog.kind], `${before * 100 < 1 ? "0%" : `${(before * 100).toFixed(0)}%`} → ${(prog.share * 100).toFixed(0)}%`, "Share of spend");
    }

    // Benchmarks the client reports use
    if (lg && has("lead_gen")) {
      const comp = div(g(lg.now, "oneClickLeads"), g(lg.now, "oneClickLeadFormOpens"));
      if (comp !== null && g(lg.now, "oneClickLeadFormOpens") >= 20 && comp * 100 < BENCH.formCompletion * 0.8)
        add("watch", 60, "Lead form completion", fmtPct(comp * 100, 1), `Benchmark ${BENCH.formCompletion}%`, "People open the form and leave. Fewer fields or a clearer offer usually help");
    }
  }
  moves.sort((a, b) => b.weight - a.weight);

  // A campaign tag opens its row in the Campaigns table.
  const showCampaign = (id: string) => {
    setOpenCampaign(id);
    requestAnimationFrame(() => document.getElementById(`campaign-row-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
  };

  // The one standout number: the main activity's result if there is one, else clicks.
  const heroKpi = kpis.length > 4 ? 4 : 2;

  // Chart metrics this account can sensibly show: its results, then the delivery basics.
  const chartMetrics = CHART_METRICS.filter((m) => m.available(total, vOk));
  const defaultMetric = PRIMARY_METRIC[primary] && chartMetrics.some((m) => m.key === PRIMARY_METRIC[primary]) ? PRIMARY_METRIC[primary] : "clicks";
  const metricKey = chartMetric && chartMetrics.some((m) => m.key === chartMetric) ? chartMetric : defaultMetric;

  return (
    <div className="space-y-6">
      {errorBanner}
      {/* Period + headline */}
      <div className="flex flex-col gap-4 md:flex-row md:items-end md:justify-between">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground tabular-nums">
            {data.period.start} → {data.period.end} · compared with {data.previousPeriod.start} → {data.previousPeriod.end}
          </p>
          <p className="font-display text-[22px] font-semibold tracking-[-0.02em] text-foreground mt-1.5 leading-snug max-w-[60ch]">
            {headline.map((part, i) =>
              part.hl ? (
                <mark key={i} className="bg-lime text-ink rounded px-1 -mx-0.5 box-decoration-clone">
                  {part.text}
                </mark>
              ) : (
                <Fragment key={i}>{part.text}</Fragment>
              ),
            )}
          </p>
        </div>
        <SegmentedControl<Period>
          size="sm"
          value={period}
          onChange={setPeriod}
          options={[
            { label: "7 days", value: "7" },
            { label: "30 days", value: "30" },
            { label: "90 days", value: "90" },
            { label: "Month to date", value: "mtd" },
          ]}
        />
      </div>

      {/* KPI strip: the main activity's result is the one ink tile */}
      {/* Columns follow the count (4–6 across on wide screens) and a short last row stretches, so no row is half empty */}
      <div className={cn("flex flex-wrap gap-3", loading && "opacity-60 transition-opacity")}>
          {kpis.map((k, i) => {
            const ink = i === heroKpi;
            return (
              <div
                key={k.label}
                className={cn(
                  "grow basis-[calc(50%-0.375rem)] md:basis-[calc(25%-0.5625rem)] rounded-xl px-4 py-3 space-y-1",
                  KPI_BASIS[kpiCols(kpis.length)],
                  ink ? "ink-tile" : "bg-card border border-border",
                )}
              >
                <p className={cn("text-[11px] font-medium", ink ? "text-white/70" : "text-muted-foreground")}>{k.label}</p>
                <p className={cn("font-display text-xl font-semibold tracking-[-0.01em] leading-tight tabular-nums", ink && "text-lime")}>{k.value}</p>
                {k.sub && <div className={cn("[&_*]:text-[11px]", ink && "[&_*]:!text-white/70")}>{k.sub}</div>}
                <div className="[&_*]:text-[11px]">
                  {/* The period is in the header, so tiles just say "vs prior" */}
                  <Delta value={k.delta} lowerIsBetter={k.lowerIsBetter} label="prior" onInk={ink} />
                </div>
              </div>
            );
          })}
      </div>

      <WhatMoved moves={moves} prevLabel={prevLabel} onOpen={showCampaign} />

      <WidgetCard title="Companies most engaged, paid" subtitle="Paid ads only · by leads and conversions, then clicks · LinkedIn hides companies under its privacy threshold">
        {companies === null ? <ListSkeleton /> : <CompanyList rows={companies} campaigns={model.camps} onOpen={showCampaign} />}
      </WidgetCard>

      <TrendChart data={data} money={money} metrics={chartMetrics} metricKey={metricKey} onMetric={setChartMetric} />

      {/* Summary by activity — one card per kind of spend, with the results it is bought for */}
      {programs.length > 0 && (
        <section className="space-y-3">
        <h3 className="font-display text-[17px] font-semibold text-foreground">By activity</h3>
        {/* Columns follow the count (4 → 2×2), and a short last row stretches, so no gaps */}
        <div className="flex flex-wrap gap-4">
          {programs.map((p) => (
            <div key={p.kind} className={cn("grow basis-full [&>*]:h-full", programs.length > 1 && "md:basis-[calc(50%-0.5rem)]", ACTIVITY_BASIS[programs.length <= 3 ? programs.length : programs.length === 4 ? 2 : 3])}>
              <ProgramCard p={p} spend={spend} vOk={vOk} money={money} />
            </div>
          ))}
        </div>
        </section>
      )}

      {data.videoAvailable && (
        <VideoFunnel camps={active} money={money} accessToken={accessToken} accountId={accountId} dateRange={dateRange} cacheKey={`${keyBase}|videos`} />
      )}

      <TopCreatives rows={topAds} money={money} primary={primary} accessToken={accessToken} accountId={accountId} brand={brand} />

      {(has("lead_gen") || g(total, "oneClickLeads") > 0 || (leads?.rows.length ?? 0) > 0) && <LeadList data={leads} />}

      <MomentumCard data={momentum} source={momentumSource} onSource={setMomentumSource} />


      <CrmInfluence
        accessToken={accessToken}
        accountId={accountId}
        dateRange={dateRange}
        campaignIds={[...active].sort((a, b) => g(b.now, "spend") - g(a.now, "spend")).map((c) => c.id)}
        periodSpend={spend}
        money={money}
        campaignTag={(id) => {
          const c = model.camps.find((x) => x.id === id);
          return c ? <CampaignTag c={c} onOpen={showCampaign} /> : <span className="text-sm">Campaign {id}</span>;
        }}
      />

      <AudienceCard seniority={seniority} jobFunction={jobFunction} titles={titles} />

      <CampaignList
        camps={model.active}
        spend={spend}
        money={money}
        vOk={vOk}
        open={openCampaign}
        onOpen={setOpenCampaign}
        creatives={creatives}
        accountId={accountId}
        prevLabel={prevLabel}
      />
    </div>
  );
}

/**
 * One activity (lead gen, video…). Ad-type chips (single image, carousel, message
 * ads…) come from the campaigns that delivered in the period; clicking one narrows
 * the card's numbers to those campaigns.
 */
// The metric's colour says which way it went; everything else stays ink.
const METRIC_TONE: Partial<Record<MoveTag, string>> = { better: "text-success", worse: "text-destructive", watch: "text-warning" };

function WhatMoved({ moves, prevLabel, onOpen }: { moves: Move[]; prevLabel: string; onOpen: (id: string) => void }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const PER_GROUP = 3;
  const groups = MOVE_GROUPS.map((grp) => ({ ...grp, items: moves.filter((m) => grp.tags.includes(m.tag)) })).filter((grp) => grp.items.length > 0);
  // Full width, one column per group, so a long list never stretches the chart next to it.
  const cols = groups.length >= 3 ? "lg:grid-cols-3" : groups.length === 2 ? "lg:grid-cols-2" : "";
  return (
    <WidgetCard title="What moved" subtitle={`Against the ${prevLabel}`}>
      {moves.length === 0 ? (
        <p className="text-sm text-muted-foreground">Steady period, no big shifts</p>
      ) : (
        <div className={cn("grid gap-x-8 gap-y-6", cols)}>
          {groups.map((grp) => {
            const all = open[grp.key];
            const extra = grp.items.length - PER_GROUP;
            return (
              <section key={grp.key} className="min-w-0">
                <h4 className="mb-1 flex items-center gap-2 text-sm font-medium">
                  <span className={cn("h-2 w-2 rounded-full", grp.dot)} />
                  {grp.label}
                  <span className="tabular-nums text-muted-foreground font-normal">{grp.items.length}</span>
                </h4>
                <ul className="divide-y divide-border/60">
                  {(all ? grp.items : grp.items.slice(0, PER_GROUP)).map((m, i) => (
                    <li key={i} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 py-2">
                      <div className="min-w-0">
                        {typeof m.subject === "string" ? (
                          <p className="h-6 truncate text-sm font-medium leading-6">{m.subject}</p>
                        ) : (
                          <CampaignTag c={m.subject} onOpen={onOpen} />
                        )}
                        <p className="mt-0.5 text-xs leading-5 text-muted-foreground line-clamp-2" title={m.hint ? `${m.detail}. ${m.hint}` : m.detail}>
                          {m.detail}
                          {m.hint && <span className="text-muted-foreground/80"> · {m.hint}</span>}
                        </p>
                      </div>
                      <span className={cn("text-sm font-semibold leading-6 tabular-nums whitespace-nowrap", METRIC_TONE[m.tag] ?? "text-foreground")}>
                        {m.metric}
                      </span>
                    </li>
                  ))}
                </ul>
                {extra > 0 && (
                  <button onClick={() => setOpen((o) => ({ ...o, [grp.key]: !all }))} className="mt-1 text-xs text-primary hover:underline">
                    {all ? "Show fewer" : `Show ${extra} more`}
                  </button>
                )}
              </section>
            );
          })}
        </div>
      )}
    </WidgetCard>
  );
}

// KPI tiles on wide screens: the column count (4–6) that leaves the fewest gaps, wider on ties.
const kpiCols = (n: number) =>
  n <= 6 ? Math.max(n, 1) : [6, 5, 4].reduce((best, c) => ((c - (n % c)) % c < (best - (n % best)) % best ? c : best), 6);
const KPI_BASIS: Record<number, string> = {
  1: "xl:basis-full",
  2: "xl:basis-[calc(50%-0.375rem)]",
  3: "xl:basis-[calc(33.333%-0.5rem)]",
  4: "xl:basis-[calc(25%-0.5625rem)]",
  5: "xl:basis-[calc(20%-0.6rem)]",
  6: "xl:basis-[calc(16.666%-0.625rem)]",
};

const ACTIVITY_BASIS: Record<number, string> = {
  1: "xl:basis-full",
  2: "xl:basis-[calc(50%-0.5rem)]",
  3: "xl:basis-[calc(33.333%-0.7rem)]",
};

function ProgramCard({
  p,
  spend,
  vOk,
  money,
}: {
  p: { kind: Kind; share: number; campaigns: { format?: string | null; type?: string | null; now: M }[] };
  spend: number;
  vOk: boolean;
  money: Money;
}) {
  const [adType, setAdType] = useState<string | null>(null);
  const live = p.campaigns.filter((c) => g(c.now, "impressions") > 0 || g(c.now, "spend") > 0);
  const typeOf = (c: { format?: string | null; type?: string | null }) => adTypeOf({ format: c.format ?? "", type: c.type ?? "" });
  const types = [...live.reduce((acc, c) => acc.set(typeOf(c), (acc.get(typeOf(c)) ?? 0) + g(c.now, "spend")), new Map<string, number>())]
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => t);
  const shown = adType ? live.filter((c) => typeOf(c) === adType) : live;
  const m = sum(shown.map((c) => c.now));
  const [word, costWord] = words(p.kind, vOk);
  const share = spend > 0 ? g(m, "spend") / spend : 0;
  return (
    <WidgetCard title={KIND_LABEL[p.kind]} subtitle={`${Math.round((adType ? share : p.share) * 100)}% of spend · ${plural(shown.length, "campaign")}`}>
      {types.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-4 -mt-1">
          {types.length > 1 && (
            <button
              type="button"
              onClick={() => setAdType(null)}
              className={cn(
                "rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors",
                adType === null ? "border-primary/40 bg-primary/[0.08] text-primary" : "border-border/70 text-muted-foreground hover:text-foreground",
              )}
            >
              All
            </button>
          )}
          {types.map((t) => {
            const n = live.filter((c) => typeOf(c) === t).length;
            const on = adType === t || types.length === 1;
            return (
              <button
                key={t}
                type="button"
                disabled={types.length === 1}
                onClick={() => setAdType(adType === t ? null : t)}
                title={`${plural(n, "campaign")}${t === "Single image / document" ? " · LinkedIn reports single image and document campaigns under one format" : ""}`}
                className={cn(
                  "rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors disabled:cursor-default",
                  on ? "border-primary/40 bg-primary/[0.08] text-primary" : "border-border/70 text-muted-foreground hover:text-foreground",
                )}
              >
                {t} <span className="tabular-nums opacity-70">{n}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className="grid grid-cols-3 gap-3">
        <Stat label="Spend" value={money(g(m, "spend"))} />
        <Stat label={`${word[0].toUpperCase()}${word.slice(1)}s`} value={fmtInt(resultOf(p.kind, m, vOk))} />
        <Stat label={costWord} value={money(costPer(p.kind, m, vOk), true)} />
      </div>
      <div className="mt-4 pt-3 border-t border-border/60 space-y-1.5 text-sm">
        <ProgramRows kind={p.kind} m={m} vOk={vOk} money={money} />
      </div>
    </WidgetCard>
  );
}

function ProgramRows({ kind, m, vOk, money }: { kind: Kind; m: M; vOk: boolean; money: Money }) {
  const pct = (a: number, b: number, d = 2) => fmtPct(b > 0 ? (a / b) * 100 : null, d);
  const ctr = div(g(m, "clicks"), g(m, "impressions"));
  const ctrRow = (bench: number) => (
    <Row label="CTR" value={fmtPct(ctr === null ? null : ctr * 100)}>
      <Benchmark value={ctr === null ? null : ctr * 100} bench={bench} />
    </Row>
  );
  switch (kind) {
    case "lead_gen": {
      const completion = div(g(m, "oneClickLeads"), g(m, "oneClickLeadFormOpens"));
      return (
        <>
          {ctrRow(BENCH.bannerCtr)}
          <Row label="Form opens" value={fmtInt(g(m, "oneClickLeadFormOpens"))} />
          <Row label="Form completion" value={fmtPct(completion === null ? null : completion * 100, 1)}>
            <Benchmark value={completion === null ? null : completion * 100} bench={BENCH.formCompletion} />
          </Row>
        </>
      );
    }
    case "inmail":
      return vOk ? (
        <>
          <Row label="Sends" value={fmtInt(g(m, "sends"))} />
          <Row label="Open rate" value={pct(g(m, "opens"), g(m, "sends"), 1)} />
          <Row label="Clicks" value={fmtInt(g(m, "clicks"))} />
          <Row label="Click rate (of opens)" value={pct(g(m, "clicks"), g(m, "opens"), 1)} />
        </>
      ) : (
        <>
          <Row label="Clicks" value={fmtInt(g(m, "clicks"))} />
          <p className="text-xs text-muted-foreground">LinkedIn did not return sends and opens for this period</p>
        </>
      );
    case "video":
      return vOk ? (
        <>
          <Row label="View rate" value={pct(g(m, "videoViews"), g(m, "impressions"), 1)} />
          <Row label="Completions" value={fmtInt(g(m, "videoCompletions"))} />
          <Row label="Completion rate" value={pct(g(m, "videoCompletions"), g(m, "videoStarts") || g(m, "videoViews"), 1)} />
        </>
      ) : (
        <p className="text-xs text-muted-foreground">LinkedIn did not return video views for this period, so this card counts clicks</p>
      );
    case "conversions":
      return (
        <>
          {ctrRow(BENCH.bannerCtr)}
          <Row label="Clicks" value={fmtInt(g(m, "clicks"))} />
          <Row label="Conversion rate" value={pct(g(m, "externalWebsiteConversions"), g(m, "clicks"), 1)} />
        </>
      );
    case "tl":
      return (
        <>
          {ctrRow(BENCH.tlCtr)}
          <Row label="Engagements" value={fmtInt(g(m, "totalEngagements"))} />
          <Row label="Engagement rate" value={pct(g(m, "totalEngagements"), g(m, "impressions"))} />
        </>
      );
    case "engagement":
    case "event":
      return (
        <>
          {ctrRow(BENCH.bannerCtr)}
          <Row label="Engagement rate" value={pct(g(m, "totalEngagements"), g(m, "impressions"))} />
          {kind === "event" && <Row label="Engagements" value={fmtInt(g(m, "totalEngagements"))} />}
        </>
      );
    case "awareness":
      return (
        <>
          <Row label="Impressions" value={fmtInt(g(m, "impressions"))} />
          {ctrRow(BENCH.bannerCtr)}
          <Row label="Engagements" value={fmtInt(g(m, "totalEngagements"))} />
        </>
      );
    default:
      return (
        <>
          {ctrRow(BENCH.bannerCtr)}
          <Row label="Landing page clicks" value={fmtInt(g(m, "landingPageClicks"))} />
          <Row label="CPM" value={money(div(g(m, "spend") * 1000, g(m, "impressions")), true)} />
        </>
      );
  }
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-muted-foreground truncate">{label}</p>
      <p className="text-base font-semibold tabular-nums truncate">{value}</p>
    </div>
  );
}

function Row({ label, value, children }: { label: string; value: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="flex items-center gap-2 tabular-nums">
        {children}
        <span className="font-medium">{value}</span>
      </span>
    </div>
  );
}

type Money = (n: number | null, exact?: boolean) => string;

interface ChartMetric {
  key: string;
  label: string;
  /** Bar value for a bucket of daily metrics. */
  value: (m: M) => number | null;
  format: "int" | "money" | "pct";
  /** Optional cost line: [label, value]. */
  cost?: [string, (m: M) => number | null];
  available: (total: M, videoOk: boolean) => boolean;
}

const perResult = (k: string, mult = 1) => (m: M) => {
  const c = div(g(m, "spend"), g(m, k));
  return c === null ? null : c * mult;
};
const CHART_METRICS: ChartMetric[] = [
  { key: "leads", label: "Leads", value: (m) => g(m, "oneClickLeads"), format: "int", cost: ["CPL", perResult("oneClickLeads")], available: (t) => g(t, "oneClickLeads") + g(t, "oneClickLeadFormOpens") > 0 },
  { key: "views", label: "Video views", value: (m) => g(m, "videoViews"), format: "int", cost: ["CPV", perResult("videoViews")], available: (t, v) => v && g(t, "videoViews") > 0 },
  { key: "conversions", label: "Conversions", value: (m) => g(m, "externalWebsiteConversions"), format: "int", cost: ["CPA", perResult("externalWebsiteConversions")], available: (t) => g(t, "externalWebsiteConversions") > 0 },
  { key: "opens", label: "InMail opens", value: (m) => g(m, "opens"), format: "int", cost: ["Cost per open", perResult("opens")], available: (t, v) => v && g(t, "opens") > 0 },
  { key: "engagements", label: "Engagements", value: (m) => g(m, "totalEngagements"), format: "int", cost: ["CPE", perResult("totalEngagements")], available: (t) => g(t, "totalEngagements") > 0 },
  { key: "clicks", label: "Clicks", value: (m) => g(m, "clicks"), format: "int", cost: ["CPC", perResult("clicks")], available: () => true },
  { key: "ctr", label: "CTR", value: (m) => { const c = div(g(m, "clicks"), g(m, "impressions")); return c === null ? null : c * 100; }, format: "pct", available: () => true },
  { key: "impressions", label: "Impressions", value: (m) => g(m, "impressions"), format: "int", cost: ["CPM", perResult("impressions", 1000)], available: () => true },
  { key: "spend", label: "Spend", value: (m) => g(m, "spend"), format: "money", available: () => true },
];
// The chart opens on what the account's biggest activity is bought for.
const PRIMARY_METRIC: Partial<Record<Kind, string>> = {
  lead_gen: "leads", video: "views", conversions: "conversions", inmail: "opens",
  engagement: "engagements", tl: "clicks", event: "clicks", awareness: "impressions", traffic: "clicks",
};

function TrendChart({
  data,
  money,
  metrics,
  metricKey,
  onMetric,
}: {
  data: OverviewData;
  money: Money;
  metrics: ChartMetric[];
  metricKey: string;
  onMetric: (key: string) => void;
}) {
  const metric = metrics.find((m) => m.key === metricKey) ?? metrics[0];
  const fmt = (v: number) => (metric.format === "money" ? money(v) : metric.format === "pct" ? fmtPct(v) : fmtInt(v));
  // Daily up to two weeks, weekly (Monday start) beyond that.
  const points = useMemo(() => {
    const weekly = data.period.days > 14;
    const buckets = new Map<string, M>();
    for (const d of data.daily) {
      let key = d.date;
      if (weekly) {
        const dt = new Date(`${d.date}T00:00:00Z`);
        dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7));
        key = dt.toISOString().slice(0, 10);
      }
      const b = buckets.get(key) ?? {};
      for (const [k, v] of Object.entries(d)) if (typeof v === "number") b[k] = (b[k] ?? 0) + v;
      buckets.set(key, b);
    }
    return [...buckets.entries()].map(([date, m]) => {
      const c = metric.cost?.[1](m) ?? null;
      return { date: date.slice(5), value: metric.value(m), cost: c === null ? null : Number(c.toFixed(2)) };
    });
  }, [data, metric]);

  return (
    <WidgetCard
      title={metric.cost ? `${metric.label} and ${metric.cost[0]}` : metric.label}
      subtitle={data.period.days > 14 ? "By week" : "By day"}
      toolbar={
        <div className="flex items-center gap-3">
          <ChartLegend
            items={[
              { label: metric.label, color: "hsl(var(--brand))" },
              ...(metric.cost ? [{ label: metric.cost[0], color: "hsl(var(--muted-foreground))" }] : []),
            ]}
          />
          <Select value={metric.key} onValueChange={onMetric}>
            <SelectTrigger className="h-8 w-[150px] text-xs" aria-label="Chart metric">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {metrics.map((m) => (
                <SelectItem key={m.key} value={m.key} className="text-xs">
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      }
    >
      {points.length === 0 ? (
        <p className="text-sm text-muted-foreground py-12 text-center">No delivery in this period</p>
      ) : (
        <div className="h-64">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={points} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
              <CartesianGrid vertical={false} stroke="hsl(var(--border))" strokeOpacity={0.6} />
              <XAxis dataKey="date" tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} />
              <YAxis yAxisId="r" tickLine={false} axisLine={false} width={48} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} tickFormatter={(v) => fmt(v)} />
              {metric.cost && (
                <YAxis yAxisId="c" orientation="right" tickLine={false} axisLine={false} width={48} tick={{ fontSize: 11, fill: "hsl(var(--muted-foreground))" }} tickFormatter={(v) => money(v)} />
              )}
              <Tooltip
                contentStyle={{ fontSize: 12, borderRadius: 8, border: "1px solid hsl(var(--border))", background: "hsl(var(--card))" }}
                formatter={(v: number, name: string) => (name === "cost" ? [money(v, true), metric.cost?.[0] ?? ""] : [fmt(v), metric.label])}
              />
              <Bar yAxisId="r" dataKey="value" fill="hsl(var(--brand))" radius={[4, 4, 0, 0]} maxBarSize={36} />
              {metric.cost && (
                <Line yAxisId="c" dataKey="cost" stroke="hsl(var(--muted-foreground))" strokeWidth={1.5} dot={false} connectNulls type="monotone" />
              )}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      )}
    </WidgetCard>
  );
}

/**
 * Video: headline numbers, a horizontal funnel and a per-campaign table. LinkedIn
 * loses most viewers before 25%, so bars use a square-root scale to keep the later
 * steps visible; the labels carry the exact shares.
 */
interface VideoRow {
  name: string;
  ads: number;
  campaigns: string[];
  impressions: number;
  spend: number;
  starts: number;
  views: number;
  q1: number;
  q2: number;
  q3: number;
  completions: number;
}

function VideoFunnel({
  camps,
  money,
  accessToken,
  accountId,
  dateRange,
  cacheKey,
}: {
  camps: (CampaignRef & { now: M })[];
  money: Money;
  accessToken: string;
  accountId: string;
  dateRange: { start: string; end: string };
  cacheKey: string;
}) {
  // Per-video breakdown (aggregated by video name), loaded separately from the funnel totals.
  const [videos, setVideos] = useState<VideoRow[] | null | "error">(null);
  const { start, end } = dateRange;
  useEffect(() => {
    let cancelled = false;
    setVideos(null);
    cached(cacheKey, () =>
      edge<{ videos?: VideoRow[] }>("get_overview_videos", accessToken, { accountId, dateRange: { start, end } }).then((d) => d.videos ?? []),
    )
      .then((v) => !cancelled && setVideos(v))
      .catch(() => !cancelled && setVideos("error"));
    return () => {
      cancelled = true;
    };
  }, [cacheKey, accessToken, accountId, start, end]);

  const vids = camps.filter((c) => g(c.now, "videoStarts") + g(c.now, "videoViews") > 0);
  const m = sum(vids.map((c) => c.now));
  const starts = g(m, "videoStarts") || g(m, "videoViews");
  if (starts === 0) return null;
  const views = g(m, "videoViews");
  const steps = [
    { label: "Started", n: starts },
    { label: "Viewed 2s+", n: views },
    { label: "25% watched", n: g(m, "videoFirstQuartileCompletions") },
    { label: "50% watched", n: g(m, "videoMidpointCompletions") },
    { label: "75% watched", n: g(m, "videoThirdQuartileCompletions") },
    { label: "Completed", n: g(m, "videoCompletions") },
  ].filter((st, i) => i === 0 || st.n > 0 || st.label !== "Viewed 2s+");
  const pct = (a: number, b: number) => (b > 0 ? (a / b) * 100 : null);
  // The moment: the step where the largest share of the previous step leaves.
  const drops = steps.map((st, i) => (i === 0 || !steps[i - 1].n ? -1 : 1 - st.n / steps[i - 1].n));
  const worst = drops.indexOf(Math.max(...drops));
  return (
    <WidgetCard
      title="Video"
      subtitle={
        Array.isArray(videos) && videos.length > 0
          ? `${plural(videos.length, "video")} across ${plural(vids.length, "campaign")} in this period`
          : `${plural(vids.length, "campaign")} with video in this period`
      }
    >
      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="space-y-4">
          <div>
            <p className="text-xs text-muted-foreground">Video views</p>
            <p className="font-display text-3xl font-semibold tabular-nums leading-tight">{fmtInt(views)}</p>
          </div>
          <dl className="grid grid-cols-3 gap-4">
            {[
              { label: "Cost per view", value: money(div(g(m, "spend"), views), true) },
              { label: "View rate", value: fmtPct(pct(views, g(m, "impressions")), 1), hint: "Views ÷ impressions" },
              { label: "Completed", value: fmtPct(pct(g(m, "videoCompletions"), starts), 1), hint: "Completed ÷ started" },
            ].map((k) => (
              <div key={k.label} title={k.hint}>
                <dt className="text-xs text-muted-foreground">{k.label}</dt>
                <dd className="text-base font-semibold tabular-nums">{k.value}</dd>
              </div>
            ))}
          </dl>
          {worst > 0 && (
            <p className="max-w-[40ch] text-sm leading-6 text-muted-foreground">
              Most viewers leave between <span className="text-foreground">{steps[worst - 1].label}</span> and{" "}
              <span className="text-foreground">{steps[worst].label}</span>, a{" "}
              <span className="font-semibold text-foreground tabular-nums">{(drops[worst] * 100).toFixed(1)}%</span> drop
            </p>
          )}
        </div>
        <ol className="space-y-2" aria-label="Video funnel">
          {steps.map((st, i) => {
            const prev = i > 0 ? steps[i - 1].n : null;
            const width = Math.max(Math.sqrt(st.n / starts) * 100, st.n > 0 ? 2 : 0);
            const kept = prev ? pct(st.n, prev) : null;
            const isWorst = i === worst;
            return (
              <li key={st.label} className="grid grid-cols-[96px_minmax(0,1fr)_144px] items-center gap-3 text-sm">
                <span className={cn("truncate", isWorst ? "text-foreground" : "text-muted-foreground")}>{st.label}</span>
                <span className="h-5 rounded bg-muted/60 overflow-hidden">
                  <span
                    className={cn("block h-full rounded", isWorst ? "" : "bg-foreground/20")}
                    style={{ width: `${width}%`, ...(isWorst ? { background: "hsl(var(--chart-2))" } : {}) }}
                  />
                </span>
                <span className="text-right tabular-nums whitespace-nowrap">
                  <span className="font-medium">{fmtInt(st.n)}</span>
                  <span className={cn("ml-2 text-xs", isWorst ? "text-foreground" : "text-muted-foreground")}>
                    {kept === null ? "of starts" : `${kept.toFixed(1)}% kept`}
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
      </div>
      {videos === null ? (
        <div className="mt-6"><ListSkeleton /></div>
      ) : videos === "error" ? (
        <p className="mt-6 text-sm text-muted-foreground">The per-video breakdown did not load</p>
      ) : videos.length > 1 ? (
        <div className="mt-6 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-xs text-muted-foreground border-y border-border/60">
                <th className="text-left font-normal py-2 pr-3">Video</th>
                <th className="text-right font-normal px-3 py-2">Views</th>
                <th className="text-right font-normal px-3 py-2">View rate</th>
                <th className="text-right font-normal px-3 py-2">Reached 50%</th>
                <th className="text-right font-normal px-3 py-2">Completed</th>
                <th className="text-right font-normal pl-3 py-2">Cost per view</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60">
              {videos.map((v) => {
                const st = v.starts || v.views;
                return (
                  <tr key={v.name}>
                    <td className="py-2 pr-3 max-w-0 w-[40%]">
                      <p className="truncate font-medium" title={v.name}>{v.name}</p>
                      <p className="truncate text-xs text-muted-foreground" title={v.campaigns.join(", ")}>
                        {v.campaigns.length > 0 ? `${plural(v.campaigns.length, "campaign")} · ${v.campaigns.join(", ")}` : plural(v.ads, "ad")}
                      </p>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtInt(v.views)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtPct(pct(v.views, v.impressions), 1)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtPct(pct(v.q2, st), 1)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{fmtPct(pct(v.completions, st), 1)}</td>
                    <td className="pl-3 py-2 text-right tabular-nums">{money(div(v.spend, v.views), true)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </WidgetCard>
  );
}

type PreviewItem = { url?: string; html?: string };

/** LinkedIn-rendered preview of the ad itself, falling back to the stored image. */
/**
 * LinkedIn's preview API refuses some formats (lead gen ads return 422 "Unsupported
 * Creative Type"), so those are rebuilt from the ad's own copy and image in the
 * shape of a sponsored post. Labelled as rebuilt, so nobody mistakes it for LinkedIn's render.
 */
function AdMock({ row, brand }: { row: CreativeRow; brand: { name: string; logoUrl?: string | null } | null }) {
  const [logoFailed, setLogoFailed] = useState(false);
  const name = brand?.name ?? "Sponsored";
  return (
    <div className="h-[440px] flex flex-col bg-card text-[13px] leading-5">
      <div className="flex items-center gap-2 px-3 pt-3">
        {brand?.logoUrl && !logoFailed ? (
          <img src={brand.logoUrl} alt="" onError={() => setLogoFailed(true)} className="h-8 w-8 rounded border border-border/60 object-contain bg-card" />
        ) : (
          <span className="h-8 w-8 rounded bg-muted flex items-center justify-center text-xs font-medium text-muted-foreground">{name.slice(0, 2).toUpperCase()}</span>
        )}
        <div className="min-w-0">
          <p className="truncate text-xs font-semibold text-foreground">{name}</p>
          <p className="text-[11px] text-muted-foreground">Promoted</p>
        </div>
      </div>
      {row.copy?.introText && <p className="px-3 pt-2 line-clamp-3 whitespace-pre-line text-foreground">{row.copy.introText}</p>}
      <div className="mt-2 min-h-0 flex-1 bg-muted/50">
        {row.imageUrl ? (
          <img src={row.imageUrl} alt="" loading="lazy" className="h-full w-full object-cover" />
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">No image on this ad</div>
        )}
      </div>
      <div className="flex items-center gap-3 border-t border-border/60 px-3 py-2.5">
        <p className="min-w-0 flex-1 line-clamp-2 text-xs font-semibold text-foreground">{row.copy?.headline || row.creativeName}</p>
        {row.copy?.cta && (
          <span className="shrink-0 rounded-full border border-primary/60 px-3 py-1 text-xs font-semibold text-primary">{row.copy.cta}</span>
        )}
      </div>
      <p className="px-3 pb-2 text-[11px] text-muted-foreground" title="LinkedIn does not render previews for lead gen ads, so this is built from the ad's text and image">
        Rebuilt from the ad's content
      </p>
    </div>
  );
}

function AdPreview({
  accessToken,
  accountId,
  row,
  brand = null,
}: {
  accessToken: string | null;
  accountId: string | null;
  row: CreativeRow;
  brand?: { name: string; logoUrl?: string | null } | null;
}) {
  const [preview, setPreview] = useState<PreviewItem | null | undefined>(row.preview);
  useEffect(() => {
    if (row.preview !== undefined) {
      setPreview(row.preview);
      return;
    }
    if (!accessToken || !accountId || !row.creativeId) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    cached(`preview|${accountId}|${row.creativeId}`, () =>
      edge<{ previews?: PreviewItem[] }>("get_ad_preview", accessToken, { accountId, creativeId: row.creativeId }).then(
        (d) => d.previews?.find((p) => p.url || p.html) ?? null,
      ),
    )
      .then((p) => !cancelled && setPreview(p))
      .catch(() => !cancelled && setPreview(null));
    return () => {
      cancelled = true;
    };
  }, [accessToken, accountId, row.creativeId, row.preview]);

  if (preview === undefined) return <Skeleton className="h-[440px] w-full rounded-none" />;
  if (preview === null && (row.imageUrl || row.copy?.introText)) return <AdMock row={row} brand={brand} />;
  if (preview === null)
    return (
      <div className="h-[440px] flex flex-col items-center justify-center gap-3 bg-muted/40 p-6 text-center">
        <CreativeThumbnail imageUrl={row.imageUrl} creativeName={row.creativeName} size={96} />
        <p className="text-xs text-muted-foreground">LinkedIn did not return a preview for this ad</p>
      </div>
    );
  return <ScaledPreview preview={preview} title={row.creativeName} />;
}

// LinkedIn renders previews at feed width (~552px). Drawn at that size and scaled down
// to the card, the whole ad shows without a scrollbar inside the card.
const PREVIEW_W = 552;
const PREVIEW_H = 860;
function ScaledPreview({ preview, title }: { preview: PreviewItem; title: string }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  const scale = w ? Math.min(w / PREVIEW_W, 1) : 0;
  return (
    <div ref={setEl} className="relative w-full overflow-hidden bg-card" style={{ height: scale ? PREVIEW_H * scale : 440 }}>
      {scale > 0 && (
        <iframe
          {...(preview.url ? { src: preview.url } : { srcDoc: preview.html })}
          title={title}
          loading="lazy"
          scrolling="no"
          className="absolute left-0 top-0 border-0 bg-card origin-top-left"
          style={{ width: PREVIEW_W, height: PREVIEW_H, transform: `scale(${scale})`, left: Math.max((w - PREVIEW_W * scale) / 2, 0) }}
        />
      )}
    </div>
  );
}

/**
 * One row per post. Promoting the same post in several campaigns (typical for
 * thought-leadership ads) creates a creative per campaign, each with its own id,
 * so the raw report counts one post several times. Rows that share a post
 * reference, or the same ad text, are summed; the preview uses the biggest copy.
 */
function mergeSamePost(rows: CreativeRow[]): CreativeRow[] {
  const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
  const parent = rows.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const firstBy = new Map<string, number>();
  rows.forEach((r, i) => {
    const keys = [r.reference && `ref:${r.reference}`, !r.placeholderName && r.creativeName && `txt:${norm(r.creativeName)}`];
    for (const k of keys) {
      if (!k) continue;
      const j = firstBy.get(k);
      if (j === undefined) firstBy.set(k, i);
      else parent[find(i)] = find(j);
    }
  });
  const groups = new Map<number, CreativeRow[]>();
  rows.forEach((r, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(r);
  });
  return [...groups.values()].map((g) => {
    const lead = [...g].sort((a, b) => b.spend - a.spend || b.impressions - a.impressions)[0];
    return {
      ...lead,
      imageUrl: lead.imageUrl ?? g.find((r) => r.imageUrl)?.imageUrl,
      impressions: g.reduce((s, r) => s + r.impressions, 0),
      clicks: g.reduce((s, r) => s + r.clicks, 0),
      spend: g.reduce((s, r) => s + r.spend, 0),
      results: g.reduce((s, r) => s + r.results, 0),
      campaigns: [...new Set(g.map((r) => r.campaignName).filter(Boolean))],
    };
  });
}

function TopCreatives({
  rows,
  money,
  primary,
  accessToken,
  accountId,
  brand,
}: {
  rows: CreativeRow[] | null;
  money: Money;
  primary: Kind;
  accessToken: string | null;
  accountId: string | null;
  brand: { name: string; logoUrl?: string | null } | null;
}) {
  const resultWord = primary === "lead_gen" ? "leads" : primary === "conversions" ? "conversions" : null;
  const anyResults = (rows ?? []).some((r) => r.results > 0);
  const top = useMemo(
    () =>
      mergeSamePost(rows ?? [])
        .filter((r) => r.impressions >= 200)
        .sort((a, b) => b.results - a.results || b.clicks / b.impressions - a.clicks / a.impressions)
        .slice(0, 6),
    [rows],
  );
  return (
    <WidgetCard
      title="Top ads"
      subtitle={`${anyResults ? "Ranked by leads and conversions, then CTR" : "Ranked by CTR"} · the same post across campaigns counts once`}
    >
      {rows === null ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {[...Array(3)].map((_, i) => (
            <Skeleton key={i} className="h-[520px] rounded-lg" />
          ))}
        </div>
      ) : top.length === 0 ? (
        <p className="text-sm text-muted-foreground">No ads with enough impressions yet</p>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {top.map((r, i) => (
            <article key={r.creativeId} className="rounded-lg border border-border/70 overflow-hidden flex flex-col">
              <AdPreview accessToken={accessToken} accountId={accountId} row={r} brand={brand} />
              <div className="border-t border-border/60 px-4 py-3 space-y-2">
                <div className="flex items-baseline gap-2 min-w-0">
                  <span className="text-xs text-muted-foreground tabular-nums">#{i + 1}</span>
                  <p className="text-sm font-medium truncate" title={r.creativeName}>{r.creativeName}</p>
                </div>
                <p className="text-xs text-muted-foreground truncate" title={(r.campaigns ?? [r.campaignName]).join("\n")}>
                  {(r.campaigns?.length ?? 1) > 1 ? `Ran in ${r.campaigns!.length} campaigns` : r.campaignName}
                </p>
                <div className="grid grid-cols-3 gap-2 pt-1">
                  <Stat label="CTR" value={fmtPct((r.clicks / r.impressions) * 100)} />
                  <Stat label={resultWord ? resultWord[0].toUpperCase() + resultWord.slice(1) : "Clicks"} value={fmtInt(resultWord ? r.results : r.clicks)} />
                  <Stat label="Spend" value={money(r.spend)} />
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </WidgetCard>
  );
}

const leadTitle = (l: LeadRow) =>
  l.answers?.find((a) => a.predefinedField === "JOB_TITLE" || /job title|^title$/i.test(a.label))?.value || "";

function LeadList({ data }: { data: { rows: LeadRow[]; total: number } | null }) {
  const [all, setAll] = useState(false);
  const rows = useMemo(() => [...(data?.rows ?? [])].sort((a, b) => b.submittedAt - a.submittedAt), [data]);
  const shown = all ? rows : rows.slice(0, 10);
  return (
    <WidgetCard
      noPadding
      title="Leads"
      subtitle={data ? `${plural(rows.length, "lead")} from lead gen forms in this period` : "From lead gen forms in this period"}
    >
      {data === null ? (
        <div className="px-5 pb-5"><ListSkeleton /></div>
      ) : rows.length === 0 ? (
        <p className="px-5 pb-5 text-sm text-muted-foreground">No form submissions in this period</p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground border-y border-border/60">
                  <th className="text-left font-normal px-5 py-2">Name</th>
                  <th className="text-left font-normal px-3 py-2">Title</th>
                  <th className="text-left font-normal px-3 py-2">Company</th>
                  <th className="text-left font-normal px-3 py-2">Campaign</th>
                  <th className="text-right font-normal px-5 py-2">Date</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {shown.map((l) => (
                  <tr key={l.leadUrn}>
                    <td className="px-5 py-2.5">
                      <p className="font-medium">{`${l.firstName} ${l.lastName}`.trim() || "—"}</p>
                      {l.email && <p className="text-xs text-muted-foreground">{l.email}</p>}
                    </td>
                    <td className="px-3 py-2.5 max-w-[220px] truncate" title={leadTitle(l)}>{leadTitle(l) || "—"}</td>
                    <td className="px-3 py-2.5 max-w-[200px] truncate" title={l.company}>{l.company || "—"}</td>
                    <td className="px-3 py-2.5 max-w-[260px] truncate text-muted-foreground" title={l.campaignName}>{l.campaignName || "—"}</td>
                    <td className="px-5 py-2.5 text-right tabular-nums text-muted-foreground whitespace-nowrap">
                      {new Date(l.submittedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > 10 && (
            <div className="px-5 py-3 border-t border-border/60">
              <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setAll(!all)}>
                {all ? "Show fewer" : `Show all ${rows.length}`}
              </Button>
            </div>
          )}
          {data.total >= 100 && rows.length >= 90 && (
            <p className="px-5 pb-3 text-xs text-muted-foreground">Showing the latest {rows.length}. The full list is in Lead Records.</p>
          )}
        </>
      )}
    </WidgetCard>
  );
}

function CompanyLogo({ row, size = "md" }: { row: { name: string; website: string | null; logoUrl: string | null }; size?: "sm" | "md" }) {
  const box = size === "sm" ? "h-7 w-7" : "h-9 w-9";
  const domain = (() => {
    try {
      return row.website ? new URL(row.website.startsWith("http") ? row.website : `https://${row.website}`).hostname : null;
    } catch {
      return null;
    }
  })();
  const sources = [row.logoUrl, domain && `https://www.google.com/s2/favicons?domain=${domain}&sz=64`].filter(Boolean) as string[];
  const [i, setI] = useState(0);
  if (i >= sources.length)
    return (
      <span className={cn(box, "rounded-md bg-muted flex items-center justify-center text-[11px] font-medium text-muted-foreground shrink-0")}>
        {row.name.slice(0, 2).toUpperCase()}
      </span>
    );
  return (
    <img
      src={sources[i]}
      alt=""
      loading="lazy"
      onError={() => setI((n) => n + 1)}
      className={cn(box, "rounded-md border border-border/60 bg-card object-contain shrink-0")}
    />
  );
}

const LEVEL_LABEL: Record<string, string> = { VERY_HIGH: "Very high", HIGH: "High", MEDIUM: "Medium", LOW: "Low", VERY_LOW: "Very low" };
const LEVEL_DOTS: Record<string, number> = { VERY_LOW: 1, LOW: 2, MEDIUM: 3, HIGH: 4, VERY_HIGH: 5 };

// Each momentum state has one colour, used by the bar, the tabs and the row arrows.
const MOMENTUM_META: Record<Momentum, { label: string; color: string; text: string; hint: string }> = {
  warming: { label: "Warming up", color: "hsl(var(--success))", text: "text-success", hint: "Engaging at least 1.5× faster than in the 60 days before" },
  new: { label: "Newly engaged", color: "hsl(var(--primary))", text: "text-primary", hint: "First engagement in the last 30 days" },
  steady: { label: "Steady", color: "hsl(var(--muted-foreground) / 0.35)", text: "text-muted-foreground", hint: "Engaging at about the same pace" },
  cooling: { label: "Cooling down", color: "hsl(var(--warning))", text: "text-warning", hint: "Engaging at least 1.5× slower than in the 60 days before" },
};
const MOMENTUM_ORDER: Momentum[] = ["warming", "new", "steady", "cooling"];
const SOURCE_LABEL: Record<EngagementSource, string> = { both: "paid and organic", paid: "paid ads only", organic: "organic posts only" };

/** LinkedIn's engagement level as a 5-step meter. */
function LevelMeter({ level }: { level: string }) {
  const n = LEVEL_DOTS[level] ?? 0;
  if (!n) return null;
  return (
    <span className="inline-flex items-center gap-1.5" title={`${LEVEL_LABEL[level]} engagement level`}>
      <span className="inline-flex gap-[3px]" aria-hidden>
        {[1, 2, 3, 4, 5].map((i) => (
          <span key={i} className={cn("h-1.5 w-1.5 rounded-full", i <= n ? "bg-foreground/70" : "bg-foreground/15")} />
        ))}
      </span>
      <span className="sr-only">{LEVEL_LABEL[level]} engagement level</span>
    </span>
  );
}

function MomentumCard({
  data,
  source,
  onSource,
}: {
  data: MoversResult | null | "error";
  source: EngagementSource;
  onSource: (s: EngagementSource) => void;
}) {
  const [dmOnly, setDmOnly] = useState(false);
  const [showRule, setShowRule] = useState(false);

  const toolbar = (
    <div className="flex flex-wrap items-center gap-2">
      {data && data !== "error" && data.dmCompanies > 0 && (
        <button
          onClick={() => setDmOnly(!dmOnly)}
          aria-pressed={dmOnly}
          className={cn(
            "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
            dmOnly ? "border-transparent bg-ink text-white" : "border-border text-muted-foreground hover:text-foreground",
          )}
        >
          Decision makers only
        </button>
      )}
      <SegmentedControl<EngagementSource>
        size="sm"
        value={source}
        onChange={onSource}
        options={[
          { label: "Both", value: "both" },
          { label: "Paid", value: "paid" },
          { label: "Organic", value: "organic" },
        ]}
      />
    </div>
  );
  const subtitle = `Companies leaning in or drifting away · last 30 days against the 60 before · ${SOURCE_LABEL[source]}`;

  if (data === null || data === "error")
    return (
      <WidgetCard title="Account momentum" subtitle={subtitle} toolbar={toolbar}>
        {data === null ? (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">Reading company engagement from LinkedIn, usually 10 to 20 seconds</p>
            <div className="grid gap-6 md:grid-cols-3">
              {[0, 1, 2].map((i) => <ListSkeleton key={i} />)}
            </div>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Account momentum did not load. LinkedIn's company engagement data may not be available for this account.</p>
        )}
      </WidgetCard>
    );

  return (
    <WidgetCard title="Account momentum" subtitle={subtitle} toolbar={toolbar}>
      <p className="text-sm text-muted-foreground mb-5">
        <span className="font-display text-2xl font-semibold text-foreground tabular-nums mr-1.5">{fmtInt(data.engaged30)}</span>
        companies engaged in the last 30 days
        {data.dmCompanies > 0 && <> · {fmtInt(data.dmCompanies)} with decision makers in the last 90</>}
        {data.counts.steady > 0 && <> · {fmtInt(data.counts.steady)} steady</>}
      </p>
      <div className="grid gap-x-8 gap-y-6 md:grid-cols-3">
        {(["warming", "new", "cooling"] as Momentum[]).map((m) => (
          <MomentumColumn key={m} state={m} rows={rankMovers(data, m).filter((r) => !dmOnly || r.dm)} total={data.counts[m]} dmOnly={dmOnly} />
        ))}
      </div>
      <div className="mt-5">
        <button
          onClick={() => setShowRule(!showRule)}
          aria-expanded={showRule}
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
        >
          {showRule ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          How companies are classified
        </button>
        {showRule && (
          <p className="mt-2 max-w-[75ch] text-xs leading-relaxed text-muted-foreground">
            {MOMENTUM_RULE} Decision makers are Director and above, from LinkedIn's 90-day audience data. Engagement level is LinkedIn's own rating.
          </p>
        )}
      </div>
    </WidgetCard>
  );
}

/** One momentum state: its count, what it means, and its top companies with engagements before → now. */
function MomentumColumn({ state, rows, total, dmOnly }: { state: Momentum; rows: Mover[]; total: number; dmOnly: boolean }) {
  const [all, setAll] = useState(false);
  const meta = MOMENTUM_META[state];
  const shown = all ? rows.slice(0, 25) : rows.slice(0, 5);
  return (
    <section className="min-w-0">
      <div className="flex items-baseline gap-2">
        <span className="h-2 w-2 rounded-full self-center" style={{ background: meta.color }} />
        <span className="text-sm font-medium">{meta.label}</span>
        <span className={cn("ml-auto font-display text-2xl font-semibold tabular-nums", meta.text)}>{fmtInt(dmOnly ? rows.length : total)}</span>
      </div>
      <p className="text-xs text-muted-foreground mt-0.5 mb-2">{meta.hint}</p>
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground py-3 border-t border-border/60">None right now</p>
      ) : (
        <ul className="border-t border-border/60 divide-y divide-border/60">
          {shown.map((m) => {
            const c = m.company;
            const before = Math.round(m.prior / 2); // prior covers 60 days
            return (
              <li key={c.companyPageUrl || c.companyName} className="flex items-center gap-2.5 py-2">
                <CompanyLogo row={{ name: c.companyName, website: c.companyWebsite || null, logoUrl: null }} size="sm" />
                <div className="min-w-0 flex-1">
                  {c.companyPageUrl ? (
                    <a href={c.companyPageUrl} target="_blank" rel="noopener noreferrer" className="block truncate text-sm font-medium hover:text-primary hover:underline">
                      {c.companyName}
                    </a>
                  ) : (
                    <span className="block truncate text-sm font-medium">{c.companyName}</span>
                  )}
                  <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <LevelMeter level={state === "cooling" ? m.level90 : m.level30} />
                    {m.dm && <span className="text-primary font-medium" title="Director and above engaged in the last 90 days">Decision makers</span>}
                  </div>
                </div>
                <span
                  className="shrink-0 text-right tabular-nums text-xs"
                  title={`${fmtInt(m.prior)} engagements in the 60 days before, ${fmtInt(m.recent)} in the last 30`}
                >
                  {state !== "new" && <span className="text-muted-foreground">{fmtInt(before)} → </span>}
                  <span className="text-sm font-semibold">{fmtInt(m.recent)}</span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {rows.length > 5 && (
        <button onClick={() => setAll(!all)} className="mt-1 text-xs text-primary hover:underline">
          {all ? "Show top 5" : `Show ${Math.min(rows.length, 25) - 5} more`}
        </button>
      )}
    </section>
  );
}

/** Paid engagement by company as a ranked table; a row expands to its campaigns. */
function CompanyList({
  rows,
  campaigns,
  onOpen,
}: {
  rows: CompanyRow[];
  campaigns: CampaignRef[];
  onOpen: (id: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const byId = useMemo(() => new Map(campaigns.map((c) => [c.id, c])), [campaigns]);
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">No company engagement LinkedIn can report yet</p>;
  const anyResults = rows.some((r) => r.leads + r.conversions > 0);
  const resultWord = rows.reduce((s, r) => s + r.leads, 0) >= rows.reduce((s, r) => s + r.conversions, 0) ? "Leads" : "Conversions";
  const maxClicks = Math.max(...rows.map((r) => r.clicks), 1);
  return (
    <div className="-mx-1 overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-xs text-muted-foreground text-left">
            <th className="font-normal pb-2 pl-1 w-8">#</th>
            <th className="font-normal pb-2">Company</th>
            <th className="font-normal pb-2 hidden lg:table-cell">Reached by</th>
            <th className="font-normal pb-2 text-right">Impressions</th>
            <th className="font-normal pb-2 text-right pl-4 w-[18%]">Clicks</th>
            <th className="font-normal pb-2 text-right pl-4 hidden sm:table-cell">CTR</th>
            {anyResults && <th className="font-normal pb-2 text-right pl-4">{resultWord}</th>}
            <th className="w-8" />
          </tr>
        </thead>
        <tbody className="divide-y divide-border/60 border-t border-border/60">
          {rows.map((r, idx) => {
            const kinds = [...new Set(r.activities.map((a) => byId.get(a.campaignId)?.kind).filter(Boolean))] as Kind[];
            const isOpen = open === r.id;
            const results = r.leads + r.conversions;
            return (
              <Fragment key={r.id}>
                <tr className="cursor-pointer hover:bg-muted/40" onClick={() => setOpen(isOpen ? null : r.id)} aria-expanded={isOpen}>
                  <td className="py-2 pl-1 text-xs text-muted-foreground tabular-nums">{idx + 1}</td>
                  <td className="py-2 pr-3 max-w-0 w-[30%]">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <CompanyLogo row={r} size="sm" />
                      <a
                        href={r.linkedinUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="truncate font-medium hover:text-primary hover:underline"
                        title={`${r.name} on LinkedIn`}
                      >
                        {r.name}
                      </a>
                    </div>
                  </td>
                  <td className="py-2 pr-3 hidden lg:table-cell">
                    <div className="flex flex-wrap gap-1">
                      {kinds.map((k) => (
                        <span key={k} className="px-1.5 py-px rounded bg-muted text-[11px] text-muted-foreground">{KIND_LABEL[k]}</span>
                      ))}
                      <span className="text-[11px] text-muted-foreground">{plural(r.activities.length, "campaign")}</span>
                    </div>
                  </td>
                  <td className="py-2 text-right tabular-nums text-muted-foreground">{fmtInt(r.impressions)}</td>
                  <td className="py-2 pl-4">
                    <div className="flex items-center justify-end gap-2">
                      <div className="hidden md:block h-1.5 w-16 rounded-full bg-muted overflow-hidden">
                        <div className="h-full rounded-full bg-brand" style={{ width: `${(r.clicks / maxClicks) * 100}%` }} />
                      </div>
                      <span className="tabular-nums font-medium w-10 text-right">{fmtInt(r.clicks)}</span>
                    </div>
                  </td>
                  <td className="py-2 pl-4 text-right tabular-nums text-muted-foreground hidden sm:table-cell">
                    {r.impressions > 0 ? `${((r.clicks / r.impressions) * 100).toFixed(2)}%` : "—"}
                  </td>
                  {anyResults && (
                    <td className="py-2 pl-4 text-right tabular-nums font-medium">{results > 0 ? fmtInt(results) : <span className="text-muted-foreground font-normal">0</span>}</td>
                  )}
                  <td className="py-2 text-right text-muted-foreground">
                    <ChevronDown className={cn("inline h-3.5 w-3.5 transition-transform", isOpen && "rotate-180")} />
                  </td>
                </tr>
                {isOpen && (
                  <tr>
                    <td />
                    <td colSpan={anyResults ? 7 : 6} className="pb-3">
                      <ul className="space-y-1 rounded-lg bg-muted/50 px-3 py-2">
                        {r.activities.map((a) => {
                          const c = byId.get(a.campaignId);
                          return (
                            <li key={a.campaignId} className="flex items-center justify-between gap-3 text-xs">
                              <span className="min-w-0">{c ? <CampaignTag c={c} onOpen={onOpen} /> : `Campaign ${a.campaignId}`}</span>
                              <span className="shrink-0 tabular-nums text-muted-foreground">
                                {fmtInt(a.impressions)} impr. · {plural(a.clicks, "click")}
                                {a.leads > 0 && ` · ${plural(a.leads, "lead")}`}
                                {a.conversions > 0 && ` · ${plural(a.conversions, "conversion")}`}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// LinkedIn's seniority levels, lowest to highest. Director and above are the decision makers.
const SENIORITY_ORDER = ["Unpaid", "Training", "Entry", "Senior", "Manager", "Director", "VP", "CXO", "Partner", "Owner"];
const DM_FROM = SENIORITY_ORDER.indexOf("Director");

const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);
const fmtShare = (v: number) => (v > 0 && v < 1 ? "<1%" : `${Math.round(v)}%`);

interface AudienceShare extends DemoRow { reach: number; clickShare: number; index: number | null }

// Share of clicks ÷ share of impressions. Within 0.8–1.2 is "about average" (the usual audience-index band).
const OVER = 1.2;
const UNDER = 0.8;

function shares(rows: DemoRow[]): AudienceShare[] {
  const impr = rows.reduce((s, r) => s + r.impressions, 0);
  const clicks = rows.reduce((s, r) => s + r.clicks, 0);
  // A ratio on a few hundred impressions is noise; such groups are listed but never called out.
  const minImpr = Math.max(500, impr * 0.01);
  return rows
    .filter((r) => r.impressions > 0)
    .map((r) => {
      const reach = pct(r.impressions, impr);
      const clickShare = pct(r.clicks, clicks);
      return { ...r, reach, clickShare, index: clicks > 0 && r.impressions >= minImpr ? clickShare / reach : null };
    });
}

/** One audience dimension: per group, share of impressions (grey) against share of clicks (orange). */
function ReachClickList({ title, rows, order }: { title: string; rows: AudienceShare[] | null; order?: string[] }) {
  const [all, setAll] = useState(false);
  if (rows === null)
    return (
      <div>
        <p className="text-sm font-medium mb-3">{title}</p>
        <ListSkeleton />
      </div>
    );
  const sorted = order
    ? [...rows].sort((a, b) => order.indexOf(b.name) - order.indexOf(a.name))
    : [...rows].sort((a, b) => b.reach - a.reach);
  const shown = all ? sorted : sorted.slice(0, 6);
  const max = Math.max(...rows.map((r) => Math.max(r.reach, r.clickShare)), 1);
  return (
    <div className="min-w-0">
      <p className="text-sm font-medium mb-3">{title}</p>
      {shown.length === 0 ? (
        <p className="text-sm text-muted-foreground">Not enough impressions for LinkedIn to report this yet</p>
      ) : (
        <ul className="space-y-3">
          {shown.map((r) => (
            <li key={r.name} title={`${r.name}: ${fmtShare(r.reach)} of impressions, ${fmtShare(r.clickShare)} of clicks`}>
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="truncate">{r.name}</span>
                <span className="shrink-0 tabular-nums text-xs text-muted-foreground">
                  {fmtShare(r.reach)} → <span className={cn(r.index !== null && r.index >= OVER ? "text-success font-medium" : r.index !== null && r.index <= UNDER ? "text-primary font-medium" : "text-foreground")}>{fmtShare(r.clickShare)}</span>
                </span>
              </div>
              <div className="mt-1 space-y-0.5">
                <div className="h-1.5 rounded-full bg-compare" style={{ width: `${(r.reach / max) * 100}%` }} />
                <div className="h-1.5 rounded-full bg-brand" style={{ width: `${Math.max((r.clickShare / max) * 100, r.clickShare > 0 ? 1 : 0)}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {sorted.length > 6 && (
        <button onClick={() => setAll(!all)} className="mt-3 text-xs text-primary hover:underline">
          {all ? "Show top 6" : `Show all ${sorted.length}`}
        </button>
      )}
    </div>
  );
}

function InsightTile({ label, value, detail, tone }: { label: string; value: string; detail: string; tone?: "good" | "bad" }) {
  return (
    <div className={cn("rounded-xl px-4 py-3", tone === "good" ? "bg-lime-tint" : tone === "bad" ? "bg-peach/70" : "bg-muted")}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="font-display text-lg font-semibold mt-0.5 truncate" title={value}>{value}</p>
      <p className="text-sm text-muted-foreground mt-0.5">{detail}</p>
    </div>
  );
}

/**
 * Who the ads reached, and who clicked. Three plain-language call-outs, then one list per
 * dimension comparing each group's share of impressions with its share of clicks.
 */
function AudienceCard({ seniority, jobFunction, titles }: { seniority: DemoRow[] | null; jobFunction: DemoRow[] | null; titles: DemoRow[] | null }) {
  const sen = useMemo(() => (seniority ? shares(seniority) : null), [seniority]);
  const fn = useMemo(() => (jobFunction ? shares(jobFunction) : null), [jobFunction]);
  const ti = useMemo(() => (titles ? shares(titles) : null), [titles]);

  const insights = useMemo(() => {
    const dmRows = sen?.filter((r) => SENIORITY_ORDER.indexOf(r.name) >= DM_FROM) ?? [];
    const dm = sen?.length
      ? { reach: dmRows.reduce((s, r) => s + r.reach, 0), clicks: dmRows.reduce((s, r) => s + r.clickShare, 0) }
      : null;
    // Best and weakest responders across job functions and titles, ignoring tiny groups.
    const pool = [...(fn ?? []), ...(ti ?? [])].filter((r) => r.index !== null && r.reach >= 3);
    const best = [...pool].sort((a, b) => b.index! - a.index!)[0];
    // "Weakest" only counts when the group takes a real slice of the budget.
    const worst = [...pool].filter((r) => r.reach >= 8).sort((a, b) => a.index! - b.index!)[0];
    return {
      dm,
      best: best && best.index! >= OVER ? best : null,
      worst: worst && worst.index! <= UNDER ? worst : null,
    };
  }, [sen, fn, ti]);

  return (
    <WidgetCard
      title="Who the ads reached"
      subtitle="Share of impressions against share of clicks, per audience group · LinkedIn hides groups under its privacy threshold"
      toolbar={<ChartLegend items={[{ label: "Impressions", color: "hsl(var(--compare))" }, { label: "Clicks", color: "hsl(var(--brand))" }]} />}
    >
      {(insights.dm || insights.best || insights.worst) && (
        <div className="grid gap-3 sm:grid-cols-3 mb-6">
          {insights.dm && (
            <InsightTile
              label="Decision makers (Director and above)"
              value={`${fmtShare(insights.dm.reach)} of reach`}
              detail={`and ${fmtShare(insights.dm.clicks)} of clicks`}
              tone={insights.dm.clicks >= insights.dm.reach * OVER ? "good" : undefined}
            />
          )}
          {insights.best && (
            <InsightTile
              label="Responds best"
              value={insights.best.name}
              detail={`${fmtShare(insights.best.reach)} of reach, ${fmtShare(insights.best.clickShare)} of clicks`}
              tone="good"
            />
          )}
          {insights.worst && (
            <InsightTile
              label="Least responsive for its reach"
              value={insights.worst.name}
              detail={`${fmtShare(insights.worst.reach)} of reach, ${fmtShare(insights.worst.clickShare)} of clicks`}
              tone="bad"
            />
          )}
        </div>
      )}
      <div className="grid gap-8 md:grid-cols-3">
        <ReachClickList title="Seniority" rows={sen} order={SENIORITY_ORDER} />
        <ReachClickList title="Job function" rows={fn} />
        <ReachClickList title="Job title" rows={ti} />
      </div>
    </WidgetCard>
  );
}

function CampaignList({
  camps,
  spend,
  money,
  vOk,
  open,
  onOpen,
  creatives,
  accountId,
  prevLabel,
}: {
  camps: (CampaignRef & { now: M; before: M })[];
  spend: number;
  money: Money;
  vOk: boolean;
  open: string | null;
  onOpen: (id: string | null) => void;
  creatives: CreativeRow[] | null;
  accountId: string | null;
  prevLabel: string;
}) {
  const sorted = [...camps].sort((a, b) => g(b.now, "spend") - g(a.now, "spend"));
  // Top 10, plus the campaign a tag opened if it sits further down.
  const rows = sorted.slice(0, 10);
  const extra = open ? sorted.find((c) => c.id === open && !rows.includes(c)) : undefined;
  if (extra) rows.push(extra);
  if (rows.length === 0) return null;
  return (
    <WidgetCard noPadding title="Campaigns" subtitle="Top 10 by spend in this period · click a campaign for its ads and the prior period">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-muted-foreground border-y border-border/60">
              <th className="text-left font-normal px-5 py-2">Campaign</th>
              <th className="text-left font-normal px-3 py-2">Type</th>
              <th className="text-right font-normal px-3 py-2">Spend</th>
              <th className="text-right font-normal px-3 py-2">Impr.</th>
              <th className="text-right font-normal px-3 py-2">CTR</th>
              <th className="text-right font-normal px-3 py-2">Results</th>
              <th className="text-right font-normal px-5 py-2">Cost / result</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {rows.map((c) => {
              const r = resultOf(c.kind, c.now, vOk);
              const [word, costWord] = words(c.kind, vOk);
              const cCtr = div(g(c.now, "clicks"), g(c.now, "impressions"));
              const isOpen = open === c.id;
              return (
                <Fragment key={c.id}>
                  <tr
                    id={`campaign-row-${c.id}`}
                    className={cn("cursor-pointer hover:bg-muted/40", isOpen && "bg-muted/40")}
                    onClick={() => onOpen(isOpen ? null : c.id)}
                    aria-expanded={isOpen}
                  >
                    <td className="px-5 py-2.5 max-w-[340px]">
                      <div className="flex items-center gap-2 min-w-0">
                        {isOpen ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                        <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ background: KIND_COLOR[c.kind] }} />
                        <p className="truncate font-medium" title={c.name}>{c.name}</p>
                      </div>
                      <p className="text-xs text-muted-foreground tabular-nums ml-9">{spend > 0 ? `${((g(c.now, "spend") / spend) * 100).toFixed(0)}% of spend` : ""}</p>
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground whitespace-nowrap">{KIND_LABEL[c.kind]}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{money(g(c.now, "spend"))}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{fmtInt(g(c.now, "impressions"))}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{fmtPct(cCtr === null ? null : cCtr * 100)}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">{plural(r, word)}</td>
                    <td className="px-5 py-2.5 text-right tabular-nums whitespace-nowrap">
                      {money(costPer(c.kind, c.now, vOk), true)} <span className="text-xs text-muted-foreground">{costWord}</span>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="bg-muted/20">
                      <td colSpan={7} className="px-5 py-4">
                        <CampaignDetail c={c} money={money} vOk={vOk} creatives={creatives} accountId={accountId} prevLabel={prevLabel} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </WidgetCard>
  );
}

function CampaignDetail({
  c,
  money,
  vOk,
  creatives,
  accountId,
  prevLabel,
}: {
  c: CampaignRef & { now: M; before: M };
  money: Money;
  vOk: boolean;
  creatives: CreativeRow[] | null;
  accountId: string | null;
  prevLabel: string;
}) {
  const [word, costWord] = words(c.kind, vOk);
  const ctr = (m: M) => { const v = div(g(m, "clicks"), g(m, "impressions")); return v === null ? null : v * 100; };
  const stats: { label: string; now: number | null; before: number | null; show: (v: number | null) => string; lowerIsBetter?: boolean }[] = [
    { label: "Spend", now: g(c.now, "spend"), before: g(c.before, "spend"), show: (v) => money(v) },
    { label: "Impressions", now: g(c.now, "impressions"), before: g(c.before, "impressions"), show: (v) => (v === null ? "—" : fmtInt(v)) },
    { label: "CTR", now: ctr(c.now), before: ctr(c.before), show: (v) => fmtPct(v) },
    { label: `${word[0].toUpperCase()}${word.slice(1)}s`, now: resultOf(c.kind, c.now, vOk), before: resultOf(c.kind, c.before, vOk), show: (v) => (v === null ? "—" : fmtInt(v)) },
    { label: costWord, now: costPer(c.kind, c.now, vOk), before: costPer(c.kind, c.before, vOk), show: (v) => money(v, true), lowerIsBetter: true },
  ];
  const ads = (creatives ?? []).filter((r) => r.campaignName === c.name && r.impressions > 0).sort((a, b) => b.spend - a.spend);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
        {stats.map((st) => (
          <div key={st.label} className="min-w-0">
            <p className="text-xs text-muted-foreground">{st.label}</p>
            <p className="text-base font-semibold tabular-nums">{st.show(st.now)}</p>
            <p className="text-xs text-muted-foreground tabular-nums">
              {st.before ? `${st.show(st.before)} ` : "—"}
              <Delta value={pctChange(st.now, st.before)} lowerIsBetter={st.lowerIsBetter} label={prevLabel} />
            </p>
          </div>
        ))}
      </div>
      <div>
        <p className="text-xs font-medium text-muted-foreground mb-2">Ads in this campaign</p>
        {creatives === null ? (
          <Skeleton className="h-10 w-full" />
        ) : ads.length === 0 ? (
          <p className="text-xs text-muted-foreground">No ad delivery in this period</p>
        ) : (
          <ul className="space-y-2">
            {ads.slice(0, 8).map((a) => (
              <li key={a.creativeId} className="flex items-center gap-3 text-sm">
                <CreativeThumbnail imageUrl={a.imageUrl} creativeName={a.creativeName} size={32} />
                <span className="min-w-0 flex-1 truncate" title={a.creativeName}>{a.creativeName}</span>
                <span className="shrink-0 tabular-nums text-xs text-muted-foreground">
                  {fmtInt(a.impressions)} impr. · {fmtPct((a.clicks / a.impressions) * 100)} CTR · {money(a.spend)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {accountId && (
        <a
          href={`https://www.linkedin.com/campaignmanager/accounts/${accountId}/campaigns/${c.id}/details`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-xs text-primary hover:underline"
          onClick={(e) => e.stopPropagation()}
        >
          Open in Campaign Manager
          <ExternalLink className="h-3 w-3" />
        </a>
      )}
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-3">
      {[...Array(5)].map((_, i) => (
        <Skeleton key={i} className="h-6 w-full" />
      ))}
    </div>
  );
}

function OverviewSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-12 w-2/3" />
      <Skeleton className="h-28 w-full rounded-xl" />
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <Skeleton className="h-80 rounded-xl" />
        <Skeleton className="h-80 rounded-xl" />
      </div>
    </div>
  );
}
