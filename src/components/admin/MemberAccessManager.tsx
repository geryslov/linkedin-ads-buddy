import { useCallback, useEffect, useState } from "react";
import { format } from "date-fns";
import { ChevronDown, ExternalLink, RefreshCw } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { navGroups } from "@/components/dashboard/Sidebar";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useToast } from "@/hooks/use-toast";
import { FULL_ACCESS_ONLY_TABS } from "@/hooks/useMemberAccess";

interface MemberRow {
  member_id: string;
  first_name: string | null;
  last_name: string | null;
  picture_url: string | null;
  profile_url: string | null;
  status: "active" | "blocked";
  allowed_views: string[] | null;
  features: string[] | null;
  ad_accounts: { id: string; name: string; role: string }[] | null;
  ad_accounts_synced_at: string | null;
  first_seen_at: string;
  last_seen_at: string | null;
}

const tabGroups = navGroups
  .map((g) => ({
    label: g.label ?? "General",
    items: g.items.filter((i) => !i.hidden),
  }))
  .filter((g) => g.items.length > 0);
// Admins who only use "Continue with LinkedIn" are recognised from their token.
const linkedinToken = () => {
  try {
    return localStorage.getItem('linkedin_access_token');
  } catch {
    return null;
  }
};

const FEATURES = [
  { id: "connect_claude", label: "Connect Claude" },
  { id: "google_ads", label: "Google Ads" },
  // Pipelight employees: unlocks the shared account budgets (Budget Pacing).
  { id: "pipelighter", label: "Pipelighter" },
];

// LinkedIn role codes → words. VIEWER is the role to give clients.
const roleLabel = (role: string) =>
  role
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/^\w/, (c) => c.toUpperCase());

const tabLabel = new Map(
  tabGroups.flatMap((g) => g.items.map((i) => [i.id, i.label] as const)),
);

// LinkedIn only gives this app a public profile URL for some members; otherwise search by name.
const profileLink = (m: MemberRow, name: string) =>
  m.profile_url ??
  `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(name)}`;

function MemberAvatar({ url, name }: { url: string | null; name: string }) {
  const [broken, setBroken] = useState(false);
  const initials = name
    .split(/\s+/)
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
  if (url && !broken)
    return (
      <img
        src={url}
        alt=""
        className="h-9 w-9 shrink-0 rounded-full object-cover bg-muted"
        onError={() => setBroken(true)}
        referrerPolicy="no-referrer"
      />
    );
  return (
    <span className="h-9 w-9 shrink-0 rounded-full bg-lime text-ink text-xs font-semibold flex items-center justify-center">
      {initials || "?"}
    </span>
  );
}

/** Admin: which tabs each LinkedIn user sees, and who is blocked. */
export function MemberAccessManager() {
  const { toast } = useToast();
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [presetViews, setPresetViews] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase.functions.invoke("linkedin-api", {
      body: { action: "admin_list_member_access", accessToken: linkedinToken() },
    });
    setLoading(false);
    if (error || data?.error) {
      toast({
        title: "Could not load access",
        description: error?.message || data?.error,
        variant: "destructive",
      });
      return;
    }
    setMembers(data.members || []);
    setPresetViews(data.presetViews || []);
  }, [toast]);

  useEffect(() => {
    load();
  }, [load]);

  const save = async (
    memberId: string,
    patch: {
      status?: MemberRow["status"];
      allowedViews?: string[] | null;
      features?: string[];
    },
  ) => {
    const before = members;
    setMembers((rows) =>
      rows.map((r) =>
        r.member_id !== memberId
          ? r
          : {
              ...r,
              ...(patch.status !== undefined && { status: patch.status }),
              ...(patch.allowedViews !== undefined && {
                allowed_views: patch.allowedViews,
              }),
              ...(patch.features !== undefined && {
                features: patch.features,
              }),
            },
      ),
    );
    const { data, error } = await supabase.functions.invoke("linkedin-api", {
      body: {
        action: "admin_update_member_access",
        accessToken: linkedinToken(),
        params: { memberId, ...patch },
      },
    });
    if (error || data?.error) {
      setMembers(before);
      toast({
        title: "Change not saved",
        description: error?.message || data?.error,
        variant: "destructive",
      });
      return;
    }
    if (data?.mcpKeysRevoked > 0) {
      toast({
        title: "Disconnected from Claude",
        description: `Removed ${data.mcpKeysRevoked} saved Claude ${data.mcpKeysRevoked === 1 ? "key" : "keys"}. Chats already open keep working until they end.`,
      });
    }
  };

  return (
    <Card className="mb-8">
      <CardHeader className="flex flex-row items-start justify-between space-y-0">
        <div>
          <CardTitle>Dashboard access</CardTitle>
          <CardDescription className="mt-1.5 max-w-2xl">
            Everyone who has logged in with LinkedIn. LinkedIn decides which ad
            accounts each person sees (listed as of their last visit); here you
            choose their tabs and features. New users start with the client
            preset and no features. Social Listener comes with full access.
            Budgets are for Pipelighters (your team) only, even with full access. Unticking Connect Claude or switching access off also
            disconnects their Claude. Changes apply within a minute.
          </CardDescription>
        </div>
        <Button variant="outline" size="sm" onClick={load} disabled={loading}>
          <RefreshCw
            className={`h-4 w-4 mr-2 ${loading ? "animate-spin" : ""}`}
          />
          Refresh
        </Button>
      </CardHeader>
      <CardContent>
        {loading && members.length === 0 ? (
          <div className="space-y-3">
            {[...Array(3)].map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        ) : members.length === 0 ? (
          <p className="text-muted-foreground text-center py-8">
            Nobody has logged in with LinkedIn yet
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Last seen</TableHead>
                <TableHead>Ad accounts</TableHead>
                <TableHead>Tabs</TableHead>
                {FEATURES.map((f) => (
                  <TableHead key={f.id} className="text-center">
                    {f.label}
                  </TableHead>
                ))}
                <TableHead className="text-right">Access on</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {members.map((m) => {
                const name =
                  `${m.first_name ?? ""} ${m.last_name ?? ""}`.trim() ||
                  "Unknown name";
                const full = m.allowed_views === null;
                const views = m.allowed_views ?? [];
                const features = m.features ?? [];
                const accounts = m.ad_accounts ?? [];
                return (
                  <TableRow
                    key={m.member_id}
                    className={
                      m.status === "blocked" ? "opacity-60" : undefined
                    }
                  >
                    <TableCell>
                      <div className="flex items-center gap-3">
                        <MemberAvatar url={m.picture_url} name={name} />
                        <div className="min-w-0">
                          <a
                            href={profileLink(m, name)}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-medium hover:text-primary hover:underline"
                            title={m.profile_url ? "Open LinkedIn profile" : "Search for this name on LinkedIn"}
                          >
                            {name}
                            <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground" />
                          </a>
                          <p className="text-xs text-muted-foreground font-mono">
                            {m.member_id}
                          </p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground tabular-nums">
                      <p>
                        {m.last_seen_at
                          ? format(new Date(m.last_seen_at), "MMM d, yyyy HH:mm")
                          : "–"}
                      </p>
                      <p className="text-xs">
                        Joined {format(new Date(m.first_seen_at), "MMM d, yyyy")}
                      </p>
                    </TableCell>
                    <TableCell>
                      {m.ad_accounts === null ? (
                        <span className="text-sm text-muted-foreground">
                          Shows after their next visit
                        </span>
                      ) : (
                        <Popover>
                          <PopoverTrigger asChild>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-8 max-w-xs justify-between gap-2 px-2"
                            >
                              <span className="truncate">
                                {accounts.length === 1
                                  ? accounts[0].name
                                  : `${accounts.length} accounts`}
                              </span>
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            </Button>
                          </PopoverTrigger>
                          <PopoverContent align="start" className="w-80 p-0">
                            <div className="max-h-80 overflow-y-auto p-3 space-y-1.5">
                              {accounts.map((a) => (
                                <div
                                  key={a.id}
                                  className="flex items-baseline justify-between gap-3 text-sm"
                                >
                                  <span className="truncate">{a.name}</span>
                                  <span className="shrink-0 text-xs text-muted-foreground">
                                    {roleLabel(a.role)}
                                  </span>
                                </div>
                              ))}
                            </div>
                            {m.ad_accounts_synced_at && (
                              <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
                                As of{" "}
                                {format(
                                  new Date(m.ad_accounts_synced_at),
                                  "MMM d, HH:mm",
                                )}
                              </p>
                            )}
                          </PopoverContent>
                        </Popover>
                      )}
                    </TableCell>
                    <TableCell>
                      <Popover>
                        <PopoverTrigger asChild>
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-8 max-w-xs justify-between gap-2"
                          >
                            <span className="truncate">
                              {full
                                ? "Full access"
                                : views.length === 0
                                  ? "No tabs"
                                  : views
                                      .map((v) => tabLabel.get(v) ?? v)
                                      .join(", ")}
                            </span>
                            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent align="start" className="w-72 p-0">
                          <div className="p-3 border-b border-border space-y-2">
                            <label className="flex items-center gap-2 text-sm font-medium cursor-pointer">
                              <Checkbox
                                checked={full}
                                onCheckedChange={(on) =>
                                  save(m.member_id, {
                                    allowedViews: on ? null : presetViews,
                                  })
                                }
                              />
                              Full access
                            </label>
                            {!full && (
                              <button
                                className="text-xs text-primary hover:underline"
                                onClick={() =>
                                  save(m.member_id, {
                                    allowedViews: presetViews,
                                  })
                                }
                              >
                                Reset to client preset
                              </button>
                            )}
                          </div>
                          <div className="max-h-80 overflow-y-auto p-3 space-y-3">
                            {tabGroups.map((g) => (
                              <div key={g.label}>
                                <p className="text-xs text-muted-foreground mb-1">
                                  {g.label}
                                </p>
                                {g.items.map((item) => {
                                  const fullOnly =
                                    FULL_ACCESS_ONLY_TABS.includes(item.id);
                                  return (
                                    <label
                                      key={item.id}
                                      className="flex items-center gap-2 py-1 text-sm cursor-pointer"
                                    >
                                      <Checkbox
                                        disabled={full || fullOnly}
                                        checked={
                                          full ||
                                          (!fullOnly && views.includes(item.id))
                                        }
                                        onCheckedChange={(on) =>
                                          save(m.member_id, {
                                            allowedViews: on
                                              ? [...views, item.id]
                                              : views.filter(
                                                  (v) => v !== item.id,
                                                ),
                                          })
                                        }
                                      />
                                      {item.label}
                                      {fullOnly && (
                                        <span className="text-xs text-muted-foreground">
                                          full access only
                                        </span>
                                      )}
                                    </label>
                                  );
                                })}
                              </div>
                            ))}
                          </div>
                        </PopoverContent>
                      </Popover>
                    </TableCell>
                    {FEATURES.map((f) => (
                      <TableCell key={f.id} className="text-center">
                        <Checkbox
                          checked={features.includes(f.id)}
                          onCheckedChange={(on) =>
                            save(m.member_id, {
                              features: on
                                ? [...features, f.id]
                                : features.filter((x) => x !== f.id),
                            })
                          }
                          aria-label={`${f.label} for ${name}`}
                        />
                      </TableCell>
                    ))}
                    <TableCell className="text-right">
                      <Switch
                        checked={m.status === "active"}
                        onCheckedChange={(on) =>
                          save(m.member_id, {
                            status: on ? "active" : "blocked",
                          })
                        }
                        aria-label={`Access for ${name}`}
                      />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
