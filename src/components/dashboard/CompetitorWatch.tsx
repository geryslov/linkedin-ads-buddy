import { useEffect, useMemo, useState } from 'react';
import { useCompetitorWatch, type AdvertiserCandidate, type Watch, type WatchedAd } from '@/hooks/useCompetitorWatch';
import { WidgetCard } from '@/components/dashboard/widgets';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { ChevronDown, ChevronRight, ExternalLink, Loader2, Plus, RefreshCw, X } from 'lucide-react';
import { cn } from '@/lib/utils';

const DAY = 86_400_000;
const fmtDay = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '—';
const fmtWhen = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtK = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
const band = (a: WatchedAd) =>
  a.impressions_from === null ? null : a.impressions_to === null ? `${fmtK(a.impressions_from)}+` : `${fmtK(a.impressions_from)}–${fmtK(a.impressions_to)}`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const domainOf = (url: string | null) => {
  try { return url ? new URL(url.startsWith('http') ? url : `https://${url}`).hostname.replace(/^www\./, '') : null; } catch { return null; }
};

/* ── Logo: LinkedIn logo, else the website's icon, else initials ── */
function CompanyLogo({ w, size = 32 }: { w: Pick<Watch, 'logoUrl' | 'website' | 'advertiser_name'>; size?: number }) {
  const domain = domainOf(w.website);
  const sources = [w.logoUrl, domain && `https://www.google.com/s2/favicons?domain=${domain}&sz=64`].filter(Boolean) as string[];
  const [i, setI] = useState(0);
  useEffect(() => setI(0), [w.logoUrl, w.website]);
  const box = { height: size, width: size };
  if (i < sources.length)
    return <img src={sources[i]} alt="" style={box} onError={() => setI(i + 1)} className="shrink-0 rounded-lg border border-border bg-card object-contain" />;
  const initials = w.advertiser_name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  return <span style={box} className="shrink-0 rounded-lg bg-secondary grid place-items-center text-[11px] font-semibold text-text-2">{initials}</span>;
}

/* ── Digest of one competitor's recent ads ── */
function digest(ads: WatchedAd[], now = Date.now()) {
  const recent = ads.filter((a) => a.last_impression_at && now - Date.parse(a.last_impression_at) <= 30 * DAY);
  const count = (key: (a: WatchedAd) => string[]) => {
    const m = new Map<string, number>();
    for (const a of recent) for (const k of key(a)) if (k) m.set(k, (m.get(k) ?? 0) + 1);
    return [...m.entries()].sort((x, y) => y[1] - x[1]);
  };
  const launched = (a: WatchedAd) => a.first_impression_at ?? null;
  const thisWeek = ads.filter((a) => launched(a) && now - Date.parse(launched(a)!) <= 7 * DAY).length;
  const lastWeek = ads.filter((a) => launched(a) && now - Date.parse(launched(a)!) > 7 * DAY && now - Date.parse(launched(a)!) <= 14 * DAY).length;
  return {
    running: recent.length,
    formats: count((a) => [a.format]),
    markets: count((a) => a.locations ?? []),
    reach: recent.reduce((s, a) => s + (a.impressions_from ?? 0), 0),
    thisWeek,
    lastWeek,
  };
}

function SummaryLine({ w, formatLabel }: { w: Watch; formatLabel: (f: string) => string }) {
  const d = useMemo(() => digest(w.ads), [w.ads]);
  if (!w.last_checked_at && !w.ads.length) return <span>First check pending</span>;
  if (!d.running) return <span>No ads running in the last 30 days</span>;
  const topFormat = d.formats[0];
  return (
    <span className="truncate">
      {plural(d.running, 'ad')} running
      {topFormat && <> · mostly {formatLabel(topFormat[0]).toLowerCase()}</>}
      {d.markets.length > 0 && <> · {d.markets.slice(0, 3).map(([m]) => m).join(', ')}</>}
    </span>
  );
}

function NewAdCard({ a, formatLabel }: { a: WatchedAd; formatLabel: (f: string) => string }) {
  const reach = band(a);
  return (
    <a href={a.ad_url} target="_blank" rel="noreferrer"
      className="group block rounded-xl border border-border bg-card p-3.5 transition-colors hover:border-input hover:bg-secondary/40">
      <div className="flex items-center justify-between gap-2">
        <span className="rounded-full bg-ink px-2 py-0.5 text-[11px] font-medium text-lime">New</span>
        <ExternalLink className="h-3.5 w-3.5 text-muted-foreground group-hover:text-foreground" />
      </div>
      <p className="mt-2.5 font-medium">{formatLabel(a.format)}</p>
      <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
        {a.first_impression_at ? `Launched ${fmtDay(a.first_impression_at)}` : `Found ${fmtDay(a.first_seen_at)}`}
        {reach && <> · {reach} impressions</>}
      </p>
      <p className="mt-1.5 truncate text-xs text-text-2" title={(a.locations ?? []).join(', ')}>
        {(a.locations ?? []).slice(0, 3).join(', ') || 'Markets not shared'}
      </p>
    </a>
  );
}

function Bars({ title, rows, total, label = (k: string) => k }: { title: string; rows: [string, number][]; total: number; label?: (k: string) => string }) {
  return (
    <div>
      <p className="text-xs font-medium text-muted-foreground">{title}</p>
      <ul className="mt-2 space-y-1.5">
        {rows.slice(0, 4).map(([k, n]) => (
          <li key={k} className="text-sm">
            <div className="flex justify-between gap-2">
              <span className="truncate">{label(k)}</span>
              <span className="tabular-nums text-muted-foreground">{n}</span>
            </div>
            <div className="mt-1 h-1 rounded-full bg-secondary">
              <div className="h-full rounded-full bg-brand/80" style={{ width: `${total ? (n / total) * 100 : 0}%` }} />
            </div>
          </li>
        ))}
        {!rows.length && <li className="text-sm text-muted-foreground">Not shared by LinkedIn</li>}
      </ul>
    </div>
  );
}

function WatchDetail({ w, formatLabel }: { w: Watch; formatLabel: (f: string) => string }) {
  const d = useMemo(() => digest(w.ads), [w.ads]);
  const fresh = w.ads.filter((a) => a.is_new);
  const [showAll, setShowAll] = useState(false);
  const [limit, setLimit] = useState(10);
  const others = w.ads.filter((a) => !a.is_new);
  return (
    <div className="space-y-5 bg-secondary/30 px-5 py-5">
      {fresh.length > 0 && (
        <div>
          <p className="text-sm font-medium">New since the last check</p>
          <div className="mt-2.5 grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
            {fresh.slice(0, 8).map((a) => <NewAdCard key={a.ad_url} a={a} formatLabel={formatLabel} />)}
          </div>
          {fresh.length > 8 && <p className="mt-2 text-xs text-muted-foreground">and {fresh.length - 8} more in the list below</p>}
        </div>
      )}

      <div className="grid gap-5 rounded-xl border border-border bg-card p-4 md:grid-cols-[1fr_1fr_auto]">
        <Bars title="Formats, last 30 days" rows={d.formats} total={d.running} label={formatLabel} />
        <Bars title="Markets" rows={d.markets} total={d.running} />
        <div className="grid grid-cols-3 gap-4 md:grid-cols-1 md:min-w-[150px] md:border-l md:border-border md:pl-5">
          <div>
            <p className="text-xs font-medium text-muted-foreground">Running</p>
            <p className="font-display text-xl font-semibold tabular-nums">{d.running}</p>
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">Launched this week</p>
            <p className="font-display text-xl font-semibold tabular-nums">{d.thisWeek}<span className="ml-1.5 text-xs font-normal text-muted-foreground">vs {d.lastWeek} last week</span></p>
          </div>
          <div>
            <p className="text-xs font-medium text-muted-foreground">Impressions, at least</p>
            <p className="font-display text-xl font-semibold tabular-nums">{fmtK(d.reach)}</p>
          </div>
        </div>
      </div>

      {others.length > 0 && (
        <div>
          <button onClick={() => setShowAll((v) => !v)} className="inline-flex items-center gap-1 text-sm font-medium text-text-2 hover:text-foreground">
            {showAll ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            {showAll ? 'Hide' : 'Show'} the other {plural(others.length, 'ad')}
          </button>
          {showAll && (
            <div className="mt-2.5 overflow-hidden rounded-xl border border-border bg-card">
              <table className="w-full table-fixed text-sm">
                <thead>
                  <tr className="text-left text-[11px] font-medium text-muted-foreground">
                    <th className="px-4 py-2">Format</th>
                    <th className="px-2 py-2 w-[18%]">Launched</th>
                    <th className="px-2 py-2 w-[18%] text-right">Impressions</th>
                    <th className="px-4 py-2 w-[32%]">Markets</th>
                    <th className="w-10" />
                  </tr>
                </thead>
                <tbody>
                  {others.slice(0, limit).map((a) => (
                    <tr key={a.ad_url} className="border-t border-border">
                      <td className="px-4 py-2 truncate">{formatLabel(a.format)}</td>
                      <td className="px-2 py-2 tabular-nums text-text-2">{fmtDay(a.first_impression_at)}</td>
                      <td className="px-2 py-2 text-right tabular-nums text-text-2">{band(a) ?? '—'}</td>
                      <td className="px-4 py-2 truncate text-muted-foreground" title={(a.locations ?? []).join(', ')}>{(a.locations ?? []).slice(0, 3).join(', ') || '—'}</td>
                      <td className="pr-3 text-right">
                        <a href={a.ad_url} target="_blank" rel="noreferrer" title="Open in the Ad Library" className="inline-grid h-7 w-7 place-items-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground">
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {others.length > limit && (
                <button onClick={() => setLimit((n) => n + 20)} className="w-full border-t border-border py-2 text-sm font-medium text-text-2 hover:bg-secondary/50">
                  Show {Math.min(20, others.length - limit)} more
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function WatchRow({ w, checking, open, onToggle, onSeen, onRemove, onCheck, formatLabel }: {
  w: Watch; checking: boolean; open: boolean; onToggle: () => void;
  onSeen: () => void; onRemove: () => void; onCheck: () => void; formatLabel: (f: string) => string;
}) {
  const status = checking ? 'Checking now' : w.last_checked_at ? `Checked ${fmtWhen(w.last_checked_at)}` : 'First check pending';
  return (
    <div className="border-t border-border first:border-t-0">
      <div className="flex items-center gap-3 px-5 py-3">
        <button onClick={onToggle} className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-expanded={open}>
          {open ? <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
          <CompanyLogo w={w} />
          <span className="min-w-0">
            <span className="flex items-center gap-2">
              <span className="truncate font-medium">{w.advertiser_name}</span>
              {w.newCount > 0 && <span className="shrink-0 rounded-full bg-lime px-2 py-0.5 text-xs font-semibold text-ink tabular-nums">{w.newCount} new</span>}
            </span>
            <span className="flex text-xs text-muted-foreground"><SummaryLine w={w} formatLabel={formatLabel} /></span>
          </span>
        </button>
        <span className={cn('hidden md:inline text-xs tabular-nums', w.last_error && !checking ? 'text-warning' : 'text-muted-foreground')} title={w.last_error ?? undefined}>
          {checking && <Loader2 className="mr-1 inline h-3 w-3 animate-spin" />}
          {w.last_error && !checking ? `${status} · ${w.last_error}` : status}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {w.newCount > 0 && <Button size="sm" variant="outline" className="h-7" onClick={onSeen}>Mark seen</Button>}
          <Button size="icon" variant="ghost" className="h-7 w-7" title="Check now" onClick={onCheck} disabled={checking}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          {w.advertiser_url && (
            <Button size="icon" variant="ghost" className="h-7 w-7" title="Company page on LinkedIn" asChild>
              <a href={w.advertiser_url} target="_blank" rel="noreferrer"><ExternalLink className="h-3.5 w-3.5" /></a>
            </Button>
          )}
          <Button size="icon" variant="ghost" className="h-7 w-7 hover:text-destructive" title="Stop watching" onClick={onRemove}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
      {open && <WatchDetail w={w} formatLabel={formatLabel} />}
    </div>
  );
}

type NamePick = { name: string; candidates: AdvertiserCandidate[] };
type BulkState = { total: number; done: number; current: string | null; added: string[]; already: string[]; failed: { name: string; error: string }[] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// One Ad Library lookup per name; ~10 calls a minute for the whole app.
const LOOKUP_SPACING_MS = 6_500;

/** Per-account list of competitors whose new Ad Library ads are flagged. */
export function CompetitorWatch({ accessToken, accountId, formatLabel }: {
  accessToken: string | null; accountId: string | null; formatLabel: (f: string) => string;
}) {
  const { watches, error, checking, add, remove, markSeen, checkNow, checkPending } = useCompetitorWatch(accessToken, accountId, { autoCheck: true });
  const [text, setText] = useState('');
  const [multi, setMulti] = useState(false);
  const [busy, setBusy] = useState(false);
  const [picks, setPicks] = useState<NamePick[]>([]);
  const [bulk, setBulk] = useState<BulkState | null>(null);
  const [openIds, setOpenIds] = useState<Record<number, boolean>>({});

  const names = [...new Set(text.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean))];

  const submit = async () => {
    if (!names.length || busy) return;
    setBusy(true);
    setPicks([]);
    const state: BulkState = { total: names.length, done: 0, current: null, added: [], already: [], failed: [] };
    const newPicks: NamePick[] = [];
    const isBulk = names.length > 1;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (i > 0) await sleep(LOOKUP_SPACING_MS);
      setBulk({ ...state, current: name });
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await add(name, undefined, { check: !isBulk });
          if (r.candidates) newPicks.push({ name, candidates: r.candidates });
          else state.added.push(name);
          break;
        } catch (e) {
          const msg = e instanceof Error ? e.message : 'Could not add';
          if (/already/i.test(msg)) { state.already.push(name); break; }
          if (/busy|429/i.test(msg) && attempt === 0) { await sleep(20_000); continue; }
          state.failed.push({ name, error: msg });
          break;
        }
      }
      state.done = i + 1;
    }
    setBulk({ ...state, current: null });
    setPicks(newPicks);
    setText('');
    setBusy(false);
    // Baseline everything added in this batch, paced by the hook.
    if (isBulk && state.added.length) checkPending();
  };

  const pick = async (p: NamePick, c: AdvertiserCandidate | null) => {
    setPicks((all) => all.filter((x) => x !== p));
    if (!c) return;
    try { await add(c.advertiserName, c.advertiserUrl); } catch (e) {
      setBulk((b) => b && { ...b, failed: [...b.failed, { name: c.advertiserName, error: e instanceof Error ? e.message : 'Could not add' }] });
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
  const isOpen = (w: Watch) => openIds[w.id] ?? false;

  return (
    <WidgetCard
      noPadding
      title={<>Watched competitors{totalNew > 0 && <span className="ml-2 rounded-full bg-lime px-2 py-0.5 align-middle text-xs font-semibold text-ink">{totalNew} new</span>}</>}
      subtitle="Checked when someone opens the dashboard, at most once a day. New means launched since the last check"
      toolbar={totalNew > 0 ? <Button size="sm" variant="outline" onClick={() => markSeen()}>Mark all seen</Button> : undefined}
    >
      <form className="px-5 pb-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="flex flex-wrap items-start gap-2">
          {multi ? (
            <Textarea
              className="min-h-[96px] max-w-md"
              placeholder={'One competitor per line\nGong\nClari\nOutreach'}
              value={text}
              onChange={(e) => setText(e.target.value)}
              aria-label="Competitor names"
              disabled={busy}
            />
          ) : (
            <Input
              className="max-w-sm"
              placeholder="Competitor name, or several separated by commas"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={(e) => { if (/\n/.test(e.clipboardData.getData('text'))) setMulti(true); }}
              aria-label="Competitor names"
              disabled={busy}
            />
          )}
          <Button type="submit" disabled={busy || !names.length}>
            {busy ? <Loader2 className="animate-spin" /> : <Plus />}
            {names.length > 1 ? `Watch ${names.length}` : 'Watch'}
          </Button>
          <Button type="button" variant="ghost" onClick={() => setMulti((m) => !m)} disabled={busy}>
            {multi ? 'Single line' : 'Paste a list'}
          </Button>
        </div>

        {bulk && (
          <p className="mt-2.5 text-sm text-text-2 tabular-nums" aria-live="polite">
            {bulk.current
              ? <>Looking up {bulk.current} ({bulk.done + 1} of {bulk.total}). Paced to LinkedIn's limit, about 7 seconds each</>
              : <>
                  {bulk.added.length > 0 && <>Added {bulk.added.length}. </>}
                  {bulk.already.length > 0 && <>Already watched: {bulk.already.join(', ')}. </>}
                  {picks.length > 0 && <>{plural(picks.length, 'name')} need you to pick the company below. </>}
                  {bulk.failed.length > 0 && <span className="text-destructive">Failed: {bulk.failed.map((f) => `${f.name} (${f.error})`).join(', ')}</span>}
                </>}
          </p>
        )}
      </form>

      {picks.map((p) => (
        <div key={p.name} className="mx-5 mb-3 rounded-xl bg-secondary/60 p-4">
          <p className="text-sm font-medium">
            {p.candidates.length ? <>No exact match for “{p.name}”. Which company?</> : <>LinkedIn found no advertiser called “{p.name}”</>}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {p.candidates.map((c) => (
              <Button key={c.advertiserUrl || c.advertiserName} size="sm" variant="outline" onClick={() => pick(p, c)}>
                {c.advertiserName}
                <span className="text-muted-foreground tabular-nums">{c.ads} ads</span>
              </Button>
            ))}
            <Button size="sm" variant="ghost" onClick={() => pick(p, null)}>Skip</Button>
          </div>
        </div>
      ))}

      {error && <p className="px-5 pb-4 text-sm text-destructive">{error}</p>}
      {watches === null && !error && <p className="px-5 pb-5 text-sm text-muted-foreground">Loading competitors</p>}
      {watches?.length === 0 && (
        <p className="px-5 pb-5 text-sm text-muted-foreground">
          No competitors yet. Add one or paste a list; their current ads become the baseline and anything launched after that is flagged here.
        </p>
      )}
      {!!watches?.length && (
        <div className="border-t border-border">
          {[...watches].sort((a, b) => b.newCount - a.newCount).map((w) => (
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
