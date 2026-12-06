import { useState } from 'react';
import { useCompetitorWatch, type AdvertiserCandidate, type Watch, type WatchedAd } from '@/hooks/useCompetitorWatch';
import { WidgetCard } from '@/components/dashboard/widgets';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ChevronDown, ChevronRight, ExternalLink, Loader2, Plus, RefreshCw, X } from 'lucide-react';
import { cn } from '@/lib/utils';

const fmtDay = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';
const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
const band = (a: WatchedAd) =>
  a.impressions_from === null ? '—' : a.impressions_to === null ? `${fmtK(a.impressions_from)}+` : `${fmtK(a.impressions_from)}–${fmtK(a.impressions_to)}`;

function AdRows({ ads, formatLabel }: { ads: WatchedAd[]; formatLabel: (f: string) => string }) {
  if (!ads.length) return <p className="px-5 pb-4 text-sm text-muted-foreground">No ads stored yet</p>;
  return (
    <table className="w-full table-fixed text-sm">
      <thead>
        <tr className="text-left text-[11px] font-medium text-muted-foreground">
          <th className="px-5 py-2 w-[28%]">Ad</th>
          <th className="px-2 py-2">Format</th>
          <th className="px-2 py-2" title="LinkedIn's first impression date. Often missing in the Ad Library">LinkedIn first seen</th>
          <th className="px-2 py-2" title="When the daily check first found it">Found</th>
          <th className="px-2 py-2 text-right">Impressions</th>
          <th className="px-5 py-2">Locations</th>
        </tr>
      </thead>
      <tbody>
        {ads.map((a) => (
          <tr key={a.ad_url} className={cn('border-t border-border', a.is_new && 'bg-lime/25')}>
            <td className="px-5 py-2">
              <a href={a.ad_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-primary hover:underline">
                {a.is_new && <span className="rounded-full bg-ink px-1.5 py-px text-[11px] font-medium text-lime">New</span>}
                <span className="tabular-nums">{a.ad_id ?? 'View'}</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            </td>
            <td className="px-2 py-2 truncate">{formatLabel(a.format)}</td>
            <td className="px-2 py-2 tabular-nums">{fmtDay(a.first_impression_at)}</td>
            <td className="px-2 py-2 tabular-nums">{fmtDay(a.first_seen_at)}</td>
            <td className="px-2 py-2 tabular-nums text-right">{band(a)}</td>
            <td className="px-5 py-2 truncate text-muted-foreground" title={(a.locations ?? []).join(', ')}>
              {(a.locations ?? []).slice(0, 3).join(', ') || '—'}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function WatchRow({ w, checking, open, onToggle, onSeen, onRemove, onCheck, formatLabel }: {
  w: Watch; checking: boolean; open: boolean; onToggle: () => void;
  onSeen: () => void; onRemove: () => void; onCheck: () => void; formatLabel: (f: string) => string;
}) {
  const status = checking
    ? 'Checking now'
    : w.last_checked_at ? `Checked ${fmtWhen(w.last_checked_at)}` : 'First check pending';
  return (
    <div className="border-t border-border first:border-t-0">
      <div className="flex items-center gap-3 px-5 py-3">
        <button onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={open}>
          {open ? <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
          <span className="truncate font-medium">{w.advertiser_name}</span>
          {w.newCount > 0 && (
            <span className="shrink-0 rounded-full bg-lime px-2 py-0.5 text-xs font-semibold text-ink tabular-nums">{w.newCount} new</span>
          )}
        </button>
        <span className={cn('hidden sm:inline text-xs tabular-nums', w.last_error && !checking ? 'text-warning' : 'text-muted-foreground')} title={w.last_error ?? undefined}>
          {checking && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}
          {w.last_error && !checking ? `${status} · ${w.last_error}` : status}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {w.newCount > 0 && <Button size="sm" variant="outline" className="h-7" onClick={onSeen}>Mark seen</Button>}
          <Button size="icon" variant="ghost" className="h-7 w-7" title="Check now" onClick={onCheck} disabled={checking}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          {w.advertiser_url && (
            <Button size="icon" variant="ghost" className="h-7 w-7" title="Company page" asChild>
              <a href={w.advertiser_url} target="_blank" rel="noreferrer"><ExternalLink className="h-3.5 w-3.5" /></a>
            </Button>
          )}
          <Button size="icon" variant="ghost" className="h-7 w-7 hover:text-destructive" title="Stop watching" onClick={onRemove}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      {open && <AdRows ads={w.ads} formatLabel={formatLabel} />}
    </div>
  );
}

/** Per-account list of competitors whose new Ad Library ads are flagged. */
export function CompetitorWatch({ accessToken, accountId, formatLabel }: {
  accessToken: string | null; accountId: string | null; formatLabel: (f: string) => string;
}) {
  const { watches, error, checking, add, remove, markSeen, checkNow } = useCompetitorWatch(accessToken, accountId, { autoCheck: true });
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<AdvertiserCandidate[] | null>(null);
  const [openIds, setOpenIds] = useState<Record<number, boolean>>({});

  const submit = async (advertiser: string, advertiserUrl?: string) => {
    if (!advertiser.trim()) return;
    setBusy(true); setAddError(null);
    try {
      const r = await add(advertiser.trim(), advertiserUrl);
      setCandidates(r.candidates);
      if (!r.candidates) setName('');
    } catch (e) {
      setAddError(e instanceof Error ? e.message : 'Could not add');
    } finally {
      setBusy(false);
    }
  };

  if (!accountId) {
    return (
      <WidgetCard title="Watched competitors" subtitle="Pick an ad account to keep its competitor list">
        <p className="text-sm text-muted-foreground">No account selected</p>
      </WidgetCard>
    );
  }

  const totalNew = (watches ?? []).reduce((s, w) => s + w.newCount, 0);
  const isOpen = (w: Watch) => openIds[w.id] ?? w.newCount > 0;

  return (
    <WidgetCard
      noPadding
      title={<>Watched competitors{totalNew > 0 && <span className="ml-2 rounded-full bg-lime px-2 py-0.5 align-middle text-xs font-semibold text-ink">{totalNew} new</span>}</>}
      subtitle="Checked when someone opens the dashboard, at most once a day. New means launched since the last check"
      toolbar={totalNew > 0 ? <Button size="sm" variant="outline" onClick={() => markSeen()}>Mark all seen</Button> : undefined}
    >
      <form className="flex flex-wrap gap-2 px-5 pb-4" onSubmit={(e) => { e.preventDefault(); submit(name); }}>
        <Input className="max-w-xs" placeholder="Competitor name, e.g. Gong" value={name} onChange={(e) => setName(e.target.value)} aria-label="Competitor name" />
        <Button type="submit" disabled={busy || !name.trim()}>
          {busy ? <Loader2 className="animate-spin" /> : <Plus />}
          Watch
        </Button>
        {addError && <p className="basis-full text-sm text-destructive">{addError}</p>}
      </form>

      {candidates && (
        <div className="mx-5 mb-4 rounded-xl bg-secondary/60 p-4">
          <p className="text-sm font-medium">
            {candidates.length ? 'No exact match. Which company did you mean?' : 'LinkedIn found no advertiser with that name'}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {candidates.map((c) => (
              <Button key={c.advertiserUrl || c.advertiserName} size="sm" variant="outline" onClick={() => submit(c.advertiserName, c.advertiserUrl)}>
                {c.advertiserName}
                <span className="text-muted-foreground tabular-nums">{c.ads} ads</span>
              </Button>
            ))}
            <Button size="sm" variant="ghost" onClick={() => setCandidates(null)}>Cancel</Button>
          </div>
        </div>
      )}

      {error && <p className="px-5 pb-4 text-sm text-destructive">{error}</p>}
      {watches === null && !error && <p className="px-5 pb-5 text-sm text-muted-foreground">Loading competitors</p>}
      {watches?.length === 0 && (
        <p className="px-5 pb-5 text-sm text-muted-foreground">
          No competitors yet. Add one and its current ads become the baseline; anything launched after that is flagged here.
        </p>
      )}
      {!!watches?.length && (
        <div className="border-t border-border">
          {watches.map((w) => (
            <WatchRow
              key={w.id}
              w={w}
              checking={checking === w.id}
              open={isOpen(w)}
              onToggle={() => setOpenIds((o) => ({ ...o, [w.id]: !isOpen(w) }))}
              onSeen={() => markSeen(w.id)}
              onRemove={() => { if (confirm(`Stop watching ${w.advertiser_name}? Its stored ads are deleted.`)) remove(w.id); }}
              onCheck={() => checkNow(w.id)}
              formatLabel={formatLabel}
            />
          ))}
        </div>
      )}
    </WidgetCard>
  );
}

/** Renders nothing: checks the selected account's competitors when the dashboard opens. */
export function CompetitorWatchChecker({ accessToken, accountId }: { accessToken: string | null; accountId: string | null }) {
  useCompetitorWatch(accessToken, accountId, { autoCheck: true });
  return null;
}
