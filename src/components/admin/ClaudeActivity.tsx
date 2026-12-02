import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { format, formatDistanceToNow } from "date-fns";
import { ChevronDown, ChevronRight, RefreshCw } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";

interface McpCall {
  id: number;
  member_id: string | null;
  action: string;
  account_id: string | null;
  params: Record<string, unknown> | null;
  ok: boolean;
  status: number | null;
  duration_ms: number | null;
  created_at: string;
}

interface Member {
  member_id: string;
  first_name: string | null;
  last_name: string | null;
  ad_accounts: { id: string; name: string }[] | null;
}

const linkedinToken = () => {
  try {
    return localStorage.getItem("linkedin_access_token");
  } catch {
    return null;
  }
};

// get_campaign_analytics → "Campaign analytics"
const toolLabel = (action: string) => {
  const words = action.replace(/^get_/, "").replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

// A short, readable summary of the inputs Claude passed (dates, pivot, counts).
const SKIP_KEYS = new Set(["accountId", "account_id", "accountIds"]);
function describeParams(p: Record<string, unknown> | null): string {
  if (!p) return "";
  const parts: string[] = [];
  const range = (p.dateRange ?? null) as { start?: unknown; end?: unknown } | null;
  const start = p.startDate ?? range?.start;
  const end = p.endDate ?? range?.end;
  if (start || end) parts.push(`${String(start ?? "…")} → ${String(end ?? "…")}`);
  for (const [k, v] of Object.entries(p)) {
    if (SKIP_KEYS.has(k) || ["startDate", "endDate", "dateRange"].includes(k) || v == null) continue;
    if (Array.isArray(v)) parts.push(`${k}: ${v.length}`);
    else if (typeof v !== "object") parts.push(`${k}: ${String(v).slice(0, 40)}`);
    if (parts.length >= 4) break;
  }
  return parts.join(" · ");
}

function topCounts(values: (string | null)[], n = 3) {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

/** Admin: what Claude looked up through the MCP, per user (last 30 days). */
export function ClaudeActivity() {
  const { toast } = useToast();
  const [calls, setCalls] = useState<McpCall[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const token = linkedinToken();
    const [activity, access] = await Promise.all([
      supabase.functions.invoke("linkedin-api", { body: { action: "admin_mcp_activity", accessToken: token } }),
      supabase.functions.invoke("linkedin-api", { body: { action: "admin_list_member_access", accessToken: token } }),
    ]);
    setLoading(false);
    const err = activity.error?.message || activity.data?.error;
    if (err) {
      toast({ title: "Could not load Claude activity", description: err, variant: "destructive" });
      return;
    }
    setCalls(activity.data?.calls ?? []);
    setMembers(access.data?.members ?? []);
  }, [toast]);

  useEffect(() => {
    load();
  }, [load]);

  const nameOf = useMemo(() => {
    const m = new Map(members.map((x) => [x.member_id, `${x.first_name ?? ""} ${x.last_name ?? ""}`.trim()]));
    return (id: string | null) => (id ? m.get(id) || id : "Unidentified token");
  }, [members]);

  const accountName = useMemo(() => {
    const m = new Map<string, string>();
    for (const x of members) for (const a of x.ad_accounts ?? []) m.set(String(a.id), a.name);
    return (id: string | null) => (id ? m.get(id) ?? id : "–");
  }, [members]);

  const byMember = useMemo(() => {
    const groups = new Map<string, McpCall[]>();
    for (const c of calls) {
      const key = c.member_id ?? "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(c);
    }
    return [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [calls]);

  return (
    <Card className="mb-8">
      <CardHeader className="flex flex-row items-start justify-between space-y-0">
        <div>
          <CardTitle>Claude activity</CardTitle>
          <CardDescription className="mt-1.5 max-w-2xl">
            What Claude looked up through the MCP for each user in the last 30 days. Claude does not pass on the
            question itself, only the tool it ran and the inputs it chose.
          </CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={load} disabled={loading}>
          <RefreshCw className={`h-4 w-4 mr-2 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </CardHeader>
      <CardContent>
        {loading && calls.length === 0 ? (
          <div className="space-y-3">
            {[...Array(2)].map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : byMember.length === 0 ? (
          <p className="text-muted-foreground text-center py-8">No Claude activity in the last 30 days</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead className="text-right">Calls</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead>Most used tools</TableHead>
                <TableHead>Most queried accounts</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {byMember.map(([memberKey, rows]) => {
                const isOpen = open === memberKey;
                const failed = rows.filter((r) => !r.ok).length;
                return (
                  <Fragment key={memberKey || "none"}>
                    <TableRow className="cursor-pointer" onClick={() => setOpen(isOpen ? null : memberKey)}>
                      <TableCell className="font-medium">
                        <span className="inline-flex items-center gap-1.5">
                          {isOpen ? (
                            <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                          )}
                          {nameOf(memberKey || null)}
                        </span>
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {rows.length}
                        {failed > 0 && <span className="ml-1 text-xs text-destructive">({failed} failed)</span>}
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">
                        {formatDistanceToNow(new Date(rows[0].created_at), { addSuffix: true })}
                      </TableCell>
                      <TableCell className="text-sm">
                        {topCounts(rows.map((r) => r.action))
                          .map(([a, n]) => `${toolLabel(a)} (${n})`)
                          .join(", ")}
                      </TableCell>
                      <TableCell className="text-sm">
                        {topCounts(rows.map((r) => r.account_id))
                          .map(([a, n]) => `${accountName(a)} (${n})`)
                          .join(", ") || "–"}
                      </TableCell>
                    </TableRow>
                    {isOpen && (
                      <TableRow className="hover:bg-transparent">
                        <TableCell colSpan={5} className="bg-muted/30 p-0">
                          <div className="max-h-96 overflow-y-auto divide-y divide-border">
                            {rows.slice(0, 100).map((c) => (
                              <div
                                key={c.id}
                                className="grid grid-cols-[8rem_minmax(0,14rem)_minmax(0,12rem)_minmax(0,1fr)_5rem] gap-3 px-4 py-2 text-sm"
                              >
                                <span className="text-muted-foreground tabular-nums">
                                  {format(new Date(c.created_at), "MMM d, HH:mm")}
                                </span>
                                <span className="truncate">{toolLabel(c.action)}</span>
                                <span className="truncate text-muted-foreground">{accountName(c.account_id)}</span>
                                <span className="truncate text-muted-foreground">{describeParams(c.params)}</span>
                                <span className={`text-right tabular-nums ${c.ok ? "text-muted-foreground" : "text-destructive"}`}>
                                  {c.ok ? `${((c.duration_ms ?? 0) / 1000).toFixed(1)}s` : "Failed"}
                                </span>
                              </div>
                            ))}
                            {rows.length > 100 && (
                              <p className="px-4 py-2 text-xs text-muted-foreground">
                                Showing the latest 100 of {rows.length} calls
                              </p>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
