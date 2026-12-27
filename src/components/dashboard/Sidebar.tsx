import { useState, useEffect } from "react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { useNavigate } from "react-router-dom";
import pipelightLogo from "@/assets/pipelight-logo.png";
import {
  LayoutDashboard,
  Megaphone,
  Users,
  BarChart3,
  FileBarChart,
  LogOut,
  Shield,
  Crown,
  Building2,
  Wallet,
  ImageIcon,
  TrendingUp,
  LineChart,
  Crosshair,
  BookOpen,
  Tags,
  Grid3x3,
  ClipboardList,
  CalendarRange,
  ChevronDown,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  Sparkles,
  Target,
  Layers,
  Bot,
  CopyPlus,
  Pencil,
  Radar,
  Binoculars,
  Flame,
  Route,
  Lock,
  PenLine,
  FileText,
  HeartHandshake,
  UserPen,
} from "lucide-react";

interface SidebarProps {
  activeTab: string;
  onTabChange: (tab: string) => void;
  onLogout: () => void;
  profileName?: string;
  isAdmin?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  onConnectClaude?: () => void;
  /** Tabs this user may see (member_access). Defaults to all. */
  canView?: (tab: string) => boolean;
  /** Full-access users also see the standalone pages (Social Listener). */
  fullAccess?: boolean;
  /** Selected ad account: its name and company logo replace the app name. */
  brand?: { name: string; logoUrl?: string | null } | null;
  /** Set only for accounts with a Posts space: shows the Ads / Posts switch. */
  space?: "ads" | "posts";
  onSpaceChange?: (space: "ads" | "posts") => void;
}

/* Brand mark: the account's company logo, else the Pipelight mark. */
function BrandMark({ logoUrl, name }: { logoUrl?: string | null; name?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [logoUrl]);
  if (logoUrl && !failed)
    return (
      <img
        src={logoUrl}
        alt={name ?? ""}
        onError={() => setFailed(true)}
        className="h-8 w-8 rounded-lg border border-sidebar-border bg-card object-contain shrink-0"
      />
    );
  return <img src={pipelightLogo} alt="Pipelight" className="h-8 w-8 shrink-0" />;
}

interface NavItem {
  id: string;
  label: string;
  icon: React.ElementType;
  // Frozen: kept as a working route/tab but hidden from the sidebar and
  // command palette. Flip to false (or remove) to bring it back.
  hidden?: boolean;
}

interface NavGroup {
  id: string;
  label?: string;
  items: NavItem[];
}

export const navGroups: NavGroup[] = [
  {
    id: "main",
    items: [
      { id: "overview", label: "Overview", icon: LayoutDashboard },
    ],
  },
  {
    id: "campaigns",
    label: "Campaigns",
    items: [
      { id: "campaigns", label: "Campaigns", icon: Megaphone, hidden: true },
      { id: "budget_pacing", label: "Budget Pacing", icon: Wallet },
      { id: "creatives", label: "Creatives", icon: ImageIcon },
    ],
  },
  {
    id: "bulk_editing",
    label: "Bulk Editing",
    items: [
      { id: "bulk_add_creatives", label: "Add Ads to Campaigns", icon: CopyPlus },
      { id: "campaign_editor", label: "Campaign Editor", icon: Pencil },
      { id: "audience_templates", label: "Audience Templates", icon: Layers },
    ],
  },
  {
    id: "analytics",
    label: "Analytics",
    items: [
      { id: "analytics", label: "Analytics", icon: BarChart3 },
      { id: "campaign_reports", label: "Campaign Reports", icon: LineChart },
      { id: "creative_reports", label: "Creative Reports", icon: TrendingUp },
      { id: "reports", label: "Reports", icon: FileBarChart },
      { id: "weekly_report", label: "Weekly Report", icon: CalendarRange },
      { id: "activity_overlap", label: "Activity Overlap", icon: Grid3x3 },
      { id: "conv_breakdown", label: "Conv. Breakdown", icon: Grid3x3, hidden: true },
      { id: "activity_report", label: "Activity Report", icon: ClipboardList, hidden: true },
      { id: "creative_analyzer", label: "Creative Analyzer", icon: Sparkles },
      { id: "lead_gen_analyzer", label: "Lead Gen Analyzer", icon: Target },
      { id: "account_health", label: "Account Health", icon: Shield, hidden: true },
      { id: "segmentation", label: "Segmentation", icon: Layers },
    ],
  },
  {
    id: "audience",
    label: "Audience",
    items: [
      { id: "audiences", label: "Audiences", icon: Users, hidden: true },
      { id: "company_timeline", label: "Company Timeline", icon: Building2 },
      { id: "influence_matcher", label: "Influence Matcher", icon: Crosshair },
    ],
  },
  {
    id: "prospecting",
    label: "Prospecting",
    items: [
      { id: "prospect_finder", label: "Prospect Finder", icon: Radar },
      { id: "competitor_ads", label: "Competitor Ads", icon: Binoculars },
      { id: "account_intel", label: "Account Intel", icon: Flame },
      { id: "company_journey", label: "Company Journey", icon: Route },
    ],
  },
  {
    id: "tools",
    label: "Tools",
    items: [
      { id: "title_checker", label: "Title Checker", icon: Crown },
      { id: "standardized_titles", label: "Titles", icon: BookOpen, hidden: true },
      { id: "name_report", label: "Name Report", icon: Tags },
    ],
  },
  {
    id: "leads",
    label: "Leads",
    items: [
      { id: "forms_leads", label: "Forms & Leads", icon: ClipboardList },
      { id: "lead_records", label: "Lead Records", icon: Users },
    ],
  },
];

/** The Posts space (ThoughtOS). Kept out of navGroups: only some accounts have it. */
export const postsNavGroups: NavGroup[] = [
  {
    id: "posts",
    items: [
      { id: "posts", label: "Posts", icon: PenLine },
      { id: "posts_results", label: "Results", icon: BarChart3 },
      { id: "posts_documents", label: "Documents", icon: FileText },
      { id: "posts_engage", label: "Engage", icon: HeartHandshake },
      { id: "posts_team", label: "Writers and access", icon: UserPen },
    ],
  },
];

function getActiveGroupId(activeTab: string): string {
  for (const group of navGroups) {
    if (group.items.some((item) => item.id === activeTab)) {
      return group.id;
    }
  }
  return "main";
}

/* Sidebar nav row — colors come from the sidebar token set. */
function NavRow({
  icon: Icon,
  label,
  active,
  collapsed,
  onClick,
  className,
  locked,
}: {
  icon: React.ElementType;
  label: string;
  active?: boolean;
  collapsed?: boolean;
  onClick: () => void;
  className?: string;
  /** Shown but not available to this user. */
  locked?: boolean;
}) {
  return (
    <button
      title={locked ? `${label} is locked` : collapsed ? label : undefined}
      onClick={onClick}
      aria-disabled={locked || undefined}
      className={cn(
        "relative w-full flex items-center rounded-lg h-8 text-[13px] transition-colors duration-150 outline-none",
        "focus-visible:ring-2 focus-visible:ring-sidebar-ring/60",
        collapsed ? "justify-center px-0" : "gap-2.5 px-2.5",
        locked
          ? "text-sidebar-foreground/45 hover:bg-sidebar-accent/40 cursor-default"
          : active
          ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium"
          : "text-sidebar-foreground hover:text-sidebar-accent-foreground hover:bg-sidebar-accent/70",
        className
      )}
    >
      <Icon
        className={cn(
          "h-4 w-4 shrink-0",
          locked ? "text-sidebar-foreground/35" : active ? "text-sidebar-accent-foreground" : "text-sidebar-foreground/70"
        )}
      />
      {!collapsed && <span className="truncate">{label}</span>}
      {locked && !collapsed && <Lock aria-label="Locked" className="ml-auto h-3 w-3 shrink-0 text-sidebar-foreground/35" />}
      {active && (
        <span
          aria-hidden
          className={cn("signal-dot", collapsed ? "absolute right-1.5 top-1.5" : "ml-auto")}
        />
      )}
    </button>
  );
}

export function Sidebar({
  activeTab,
  onTabChange,
  onLogout,
  profileName,
  isAdmin,
  collapsed = false,
  onCollapsedChange,
  onConnectClaude,
  canView = () => true,
  fullAccess = true,
  brand,
  space,
  onSpaceChange,
}: SidebarProps) {
  const inPosts = space === "posts";
  const navigate = useNavigate();
  const showLocked = (label: string) =>
    toast(`${label} is locked`, { description: "Ask your Pipelight contact to open it for you" });
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  // Auto-expand the group containing the active tab
  useEffect(() => {
    const activeGroupId = getActiveGroupId(activeTab);
    setCollapsedGroups((prev) => ({ ...prev, [activeGroupId]: false }));
  }, [activeTab]);

  const toggleGroup = (groupId: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }));
  };

  const initials = profileName
    ? profileName.split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase()
    : null;

  return (
    <aside
      className={cn(
        "fixed left-0 top-0 h-screen bg-sidebar border-r border-sidebar-border flex flex-col transition-all duration-300 z-30",
        collapsed ? "w-16" : "w-64"
      )}
    >
      {/* ── Brand ─────────────────────────────────────────────── */}
      <div
        className={cn(
          "border-b border-sidebar-border flex items-center shrink-0",
          collapsed ? "p-3 justify-center h-14" : "px-4 h-14"
        )}
      >
        {collapsed ? (
          <span title={brand?.name}>
            <BrandMark logoUrl={brand?.logoUrl} name={brand?.name} />
          </span>
        ) : (
          <div className="flex items-center gap-2.5 min-w-0">
            <BrandMark logoUrl={brand?.logoUrl} name={brand?.name} />
            <div className="min-w-0">
              <p
                className="font-display font-semibold text-[15px] tracking-[-0.02em] leading-tight truncate text-foreground"
                title={brand?.name}
              >
                {brand?.name ?? "Pipelight"}
              </p>
              <p className="text-[11px] text-muted-foreground leading-tight mt-0.5">
                {inPosts ? "LinkedIn Posts by Pipelight" : brand ? "LinkedIn Ads by Pipelight" : "LinkedIn Ads"}
              </p>
            </div>
          </div>
        )}
      </div>

      {space && onSpaceChange && (
        collapsed ? (
          <div className="px-2 pt-3">
            <NavRow
              icon={inPosts ? Megaphone : PenLine}
              label={inPosts ? "Switch to Ads" : "Switch to Posts"}
              collapsed
              onClick={() => onSpaceChange(inPosts ? "ads" : "posts")}
            />
          </div>
        ) : (
          <div role="group" aria-label="Space" className="mx-3 mt-3 flex shrink-0 rounded-lg bg-sidebar-accent p-0.5">
            {(["ads", "posts"] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={space === s}
                onClick={() => space !== s && onSpaceChange(s)}
                className={cn(
                  "h-7 flex-1 rounded-md text-[13px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-sidebar-ring/60",
                  space === s ? "bg-card font-medium text-foreground shadow-sm" : "text-sidebar-foreground hover:text-foreground"
                )}
              >
                {s === "ads" ? "Ads Buddy" : "ThoughtOS"}
              </button>
            ))}
          </div>
        )
      )}

      {/* ── Nav ───────────────────────────────────────────────── */}
      <nav className={cn("flex-1 overflow-y-auto py-3", collapsed ? "px-2" : "px-3")}>
        {(inPosts ? postsNavGroups : navGroups).map((group, groupIdx) => {
          const hasLabel = !!group.label;
          // Tabs this user can't open stay in the list, locked, so they can see what exists.
          const visibleItems = group.items.filter((item) => !item.hidden);
          if (visibleItems.length === 0) return null;
          // Groups with nothing open start collapsed, so the open tabs stay near the top.
          const allLocked = visibleItems.every((item) => !canView(item.id));
          const isGroupCollapsed = collapsedGroups[group.id] ?? (hasLabel && allLocked);

          return (
            <div key={group.id} className={groupIdx > 0 ? "mt-5" : ""}>
              {hasLabel && !collapsed && (
                <button
                  onClick={() => toggleGroup(group.id)}
                  className="w-full flex items-center justify-between px-2.5 pb-1.5 rounded text-xs font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer select-none"
                >
                  {group.label}
                  <ChevronDown
                    className={cn(
                      "h-3 w-3 transition-transform duration-200",
                      isGroupCollapsed && "-rotate-90"
                    )}
                  />
                </button>
              )}

              {(!isGroupCollapsed || collapsed) && (
                <div className="space-y-0.5">
                  {visibleItems.map((item) => (
                    <NavRow
                      key={item.id}
                      icon={item.icon}
                      label={item.label}
                      active={activeTab === item.id}
                      collapsed={collapsed}
                      locked={!canView(item.id)}
                      onClick={() => (canView(item.id) ? onTabChange(item.id) : showLocked(item.label))}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}

        {/* Social Listener */}
        {!inPosts && <div className="mt-5 pt-3 border-t border-sidebar-border">
          <NavRow
            icon={Radio}
            label="Social Listener"
            collapsed={collapsed}
            locked={!fullAccess}
            onClick={() => (fullAccess ? navigate("/social-listener") : showLocked("Social Listener"))}
          />
        </div>}

        {/* Admin */}
        {isAdmin && !inPosts && (
          <div className="mt-2">
            <NavRow
              icon={Shield}
              label="Admin Panel"
              collapsed={collapsed}
              onClick={() => navigate("/admin")}
            />
          </div>
        )}
      </nav>

      {/* ── Footer ────────────────────────────────────────────── */}
      <div className={cn("border-t border-sidebar-border shrink-0", collapsed ? "p-2 space-y-1" : "p-3 space-y-1")}>
        {onConnectClaude && (
          <NavRow
            icon={Bot}
            label="Connect to Claude"
            collapsed={collapsed}
            onClick={onConnectClaude}
          />
        )}

        <NavRow
          icon={LogOut}
          label="Disconnect"
          collapsed={collapsed}
          onClick={onLogout}
          className="hover:!text-destructive hover:!bg-destructive/[0.06] [&:hover>svg]:text-destructive"
        />

        {onCollapsedChange && (
          <NavRow
            icon={collapsed ? PanelLeftOpen : PanelLeftClose}
            label="Collapse"
            collapsed={collapsed}
            onClick={() => onCollapsedChange(!collapsed)}
          />
        )}

        {!collapsed && profileName && (
          <div className="flex items-center gap-2.5 px-2 pt-2 mt-1 border-t border-sidebar-border">
            <div className="h-7 w-7 rounded-full bg-lime text-ink flex items-center justify-center text-[10px] font-semibold shrink-0">
              {initials}
            </div>
            <div className="min-w-0 py-1.5">
              <p className="text-[10px] text-muted-foreground leading-tight">Connected as</p>
              <p className="text-xs font-medium text-foreground truncate leading-tight">
                {profileName}
              </p>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
