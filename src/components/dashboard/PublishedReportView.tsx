import ReactMarkdown from 'react-markdown';
import pipelightLogo from '@/assets/pipelight-logo.png';
import { cn } from '@/lib/utils';
import type { KpiSnapshot } from '@/lib/serializeReportForClaude';

interface Props {
  clientName: string;
  weekStart: string;
  weekEnd: string;
  publishedAt: string;
  narrativeMarkdown: string;
  kpiSnapshot: KpiSnapshot;
  agencyLabel?: string;
}

function fmt$0(v: number) {
  if (!v) return '—';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(v);
}
function fmt$2(v: number) {
  if (!v) return '—';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 2 }).format(v);
}
function fmtNum(v: number) {
  return v.toLocaleString('en-US');
}
function fmtPct(v: number) {
  return `${v.toFixed(2)}%`;
}
function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

/** Stat tile: label, number, change vs last week. `highlight` makes it the
    one ink tile on the page (Pipelight light). */
function KpiCard({ label, value, sub, pct, lowerIsBetter, highlight }: {
  label: string; value: string; sub: string;
  pct: number | null; lowerIsBetter?: boolean; highlight?: boolean;
}) {
  const hasDelta = pct !== null && isFinite(pct);
  const isPositive = hasDelta && pct >= 0;
  const isGood = lowerIsBetter ? !isPositive : isPositive;

  return (
    <div
      className={cn('rounded-2xl p-5 flex flex-col gap-3', highlight ? 'ink-tile' : 'bg-card border border-border')}
      style={highlight ? undefined : { boxShadow: 'var(--shadow-sm)' }}
    >
      <p className={cn('text-xs font-medium', highlight ? 'text-white/70' : 'text-muted-foreground')}>{label}</p>
      <p className={cn('font-display text-[28px] font-semibold tracking-[-0.02em] tabular-nums leading-none', highlight ? 'text-lime' : 'text-foreground')}>
        {value}
      </p>
      <p className={cn('text-xs tabular-nums', highlight ? 'text-white/60' : 'text-muted-foreground')}>
        {hasDelta && (
          <span className={cn('font-medium', highlight ? 'text-white' : isGood ? 'text-success' : 'text-destructive')}>
            {isPositive ? '+' : ''}{pct.toFixed(1)}%{' '}
          </span>
        )}
        {sub}
      </p>
    </div>
  );
}

export function PublishedReportView({
  clientName, weekStart, weekEnd, publishedAt, narrativeMarkdown, kpiSnapshot, agencyLabel,
}: Props) {
  const { thisWeek, lastWeek, deltas } = kpiSnapshot;
  return (
    <div className="min-h-screen">
      <div className="max-w-3xl mx-auto px-6 py-16 space-y-12">
        {/* Header: logo, title, pills */}
        <header className="border-b border-border pb-8">
          <div className="flex items-center gap-2.5">
            <img src={pipelightLogo} alt="" className="h-[42px] w-[42px]" />
            <span className="font-display text-[19px] font-semibold tracking-[-0.02em]">{agencyLabel || 'Pipelight'}</span>
          </div>
          <h1 className="mt-8 font-display text-4xl sm:text-[2.75rem] font-semibold tracking-[-0.03em] text-foreground leading-tight">
            {clientName}
          </h1>
          <div className="mt-4 flex flex-wrap gap-2">
            <span className="rounded-full bg-lime px-2.5 py-0.5 text-xs font-semibold text-ink">LinkedIn Ads, weekly</span>
            <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-text-2">
              {formatDate(weekStart)} to {formatDate(weekEnd)}
            </span>
          </div>
        </header>

        {/* KPI stat tiles */}
        <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
          <KpiCard label="Spend" value={fmt$0(thisWeek.spent)} sub={`vs ${fmt$0(lastWeek.spent)} last week`} pct={deltas.spent} lowerIsBetter />
          <KpiCard label="Impressions" value={fmtNum(thisWeek.impressions)} sub={`vs ${fmtNum(lastWeek.impressions)} last week`} pct={deltas.impressions} />
          <KpiCard label="Clicks" value={fmtNum(thisWeek.clicks)} sub={`vs ${fmtNum(lastWeek.clicks)} last week`} pct={deltas.clicks} highlight={!thisWeek.leads} />
          <KpiCard label="Leads" value={fmtNum(thisWeek.leads)} sub={`vs ${fmtNum(lastWeek.leads)} last week`} pct={deltas.leads} highlight={thisWeek.leads > 0} />
          <KpiCard label="CTR" value={fmtPct(thisWeek.ctr)} sub={`vs ${fmtPct(lastWeek.ctr)} last week`} pct={deltas.ctr} />
          <KpiCard label="CPL" value={fmt$2(thisWeek.cpl)} sub={`vs ${fmt$2(lastWeek.cpl)} last week`} pct={deltas.cpl} lowerIsBetter />
        </section>

        {/* Narrative */}
        <article className="prose max-w-none
          [&_h1]:font-display [&_h1]:text-2xl [&_h1]:font-semibold [&_h1]:mt-10 [&_h1]:mb-4
          [&_h2]:font-display [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:mt-10 [&_h2]:mb-3
          [&_h3]:text-base [&_h3]:font-semibold [&_h3]:mt-6 [&_h3]:mb-2
          [&_p]:text-[15px] [&_p]:leading-[1.75] [&_p]:text-foreground/85
          [&_li]:text-[15px] [&_li]:leading-[1.7] [&_li]:text-foreground/85
          [&_ul]:space-y-1.5 [&_ol]:space-y-1.5 [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_li]:marker:text-brand
          [&_strong]:text-foreground
        ">
          <ReactMarkdown>{narrativeMarkdown}</ReactMarkdown>
        </article>

        {/* Footer */}
        <footer className="border-t border-border pt-6 text-xs text-muted-foreground">
          Published {formatDate(publishedAt)}. Prepared by {agencyLabel || 'Pipelight'}.
        </footer>
      </div>
    </div>
  );
}
