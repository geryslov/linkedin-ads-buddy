# FEATURES.md

What exists in LinkedIn Ads Buddy today. See [CLAUDE.md](CLAUDE.md) for architecture and [HISTORY.md](HISTORY.md) for how it got here.

## Routes

| Route | Page | Auth |
|---|---|---|
| `/` | [Index.tsx](src/pages/Index.tsx) — landing | No |
| `/auth` | [Auth.tsx](src/pages/Auth.tsx) — Supabase login | No |
| `/callback` | [Callback.tsx](src/pages/Callback.tsx) — LinkedIn OAuth return | No |
| `/dashboard` | [Dashboard.tsx](src/pages/Dashboard.tsx) — everything below | **No route guard** — see note |
| `/admin` | [Admin.tsx](src/pages/Admin.tsx) — user + account admin | Yes (admin) |
| `/social-listener` | [SocialListener.tsx](src/pages/SocialListener.tsx) — Apify-backed post/reactor listening | Full-access LinkedIn users (`FullAccessOnly` in App.tsx) |
| `/edge-status` | [EdgeFunctionStatus.tsx](src/pages/EdgeFunctionStatus.tsx) — edge function health | Yes |
| `/report/:token` | [PublishedReport.tsx](src/pages/PublishedReport.tsx) — public client report | **No** |

**`/dashboard` is not auth-guarded.** [App.tsx](src/App.tsx) renders it as a plain route, and the
dashboard's real credential is the LinkedIn token in `localStorage` — `Dashboard.tsx`'s only session
read does `if (!session?.user) return;` and carries on. So a Supabase session is optional for
everything except the JWT-gated actions (Bulk Editing's writes, Prospect Finder), which fail with
`AUTH_REQUIRED` for a LinkedIn-only user. That is the same "owner may be null" path that makes
`get_google_ads_links` leak. Was documented as "Auth: Yes", which is what the page *intends*, not
what it enforces.

## Client access (member_access)

Clients log in with their own LinkedIn account; LinkedIn already limits each token to the ad accounts that member has a role on, so there is no account grant table. What the app adds is per-user **tabs**, a **block** switch, and a lock on shared credentials.

- **Table** `public.member_access` (LinkedIn member id → `status` active/blocked, `allowed_views text[]`, null = full access, names, first/last seen, `picture_url` and `profile_url` (migration 0004; filled by `fetchMemberProfile`, a separate best-effort `/v2/me` projection call on first sight and with the hourly last-seen refresh, since LinkedIn photo URLs expire)). Also `features text[]` (`connect_claude`, `google_ads`, `pipelighter`; explicit even for full access) and `ad_accounts jsonb` + `ad_accounts_synced_at` (id, name, LinkedIn role of each ad account, written by `get_ad_accounts` whenever it returns a non-empty list). Service role only; no anon/authenticated grant. Recorded in `drizzle/migrations/0001_record_member_access_and_add_features_accounts.sql`.
- **Identity** is derived in the edge function from the token (`/v2/me`, falling back to `/v2/userinfo` for OIDC tokens), cached 30 min per token; access cached 60 s per member. First sight inserts a row with `CLIENT_PRESET_VIEWS` (since Dec 7, 2026: Overview, Campaign Reports, Creative Reports, Competitor Ads, Account Intel, Company Journey, Forms & Leads, Lead Records; before that: Activity Overlap, Company Timeline, Company Journey, Forms & Leads, Lead Records). Prospect Finder stays locked for preset users because it spends MoltSets credits (`FULL_ACCESS_ONLY_TABS` / `FULL_ACCESS_ACTIONS`). Existing rows are not changed. The 2 users who existed before were backfilled as full access.
- **Enforced server-side** (gate at the top of `serve` in [index.ts](supabase/functions/linkedin-api/index.ts)): blocked members get 403 on every action except `get_auth_url`, `exchange_token`, `get_my_access`. `GOOGLE_ACTIONS` (every Google Ads action, shared credential) need the `google_ads` feature or an admin; budget pacing omits Google spend without it. `sync_mcp_token` (issuing an MCP key, i.e. Connect Claude) needs the `connect_claude` feature or an admin. `admin_update_member_access` that removes `connect_claude` or sets `blocked` also runs `revokeMcpKeys`: every `mcp_api_keys` row whose stored token resolves to that member is deleted, so the user's permanent API key stops resolving on the next Claude connection (sessions already open on the Railway server keep their token in memory until they end or the server restarts). `FULL_ACCESS_ACTIONS` need a full-access member or an admin: MoltSets `find_prospects`/`moltsets_status` (owner's key) and `update_company_name` (shared cache). `BUDGET_ACTIONS` (`get_budget_pacing`, `get_budget_pacing_summary`, `save_account_budget`; rows keyed only by accountId) need the `pipelighter` feature (Pipelight employees, ticked in Admin) or an admin, even for full-access members; this applies to Claude (MCP) budget calls too. Budget Pacing, Prospect Finder and Account Health are `FULL_ACCESS_ONLY_TABS` and cannot be given as custom access; Budget Pacing is shown only to pipelighters and admins (`PIPELIGHTER_TABS`). A token LinkedIn cannot identify is treated as not blocked but not full access.
- **UI only**: tabs ([useMemberAccess](src/hooks/useMemberAccess.ts) → `canView`; the Sidebar shows tabs the user can't open greyed with a lock (click = toast, fully locked groups start collapsed; Social Listener too), ⌘K filters them out, redirects `?tab=` to the first allowed tab, fails closed with a retry screen). Social Listener is shown only to full-access users; Connect Claude only with the `connect_claude` feature. AI itself runs in `analyze-data`, which has no access check.
- **Edge actions**: `get_my_access` (admins always full), `admin_list_member_access`, `admin_update_member_access`. **Admin** = a Supabase session with the admin role, *or* a LinkedIn token whose member id (derived server-side) matches `profiles.linkedin_profile_id` of an admin user, so admins who only use "Continue with LinkedIn" can open `/admin` (which now checks `get_my_access.isAdmin` and sends logged-out visitors to `/auth?returnTo=/admin`).
- **Admin**: [MemberAccessManager](src/components/admin/MemberAccessManager.tsx) on `/admin` — per user: LinkedIn photo (initials fallback), name linked to their LinkedIn profile (`/in/{vanityName}` when LinkedIn returns it, else a LinkedIn people search by name), member id, last seen and joined date, ad accounts (from their last visit, with role), a tab picker (Full access / client preset / individual tabs), Connect Claude and Google Ads checkboxes, and an access switch.

### Claude activity (mcp_call_log)

Every call that reaches `linkedin-api` without a browser `Origin` and without the service key (i.e. from an MCP server) is logged after it answers: member id (from the token), action, account, inputs (tokens and keys stripped, capped at 4 KB), ok (status < 400 and the body does not start with `{"error"` / contain `"success": false`), status, duration. The `serve` wrapper does this with `EdgeRuntime.waitUntil`; dashboard and AI-chat calls are not logged. Rows older than 90 days are pruned on about one insert in 200. Claude never sends the user's question, so this is the tool call, not the prompt. `admin_mcp_activity` returns the last 30 days (max 2,000 rows); [ClaudeActivity](src/components/admin/ClaudeActivity.tsx) on `/admin` groups them per user (calls, failures, last used, top tools, top accounts) and expands to the latest 100 calls. Table created via `drizzle/migrations/0002_add_mcp_call_log.sql`; service role only.

## Dashboard navigation

Defined in [Sidebar.tsx](src/components/dashboard/Sidebar.tsx). Eight groups.

**Frozen items** — nav items marked `hidden: true` on their `NavItem` are filtered out of both the sidebar and the ⌘K command palette, but their routes/tabs still exist and render if reached by direct URL (`?tab=<id>`). Currently frozen: Campaigns (`campaigns`), Conv. Breakdown (`conv_breakdown`), Activity Report (`activity_report`), Account Health (`account_health`), Audiences (`audiences`), Titles (`standardized_titles`). Remove the flag to bring one back. A group whose visible items all become hidden renders nothing (no orphan header).

Groups and items:

### Main
| Item | Component |
|---|---|
| Overview | [AccountOverview](src/components/dashboard/AccountOverview.tsx), edge `get_account_overview` | Shaped like the client reports. Period picker (7/30/90 days, month to date) against the equal prior period. Rule-based headline (results with their change when ≥10%, cost per result and its change; figures rounded, cents only under 10; the strongest point highlighted in lime: a falling cost, else growing results, else the result), KPI strip (columns follow the tile count, 4–6 across on wide screens, picked to leave the fewest gaps, with a short last row stretched), companies most engaged right under What moved, "What moved" (full-width card right under the KPIs, above the trend chart, one column per group: Needs attention / Working / Changes, top 3 each with a per-column "Show N more"; rows each row = campaign tag or label, a muted detail line and optional advice, with the key number right-aligned in one column and coloured only for better / worse / watch; observations: Launched / Stopped / Paused / Edited (from `changeAuditStamps.lastModified`, with cost-per-result change since) / Ending (schedule ends within 7 days) / Better / Worse / Watch (under 50% of daily budget, CTR down ≥30% = likely fatigue, CPM up ≥35%, spend with no leads or conversions, form completion under benchmark) / Spend / Mix (activity share moved ≥15 pts); campaign schedule, audit stamps and budgets come from `get_account_overview`; campaign names render as `CampaignTag` labels: activity-colour dot + name, click to open that campaign in the Campaigns table; the same tags are used in the company drill-down), a trend chart with a metric picker offering only what the account has (leads/CPL, views/CPV, conversions/CPA, opens, engagements/CPE, clicks/CPC, CTR, impressions/CPM, spend; opens on the main activity's result), a "By activity" card per activity type (laid out to fill rows: columns follow the count, 4 → 2×2, a short last row stretches) (lead gen, InMail, video, website conversions, thought leadership by "TL" in the campaign name (only for engagement / website-visit / awareness campaigns: objective and format win, so a `tl_vv_video` campaign is Video), events, engagement, brand awareness, website visits), each with ad-type chips from its delivering campaigns (`adTypeOf`: single image / document, carousel, video, document, article, message, event…; click one to narrow the card to those campaigns) and the results its objective is bought for (leads/CPL/completion, sends/open rate/cost per open, views/CPV/completion, conversions/CPA, engagements/CPE, impressions/CPM, clicks/CPC) with benchmark pills (CTR 0.35%, TL CTR 3%, form completion = leads / form opens 5%; Close = within 80%), a **Video** card over every campaign that delivered video (any objective): views as the lead figure, cost per view / view rate / completed, one sentence naming the biggest drop-off, a horizontal funnel (started → viewed 2s+ → 25/50/75% → completed) with "% kept" per step on a square-root scale, neutral bars and the accent only on the biggest drop, and a per-video table aggregated by video name when more than one video ran (new edge `get_overview_videos`: one CREATIVE-pivot call with the video fields, `readCreative` names for the top 60 video ads, ads with the same name summed; each row shows the video, its campaigns, views, view rate, reached 50%, completed and cost per view), top 6 ads with the live LinkedIn ad preview (drawn at feed width 552×860 and scaled to the card, so the whole ad shows without scrolling inside the card) from the fast `get_overview_top_ads` (one CREATIVE-pivot analytics call, `readCreative` metadata for the top 30 candidates in parallel, copies of one post merged on `content.reference` or identical name, previews for the winners fetched in the same response; "Ran in N campaigns"; LinkedIn's preview API 422s lead gen ads ("Unsupported Creative Type"), so those are rebuilt as a sponsored-post card from the ad's intro text, image, headline and lead form CTA plus the account brand, labelled "Rebuilt from the ad's content"). The heavy `get_creative_report` now loads only when a campaign row is opened, for its ads list, a leads table with name, title, company and campaign (`get_lead_form_responses`, first 100 in the period), **Account momentum** (headline count with decision-maker and steady counts, then three columns side by side, Warming up / Newly engaged / Cooling down, each with its count, meaning and top 5 companies (show up to 25): logo, LinkedIn link, 5-dot engagement-level meter, decision-makers flag, engagements per 30 days before → now; a Decision makers only toggle; rules behind a disclosure; Both / Paid / Organic switch re-classifies client-side from the raw runs; fixed 30d vs prior 60d, independent of the period picker; same three `get_company_intelligence` calls and `buildMovers`/`rankMovers` as Account Intel, loaded automatically in the background and cached per account: counts plus top 6 warming / new / cooling companies with favicon, LinkedIn link, engagement level and decision-maker flag), most engaged companies, labelled paid (`get_overview_companies`: a ranked table, # / company with logo and LinkedIn link / "Reached by" activity chips and campaign count / impressions / clicks with a relative bar / CTR / leads or conversions; a row expands to its per-campaign figures; ranked by leads + conversions, then clicks), **Who the ads reached** (`get_demographic_analytics`: seniority, job function, job title): three call-outs (decision makers = Director and above, share of reach and of clicks; *Responds best* and *Least responsive for its reach* across job functions and titles, by share of clicks ÷ share of impressions with the 0.8–1.2 "about average" band; best needs ≥3% of reach, least ≥8%; groups under max(500, 1% of impressions) are never called out), then three side-by-side lists (Seniority by level, Job function, Job title; top 6 with show all), each row with a grey share-of-impressions bar over an orange share-of-clicks bar and "reach → clicks" figures, the click figure green when ≥1.2× and orange when ≤0.8×, and the top 10 campaigns (rows expand to period-over-period stats, the campaign's ads and an *Open in Campaign Manager* link). **CRM influence** ([CrmInfluence](src/components/dashboard/CrmInfluence.tsx), [crmInfluence.ts](src/lib/crmInfluence.ts)): optional, overview-only; upload a CRM CSV (accounts or deals; columns auto-detected and editable: company, website/email, amount, deal stage, deal date, deal ID). Rows dedupe by deal ID (else identical rows), group into accounts and match to every company reached in the period (`get_company_demographic`, paged) by website first, then normalized name. KPIs: accounts influenced (matched and reached in the period) of CSV accounts, engaged (clicked or engaged), spend on those accounts vs the period's spend; with amount: pipeline influenced (open + won, lost excluded) and × period spend; with stage: won influenced, return on spend (won influenced ÷ spend), open influenced, share of CSV pipeline, and a by-stage table (won/lost by keyword, raw stage values). Deals dated before the period start are not counted. Top 8 campaigns and ads by influenced accounts (engaged, pipeline touched; overlapping, no total) from new edge `get_overview_influence` (`orgIds` of matched accounts: one MEMBER_COMPANY query per delivering campaign, ≤60, and per top-spend creative, ≤25, filtered to those orgs; ad names via `readCreative`, copies of one post merged). The full drill-down stays in Influence Matcher. Responses are cached per account + period for the session (Try again clears them). In the client preset since Dec 7, 2026 |
| Sidebar brand | [Sidebar](src/components/dashboard/Sidebar.tsx) `brand` prop, edge `get_account_brand` | The header shows the company page name (else the ad account's name) and logo of the page the selected account belongs to (`/rest/adAccounts/{id}` → `reference` → `organizationsLookup` with `logoV2`). Logo URL kept 3 days in localStorage (LinkedIn signs and expires them); LinkedIn tile when there is no logo or no account |

### Campaigns
| Item | Component | Hook |
|---|---|---|
| Campaigns | [CampaignTable](src/components/dashboard/CampaignTable.tsx) | [useLinkedInAds](src/hooks/useLinkedInAds.ts) |
| Budget Pacing | [BudgetPacingDashboard](src/components/dashboard/BudgetPacingDashboard.tsx), [MegaBudgetPacingDashboard](src/components/dashboard/MegaBudgetPacingDashboard.tsx) — per-account LinkedIn, Google, and Additional pacing lanes with inline budget/spend editing; each client can be linked to a Google Ads customer ([GoogleAccountLinkPicker](src/components/dashboard/GoogleAccountLinkPicker.tsx)) so Google spend is pulled live instead of typed | [useBudgetPacing](src/hooks/useBudgetPacing.ts), [useMegaBudgetPacing](src/hooks/useMegaBudgetPacing.ts), [useGoogleAdsLinks](src/hooks/useGoogleAdsLinks.ts) |
| Creatives | [CreativeGallery](src/components/dashboard/CreativeGallery.tsx) — detail dialog embeds a live LinkedIn-rendered ad preview (`get_ad_preview`, `/rest/adPreviews`), with tabs when more than one version is returned, falling back to the stored image plus the reason when LinkedIn refuses | [useCreativeReporting](src/hooks/useCreativeReporting.ts) |

### Bulk Editing
| Item | Component | Hook |
|---|---|---|
| Add Ads to Campaigns | [BulkCreativeCopy](src/components/dashboard/BulkCreativeCopy.tsx) | [useBulkCreativeCopy](src/hooks/useBulkCreativeCopy.ts) |
| Campaign Editor | [CampaignTargetingEditor](src/components/dashboard/CampaignTargetingEditor.tsx) | — |
| Audience Templates | [AudienceTemplates](src/components/dashboard/AudienceTemplates.tsx) | [useAudienceTemplates](src/hooks/useAudienceTemplates.ts) |

**Add Ads to Campaigns** — copies existing ads into other campaigns in bulk (N sources × M campaigns → N×M new creatives). Backend `bulk_copy_creatives`; platform-only (JWT + can_write gated), creates as Draft by default. Only *duplicable* ad types are listed (skips inline text/spotlight/follower, Message/InMail and dynamic ads — no shareable content reference). Source list defaults to **Active** ads (server-side status filter) for speed, with a status selector (Active/Paused/Draft/All). Names come from the REST creative `name`, then the post's text, then the analytics report. When copying a **lead gen** ad, an optional picker assigns a form (`list_lead_forms`) + CTA to the copies — `leadgenCallToAction` is DRAFT-only, so those copies are made Draft, the form/CTA is set via `partial_update`, then activated if Active was chosen. UI is a two-panel, numbered picker with a sticky action bar.

**Campaign Editor** — bulk targeting edits across multiple campaigns. Job titles, skills, companies, industries, and countries/locations (search or bulk import, sent as the generic `locations` facet) can be added, replaced, or excluded. A separate **Remove** mode accepts job titles only: it deletes matching titles from every inclusion clause without adding exclusions, skips campaigns where none are present, and reports removed versus not-included titles by name. Adding countries widens the campaign's existing location list rather than adding a new AND layer. Add mode merges companies/industries into the campaign's existing organization OR clause, including uploaded company-list audience facets, so one-off additions widen that organization targeting instead of creating a new AND constraint. Backend `update_campaign_targeting`. Moved here from Reports (it is a bulk operation). Campaign writes use the connected LinkedIn access token and verify the user's account role directly with LinkedIn, so reconnecting LinkedIn is sufficient and no separate app sign-in is required.

**Audience Templates** — reusable named audiences (include + exclude lists) stored in `saved_targeting_audiences` (new `exclude_entities` column). Assign an audience to any set of campaigns; assignments persist in `audience_campaign_assignments` (audience_id × campaign_id, last sync time/status) so an edited audience can be re-synced to all its campaigns. Applying treats the template as authoritative for its supplied include and exclude facets: exclusions replace the campaign's old values for that facet rather than accumulating them. The visible draft is saved before sync, and both layers are preflighted independently against LinkedIn's 100-value-per-facet limit. Platform-only write (canWrite gated).

**Any targeting facet, not just four** — the editor exposes ~28 facets grouped as Job / Company / Lists & audiences / Education / Interests / Demographics (titles current+past, seniority, function, years of experience, skills, employers current+past, industries, company size, revenue, growth rate, followers, matched audiences and dynamic/lookalike segments, degrees, fields of study, schools, interests, member traits, groups, age, gender, locations, language). Backend `search_targeting_entities` runs typeahead for searchable facets and full value-list retrieval (`q=adTargetingFacet`) for enumerable ones; entities carry their full `facet` URN. `update_campaign_targeting` accepts a generic `params.facets` map (`{ facetUrn: [urn…] }`), merged with the four legacy shortcut params, so any facet can be replaced/added/excluded. **Import from an existing campaign** (`get_campaign_targeting_entities`) pulls every facet on a chosen campaign — includes and excludes — resolved to readable names, to seed a template. Buckets in the UI are grouped by facet with counts.


**Facet capacity (100-value limit)** — LinkedIn caps each targeting facet at 100 values per campaign, so a bulk exclusion can fail per campaign with `titles length 117 cannot exceeded maximum 100`. The backend now computes the merged facet size before the PATCH and, when it would exceed 100, skips that campaign with a `FACET_LIMIT_EXCEEDED` result carrying existing/adding/total/room counts (no LinkedIn call). A read-only companion action `preflight_campaign_targeting` runs the same merge math and powers the inline "N of M campaigns will exceed the 100-value limit" warning above Apply. An optional `fillToLimit` flag adds only as many values as fit (selection order) instead of skipping. The editor shows a per-campaign result report (updated / skipped / failed) with Copy report, replacing the wall-of-text toast.

### Analytics
| Item | Component | Notes |
|---|---|---|
| Analytics | [AnalyticsDashboard](src/components/dashboard/AnalyticsDashboard.tsx) | Core metrics + charts |
| Campaign Reports | [CampaignReportingTable](src/components/dashboard/CampaignReportingTable.tsx), [CampaignGroupPerformanceTable](src/components/dashboard/CampaignGroupPerformanceTable.tsx) | |
| Creative Reports | [CreativeReportingTable](src/components/dashboard/CreativeReportingTable.tsx), [CreativeNamesReportTable](src/components/dashboard/CreativeNamesReportTable.tsx) | |
| Reports | [ReportingSection](src/components/dashboard/ReportingSection.tsx) | Demographic + company reports |
| Weekly Report | [WeeklyReport](src/components/dashboard/WeeklyReport.tsx) | Sun–Sat weeks, last-full-week comparison. Entry point for client publishing |
| Conv. Breakdown | [CompanyConversionBreakdown](src/components/dashboard/CompanyConversionBreakdown.tsx) | Company × conversion cross-tab |
| Activity Overlap | [ActivityOverlap](src/components/dashboard/ActivityOverlap.tsx), [useActivityOverlap](src/hooks/useActivityOverlap.ts), [activityOverlap](src/lib/activityOverlap.ts) (+ [tests](src/lib/activityOverlap.test.ts)) | `?tab=activity_overlap`. Which companies each *activity type* reached and how much those audiences overlap. Every non-DRAFT campaign (`get_campaigns`, stripped to id/name/status/format/type/objective) is classified by ordered rules on the lowercased name + format (`DEFAULT_RULES`: InMail, newsletter, retargeting, calculator, Gartner, event, TL video, TL, brand, `LI_` series; `ACCOUNT_RULES` for per-client sets), falling back to the scorecard's `activityOf()`; a **classification review** lets you override any campaign (saved in localStorage per account). Only campaigns that delivered in the window are read: one `get_campaign_report` (campaign pivot, `timeGranularity` ALL) runs alongside `get_campaigns`; if it fails or comes back all zeros, campaigns whose `runSchedule` ends before the window or starts after it are skipped instead. Company × campaign touches come from `get_company_campaign_breakdown` in batches of 25, two in flight, each failed batch retried once, with `dateRange: {start, end}` strings; names from `get_company_demographic` in slices of 500, three in flight (the first reports `totalCompanies`), loaded alongside the scan with a progress line (rows show `Loading… (id)` meanwhile, `Unresolved (id)` if LinkedIn has no name); raw responses cached per account + dates in module memory. A touch = one impression to a member of the company (one delivery for InMail). Sections: generated headline (strongest of single-activity share, highest "only this" share among types other than the largest, highest overlap pair; types under 5% of companies ignored), KPIs, activity landscape (also saw others / only this), by-type grid with keyboard-accessible drill-down (top 15 companies with other-type count, campaigns), the **overlap matrix** (`overlap[A][B] = |A∩B| / |A|`, asymmetric, ordered by reach, primary-alpha heat), activities-per-company histogram, top 15 companies with mix bar, company lookup (top 25 / search), footnote with a **coverage check** (company touches ÷ the campaign report's summed impressions; warns under 50% or over 100%). *Min touches* Any / 5+ / 10+ (LinkedIn returns no company × campaign row under 3 impressions, so 3+ would equal Any). CSV: company × activity, company × campaign, matrix. Colours: the 8 `--chart-N` slots by raw touches (stable across thresholds), neutral after the eighth |
| Activity Report | [ActivityReport](src/components/dashboard/ActivityReport.tsx) | |
| Creative Analyzer | [CreativeAnalyzer](src/components/dashboard/CreativeAnalyzer.tsx) | **AI** — agentic tool-calling |
| Lead Gen Analyzer | [LeadGenAnalyzer](src/components/dashboard/LeadGenAnalyzer.tsx) | **AI** — CPL, form quality, audience |
| Account Health | [AccountHealthCheck](src/components/dashboard/AccountHealthCheck.tsx) | |
| Segmentation | [PerformanceSegmentation](src/components/dashboard/PerformanceSegmentation.tsx) | Naming-convention parser + benchmarks, per-account configs |

### Audience
| Item | Component | Notes |
|---|---|---|
| Audiences | [AudienceInsightsHub](src/components/dashboard/AudienceInsightsHub.tsx), [AudienceExpansionSuggester](src/components/dashboard/AudienceExpansionSuggester.tsx) | Live size estimates via Audience Counts API |
| Company Timeline | [CompanyEngagementTimeline](src/components/dashboard/CompanyEngagementTimeline.tsx) | |
| Influence Matcher | [CompanyInfluenceMatcher](src/components/dashboard/CompanyInfluenceMatcher.tsx), [DealInfluence](src/components/dashboard/DealInfluence.tsx), [useDealInfluence](src/hooks/useDealInfluence.ts) | CRM CSV → LinkedIn attribution, 4-level drill-down. **Deal influence** panel (button-triggered): every matched company aligned on its own deal date (earliest parseable date in the CSV's date column), with daily paid touches from Ad Analytics (`breakdown: 'touches'`) over 26 weeks before to 4 weeks after. Verdict per company (*touched before deal* / *only after* / *not reached* / *too old* / *no date*), KPIs (deals touched before close, median first/last touch, decision-maker and organic share), a weekly chart relative to the deal (paid totals + share of deals touched), and a company × week heatmap ranked by an influence score (reach 25, engagement 25, recency 15, weeks touched 10, decision makers 15, organic 10). Click a row for the campaigns that touched it before the deal. **Campaign credit by deals**: per campaign, deals touched before close, share of touched deals, first-touch and last-touch counts. When LinkedIn refuses the campaign × company split in one query, the panel follows up with `breakdown: 'touch_campaigns'` (one MEMBER_COMPANY daily query per served campaign, top 60) and shows progress. **Action lists** (CSV export each): *Never reached* = unmatched CRM rows plus matched companies with no pre-deal touch; *Engaged, not in CRM* = Account Intel 365d companies matching no CSV row (name/domain, the matcher's normalizers), ranked by engagement level, with decision-maker flag. **Influenced by** per company: *Paid + organic / Paid / Organic / None* before the deal, with a filter on Company by company (counts per group). Organic comes from Account Intel's six windows (`breakdown: 'windows'`, replacing the single 365d call; it falls back to that call if windows fail): `organicTiming()` differences them into age bands and counts a band as before the deal only when all of it is at least as old as the deal; the band holding the deal date is shown separately (`*` + tooltip) and not counted; deals over 365 days old have unknown organic. Organic-only companies now score (organic 10 + decision makers 15). A note explains why the list differs from the results table below: same matched companies, minus those with no date, but the table's *Influenced* = any paid impression in the page date range (before or after the deal), sorted by spend, while this ranks influence before each deal. Decision makers (Director+, 90d) come from Account Intel and are **not** aligned to deal dates. CSV export |

### Prospecting
| Item | Component | Notes |
|---|---|---|
| Prospect Finder | [ProspectFinder](src/components/dashboard/ProspectFinder.tsx), [useProspectFinder](src/hooks/useProspectFinder.ts), [prospectMatch](src/lib/prospectMatch.ts) | Campaign demographics → named people via MoltSets. With **one campaign** picked, a *Campaign targeting* card shows its targeting (`get_campaign_targeting_entities`: titles, seniority, job function, skills, locations, exclusions) and a *Match campaign targeting* switch (on by default) that pre-ticks engaged titles matching a targeted title, adds the targeted titles to the search (capped at 25 because `find_prospects` trims to 25: ticked titles first, then targeted; the UI says how many targeted titles were sent, and scoring still uses all of them), maps LinkedIn seniorities to MoltSets values (Director/VP also add Head, CXO → C Suite) and pre-fills the country when exactly one country is targeted. Results are scored 0–100 on title (50, exact/contains/token overlap, abbreviations expanded), seniority (25), function (15, title keywords per LinkedIn function) and location (10; "City/State, Country" targets must match the person's city or state, metro regions match on the place name), scaled to the facets the campaign uses; excluded titles/seniorities are dropped; ranked by score with strong ≥70 / partial ≥40 / weak hidden behind a toggle; CSV gains Match score and Matched on |
| Competitor Ads | [CompetitorAds](src/components/dashboard/CompetitorAds.tsx), [useCompetitorAds](src/hooks/useCompetitorAds.ts) | Any advertiser's public LinkedIn ads via `get_competitor_ads`: formats, run dates, impression ranges, markets, targeting types. Search-on-demand only (Ad Library throttle), exact-name on by default, CSV export, links to each ad. Account-independent, no Supabase session needed. **Watched competitors** card on top ([CompetitorWatch](src/components/dashboard/CompetitorWatch.tsx), [useCompetitorWatch](src/hooks/useCompetitorWatch.ts)): a per-account competitor list; new Ad Library ads are flagged (lime row, "N new") until marked seen. Checked on visit, at most once a day per competitor: the Dashboard mounts `CompetitorWatchChecker` for users who can see the tab, which checks stale competitors one at a time, 30 s apart. Rows show the company logo (LinkedIn logo, else the website's icon, else initials) and a one-line digest; opening one shows new ads as cards, a 30-day digest (formats, markets, running, launched this week vs last, impressions floor) and the other ads behind a paged disclosure. **Bulk add**: comma-separated names or "Paste a list" (one per line); looked up one at a time ~7 s apart (Ad Library throttle), ambiguous names queue a pick, then the batch is baselined together |
| Account Intel | [CompanyIntelligenceTable](src/components/dashboard/CompanyIntelligenceTable.tsx), [useCompanyIntelligence](src/hooks/useCompanyIntelligence.ts), [AccountMovers](src/components/dashboard/AccountMovers.tsx), [useAccountMovers](src/hooks/useAccountMovers.ts), [accountMovers](src/lib/accountMovers.ts), [CampaignScorecard](src/components/dashboard/CampaignScorecard.tsx) | `?tab=account_intel`. **Loads itself:** 1.5 s after an account opens, Dashboard calls `preloadCompanies` + `fetchSegments` (users who can see the tab only), so the 90-day all-companies list and the matched audiences are ready or on their way when the tab opens. Lists live in a module store in `useCompanyIntelligence`, not in the component: they survive tab switches, are reused for 30 minutes, the newest 3 are kept, and a page reload clears them. Starting another account or filter stops the running scan. *Load companies* is only needed for other filters; *Reload* always refetches. Identical requests in flight share one call (Overview's momentum and the preload both need the 90-day list). `?tab=account_intel`. Companies engaging with the account via the Company Intelligence API: an **API connection** card (one-row check on account change, classified errors), then **Account momentum** (button-triggered; three Account Intel calls: 30d, 90d, Director+ merged 90d). Prior period = 90d − 30d sums per company, clamped at 0. *New* = engaged in 30d with no prior impressions or engagements; *warming* = ≥3 engagements in 30d and a daily rate ≥1.5× the prior 60d; *cooling* = ≥3 prior engagements and a prior rate ≥1.5× the recent one (engagements = paid + organic; levels shown for context). A *Paid + organic / Paid / Organic* switch re-classifies client-side from the raw runs kept in the hook (no refetch; the scorecard and weekly report always use paid + organic). Each list can become a **LinkedIn company audience** ([CompanyAudienceActions](src/components/dashboard/CompanyAudienceActions.tsx), [useCompanyAudience](src/hooks/useCompanyAudience.ts)): *Download for LinkedIn* (CSV in LinkedIn's company-list template: `companyname,companywebsite,linkedincompanypageurl`) or *Create audience* (dialog: name, count, <1,000 warning since LinkedIn recommends ≥1,000) → `create_company_audience`; created audiences list with *Check status* (`get_company_audience`). Nothing is attached to a campaign. Tabs *Warming up / Newly engaged / Cooling down*, ranked decision makers first, CSV export each. Companies in 30d but missing from 90d (truncated run) are left out and counted. Then the **Campaign scorecard** (button-triggered, uses the Engaged companies lookback so it shares the breakdown cache with the drill-down): the `breakdown: 'campaign'` data (shared with the drill-down) per campaign → companies reached / engaged (≥1 paid click or engagement) / High+ / qualified leads, plus spend → cost per engaged company, per High+ company, per qualified lead; grouped by *Objective + activity / Objective / Activity / Ad type / none* (groups collapsed to one aggregate row by default; click a group or tick *Show campaigns* to see its campaigns; *Ad type* = `adTypeOf()`, LinkedIn format only, no names — `STANDARD_UPDATE` is "Single image / document" since campaign level can't tell them apart). A *Companies / Seniority* view switch: **Seniority** loads on first use via `breakdown: 'campaign_seniority'` (`fetchCampaignSeniority`: one Ad Analytics `MEMBER_SENIORITY` call per scorecard campaign, `campaigns[0]` filter, same days ending today; members, not companies) into component state, never the shared breakdown slot; a group × seniority matrix with a metric switch (% of impressions with heat shading, impressions, CTR, spend, leads, cost per lead), only seniority columns that have data, groups as straight sums; CSV export per campaign × seniority. Companies view: ([campaignActivity](src/lib/campaignActivity.ts): activity from LinkedIn `format`/`type` first — message ads, CTV when a campaign flag names it — then the campaign name, separator-aware, e.g. `TL`/`TLA`/thought leader, CTV, InMail, doc/eBook, event/webinar, video, carousel — then a humanised format; thought leadership is name-only since post authors are partner-gated; *(by name)* marks inferred ones), group subtotal rows count each company once (costs = group spend / distinct companies), rows cheapest cost per engaged company first; a *Movers* column (warming + new accounts reached) once momentum has loaded; notes for spend outside the 60 analysed campaigns, a failed spend query, or an older deploy (costs hidden). Then a company table with LinkedIn's engagement level, paid metrics, qualified leads, **organic** impressions/engagements and a paid/organic mix (KPI: paid + organic, organic only). **Matched audience** dropdown (ad segments the account's campaigns include in targeting, plus API-created DMP segments; combines with the lookback only, so it clears seniority, job function and campaign). Separate **Seniority** dropdown (all, **decision makers (Director+, merged)**, one seniority) and **Job function** dropdown. LinkedIn takes only one of the two, so picking one clears the other. Lookback 7–365d, campaign filter, CSV export. Company logos are the website's favicon from Google's favicon service (`s2/favicons`, so the company domain is sent to Google), with an initials badge when there is no website or the icon fails to load. **Per-company drill-down** (click a row, like Company Demographics): *By campaign* = objective → campaign rows with engagement level and paid metrics; *By audience* = engagement per seniority and job function (90d). Click a campaign row for its **creatives** (from Ad Analytics, since Account Intel has no creative filter: impressions, clicks, leads, spend; no engagement level or qualified leads) |
| Company Journey | [CompanyJourney](src/components/dashboard/CompanyJourney.tsx), [useCompanyJourney](src/hooks/useCompanyJourney.ts) | `?tab=company_journey`. One company over time. Pick a company from those engaged in the last 365 days (searchable, with logos) and a time frame of 7–365 days. It shows **engagement level per window** (7d…365d), with a *newly engaged / warming up / cooling down / steady* badge using the same rule as Account momentum ([accountMovers](src/lib/accountMovers.ts) `momentumOf`), and KPI tiles holding the exact Account Intel totals for the window. The **timeline** chart (daily, weekly above 90 days) has paid bars stacked by the top 6 campaigns plus *Other* (Ad Analytics), and organic as a dashed step line: each Account Intel period's total spread evenly over its days. It marks first touch and peak, and has a metric switch (impressions, engagements, clicks, leads, video views) and a paid / organic / both switch. **Click a bar** to see that day's or week's campaigns (impressions, clicks, engagements, leads, conversions, video views, spend) plus the organic context of its period. The **By period** table shows exact paid vs organic per non-overlapping period. |

### Tools
| Item | Component |
|---|---|
| Title Checker | [TitleCheckerPage](src/components/dashboard/TitleCheckerPage.tsx) |
| Titles | [StandardizedTitlesPage](src/components/dashboard/StandardizedTitlesPage.tsx) |
| Name Report | [NamingConventionReport](src/components/dashboard/NamingConventionReport.tsx) |

### Leads
| Item | Component |
|---|---|
| Forms & Leads | [LeadGenFormsTable](src/components/dashboard/LeadGenFormsTable.tsx), [LeadSyncReport](src/components/dashboard/LeadSyncReport.tsx) |
| Lead Records | [LeadRecordsViewer](src/components/dashboard/LeadRecordsViewer.tsx) |

Company Intelligence also supports the backend-only `breakdown: 'campaign_title'`: `fetchCampaignTitle` returns `byTitle[campaignId]` with numeric title IDs (strings), impressions, clicks, spend, leads and conversions. Explicit `from`/`to` YYYY-MM-DD dates override the seniority-style lookback when both are supplied; up to 60 campaigns run four at a time with per-campaign failures and no top-N row trimming. MCP `call_linkedin_action` forwards these params unchanged; no dashboard controls were added.

## Posts space (ThoughtOS)

Accounts listed in `POSTS_WORKSPACES` ([postsSpace.ts](src/lib/postsSpace.ts)), today Panorays, Hyro, Datafy,
Reindeer AI, Opti, Sellence and Luminar,
show an **Ads Buddy / ThoughtOS** switch in the sidebar to full-access users. ThoughtOS has five tabs
([PostsSpace.tsx](src/components/posts/PostsSpace.tsx)). Each opens with one sentence (`PageHead` in
[shared.tsx](src/components/posts/shared.tsx)) instead of the dashboard's page title:

- **Results** ([ResultsTab.tsx](src/components/posts/ResultsTab.tsx), opens first): every published post
  as a bar in date order, one slot per post, scheduled ones after them, a dashed line for the usual
  post, filter by writer. The picked post shows below as it looks in the LinkedIn feed
  ([LinkedInPost.tsx](src/components/posts/LinkedInPost.tsx): writer, headline, text with *see more*, image,
  real reaction types; the Like / Comment row is only drawn), then its numbers, ads and the people who
  engaged. *Everyone who engaged* covers all posts. The headline compares the most seen post with the
  median (`standout`, `usualImpressions` in [postsSpace.ts](src/lib/postsSpace.ts)); it needs four posts
  with numbers and a gap of 1.5 times, otherwise it only counts posts. Impressions include ads.
- **Posts** ([PostsTab.tsx](src/components/posts/PostsTab.tsx)): the AI ask bar, drafts as cards, what
  goes out next, and the published table with each post's ads, ad spend and paid impressions. These come
  from edge `get_post_ads`, which sums **every** ad of a post over the last three years. A post's reactions open who reacted.
- **Documents** ([DocumentsTab.tsx](src/components/posts/DocumentsTab.tsx)): each document as a row of
  pages, one per post in it: grey is published, white a draft or scheduled, dashed has no draft.
- **Engage**: new posts from the people followed in ThoughtOS.
- **Writers and access** ([WritersTab.tsx](src/components/posts/WritersTab.tsx)): per writer, impressions
  by month, best post, the start of the voice profile and the LinkedIn connection; then who has access.
  Workspace owners, workspace admins and platform admins ([Access.tsx](src/components/posts/Access.tsx))
  also get **Invite people** (the workspace's ThoughtOS invite link), a role picker (view / write and
  publish / also manage people) and Remove. Owner rows and your own row are locked. The link leads to
  ThoughtOS, not Buddy, joins as view only, and suits only people new to ThoughtOS: an existing writer's
  profile moves to the new client, and someone already signed in there is sent home without joining.
  Access to the ads side stays in `/admin`.

*Export CSV* in any people list ([PeoplePanel.tsx](src/components/posts/PeoplePanel.tsx)) downloads the
people shown (name, headline, profile, reactions by type, comments).

- Write with AI ([WriteWithAI.tsx](src/components/posts/WriteWithAI.tsx)): topic, writers, count,
  length, guidance and source links go to ThoughtOS's `create-document`. The answer is split into
  posts ([aiPosts.ts](src/lib/aiPosts.ts)) to edit, rewrite (`rewrite-section`) and save as a document,
  its sections and draft posts. Opening a draft edits it in place. No PDF upload yet.
- Write it yourself ([WriteYourself.tsx](src/components/posts/WriteYourself.tsx)): next to *Write with AI*;
  one post typed or pasted for one writer, saved as a draft with no document. **Fix structure**, in every
  post editor, calls ThoughtOS's `structure-post`: it reorders, splits and spaces the text without
  changing what it says, lists what it did, and can be undone.
- Assign: a draft can be given to another writer from the post
  ([DraftEditor.tsx](src/components/posts/DraftEditor.tsx)) or from Documents
  ([DocumentsTab.tsx](src/components/posts/DocumentsTab.tsx)), which shows who each document and each
  post in it is assigned to, how many posts it holds, and sorts by date. A section with no draft, or a whole old document, can be turned into
  drafts for a writer.
- Publish: a saved, unscheduled draft goes to the writer's own LinkedIn through ThoughtOS's
  `linkedin-post`, after a confirmation. Refused for a video, over 3,000 characters, a writer without
  LinkedIn, or a post that changed meanwhile. An unclear answer (5xx, timeout) locks the button.
- Edit or delete a live post ([LivePost.tsx](src/components/posts/LivePost.tsx), in the post's panel):
  only posts published through ThoughtOS (`isLivePost`), for people who may publish, while the writer is
  connected to LinkedIn. Both confirm first and say when the post runs in ads. They go through
  `linkedin-post` with `action: 'edit' | 'delete'`. A deleted post keeps its row, text and results,
  marked "Deleted from LinkedIn" (`posts.linkedin_deleted_at`), and is no longer synced.
- Delete a document: platform admins only, after a confirmation. Its posts are detached first and stay
  in Posts (the database refuses otherwise); a failed delete attaches them again.
- Writing, assigning and publishing show for platform admins and workspace `admin` / `creator`, the
  rule in ThoughtOS's database. Workspace owners are left out there, though ThoughtOS's screens let
  them in.
- Data: ThoughtOS's own Supabase through [client.ts](src/integrations/thoughtos/client.ts).
  `isAllowedRequest` there lists every request Buddy may send; scheduling, deleting a post's row and status
  changes are refused in the browser before they leave. Column lists live in [usePostsSpace.ts](src/hooks/usePostsSpace.ts); never select
  the publisher token columns.
- Sign-in: [signIn.ts](src/integrations/thoughtos/signIn.ts) opens a popup that returns to
  [thoughtos-callback.html](public/thoughtos-callback.html). That address must be in ThoughtOS's
  allowed redirect URLs, per origin.
- Ad counts come from `get_creatives`. Ad spend comes from `get_overview_top_ads` over 12 months, so
  it is a floor, shown as "$28,100+", and missing for posts outside the top ads.

## Cross-cutting features

Campaign Editor → **Account lists** opens an account-scoped popup with search, list-type filtering, multi-selection and Include/Exclude controls. It reads every available contact, company and third-party ad segment (paginated), optionally labels subtypes from DMP metadata, shows processing/unusable status, and adds selected lists to the targeting set. Apply uses the shared preflight, overlap-moving rules and full change report; switching accounts clears the old targeting selection. LinkedIn may withhold company/contact subtype metadata even when list targeting is available.

Campaign Editor preflight and writes reject separate Company names AND Company size/Industry include clauses with a clear compatibility message, leaving existing filters unchanged. Failed updates retain the per-campaign result report instead of throwing away details for an aggregate toast.

Include/exclude conflicts never fail: in every targeting write (`update_campaign_targeting` / preflight, all modes, used by Campaign Editor, Audience Templates and MCP) a value being included is removed from that campaign's exclusions and a value being excluded is removed from its inclusions (`resolveTargetingConflicts` in `targeting-compatibility.ts`; an emptied include clause is dropped). Each result carries `moves`, the preflight warns before applying, and the Audience Templates editor moves a value between its own Include/Exclude lists the same way. Results render in the shared [TargetingChangeReport](src/components/dashboard/TargetingChangeReport.tsx): every campaign, per-facet changes, moved values by name, status filters, copy-to-spreadsheet and CSV download.

- **AI analysis panel** — [AIAnalysisPanel](src/components/dashboard/AIAnalysisPanel.tsx) + [useAIAnalysis](src/hooks/useAIAnalysis.ts)
- **Custom fields** — [CustomFieldEditor](src/components/dashboard/CustomFieldEditor.tsx), per campaign / campaign group
- **Campaign targeting editing** — [CampaignTargetingEditor](src/components/dashboard/CampaignTargetingEditor.tsx), writes targeting back to LinkedIn (surfaced under **Bulk Editing → Campaign Editor**)
- **CSV export** — most report tables, via [exportUtils](src/lib/exportUtils.ts)
- **MCP setup** — [ConnectClaude](src/components/dashboard/ConnectClaude.tsx); syncs the key's token via edge `sync_mcp_token` (no client access to `mcp_api_keys`; the legacy MCP server reads it through the `lookup_mcp_token` RPC). The legacy server answers calls on a stale session (after a Railway restart) statelessly rather than with "Server not initialized"
- **Error boundary** — [ErrorBoundary](src/components/ErrorBoundary.tsx) wraps the dashboard tab content (in [Dashboard.tsx](src/pages/Dashboard.tsx)); a render crash shows a recoverable card with the error message instead of a blank page, and resets on tab change
- **Command palette** — [CommandPalette](src/components/dashboard/CommandPalette.tsx), ⌘K to jump to any screen/action (built off the sidebar's exported `navGroups`)

## Design system

Tokens live in [src/index.css](src/index.css) (CSS variables) + [tailwind.config.ts](tailwind.config.ts); all shadcn components inherit them.

- **Pipelight light** — the agency's brand system; full rules in [.impeccable.md](.impeccable.md). Canvas `#fafaf7` with a 28px dot grid, white cards with hairline borders and 16px radius, ink text and ink primary buttons. `--primary` is orange-dark `#b43600` (links, selection, active, tints); `--brand` `#ff4d00` is for the logo, chart series 1, the best bar and the focus ring; `--lime` highlights (ink text only); `--peach` soft chips; `--compare` for comparison series. Tailwind: `bg-brand`, `bg-ink`, `bg-lime`, `bg-lime-tint`, `bg-peach`, `text-text-2`, `bg-compare`, `shadow-ink`. LinkedIn blue stays separate (`--linkedin`).
- **Typography** — **Bricolage Grotesque** for `h1`–`h6`, page titles, stats (`font-display` / `font-heading`); **Inter** for UI text (`font-sans`); **JetBrains Mono** for code. Weights 400–600, sentence case (no uppercase tracked labels anywhere).
- **Logo** — [src/assets/pipelight-logo.png](src/assets/pipelight-logo.png) (also `public/`, used as favicon). The MCP servers serve the same logo (256px PNG, [mcp-server/src/logo.ts](mcp-server/src/logo.ts)) as the connector icon at `/logo.png` and `/favicon.ico` and in `serverInfo.icons`. Claude still shows Railway's icon while the server lives on `*.up.railway.app`; a custom domain is pending (see HISTORY, Dec 9). Sidebar fallback when an account has no company logo; landing, callback and the published report header.
- **Sidebar** — white surface; active row = surface step + the lime **signal dot** (`.signal-dot`, the logo's dot, used only for active/live). Group labels in sentence case. [Sidebar.tsx](src/components/dashboard/Sidebar.tsx) renders its own `NavRow`.
- **Ink tile** — `.ink-tile` (ink background, lime number, `shadow-ink`) marks the one standout fact per layout: Overview's main-result KPI, the published report's Leads tile, the landing CTA. `MetricCard` takes `highlight` for it; stat cards carry no icons, washes or sparklines.
- **Chart colors** — `--chart-1..8`: orange, ink, then teal, amber, blue, pink, violet, grey (distinct hues, not re-validated for CVD after the swap). Fixed slot order; components use `hsl(var(--chart-N))`, never raw hex or Tailwind hues (`blue-500` etc. were mapped to tokens Dec 6).
- **Shadows/radius** — neutral soft shadows (`--shadow-xs..lg`, `--shadow-ink`), 10px control radius, cards `rounded-2xl`. The legacy `.gradient-primary` / `.glow-primary` / `.gradient-mesh` / `.text-gradient` utilities are neutralised to flat equivalents; no hue gradients, glows or side-stripe borders.
- **Widget kit** — [widgets.tsx](src/components/dashboard/widgets.tsx): `WidgetCard` (card shell with title/subtitle/toolbar header), `EmptyState`, `StatusPill` (semantic tones: success/warning/danger/info/neutral), `SegmentedControl`, `ChartLegend`. All dashboard panels build from these; the budget-pacing dashboards were also moved onto the kit and LeadGenAnalyzer / CompanyInfluenceMatcher normalized to semantic status colors (`text-success`/`text-warning`/`text-destructive`) rather than ad-hoc Tailwind green/red/yellow.
- **Global primitives restyled** — the shadcn `Table` (sentence-case 11px headers, secondary header band, softer row hover), `Tabs` (pill segmented look), and `Input` (card surface, focus ring) carry the new style, so every table/tab/field inherits it without per-file work.
- **Command palette (⌘K)** — [CommandPalette.tsx](src/components/dashboard/CommandPalette.tsx): fuzzy "jump to any screen or action" launcher, opened by the header "Jump to…" chip or ⌘/Ctrl-K. Navigation items are generated from the sidebar's exported `navGroups`.
- **Deep-linkable tabs** — dashboard tab state lives in the URL (`/dashboard?tab=campaigns`); `overview` is the bare URL. Switching tabs runs a fade-in transition.

## Client-facing weekly reports

Agency → client publishing flow.

| Piece | Location |
|---|---|
| Publish dialog | [GenerateClientReportDialog](src/components/dashboard/GenerateClientReportDialog.tsx) |
| Public view | [PublishedReportView](src/components/dashboard/PublishedReportView.tsx) |
| Data assembly | [useWeeklyReport](src/hooks/useWeeklyReport.ts) → [serializeReportForClaude](src/lib/serializeReportForClaude.ts) |
| Table + RPC | [migration](supabase/migrations/20260705130557_34183441-072a-4dde-b818-8b93628e8cb2.sql) — `published_reports`, `get_published_report(token)` |
| Edge actions | `publish_weekly_report`, `list_published_reports`, `revoke_published_report` |
| Claude prompt | `client_weekly_report` reportType in [analyze-data](supabase/functions/analyze-data/index.ts) |
| Account momentum (opt-in) | Dialog toggle *Include account momentum (last 30 days)* loads [useAccountMovers](src/hooks/useAccountMovers.ts) and adds `accounts` (`summarizeMovers`: counts, window label) to the payload; the ask message tells Claude it is 30d vs prior 60d, not week-over-week. A second toggle, *Name the top companies* (default off), adds up to 5 names per group. `raw_data` is returned in full by the public `get_published_report` RPC, so names are public by link when on. No analyze-data change. |

## Edge functions

| Function | Purpose |
|---|---|
| `linkedin-api` | Monolith (~14k lines), **67 actions**. LinkedIn reporting + writes. Product auth is NOT here — see `mcp-auth` in the product repo |
| `analyze-data` | Claude calls, `DEFAULT_MODEL` for every report type. Only for a signed-in, active LinkedIn member (`callerAccess`) |
| `apify-proxy` | Apify passthrough for Social Listener. Full-access members only, and only the paths it uses. Needs `APIFY_TOKEN` |

`create-test-user` was **deleted 2026-08-05** — a public `verify_jwt = false` endpoint that minted email-confirmed accounts with the service role for anyone who knew the URL. ⚠️ Deleting the folder does not undeploy it; remove it in the Supabase dashboard (or `npx supabase functions delete create-test-user`) or it stays live.

### Google Ads (gateway-backed)

All Google access runs through the Lovable connector gateway — no developer token, no Google OAuth
client, no refresh token in this repo. See **Google Ads** in [CLAUDE.md](CLAUDE.md).

**Dashboard actions**: `list_google_ads_accounts`, `get_google_ads_links`, `save_google_ads_link`,
`get_google_spend`. Linked per client in `account_google_links`; spend feeds Budget Pacing.

**MCP read actions** (new): `get_google_campaigns`, `get_google_campaign_report`,
`get_google_ad_group_report`, `get_google_ad_report`, `get_google_ad_copy`, `get_google_keywords`,
`get_google_search_terms`, `get_google_change_history`, `google_ads_search`.

**10 MCP tools** ([google-tools.ts](mcp-server/src/google-tools.ts)): `list_google_ad_accounts`,
`get_google_campaigns`, `get_google_campaign_report`, `get_google_ad_group_report`,
`get_google_ad_report`, `get_google_ad_copy`, `get_google_keywords`, `get_google_search_terms`,
`get_google_change_history`, `google_ads_query`.

`get_google_ad_copy` returns every headline and description asset, long headline, display-URL paths,
final URLs and ad strength — the thing LinkedIn walls off behind two gates is a plain read here.
`google_ads_query` is a raw GAQL escape hatch, SELECT-only. `get_google_keywords` returns only
keywords with impressions in the period, capped by `limit` (default 500).

Live since 2026-12-20 through the **Gery Slov MCC (`2439341070`)**: 35 client accounts, 32 under the
MCC and 3 granted directly. All actions sit in `GOOGLE_ACTIONS`, so MCP callers need the `google_ads`
feature or admin, same as the dashboard.

**Opt-in, legacy-only.** `enableGoogleAds` defaults to false and `server.ts` sets it from
`GOOGLE_ADS_MCP_TOOLS=1`; unset, the server advertises its usual 17 tools (verified 17 → 26, none
removed). Blocked in `mode: "product"` even with the flag, because the gateway connection is
account-wide and would be shared across tenants. `GET /health` shows `googleAdsTools`.

🔴 `get_google_ads_links` and `get_google_spend` are **not** exposed to MCP or allowlisted: both skip
their `user_id` filter when no JWT resolves, on a service-role client, so they return every user's
rows. Details and the open decision in CLAUDE.md.

### `linkedin-api` actions (76)

**Auth & accounts** — `get_auth_url`, `exchange_token`, `get_profile`, `get_ad_accounts`, `sync_ad_accounts`, `sync_mcp_token`

**Campaigns & creatives** — `get_campaigns`, `get_campaign_report`, `get_campaign_group_performance`, `get_campaign_performance_report`, `get_creatives`, `get_creative_report`, `get_creative_names_report`, `get_creative_performance_report`, `get_creative_analytics`, `get_creative_fatigue`, `get_account_structure`, `update_campaign_status`, `update_campaign_targeting`, `bulk_copy_creatives`, `list_lead_forms`, `get_ad_copy`, `probe_ad_copy_sources`, `probe_ad_library`, `get_competitor_ads`, `get_competitor_watch`, `add_competitor_watch`, `remove_competitor_watch`, `check_competitor_watch`, `mark_competitor_ads_seen`

**Analytics** — `get_analytics`, `get_ad_analytics`, `get_demographic_analytics`, `get_objective_breakdowns`, `get_form_creative_analytics`

**Company analysis** — `get_company_demographic`, `get_company_intelligence`, `get_company_influence`, `get_company_campaign_breakdown`, `get_company_conversion_breakdown`, `get_conversion_breakdown`, `get_company_engagement_report`, `get_company_engagement_timeline`, `get_creative_company_breakdown`, `exclude_companies_from_campaigns`, `update_company_name`

**Leads** — `get_lead_gen_forms`, `get_lead_gen_overview`, `get_lead_form_responses` (without `formUrn`: pages all of the account's leads, up to 30×100, keeps the date range, sorts by submission time and returns 100 from `offset`; a full page counts as "more" when LinkedIn omits `paging.total`; with `formUrn`: pages the account's leads, up to 30×100, and keeps that form's across all versions — LinkedIn's `versionedLeadGenFormUrn` filter 500s on a plain form URN; name/email/company come from the answer's `predefinedField`, else the form question's, else the label, incl. `COMPANY_NAME`/`WORK_EMAIL`; all other answers are question columns in Lead Records and Forms & Leads), `get_lead_company_journey` (company matched among the orgs the ads reached in the window by work-email domain and name via `resolveLeadOrg`, then its own paid activity in the 90 days before submission via `fetchCompanyTouches`; loads on row expand)

**Targeting** — `get_campaign_targeting_entities`, `preflight_campaign_targeting`, `search_targeting_entities`, `search_companies`, `search_industries`

**Titles & skills** — `search_job_titles`, `bulk_search_titles`, `get_title_suggestions`, `get_title_details`, `get_job_titles_index`, `get_job_seniority_matrix`, `lookup_job_titles`, `resolve_titles_to_functions`, `override_title_mapping`, `test_titles_api`, `search_skills`, `bulk_search_skills`, `get_skill_suggestions`, `get_skills_for_titles`

**Job title taxonomy** — LinkedIn's own grouping of 25,412 job titles into 286 super titles and 26 job functions, from LinkedIn's targeting workbook (sheet "Job Title by Job Function"). Data: [job-title-taxonomy-data.ts](supabase/functions/linkedin-api/job-title-taxonomy-data.ts) (670 KB, generated by [scripts/build-job-title-taxonomy.py](scripts/build-job-title-taxonomy.py); rerun it on a new workbook, don't edit by hand). Logic: [job-title-taxonomy.ts](supabase/functions/linkedin-api/job-title-taxonomy.ts), loaded by dynamic import, so other actions don't pay for it. Matching is by **name**, ignoring case, accents, punctuation and "&" vs "and" (the workbook has no title ids). Workbook function labels are mapped to the dashboard's labels and ids 1–26 (e.g. "Customer Success and Support" → Support, 26) so titles join the `MEMBER_JOB_FUNCTION` pivot. 1,440 titles have no function in the workbook (`#N/A`) → `jobFunction: null`. Some groupings look odd ("Chief Executive Officer" → Executive Director → Business Development); they are LinkedIn's, don't fix them.
- `lookup_job_titles`: `titles[]` (max 500) classifies titles; `query` / `jobFunction` (label or id) / `superTitle` + `offset` / `limit` (max 500) lists titles; no params gives a summary of every function with its super titles. Static, no LinkedIn call. In the product MCP's `PASSTHROUGH_READ`; named in `call_linkedin_action`'s description.
- Additive enrichment, nothing renamed: `get_demographic_analytics` (`MEMBER_JOB_TITLE` rows) and `get_job_titles_index` rows gain `superTitle`, `jobFunction`, `jobFunctionId`, plus `metadata.taxonomyMatched`; `search_job_titles` results gain `taxonomy: { superTitle, jobFunction, jobFunctionId }` next to the API's own `jobFunction` / `parentSuperTitle`.
- **Title Checker** page classifies each `search_job_titles` hit from `taxonomy`, not from the API's `isSuperTitle` / `parentSuperTitle` (LinkedIn never fills those for titles). Super Title = the name is in the workbook's super-title column (from `lookup_job_titles` with no params, fetched once; 100 of the 286 super titles sit under a *different* super title as titles, and many aren't titles at all, so matching super titles the typeahead didn't return are added as extra rows); `Flagged-Title` → Generic Title; `#N/A` or no row → No Super Title. Function is the workbook's, falling back to the API's `jobFunction` (labelled as such) when the workbook has none.
- `resolve_titles_to_functions` precedence: user override → workbook (`method: 'linkedin_taxonomy'`, with `super_title`) → cached keyword guess → keyword rules. Workbook hits aren't written to `title_function_map`.
- Dashboard: the job-title demographic table shows function · super title under each title, and its search matches them.

**Audiences & budget** — `get_audiences`, `get_audience_count` (with `titleUrns`/`skillUrns` and optional `locationUrns` geo URNs, e.g. `urn:li:geo:103644278`, plus optional `staffCountRangeUrns`/`industryUrns`/`seniorityUrns`; each non-empty set becomes its own AND facet, all include sets empty short-circuits to zero; optional `excludeTitleUrns` adds an `exclude` titles clause; API errors return LinkedIn's text as `detail`), `get_audience_expansion`, `get_budget_pacing`, `get_budget_pacing_summary`

**Custom fields** — `get_custom_fields`, `set_custom_field`, `bulk_set_custom_fields`, `delete_custom_field`

**Reports** — `get_weekly_report`, `publish_weekly_report`, `list_published_reports`, `revoke_published_report`

**Prospecting (MoltSets)** — `find_prospects`, `moltsets_status`

**Diagnostic (temporary)** — `probe_creative_create`

### `probe_creative_create` — delete once its verdict is known

Not a product surface. Answers one question before any bulk ad-copy feature gets built: **can this app create a LinkedIn creative at all, or is it blocked by Marketing Developer Platform Partner status?**

Creates one creative as `DRAFT` (never serves, never spends) referencing an existing ad's content URN, reports verbose diagnostics, then tries to archive it. Returns a `verdict`: `GO`, `PARTNER_GATED`, `INCOMPATIBLE_CONTENT`, `PAYLOAD_SHAPE`, `ROLE_INSUFFICIENT`, `TOKEN_EXPIRED`, or `NO_REFERENCE`/`UNSUPPORTED_REFERENCE`.

Three things it does that nothing else in the codebase does — all needed by the eventual feature:
- **POSTs to a LinkedIn create endpoint.** Every other write is a `partial_update` PATCH.
- **Reads a response header.** The new creative's URN comes back in `x-restli-id`, with `x-linkedin-id` / `location` / body as fallbacks.
- **Writes `intendedStatus`.** Read and written nowhere else; existing code reads `status`/`servingStatus`, a different field.

**Platform-only by design, verified empirically.** It gates on `supabaseClient.auth.getUser()`, and [mcp-server/src/tools.ts:26](mcp-server/src/tools.ts#L26) sends the Supabase *anon key* rather than a user JWT. Calling it through MCP returns `401 AUTH_REQUIRED`. Since `mcp_api_keys` has no `user_id` column, an MCP caller cannot be resolved to a Supabase user at all — so the exclusion is structural, not a check that could be routed around via `call_linkedin_action`.

## MCP server

Production: `https://linkedin-ads-buddy-production.up.railway.app/mcp`. Registry in [mcp-server/src/tools.ts](mcp-server/src/tools.ts).

19 tools exposed: `get_conversion_breakdown`, `get_lead_form_responses`, `get_ad_accounts`, `get_campaigns`, `get_analytics`, `get_campaign_analytics`, `get_creative_analytics`, `get_demographic_analytics`, `get_creatives`, `get_ad_copy`, `get_audiences`, `update_campaign_status`, `get_lead_gen_forms`, `search_job_titles`, `get_budget_pacing`, `get_creative_performance_report`, `get_creative_fatigue`, `update_campaign_budget`, and `call_linkedin_action`.

**`get_lead_form_responses`** (read-only): lead gen form submissions for an account and date range, 100 per page (`offset`, `hasMore`). With `anonymous: true` (the Pipelight Brain always sends it) names, emails, phones and any answer that looks like contact details are removed in the MCP server before the response leaves; job title, seniority, function, industry, company size, company, country, campaign, creative and other answers stay.

**`get_conversion_breakdown`** (edge action and MCP tool, [conversions.ts](supabase/functions/linkedin-api/conversions.ts) + tests): website conversions per conversion rule with name, type, enabled, trigger URLs, count, post-click / post-view split and the campaigns behind each. Params `accountId`, `startDate` / `endDate` (edge: `dateRange`), optional `campaignIds`. One `adAnalytics?q=statistics&pivots=List(CAMPAIGN,CONVERSION)` call; names come from `/rest/conversions?ids=List(…)`, because the account list returns only 10 rules per page. A missing name or a failed lookup is reported in `metadata.warnings`.

**`get_demographic_analytics`** takes optional `campaignIds` (numeric IDs) to break down only those campaigns; pivots include `MEMBER_COMPANY_SIZE` (values like `SIZE_1001_TO_5000`). **`get_campaign_analytics`** honours `startDate` / `endDate` (before Dec 17, 2026 it always returned the last 30 days). The Pipelight Brain's audience sync relies on both.

**Message Ads:** `get_ad_copy` also reads Sponsored InMail content (`/rest/inMailContents`) — subject, plain-text + HTML body, sender, footer, CTA and landing page under `message`; conversation ads return only their `conversationUrn`. Read-only.

**`get_ad_copy`** now requests October 2026 (`202610`) read-only creative metadata on individual creative GETs. It maps introduction, headline, supporting text, landing page, ad format and asset URL; missing fields retain variable/post fallbacks. Source creatives and gallery/name/performance reports use the same request-local reader for metadata and image-safe previews. Video/document assets are not treated as images. Concurrency is bounded to eight for added reads, source-list enrichment is capped at 200, and requests are deduplicated within each invocation only. Rejected metadata projections retry a plain creative read; failures remain non-fatal. `metadataErrors` and `creativeApiVersion` accompany ad-copy responses. Available in both MCP servers without changes to their entrypoints. Real account access to the new metadata still needs verification.

**`get_ad_analytics`** (reached via `call_linkedin_action`; allowed in both servers) returns per-creative rows with impressions, clicks, spend, leads, conversions, form opens, plus engagement and video counts under LinkedIn's own field names: `landingPageClicks`, `totalEngagements`, `likes`, `comments`, `shares`, `follows`, `videoViews`, `videoStarts`. Zero-activity creatives carry the same keys as 0.

**`probe_ad_copy_sources`** is the read-only diagnostic behind that finding: it takes one real creative and reports the HTTP status and body of eleven candidate endpoints — direct GETs, batch `ids=List` finders, Rest.li URN decoration, and owner-scoped DSC/post finders. Use it before assuming anything about what LinkedIn will serve.

**`probe_ad_library`** is the read-only diagnostic for the LinkedIn **Ad Library API** (vetted product; no extra OAuth scope, it rides on the member token of whichever developer app was provisioned). Params: `advertiser` (default `LinkedIn`), optional `keyword`, `days` (default 30, max 365 — the API's own default is only Today-2..Today-1, so an explicit `dateRange` is always sent). Calls `/rest/adLibrary` and `/rest/jobLibrary` with `count=5`, trying LinkedIn-Version `LINKEDIN_VERSION` (202610), `202602`, `202607` in turn, and returns `reachable`, a per-endpoint `summary` (version that worked, count, two sample elements) and every attempt's status + body. A 403 means the product is on a different developer app than the dashboard's. Note the ads response carries targeting facets, impression ranges, country split, first/last impression dates, format and `adUrl` — **no ad text or image**. First live run (Nov 2, 2026): **both endpoints reachable on `202511` with the dashboard's own token** — no separate app needed. Jobs returned rows; ads returned 200 with `total: 0` for HubSpot over 90 days while the public site showed 468 in 30, so the ads query shape is wrong, not access. The probe now also runs four ads variants (default dates, + `countries`, keyword-only with/without `dateRange`) and lists the ones that return rows in `adsVariantsWithResults`. Jobs `organization` matching is fuzzy ("LinkedIn" also matched an agency with LinkedIn in its name).

Second live run (Nov 2, 2026, HubSpot): **ads work without `dateRange`** — `advertiser` alone returned `total: 2627` on `202511`. Every variant sending our Rest.li `dateRange` returned 0 on all three versions, though the identical syntax works on `jobLibrary`. So: omit `dateRange` on ads and filter client-side on `adStatistics.firstImpressionAt` / `latestImpressionAt`. Other findings: **`adLibrary` throttles at ~10 FINDER calls/minute** (`429 TOO_MANY_REQUESTS`, period ONE_MINUTE) — the probe's later variants hit it, and any feature must cache and pace; **targeting is shallow** — Language and Location carry segment values, but Company/Job/Audience come back with empty segment lists (you learn *that* a competitor targets by company or job, not *which* ones); `impressionsDistributionByCountry` came back empty; impressions are bands (e.g. 100K–150K); still no ad text or image.

**`get_competitor_ads`** — competitor ads from the Ad Library, built on those findings. Logic in [ad-library.ts](supabase/functions/linkedin-api/ad-library.ts) (+ [tests](supabase/functions/linkedin-api/ad-library.test.ts)). Params: `advertiser` (required), optional `keyword`, `days` (default 30, max 365; the window is applied client-side on each ad's last impression, **`dateRange` is never sent**), `maxAds` (default 100, max 200 = 8 pages of 25, under the ~10/min throttle), `exactAdvertiser` (drops fuzzy matches such as "HubSpot For Startups"). Each ad: `adUrl`, advertiser/payer, `format`, first/last impression, `daysRunning`, `impressions` band (`to: null` = open-ended top band), `languages`, `locations`, and `targetingFacets` (names of the facets used without values, because LinkedIn withholds those). Summary: counts by format, advertiser, location and language, `activeLast7Days`, `impressionsAtLeast` (sum of band floors), `medianDaysRunning`. Also returns `matchedAdvertisers` (before the exact filter), `truncated`, `rateLimited` and `partialError`; a 429 returns what was fetched rather than an error. Raw pages are cached for 10 minutes per advertiser+keyword in module memory (warm instances only; the data is public, so the cache isn't per-user). Read-only. Reachable from the dashboard and from legacy MCP `call_linkedin_action`; **not** in the product allowlist, because the throttle is per app, so one tenant could exhaust it for everyone. No UI yet. `keyword` without `dateRange` is untested live (that probe variant was throttled).

**`create_company_audience` / `get_company_audience`** — [audiences.ts](supabase/functions/linkedin-api/audiences.ts) (+ [tests](supabase/functions/linkedin-api/audiences.test.ts)), LinkedIn-Version 202610. Company matched audience via **CSV list upload**, which needs `rw_ads` only (company *streaming*, `dmpSegments/{id}/companies`, needs the Audiences program's `rw_dmp_segments`, which this app doesn't request — adding an ungranted scope to `get_auth_url` would break login for everyone). Flow: `POST /rest/dmpSegments?action=generateUploadUrl` `{owner}` → POST the CSV to `value` (media id in `location`) → `POST /rest/dmpSegments` `{sourcePlatform: LIST_UPLOAD, type: COMPANY_LIST_UPLOAD, destinations: [{destination: LINKEDIN}]}` (id in `x-restli-id`) → wait 5 s → `POST /rest/dmpSegments/{id}/listUploads` `{inputFile: urn:li:media:<location>}`, one retry, else the empty segment is deleted. Params `accountId`, `name`, `companies[{name, website, pageUrl}]` (≤300,000). Returns `{segmentId, name, companies, skipped}`. Status: `GET /rest/dmpSegments/{id}` → `{status, inputCount, matchedCount, audienceSize, adSegment}`; matching takes up to 48 h. Errors carry `kind` (`no_permission` on 403, `token_invalid`, `rate_limited`, `api_error`). **Not platform-gated** (the dashboard doesn't require sign-in, so a JWT gate would make it unreachable, cf. Prospect Finder; LinkedIn refuses audience management to VIEWER roles) and **not in the product MCP allowlist**. Not yet run against LinkedIn live.

**`get_company_intelligence`** — Company Intelligence API (`/rest/accountIntelligence`), version **202610**. Logic in [account-intel.ts](supabase/functions/linkedin-api/account-intel.ts) (+ [tests](supabase/functions/linkedin-api/account-intel.test.ts)). Params: `accountId` (required), `lookbackWindow` (7/30/60/90/180/365, default 90), one of `campaignId` / `campaignGroupId` / `objectiveType`, `seniority` *or* `jobFunction` (90d only, no campaign scope), `seniorities[]` (one request each, merged per company: metrics summed, highest level kept, `seniorities` lists who engaged), `adSegmentIds[]`, `check` (one row, one page). Pages 500 at a time up to 20 pages (10,000 companies, sorted by paid impressions). **`scanStart`** (single-filter runs only) continues from that row for another 20 pages: `meta.fetched` counts every row read, but only companies with a click, engagement, lead, conversion, organic activity or a level above Very low are returned. The Account Intel tab uses it to read accounts past 10,000 in the background, 3 chunks at a time, one retry each, and says so when a scan is incomplete. KPIs: *Companies reached* = LinkedIn's total, *Companies engaged* = at least one click, engagement, lead or conversion. Merged seniority runs stay capped at 10,000 per seniority. The table draws 500 rows at a time. Returns `{ companies, meta }`; errors carry `kind`: `not_provisioned`, `no_account_role`, `no_reporting_scope`, `token_invalid`, `rate_limited`, `bad_request`. Companies have no URN, only `companyPageUrl`/`companyWebsite`. Organic metrics are 0 under a campaign filter; qualified leads are 0 under seniority/job function. **`breakdown: 'campaign' | 'audience'`** returns `{ byCompany: { [companyPageUrl]: rows[] }, campaigns?, meta }` instead (campaign: each campaign also carries `spend` from one v2 `CAMPAIGN` pivot over the lookback, `null` + `meta.spendError` if that query fails without failing the breakdown; `meta.spendOutside` = campaigns with spend outside the ≤60 analysed): one Account Intel call per campaign (non-draft, started, not ended before the window; active first; max 60; REST campaign list on 202610) or per slice (8 seniorities + 8 job functions, 90d), 4 at a time, 4 pages each, pivoted by company. A provisioning/role/scope/token error aborts; other slice failures are listed in `meta.failed` and the rest returns. **`breakdown: 'creative'` + `campaignId`** is not Account Intel: Account Intel has no creative filter, so it runs `adAnalyticsV2` with a `CREATIVE` pivot to find the campaign's creatives that served in the window (top 25 by impressions), then one `MEMBER_COMPANY` query per creative. Organization URNs are resolved via `organizationsLookup`, and creative names come from the REST `creatives?q=criteria` call, falling back to `Creative <id>`. Returns `{ companies: [{ orgUrn, name, vanityName, website, creatives[] }], creatives, meta }`. The client matches companies to Account Intel rows by vanity name, then website host, then normalized name (`findCreativeCompany`). **`breakdown: 'windows'`** (Company Journey) runs all six lookback windows, unfiltered and every company per call, and returns `{ companies (365d), byCompany: { [key]: WindowRow[] }, meta }`. All six must succeed, because the client differences them into periods. **`breakdown: 'segments'`** lists matched audiences for the `adSegmentIds` filter: every `urn:li:adSegment` in a non-draft campaign's `targetingCriteria.include` (REST campaign list) plus DMP segment destinations, named via `adTargetingEntities?q=urns` (else the DMP name, else `Audience <id>`), with campaign / active-campaign counts. **`breakdown: 'touches'` + `orgIds[]` (≤1,000, from the demographic pivot) + `from`/`to` (YYYY-MM-DD)** (Influence Matcher deal timing) runs the same account-wide `CAMPAIGN × MEMBER_COMPANY` daily statistics query as `daily`, in 31-day chunks 4 at a time (halving any chunk that hits 15,000 elements, max 80 calls → `meta.truncated`), keeps only the requested orgs and returns `{ rows: [{ orgId, date, campaignId, … }], campaigns, meta: { from, to, clampedFrom, orgsTouched, … } }`. The range is clamped to today and LinkedIn's 2-year retention. **`breakdown: 'touch_campaigns'`** (same params) is the fallback when that query has no campaign split: a v2 `CAMPAIGN` pivot finds campaigns that served in the range, then one v2 `MEMBER_COMPANY` daily query per campaign (top 60 by impressions, 4 at a time, max 150 calls / ~110 s), rows tagged with the campaign; `meta` reports `campaignsServed`, `campaignsQueried`, `failed`, `truncated`. **`breakdown: 'daily'` + `companyPageUrl` + `lookbackWindow`** resolves the org in three steps:
- a numeric `/company/<id>` is used directly
- otherwise the vanity-name finders are tried (`/rest` then `/v2`), which are refused for this app's token in practice
- otherwise it falls back to the account's engaged orgs: an `ALL` `MEMBER_COMPANY` query over the window, the top 1,000 by impressions, `organizationsLookup` in batches of 50, matched by vanity name, then website host, then name

If nothing matches it returns `org_unresolved`. `meta.resolvedVia` says which step worked. It then calls `/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN,MEMBER_COMPANY)&timeGranularity=DAILY` (202610) for the account and keeps only that org's rows. That finder caps a response at 15,000 elements with no pagination, so a full response splits the date range in half recursively, up to 40 calls, after which `meta.truncated` is set. On a 400 it retries without `videoViews`, then falls back to `q=analytics&pivot=MEMBER_COMPANY` with no campaign split (`meta.campaignSplit: false`). Returns `{ rows: [{ date, campaignId, impressions, clicks, engagements, leads, conversions, videoViews, spend }], campaigns, meta }`.

**Undated ads.** On the first live run (HubSpot, Nov 2, 2026), 54 of 100 ads came back with no impression timestamps, no impression band and no targeting. Those ads can't be placed in a date window, so they're excluded from `ads` and `summary` and reported under `undated`: `count`, `byFormat`, `adUrls`, and one `rawSample` element, to show what LinkedIn actually sends. Other findings from that run: `advertiser` matching is fuzzy (only 80 of 100 ads were HubSpot itself), so use `exactAdvertiser` for competitor views; location and language segment names are localized ("Deutschland" and "Germany" both appear), so group them carefully.

**Competitor monitor** (Dec 6, 2026). Tables `competitor_watch` (per account: pinned `advertiser_name` + `advertiser_url`, `last_checked_at`, `checking_since` claim, `high_water_id`, `last_error`) and `competitor_ad` (per watch: every ad seen, `ad_id`, LinkedIn dates, band, locations, `first_seen_at`, `is_new`, `seen_at`); service-role only, reached through edge actions that first check the caller's token can read the ad account (`canAccessAdAccount`: `/rest/adAccounts/{id}` must be OK; successes cached 30 min). Actions: `get_competitor_watch` (DB read, new ads + last 30 days, up to 200 per competitor, plus `logoUrl`/`website` from one batched `organizationsLookup` on the pinned company pages, cached 12 h in module memory), `add_competitor_watch` (one-page lookup pins the exact company by its LinkedIn URL; without an exact name match returns `needsPick` + candidates), `remove_competitor_watch`, `check_competitor_watch` (one competitor; atomic claim if last check > 20 h and nobody mid-check, `force` skips the 20 h rule; 4 pages filtered to the pinned company URL; a 429 or partial fetch stores nothing and releases the claim; returns per-page id ranges in `pages` to learn how deep new ads appear), `mark_competitor_ads_seen`. **What counts as new** ([ad-library.ts](supabase/functions/linkedin-api/ad-library.ts) `classifyAds`, bun-tested): Ad Library results are only roughly newest-first and most ads have no first-impression date (36 of 50 for Gong on Dec 6), so "not stored before" alone would flag older ads drifting into the fetched pages. Ad ids rise with creation, so an unseen ad is new only if its id is above the competitor's `high_water_id` or LinkedIn dates its first impression after the last check. The first check is a baseline: only ads LinkedIn dates to the last 7 days are flagged. No stored token and no cron: if nobody opens the dashboard, nothing is checked that day. Not in the product MCP allowlist (app-wide throttle).

In the legacy server `call_linkedin_action` is unrestricted, as it has always been. In the product server it is **allowlist-gated** (`PASSTHROUGH_READ` / `PASSTHROUGH_WRITE` in [mcp-server/src/tools.ts](mcp-server/src/tools.ts)) — an allowlist rather than a blocklist, so adding a `case` to the edge function's switch does not silently widen the MCP surface. Blocked: `sync_mcp_token`, `override_title_mapping`, `update_company_name` (service-role writes to tables with no `user_id` — cross-tenant in a shared server), `probe_creative_create`, `get_auth_url`, `exchange_token`.

## Standalone MCP product (separate service)

A second Railway service, [src/server-product.ts](mcp-server/src/server-product.ts), sharing only the tool definitions. The legacy server, its URL, and `mcp_api_keys` are untouched — that separation is structural, not a flag.

| | Legacy | Product |
|---|---|---|
| Entrypoint | `src/server.ts` | `src/server-product.ts` |
| Table | `mcp_api_keys` | `mcp_keys` |
| Resolution | anon PostgREST select, falls through to raw token | `resolve_mcp_key()` RPC, fail-closed |
| Keys | UUID in browser localStorage, no owner | owner-scoped, revocable, expiry-aware |

Everything new in `tools.ts` sits behind `mode: "product"` and defaults to `"legacy"`, so the single-arg call used by `src/server.ts` and `src/index.ts` behaves exactly as before.

**`mcp_keys`** — `user_id` (FK to `auth.users`), `status`, `allow_writes`, `last_used_at`, `linkedin_token_expires_at`, refresh-token columns. RLS-locked from creation: no anon grants, owner-scoped SELECT with column-level grants that keep `linkedin_token` unreadable from the browser, admin SELECT via `has_role`, one active key per user via a partial unique index.

**`resolve_mcp_key(text)`** — SECURITY DEFINER, returns a *status* alongside the token so "expired, go reconnect" is distinguishable from "no such key". Checks key lifecycle, the owner's `profiles.access_status`, and token expiry. Executable only by the dedicated `mcp_server` role — **not** `anon`, which would make it a public token-exchange oracle.

**Revocation is live.** `SessionAuth` re-resolves on a 60s TTL rather than freezing the token in a closure, sessions are bound to the key that opened them, and `GET`/`DELETE /mcp` verify that key.

**Signup is approval-gated.** `profiles.access_status` defaults to `'pending'`, so a LinkedIn signup on the product site gets a profile and a key but `resolve_mcp_key` returns `access_denied` until an admin approves — the key is inert in the meantime. The migration adds the column with `default 'active'` and *then* flips the default, so pre-existing dashboard users are backfilled as active and only new signups are gated. Approve from `/admin` on the product site.

⚠️ **Nothing seeds the first admin.** No migration inserts a `user_roles` row with `role = 'admin'`, so `/admin` is unreachable until you add one by hand after your first sign-in — `scripts/setup.py` in the product repo prints the SQL. Without it, pending users cannot be approved by anyone.

Key lifecycle actions are JWT-scoped: `link_mcp_key` (mint/rotate, derives `user_id` from the JWT), `connect_linkedin` (server-side code exchange; the token is stored, never returned to the browser — also the day-60 reconnect path), `revoke_mcp_key`.

### Sign-in — `linkedin_signin`

Does **not** use `signInWithOAuth({provider: "linkedin_oidc"})`. That needs the LinkedIn provider enabled in the Supabase dashboard, and enabling it repeatedly failed with `Unsupported provider: provider is not enabled` — confirmed against `/auth/v1/settings`, which showed `email` as the only enabled provider. Since the credentials it wants already exist as edge secrets, the flow runs through our own function instead:

```
mcp-auth get_auth_url (OIDC scopes) → LinkedIn consent → /auth/callback?code=…
  → linkedin_signin  (unauthenticated by necessity — the caller is signing in;
                      the LinkedIn authorization code is the credential)
       exchange code → /v2/userinfo → find-or-create user → store token in mcp_keys
       → generateLink → one-time hashed_token
  → supabase.auth.verifyOtp({token_hash}) → session
```

One consent screen covers identity and ads scopes, the access token never reaches the browser, and `linkedin_oidc` can stay disabled forever.

### Product site

Lives in a **separate repo**: `geryslov/ads-manager-hub-2bd81d31` (Lovable — TanStack Router, shadcn/ui, Nitro SSR). Routes: `/`, `/auth/callback`, `/linkedin/callback`, `/setup`, `/admin`, `/privacy`, `/terms`. Reads `mcp_keys`; expects `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_MCP_SERVER_URL` (the **product** Railway service), `VITE_MCP_CLIENT_ID` (`linkedin-ads-mcp`).

### Rollout status — nothing below is live yet

| Piece | Where | State |
|---|---|---|
| Migrations `20260805120000` / `120100` | product repo | written, **not applied** — `mcp_keys` returns 404 |
| `mcp-auth` function (sign-in + key lifecycle) | product repo | written, **not deployed** |
| `src/server-product.ts` | **here** | written, **no Railway service exists** |
| Product site | product repo | built and pushed; blocked on the three above |

All four are blocked on one thing: a Supabase access token with project access. Run
`python3 scripts/setup.py` **from `geryslov/ads-manager-hub-2bd81d31`** — it applies the product
migrations and deploys `mcp-auth`. Nothing in this repo needs to be deployed for the product.

## Prospect Finder (MoltSets)

Campaign demographics tell you *which companies* and *which job titles* engaged. They never tell you
*who*. Prospect Finder takes the company rows and job-title rows you tick and asks MoltSets for
people who match, so an impression at Company X with Job Title Y becomes a list of named profiles
to reach out to on LinkedIn.

**The inference is the feature, and the UI says so.** LinkedIn aggregates each demographic pivot
independently — there is no company × title cross-tab to request, and no member-level data at all.
The results are candidates fitting the engaged audience's profile, not a record of who saw the ad.
An info banner states this above the controls; don't quietly reword it into "people who clicked".

- **Flow** — pick campaigns + window → `get_demographic_analytics` runs twice (`MEMBER_COMPANY`,
  `MEMBER_JOB_TITLE`) in parallel → tick companies and titles → `find_prospects`.
- **Output is LinkedIn profiles only.** `search_people` also returns `business_email`, and
  `find_prospects` deliberately drops it. Emails and carrier-verified mobiles are separate billed
  endpoints (`linkedin_to_best_email`, `linkedin_to_mobile_phone` at ~$0.15/phone token) and a
  privacy decision, not a wider SELECT — adding them is a product call, not a patch.
- **Domain beats name.** A company name matches the wrong "Acme" often enough to matter, so
  `find_prospects` resolves each company URN to `localizedWebsite` via `organizationsLookup` and
  searches `company_domain`. Name-matched rows are labelled "name match" in the results table.
- **One search per company**, capped at `MOLTSETS_CONCURRENCY = 3` — the only value safe on every
  MoltSets plan (3 on Free/$27, 5 on $97, 8 above); exceeding it returns
  `429 search_concurrency_exceeded` rather than queueing. 25 companies max per run.
- **Duplicate targets are collapsed.** Two LinkedIn company pages can share one domain (subsidiary,
  duplicate page); searching both bills the same query twice. `metadata.duplicatesSkipped` reports it.
- **A miss is HTTP 200 with `status: "not_found"`.** Read the field, not the status code. Per-company
  outcome pills distinguish found / none / failed, because "no match" and "the key is wrong" look
  identical in an empty table.
- **`limit` is clamped, not rejected.** A free/trial key caps results at `search_trial.max_per_call`
  (5) and returns 5 for `limit: 6` with no error. The per-company dropdown only offers values at or
  under the cap the account reports.
- **Budget shape varies by plan.** A trial key returns `tokens_remaining` + `search_trial` and no
  `fair_use`; paid keys return `fair_use`. `moltsetsBudget()` normalizes both — the UI shows rows
  remaining and warns when a run would exceed it, because the free trial is only 100 rows and one
  25-company run can spend more than that.
- **Deployed 2026-10-21, via Lovable.** Both actions are live: an unauthenticated POST to
  `moltsets_status` or `find_prospects` returns `401 AUTH_REQUIRED`, which confirms the actions
  exist *and* that the platform-only JWT gate holds against the public anon key. `get_campaigns`
  still answers 200, so the deploy regressed nothing. It briefly shipped the other way round —
  `main` was reached before the function was deployed, so the live function answered
  `400 Unknown action` — and the setup banner now tells those two failures apart: `notDeployed`
  (the action is missing, so deploy) vs a missing key (so add the secret). The first wording told
  users to add a secret that was never the problem.

## Known gaps

- **Edge function CI deploy is broken.** [deploy-functions.yml](.github/workflows/deploy-functions.yml) has failed on every run since at least 2026-06-24, dying at the "Deploy linkedin-api function" step. Pushing to `main` does not deploy. **Revised diagnosis (2026-08-05):** not an expired token, as previously assumed — an *under-privileged* one. A restricted Supabase access token authenticates fine but returns `[]` from `/v1/projects` and 403s on deploy, which is exactly this failure. Reproduced by hand with a fresh token. Fix the repo secret with an **unrestricted** personal access token and CI should recover.
- **Creative thumbnails** now have a `202610` creative-metadata alternative to Partner-gated post reads; fields vary by format and account access remains to be verified. Gallery retains "No Preview Available" for missing or non-image assets.
- **Demographic analytics** returns empty below LinkedIn's 300-impression privacy threshold.
- **Influence Matcher CSV export** has no creative-level toggle. The plan in [.lovable/plan.md](.lovable/plan.md) specified an "Include creative breakdown" export option; the fetch, cache, and UI shipped but `getExportData` ([useCompanyInfluenceMatcher.ts:459](src/hooks/useCompanyInfluenceMatcher.ts#L459)) still exports at campaign level.
- **`bulk_set_custom_fields` is dead code** — no frontend caller; `useCustomFields.ts` only exposes the singular `setCustomField`.
- **README.md** is unmodified Lovable boilerplate.
- 🔴 **`mcp_api_keys` leaks live LinkedIn tokens to anyone. VERIFIED 2026-08-05, not theoretical.** Four migrations granted `anon` SELECT/INSERT/UPDATE and both RLS policies are `using(true)`. This repo is **public** and the anon key is committed in `.env` *and* hardcoded in [mcp-server/src/tools.ts:5](mcp-server/src/tools.ts#L5), so the credential needed is already published. Confirmed live: 2 rows returned, `linkedin_token` readable, 350-char values — each valid for reading **and writing** real campaigns (`rw_ads`).
  ```bash
  curl "$SUPABASE_URL/rest/v1/mcp_api_keys?select=*" -H "apikey: $ANON_KEY"
  ```
  Fix is written and **deliberately unapplied**: [20260805130000_close_mcp_api_keys_anon_read.sql](supabase/migrations/20260805130000_close_mcp_api_keys_anon_read.sql). It breaks the legacy resolver — an anon-readable table *is* that resolver's mechanism, so there is no version that closes the hole and keeps that path. Run it once your own Claude integration is on the product MCP service. The new `mcp_keys` table was locked down from creation and is unaffected.
- **`sync_mcp_token` has no caller auth.** Service-role upsert, `verify_jwt = false`, so anyone can overwrite any key's LinkedIn token. Same reasoning: the old dashboard depends on it. Blocked from the product passthrough.
- **No LinkedIn token refresh.** Access tokens die at ~60 days; refresh tokens are Marketing Developer Platform partner-gated. `connect_linkedin` reports `hasRefreshToken` so the answer is observable on the next real connect.
- **`get_profile` still calls `/v2/me`**, which requires the deprecated `r_liteprofile`. That is why `get_auth_url` keeps two mutually-exclusive scope sets (`legacy` and `oidc`) instead of one — OIDC callers should read identity from `/v2/userinfo`.

> **Prospect Finder gate (Oct 21, 2026):** `moltsets_status` / `find_prospects` use `prospectGate()` — an app session, OR a browser call from an app Origin with a live LinkedIn token (checked via `/v2/me`). No Origin = MCP = blocked, so Claude cannot spend MoltSets credits. No separate sign-in is needed in the dashboard.

- **Ad Preview** (Oct 28 2026): `get_ad_preview` edge action (`/rest/adPreviews`, 202610) returns LinkedIn-rendered preview iframe URLs; Creative Gallery detail dialog embeds it, falling back to the stored image.
