# HISTORY.md

### Dec 29, 2026 — ThoughtOS space: write a post without AI

Asked for by voice: the only way to add a post was *Write with AI*. A hand-written draft gets no document,
because one post does not need one. The structure pass is ThoughtOS's own, so both give the same result.

### Dec 29, 2026 — ThoughtOS space: the picked post as a LinkedIn post, and spend for every advertised post

Asked for by voice. Many advertised posts showed no spend because it came from `get_overview_top_ads`,
which knows only the 12 best ads of the 30 it reads, over 12 months. The new `get_post_ads` reads all the
account's ads and one CREATIVE-pivot analytics call and sums them per post, so spend is a total, not a
floor ("at least" and "+" are gone), with paid impressions beside it. It also replaces `get_creatives` here,
which returned 3.9 MB for Panorays (3,718 ads). The edge function must be live before the frontend.

### Dec 28, 2026 — Closed the functions anyone could call

A security audit found two functions here that answered without any login: `apify-proxy` (any request on
our Apify account) and `analyze-data` (our Claude key). Both now ask `linkedin-api` who the caller is
through `get_my_access`, so there is one set of access rules; Apify also needs full access, as its page
does, and is limited to the paths Social Listener uses. The browser sends the LinkedIn token, so the
frontend must be live before the functions, and a tab left open from before gets "refresh the page".
The check forwards an `Origin`, or it would show up as Claude activity in Admin. Tested on fakes only.

Found on the way: every AI analysis except the client weekly report failed with "AI service error"
(seen live with `creative_performance`; the weekly report answered). The failing ones all used
`claude-sonnet-4-20250514`, so all now use the model the weekly report does. The larger part of the fix is
in ThoughtOS (tables and functions open to the public key).

### Dec 27, 2026 — ThoughtOS space: edit and delete live posts

Gery asked whether posts published through ThoughtOS can be deleted, then edited. LinkedIn's Posts API
has both; its docs name no permission for them, and one developer reports both working with
`w_member_social`, which writers already grant. **Tested against a fake LinkedIn only.** Choices:
deleting keeps the row, because the results and the people who engaged hang on it; a delete refused by
`/rest/posts` is retried on `/v2/ugcPosts`, where ThoughtOS creates its posts; edited text is escaped
for LinkedIn's "little text" format, where a bare bracket can cut a post short without an error. Buddy
selects the new `linkedin_deleted_at` column, so ThoughtOS's migration must be live before Buddy.

### Dec 27, 2026 — ThoughtOS space: invite people and change access

Gery could not find where to invite someone or edit their access: Buddy only listed the names, and
the controls sat in ThoughtOS's own admin page. They now work from *Writers and access*, under the
rules ThoughtOS's database already had. Buddy's request guard allows only a role change to member,
creator or admin, or a removal, for one membership id. Making someone an owner is refused, because
owners cannot write there. Tested against a mock only.

Found on the way: `workspaces` was readable by anyone while `invite_enabled` was on, invite token
included. ThoughtOS now keeps tokens in `workspace_invites`, for workspace owners and admins only, and
Buddy reads them there. Still open there: the join flow moves an existing writer out of their previous
client.

### Dec 27, 2026 — ThoughtOS space redesigned

Gery asked for a more visual ThoughtOS. The first proposal (illustrated faces, thick outlines, tilted
sheets) was "too drawn"; the clean version in Buddy's own style was approved and built. The clients have
few posts, text only, so posts and people lead instead of KPI tiles. Only the screens changed: the
editor, publish confirmation, assigning, deleting, people list and every request to ThoughtOS are as
before. Differences from the design: bars sit one per post rather than on a true time scale (posts days
apart would overlap), the voice shows the start of the stored profile (there is no short summary), and
"Add a document" and "Write for ..." were left out because nothing in Buddy does them yet.

### Dec 27, 2026 — ThoughtOS space for six more clients

Hyro, Datafy, Reindeer AI, Opti, Sellence and Luminar joined Panorays: one line each in
`POSTS_WORKSPACES`, matched by name. Left out: Medison Pharma (two ad accounts, empty workspace), and
Legacy Data, MineOS, Celery, Willow, Quicklizard and Vega, which have a workspace but no ad account
under that name.

### Dec 27, 2026 — ThoughtOS space: Results first, reactions list, document counts, sorting and delete

Gery's first round of UI requests by voice. Deleting a document keeps the posts made from it, because
published ones carry the results; the texts with no draft are lost, and the dialog counts them. The
reactions list says when LinkedIn counts more reactions than ThoughtOS has names for. The list
exports to CSV, as ThoughtOS already does. LinkedIn's member-data terms restrict such exports; Gery was
told and chose to have it.

### Dec 27, 2026 — Posts space: assign drafts, writers in Documents, publish

Gery asked to assign existing drafts to people, see the assignment in Documents, and publish.
ThoughtOS links a document section to its post only by identical text, so editing one side breaks the
link and would offer a second draft. Buddy now updates both, and a draft made from a section takes the
section's id, so it cannot be made twice. Posts hold the writer's name, not an id; two writers with
one name block publishing.

ThoughtOS's `linkedin-post` does not check who calls it, whether the post is already live, or the
workspace. Buddy re-reads the draft right before publishing, but the check belongs in that function.
It also sent a Slack notice labelled "Wisor" for every client; Gery wanted no publish notices at all, so
both were removed in ThoughtOS the same day (`f09c3aa`, `fb8cf95`).
Publishing was checked against a mock only; no real post was sent. The first live Write with AI draft
was saved correctly the same day; its title carried "**Post 1:", now stripped.

### Dec 27, 2026 — Posts space: Write with AI

First writes from Buddy to ThoughtOS, limited by an allowlist in the client: two AI functions, new
drafts, and a draft's text. Saving follows ThoughtOS (document, one section per post, one draft per
section with identical text, which is how ThoughtOS links them). Ids are made in the browser, so
saving again after a failure adds nothing twice. A draft edit is refused if the post changed since it
was opened. `rewrite-section` takes no writer, so the voice profile goes in its guidelines field; in
ThoughtOS itself a rewrite loses the voice. `create-document` caps its answer at 4,096 tokens, so 4
to 6 long posts are not offered. Checked against a mock; no real AI call or save was made.

### Dec 27, 2026 — Posts space: ThoughtOS inside Buddy (trial, Panorays only)

ThoughtOS (repo `social-scribe-safe`) writes and publishes LinkedIn posts; Buddy runs the ads. Gery
rejected single merged screens and chose two spaces with an **Ads / Posts** switch at the top of the
sidebar, Ads unchanged. The trial reads ThoughtOS's own Supabase as the signed-in ThoughtOS user, so
its row-level security applies, and the client refuses every request that is not sign-in or a table
read. Posts join to ads by id: `posts.linkedin_post_urn` equals the creative's `reference`.

Sign-in is a second LinkedIn popup. It returns to a static page, not an app route, because Buddy's
Supabase client reads tokens from the URL and a ThoughtOS token there could end the Buddy session.
`https://app.pipelight.io/thoughtos-callback.html` was added to ThoughtOS's allowed redirect URLs, and
Gery confirmed the sign-in and posts work live. Not built: publishing, Promote. Publishing waits for ThoughtOS's `linkedin-post`
function to check its caller. People are display only (no export, no link to audiences or leads),
because LinkedIn forbids using member activity for ads or leads.

### Dec 27, 2026 — Conversion breakdown with names, for the MCP

Asked about Duda, the MCP could only give conversion ids: 1,161 conversions in 30 days, 1,110 of them
from rule 6533225, name unknown. `get_demographic_analytics` with `pivot: CONVERSION` has the counts,
but the only name lookup read the account's rule list, which returns 10 per page, so older rules were
missing. New `get_conversion_breakdown` fetches names by id and splits each rule by campaign and by
click / view. `get_company_conversion_breakdown` still returns no companies on Duda, JiBe and monday
service and hides its request errors; LinkedIn's own company pivot attributes only 12 of Duda's 1,161
conversions to a company, so it is not worth fixing first.

### Dec 24, 2026 — Account Intel starts loading when the account opens

Reading all 115,576 companies of monday service takes an estimated 1.5 minutes, and the scan only
started on *Load companies*. Gery's idea: start it when the account opens, while Overview is being
read. The load moved out of the component into a module store, because a tab switch unmounts the tab
and used to throw the list away. The 90-day list is the same request Overview's momentum makes, so
the two share it. Cost: every account opened for more than 1.5 s now triggers the full scan (about
230 LinkedIn requests on monday service), whether or not the tab is visited. If LinkedIn starts
throttling, preload only the first 10,000. Checked against a mock; not yet timed live.

### Dec 24, 2026 — Account Intel reads every company, not the first 10,000

monday service showed "Companies engaged 10,000 of 115,576 — capped". The cap was ours (20 pages of
500), and the label was wrong too: rows come sorted by paid impressions, and 9,611 of those 10,000
had no engagement at all. Engaged and organic-only companies in the tail were never read, so
"Organic only" was always 0. `get_company_intelligence` now takes `scanStart`; the tab reads the rest
in the background in 10,000-row chunks and the edge returns only tail companies that did something,
which keeps the payload small. The figure is split into *Companies reached* and *Companies engaged*.
Breakdowns, Company Journey and Account momentum keep their old limits. Checked against a mocked
23,000-company account (full scan, a throttled chunk, an old deploy). Live on
monday service after the deploy: three chunks at once (rows 10,000, 60,000 and 110,000) all answered
in 9–17 s with no throttling, and the last one reached row 115,576. The final 5,576 rows hold 310
organic-only companies, which the old cap could never show.

### Dec 20, 2026 — Raw Google queries stop running out of memory

Checking placements and time splits: hour of day and day of week work on Hyro. Placements work too,
but the first try on monday service - youtube died with `WORKER_RESOURCE_LIMIT`: `google_ads_search`
fetched the whole result and only then sliced to `limit`, and that account's 30-day placement view
is huge. It now appends `LIMIT <limit + 1>` when the query has none, so Google stops early and
`truncated` still works. With the limit in the query both placement views answered (YouTube channels
and individual videos). That run also showed monday's US/CA/GB desktop Demand Gen spending mostly on
Filipino YouTube channels (Pinoy Big Brother, lyric videos) with no conversions; flagged to the
user, not acted on. Change history verified live after its deploy. Edge change, needs a deploy.

### Dec 20, 2026 — Google Ads change history tool

Asked whether Claude could read Google's change history and other reports. Checked live on Hyro
through raw GAQL first: `change_event` works and carries old and new values (e.g. Mike switching
Search-Generic-Specialties location targeting from presence-or-interest to presence, Dec 14), as do
quality score, device and geographic splits and conversion actions. Auction insights are refused
(`METRIC_ACCESS_DENIED`, a developer-token restriction on the gateway).

New read-only action and MCP tool `get_google_change_history`: one change per row with time, user,
web/API, resource type, operation, campaign / ad group, changed fields, and only those fields' old
and new values. Default 7 days, start clamped to 29 days back (Google keeps ~30), `limit` default
200, filters by campaign and change type. In `GOOGLE_ACTIONS`, so it needs the `google_ads` feature
like the rest. The value picker was tested against real rows; the action itself first runs after
the edge deploy. Edge change + MCP server change.

### Dec 20, 2026 — Google campaign settings: v25 date fields

The MCP tool `get_google_campaigns` (status, budget, bidding, dates) failed on every call with
`UNRECOGNIZED_FIELD: 'campaign.start_date', 'campaign.end_date'`. Google Ads API v25 replaced them
with `campaign.start_date_time` / `end_date_time` ("YYYY-MM-DD HH:MM:SS", absent when there is no end
date). The query now selects those and returns the first 10 characters, so `startDate` / `endDate`
keep their old shape. Whole query checked live on Hyro first. It was the only use of the old fields.
Edge change, needs a deploy.

### Dec 20, 2026 — Google Ads: verified live through the Gery Slov MCC, keyword report capped

Asked to build a Google Ads connection for the MCC "Gery Slov". It already existed: the Lovable
gateway connection reaches MCC `2439341070` (confirmed by name with a `customer` query) and 35 client
accounts, 5 of them granted directly rather than through the MCC. First live run of the Oct queries:
account list, campaign report, keywords, search terms, ad copy and raw GAQL all answered on v25.
`search_impression_share` is selectable on `keyword_view`, so the retry path never fires.

One fix: `get_google_keywords` had no filter or limit and returned every keyword an account ever had
(Hyro, 7 days: 1,702 rows, 1,648 with zero impressions, ~750k characters), too big for an MCP result.
It now keeps `metrics.impressions > 0` and takes `limit` (default 500, max 5000); the MCP tool passes
it. Deployed via Lovable the same day and checked live (Hyro, `limit: 3` returns 3 rows).
`GOOGLE_ADS_MCP_TOOLS=1` set on the Railway service `linkedin-ads-buddy` (project
`resourceful-wonder`) with the Railway CLI; `/health` → `googleAdsTools: "on"`.

### Dec 17, 2026 — Lead form responses: all leads in the date range, not only LinkedIn's first 100

The brain's lead inspector found 5 Hyro leads for a week the user knew had many. Without a form filter, `get_lead_form_responses` read one page of 100 at `offset` and filtered it by date afterwards, and LinkedIn omits `paging.total` here, so `hasMore` was always false: anything past the account's first 100 leads was never seen, by the brain or by the Overview leads table. It now pages the account's leads (up to 30×100, as the form path already did), keeps the date range, sorts by submission time and pages that list by `offset`. Edge change, needs a deploy.

Follow-up the same day: after that deploy the brain's first leads sync still got exactly 100 for Opti, so `paging` can't be trusted here either. A full page of 100 now always means "try the next page"; both loops stop on a short page, after 30 pages, or when a page starts with the same lead as an earlier one (LinkedIn ignoring `&start=`).

### Dec 17, 2026 — MCP: anonymous lead form responses for the Pipelight Brain

The brain stores each client's LinkedIn form leads by day, without personal data. Its allowlist forbids the generic passthrough, and the legacy MCP server had no dedicated tool for `get_lead_form_responses`, so one was added, with `anonymous: true` stripping names, emails, phones and contact-like answers in the MCP server. Read-only; no edge function change.

### Dec 17, 2026 — MCP: per-campaign demographics, campaign report dates

For the Pipelight Brain's audience analysis (which targeting converts, across accounts). `get_demographic_analytics` takes optional `campaignIds`; the edge function already supported them, the MCP wrapper didn't pass them. `get_campaign_analytics` now also sends `dateRange`: the edge function reads only that, so every call fell back to the last 30 days whatever dates Claude asked for. MCP server only; no edge function change, no write tools touched.

### Dec 16, 2026 — Campaign Editor can remove included titles without excluding them

Mike needed to prune job titles already present in campaign inclusions, without creating negative targeting for titles that might not be present. Campaign Editor now has a fourth **Remove** mode beside Add / Replace / Exclude. It accepts job titles only, removes matches from every inclusion clause, leaves exclusions untouched, and skips the LinkedIn write when none of the selected titles are present. The per-campaign report names removed and not-included titles and marks no-op campaigns **No change**. Remove bypasses include/exclude conflict moves deliberately: it is not an exclusion operation.

### Dec 13, 2026 — Title Checker reads the workbook

The Title Checker showed every title as "Standard Title" with no parent: it relied on `isSuperTitle` / `parentSuperTitle` from LinkedIn's API, which come back false/null for every title (checked live on "superintendent" and "executive director"). It now uses the workbook `taxonomy` that `search_job_titles` already returned: title → super title → function, with generic (`Flagged-Title`) and ungrouped (`#N/A`) titles shown as such. First cut got super titles wrong: it called a title a Super Title only when the workbook grouped it under its own name, but 100 of the 286 super titles sit under a different one as titles ("Manufacturing Operations Manager" → Operations Specialist), and many ("Mariner") aren't titles at all. Now any name in the super-title column counts, and matching super titles the typeahead can't return are listed too. Frontend only. Match rate measured after deploy: on JiBe (30 days), 99.8% of title rows have a super title and 93% a function (93.8% of impressions); Technical Superintendent is the biggest gap.

### Dec 13, 2026 — LinkedIn job title taxonomy for the dashboard and MCP

The user supplied LinkedIn's targeting workbook. Its "Job Title by Job Function" sheet (25,412 titles → 286 super titles → 26 functions) is now a generated module in the edge function, rather than a DB table (that would have needed a Lovable migration plus a 25k-row load). New read-only action `lookup_job_titles`. Job-title rows from `get_demographic_analytics` / `get_job_titles_index` / `search_job_titles` carry the grouping, so Claude (MCP) and the dashboard get it without extra calls. `resolve_titles_to_functions` used to answer from keyword rules, and its cache table was full of those guesses; the workbook now wins over them (user overrides still win over everything). The legacy MCP tool list is unchanged: Claude reaches the action through `call_linkedin_action`, whose description now names it. The product server allowlists it. **Match rate on live data is not measured yet** (the Pipelight connector was down while this was built); check `metadata.taxonomyMatched` against `totalEntities` on a real job-title pivot after deploy.

### Dec 10, 2026 — Workflow rules moved into CLAUDE.md

The push/deploy/verify routine (ask before every push, Lovable publish and deploy-only messages, test accounts, checks) was only in one machine's local Claude memory. It's now a **Workflow** section in CLAUDE.md, so any Claude working from the repo follows it.

### Dec 9, 2026 — MCP connector logo is now Pipelight

Both MCP servers served a LinkedIn "in" SVG as `/logo.png` and `/favicon.ico` (the icon Claude shows for the connector). They now serve the Pipelight logo as a real 256×256 PNG, embedded in [mcp-server/src/logo.ts](mcp-server/src/logo.ts) so the Railway build needs no asset files. The MCP `serverInfo` also carries it as an `icons` entry (data URI) for clients that read icons from the protocol. No tool or auth behaviour changed.

**This did not change the icon in Claude.** After a reconnect Claude still shows Railway's train icon. It never showed the old LinkedIn icon either, so Claude isn't reading `/logo.png`, `/favicon.ico` or `serverInfo.icons` for this connector. It picks the icon from the `*.up.railway.app` host (Google's favicon service returns a plain globe for the host, so that isn't the source). The fix is a custom domain for the MCP service (`mcp.<domain>`) on a domain whose root site has the Pipelight favicon. Pending: the user to pick the domain, run `railway login`, and add the DNS records.

### Dec 7, 2026 — Overview KPI tiles made compact

The user found the KPI tiles too loud. Figures went from 26px to 20px, labels and change lines to 11px, padding and corner radius are smaller, the shadow is gone, and the change line reads "vs prior" since the header already names the period.

### Dec 7, 2026 — Overview KPI tiles fill their rows

The KPI strip used an auto-fill grid that fit 8 tiles across, so a 9th tile sat alone on a half-empty row. Wide screens now get 4–6 columns chosen from the tile count to leave the fewest gaps (9 → 5, 10 → 5 + 5, 8 → 4 + 4), and a short last row stretches to the full width.

### Dec 7, 2026 — Overview: headline highlight, companies up, activity grid, ad previews fit

- The headline now rounds its figures ($123 CPL, not $123.24; cents only under 10), adds the result change when it's 10% or more, and highlights the strongest point in lime: a falling cost per result, else growing results, else the result itself.
- Companies most engaged moved up, right under What moved.
- By activity no longer leaves a lone card on a second row: columns follow the number of cards (4 → 2×2) and a short last row stretches.
- Top ads previews were 440px iframes that needed scrolling inside each card. They're now drawn at LinkedIn's feed width (552×860) and scaled down to the card, so the whole ad shows. Ads taller than 860px at feed width would still be cut at the bottom.

### Dec 7, 2026 — Overview Video: breakdown by video name

The Video card's table listed campaigns; the user wants it by video. New edge `get_overview_videos` reads video metrics per ad (one CREATIVE-pivot call), names the video ads (top 60 by views, `readCreative`), and sums ads that share a name, since one video usually runs as several ads across campaigns. Rows show the video name, the campaigns it ran in, views, view rate, reached 50%, completed and cost per view. The funnel above still uses campaign totals. Edge change, needs a deploy.

### Dec 7, 2026 — Overview: What moved, Account momentum, Companies reworked

What moved sat in a narrow column next to the trend chart; a long list stretched the chart card and left white space. It's now a full-width card under the KPIs with one column per group (Needs attention / Working / Changes, top 3 each), and the chart takes the full width below it. Account momentum dropped the distribution bar and tabs for three side-by-side columns (warming, new, cooling), each with its count and top 5 companies, so all three states read at once. Companies most engaged became a ranked table with impressions, clicks (with a relative bar), CTR and results; rows still expand to their campaigns.

### Dec 7, 2026 — Overview audience, third version: reach vs clicks bars

The user didn't like the quadrant map either and asked for something easier to read. Audience-insight tools (LiveRamp, Resonate) show composition first and use an index only to flag outliers, with 80–120 as "no real difference". So the card now has three plain call-outs (decision makers' share of reach and clicks, the group that responds best, the group least responsive for its reach) and three side-by-side lists. Each group gets a grey share-of-impressions bar over an orange share-of-clicks bar: a longer orange bar means the group clicks more than its reach. No log scales or quadrants.

### Dec 7, 2026 — Budgets for Pipelighters only; Disconnect goes home

Shared account budgets (Budget Pacing, `get_budget_pacing`, `get_budget_pacing_summary`, `save_account_budget`) were open to any full-access member. The user wants them limited to Pipelight employees, never clients. There's a new `pipelighter` feature, ticked per user in Admin, and the budget actions now need it or an admin on the server (`BUDGET_ACTIONS`); they left `FULL_ACCESS_ACTIONS`. The Budget Pacing tab shows locked otherwise. Full-access members who aren't ticked lose budgets, including through Claude. Disconnect now clears the token and goes to `/` instead of leaving the user on `/dashboard`. Edge change, needs a deploy.

### Dec 7, 2026 — AI Advisor removed

The floating AI Advisor chat (bottom-right button, ⌘J, full-access users only) is gone at the user's request: `AgenticChatDrawer` deleted and unmounted from the dashboard. The per-tab AI features (Creative Analyzer, Lead Gen Analyzer, Account Health) and the `analyze-data` function are unchanged.

### Dec 7, 2026 — Admin: user photo, profile link, joined date

The Dashboard access list now shows each user's LinkedIn photo, their name as a link to their LinkedIn profile, and the date they joined. Email was considered and dropped: the dashboard login has only `r_liteprofile`, and the OIDC `email` scope can't be requested alongside it. `member_access` gained `picture_url` and `profile_url` (migration 0004, through Lovable). They're filled by a separate best-effort `/v2/me` call on first sight and with the hourly last-seen refresh, so the identity lookup never depends on them. `r_liteprofile` usually withholds `vanityName`; then the link is a LinkedIn people search by name. Existing users get a photo on their next visit. Edge change, needs a deploy.

### Dec 7, 2026 — New users: smaller default access, the rest shown locked

New sign-ups now start with Overview, Campaign Reports, Creative Reports, the Prospecting group (Competitor Ads, Account Intel, Company Journey) and Leads (Forms & Leads, Lead Records). Prospect Finder stays locked even though it sits in Prospecting: it spends the owner's MoltSets credits, and `find_prospects` is full-access only on the server. Tabs a user can't open are no longer hidden. They show greyed with a lock and a "Ask your Pipelight contact" toast, and groups with nothing open start collapsed. Social Listener shows locked for non-full-access users too. Existing users keep their access; the Admin "client preset" button now applies the new list. Tabs remain a UI gate; server-side gates (blocked, full-access actions, Google Ads, ad-account checks) are unchanged. Edge change, needs a deploy.

### Dec 7, 2026 — Overview: audience as a reach vs response map

The three "share of impressions" bar lists (job titles, seniority, job function) only said who saw the ads. A first replacement (seniority ladder + CTR-vs-average table, 98d70ef) was rejected by the user as still a table. Now: one card with a Job function / Seniority / Job title switch over a quadrant map, share of impressions across, CTR vs the account average up (log scale), with corners for keep, grow and fix or cut, plus callouts naming the groups to fix and to grow. The decision-maker share stays as one line. Rates under max(500, 1% of impressions) aren't plotted, to avoid noise. No edge change. Companies most engaged is full width.

### Dec 6, 2026 — Competitor monitor: logos, bulk add, digest

Feedback after the first version: show competitor logos, allow adding many at once, and the ads table was "a list of massive data". `get_competitor_watch` now returns each competitor's logo and website (one batched organizationsLookup, cached 12 h); the row falls back to the website icon, then initials. Bulk add takes commas or a pasted list, looks names up sequentially ~7 s apart to respect the Ad Library's ~10 calls/min, queues ambiguous names for a pick, and baselines the batch once at the end (per-add baselining would have been skipped by the one-loop-per-account guard). Each competitor now reads as a digest: new ads as cards, a 30-day summary (formats, markets, running, launched this week vs last, impressions floor), and the remaining ads collapsed and paged. Edge change, needs a deploy.

### Dec 6, 2026 — Competitor monitor

Each ad account can keep a list of competitors, and new LinkedIn Ad Library ads from them are flagged on the Competitor Ads tab. Decisions with the user: no stored LinkedIn token and no cron, so checks run when someone opens the dashboard, at most once a day per competitor; flags live on the tab only. A live Gong run shaped the "new" rule: results are only roughly newest-first and 36 of 50 ads had no first-impression date, so "First seen is today" would miss most new ads and "not stored before" would flag old ones. New = unseen and (ad id above the competitor's high-water id, or LinkedIn dates it after the last check); the first check is a baseline that flags only ads dated in the last 7 days. Companies are pinned by LinkedIn URL when added, since "Gong" also matched "Haifeng GONG". Checks go one competitor per call, 30 s apart, with an atomic claim, and a throttled or partial fetch stores nothing. Rows keyed by accountId are guarded by a per-caller ad-account check. Two new tables (SQL applied through Lovable), five edge actions, 8 new bun tests. Rendered against mock data; not yet run live.

### Dec 6, 2026 — Redesign: Pipelight light

The dashboard moved from its indigo/violet SaaS look to the agency's own design system (PIPELIGHT_DESIGN.md), so clients with access see the same brand as their reports. Done at the token layer first, so all ~80 panels inherit it: canvas + dot grid, ink text and buttons, Bricolage Grotesque + Inter, neutral soft shadows. `--primary` became orange-dark rather than ink because 175 `text-primary` uses are links and active states that ink would erase; bright orange (`--brand`, 3.3:1 with white) is kept off text. Then a slop sweep: gradients, glows, gradient text and the mesh backdrop removed; 58 uppercase tracked labels to sentence case; side-stripe row borders out of the tree tables; raw Tailwind hues and chart hex mapped to tokens; reaction emoji in Social Listener to line icons; bold weights capped at 600. Rebuilt by hand: landing page (split hero, numbered features, ink CTA), sidebar (real logo, signal-dot active state), MetricCard, published client report (logo header, pills, ink Leads tile), Overview KPI tiles with one ink tile for the main result. `.impeccable.md` holds the rules.

### Dec 6, 2026 — Overview: CRM influence

The Influence Matcher answers everything at company → objective → campaign → creative depth; clients wanted the outcome only. A new optional Overview section takes a CRM CSV, matches it to every company the ads reached in the selected period, and shows accounts influenced, engaged, spend on those accounts against the period's spend, the campaigns and ads that reached the most of them, and — when amount and stage columns exist — influenced pipeline, won and return on spend, plus a by-stage table. Matching is website first (a wrong same-name company would inflate pipeline), then name; amounts are summed per deal, deduped by deal ID; deals dated before the period aren't counted. Campaign and ad credit needs per-company data, so new edge `get_overview_influence` runs one MEMBER_COMPANY query per delivering campaign and per top-25-by-spend ad (LinkedIn has no creative × company pivot), keeping only the matched orgs. The CSV never leaves the browser; only org ids are sent.

### Dec 6, 2026 — Prospect Finder: match the campaign's targeting

Searching one campaign returned whole companies: titles came from LinkedIn's per-dimension demographics (not the campaign), MoltSets' title filter is a loose text match, and the campaign's own targeting never reached the search. With one campaign picked, Prospect Finder now loads its targeting through the existing `get_campaign_targeting_entities`, pre-fills the search from it (engaged titles that match targeted titles, the targeted titles themselves, mapped seniorities, a single targeted country), and scores every returned person in `src/lib/prospectMatch.ts`: title 50, seniority 25, function 15, location 10, scaled to the facets in use, exclusions dropped. Results rank by score; weak matches (<40) are hidden behind a toggle. Frontend only; MoltSets' search parameters are unchanged (still title / seniority / country).

First live read (JiBe `tl_eng_img/text_titles_ind_ww`) targets 81 titles and 17 locations. `find_prospects` silently keeps only the first 25 titles, so the search list is now built by `pickSearchTitles` (ticked engaged titles first, then targeted, deduped, max 25) and the UI states how many targeted titles were searched. Location scoring was also too loose: a "Connecticut, United States" target matched every US-based person; sub-national targets now have to match city or state, and metro regions ("Greater Houston", "Mumbai Metropolitan Region") match on the place.

### Dec 3, 2026 — Overview: rebuilt lead gen previews, What moved rows, Video polish

Plaee's Top ads showed only post images: LinkedIn's `adPreviews` answers 422 "Unsupported Creative Type" for lead gen ads (JiBe's engagement and video ads render fine). `get_overview_top_ads` now also returns each winner's intro text, headline and lead form CTA label, and the Overview rebuilds a sponsored-post card from them with the account's name and logo (passed down from the sidebar brand), labelled as rebuilt. "What moved" rows became subject + detail on the left with the key number right-aligned in one column, coloured only for better (green), worse (red) and watch (amber). Video polish (unslop): the funnel's fading accent bars became neutral steps with the accent only on the biggest drop-off, a sentence names that drop, percentages use one format, and views lead the stats.

### Dec 3, 2026 — Overview: "What moved" polish (unslop pass)

Ten tinted status pills in five colours made every line equally loud and sat next to the campaign chip, so lines read badge-badge-text. Lines are now grouped under three quiet headings with a semantic dot (Needs attention, Working, Changes), up to three per group with "Show N more"; Changes keeps a short muted verb column. The campaign tag is the only chip, each line bolds its one key number, advice moved to a muted second line, trailing periods went, and the tag and spacing sit on the 4px scale (`h-6`, `text-xs`).

### Dec 3, 2026 — Overview: Top ads in one fast call

Top ads waited on `get_creative_report`, which resolves every creative in the account (paginated listing, per-creative detail reads for up to 200, then a serial loop over up to 100 posts through endpoints that mostly 403 behind the partner gate), and then made six more preview calls from the browser. New `get_overview_top_ads` does one CREATIVE-pivot analytics call (campaign names in parallel), reads metadata for only the top 30 candidates through the existing per-request `readCreative` (8 at a time), merges copies of one post on the server, and fetches the winners' previews in parallel in the same response. `get_creative_report` is now loaded only when a campaign row is opened.

First live run on JiBe showed "Ad 1638289294" names and the two copies of one post unmerged: direct sponsored content creatives have no `name`, and the single-creative read often lacks `content.reference`. The action now names ads like the report does (name, else headline, else the first 80 characters of the intro text) and takes the reference and campaign from one parallel `/v2/adCreativesV2` list call when the read has none.

### Dec 3, 2026 — Overview: richer "What moved"

"What moved" had five rules. It now weighs a wider set and tags each line: launched (first delivery this period, with early cost per result), stopped (delivered before, nothing now), paused during the period, edited (last-modified date inside the period, plus how cost per result moved), ending within 7 days, better / worse cost per result, and loss-prevention watches: under half the daily budget, CTR down ≥30% on steady delivery (likely creative fatigue), CPM up ≥35%, spend with no leads or conversions, and lead form completion under the 5% benchmark. Activity-mix shifts of 15+ points are listed too. `get_account_overview` now returns each campaign's `changeAuditStamps`, `runSchedule`, `dailyBudget` and `totalBudget`. LinkedIn's last-modified stamp does not say what changed, so "Edited" reports only the date.

### Dec 3, 2026 — Overview: momentum and video redesigned

Design context recorded in `.impeccable.md` (who reads the Overview, voice, principles). Account momentum had five equal-weight numbers over three cramped columns, and its rows showed a lone count. It now leads with engaged companies, shows one distribution bar of warming / new / steady / cooling whose legend doubles as tabs, and lists the chosen state in a wide two-column list: engagement level as a 5-dot meter, a decision-makers badge (and filter), and before → now engagements per 30 days. The rule text moved behind a disclosure. The video funnel scaled bars to starts, and since LinkedIn loses ~97% of starts before 25% every later bar was a sliver; it is now a horizontal funnel on a square-root scale with "% kept" per step, headline views / CPV / view rate / completion rate, and a per-campaign table.

### Dec 3, 2026 — Overview: ad types inside each activity

Each "By activity" card now lists the ad types its campaigns ran in the period, using `adTypeOf` from `campaignActivity` (the Campaign scorecard's helper), with campaign counts; clicking one recomputes the card for those campaigns only. `campaignActivity`'s format map gained `SPONSORED_UPDATE_NATIVE_DOCUMENT` → Document ads and `SPONSORED_UPDATE_LINKEDIN_ARTICLE` → Article ads, which previously fell through to humanised raw format names on every tab that uses it. `STANDARD_UPDATE` is still "Single image / document": LinkedIn reports both under one campaign format.

### Dec 3, 2026 — Overview: campaign tags, metric picker, momentum by source

"What moved" built sentences with campaign names inline, which made long names hard to scan. Moves are now parts, and campaign names render as labelled tags (activity-colour dot + name) that open the campaign in the Campaigns table; the company drill-down uses the same tags. Campaign rows expand to this period against the prior one, their ads and a Campaign Manager link. The trend chart has a metric picker limited to metrics the account has data for, defaulting to the main activity's result. Account momentum keeps the raw Account Intel runs and re-classifies for Both / Paid / Organic without refetching (same `buildMovers` source parameter as Account Intel). Companies most engaged is labelled paid, since it comes from Ad Analytics.

### Dec 3, 2026 — Overview: one row per post in Top ads

Thought-leadership posts are promoted in several campaigns, and LinkedIn creates a creative per campaign, so Top ads listed the same post several times with split numbers. `get_creative_report` now returns each creative's `reference` (the post URN it already read for names and images), and the Overview merges rows that share a reference or have identical ad text (placeholder names excluded), summing impressions, clicks, spend and results; the preview is the copy with the most spend. Other creative tabs still list per creative.

### Dec 3, 2026 — Sidebar shows the selected account

"LinkedIn Ads Manager" in the sidebar header is replaced by the selected ad account's name and its company page logo. New edge action `get_account_brand` reads the account's `reference` organization and resolves its logo through `organizationsLookup` (`logoV2`, which works for this app's token — verified on the Overview companies). The logo URL is cached in localStorage for 3 days because LinkedIn's media URLs are signed with an expiry.

### Dec 3, 2026 — Overview: objective beats "TL" naming

JiBe's `tl_vv_video_titles_ind_ww` (VIDEO_VIEW) landed in Thought leadership because the "TL" name check ran before the objective, so its 7,926 views were counted as clicks and neither the Video card nor the funnel appeared. Activity is now decided by objective and ad format first (lead gen, InMail, video, conversions, events); "TL" in the name only re-labels engagement, website-visit and awareness campaigns. The video funnel now sums every campaign that delivered video, whatever its objective.

### Dec 3, 2026 — Overview: Account momentum

The Overview now shows Account Intel's momentum: engaged companies, warming / new / cooling counts, decision-maker companies, and the top 6 of each list. It reuses `useCompanyIntelligence`'s `invoke` and `accountMovers`' `buildMovers`/`rankMovers`, so the two tabs classify identically. On Account Intel it is button-triggered; here it loads automatically, because it runs in the background and is cached per account. Measured on Classiq: each call takes ~11 s and returns ~2,000 companies (~1.2 MB, truncated from 7,733), so the section arrives 10–20 s after the rest of the page.

### Dec 3, 2026 — Overview: by activity, leads, titles, live ad previews

Activities now include InMail (by ad type/format), events (event ad format), engagement and brand awareness, alongside lead gen, video, conversions, thought leadership and website visits. Each card shows the results that activity is bought for, with InMail sends and opens added to `get_account_overview`'s optional fields (same fallback as video). Awareness reports CPM. Top ads now render LinkedIn's own ad preview (`get_ad_preview`) instead of a thumbnail, which is gated for most creatives. A leads table (name, title from the form's JOB_TITLE answer, company, campaign) shows for accounts with lead gen, and job titles sit next to companies.

### Dec 3, 2026 — Overview: companies with logos and activities, faster load

"Companies most engaged" used `get_demographic_analytics` with MEMBER_COMPANY, which resolves the name of every company reached and was the slowest call on the tab. New `get_overview_companies` queries MEMBER_COMPANY per delivering campaign (6 at a time, up to 60 campaigns), aggregates per company, and resolves only the top 10 through `organizationsLookup` with `logoV2` (retried without it if LinkedIn refuses the decoration). Each row links to the company's LinkedIn page and lists the campaigns and program types it engaged with. In the browser, logos fall back to the website's favicon, then initials. Overview responses are now cached per account and period for the session, and seniority and job function render as soon as each arrives instead of waiting on companies.

### Dec 3, 2026 — Overview rebuilt from the client reports

The Overview tab was four account totals and a campaign list. It now follows the reports we send clients (Classiq, Medison, Plaee, Hyro, JiBe, Intezer, Cognyte): a headline on the main program's result and cost per result, KPIs against the prior equal period, what moved, a trend, program cards with the benchmarks those reports use, a video funnel, top ads, companies and audience. Sections follow where the money went in the period, so a mixed account shows several programs. New additive edge action `get_account_overview` (campaigns, per-campaign totals for both periods, daily account series) adds the video quartile and form-open fields; if LinkedIn rejects the video fields it retries without them and reports `videoAvailable: false`. Thought leadership is detected by "TL" in the campaign name, because LinkedIn has no field for it. Pipeline and SQL influence (Hyro) are left out: they need CRM data. The tab is not in the client preset, so clients see it only when it is ticked for them in Admin.

### Dec 2, 2026 — Disconnect Claude from the Admin page

The MCP API key users paste into Claude is permanent, but it only points at a LinkedIn token stored in `mcp_api_keys`. Unticking Connect Claude or switching a user's access off now deletes every row whose token belongs to that member (matched via `/v2/me`), and the login-time re-sync already refuses users without the feature, so the key stays dead. Open sessions survive until they end or Railway restarts.

### Dec 2, 2026 — Claude activity on the Admin page

Logs every MCP tool call per LinkedIn member in a new `mcp_call_log` table (requests without a browser Origin and without the service key), and shows them on `/admin` as a per-user summary with the latest calls. No `intent` field was added to the MCP tools, so the log shows what Claude looked up, not the question.

### Dec 2, 2026 — Access: features and ad accounts per user

Connect Claude and Google Ads became per-user features (`member_access.features`), ticked on the Admin page and no longer implied by full access: Google for Gery, Mike and Alex, Connect Claude for Gery and Mike. `sync_mcp_token` now refuses users without `connect_claude`, so the automatic MCP sync on login quietly fails for them. `get_ad_accounts` records each member's ad accounts (name and LinkedIn role) for the Admin page. Columns added via a Lovable migration that also records the table.

### Dec 2, 2026 — Admin via LinkedIn login

`/admin` only recognised admins with an email (Supabase) session, but the owner signs in with "Continue with LinkedIn", so the page bounced to the dashboard. The edge function now also treats a LinkedIn token as admin when its member id belongs to an admin's profile; the Admin page and the access table use that.

### Dec 2, 2026 — Client access: per-user tabs, block switch, Google lock

Clients log in with their own LinkedIn account and LinkedIn limits the ad accounts they see, so access is per LinkedIn member, not per account. New `member_access` table (created by SQL on production, not a repo migration, because Lovable now owns `drizzle/migrations`), keyed by a member id the edge function derives from the token. New members get a client preset of five tabs; the two existing users were backfilled as full access. Server-side: blocked members get 403, and every action on a shared credential or unchecked account-keyed rows now needs full access or an admin session: Google Ads (previously readable with any valid LinkedIn token), MoltSets prospect search, budget pacing/saving, company renames. Tabs, the AI chat, Connect Claude and Social Listener are hidden in the UI for non-full users; `analyze-data` stays ungated. Admin page gained a Dashboard access table.

### Dec 2, 2026 — Backend campaign job-title breakdown

Added `get_company_intelligence` → `campaign_title` and `fetchCampaignTitle`, modeled on campaign seniority without changing its behavior. Uses MEMBER_JOB_TITLE per campaign, paired explicit UTC dates or the existing lookback fallback, the same 60-campaign cap/four-worker pool, and per-campaign failures. Returns every title row read with the six requested metrics and effective range metadata. MCP's existing generic passthrough forwards all parameters without changes. All 30 account-intelligence tests passed, including six new title cases; an isolated MCP call verified forwarding and result readback. Deployed only linkedin-api and verified the new handler returns token_invalid for a dummy token. No UI/config changes; real LinkedIn metrics remain unverified.

Chronological record of how LinkedIn Ads Buddy got built. Reconstructed from git history (~1,054 commits, Dec 2025 → Jul 2026).

Most commits are Lovable auto-commits titled `Changes`; the dated entries below are the meaningful ones. Timeline is grouped by the theme that dominated each period.

---

## Dec 2025 — Bootstrap and the creative-naming grind

Started from the Lovable `vite_react_shadcn_ts` template (`bebc3a2`), connected to Lovable Cloud (`c0ac2ea`), then scaffolded the LinkedIn API edge function (`cf03f6b`, 2025-12-11).

The bulk of the month was a long fight to resolve **creative names**. LinkedIn's analytics endpoints return creative URNs, not names, and the versioned REST API kept moving. Roughly 30 commits over Dec 14–16 iterating on this: batch name fetchers, `creativeDscName`, legacy fallbacks, API version bumps, a reference cache (`d65e125`), grouped drill-down. This is why creative reporting has as many code paths as it does.

Also landed:
- Demographic analytics + pivot selector (`86754e6`), job title URN → name resolution (`9d33d55`)
- Company Intelligence tab (`fdd84e2`), Account Structure tab (`c327f97`)
- Admin auth backend (`0792e06`), CSV export across reports (`4dc1c7f`)
- Job–seniority matrix (`3f1cdd5`) and job title drill-down — another multi-commit URN-encoding grind (Dec 30)
- Lead Gen Forms tab (`e95c957`), CPL + daily spend metrics (`3d32344`)

Two `Reverted to commit` entries this month — the creative work broke things more than once.

## Jan 2026 — Auth, accounts, targeting tools

- LinkedIn login button + email login + test-user login flow
- Ad account cache and Business Manager account discovery
- Job title search and skills search (`Add job title search feature`, `Add skills search support`)
- Bulk title import
- Targeting Tools tab created

## Feb 2026 — The heaviest feature month

Roughly 40 feature commits. Three clusters:

**Optimization suite** (`Add optimization features: Budget Pacing, Creative Fatigue, Audience Expander`) — three tools shipped together, plus budget pacing summary and 3-day pacing metrics.

**Company analysis** — Company Influence Report (multi-campaign company analysis), Company Engagement Report (demographic + influence combined), Company Timeline tab. Company logos and engagement metrics added to the Demographic table.

**Creatives** — Creative Gallery tab, Creative Reports UI, creative thumbnails in the Names table, ad-type filters.

Also: custom fields for campaigns/campaign groups, campaign trend report, Super Title Checker, objective breakdowns and filters. The "detailed logging for super title resolution debugging" commits mark another URN-resolution debugging session.

## Mar 2026 — Attribution, leads, and naming conventions

- **Company Influence Matcher** — CRM-CSV-to-LinkedIn attribution. Later redesigned twice (dedup, drill-down, lazy objective breakdowns, 4-level drill-down).
- **Forms & Leads** tab with Lead Sync API, Lead Records viewer, and "Lead from Funnel" (per-lead company ad journey)
- **Campaign naming convention parser** + report, backed by a `naming_conventions` table
- Campaign Targeting Editor redesigned twice (3-zone layout, dark tech aesthetic); gained job title suggestions, bulk skills import, skill suggestions derived from titles, and live audience size estimates via the LinkedIn Audience Counts API
- Standardized Titles page with function + super-title resolution
- Activity Report
- Apify proxy edge function + reactor profiles on posts (social listening groundwork)
- GitHub Actions auto-deploy for edge functions

## Apr 2026 — Weekly reports

A single concentrated push (Apr 12) building the weekly report suite: Sun–Sat week boundaries, last-full-week comparison, creative type labels, data layers, crash and type fixes. ~20 commits in one day.

## May 2026 — Analytics tab, AI analyzers, agency features

- Migration integrity fix + analytics tab build + Company Intelligence API upgrade, and removal of fake/placeholder metrics (`9674c97`)
- Per-creative analytics, engagement breakdown, pro-rated creative-level data, parallelized LinkedIn queries
- **AI Creative Analyzer** (`5889627`) — later given agentic tool-calling (`f0d6da5`) and a data-dense redesign
- **Lead Gen Analyzer** (`ba7808d`) — AI-powered CPL, form quality, audience analysis
- Phase 1 agency features: AI Digest, Global Chat, Account Health (`cd72806`)
- POST query tunneling to work around LinkedIn URL length limits

## Jun 2026 — Segmentation, then the MCP server

**Performance Segmentation** (Jun 1–2): naming-convention parser + benchmark comparison, made per-account configurable, then redesigned three times into the "dark maritime Performance Funnel" and finally matched to the platform design system.

**MCP server** (Jun 21, one intense day): Connect-to-Claude modal → MCP server for Claude Desktop → OAuth flow for Claude web → dynamic client registration → pre-registered fixed client ID → logo/favicon → token persistence across restarts → persistent MCP API keys → `call_linkedin_action` passthrough tool. The `mcp_api_keys` table came the same day.

**Jun 22** was spent on the fallout: RLS and table-level GRANT problems on `mcp_api_keys` (four separate "Granted access" commits), LinkedIn rate-limit loops, retry logic, and token sync on access change. One revert (`4e3e0ac`) because the edge function hadn't been deployed — the recurring pitfall documented in CLAUDE.md.

**Jun 23–29**: safe LinkedIn retry, deduped title URNs, batch job-titles fix, and a metrics correctness fix — `leads` now means `oneClickLeads` only, with conversions and formOpens exposed separately (`0f82140`).

## Jul 2026 — Client-facing reports, then docs and a deploy discovery

`ab22e39` (Jul 5) — client-accessible weekly reports. Claude-generated narrative published to a shareable public URL via the `published_reports` table and a `SECURITY DEFINER` RPC.

**Jul 19–20** — documentation and groundwork for bulk ad copying:

- `5ccf3ef` — added FEATURES.md and HISTORY.md, plus a Stop hook (`.claude/hooks/docs-freshness.sh`) that blocks once per session if `src/`, `supabase/`, or `mcp-server/` changed without either doc being updated.
- `655d9c9` — `probe_creative_create`, Stage 0 of bulk ad copying. Before building anything, this answers whether the app can create a LinkedIn creative at all or is blocked by Marketing Developer Platform Partner status — the same wall that already breaks creative thumbnails. It's the first code here to POST to a LinkedIn create endpoint, the first to read a response header, and the first to touch `intendedStatus`.
- `9e74e87` — **discovered the edge function CI deploy has been failing since at least Jun 24.** The workflow exists and triggers correctly, so CLAUDE.md was briefly "corrected" to claim auto-deploy works; checking actual run history showed four consecutive failures at the deploy step, most likely a stale `SUPABASE_ACCESS_TOKEN` secret. The doc now says the opposite. Worth remembering: a workflow file existing is not evidence it runs.

The probe was deployed out-of-band (via Lovable, not CI) and verified live — `probe_creative_create` returns its validation error while an unknown action returns `Unknown action`. Its MCP exclusion was also confirmed empirically: calling with the anon key returns `401 AUTH_REQUIRED`, because `mcp-server` never sends a user JWT and `mcp_api_keys` has no `user_id` to resolve one from.

**Jul 20 — Bulk Editing → Add Ads to Campaigns (Stages 1–3 shipped).** With the probe's verdict in hand, the real feature landed: a new **Bulk Editing** sidebar section under Creatives that copies existing ads into other campaigns in bulk. Since a LinkedIn creative is bound to one campaign, there is no move/share — the feature reads each source creative's `content.reference` (ugcPost/share URN) and creates a new creative in every selected target campaign. New action `bulk_copy_creatives` (platform-only, JWT + can_write gated, mirroring the probe; resolves each source reference once, then creates one creative per source×target as Draft by default, sequential with rate-limit backoff, per-item verdicts), hook [useBulkCreativeCopy.ts](src/hooks/useBulkCreativeCopy.ts), UI [BulkCreativeCopy.tsx](src/components/dashboard/BulkCreativeCopy.tsx). Compatibility rules (skip inline text/spotlight/follower and Message/InMail) enforced server-side and surfaced in the UI.

**Jul 20–21 — hardening the copy flow, then a redesign.** A run of fixes that traced the usual taxes (URN resolution, deploy drift). In order: surface the real edge-function error instead of supabase-js's generic "non-2xx" (read `FunctionsHttpError.context`); show freshly copied drafts by building the source list from the raw `get_creatives` list, not just the analytics report; paginate `get_creatives` (it was returning only LinkedIn's default 10, so recent ads never appeared on large accounts); resolve real ad **names** — REST creative `name` via batch-get, then the post's text via `/v2/ugcPosts`, since the legacy list carries no name for sponsored content; a status filter defaulting to **Active** for speed; and filtering the list to only *duplicable* ad types. Then the view was rebuilt as a cleaner, less-crowded SaaS layout (numbered panels, segmented status control, lighter rows, sticky action bar) — mockup-first, then implemented.

**Jul 21 — lead gen form + CTA on copy.** When duplicating a lead gen ad you can now assign a form + CTA to the copies. LinkedIn's `leadgenCallToAction` (destination = `urn:li:adForm:{id}`, plus a CTA label) is editable **only while a creative is DRAFT**, which fits the copy's default: new action `list_lead_forms` (reuses the `/rest/leadForms?q=owner` finder), and `bulk_copy_creatives` gained `adFormId` + `ctaLabel` — it creates the copy DRAFT, sets the form/CTA via `partial_update`, then activates if Active was chosen. Applies to lead gen ads only; per-item `formApplied` reported.

**Jul 21 — Campaign Editor moved to Bulk Editing.** The targeting editor (`update_campaign_targeting`) was a tab inside Reports but is a bulk operation, so it became a second **Bulk Editing** item, routed from the dashboard.

**Jul 23 — platform-wide visual redesign.** Full design-system pass toward a contemporary SaaS look, done at the token level so all ~70 dashboard components inherit it: new palette (warm paper canvas, deep-ink text, electric indigo primary + violet gradient accent), Fraunces display serif for the landing hero and page titles, layered ink-tinted shadows, 10px radius. The sidebar was rebuilt on the `--sidebar-*` tokens with a purpose-built `NavRow` (indigo tint pill + left accent bar for the active item, avatar footer chip) — first as a dark ink surface, immediately revised to a clean white one on user feedback ("don't use black background"). The landing page was rebuilt (sticky glass nav, display-serif hero, faux product mockup with KPI row + bar chart, indigo gradient CTA band — also lightened from the initial dark version). MetricCard became a proper stat tile. Chart colors were consolidated onto `--chart-1..8` — a CVD-validated categorical palette replacing the ad-hoc Tailwind hex scattered across AnalyticsDashboard, CompanyEngagementTimeline, CompanyDemographicCharts, WeeklyReport sparklines, CreativeAnalyzer, LeadGenAnalyzer, and the social-listener charts.

**Jul 23 — widget-level redesign + functional upgrades.** Second pass, into the panels themselves. New shared widget kit ([widgets.tsx](src/components/dashboard/widgets.tsx): `WidgetCard`, `EmptyState`, `StatusPill`, `SegmentedControl`, `ChartLegend`). CampaignTable rebuilt: name search, sortable columns, status filter as segmented chips with live counts (replacing the dropdown), one-click pause/activate on row hover; the campaigns tab dropped its three redundant count cards. AnalyticsDashboard restructured to eliminate its **dual-axis charts** (a data-viz correctness fix, not just cosmetics): one "Daily performance" panel with a metric picker (Impressions/Clicks/Spend/Leads — area for counts, bars for spend/leads), plus CTR/CPC small multiples, each with a single axis. Overview gained a derived-efficiency strip (CTR/CPC/CPM/cost-per-conversion computed client-side) and a lighter recent-campaigns list with "View all". AccountSelector was compacted to fit the header (empty state is now a small pill, not a block). Dashboard tabs became deep-linkable (`?tab=`). AudienceCard restyled onto the kit.

**Jul 23 — app-wide "innovative" pass: primitives, command palette, ~25 report screens.** Third redesign pass, aiming to touch every screen/flow/table. Restyled the global shadcn primitives (`Table`, `Tabs`, `Input`) so all tables/tabs/fields upgrade at once. Added a **⌘K command palette** ([CommandPalette.tsx](src/components/dashboard/CommandPalette.tsx)) that jumps to any screen/action, built off the sidebar's now-exported `navGroups`; the AI Advisor drawer moved to ⌘J to free ⌘K. Tab switches now fade in. Redesigned the 404 page. Then a fan-out of four subagents converted ~25 report/analysis components onto the widget kit (reports tables, weekly/health/segmentation, creatives + budget pacing, leads + audience + naming). The agents were interrupted by a monthly spend cap mid-run; integration afterward caught the real breakage that `vite build` had hidden — esbuild strips types without checking them, and the root `tsconfig.json` has no `files`, so `tsc --noEmit` checked nothing. Type-checking via **`tsconfig.app.json`** surfaced 112 errors: ReportingSection had been half-converted (bare `<Card>` with its import removed → runtime "Card is not defined"), and `SegmentedControl`'s generic `onChange` fell back to its `string | number` constraint across 8 callers. Fixed by restoring ReportingSection's Card/Badge/icon imports (+ relaxing over-dense KPI grids from 8–10 cols and dropping a duplicate page title) and typing `SegmentedControl.onChange` as `Dispatch<SetStateAction<T>> | ((v:T)=>void)`. Lesson recorded: **for this repo, `tsc -p tsconfig.app.json --noEmit` is the real type gate — `bun run build` alone is not.** The four files the cap prevented the agents from reaching were then finished by hand: BudgetPacingDashboard was rewritten off its glassmorphism (`bg-card/50 backdrop-blur`) onto WidgetCard + a stat strip + ChartLegend; MegaBudgetPacingDashboard got WidgetCard + StatusPill + tabular numbers; LeadGenAnalyzer and CompanyInfluenceMatcher (678 and 1166 lines) were normalized to semantic status colors (`text-success`/`text-warning`/`text-destructive`) instead of a full structural rebuild — the pragmatic call for large files that can't be visually verified without live data. All screens now type-check via `tsconfig.app.json`.

**Jul 23 — typography swap to a four-family grotesque system.** Replaced the Plus Jakarta Sans + Fraunces pairing with **DM Sans** (body/UI), **Space Grotesk** (headings — `h1`–`h6` and a new `font-heading` token), **Bricolage Grotesque** (display: hero + page titles, where Fraunces was), keeping **JetBrains Mono** for code. One `@import` in [index.css](src/index.css) loads all four; `tailwind.config.ts` maps `font-sans`/`font-heading`/`font-display`/`font-mono`. (A report had flagged the docs as referencing Inter/IBM Plex Mono, but the repo never used those — the actual prior stack was Plus Jakarta/Fraunces; this change is the real switch to the intended grotesque stack.)

**Jul 23 — froze seven unused nav tabs.** Added a `hidden?: boolean` flag to `NavItem`; the sidebar and command palette both filter it out (and skip a group that ends up with no visible items). Froze Campaigns, Creatives, Conv. Breakdown, Activity Report, Account Health, Audiences, and Titles — hidden from navigation but their Dashboard routes/tabs are untouched, so they still render via `?tab=<id>` and re-enable by removing the flag. No deletions.

**Jul 23 — fixed ~10× inflated demographic metrics (pagination double-count).** Company demographics read ~9.6× too high (e.g. Lighthouse showed 94,710 impressions vs LinkedIn's 9,833 for the same company + 365-day range in the Influence Matcher). Root cause: the analytics pagination loops trusted `paging.total`, but LinkedIn's `adAnalyticsV2?q=analytics` finder reports the *underlying record count* (campaign×creative×company) for demographic pivots — not the number of pivot rows — and does not reliably honor `&start=`, so re-requests returned the same rows, which the loops re-summed. Replaced the `paging.total`-based termination with "continue only while the page came back completely full" (plus a duplicate-page guard in `get_company_demographic`) across the four summing/concat loops: `get_company_demographic`, `get_demographic_analytics` (Demographics tab + reports), `get_objective_breakdowns` (per-objective company breakdown, two loops), and `get_company_engagement_report` (Company Timeline). The remaining `paging.total` loops were left as-is because they aggregate into a `Set` (activity/creative probes) or assign idempotently (`get_creative_company_breakdown`), so re-fetches can't inflate them. **Requires a manual edge-function deploy to take effect** — the CI deploy has been failing (see CLAUDE.md), so pushing to `main` does not deploy this.

**Jul 22–23 — Influence Matcher blank-page crash + a global error boundary.** Uploading a CSV blanked the whole page: a render error inside a dashboard tab unmounted the entire React tree to a white screen with no message. Added a reusable [ErrorBoundary](src/components/ErrorBoundary.tsx) around the tab content (resets on tab change) so a crash now shows a recoverable card *with the error text* — which immediately surfaced the real cause: `A <Select.Item /> must have a value prop that is not an empty string`. A CSV with a blank column header produced `<SelectItem value="">` in the column-mapping dropdown, which Radix rejects. Fixed by trimming, dropping empties, and de-duplicating headers before building the items; also hardened `detectColumns` (coerce headers to strings) and made `normalizeName` null-safe against the same class of bad input.

---

## Aug 2026 — Making the MCP a product

**Aug 17 — Audience Template exclusion sync corrected.** Templates with exactly 100 visible titles could still fail because their exclusion call used additive Campaign Editor semantics: a campaign's existing exclusions were merged with the template, producing more than 100. Audience Template exclusions now replace the supplied exclusion facets, preflight the final replacement independently from includes, and save/apply the visible editor draft so removed chips cannot be bypassed by a stale saved template. Campaign Editor exclusion remains additive.

The MCP was built as a single-tenant convenience and the auth model said so out loud. The
`mcp_api_keys` migration comment read *"the api_key (UUID) is the secret — possessing it is the
auth."* The table had no `user_id`, no expiry, no revoked flag; RLS was `using(true)` and four
separate migrations had granted `anon` SELECT/INSERT/UPDATE. Net effect: the published anon key —
hardcoded in `mcp-server/src/server.ts` — could dump every user's LinkedIn access token.

Deciding to split rather than gate. The alternative was opening the existing dashboard to users and
hiding everything but the MCP. Rejected because the expensive work (owner-scoped keys, a locked-down
resolver, SSO, revocation, expiry) is identical either way, while gating meant retrofitting access
control onto an app that has **none** — all 8 routes in `App.tsx` are public — across ~25 dashboard
tabs, in the daily driver, where one miss leaks internal tooling.

**The first attempt was wrong, and the correction is the lesson.** It hardened the *existing* server
in place, with the new resolver behind an `MCP_RESOLVER` env flag so behaviour only changed when the
flag flipped. That felt safe. It wasn't: the passthrough allowlist, the session-key binding, the
`DELETE`/`GET` auth checks, and the 401 body shape all applied unconditionally, and the planned
lockdown migration would have revoked the very anon grants the running resolver reads through. "Safe
behind a flag" was true of one change and false of five. A feature flag protects a behaviour; it does
not protect an architecture.

Rebuilt as genuine separation instead:

| | Legacy | Product |
|---|---|---|
| Entrypoint | `src/server.ts` (reverted, byte-identical) | `src/server-product.ts` |
| Table | `mcp_api_keys` (untouched) | `mcp_keys` (new) |
| Resolution | anon PostgREST select | `resolve_mcp_key()` RPC |

Shared: only the 16 tool definitions, with every new behaviour behind `mode: "product"` defaulting to
`"legacy"`. Two Railway services, one source folder. The sibling `linkedin-ads-mcp` repo — stale, no
remote, predating OAuth — is the argument against forking the code instead.

What that bought: the pre-existing holes on the legacy side (`mcp_api_keys` anon-readable,
`sync_mcp_token` unauthenticated) stay open rather than being "fixed" in a way that breaks a working
integration. They're now documented as scoped to the legacy system, to be closed when nothing depends
on it. A new table meant no lockdown migration, no legacy-key sunset date, and no backfill problem —
three pieces of the original plan that simply evaporated once the tables were separate.

Kept from the first pass: `resolve_mcp_key` returning a *status* rather than just a token, so
"expired, go reconnect" and "no such key" are distinguishable; the `mcp_server` role instead of
granting the RPC to `anon`, which would have swapped a readable table for a public token-exchange
oracle; and `SessionAuth` re-resolving on a 60s TTL instead of freezing the token in a closure, which
is what makes revocation actually revoke. Also deleted `create-test-user`, a public
`verify_jwt = false` endpoint that minted email-confirmed accounts with the service role — unrelated
to the MCP split, so it carried over untouched.

Two things learned rather than assumed. `linkedin_oidc` **is** in supabase-js's `Provider` union, so
real LinkedIn SSO is available — but `signInWithIdToken` supports only google/apple/azure/facebook/
kakao, so the one-consent-screen ID-token shortcut is not on the table. And single-consent via
`provider_token` was demoted from foundation to optimization: it exists for one instant, lands in the
browser, and buys one click once — while the server-side exchange path it would replace is needed
anyway as the day-60 reconnect.

Verified by running both servers side by side before any migration exists: legacy still falls through
on an unknown key and still accepts an unauthenticated `DELETE` (its original behaviour, preserved);
product fails closed with a reconnect URL and refuses the same `DELETE`.

### The SSO detour

The plan assumed Supabase's `linkedin_oidc` provider. Enabling it produced
`Unsupported provider: provider is not enabled`, repeatedly. Rather than guess, reading
`/auth/v1/settings` settled it — `email` was the only enabled provider, and stayed that way across
several attempts.

So sign-in was rebuilt to not need it. `linkedin_signin` does the exchange server-side, reads
`/v2/userinfo`, finds-or-creates the user, stores the ads token, and returns a `generateLink`
`hashed_token` the browser redeems with `verifyOtp`. It is unauthenticated by necessity — the caller
is signing in — with the LinkedIn authorization code as the credential. The result is strictly better
than the original plan: one consent screen, the access token never touches the browser, and a
dashboard toggle stops being a dependency. Worth remembering that a failing config step is sometimes
a hint the dependency was optional.

### Two credential dead ends, one of them informative

Deploying and migrating both stalled on Supabase access tokens that authenticate but see nothing —
`[]` from `/v1/projects`, 403 on the project. That is the signature of a *restricted* token, and it
almost certainly explains the edge-function CI failure that has been blamed on an expired secret
since June. Same symptom, same fix: an unrestricted token.

The product's setup script exists because of this — it verifies project access *first* and explains
the failure, rather than letting a 403 three steps later be the symptom, then applies both
migrations, deploys the function, and mints the `mcp_server` JWT. (Written here as
`scripts/setup-product.py`; moved to `scripts/setup.py` in `geryslov/ads-manager-hub-2bd81d31` on
2026-08-06 when the product's auth function and schema moved to that repo.)

### The hole that turned out to be public

`mcp_api_keys` being anon-readable was logged as a known-and-accepted legacy issue. Checking the repo
visibility changed that: `linkedin-ads-buddy` is **public**, and the anon key is committed in `.env`
and hardcoded in `tools.ts`. Verified live — 2 rows, `linkedin_token` readable, 350-char values, each
valid for `rw_ads`. Accepted-risk reasoning depends on assumptions that decay; this one had already
decayed and nobody had re-checked.

The fix is written and unapplied, because closing it breaks the legacy resolver by design. That is a
sequencing decision, not a defect — but it is now recorded as urgent rather than as background.

---

## Sep 2026 — Ad copy on the MCP surface, and the wall behind it

**Sep 14 — Budget pacing split by channel.** The all-accounts budget view dropped its overall-total presentation and wide metric table. Each account now has compact LinkedIn, Google, and Additional lanes showing spend, editable budget, percent used, month-relative pacing status, and manual spend editing for Google and Additional.

`get_creatives` had always returned IDs, status and a name that was often just the first 80
characters of the post text — enough to identify an ad, useless for reading or rewriting one. Added
edge action `get_ad_copy` plus a matching MCP tool to pull intro text, headline, description,
destination URL and CTA per creative.

**It does not work, and the reason is worth recording.** The build rested on an assumption taken
from this repo's own code: the name-resolution fallbacks call `/v2/ugcPosts`, so that endpoint must
be reachable. It is not. Those fallbacks treat any non-200 as "this post has no text", so a
completely blocked endpoint and an untitled post are indistinguishable — the failure had been
invisible since December. Shipping `get_ad_copy` made it visible, because empty copy is obviously
wrong in a way that a fallback name never was.

`probe_ad_copy_sources` (read-only, one creative, eleven endpoints, status + body for each) settled
it: `/v2/ugcPosts`, `/v2/shares` and `/v2/activities` all 403 with
`Not enough permissions to access: …GET.NO_VERSION`; `/rest/posts` 403s as `partnerApiPostsExternal`,
the same partner gate that blocks thumbnails. Only `/rest/adAccounts/{acct}/creatives` returns 200,
and it carries the reference, the name and the CTA — no copy. Two independent walls, one scope and
one partner program.

The premise that ad text "shouldn't be different than the creative name" is the intuitive trap here:
the name is advertiser-typed metadata on the creative; the copy is on a separate post object with a
separate ACL. Same screen in Campaign Manager, different permission model. And because these ads are
`directSponsoredContent: true`, there is no Page post to hold admin rights over.

Left open: a second LinkedIn app with `r_organization_social` approved might read the posts, pending
a one-command check against two real URNs. Two doubts, both unresolved — the scope wants Page-admin
rights on each client org (ads access is not that), and DSC may be outside it entirely. If it does
work, the shape is a `linkedin_social_tokens` table keyed by member id, resolved from the ads token
via `/v2/me`, used only for post fetches — no MCP contract change. Requesting the scope on the main
app is the better outcome if it is available.

Also this session: an extended probe (`a9f745c`) is pushed but **not deployed**; the edge-function
CI failure was confirmed live rather than assumed — `403 Your account does not have the necessary
privileges`, i.e. a restricted `SUPABASE_ACCESS_TOKEN`, exactly as predicted in Aug; and the
FEATURES action count was corrected (the Aug targeting work added five actions without touching the
doc).

---

## Sep 2026 — Google Ads spend in the budget tracker

Connected the workspace `google_ads` connector to the budget tracker. New table `account_google_links`
(owner-scoped RLS, unique on user_id+account_id) maps each LinkedIn ad account to a Google Ads
customer. Four edge actions — `list_google_ads_accounts` (accessible customers → enabled client
accounts, managers skipped), `get_google_ads_links`, `save_google_ads_link` (empty customer id =
unlink), `get_google_spend` (GAQL `metrics.cost_micros` over the month) — all through the connector
gateway at `/google_ads/v22/...` (v21 and v18 404).

`get_budget_pacing` and `get_budget_pacing_summary` now use live Google spend whenever a link exists
and fall back to the stored `google_spend` column otherwise, so unlinked clients keep the manual
field. In the UI the Google lane carries a link picker; once linked, the spend cell goes read-only.

---

## Oct 2026 — Google Ads reaches the MCP surface, and a sunset two days out

Added nine read-only Google Ads tools to the MCP server, plus eight read actions in `linkedin-api`
behind them. Google Ads had been in the product since September — the budget tracker pulls live spend
per client — but only the dashboard could see it; Claude could not.

**The first attempt was a duplicate, and the cause was a stale checkout.** Local `main` was 75
commits behind, so a whole parallel integration got built: its own Google Cloud OAuth client, a
`google_ads_connections` table with a `mcp_server`-only resolver, a `google-ads-api` edge function, a
`/google-callback` route, a connect panel. Upstream already reached Google through the **Lovable
connector gateway** (`LOVABLE_API_KEY` + `GOOGLE_ADS_API_KEY`), which owns the developer token and
OAuth entirely — so none of that credential layer was needed. It survives on
`claude/google-ads-mcp-wip` as the migration path if the gateway is ever dropped. The lesson is
cheap and worth keeping: `git fetch` before designing, not before pushing.

**v22 sunset, caught by accident.** `GOOGLE_ADS_API_VERSION` was hardcoded to `v22`, which Google
retired on 2026-10-07 — found on Oct 6, with a day to spare. A sunset version does not degrade; every
call errors, so Google spend in the budget tracker would have gone to zero with no obvious cause.
Fixed on its own branch so it could merge ahead of the feature, and made env-overridable: the next
sunset is a secret change rather than a code change plus an edge deploy, which matters because edge
CI has been broken since June.

**A false alarm two weeks later, from a stale checkout.** On 2026-10-21, while adding Prospect
Finder, `linkedin-api/index.ts` still read `'v22'` while CLAUDE.md described the env-overridable
version — which looks exactly like a fix that was documented but never landed, and was reported as
one. It had landed: PR #55 merged `9b1db03` into `main` on Oct 6, a day before the sunset, as this
entry already said. The `main` being compared against was a local ref from Sep 29, and
`claude/google-ads-mcp-gateway` was cut from it, so the branch really did carry `'v22'` while `main`
was already fixed. Same root cause as the duplicate integration above, which is what makes it worth
recording twice: `git fetch` before concluding anything about what is or is not in `main` — a stale
ref answers `--is-ancestor` with a confident, wrong "no".

**Two tenancy decisions.** The gateway connection is account-wide, not per-user, so the Google tools
are blocked in `mode: "product"` even with the opt-in flag set, and the Google actions are absent
from `PASSTHROUGH_READ` so the passthrough cannot reach them either. And `get_google_ads_links` /
`get_google_spend` were left out of the MCP surface entirely: both apply their `user_id` filter only
`if (ownerId)`, on a service-role client that bypasses RLS, so with no JWT — which is every MCP call,
and every anonymous call, on a `verify_jwt = false` function whose anon key is public — they return
every user's rows. Claude takes customer IDs from `list_google_ads_accounts` instead, which is scoped
by the connected Google account rather than by table row. The underlying leak is documented and
unfixed: failing closed would regress the LinkedIn-only-session path the code deliberately permits,
and that tradeoff is the owner's call, not a cleanup.

The tools themselves are opt-in via `GOOGLE_ADS_MCP_TOOLS=1`, held to the same standard as every
other addition to the legacy server: additive, inert by default, verified rather than assumed — 17
tools without the flag, 26 with it, none removed, and 17 in product mode even with the flag on.

## Oct 2026 — Prospect Finder: demographics back to people

The dashboard could already say *which companies* and *which job titles* engaged with a campaign. It
could never say *who* — because LinkedIn does not know, or will not say. Demographic analytics
aggregates each pivot independently: a list of companies, a separate list of titles, no cross-tab and
no member-level rows at any volume. Prospect Finder closes that gap from the outside, by taking the
company and title rows an operator ticks and asking a B2B people-search API who matches.

[MoltSets](https://developer.moltsets.com) does the matching. One credential, one entry point
(`moltsetsCall`), the same discipline as the Lovable Google Ads gateway — the point being that there
is no second path to add a second credential to later.

**The honest framing was the design decision.** It would be easy to render this as "the people who
clicked your ad", and it would be wrong: a company × title search returns people who *fit the profile
of* the engaged audience. The feature says so in an info banner above its own controls, and the
per-row "name match" label flags the weaker matches rather than hiding them. If a future change makes
that banner read like identification, the change is the bug.

What the API documentation made clear, and what the code now encodes:

- **A miss is HTTP 200 with `status: "not_found"`.** Reading the status code instead of the field
  turns every empty result into a success and every quota error into "no prospects found". The
  per-company outcome pills exist for the same reason: "no match" and "the key is wrong" render
  identically in an empty table.
- **A missing `User-Agent` is a 403**, indistinguishable from a bad key at a glance. `moltsetsCall`
  always sends one.
- **Search concurrency is plan-dependent** — 3 on Free/$27, up to 8 above — and exceeding it returns
  `429 search_concurrency_exceeded` rather than queueing. Capped at 3, the only value safe on every
  plan, with 25 companies per run so the fan-out still fits the edge function's window.
- **`company_domain` beats `company`.** Name matching finds the wrong "Acme" often enough to matter,
  so each company URN is resolved to `localizedWebsite` via `organizationsLookup` first — a route
  already proven on this token by `get_company_demographic`, not a new permission bet.
- **Domains that aren't domains.** `new URL()` happily parses `https://n/a` and hands back the host
  `n`. A hostname with no dot is rejected rather than spent on a guaranteed `not_found`.
- **Duplicate targets bill twice.** Two LinkedIn company pages can resolve to one domain; the second
  search returns the same rows for the same money. Collapsed, and counted in `duplicatesSkipped`.

Scope was held deliberately narrow: **LinkedIn profiles only**. `search_people` returns
`business_email` in the same payload for no extra call, and `find_prospects` drops it anyway. Emails
and carrier-verified mobiles are separate billed endpoints — mobiles metered at ~$0.15 a token — and
contact data is a privacy decision rather than a wider SELECT. Both actions are platform-only (user
JWT required, so MCP's anon key 401s them by construction, like `bulk_copy_creatives`), which keeps
per-record spend behind a UI where it is visible before it happens.

Then the first real call was made, and it earned its keep. Both request shapes answered exactly as
written — but `get_account` showed the free plan reports `search_trial.max_per_call: 5`, and
`limit: 6` came back as **five rows, HTTP 200, no error**. A silent clamp, which meant the
per-company dropdown offering 10 and 25 was promising rows the plan would never return. It now reads
the cap from the account and offers nothing above it.

The same response contradicted the docs a second way: a trial key carries `tokens_remaining` and a
`search_trial` block and **no `fair_use` at all**, so the code reading `metadata.fair_use` would have
quietly shown no budget to anyone on a free key. `moltsetsBudget()` now normalizes whichever shape
arrives. That mattered more than a cosmetic field, because the trial is **100 rows total** and a
25-company run at 5 rows each spends 125 — more than the whole allowance in one click. The UI shows
rows remaining and warns before a run exceeds it.

Needs `MOLTSETS_API_KEY` as an edge secret, and a manual deploy — the CI token is still broken.

**And the merge beat the deploy.** PR #56 took the whole branch into `main` on 2026-10-21 at 12:14,
before `linkedin-api` had been deployed. The frontend auto-deploys from `main` via Lovable; edge
functions do not. So `main` began serving a Prospecting tab whose first call — `moltsets_status`, on
mount — came back `400 {"error":"Unknown action"}` from the live function. Verified by probing the
deployed endpoint, not inferred from the workflow being broken. CLAUDE.md already lists this as the
first common pitfall ("editing edge function without deploying → changes never take effect"), but
the ordering it implies is worth stating outright: for a feature split across a repo where the
frontend ships itself and the backend does not, **deploy the function before the frontend reaches
`main`** — otherwise the half that deploys on its own is the half that cannot work alone.

**Lovable deployed the function, which is the useful part.** The CLI route needs an unrestricted
`sbp_` token, the same credential the CI workflow has been missing since June. Lovable owns the
Supabase connection already, so asking it to deploy `linkedin-api` unchanged sidestepped the token
entirely — a third deploy path that the deployment matrix did not record. The prompt had to spend
most of its length on what *not* to do: this function is ~14.3k lines, and an agent pointed at it
with a vague brief will refactor it. Deploy-only, no code changes, don't touch `config.toml`
(`verify_jwt = false` is load-bearing), don't touch `analyze-data`.

Confirmed from outside rather than taken on report: `moltsets_status` and `find_prospects` both
answer `401 AUTH_REQUIRED` to the public anon key — which proves the actions exist *and* that the
platform-only gate works, previously an untested claim — while `get_campaigns` still answers 200,
so nothing else in the function regressed. Checking the control action mattered more than checking
the new ones: a deploy that half-worked would look identical from the new actions alone.

## Recurring themes

### Nov 1, 2026 — Onfire AI company targeting conflict
Live logs identified LinkedIn `INCOMPATIBLE_TARGETING_COMBINATION` for employers and staffCountRanges on campaign 898055363. LinkedIn forbids company-name targeting AND a separate company-size filter. Preflight and writes now validate the final criteria and explain the conflict without removing filters or widening the audience. The editor no longer discards per-campaign results on `success: false`. Twelve targeting regression tests pass; a real Onfire AI retry requires the user's LinkedIn session.

- **URN resolution is the project's tax.** Creative names, job titles, super titles, company names — each needed multiple rounds of encoding fixes, batch fetchers, and caches.
- **LinkedIn API versioning churn** forced repeated endpoint and version-header rewrites, especially Dec 2025.
- **Deploy drift.** The edge function deploys manually; several bugs traced back to code that was committed but never deployed.
- **Redesign cycles.** Targeting Editor, Influence Matcher, Lead Records, and Segmentation were each visually reworked 2–3 times toward a data-dense dashboard style.

### Sep 14, 2026 — company exclusions fixed
Excluding companies (employers facet) always returned 400 INVALID_VALUE_FOR_FIELD from the legacy `/v2/adCampaignsV2` PATCH route, while industries/titles exclusions went through. Verified by hand: the same payload is accepted (204) by `/rest/adAccounts/{acct}/adCampaigns/{id}`. `update_campaign_targeting` now patches via the versioned REST endpoint, falling back to v2 only on 404/405.

### Sep 29, 2026 — engagement and video metrics on `get_ad_analytics`
The MCP's per-creative analytics only carried delivery, spend and lead metrics. `get_ad_analytics` now also requests `landingPageClicks`, `totalEngagements`, `likes`, `comments`, `shares`, `follows`, `videoViews`, `videoStarts` and returns them per creative. Note LinkedIn's field is `videoStarts` (plural) — an unknown name in `fields=` 400s the whole call. Edge function change, so it needs a manual deploy until the CI token is fixed.

### Oct 21, 2026 — Prospect Finder works on LinkedIn SSO alone
The JWT-only gate made the tool unreachable for LinkedIn-only users (the "Sign in" link looped back to LinkedIn connect). User decision: LinkedIn session is enough, Claude/MCP must stay blocked. Gate now accepts a live LinkedIn token only when the request carries an app browser Origin; the MCP server sends none. Verified: browser-origin call → connected, no-origin call → 401.

### Oct 22, 2026 — Campaign Editor empty exclusions corrected
Jibe title updates failed with LinkedIn 422: `/targetingCriteria/exclude/or` was required. Append and Replace serialized `exclude: {}` for campaigns without exclusions. Both now supply `exclude: { or: {} }` when empty, preserving existing exclusion facets. Regression checks exercise the actual criteria builder for both modes with missing, empty, and populated exclusions.

### Oct 28, 2026 — October creative metadata reads
Added explicit single-creative metadata projection using version 202610 for ad copy and source/gallery/name/performance reads. Request-local deduplication, eight-way concurrency for new reads, image-safe asset handling and plain-read fallback protect existing behavior. Creative names and content references remain intact; campaign editing and write versions are unchanged. Eleven regression checks passed. Live account metadata access is not yet verified because no LinkedIn browser session was available.

### Oct 28, 2026 — Message Ad content in ad copy
`get_ad_copy` now reads Sponsored InMail content (`/rest/inMailContents`, LinkedIn-Version 202610) for creatives whose reference is `urn:li:adInMailContent:*`: subject → `headline`, HTML body → `introText` (plain text) plus `message.{subject,bodyText,bodyHtml,sender,footer,conversationUrn}`, CTA label/landing page. Conversation ads expose only the `sponsoredConversation` URN (individual steps not yet read). Response carries `messageAds.{found,resolved,errors}`. Read-only; duplication of message ads still unsupported. Module: `linkedin-api/message-ad-content.ts` (+ tests). Not yet verified against a live account with message ads.

### Oct 28, 2026 — Live ad preview in the Creative Gallery
Creative thumbnails are blocked for most formats (`/rest/posts` is Partner-gated), so the gallery added a live preview instead: `get_ad_preview` calls `/rest/adPreviews?q=creative&creative={urn}&account={urn}` (LinkedIn-Version 202610) and returns the embeddable preview the Ad Preview API hands back. `CreativeGallery`'s detail dialog renders it in an iframe (`AdPreviewPanel`), with a tab per returned version (desktop/mobile) and a fallback to the stored image plus the refusal reason. The API returns an embed, not an image file — turning it into a PNG needs a headless screenshot, not built. The `creatives` nav item was also un-frozen (`hidden: true` removed) because the feature was otherwise unreachable: nothing in the UI navigated to that tab. Not yet verified against a live account.

### Nov 2, 2026 — Ad Library API probe
LinkedIn Ad Library API access was granted (ads, jobs, brand-partnership posts). Before designing a competitor-intel feature on it, added `probe_ad_library`: one read-only call each to `/rest/adLibrary` and `/rest/jobLibrary` with the caller's existing token, trying three LinkedIn-Versions, keeping status + body. It answers whether this app's token is provisioned and which version answers. Findings from the docs: max 25 ads / 24 jobs per call, default date range is two days, ad responses carry targeting + impression bands but no copy, and access is under LinkedIn's Research Tools Program terms (commercial-use limits not yet reviewed). Edge change — needs a manual/Lovable deploy. Not yet run live.

### Nov 2, 2026 — Ad Library probe, first live run
Deployed via Lovable and run through MCP. `/rest/adLibrary` and `/rest/jobLibrary` both answer 200 on LinkedIn-Version `202511` with the existing dashboard token, so the vetted product is on this app. Jobs return data (6,303 for "LinkedIn" in 30 days; `organization` matching is fuzzy). Ads returned `total: 0` for both LinkedIn (30 days) and HubSpot (90 days) while the public Ad Library site lists 468 HubSpot ads in 30 days: an empty 200 means LinkedIn silently drops or mismatches part of the query. Added four ads query variants to the probe to isolate it, and empty 200s now fall through to the next version.

### Nov 2, 2026 — Ad Library ads search: dateRange is the culprit
After a stale Lovable deploy and a stale MCP session (fixed by toggling the connector in the composer — reconnecting in Connectors alone did not refresh this session), the variant probe ran. `advertiser=HubSpot` with no `dateRange` → 2,627 ads; every variant with our `dateRange=(start:(day,month,year),end:(...))` → 0, on 202511/202602/202607, while `jobLibrary` accepts the same string. Decision for the build: omit `dateRange` on ads, filter by impression timestamps client-side. Also learned: ~10 adLibrary calls/minute before 429; Company/Job/Audience targeting facets return no segment values, which narrows the competitor-ICP idea to formats, run length, reach bands and geo/language.

### Nov 2, 2026 — `get_competitor_ads`
First production action on the Ad Library. Built to the probe's findings: no `dateRange` (window filtered on impression timestamps), at most 8 pages of 25 to stay under the ~10/min throttle, partial results on 429, a 10-minute module cache of raw pages, an `exactAdvertiser` switch because advertiser search is fuzzy. Targeting reports which facets were used without their values, because LinkedIn returns none for Company/Job/Audience. Kept out of the product MCP allowlist since the rate limit is app-wide. 9 bun tests on the live response shape. Edge change, so it needs a deploy; not yet run live.

### Nov 2, 2026 — `get_competitor_ads` first live run, undated-ads fix
The first HubSpot run worked: 2,627 matching ads, 100 fetched, no throttling, and 80 of the 100 were HubSpot itself rather than a lookalike. But 54 had no stats at all, and the window filter (`!lastImpressionAt || ...`) counted them as in-window. Undated ads are now reported apart under `undated`, with a raw sample to diagnose why. Lovable's deploy commit also added two type annotations in `ad-library.ts` (implicit `any` on the cached value) that esbuild could not catch; the module now passes strict `tsc`.

### Nov 2, 2026 — Competitor Ads tab
Dashboard tab under **Prospecting** (`?tab=competitor_ads`) over `get_competitor_ads`: you search an advertiser and get KPI tiles (ads in the window, active in the last 7 days, impressions floor, median days running), breakdowns (format, location, language, targeting types used), and an ads table linking to each ad, with CSV export. Design choices: no load on mount, because the Ad Library allows ~10 calls/min; "Exact name only" on by default, because advertiser search is fuzzy; LinkedIn's enum mapped to plain format names; status pills for truncation, rate-limiting, undated ads and excluded lookalikes. The empty state was checked in the browser. The results view was **not** rendered locally: it needs a LinkedIn login, and a fake token would make the dashboard sync junk into production `mcp_api_keys`.

### Nov 11, 2026 — Account Intel tab (Company Intelligence API)
LinkedIn granted access to the Company Intelligence API. `get_company_intelligence` already existed, but it had four problems:
- it was pinned to `202511`, which sunsets 2026-11-16
- it fetched only one page
- it URL-encoded the whole `filterCriteria`, where Rest.li wants only the URN values encoded
- nothing in the app rendered its hook and table

The action was rewritten into [account-intel.ts](supabase/functions/linkedin-api/account-intel.ts) on `202610`:
- pagination
- every 2026 field: qualified leads, conversions, video views, firmographics, CPQL
- every filter, with LinkedIn's combination rules enforced before the call
- "decision makers" runs five seniority requests (ids 6–10) and merges them, because `seniority` takes one value per request

The unused `useCompanyIntelligence` / `CompanyIntelligenceTable` became the **Account Intel** tab under Prospecting:
- a connection-check card that proves provisioning, account role and scope with a one-row call
- a company table with engagement level, paid and organic metrics, and the paid/organic mix
- an audience filter: all members, decision makers, one seniority or one job function

The response shape changed from `{ elements }` to `{ companies, meta }`; the hook reports a missing `meta` as a stale deploy. Tests use fakes built from the docs' sample response. The new code has **not run live yet**: it needs an edge deploy, and the deployed handler was still the old one at commit time. About 50 other actions are still pinned to `202511`.

### Nov 11, 2026 — Account Intel per-company drill-down
Rows now expand like Company Demographics. The API has no company × campaign breakdown, but a campaign-filtered call returns every company at once. So `breakdown: 'campaign'` sends one call per campaign and reorganizes the results by company. One batch fills the drill-down for every company, loaded on the first expand and cached per account and lookback. The view groups objective → campaign, with LinkedIn's engagement level on each row. `breakdown: 'audience'` does the same with 8 seniorities and 8 job functions, over 90 days.

Some campaign rows show "—" for organic. That is LinkedIn's rule: organic metrics are 0 under any campaign filter.

`get_company_intelligence` is in the product MCP allowlist (`PASSTHROUGH_READ`), so breakdowns are reachable there too. Each breakdown sends up to 60 calls, against a LinkedIn rate limit that is not published. Watch for 429s before encouraging Claude to use it. Tested with fakes only; it needs an edge deploy.

### Nov 11, 2026 — Account Intel creative drill-down
Under *By campaign*, clicking a campaign row now shows that company's creatives.
- **Data source.** The Company Intelligence API has no creative filter or field (checked against the 2026-10 docs), so this level comes from Ad Analytics:
  - one `CREATIVE` pivot finds the creatives that served in the window
  - then one `MEMBER_COMPANY` query per creative, top 25
  - this is the same per-creative pattern as `get_creative_company_breakdown`
- **Caching.** One load per campaign and lookback fills that campaign for every company.
- **Company matching.** Ad Analytics returns organization URNs and Account Intel returns none, so rows are matched by LinkedIn vanity name, then website host, then name. A company that can't be matched shows "no creative-level data".
- **Numbers.** Creative rows show "—" for engagement level and qualified leads. Their totals won't equal the Account Intel campaign row, because they are different datasets with different privacy thresholds.
- **Not verified live.** Unit-tested with a fake fetch only, and it needs a `linkedin-api` deploy.

### Nov 11, 2026 — Company Journey tab
A new Prospecting tab that shows one company over a selected time frame: paid vs organic over time, and per-campaign details when you click a bar.
- **No time series in Account Intel.** It only offers six nested lookback windows, with no daily granularity.
  - So the tab queries all six once, every company per call, and caches them for the whole account.
  - Differencing nested windows (30d minus 7d, and so on) gives exact non-overlapping periods. This is the only way to see organic over time.
  - In the chart, organic is each period's total spread evenly over its days, and labelled as that.
- **Daily paid comes from Ad Analytics.**
  - It uses the `q=statistics` finder with `pivots=List(CAMPAIGN,MEMBER_COMPANY)`, filtered client-side to the company's org. Ad Analytics has no member-company filter, only the pivot.
  - That finder caps a response at 15,000 elements with no pagination, so full responses split the date range recursively.
  - The docs don't say whether MEMBER_COMPANY may be combined with CAMPAIGN. If LinkedIn rejects it, the code falls back to a single MEMBER_COMPANY pivot and shows paid as one total.
- **Org resolution.** Account Intel rows carry only a page URL, so the org is resolved by vanity name.
- **Numbers.** Demographic data drops a company's day below 3 events and is approximate, so the bars won't exactly match the Account Intel totals. The UI says so.
- **Not verified live.** Unit-tested with fakes only, including the split and the fallback.
- **Separate from the older Company Timeline tab**, which is paid-only and covers all companies.

**Fix, same day:** the first live use of Company Journey returned `org_unresolved`. The vanity-name finder (`/rest/organizations?q=vanityName`) is evidently refused for this app's token. It was only ever a best-effort guess in `get_company_demographic` and had never been verified. Resolution now falls back to the route this codebase knows works:
- take the account's engaged orgs from an `ALL` `MEMBER_COMPANY` query (top 1,000 by impressions)
- resolve them with `organizationsLookup`
- match by vanity name, then website host, then name

It stops at the first batch that contains a match.

### Nov 12, 2026 — Deal influence in the Influence Matcher
The Influence Matcher already had the CRM CSV's deal dates but only displayed them. The new **Deal influence** panel uses them:
- **Deal alignment.** Each matched company is lined up on its own deal date (earliest parseable date among its CSV rows), and paid touches are bucketed into weeks relative to it: 26 before, 4 after. Touches on the deal day count as before.
- **Data.** A new `breakdown: 'touches'` on `get_company_intelligence` pulls daily paid activity for all matched orgs at once. Ad Analytics has no company filter, so it is the same account-wide `CAMPAIGN × MEMBER_COMPANY` statistics query as Company Journey, now shared via `collectDaily()` and cut into month chunks run 4 at a time. The matched orgs already carry URNs from the demographic pivot, so no name matching is needed for paid.
- **Account Intel context.** Decision makers (Director+, 90d merged) and organic engagement (365d) are matched by slug/host/name. Their windows end today, so they are labelled as not aligned to deal dates. Either failing leaves those columns blank, not the panel.
- **Score.** A transparent 0–100 for companies touched before the deal (reach, engagement, recency, weeks touched, decision makers, organic). The UI says it shows association, not causation.
- **Cost.** Long CSV date spans mean many calls. The panel is button-triggered and flags truncation, the 2-year clamp, and stale results when the matched set changes.
- **Not verified live.** Edge unit-tested with a fake fetch; the client analysis was checked with a throwaway test. Needs a `linkedin-api` deploy.

**Fix, same day:** the first live run of Analyze deal timing failed with `Ad Analytics request failed (400)`. The account-wide daily query had only ever been tried on the REST `/rest/adAnalytics` finder (statistics `CAMPAIGN × MEMBER_COMPANY`, then analytics `MEMBER_COMPANY`), neither verified live. `collectDaily()` now steps down on each 400: REST statistics with video views → without → v2 `adAnalyticsV2` statistics (`pivots[0]=CAMPAIGN&pivots[1]=MEMBER_COMPANY`) → v2 analytics `pivot=MEMBER_COMPANY` daily, the shape `get_company_engagement_timeline` has always used successfully (no campaign split there). v2 paging is unreliable for pivots, so a full 10,000-row page splits the range instead of paging. Errors now carry LinkedIn's own message. Company Journey's daily data shares this path.

**Second fix, same day:** the retry failed with `Invalid param. Please see errorDetails…`, without the details. The likely cause is that one month chunk (most plausibly the oldest, near the 2-year edge) is rejected while the others are fine. Under the step-down ladder, that one chunk also downgraded every other chunk's query shape. Now the most recent chunk probes the shape (and may step down), the rest reuse it, and a chunk rejected with 400 is skipped and listed in `meta.failedRanges`, shown as a note in the panel. Error messages include `errorDetails.inputErrors` (field path + description).

### Nov 12, 2026 — Deal influence: campaign credit and action lists
Phase 2 of the panel, all client-side from data it already loads:
- **Campaign credit by deals.** Each deal records the campaign on its earliest and latest pre-deal day (most impressions breaks ties); campaigns are ranked by deals touched before close, with first/last-touch counts. Hidden when LinkedIn only returned company totals.
- **Never reached.** Unmatched CRM rows (no impressions in the matcher's period) plus matched companies with no touch in the 26 weeks before the deal, each with its reason.
- **Engaged, not in CRM.** Account Intel 365d companies that match no CSV row by the matcher's own `normalizeName` / `standardizeUrl` (now exported), ranked by engagement level then engagements, flagged for decision makers.
- **Deliberately not added:** a button to exclude closed-won companies from campaigns. `exclude_companies_from_campaigns` writes live targeting, so it stays a separate decision; the existing flow is in Top Companies.

**Fix, same day:** on the live account, campaign credit showed "company totals only". LinkedIn rejected both combined `CAMPAIGN × MEMBER_COMPANY` queries (REST and v2 statistics), so deal timing fell back to the single-pivot query. That evidently means the split is not available in one query at all, the same constraint `get_company_campaign_breakdown` works around. New `breakdown: 'touch_campaigns'`: find the campaigns that served in the range, then one `MEMBER_COMPANY` daily query per campaign (filtered with `campaigns[0]`), top 60 by impressions, 150-call / ~110 s budget. It is a separate request fired automatically after the main one, so the timeline doesn't wait on it. Company totals still drive verdicts, weeks and scores (they are complete); the per-campaign rows only drive campaign attribution, so a capped campaign list can't undercount touches.

**Account Intel table width (Nov 12).** The company table had 11 auto-sized columns, and long campaign/creative names in drill-down rows stretched the company column, so it ran far past the content area. Size and HQ now sit under the company name (website · size · HQ), the table uses `table-fixed` with set column widths (the company column takes the rest, min 900px before horizontal scroll), names truncate with a tooltip, and drill-down labels wrap.

### Nov 12, 2026 — Account Intel: matched audience filter
LinkedIn's sample scripts for the Company Intelligence API showed the `adSegments:List(...)` filter in use. `buildFilterCriteria` already supported `adSegmentIds`, but nothing in the UI set it. New `breakdown: 'segments'` lists the account's matched audiences: segments are found in campaign targeting, because Campaign Manager list uploads aren't listed by `dmpSegments` (that only returns API-created segments, which are merged in too). Names come from `adTargetingEntities?q=urns`; whether that resolves ad segment names is **unverified**, hence the `Audience <id>` fallback. A selected audience combines with the lookback only. Combining it with seniority or campaign filters is undocumented, so they clear each other rather than risk a `bad_request`. The samples also page 1,000 rows per call (we use 500), which is worth testing; they have mislabelled CSV columns, so don't reuse their output.

### Nov 16, 2026 — Account momentum, weekly-report accounts, campaign scorecard

Company Intelligence was only read by its own three tabs; nothing agency-facing or optimization-side used it. Two additions:

- **Account momentum** on Account Intel: every company classified *new / warming / cooling* from 30d vs (90d − 30d), using engagement sums (levels don't subtract). The rule lives in `src/lib/accountMovers.ts` and now also drives Company Journey's badge, which used to compare 30d and 90d levels and could disagree with the list on the same company. Guards: per-metric clamp at 0 (the 30d and 90d calls aren't atomic), and a 30d company missing from 90d is *prior unknown*, not *new*.
- **Weekly report**: opt-in `accounts` block in the Claude payload, labelled 30d vs prior 60d in both the toggle and the ask message so Claude doesn't call it "this week". Company names are a second opt-in, default off, because `get_published_report` returns `raw_data` to anyone with the token. The instruction lives in the ask message, so analyze-data needed no deploy.
- **Campaign scorecard**: `fetchCampaignBreakdown` adds per-campaign spend (v2 `CAMPAIGN` pivot); the card computes cost per engaged / High+ company / qualified lead. Decision makers per campaign are impossible (audience filters exclude campaign scope). The UI hides costs on an older deploy rather than throwing, since the same breakdown feeds the per-company drill-down.
- Follow-up: momentum card got a *Paid + organic / Paid / Organic* switch. The same classifier runs on the chosen engagements and impressions only, from the raw 30d/90d runs, so switching needs no new requests.

### Nov 16, 2026 — Company audiences from momentum lists

Momentum lists can now become LinkedIn company matched audiences: a CSV download in LinkedIn's company-list template, or direct creation (`create_company_audience`). Docs check settled the route: company *streaming* needs `rw_dmp_segments` (separate Audiences program, not requested — an ungranted scope in the authorize URL fails OAuth for every user), but **CSV list upload works on `rw_ads`**, which the app has. So creation uses generateUploadUrl → upload → `COMPANY_LIST_UPLOAD` segment → attach. No JWT gate, deliberately: the dashboard has no sign-in requirement (the Prospect Finder lesson), LinkedIn enforces the non-VIEWER role, and the action is outside the product allowlist. Creating a list attaches it to nothing — targeting stays manual, as the user asked earlier for Deal influence.


### Nov 17, 2026 — LinkedIn-Version 202511 sunset

202511 sunset on 2026-11-16 and every call pinned to it started failing with `426 NONEXISTENT_VERSION` ("Requested version 20251101 is not active"); first reported from Lead Records → Fetch leads. 58 sites in `index.ts` hardcoded `'202511'` (plus one forgotten `'202501'` on the lead-form-name lookup, which had been failing silently). All now read `LINKEDIN_VERSION = Deno.env.get('LINKEDIN_API_VERSION') || '202610'`, so the next sunset is a secret change, not a code change plus deploy (same pattern as `GOOGLE_ADS_API_VERSION`). `AD_LIBRARY_VERSION` → 202610. Modules that already used 202610 (Account Intel, creatives, audiences) keep their own constants. 202610 sunsets ~Oct 2027.

### Nov 17, 2026 — Scorecard by objective and activity

The scorecard now groups campaigns by objective and *activity* (thought leadership, CTV, message ads, document, video, carousel…). `selectBreakdownCampaigns` passes LinkedIn's campaign `format` and `type` through, plus a `ctv` flag taken from any true top-level campaign field naming television/CTV — there's no documented CTV field to rely on, and Pipelight was down so real campaign objects couldn't be checked; confirm on a live CTV campaign. Precedence: specific formats (message ads, CTV) beat names, names beat generic formats (a `TL` campaign on `STANDARD_UPDATE` is thought leadership), then the humanised format. Thought leadership is name-only: what makes an ad TL is the post author, and posts are partner-gated for this app. Name tokens use letter/digit boundaries, not `\b`, because `\b` treats `_` as a word character and `TLA_Retargeting` didn't match. Group subtotals count distinct companies, so cost per engaged company for a group isn't deflated by companies several campaigns reached.

Follow-up, same day: groups now collapse to one aggregate row (click to expand, or *Show campaigns*); *Ad type* grouping from LinkedIn's format alone, so it can disagree with *Activity* on purpose (a `TL` campaign is Activity = Thought leadership, Ad type = Single image / document); and a **Seniority** view. Company Intelligence can't combine a campaign filter with seniority, so seniority comes from Ad Analytics `MEMBER_SENIORITY` per campaign (`breakdown: 'campaign_seniority'`) — members, not companies. It lives in the scorecard's own state because the campaign breakdown cache has one slot and routing it through `loadBreakdown` would blank the scorecard. `invoke`'s stale-deploy check now looks for `bySeniority` on that breakdown instead of `byCompany`. The privacy threshold applies per campaign × seniority, so shares are of the reported rows only, and the footnote says so.

### Nov 17, 2026 — Deal influence: paid vs organic vs both

Asked why *Company by company* and the results table below list different companies. Same matched set; they differ in (1) companies with no readable deal date are hidden above, (2) the table's *Influenced* is any paid impression in the page's date range, before or after the deal, sorted by spend, whereas above ranks by an influence score counted only before each deal (paid from daily Ad Analytics, 26 weeks), top 40. So a company can be *Influenced* below and *Only after deal* above. Now explained in a note on the section.

Added *Influenced by: Paid + organic / Paid / Organic / None* with a filter. Organic used to be Account Intel's 365d total, not tied to the deal, so "organic" could be entirely after the deal. Now the six nested windows are differenced into age bands relative to the load date; a band counts as before the deal only if it is wholly older than the deal, and the band holding the deal date is reported separately rather than guessed. No backend change: `breakdown: 'windows'` already existed for Company Journey. The organic KPI is now "organic before deal".

### Nov 22, 2026 — Security lockdown (Lovable Security view)

Fixed the findings in Lovable's Security view. The serious one: `mcp_api_keys` had `USING (true)` for SELECT and ALL, and the anon key is committed in this public repo, so anyone could list every stored LinkedIn token. Closing it without breaking the legacy MCP server meant ordering it: the legacy server first gets `lookup_mcp_token(p_api_key)` (a SECURITY DEFINER RPC that only answers for an exact key) with a fallback to the old select, and is confirmed live via `/health` → `tokenLookup: "rpc"`; `ConnectClaude` switches from a direct browser upsert to `sync_mcp_token`; then the migration drops the policies and revokes anon/authenticated grants. `title_metadata_cache`, `title_function_map` and `linkedin_company_cache` lose all client policies and grants (any signed-up user could rewrite them; sign-up is open). Only the edge function touches them, with the service role, and the two `linkedin_company_cache` writes that used the caller's JWT now use the service client. Trigger functions lose EXECUTE for anon/authenticated (triggers don't check it); `has_role` keeps it for signed-in users because RLS evaluates it as them; `get_published_report` stays public on purpose (shared report links). Leaked-password protection (HIBP) switched on in auth settings.

### Nov 22, 2026 — Forms & Leads: per-form lead records 500

Clicking a form in Forms & Leads → Lead Records returned `LinkedIn API error: 500`. `get_lead_form_responses` passed the UI's plain `urn:li:leadGenForm:<id>` as `versionedLeadGenFormUrn`, which LinkedIn expects as `urn:li:versionedLeadGenForm:(urn:li:leadGenForm:<id>,<version>)`; even correct, it would only return one version's leads. Now with `formUrn` the action pages through the account's leads (100 per page, up to 30 pages) and keeps those whose form ID matches, any version; `offset`/`total`/`hasMore` apply to the matches. The unfiltered Lead Records tab is unchanged. Not reproduced live first (Pipelight MCP was down).

Follow-up, same day: the per-form list loaded but Name / Company / Email were blank. Lead Records showed data only because it also renders the form's question columns (`customAnswers`); Forms & Leads showed just the three core columns. Lead answers often carry no `predefinedField`, so nothing was mapped to them, and LinkedIn's `COMPANY_NAME` / `WORK_EMAIL` were never read even when present. Now the field comes from the answer, else the form question's `predefinedField`, else the question label (email / first name / last name / company); `COMPANY_NAME` and `WORK_EMAIL` count. Every answer except name, email and company also stays a question column, so standard fields like job title show in both tabs. Forms & Leads now shows the question columns and campaign name, and exports them. Not verified on live data (Pipelight down).

### Nov 22, 2026 — Lead ad journey: company-only numbers

The row expansion in Forms & Leads → Lead Records ("ad journey": the lead's company's paid activity in the 90 days before submission) was mostly not about the company. The campaign table was a plain account-wide `pivot=CAMPAIGN` query, so it listed every campaign with account totals; the top-line totals used `memberCompanies[0]=` on a `MEMBER_COMPANY` query, a filter Ad Analytics doesn't have (see `collectDaily`), so they were most likely account-wide too. Now `get_lead_company_journey` resolves the org as before, then calls `fetchCompanyTouches` (the CAMPAIGN × MEMBER_COMPANY daily rows Deal Influence uses) for the window and keeps only that org's rows: totals and the per-campaign table are the company's own. Returns `campaignSplit` (false when only the single-pivot fallback worked: totals without campaigns) and `error` for partial or failed loads, both shown on the panel. Because each journey now scans account-wide daily analytics, journeys no longer auto-load for every row; they load on expand / Load. The journey cache is keyed by company and submission day, since the window ends at the submission. Org matching (company text → LinkedIn org) is unchanged and still a guess. Not verified live (Pipelight down).

Follow-up, same day: journeys came back either "Could not match … to a LinkedIn organization" or "No campaign activity found". The org was still resolved by name through the cache, `organizationsLookup?q=vanityName` (on a slug of the typed name) and `organizations?q=search`, which often found nothing, or found a different page than the one in the analytics, so the company's touch rows were empty. Now `resolveLeadOrg` (account-intel) matches the lead against the orgs the account's ads reached in the journey window (the same engaged-orgs route as `resolveOrgId` / Company Journey), by work-email domain against the org's website (free-mail domains ignored) and by company name. `resolveOrgId` gained two looser last tiers, used by Company Journey too: website subdomain match and name match ignoring legal suffixes (Inc, Ltd, GmbH…), and now returns the matched name. A lead with only an email can now be journeyed. No match now means the company isn't among those the ads reached in the window, and the panel says that.

### Nov 22, 2026 — Legacy MCP: "Server not initialized" after restarts

Claude's MCP connector kept failing with `HTTP 400 … Bad Request: Server not initialized (-32000)`, even after reconnecting. The legacy server holds MCP sessions in an in-memory map, and Railway restarts it on every push to `main` (several that day). Claude kept sending its old `mcp-session-id`; the server didn't know it, fell through to creating a fresh session transport, and handed it a `tools/call` before any `initialize`, which the SDK rejects with exactly that error. Now a POST that isn't an `initialize` and has no live session is served by a stateless transport (`sessionIdGenerator: undefined`) built for that request, and a GET on an unknown session returns 404 so clients re-initialize. Live sessions and fresh initializes behave as before. Tested locally: a `tools/list` with a dead session id returns the tools; `initialize` still issues a session id. `/health` → `staleSessions: "stateless"` confirms the Railway deploy.

### Nov 22, 2026 — Activity Overlap report

New Analytics tab, built from a spec: which companies saw which activity types (thought leadership, brand, retargeting, InMail…), and an asymmetric overlap matrix (of the companies that saw A, the share that also saw B). Frontend-only: `get_campaigns`, `get_company_campaign_breakdown`, `get_company_demographic` and `get_analytics` already did what it needs. Kept separate from the frozen *Activity Report* tab. Campaigns whose run schedule lies wholly outside the window are not queried (the spec ruled out filtering by `get_campaign_analytics`, which ignores dates; the campaign's own schedule is safe).

Checked against live data first (monday service, 90 days), which changed three things in the spec. (1) LinkedIn returns no company × campaign row under 3 impressions (17,851 rows, minimum 3), so the spec's 1 / 3 / 10 min-touches toggle would show identical results at 1 and 3; it is Any / 5+ / 10+. (2) The spec expected company touches to be 75–90% of account impressions; this account came out at 16% (152k of 968k), being mostly CTV and broad brand video, which LinkedIn can't attribute to companies. The coverage check reports the ratio and explains a low one rather than calling it an error. Company Intelligence attributes ~2.3× more impressions to companies on the same account (346k), so this report describes the identifiable part only. The top company matched Company Intelligence within 0.3% (319 vs 320), and the same campaign returned 232 companies over 7 days vs 952 over 90, so the date range is applied. (3) When one type dominates, its "only this" share restates the single-activity share ("95% saw one activity, and 95% of Brand saw nothing else"), so the largest type is left out of that headline candidate.

Deviations from the spec's design: app tokens and fonts (indigo primary, DM Sans / Space Grotesk / Bricolage) instead of the orange/lime "Pipelight light" palette and Inter; 8 validated chart colours, not 10; light theme only, since the dashboard has no dark tokens. The by-type table is a CSS grid rather than a `<table>`: a full-width drill-down row needs `colSpan`, and with columns hidden on narrow screens a fixed-layout table invents phantom columns that squeezed the activity names to nothing. `src/**/*.test.ts` is excluded from `tsconfig.app.json` so `bun:test` imports don't break the type gate; run the tests with `npx bun test src/lib/activityOverlap.test.ts`.

### Nov 22, 2026 — Activity Overlap: faster loading

The report spent almost all its time on per-campaign company queries, run one batch of 25 after another, for every campaign the schedule filter let through, including ones that never delivered. Now one `get_campaign_report` call (campaign pivot, same dates) runs alongside `get_campaigns`, and only campaigns with impressions or clicks are queried. On the monday account over 90 days that is 19 campaigns. Its summed impressions replace the separate `get_analytics` call for the coverage check. The report treats LinkedIn analytics errors as zeros, so an empty result falls back to the schedule filter rather than producing an empty report. Batches run two at a time with one retry each, and company names load alongside the scan instead of after it. The KPI tile and empty state now say what a touch is (one ad impression to someone at the company).

Follow-up the same day: every company showed as "Unresolved". Names weren't failing; they were slow. Each `get_company_demographic` call resolves its slice through LinkedIn's org lookup 50 IDs at a time, sequentially, so a 2,500-company slice ran for a long time, and the page fetched four of them one after another (monday, 90 days: 9,852 companies; the first slice resolved 2,436 of 2,500). Until then every row read "Unresolved (id)" and the only hint was a small spinner in the lookup card. Names now load in slices of 500, three at a time, with one retry each; rows read "Loading… (id)" while that runs, and a status line at the top shows batches done.

### Nov 30, 2026 — Activity Overlap: polish pass

A design pass with the unslop checklist, rendered against mock data first. No slop in the heavy sense (no gradients, glows or emoji); the problems were accent overuse and weight. Kept the brand: indigo stays the one accent, but now only on the "only this" bars, the matrix heat and the "Saw 1 activity" figure (the KPI tile was a solid indigo fill). Headline and KPI figures went from 700 to 500, matrix cells no longer switch to semibold above 50%, and every 11px label is 12px. Company lookup rows lost their bordered pills: each row is name and meta, the same mix bar as Top 15, then a muted "Brand 314 · CTV 104" list. The toolbar stays top-right and the headline wraps beside it.
