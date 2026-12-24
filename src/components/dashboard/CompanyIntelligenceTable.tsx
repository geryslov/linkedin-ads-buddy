import { Fragment, useEffect, useMemo, useState } from 'react';
import {
  useCompanyIntelligence, CompanyIntelligence, LookbackWindow, Audience, BreakdownRow, BreakdownCampaign, companyKey,
  CreativeMetrics, findCreativeCompany,
} from '@/hooks/useCompanyIntelligence';
import { WidgetCard, EmptyState, StatusPill, SegmentedControl } from '@/components/dashboard/widgets';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { exportToCSV } from '@/lib/exportUtils';
import { useAccountMovers } from '@/hooks/useAccountMovers';
import { AccountMovers } from '@/components/dashboard/AccountMovers';
import { CampaignScorecard } from '@/components/dashboard/CampaignScorecard';
import { Building2, Loader2, RefreshCw, Download, ExternalLink, Info, AlertTriangle, PlugZap, ChevronRight, ChevronDown } from 'lucide-react';

interface CompanyIntelligenceTableProps {
  accessToken: string | null;
  selectedAccount: string | null;
  campaigns: { id: string; name: string; status?: string }[];
}

const LOOKBACKS: { label: string; value: LookbackWindow }[] = [
  { label: '7d', value: 'LAST_7_DAYS' },
  { label: '30d', value: 'LAST_30_DAYS' },
  { label: '90d', value: 'LAST_90_DAYS' },
  { label: '180d', value: 'LAST_180_DAYS' },
  { label: '365d', value: 'LAST_365_DAYS' },
];

export const SENIORITIES: Record<string, string> = {
  '3': 'Entry', '4': 'Senior', '5': 'Manager', '6': 'Director', '7': 'VP', '8': 'CXO', '9': 'Partner', '10': 'Owner',
};

const JOB_FUNCTIONS: Record<string, string> = {
  INFORMATION_TECHNOLOGY: 'IT', PRODUCT: 'Product', SALES: 'Sales', MARKETING: 'Marketing',
  OPERATIONS: 'Operations', FINANCE: 'Finance', HUMAN_RESOURCES: 'HR', OTHER: 'Other',
};

export const LEVEL_TONE: Record<string, 'success' | 'info' | 'warning' | 'neutral'> = {
  VERY_HIGH: 'success', HIGH: 'success', MEDIUM: 'info', LOW: 'warning', VERY_LOW: 'neutral',
};
export const LEVEL_RANK = ['UNKNOWN', 'VERY_LOW', 'LOW', 'MEDIUM', 'HIGH', 'VERY_HIGH'];
export const levelLabel = (l: string) => l.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

export const SIZE_LABELS: Record<string, string> = {
  SIZE_1: '1', SIZE_2_TO_10: '2–10', SIZE_11_TO_50: '11–50', SIZE_51_TO_200: '51–200', SIZE_201_TO_500: '201–500',
  SIZE_501_TO_1000: '501–1K', SIZE_1001_TO_5000: '1K–5K', SIZE_5001_TO_10000: '5K–10K', SIZE_10001_OR_MORE: '10K+',
};

type Mix = 'both' | 'paid' | 'organic' | 'none';
const mixOf = (c: CompanyIntelligence): Mix => {
  const paid = c.paidImpressions > 0 || c.paidClicks > 0 || c.paidEngagements > 0;
  const organic = c.organicImpressions > 0 || c.organicEngagements > 0;
  return paid && organic ? 'both' : paid ? 'paid' : organic ? 'organic' : 'none';
};
/** Did something, rather than only being shown an ad or post. */
const isEngaged = (c: CompanyIntelligence) =>
  c.paidClicks > 0 || c.paidEngagements > 0 || c.paidLeads > 0 || c.conversions > 0 || c.organicEngagements > 0;
/** Rows drawn at a time; a big account has tens of thousands. */
const ROW_STEP = 500;
const MIX_LABEL: Record<Mix, string> = { both: 'Paid + organic', paid: 'Paid only', organic: 'Organic only', none: 'Below threshold' };

type SortKey = 'paidImpressions' | 'paidClicks' | 'paidLeads' | 'paidQualifiedLeads' | 'organicImpressions' | 'organicEngagements' | 'engagementLevel';

const fmt = (n: number) => n.toLocaleString();

const formatObjective = (o: string) => o.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

type BreakdownView = 'campaign' | 'audience';

/** Sum a set of slices; the level shown is the highest any slice reached. */
function sumRows(rows: BreakdownRow[]): Omit<BreakdownRow, 'slice'> {
  const t = { engagementLevel: 'UNKNOWN', paidImpressions: 0, paidClicks: 0, paidEngagements: 0, paidLeads: 0, paidQualifiedLeads: 0, conversions: 0, organicImpressions: 0, organicEngagements: 0 };
  for (const r of rows) {
    t.paidImpressions += r.paidImpressions; t.paidClicks += r.paidClicks; t.paidEngagements += r.paidEngagements;
    t.paidLeads += r.paidLeads; t.paidQualifiedLeads += r.paidQualifiedLeads; t.conversions += r.conversions;
    t.organicImpressions += r.organicImpressions; t.organicEngagements += r.organicEngagements;
    if (LEVEL_RANK.indexOf(r.engagementLevel) > LEVEL_RANK.indexOf(t.engagementLevel)) t.engagementLevel = r.engagementLevel;
  }
  return t;
}

const creativeTotals = (m: CreativeMetrics): Omit<BreakdownRow, 'slice'> => ({
  engagementLevel: '', paidImpressions: m.impressions, paidClicks: m.clicks, paidEngagements: m.engagements,
  paidLeads: m.leads, paidQualifiedLeads: 0, conversions: m.conversions, organicImpressions: 0, organicEngagements: 0,
});

const sliceLabel = (slice: string) =>
  slice.startsWith('sen:') ? SENIORITIES[slice.slice(4)] ?? slice : slice.startsWith('fn:') ? JOB_FUNCTIONS[slice.slice(3)] ?? slice : slice;

export const ERROR_HELP: Record<string, string> = {
  not_provisioned: 'The LinkedIn developer app needs the Company Intelligence API product added in the LinkedIn developer portal.',
  no_account_role: 'Your LinkedIn user needs Viewer access or higher on this ad account.',
  no_reporting_scope: 'Log out and reconnect LinkedIn so the token carries r_ads_reporting.',
  stale_deploy: 'The new handler is in the repo but not deployed. Deploy linkedin-api (see CLAUDE.md → Deployment matrix).',
  token_invalid: 'Log out and reconnect LinkedIn.',
  rate_limited:'LinkedIn is throttling requests. Wait a minute and try again.',
  bad_request: 'That filter combination is not supported by LinkedIn.',
};

/** Website favicon via Google's favicon service; initials when there is no site or the icon fails. */
export function CompanyLogo({ name, website }: { name: string; website: string }) {
  const [failed, setFailed] = useState(false);
  const domain = website.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
  if (!domain || failed) {
    return (
      <span className="h-5 w-5 shrink-0 rounded bg-muted text-[9px] font-semibold text-muted-foreground flex items-center justify-center">
        {name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?'}
      </span>
    );
  }
  return (
    <img
      src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`}
      alt="" loading="lazy" onError={() => setFailed(true)}
      className="h-5 w-5 shrink-0 rounded bg-card object-contain border border-border/50"
    />
  );
}

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-border/70 bg-card px-4 py-3" style={{ boxShadow: 'var(--shadow-sm)' }}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold tabular-nums mt-0.5">{value}</div>
      {hint && <div className="text-[11px] text-muted-foreground mt-0.5">{hint}</div>}
    </div>
  );
}

export function CompanyIntelligenceTable({ accessToken, selectedAccount, campaigns }: CompanyIntelligenceTableProps) {
  const {
    companies, meta, scan, isLoading, error, at, load, open, check, isChecking, runCheck, reset,
    campaignBreakdown, audienceBreakdown, loadingBreakdown, breakdownError, loadBreakdown,
    creativeBreakdowns, loadCreativeBreakdown,
    segments, segmentsError, loadSegments,
  } = useCompanyIntelligence(accessToken);
  const moversState = useAccountMovers(accessToken);
  const resetMovers = moversState.reset;

  const [lookback, setLookback] = useState<LookbackWindow>('LAST_90_DAYS');
  const [audience, setAudience] = useState<Audience>('all');
  const [campaignId, setCampaignId] = useState<string>('all');
  const [segmentId, setSegmentId] = useState<string>('all');
  const [mix, setMix] = useState<Mix | 'all'>('all');
  const [query, setQuery] = useState('');
  const [visible, setVisible] = useState(ROW_STEP);
  const [sortKey, setSortKey] = useState<SortKey>('paidImpressions');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [expandedObjectives, setExpandedObjectives] = useState<Set<string>>(new Set());
  const [expandedCampaigns, setExpandedCampaigns] = useState<Set<string>>(new Set());
  const [view, setView] = useState<BreakdownView>('campaign');

  const audienceFiltered = audience !== 'all';
  const segmentScoped = segmentId !== 'all';
  const campaignScoped = !audienceFiltered && !segmentScoped && campaignId !== 'all';
  const segmentName = segments?.find((x) => x.id === segmentId)?.name;
  // A matched audience combines with the lookback only, so it and the other filters clear each other.
  const pickAudience = (v: Audience) => { setAudience(v); if (v !== 'all') setSegmentId('all'); };
  const pickCampaign = (v: string) => { setCampaignId(v); if (v !== 'all') setSegmentId('all'); };
  const pickSegment = (v: string) => {
    setSegmentId(v);
    if (v !== 'all') { setAudience('all'); setCampaignId('all'); }
  };

  useEffect(() => {
    reset();
    resetMovers();
    // The tab opens on the list the dashboard is already loading, so the filters start there too.
    setLookback('LAST_90_DAYS');
    setAudience('all');
    setCampaignId('all');
    setSegmentId('all');
    if (selectedAccount) {
      open(selectedAccount);
      runCheck(selectedAccount);
      loadSegments(selectedAccount);
    }
  }, [selectedAccount, open, runCheck, reset, resetMovers, loadSegments]);

  // Breakdowns follow the lookback the table was loaded with.
  const breakdownLookback = (meta?.lookbackWindow ?? lookback) as LookbackWindow;
  const campaignKey = `${selectedAccount}:${breakdownLookback}`;
  const activeBreakdown = view === 'campaign'
    ? (campaignBreakdown?.key === campaignKey ? campaignBreakdown : null)
    : (audienceBreakdown?.key === selectedAccount ? audienceBreakdown : null);

  useEffect(() => {
    if (!selectedAccount || !meta || expanded.size === 0 || activeBreakdown || loadingBreakdown || breakdownError) return;
    loadBreakdown(view, selectedAccount, breakdownLookback);
  }, [selectedAccount, meta, expanded.size, activeBreakdown, loadingBreakdown, breakdownError, view, breakdownLookback, loadBreakdown]);

  const campaignsById = useMemo(
    () => new Map<string, BreakdownCampaign>((campaignBreakdown?.campaigns ?? []).map((c) => [c.id, c])),
    [campaignBreakdown],
  );

  const toggle = (set: Set<string>, setter: (s: Set<string>) => void, key: string) => {
    const next = new Set(set);
    if (next.has(key)) next.delete(key); else next.add(key);
    setter(next);
  };

  const run = () => {
    setExpanded(new Set());
    setExpandedObjectives(new Set());
    setExpandedCampaigns(new Set());
    if (!selectedAccount) return;
    load(selectedAccount, { lookbackWindow: lookback, audience, campaignId: campaignId === 'all' ? null : campaignId, segmentId: segmentScoped ? segmentId : null });
  };

  const stats = useMemo(() => {
    const byMix: Record<Mix, number> = { both: 0, paid: 0, organic: 0, none: 0 };
    let hot = 0;
    let engaged = 0;
    for (const c of companies) {
      byMix[mixOf(c)]++;
      if (isEngaged(c)) engaged++;
      if (c.engagementLevel === 'HIGH' || c.engagementLevel === 'VERY_HIGH') hot++;
    }
    return { byMix, hot, engaged };
  }, [companies]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return companies
      .filter((c) => mix === 'all' || mixOf(c) === mix)
      .filter((c) => !q || c.companyName.toLowerCase().includes(q) || c.companyWebsite.toLowerCase().includes(q))
      .sort((a, b) => sortKey === 'engagementLevel'
        ? LEVEL_RANK.indexOf(b.engagementLevel) - LEVEL_RANK.indexOf(a.engagementLevel) || b.paidImpressions - a.paidImpressions
        : b[sortKey] - a[sortKey]);
  }, [companies, mix, query, sortKey]);

  useEffect(() => setVisible(ROW_STEP), [mix, query, sortKey, meta]);

  // Companies LinkedIn reports, how many were read, and how many impression-only ones are left out of the table.
  const merged = (meta?.filterCriteria.length ?? 0) > 1;
  const reached = merged ? companies.length : meta?.total ?? companies.length;
  const scanned = scan?.scanned ?? meta?.fetched ?? 0;
  const incomplete = !scan?.running && (merged ? !!meta?.truncated : scanned < reached);
  const omitted = scan ? Math.max(0, scanned - companies.length) : 0;

  const exportCsv = () => exportToCSV(
    rows.map((c) => ({ ...c, mix: MIX_LABEL[mixOf(c)], seniorities: (c.seniorities || []).map((s) => SENIORITIES[s] || s).join(' ') })),
    `account-intel-${selectedAccount}-${meta?.lookbackWindow ?? lookback}`,
  );

  const Th = ({ k, children }: { k: SortKey; children: string }) => (
    <th className="px-2 py-2 text-right font-medium whitespace-nowrap">
      <button onClick={() => setSortKey(k)} className={sortKey === k ? 'text-foreground' : 'hover:text-foreground'}>
        {children}{sortKey === k ? ' ↓' : ''}
      </button>
    </th>
  );

  const showSeniorities = audience === 'dm';
  const colCount = 9 + (showSeniorities ? 1 : 0);

  /** A breakdown row aligned to the main table's columns. */
  const SubRow = ({ label, extra, t, depth, onClick, open, organicNa, qualNa }: {
    label: React.ReactNode; extra?: React.ReactNode; t: Omit<BreakdownRow, 'slice'>; depth: 1 | 2 | 3;
    onClick?: () => void; open?: boolean; organicNa?: boolean; qualNa?: boolean;
  }) => (
    <tr
      onClick={onClick}
      className={`border-t border-border/40 ${depth === 1 ? 'bg-primary/[0.03]' : depth === 2 ? 'bg-primary/[0.06]' : 'bg-primary/[0.09]'} ${onClick ? 'cursor-pointer hover:bg-primary/[0.08]' : ''}`}
    >
      <td className={`px-3 py-1.5 ${depth === 1 ? 'pl-9' : depth === 2 ? 'pl-14' : 'pl-20'}`}>
        <div className="flex items-center gap-1.5 text-muted-foreground min-w-0 break-words">
          {onClick && (open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />)}
          {label}
        </div>
      </td>
      <td className="px-2 py-1.5">{t.engagementLevel ? <StatusPill tone={LEVEL_TONE[t.engagementLevel] ?? 'neutral'} label={levelLabel(t.engagementLevel)} /> : <span className="text-muted-foreground">—</span>}</td>
      {showSeniorities && <td />}
      <td className="px-2 py-1.5 text-[11px] text-muted-foreground break-words">{extra}</td>
      <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">{fmt(t.paidImpressions)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">{fmt(t.paidClicks)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">{fmt(t.paidLeads)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">{qualNa ? '—' : fmt(t.paidQualifiedLeads)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">{organicNa ? '—' : fmt(t.organicImpressions)}</td>
      <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">{organicNa ? '—' : fmt(t.organicEngagements)}</td>
    </tr>
  );

  /** Campaign → creative rows. Ad Analytics data, so numbers won't sum to the Account Intel campaign row. */
  const renderCreatives = (c: CompanyIntelligence, campaignId: string) => {
    const cell = (text: React.ReactNode) => (
      <tr className="bg-primary/[0.09]"><td colSpan={colCount} className="pl-20 px-3 py-1.5 text-[11px] text-muted-foreground">{text}</td></tr>
    );
    const b = creativeBreakdowns[`${selectedAccount}:${breakdownLookback}:${campaignId}`];
    if (!b || b === 'loading') return cell(<span className="flex items-center gap-2"><Loader2 className="h-3 w-3 animate-spin" />Querying this campaign's creatives — fills every company…</span>);
    if ('message' in b) {
      return cell(<span className="text-destructive">{b.message} <button className="underline ml-1" onClick={() => loadCreativeBreakdown(selectedAccount!, breakdownLookback, campaignId)}>Retry</button></span>);
    }
    const org = findCreativeCompany(b, c);
    const names = new Map(b.creatives.map((x) => [x.id, x]));
    const caveat = `Ad Analytics, ${levelLabel(breakdownLookback)} · no engagement level or qualified leads per creative${b.meta.creativesSkipped ? ` · top ${b.meta.creativesQueried} creatives` : ''}${b.meta.failed.length ? ` · ${b.meta.failed.length} failed` : ''}`;
    if (!org || !org.creatives.length) return <>{cell(caveat)}{cell('No creative-level data for this company — below LinkedIn\'s privacy threshold, or not matched to a LinkedIn page.')}</>;
    return (
      <>
        {cell(caveat)}
        {[...org.creatives].sort((x, y) => y.impressions - x.impressions).map((m) => {
          const cr = names.get(m.creativeId);
          return (
            <SubRow
              key={m.creativeId} depth={3} t={creativeTotals(m)} organicNa qualNa
              label={<span className="break-words">{cr?.name ?? `Creative ${m.creativeId}`}</span>}
              extra={[cr?.status && formatObjective(cr.status), m.spend ? `${m.spend.toLocaleString()} spent` : ''].filter(Boolean).join(' · ')}
            />
          );
        })}
      </>
    );
  };

  const renderBreakdown = (c: CompanyIntelligence) => {
    const key = companyKey(c);
    const note = (text: React.ReactNode) => (
      <tr className="bg-primary/[0.03]"><td colSpan={colCount} className="pl-9 px-3 py-2 text-xs text-muted-foreground">{text}</td></tr>
    );
    const header = (
      <tr className="bg-primary/[0.03] border-t border-border/40">
        <td colSpan={colCount} className="pl-9 px-3 py-1.5">
          <div className="flex items-center gap-3 flex-wrap">
            <SegmentedControl
              size="sm"
              options={[{ label: 'By campaign', value: 'campaign' as const }, { label: 'By audience', value: 'audience' as const }]}
              value={view}
              onChange={setView}
            />
            <span className="text-[11px] text-muted-foreground">
              {view === 'campaign'
                ? `${levelLabel(breakdownLookback)}, all members · LinkedIn reports organic as 0 per campaign`
                : 'Last 90 days, all campaigns · qualified leads are 0 per seniority / function (LinkedIn)'}
            </span>
          </div>
        </td>
      </tr>
    );

    if (loadingBreakdown === view && !activeBreakdown) {
      return <>{header}{note(<span className="flex items-center gap-2"><Loader2 className="h-3 w-3 animate-spin" />{view === 'campaign' ? 'Querying each campaign — one batch fills every company…' : 'Querying 8 seniorities and 8 job functions…'}</span>)}</>;
    }
    if (breakdownError && !activeBreakdown) {
      return <>{header}{note(<span className="text-destructive">{breakdownError.message} <button className="underline ml-1" onClick={() => loadBreakdown(view, selectedAccount!, breakdownLookback)}>Retry</button></span>)}</>;
    }
    if (!activeBreakdown) return header;

    const rows = activeBreakdown.byCompany[key] ?? [];
    const failedNote = activeBreakdown.meta.failed.length > 0 && note(`${activeBreakdown.meta.failed.length} slice(s) failed and are missing.`);
    if (!rows.length) return <>{header}{note(view === 'campaign' ? 'No campaign-level engagement for this company (or below LinkedIn\'s privacy threshold).' : 'No seniority or job-function engagement for this company in the last 90 days.')}{failedNote}</>;

    if (view === 'audience') {
      const group = (prefix: string, title: string) => {
        const g = rows.filter((r) => r.slice.startsWith(prefix)).sort((a, b) => LEVEL_RANK.indexOf(b.engagementLevel) - LEVEL_RANK.indexOf(a.engagementLevel) || b.paidImpressions - a.paidImpressions);
        if (!g.length) return null;
        return (
          <Fragment key={prefix}>
            {note(<span className="font-medium text-foreground/80">{title}</span>)}
            {g.map((r) => <SubRow key={r.slice} depth={2} label={sliceLabel(r.slice)} t={r} />)}
          </Fragment>
        );
      };
      return <>{header}{group('sen:', 'By seniority')}{group('fn:', 'By job function')}{failedNote}</>;
    }

    const byObjective = new Map<string, BreakdownRow[]>();
    for (const r of rows) {
      const obj = campaignsById.get(r.slice)?.objectiveType ?? 'UNCLASSIFIED';
      byObjective.set(obj, [...(byObjective.get(obj) ?? []), r]);
    }
    const objectives = [...byObjective.entries()].map(([obj, rs]) => ({ obj, rs, t: sumRows(rs) })).sort((a, b) => b.t.paidImpressions - a.t.paidImpressions);
    return (
      <>
        {header}
        {objectives.map(({ obj, rs, t }) => {
          const objKey = `${key}::${obj}`;
          const open = expandedObjectives.has(objKey);
          return (
            <Fragment key={objKey}>
              <SubRow
                depth={1} t={t} organicNa open={open}
                onClick={() => toggle(expandedObjectives, setExpandedObjectives, objKey)}
                label={<span>{formatObjective(obj)}</span>}
                extra={`${rs.length} campaign${rs.length === 1 ? '' : 's'}`}
              />
              {open && [...rs].sort((a, b) => b.paidImpressions - a.paidImpressions).map((r) => {
                const camp = campaignsById.get(r.slice);
                const campKey = `${key}::${r.slice}`;
                const campOpen = expandedCampaigns.has(campKey);
                return (
                  <Fragment key={r.slice}>
                    <SubRow
                      depth={2} t={r} organicNa open={campOpen}
                      onClick={() => {
                        toggle(expandedCampaigns, setExpandedCampaigns, campKey);
                        const ck = `${selectedAccount}:${breakdownLookback}:${r.slice}`;
                        const cached = creativeBreakdowns[ck];
                        if (!campOpen && (!cached || (cached !== 'loading' && 'message' in cached))) loadCreativeBreakdown(selectedAccount!, breakdownLookback, r.slice);
                      }}
                      label={<span className="break-words">{camp?.name ?? `Campaign ${r.slice}`}</span>}
                      extra={camp ? formatObjective(camp.status) : undefined}
                    />
                    {campOpen && renderCreatives(c, r.slice)}
                  </Fragment>
                );
              })}
            </Fragment>
          );
        })}
        {failedNote}
      </>
    );
  };

  if (!selectedAccount) {
    return <EmptyState icon={Building2} title="Select an ad account" description="Account Intel reports on one ad account at a time." />;
  }

  return (
    <div className="space-y-4 animate-fade-in">
      {/* 1. Connection check — proves provisioning, role and scope with a one-row call. */}
      <WidgetCard
        title="API connection"
        subtitle="Company Intelligence API (/rest/accountIntelligence)"
        toolbar={
          <Button variant="outline" size="sm" onClick={() => runCheck(selectedAccount)} disabled={isChecking}>
            {isChecking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
            <span className="ml-1.5">Run check</span>
          </Button>
        }
      >
        {!check ? (
          <div className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking…</div>
        ) : check.ok ? (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
            <StatusPill tone="success" label="Connected" />
            <span><span className="text-muted-foreground">Version</span> {check.meta?.version}</span>
            <span><span className="text-muted-foreground">Account</span> {check.meta?.accountId}</span>
            <span><span className="text-muted-foreground">Companies (90d)</span> {check.meta?.total ?? '—'}</span>
            <span><span className="text-muted-foreground">Round trip</span> {check.meta?.durationMs} ms</span>
            <span className="text-muted-foreground">Checked {new Date(check.at).toLocaleTimeString()}</span>
          </div>
        ) : (
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
            <div className="text-xs space-y-1">
              <div className="flex items-center gap-2"><StatusPill tone="danger" label={check.error?.kind ?? 'error'} /> <span className="font-medium">{check.error?.message}</span></div>
              {check.error && ERROR_HELP[check.error.kind] && <p className="text-muted-foreground">{ERROR_HELP[check.error.kind]}</p>}
            </div>
          </div>
        )}
      </WidgetCard>

      <AccountMovers accessToken={accessToken} selectedAccount={selectedAccount} ready={!!check?.ok} state={moversState} />

      <CampaignScorecard
        accessToken={accessToken}
        selectedAccount={selectedAccount}
        lookback={breakdownLookback}
        ready={!!check?.ok}
        breakdown={campaignBreakdown}
        loading={loadingBreakdown === 'campaign'}
        error={breakdownError}
        load={() => selectedAccount && loadBreakdown('campaign', selectedAccount, breakdownLookback)}
        movers={moversState.movers}
      />

      {/* 2. Query */}
      <WidgetCard
        title="Engaged companies"
        subtitle="Paid and organic engagement per company, from LinkedIn's Company Intelligence data"
        toolbar={
          <Button size="sm" onClick={run} disabled={isLoading || !check?.ok}>
            {isLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            <span className="ml-1.5">{meta ? 'Reload' : 'Load companies'}</span>
          </Button>
        }
      >
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedControl
            size="sm"
            options={LOOKBACKS.map((l) => ({ ...l, label: audienceFiltered && l.value !== 'LAST_90_DAYS' ? <span className="opacity-40">{l.label}</span> : l.label }))}
            value={audienceFiltered ? 'LAST_90_DAYS' : lookback}
            onChange={(v) => !audienceFiltered && setLookback(v)}
          />
          {/* Seniority and job function are separate dropdowns, but LinkedIn takes one or the other — picking one clears the other. */}
          <Select value={audience.startsWith('fn:') ? 'all' : audience} onValueChange={pickAudience}>
            <SelectTrigger className="h-8 w-[200px] text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All seniorities</SelectItem>
              <SelectItem value="dm">Decision makers (Director+)</SelectItem>
              <SelectGroup>
                <SelectLabel>Seniority</SelectLabel>
                {Object.entries(SENIORITIES).map(([id, label]) => <SelectItem key={id} value={`sen:${id}`}>{label}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
          <Select
            value={audience.startsWith('fn:') ? audience : 'all'}
            onValueChange={(v) => pickAudience(v === 'all' ? (audience.startsWith('fn:') ? 'all' : audience) : v)}
          >
            <SelectTrigger className="h-8 w-[180px] text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All job functions</SelectItem>
              {Object.entries(JOB_FUNCTIONS).map(([id, label]) => <SelectItem key={id} value={`fn:${id}`}>{label}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={audienceFiltered ? 'all' : campaignId} onValueChange={pickCampaign} disabled={audienceFiltered}>
            <SelectTrigger className="h-8 w-[240px] text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All campaigns + organic</SelectItem>
              {campaigns.filter((c) => c.id).map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={segmentId} onValueChange={pickSegment} disabled={!segments?.length}>
            <SelectTrigger className="h-8 w-[240px] text-xs" title={segmentsError?.message}>
              <SelectValue placeholder="Matched audience" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{segments === null && !segmentsError ? 'Loading matched audiences…' : segments?.length ? 'All companies (no audience)' : 'No matched audiences in campaigns'}</SelectItem>
              {segments && segments.length > 0 && (
                <SelectGroup>
                  <SelectLabel>Matched audience</SelectLabel>
                  {segments.map((x) => (
                    <SelectItem key={x.id} value={x.id}>
                      {x.name}<span className="ml-1.5 text-muted-foreground">· {x.activeCampaigns ? `${x.activeCampaigns} active` : x.campaigns ? `${x.campaigns} campaign${x.campaigns === 1 ? '' : 's'}` : 'unused'}</span>
                    </SelectItem>
                  ))}
                </SelectGroup>
              )}
            </SelectContent>
          </Select>
        </div>
        {segmentsError && (
          <p className="mt-2 text-xs text-muted-foreground flex items-start gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0 text-warning" />Matched audiences couldn't be listed: {segmentsError.message}
          </p>
        )}
        {segmentScoped && (
          <p className="mt-3 text-xs text-muted-foreground flex items-start gap-1.5">
            <Info className="h-3.5 w-3.5 mt-px shrink-0" />
            Only companies in "{segmentName ?? segmentId}" (company or contact list). Combines with the lookback only, so seniority, job function and campaign are cleared.
          </p>
        )}
        {(audienceFiltered || campaignScoped) && (
          <p className="mt-3 text-xs text-muted-foreground flex items-start gap-1.5">
            <Info className="h-3.5 w-3.5 mt-px shrink-0" />
            {audienceFiltered
              ? 'Seniority and job-function filters are LinkedIn-limited to the last 90 days across all campaigns, can\'t be combined with each other, and report qualified leads as 0.'
              : 'LinkedIn reports organic metrics as 0 when a campaign is selected.'}
          </p>
        )}
        {audience === 'dm' && (
          <p className="mt-1 text-xs text-muted-foreground">Runs one request per seniority (Director, VP, CXO, Partner, Owner) and merges them; a company's level is the highest it reached.</p>
        )}
      </WidgetCard>

      {isLoading && !meta && (
        <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
          Loading companies. A large account can take about 20 seconds.
        </div>
      )}

      {/* When the connection check failed too, its card already explains why. */}
      {error && check?.ok !== false && (
        <div className="flex items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/[0.05] px-4 py-3 text-xs">
          <AlertTriangle className="h-4 w-4 text-destructive mt-0.5 shrink-0" />
          <div><div className="font-medium">{error.message}</div>{ERROR_HELP[error.kind] && <div className="text-muted-foreground mt-0.5">{ERROR_HELP[error.kind]}</div>}</div>
        </div>
      )}

      {meta && (
        <>
          {scan?.running && (
            <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              Read {fmt(scan.scanned)} of {fmt(scan.total)} companies. The figures below grow until this finishes.
            </div>
          )}
          {incomplete && (
            <div className="flex items-start gap-2 text-xs text-muted-foreground">
              <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0 text-warning" />
              {merged
                ? 'At least one seniority has more than 10,000 companies, so only its top 10,000 by paid impressions are included.'
                : `Read ${fmt(scanned)} of ${fmt(reached)} companies, so the figures below are too low. ${scan?.error?.message ?? ''} ${scan?.error ? ERROR_HELP[scan.error.kind] ?? 'Reload to try again.' : ''}`}
            </div>
          )}
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <Kpi label="Companies reached" value={fmt(reached)} hint="Saw or engaged with your ads or page" />
            <Kpi label="Companies engaged" value={fmt(stats.engaged)} hint="At least one click, engagement or lead" />
            <Kpi label="High / very high" value={fmt(stats.hot)} hint="LinkedIn engagement level" />
            <Kpi label="Paid + organic" value={fmt(stats.byMix.both)} hint="Seeing ads and engaging with your page" />
            <Kpi label="Organic only" value={fmt(stats.byMix.organic)} hint={campaignScoped ? 'n/a with a campaign filter' : 'Engaging, but not reached by ads'} />
          </div>

          <WidgetCard
            noPadding
            title={`${fmt(rows.length)} companies`}
            subtitle={`${at ? `Updated ${new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ` : ''}${omitted ? `${fmt(omitted)} more only saw a few ads and are not listed · ` : ''}${levelLabel(meta.lookbackWindow)} · filter ${meta.filterCriteria.length > 1 ? `${meta.filterCriteria.length} merged requests` : meta.filterCriteria[0]}`}
            toolbar={
              <>
                <SegmentedControl
                  size="sm"
                  options={[
                    { label: 'All', value: 'all' as const },
                    { label: 'Paid + organic', value: 'both' as const },
                    { label: 'Organic only', value: 'organic' as const },
                    { label: 'Paid only', value: 'paid' as const },
                  ]}
                  value={mix}
                  onChange={setMix}
                />
                <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search company" className="h-8 w-[160px] text-xs" />
                <Button variant="outline" size="sm" onClick={exportCsv} disabled={!rows.length}><Download className="h-3.5 w-3.5" /></Button>
              </>
            }
          >
            {rows.length === 0 ? (
              <EmptyState icon={Building2} title="No companies" description="Nothing matches this filter. Small numbers are reported as 0 by LinkedIn for privacy." />
            ) : (
              <div className="overflow-x-auto max-h-[640px]">
                {/* Fixed layout: long campaign/creative names in drill-down rows wrap instead of widening the table. */}
                <table className={`w-full table-fixed text-xs ${showSeniorities ? 'min-w-[1040px]' : 'min-w-[900px]'}`}>
                  <colgroup>
                    <col />
                    <col className="w-[96px]" />
                    {showSeniorities && <col className="w-[140px]" />}
                    <col className="w-[100px]" />
                    <col className="w-[84px]" />
                    <col className="w-[64px]" />
                    <col className="w-[60px]" />
                    <col className="w-[76px]" />
                    <col className="w-[88px]" />
                    <col className="w-[84px]" />
                  </colgroup>
                  <thead className="sticky top-0 z-10 bg-muted/60 backdrop-blur text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 text-left font-medium">Company</th>
                      <th className="px-2 py-2 text-left font-medium whitespace-nowrap">
                        <button onClick={() => setSortKey('engagementLevel')} className={sortKey === 'engagementLevel' ? 'text-foreground' : 'hover:text-foreground'}>
                          Engagement{sortKey === 'engagementLevel' ? ' ↓' : ''}
                        </button>
                      </th>
                      {showSeniorities && <th className="px-2 py-2 text-left font-medium">Seniorities</th>}
                      <th className="px-2 py-2 text-left font-medium">Mix</th>
                      <Th k="paidImpressions">Paid impr.</Th>
                      <Th k="paidClicks">Clicks</Th>
                      <Th k="paidLeads">Leads</Th>
                      <Th k="paidQualifiedLeads">Qual. leads</Th>
                      <Th k="organicImpressions">Organic impr.</Th>
                      <Th k="organicEngagements">Organic eng.</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, visible).map((c) => {
                      const m = mixOf(c);
                      const key = companyKey(c);
                      const open = expanded.has(key);
                      return (
                        <Fragment key={key}>
                        <tr onClick={() => toggle(expanded, setExpanded, key)} className={`border-t border-border/50 cursor-pointer ${open ? 'bg-primary/[0.05]' : 'hover:bg-muted/30'}`}>
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1.5 font-medium min-w-0">
                              {open ? <ChevronDown className="h-3.5 w-3.5 text-primary/70 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />}
                              <CompanyLogo name={c.companyName} website={c.companyWebsite} />
                              <span className="truncate" title={c.companyName}>{c.companyName}</span>
                              {c.companyPageUrl && (
                                <a href={c.companyPageUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} className="text-muted-foreground hover:text-primary shrink-0"><ExternalLink className="h-3 w-3" /></a>
                              )}
                            </div>
                            <div className="text-[11px] text-muted-foreground pl-[46px] truncate">
                              {[c.companyWebsite.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''), SIZE_LABELS[c.companySize], c.countryCode].filter(Boolean).join(' · ')}
                            </div>
                          </td>
                          <td className="px-2 py-2"><StatusPill tone={LEVEL_TONE[c.engagementLevel] ?? 'neutral'} label={levelLabel(c.engagementLevel)} /></td>
                          {showSeniorities && (
                            <td className="px-2 py-2 text-muted-foreground">{(c.seniorities || []).map((s) => SENIORITIES[s] || s).join(', ')}</td>
                          )}
                          <td className={`px-2 py-2 ${m === 'organic' ? 'text-primary font-medium' : 'text-muted-foreground'}`}>{MIX_LABEL[m]}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{fmt(c.paidImpressions)}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{fmt(c.paidClicks)}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{fmt(c.paidLeads)}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{fmt(c.paidQualifiedLeads)}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{fmt(c.organicImpressions)}</td>
                          <td className="px-2 py-2 text-right tabular-nums">{fmt(c.organicEngagements)}</td>
                        </tr>
                        {open && renderBreakdown(c)}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
                {rows.length > visible && (
                  <div className="flex items-center justify-center gap-3 border-t border-border/50 py-3 text-xs text-muted-foreground">
                    Showing {fmt(visible)} of {fmt(rows.length)}
                    <Button variant="outline" size="sm" onClick={() => setVisible((v) => v + ROW_STEP)}>Show {ROW_STEP} more</Button>
                  </div>
                )}
              </div>
            )}
          </WidgetCard>
        </>
      )}
    </div>
  );
}
