import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { AlertCircle, ArrowRightLeft, CheckCircle2, Copy, Download, MinusCircle } from 'lucide-react';

export interface TargetingFacetStat {
  facet: string;
  existing: number;
  requested: number;
  willAdd: number;
  total: number;
  room: number;
  overLimit: boolean;
  dropped: number;
}

export interface TargetingMove {
  facet: string;
  urns: string[];
  from: 'include' | 'exclude';
  to: 'include' | 'exclude';
}

export interface TargetingReportRow {
  campaignId: string;
  success: boolean;
  message: string;
  errorCode?: string;
  facets?: TargetingFacetStat[];
  moves?: TargetingMove[];
  rejectedFacets?: string[];
}

type Status = 'updated' | 'partial' | 'skipped' | 'failed';
type Filter = 'all' | Status | 'moved';

export const facetName = (facet: string) => {
  const key = facet.split(':').pop() || facet;
  return key.charAt(0).toUpperCase() + key.slice(1);
};

const statusOf = (r: TargetingReportRow): Status =>
  r.success
    ? (r.rejectedFacets?.length ? 'partial' : 'updated')
    : r.errorCode === 'FACET_LIMIT_EXCEEDED' ? 'skipped' : 'failed';

const STATUS_LABEL: Record<Status, string> = {
  updated: 'Updated', partial: 'Partially updated', skipped: 'Skipped', failed: 'Failed',
};

const side = (s: 'include' | 'exclude') => (s === 'include' ? 'inclusions' : 'exclusions');

export function describeMove(m: TargetingMove, nameFor: (urn: string) => string) {
  return `${facetName(m.facet)}: moved ${m.urns.length} from ${side(m.from)} to ${side(m.to)} — ${m.urns.map(nameFor).join(', ')}`;
}

function describeFacet(f: TargetingFacetStat, mode: 'add' | 'replace' | 'exclude') {
  const verb = mode === 'exclude' ? 'excluded' : mode === 'replace' ? 'set' : 'added';
  if (mode === 'replace') return `${facetName(f.facet)}: ${verb} to ${f.total} value${f.total === 1 ? '' : 's'}`;
  const already = f.requested - f.willAdd - f.dropped;
  const parts = [`${f.willAdd} ${verb}`];
  if (already > 0) parts.push(`${already} already there`);
  if (f.dropped > 0) parts.push(`${f.dropped} left out (limit)`);
  return `${facetName(f.facet)}: ${parts.join(', ')} → ${f.total} total`;
}

interface Props {
  rows: TargetingReportRow[];
  campaignName: (id: string) => string;
  nameFor: (urn: string) => string;
  mode: 'add' | 'replace' | 'exclude';
  title?: string;
  onDismiss?: () => void;
}

/** Full, unabridged per-campaign report for bulk targeting changes. */
export function TargetingChangeReport({ rows, campaignName, nameFor, mode, title = 'Result', onDismiss }: Props) {
  const { toast } = useToast();
  const [filter, setFilter] = useState<Filter>('all');

  const counts = useMemo(() => {
    const c = { all: rows.length, updated: 0, partial: 0, skipped: 0, failed: 0, moved: 0 };
    for (const r of rows) {
      c[statusOf(r)] += 1;
      if (r.moves?.length) c.moved += 1;
    }
    return c;
  }, [rows]);

  const visible = useMemo(() => {
    const filtered = rows.filter((r) =>
      filter === 'all' ? true : filter === 'moved' ? !!r.moves?.length : statusOf(r) === filter);
    const order: Record<Status, number> = { failed: 0, skipped: 1, partial: 2, updated: 3 };
    return [...filtered].sort((a, b) =>
      order[statusOf(a)] - order[statusOf(b)] || campaignName(a.campaignId).localeCompare(campaignName(b.campaignId)));
  }, [rows, filter, campaignName]);

  const detailLines = (r: TargetingReportRow) => {
    const lines: string[] = [];
    if (r.success || r.errorCode === 'FACET_LIMIT_EXCEEDED') {
      for (const f of r.facets || []) lines.push(describeFacet(f, mode));
    }
    for (const m of r.moves || []) lines.push(describeMove(m, nameFor));
    if (!r.success || r.rejectedFacets?.length || (r.message && r.message !== 'Updated')) lines.push(r.message);
    return lines;
  };

  const exportRows = () => [...rows]
    .sort((a, b) => campaignName(a.campaignId).localeCompare(campaignName(b.campaignId)))
    .map((r) => ({
      status: STATUS_LABEL[statusOf(r)],
      campaign: campaignName(r.campaignId),
      campaignId: r.campaignId,
      changes: (r.facets || []).map((f) => describeFacet(f, mode)).join(' | '),
      moved: (r.moves || []).map((m) => describeMove(m, nameFor)).join(' | '),
      message: r.success && r.message === 'Updated' ? '' : r.message,
    }));

  const copyReport = () => {
    const header = 'Status\tCampaign\tCampaign ID\tChanges\tMoved\tMessage';
    const text = [header, ...exportRows().map((r) =>
      [r.status, r.campaign, r.campaignId, r.changes, r.moved, r.message].join('\t'))].join('\n');
    navigator.clipboard.writeText(text);
    toast({ title: 'Report copied', description: `${rows.length} campaign(s) copied — paste into a spreadsheet.` });
  };

  const downloadCsv = () => {
    const esc = (v: string) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Status', 'Campaign', 'Campaign ID', 'Changes', 'Moved', 'Message'];
    const csv = [header.map(esc).join(','), ...exportRows().map((r) =>
      [r.status, r.campaign, r.campaignId, r.changes, r.moved, r.message].map(esc).join(','))].join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `targeting-report-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const chips: Array<{ key: Filter; label: string }> = [
    { key: 'all', label: 'All' },
    { key: 'updated', label: 'Updated' },
    { key: 'partial', label: 'Partial' },
    { key: 'moved', label: 'Moved values' },
    { key: 'skipped', label: 'Skipped' },
    { key: 'failed', label: 'Failed' },
  ];

  return (
    <div className="rounded-lg border border-border bg-muted/40 p-3" data-testid="targeting-report">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold">
          {title} — {counts.updated + counts.partial} of {rows.length} campaigns updated
          {counts.skipped > 0 && `, ${counts.skipped} skipped`}
          {counts.failed > 0 && `, ${counts.failed} failed`}
          {counts.moved > 0 && ` · values moved on ${counts.moved}`}
        </span>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={copyReport}>
            <Copy className="h-3 w-3" /> Copy
          </Button>
          <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={downloadCsv}>
            <Download className="h-3 w-3" /> CSV
          </Button>
          {onDismiss && (
            <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={onDismiss}>Dismiss</Button>
          )}
        </div>
      </div>

      <div className="mt-2 flex flex-wrap gap-1.5">
        {chips.filter((c) => c.key === 'all' || counts[c.key] > 0).map((c) => (
          <button
            key={c.key}
            onClick={() => setFilter(c.key)}
            className={`rounded-full border px-2.5 py-0.5 text-[11px] ${filter === c.key
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-border bg-background text-muted-foreground hover:text-foreground'}`}
          >
            {c.label} ({counts[c.key]})
          </button>
        ))}
      </div>

      <ul className="mt-2 max-h-[60vh] space-y-1.5 overflow-y-auto pr-1">
        {visible.map((r) => {
          const status = statusOf(r);
          const tone = status === 'updated'
            ? 'border-emerald-500/30 bg-emerald-500/5'
            : status === 'partial' || status === 'skipped'
              ? 'border-amber-500/30 bg-amber-500/5'
              : 'border-destructive/30 bg-destructive/5';
          const Icon = status === 'updated' ? CheckCircle2 : status === 'failed' ? AlertCircle : MinusCircle;
          const lines = detailLines(r);
          return (
            <li key={r.campaignId} className={`rounded-md border px-2.5 py-2 text-xs ${tone}`}>
              <div className="flex items-start gap-2">
                <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${status === 'updated' ? 'text-emerald-500' : status === 'failed' ? 'text-destructive' : 'text-amber-500'}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium break-words">{campaignName(r.campaignId)}</span>
                    <span className="text-[10px] uppercase tracking-wide text-muted-foreground">{STATUS_LABEL[status]}</span>
                  </div>
                  {lines.length > 0 && (
                    <ul className="mt-1 space-y-0.5 text-muted-foreground">
                      {lines.map((line, i) => (
                        <li key={i} className="flex gap-1.5 break-words">
                          {line.includes(': moved ') && <ArrowRightLeft className="mt-0.5 h-3 w-3 shrink-0 text-primary" />}
                          <span>{line}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
