import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Papa from "papaparse";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { WidgetCard } from "./widgets";
import { FileUp, X } from "lucide-react";
import {
  detectCrmColumns,
  matchAccounts,
  summarizeInfluence,
  toCrmRows,
  type CrmColumns,
  type InfluenceTouches,
  type RankedItem,
  type ReachedCompany,
} from "@/lib/crmInfluence";

/*
 * Overview → CRM influence. Upload a CRM export (accounts or deals), match it to
 * the companies the ads reached in the selected period, and read the outcome at a
 * glance: accounts influenced, the campaigns and ads that reached them most, and —
 * when the CSV has amount and stage — pipeline against the period's spend.
 * The full drill-down stays in the Influence Matcher tab.
 */

type Money = (n: number | null, exact?: boolean) => string;
const NONE = "__none__";
const COLUMN_LABEL: Record<keyof CrmColumns, string> = {
  name: "Company",
  domain: "Website / email",
  amount: "Amount",
  stage: "Deal stage",
  date: "Deal date",
  id: "Deal ID",
};

// Per account + period, for the session: changing period and back is instant.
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

/** Every company the ads reached in the period, paged the same way as the Influence Matcher. */
async function loadReached(accessToken: string, accountId: string, dateRange: { start: string; end: string }): Promise<ReachedCompany[]> {
  const out: ReachedCompany[] = [];
  for (let offset = 0; offset < 40000; offset += 2000) {
    const d = await edge<{ elements?: Record<string, string | number | null>[]; metadata?: { hasMore?: boolean } }>("get_company_demographic", accessToken, {
      accountId, dateRange, timeGranularity: "ALL", offset, limit: 2000,
    });
    for (const el of d.elements ?? []) {
      out.push({
        entityUrn: String(el.entityUrn || ""),
        entityName: String(el.entityName || ""),
        website: el.website ? String(el.website) : null,
        impressions: Number(el.impressions || 0),
        clicks: Number(el.clicks || 0),
        engagements: Number(el.engagements || 0),
        spent: parseFloat(String(el.costInLocalCurrency || "0")) || 0,
      });
    }
    if (!d.metadata?.hasMore || !(d.elements ?? []).length) break;
  }
  return out;
}

const fmtInt = (n: number) => new Intl.NumberFormat().format(Math.round(n));
const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(a / b < 0.1 ? 1 : 0)}%` : "—");
const plural = (n: number, w: string) => `${fmtInt(n)} ${w}${n === 1 ? "" : "s"}`;

export function CrmInfluence({
  accessToken,
  accountId,
  dateRange,
  campaignIds,
  periodSpend,
  money,
  campaignTag,
}: {
  accessToken: string | null;
  accountId: string | null;
  dateRange: { start: string; end: string };
  /** Campaigns that delivered in the period, biggest spend first. */
  campaignIds: string[];
  periodSpend: number;
  money: Money;
  campaignTag: (id: string) => ReactNode;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; headers: string[]; records: Record<string, string>[] } | null>(null);
  const [cols, setCols] = useState<CrmColumns | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [reached, setReached] = useState<ReachedCompany[] | null>(null);
  const [touches, setTouches] = useState<InfluenceTouches | null>(null);
  const [touchError, setTouchError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const onFile = (f: File) => {
    setParseError(null);
    Papa.parse<Record<string, string>>(f, {
      header: true,
      skipEmptyLines: true,
      complete: (res) => {
        const headers = (res.meta.fields ?? []).filter(Boolean);
        const detected = detectCrmColumns(headers);
        if (!detected.name && !detected.domain) {
          setParseError("No company or website column found. The CSV needs a column like Company, Account name, Website or Domain");
          return;
        }
        setFile({ name: f.name, headers, records: res.data });
        setCols(detected);
      },
      error: (err) => setParseError(`Could not read the CSV: ${err.message}`),
    });
  };

  const rows = useMemo(() => (file && cols ? toCrmRows(file.records, cols) : []), [file, cols]);

  // Companies reached in the period: loads once a CSV is in.
  const key = `${accountId}|${dateRange.start}|${dateRange.end}`;
  useEffect(() => {
    if (!file || !accessToken || !accountId) return;
    let cancelled = false;
    setReached(null);
    setLoadError(null);
    cached(`${key}|reached`, () => loadReached(accessToken, accountId, dateRange))
      .then((r) => !cancelled && setReached(r))
      .catch((e) => !cancelled && setLoadError(e instanceof Error ? e.message : "Could not load the companies reached"));
    return () => {
      cancelled = true;
    };
  }, [file !== null, accessToken, accountId, key]); // eslint-disable-line react-hooks/exhaustive-deps

  const accounts = useMemo(() => (reached ? matchAccounts(rows, reached) : null), [rows, reached]);
  const orgIds = useMemo(
    () => [...new Set((accounts ?? []).map((a) => a.orgId).filter(Boolean) as string[])].sort().slice(0, 2000),
    [accounts],
  );
  const orgKey = orgIds.join(",");

  // Which campaigns and ads reached the matched accounts.
  useEffect(() => {
    if (!accessToken || !accountId || !accounts) return;
    if (orgIds.length === 0 || campaignIds.length === 0) {
      setTouches({ campaigns: [], ads: [] });
      return;
    }
    let cancelled = false;
    setTouches(null);
    setTouchError(null);
    cached(`${key}|touches|${orgKey}`, () =>
      edge<InfluenceTouches>("get_overview_influence", accessToken, { accountId, dateRange, campaignIds, orgIds }),
    )
      .then((t) => !cancelled && setTouches(t))
      .catch((e) => {
        if (cancelled) return;
        setTouchError(e instanceof Error ? e.message : "Could not load campaigns and ads");
        setTouches({ campaigns: [], ads: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [accessToken, accountId, key, orgKey, campaignIds.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps

  const periodStart = useMemo(() => {
    const [y, m, d] = dateRange.start.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  }, [dateRange.start]);
  const summary = useMemo(
    () => (accounts && cols ? summarizeInfluence(accounts, touches, periodStart, cols) : null),
    [accounts, touches, periodStart, cols],
  );

  const clear = () => {
    setFile(null);
    setCols(null);
    setReached(null);
    setTouches(null);
    setParseError(null);
    if (fileRef.current) fileRef.current.value = "";
  };

  const input = (
    <input
      ref={fileRef}
      type="file"
      accept=".csv,text/csv"
      className="hidden"
      onChange={(e) => e.target.files?.[0] && onFile(e.target.files[0])}
    />
  );

  if (!file || !cols) {
    return (
      <WidgetCard title="CRM influence" subtitle="Match a CRM export to the accounts your ads reached in this period">
        {input}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-lg border border-dashed border-border px-4 py-4">
          <p className="text-sm text-muted-foreground max-w-prose">
            Upload accounts or deals as CSV. A company name or website is enough; add amount and deal stage to see pipeline against spend
          </p>
          <Button size="sm" variant="outline" onClick={() => fileRef.current?.click()} className="shrink-0">
            <FileUp className="h-4 w-4 mr-1.5" />
            Upload CSV
          </Button>
        </div>
        {parseError && <p className="mt-2 text-xs text-destructive">{parseError}</p>}
      </WidgetCard>
    );
  }

  const setCol = (k: keyof CrmColumns, v: string) => setCols({ ...cols, [k]: v === NONE ? null : v });
  const s = summary;

  return (
    <WidgetCard
      title="CRM influence"
      subtitle={`${file.name} · ${plural(rows.length, "row")} · reached in ${dateRange.start} → ${dateRange.end}`}
      toolbar={
        <>
          {input}
          <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()}>Replace</Button>
          <Button size="icon" variant="ghost" className="h-8 w-8" onClick={clear} aria-label="Remove CSV">
            <X className="h-4 w-4" />
          </Button>
        </>
      }
    >
      {/* Column mapping, auto-detected and editable */}
      <div className="flex flex-wrap gap-x-4 gap-y-2 pb-4 mb-4 border-b border-border/60">
        {(Object.keys(COLUMN_LABEL) as (keyof CrmColumns)[]).map((k) => (
          <label key={k} className="flex items-center gap-2 text-xs text-muted-foreground">
            {COLUMN_LABEL[k]}
            <Select value={cols[k] ?? NONE} onValueChange={(v) => setCol(k, v)}>
              <SelectTrigger className="h-7 w-[140px] text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE}>None</SelectItem>
                {file.headers.map((h) => (
                  <SelectItem key={h} value={h}>{h}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        ))}
      </div>

      {loadError ? (
        <p className="text-sm text-destructive">{loadError}</p>
      ) : !s ? (
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">Loading the companies your ads reached…</p>
          <Skeleton className="h-16 w-full" />
        </div>
      ) : (
        <div className="space-y-6">
          {/* Headline numbers */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-px bg-border/60 rounded-lg overflow-hidden border border-border/60">
            <Kpi label="Accounts influenced" value={fmtInt(s.influenced)} sub={`of ${fmtInt(s.crmAccounts)} in the CSV · ${pct(s.influenced, s.crmAccounts)}`} />
            <Kpi label="Engaged" value={fmtInt(s.engaged)} sub={`clicked or engaged · ${pct(s.engaged, s.influenced)} of influenced`} />
            <Kpi label="Spend on these accounts" value={money(s.spendOnInfluenced)} sub={`${pct(s.spendOnInfluenced, periodSpend)} of ${money(periodSpend)} spent`} />
            {s.hasAmount ? (
              <Kpi
                label="Pipeline influenced"
                value={money(s.pipelineInfluenced)}
                sub={periodSpend > 0 ? `${(s.pipelineInfluenced / periodSpend).toFixed(1)}× the period's spend` : `of ${money(s.pipelineTotal)} in the CSV`}
              />
            ) : (
              <Kpi label="Pipeline" value="—" sub="Map an amount column to compare with spend" />
            )}
          </div>

          {s.hasAmount && (s.wonTotal > 0 || s.hasStage) && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-px bg-border/60 rounded-lg overflow-hidden border border-border/60">
              <Kpi label="Won, influenced" value={money(s.wonInfluenced)} sub={`of ${money(s.wonTotal)} won in the CSV`} />
              <Kpi label="Return on spend" value={periodSpend > 0 && s.wonInfluenced > 0 ? `${(s.wonInfluenced / periodSpend).toFixed(1)}×` : "—"} sub="Won influenced ÷ period spend" />
              <Kpi label="Open pipeline, influenced" value={money(s.openInfluenced)} sub={`${pct(s.openInfluenced, s.pipelineInfluenced)} of influenced pipeline`} />
              <Kpi label="Share of CSV pipeline" value={pct(s.pipelineInfluenced, s.pipelineTotal)} sub={`${money(s.pipelineTotal)} open and won`} />
            </div>
          )}

          {/* Campaigns and ads that reached them */}
          <div className="grid gap-6 lg:grid-cols-2">
            <section className="space-y-2">
              <h4 className="text-xs font-medium text-muted-foreground">Campaigns that influenced the most</h4>
              {touches === null ? (
                <ListLoading />
              ) : (
                <RankedList items={s.campaigns} total={s.influenced} hasAmount={s.hasAmount} money={money} render={(it) => campaignTag(it.id)} />
              )}
            </section>
            <section className="space-y-2">
              <h4 className="text-xs font-medium text-muted-foreground">Ads that influenced the most</h4>
              {touches === null ? (
                <ListLoading />
              ) : (
                <RankedList
                  items={s.ads}
                  total={s.influenced}
                  hasAmount={s.hasAmount}
                  money={money}
                  render={(it) => (
                    <span className="flex items-center gap-2 min-w-0">
                      {it.imageUrl ? (
                        <img src={it.imageUrl} alt="" className="h-7 w-7 rounded object-cover shrink-0 bg-muted" loading="lazy" />
                      ) : (
                        <span className="h-7 w-7 rounded bg-muted shrink-0" />
                      )}
                      <span className="truncate text-sm" title={it.name}>{it.name}</span>
                    </span>
                  )}
                />
              )}
            </section>
          </div>
          {touchError && <p className="text-xs text-destructive">{touchError}</p>}

          {/* Deal stages */}
          {s.hasStage && s.stages.length > 0 && (
            <section className="space-y-2">
              <h4 className="text-xs font-medium text-muted-foreground">By deal stage</h4>
              <div className="overflow-x-auto">
                <table className="w-full text-sm tabular-nums">
                  <thead>
                    <tr className="text-xs text-muted-foreground text-right">
                      <th className="text-left font-normal py-1.5">Stage</th>
                      <th className="font-normal py-1.5">Deals</th>
                      <th className="font-normal py-1.5">Influenced</th>
                      {s.hasAmount && <th className="font-normal py-1.5">Amount</th>}
                      {s.hasAmount && <th className="font-normal py-1.5">Influenced amount</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60">
                    {s.stages.map((st) => (
                      <tr key={st.stage} className="text-right">
                        <td className="text-left py-1.5">
                          {st.stage}
                          {st.kind !== "open" && <span className="ml-2 text-[11px] text-muted-foreground">{st.kind}</span>}
                        </td>
                        <td className="py-1.5">{fmtInt(st.deals)}</td>
                        <td className="py-1.5">
                          {fmtInt(st.dealsInfluenced)} <span className="text-xs text-muted-foreground">{pct(st.dealsInfluenced, st.deals)}</span>
                        </td>
                        {s.hasAmount && <td className="py-1.5">{money(st.amount)}</td>}
                        {s.hasAmount && <td className="py-1.5">{money(st.amountInfluenced)}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <p className="text-xs text-muted-foreground max-w-prose">
            Influenced means the account was in the CSV and saw a paid impression in this period, matched by website first, then company name.
            {s.dealsBeforePeriod > 0 && ` ${plural(s.dealsBeforePeriod, "deal")} dated before the period aren't counted.`}
            {" "}Lost deals aren't counted as pipeline. Campaigns and ads share accounts, so their pipeline overlaps and doesn't add up.
            {" "}LinkedIn hides companies below its privacy threshold. Amounts are read as they appear in the CSV, without currency conversion.
          </p>
        </div>
      )}
    </WidgetCard>
  );
}

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="bg-card px-4 py-3 space-y-0.5 min-w-0">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-lg font-semibold tabular-nums">{value}</p>
      <p className="text-[11px] text-muted-foreground leading-snug">{sub}</p>
    </div>
  );
}

function ListLoading() {
  return (
    <div className="space-y-2">
      {[0, 1, 2, 3].map((i) => (
        <Skeleton key={i} className="h-8 w-full" />
      ))}
    </div>
  );
}

function RankedList({
  items,
  total,
  hasAmount,
  money,
  render,
}: {
  items: RankedItem[];
  total: number;
  hasAmount: boolean;
  money: Money;
  render: (it: RankedItem) => ReactNode;
}) {
  if (items.length === 0) return <p className="text-sm text-muted-foreground">None of the matched accounts were reached</p>;
  const top = items.slice(0, 8);
  const max = Math.max(...top.map((i) => i.accounts), 1);
  return (
    <ul className="space-y-2.5">
      {top.map((it) => (
        <li key={it.id} className="space-y-1">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1">{render(it)}</div>
            <div className="shrink-0 text-right tabular-nums">
              <p className="text-sm font-medium">{plural(it.accounts, "account")}</p>
              <p className="text-[11px] text-muted-foreground">
                {fmtInt(it.engaged)} engaged{hasAmount && it.pipeline > 0 ? ` · ${money(it.pipeline)} pipeline` : ""}
              </p>
            </div>
          </div>
          <div className="h-1 rounded-full bg-muted overflow-hidden" title={`${pct(it.accounts, total)} of influenced accounts`}>
            <div className="h-full rounded-full bg-primary/70" style={{ width: `${(it.accounts / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}
