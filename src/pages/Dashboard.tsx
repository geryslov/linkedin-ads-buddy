import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useLinkedInAuth } from "@/hooks/useLinkedInAuth";
import { useLinkedInAds } from "@/hooks/useLinkedInAds";
import { useAuth } from "@/hooks/useAuth";
import { useMemberAccess } from "@/hooks/useMemberAccess";
import { fetchSegments, preloadCompanies } from "@/hooks/useCompanyIntelligence";
import { supabase } from "@/integrations/supabase/client";
import { cn } from "@/lib/utils";
import { Sidebar, navGroups, postsNavGroups } from "@/components/dashboard/Sidebar";
import { PostsSpace } from "@/components/posts/PostsSpace";
import { POSTS_WORKSPACES } from "@/lib/postsSpace";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { AccountSelector } from "@/components/dashboard/AccountSelector";
import { MetricCard } from "@/components/dashboard/MetricCard";
import { CampaignTable } from "@/components/dashboard/CampaignTable";
import { AudienceInsightsHub } from "@/components/dashboard/AudienceInsightsHub";
import { ReportingSection } from "@/components/dashboard/ReportingSection";
import { TitleCheckerPage } from "@/components/dashboard/TitleCheckerPage";
import { CompanyEngagementTimeline } from "@/components/dashboard/CompanyEngagementTimeline";
import { CompanyJourney } from "@/components/dashboard/CompanyJourney";
import { MegaBudgetPacingDashboard } from "@/components/dashboard/MegaBudgetPacingDashboard";
import { CreativeGallery } from "@/components/dashboard/CreativeGallery";
import { BulkCreativeCopy } from "@/components/dashboard/BulkCreativeCopy";
import { CampaignTargetingEditor } from "@/components/dashboard/CampaignTargetingEditor";
import { AudienceTemplates } from "@/components/dashboard/AudienceTemplates";
import { CreativePerformanceReport } from "@/components/dashboard/CreativePerformanceReport";
import { CampaignPerformanceReport } from "@/components/dashboard/CampaignPerformanceReport";
import { CompanyInfluenceMatcher } from "@/components/dashboard/CompanyInfluenceMatcher";
import { StandardizedTitlesPage } from "@/components/dashboard/StandardizedTitlesPage";
import { NamingConventionReport } from "@/components/dashboard/NamingConventionReport";
import { CompanyConversionBreakdown } from "@/components/dashboard/CompanyConversionBreakdown";
import { LeadSyncReport } from "@/components/dashboard/LeadSyncReport";
import { LeadRecordsViewer } from "@/components/dashboard/LeadRecordsViewer";
import { WeeklyReport } from "@/components/dashboard/WeeklyReport";
import { AccountOverview } from "@/components/dashboard/AccountOverview";
import { ActivityReport } from "@/components/dashboard/ActivityReport";
import { ActivityOverlap } from "@/components/dashboard/ActivityOverlap";
import { AnalyticsDashboard } from "@/components/dashboard/AnalyticsDashboard";
import { CreativeAnalyzer } from "@/components/dashboard/CreativeAnalyzer";
import { LeadGenAnalyzer } from "@/components/dashboard/LeadGenAnalyzer";
import { AccountHealthCheck } from "@/components/dashboard/AccountHealthCheck";
import { PerformanceSegmentation } from "@/components/dashboard/PerformanceSegmentation";
import { ConnectClaude } from "@/components/dashboard/ConnectClaude";
import { ProspectFinder } from "@/components/dashboard/ProspectFinder";
import { CompetitorAds } from "@/components/dashboard/CompetitorAds";
import { CompetitorWatchChecker } from "@/components/dashboard/CompetitorWatch";
import { CompanyIntelligenceTable } from "@/components/dashboard/CompanyIntelligenceTable";
import { CommandPalette } from "@/components/dashboard/CommandPalette";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { WidgetCard, EmptyState, StatusPill } from "@/components/dashboard/widgets";
import {
  Eye,
  MousePointerClick,
  DollarSign,
  Target,
  RefreshCw,
  ChevronRight,
  Megaphone,
} from "lucide-react";

// U8 — Page metadata: group label, title, and contextual subtitle
const tabMeta: Record<string, { group: string; title: string; subtitle: string }> = {
  overview:            { group: "",           title: "Overview",                    subtitle: "Spend, results and audience for this account" },
  campaigns:           { group: "Campaigns",  title: "Campaign Management",         subtitle: "Manage and monitor your active campaigns" },
  budget_pacing:       { group: "Campaigns",  title: "Budget Pacing",               subtitle: "Track budget distribution across campaigns" },
  creatives:           { group: "Campaigns",  title: "Ad Creatives",                subtitle: "Browse and analyze your creative assets" },
  bulk_add_creatives:  { group: "Bulk Editing", title: "Add Ads to Campaigns",       subtitle: "Copy existing ads into other campaigns in bulk" },
  campaign_editor:     { group: "Bulk Editing", title: "Campaign Editor",             subtitle: "Bulk-edit targeting across multiple campaigns" },
  audience_templates:  { group: "Bulk Editing", title: "Audience Templates",          subtitle: "Save reusable audiences and run them on chosen campaigns" },
  analytics:           { group: "Analytics",  title: "Analytics",                   subtitle: "Performance metrics and key insights" },
  campaign_reports:    { group: "Analytics",  title: "Campaign Reports",            subtitle: "Detailed campaign performance breakdown" },
  creative_reports:    { group: "Analytics",  title: "Creative Reports",            subtitle: "Creative-level performance analysis" },
  reports:             { group: "Analytics",  title: "Reports",                     subtitle: "Comprehensive ad performance reports" },
  weekly_report:       { group: "Analytics",  title: "Weekly Report",               subtitle: "Week-over-week performance by creative, campaign, and lead form" },
  conv_breakdown:      { group: "Analytics",  title: "Conv. Breakdown",             subtitle: "Company × conversion cross-tab analysis" },
  activity_overlap:    { group: "Analytics",  title: "Activity Overlap",            subtitle: "Which companies saw which activities, and how much those audiences overlap" },
  audiences:           { group: "Audience",   title: "Audience Insights",           subtitle: "Understand and manage your target audiences" },
  company_timeline:    { group: "Audience",   title: "Company Timeline",            subtitle: "Track company engagement over time" },
  influence_matcher:   { group: "Audience",   title: "Influence Matcher",           subtitle: "Match companies to influential contacts" },
  prospect_finder:     { group: "Prospecting", title: "Prospect Finder",           subtitle: "Turn campaign demographics into named people at the companies you reached" },
  competitor_ads:      { group: "Prospecting", title: "Competitor Ads",            subtitle: "See what any advertiser is running on LinkedIn, from the public Ad Library" },
  account_intel:       { group: "Prospecting", title: "Account Intel",             subtitle: "Which companies are engaging — paid and organic, by seniority and job function" },
  company_journey:     { group: "Prospecting", title: "Company Journey",           subtitle: "One company over time — paid by campaign, organic by period" },
  title_checker:       { group: "Tools",      title: "Title Checker",               subtitle: "Validate and explore job titles" },
  standardized_titles: { group: "Tools",      title: "Standardized Titles",         subtitle: "Normalize job title variations" },
  name_report:         { group: "Tools",      title: "Name Report",                 subtitle: "Analyze campaign naming conventions" },
  forms_leads:         { group: "Leads",      title: "Forms & Leads",               subtitle: "Lead generation form submissions and responses" },
  lead_records:        { group: "Leads",      title: "Lead Records",                subtitle: "Browse all registered leads across your forms" },
  activity_report:     { group: "Analytics",  title: "Activity Report",              subtitle: "Track performance of grouped campaign activities" },
  creative_analyzer:   { group: "Analytics",  title: "Creative Analyzer",            subtitle: "AI-powered creative fatigue detection and pattern analysis" },
  lead_gen_analyzer:   { group: "Analytics",  title: "Lead Gen Analyzer",             subtitle: "CPL analysis, form quality, creative performance for lead generation campaigns" },
  account_health:      { group: "Analytics",  title: "Account Health",                subtitle: "AI-powered account diagnosis with severity-ranked action items" },
  segmentation:        { group: "Analytics",  title: "Segmentation",                  subtitle: "Performance segmentation by business line, objective, activity, and audience" },
  posts:               { group: "ThoughtOS",  title: "Posts",                         subtitle: "Every post, and whether it runs as an ad" },
  posts_results:       { group: "ThoughtOS",  title: "Results",                       subtitle: "How the published posts did, by writer" },
  posts_documents:     { group: "ThoughtOS",  title: "Documents",                     subtitle: "Transcripts and drafts that posts come from" },
  posts_engage:        { group: "ThoughtOS",  title: "Engage",                        subtitle: "New posts from the people your writers follow" },
  posts_team:          { group: "ThoughtOS",  title: "Writers and access",            subtitle: "Who posts, their voice, and who can see this space" },
};

const isPostsTab = (tab: string) => postsNavGroups.some((g) => g.items.some((i) => i.id === tab));

export default function Dashboard() {
  const { accessToken, profile, logout: disconnect } = useLinkedInAuth();
  const navigate = useNavigate();
  // Disconnecting leaves the dashboard for the landing page.
  const logout = () => {
    disconnect();
    navigate("/", { replace: true });
  };
  const { isAdmin } = useAuth();
  const {
    adAccounts,
    selectedAccount,
    setSelectedAccount,
    campaigns,
    analytics,
    audiences,
    isLoading,
    isSyncing,
    lastSyncedAt,
    currentAccountCanWrite,
    fetchAdAccounts,
    fetchCampaigns,
    fetchAnalytics,
    fetchAudiences,
    updateCampaignStatus,
    setDefaultAccount,
    syncAdAccounts,
  } = useLinkedInAds(accessToken);

  // Tab state lives in the URL (?tab=…) so views are deep-linkable
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get("tab") ?? "overview";
  const setActiveTab = useCallback(
    (tab: string) => setSearchParams(tab === "overview" ? {} : { tab }),
    [setSearchParams]
  );
  // Which tabs this LinkedIn user may see (member_access). Unknown tabs in the
  // URL fall back to the first tab they can open.
  const { access, failed: accessFailed, retry: retryAccess, isLoading: accessLoading, fullAccess, hasFeature, canView } = useMemberAccess(accessToken);
  const firstAllowedTab = navGroups.flatMap((g) => g.items).find((i) => !i.hidden && canView(i.id))?.id;
  useEffect(() => {
    if (access && !canView(activeTab) && firstAllowedTab) {
      setSearchParams(firstAllowedTab === "overview" ? {} : { tab: firstAllowedTab }, { replace: true });
    }
  }, [access, activeTab, canView, firstAllowedTab, setSearchParams]);

  // Posts space (ThoughtOS): full-access users, on accounts that have a workspace there.
  const postsWorkspace = fullAccess && selectedAccount ? POSTS_WORKSPACES[selectedAccount] : undefined;
  const inPosts = isPostsTab(activeTab);
  useEffect(() => {
    if (access && selectedAccount && inPosts && !postsWorkspace) setSearchParams({}, { replace: true });
  }, [access, selectedAccount, inPosts, postsWorkspace, setSearchParams]);
  const queryClient = useQueryClient();

  // Account Intel's companies and matched audiences take a while on a large account,
  // so start them as soon as one opens. The short wait skips accounts only clicked past.
  const canSeeIntel = canView("account_intel");
  useEffect(() => {
    if (!accessToken || !selectedAccount || !canSeeIntel) return;
    const t = setTimeout(() => {
      preloadCompanies(accessToken, selectedAccount);
      fetchSegments(accessToken, selectedAccount).catch(() => {}); // the tab asks again and shows the error
    }, 1500);
    return () => clearTimeout(t);
  }, [accessToken, selectedAccount, canSeeIntel]);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  // Sidebar brand: the selected account's name, and its company page logo once
  // resolved (remembered per account in localStorage so it shows instantly next time).
  const selectedAccountName = adAccounts.find((a) => a.id === selectedAccount)?.name?.trim();
  const [brandLogo, setBrandLogo] = useState<{ accountId: string; logoUrl: string | null; orgName: string | null } | null>(null);
  useEffect(() => {
    if (!accessToken || !selectedAccount) return;
    // LinkedIn logo URLs are signed and expire, so a saved one is reused for 3 days only.
    const key = `account_brand_logo:${selectedAccount}`;
    let saved: { logoUrl: string | null; orgName?: string | null; at: number } | null = null;
    try { saved = JSON.parse(localStorage.getItem(key) || "null"); } catch { /* storage blocked or old format */ }
    if (saved && typeof saved.at === "number" && Date.now() - saved.at < 3 * 86400000) {
      setBrandLogo({ accountId: selectedAccount, logoUrl: saved.logoUrl, orgName: saved.orgName ?? null });
      return;
    }
    setBrandLogo(null);
    let cancelled = false;
    supabase.functions
      .invoke("linkedin-api", { body: { action: "get_account_brand", accessToken, params: { accountId: selectedAccount } } })
      .then(({ data }) => {
        if (cancelled || !data || data.error) return;
        const logoUrl: string | null = data.logoUrl ?? null;
        const orgName: string | null = data.organizationName ?? null;
        setBrandLogo({ accountId: selectedAccount, logoUrl, orgName });
        try { localStorage.setItem(key, JSON.stringify({ logoUrl, orgName, at: Date.now() })); } catch { /* storage blocked */ }
      });
    return () => { cancelled = true; };
  }, [accessToken, selectedAccount]);
  // Company page name ("JiBe ERP") reads better than the ad account's ("JiBe LinkedIn Ads Account").
  const resolved = brandLogo?.accountId === selectedAccount ? brandLogo : null;
  const brand = selectedAccountName
    ? { name: resolved?.orgName || selectedAccountName, logoUrl: resolved?.logoUrl ?? null }
    : null;
  const [connectClaudeOpen, setConnectClaudeOpen] = useState(false);
  const lastFetchedAccountsTokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (!accessToken) {
      lastFetchedAccountsTokenRef.current = null;
      return;
    }

    if (lastFetchedAccountsTokenRef.current !== accessToken) {
      lastFetchedAccountsTokenRef.current = accessToken;
      fetchAdAccounts();
    }
  }, [accessToken, fetchAdAccounts]);

  useEffect(() => {
    if (selectedAccount) {
      fetchCampaigns(selectedAccount);
      fetchAnalytics(selectedAccount);
      fetchAudiences(selectedAccount);
    }
  }, [selectedAccount, fetchCampaigns, fetchAnalytics, fetchAudiences]);

  // Track linked account when user selects one
  useEffect(() => {
    const trackLinkedAccount = async () => {
      if (!selectedAccount) return;
      
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user) return;
      
      const selectedAccountData = adAccounts.find(a => a.id === selectedAccount);
      
      await supabase
        .from('user_linked_accounts')
        .upsert({
          user_id: session.user.id,
          account_id: selectedAccount,
          account_name: selectedAccountData?.name || null,
          last_accessed_at: new Date().toISOString(),
        }, {
          onConflict: 'user_id,account_id',
        });
    };
    
    trackLinkedAccount();
  }, [selectedAccount, adAccounts]);

  const handleRefresh = () => {
    if (inPosts) {
      queryClient.invalidateQueries({ queryKey: ["thoughtos"] });
      return;
    }
    if (selectedAccount) {
      fetchCampaigns(selectedAccount);
      fetchAnalytics(selectedAccount);
      fetchAudiences(selectedAccount);
    }
  };

  const handleAccountChange = (accountId: string) => {
    setSelectedAccount(accountId);
  };

  const profileName = profile 
    ? `${profile.localizedFirstName} ${profile.localizedLastName}` 
    : undefined;

  const meta = tabMeta[activeTab] ?? { group: "", title: "Dashboard", subtitle: "" };

  const redirecting = !!access && access.status !== "blocked" && !!firstAllowedTab && !canView(activeTab);
  const noAccess = !!access && (access.status === "blocked" || !firstAllowedTab);
  if (accessLoading || redirecting || accessFailed || noAccess) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-6">
        <div className="max-w-sm text-center">
          {accessLoading || redirecting ? (
            <RefreshCw className="h-5 w-5 animate-spin text-muted-foreground mx-auto" />
          ) : (
            <>
              <h1 className="font-display text-xl font-medium">
                {noAccess ? "No access yet" : "Couldn't load your access"}
              </h1>
              <p className="text-sm text-muted-foreground mt-2">
                {noAccess
                  ? "Your access to this dashboard is turned off. Ask your account manager to enable it."
                  : "Check your connection and try again."}
              </p>
              <div className="mt-6 flex justify-center gap-2">
                {!noAccess && <Button size="sm" onClick={retryAccess}>Try again</Button>}
                <Button size="sm" variant="outline" onClick={logout}>Log out</Button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen">
      <Sidebar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        onLogout={logout}
        profileName={profileName}
        isAdmin={isAdmin || !!access?.isAdmin}
        canView={canView}
        fullAccess={fullAccess}
        collapsed={sidebarCollapsed}
        onCollapsedChange={setSidebarCollapsed}
        onConnectClaude={hasFeature("connect_claude") ? () => setConnectClaudeOpen(true) : undefined}
        brand={brand}
        space={postsWorkspace ? (inPosts ? "posts" : "ads") : undefined}
        onSpaceChange={(s) => setActiveTab(s === "posts" ? "posts_results" : "overview")}
      />
      {/* Competitor monitor: checks on visit, at most daily per competitor */}
      {canView("competitor_ads") && activeTab !== "competitor_ads" && (
        <CompetitorWatchChecker accessToken={accessToken} accountId={selectedAccount} />
      )}
      <ConnectClaude
        open={connectClaudeOpen}
        onOpenChange={setConnectClaudeOpen}
        accessToken={accessToken}
      />

      <main className={cn("transition-all duration-300 min-h-screen", sidebarCollapsed ? "ml-16" : "ml-64")}>
        {/* ── Sticky top header bar ───────────────────────────── */}
        <header className="sticky top-0 z-20 bg-background/90 backdrop-blur-sm border-b border-border px-6 h-14 flex items-center justify-between gap-4">
          <div className="flex items-center gap-1.5 min-w-0 text-[13px]">
            {/* Breadcrumb */}
            {meta.group && (
              <>
                <span className="text-muted-foreground shrink-0">{meta.group}</span>
                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/50 shrink-0" />
              </>
            )}
            <h1 className="font-semibold truncate">{meta.title}</h1>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <CommandPalette
              onNavigate={setActiveTab}
              onConnectClaude={hasFeature("connect_claude") ? () => setConnectClaudeOpen(true) : undefined}
              onLogout={logout}
              isAdmin={isAdmin || !!access?.isAdmin}
              canView={canView}
              fullAccess={fullAccess}
            />
            <AccountSelector
              accounts={adAccounts}
              selectedAccount={selectedAccount}
              onSelect={handleAccountChange}
              onSetDefault={setDefaultAccount}
              onRefresh={syncAdAccounts}
              isRefreshing={isSyncing}
              lastSyncedAt={lastSyncedAt}
            />
            <Button
              variant="outline"
              size="icon"
              className="h-8 w-8"
              onClick={handleRefresh}
              disabled={isLoading}
              title="Refresh data"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", isLoading && "animate-spin")} />
            </Button>
          </div>
        </header>

        {/* ── Page content ────────────────────────────────────── */}
        <div className="px-6 py-8 max-w-[1440px] mx-auto">
          {/* Page title + subtitle. ThoughtOS screens open with their own headline. */}
          {!(inPosts && postsWorkspace) && <div className="mb-8">
            <h2 className="font-display text-2xl font-semibold tracking-[-0.03em] text-foreground leading-tight">
              {meta.title}
            </h2>
            {meta.subtitle && (
              <p className="text-sm text-text-2 mt-1.5 max-w-[72ch]">{meta.subtitle}</p>
            )}
          </div>}

        <ErrorBoundary resetKey={activeTab} label={meta.title}>
        <div key={activeTab} className="animate-fade-in">
        {inPosts && postsWorkspace && selectedAccount && (
          <PostsSpace
            key={selectedAccount}
            tab={activeTab}
            workspaceId={postsWorkspace}
            accessToken={accessToken}
            accountId={selectedAccount}
            currency={adAccounts.find((a) => a.id === selectedAccount)?.currency}
          />
        )}

        {activeTab === "overview" && (
          <AccountOverview
            key={selectedAccount ?? "none"}
            accessToken={accessToken}
            accountId={selectedAccount}
            currency={adAccounts.find((a) => a.id === selectedAccount)?.currency}
            brand={brand}
          />
        )}

        {activeTab === "campaigns" && (
          <CampaignTable
            campaigns={campaigns}
            onStatusChange={updateCampaignStatus}
            isLoading={isLoading}
          />
        )}

        {activeTab === "audiences" && (
          <AudienceInsightsHub
            audiences={audiences}
            isLoading={isLoading}
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "analytics" && (
          <AnalyticsDashboard
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "budget_pacing" && (
          <MegaBudgetPacingDashboard
            accessToken={accessToken}
            adAccounts={adAccounts}
          />
        )}

        {activeTab === "company_timeline" && (
          <CompanyEngagementTimeline
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "creatives" && (
          <CreativeGallery
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "bulk_add_creatives" && (
          <BulkCreativeCopy
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "campaign_editor" && (
          <CampaignTargetingEditor
            accessToken={accessToken}
            selectedAccount={selectedAccount}
            campaigns={campaigns.map((c) => ({ id: c.id, name: c.name, status: c.status }))}
            canWrite={currentAccountCanWrite}
            onRefreshCampaigns={() => selectedAccount && fetchCampaigns(selectedAccount)}
          />
        )}

        {activeTab === "audience_templates" && (
          <AudienceTemplates
            accessToken={accessToken}
            selectedAccount={selectedAccount}
            campaigns={campaigns.map((c) => ({ id: c.id, name: c.name, status: c.status }))}
            canWrite={currentAccountCanWrite}
          />
        )}



        {activeTab === "reports" && (
          <ReportingSection
            accessToken={accessToken}
            selectedAccount={selectedAccount}
            canWrite={currentAccountCanWrite}
          />
        )}

        {activeTab === "creative_reports" && (
          <CreativePerformanceReport
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "campaign_reports" && (
          <CampaignPerformanceReport
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "title_checker" && (
          <TitleCheckerPage
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "influence_matcher" && (
          <CompanyInfluenceMatcher
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "prospect_finder" && (
          <ProspectFinder
            accessToken={accessToken}
            selectedAccount={selectedAccount}
            campaigns={campaigns.map((c) => ({ id: c.id, name: c.name, status: c.status }))}
          />
        )}

        {activeTab === "account_intel" && (
          <CompanyIntelligenceTable
            accessToken={accessToken}
            selectedAccount={selectedAccount}
            campaigns={campaigns.map((c) => ({ id: c.id, name: c.name, status: c.status }))}
          />
        )}

        {activeTab === "company_journey" && (
          <CompanyJourney accessToken={accessToken} selectedAccount={selectedAccount} />
        )}

        {activeTab === "competitor_ads" && (
          <CompetitorAds accessToken={accessToken} accountId={selectedAccount} />
        )}

        {activeTab === "standardized_titles" && (
          <StandardizedTitlesPage
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "name_report" && (
          <NamingConventionReport
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "weekly_report" && (
          <WeeklyReport
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "conv_breakdown" && (
          <CompanyConversionBreakdown
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "forms_leads" && (
          <LeadSyncReport
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "lead_records" && (
          <LeadRecordsViewer
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "activity_overlap" && (
          <ActivityOverlap
            accessToken={accessToken}
            selectedAccount={selectedAccount}
            accountName={adAccounts.find((a) => a.id === selectedAccount)?.name}
          />
        )}

        {activeTab === "activity_report" && (
          <ActivityReport
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "creative_analyzer" && (
          <CreativeAnalyzer
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "lead_gen_analyzer" && (
          <LeadGenAnalyzer
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "account_health" && (
          <AccountHealthCheck
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}

        {activeTab === "segmentation" && (
          <PerformanceSegmentation
            accessToken={accessToken}
            selectedAccount={selectedAccount}
          />
        )}
        </div>{/* end animated tab wrapper */}
        </ErrorBoundary>
        </div>{/* end p-6 content wrapper */}
      </main>

    </div>
  );
}
