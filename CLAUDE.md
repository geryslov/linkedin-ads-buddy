# CLAUDE.md

LinkedIn Ads Manager dashboard — React + Vite frontend, Supabase edge function backend, and an MCP server for Claude integration.

Companion docs: [FEATURES.md](FEATURES.md) — what exists and where. [HISTORY.md](HISTORY.md) — how it got built.

**At session start, read [FEATURES.md](FEATURES.md) and [HISTORY.md](HISTORY.md) before making changes** — they are the source of truth for current state and past decisions. A SessionStart hook ([.claude/hooks/load-docs.sh](.claude/hooks/load-docs.sh)) inlines FEATURES.md automatically, but read HISTORY.md when you need background.

Both are kept current by a Stop hook ([.claude/hooks/docs-freshness.sh](.claude/hooks/docs-freshness.sh)): if `src/`, `supabase/`, or `mcp-server/` changed in a session and neither doc was touched, it blocks once and asks for an update. Update them in the same session as the code — don't let them drift.

## Stack

- Frontend: React + Vite + TypeScript + Tailwind + shadcn/ui
- Backend: Supabase (Postgres, Auth, Edge Functions)
- MCP server: Node + Express, hosted on Railway
- Package manager: bun

## Deployment matrix

| Piece | Path | Auto-deploy? |
|---|---|---|
| Frontend | `src/` | Yes — Lovable on push to `main` |
| MCP server (legacy) | `mcp-server/` → `npm run start:remote` | Yes — Railway on push to `main` |
| MCP server (product) | `mcp-server/` → `npm run start:product` | **Service does not exist yet** — create it |
| Product site | separate repo `geryslov/ads-manager-hub-2bd81d31` | Lovable |
| Edge functions | `supabase/functions/**` | Workflow exists but is **currently failing** — manual, or ask Lovable |
| DB migrations | `supabase/migrations/` | **No — manual via SQL Editor** |
| Product auth fn + schema | separate repo, function `mcp-auth` | its own `scripts/setup.py` |

Both MCP servers build from the same `mcp-server/` folder and differ only in start command and env
vars — two Railway services, one source tree, no fork.

[deploy-functions.yml](.github/workflows/deploy-functions.yml) triggers on push to `main` touching `supabase/functions/**` (plus `workflow_dispatch`) and deploys `linkedin-api` then `analyze-data`. **It has failed on every run since at least 2026-06-29**, dying at the "Deploy linkedin-api function" step. The long-standing guess was a missing or expired `SUPABASE_ACCESS_TOKEN`. **Revised 2026-08-05: the signature matches an *under-privileged* token, not an expired one** — a restricted Supabase token authenticates, returns `[]` from `/v1/projects`, and 403s on deploy. Reproduced by hand. Replace the repo secret with an **unrestricted** personal access token.

Until that secret is fixed, pushing to `main` does NOT deploy your edge function changes. Verify at https://github.com/geryslov/linkedin-ads-buddy/actions after any push, or deploy manually:
```bash
SUPABASE_ACCESS_TOKEN=<token> npx supabase functions deploy linkedin-api --project-ref bxoxefmenvlxiubynuay
```
Token from https://supabase.com/dashboard/account/tokens. It must be **unrestricted** — a scoped
token authenticates fine but returns `[]` from `/v1/projects` and 403s on deploy. That is the most
likely cause of the CI failure too, and it is easy to misread as "expired".

**Or ask Lovable to deploy it** — it owns the Supabase connection, so it needs no `sbp_` token and
routes around the broken secret entirely. This worked for `linkedin-api` on 2026-10-21. Be explicit
that it is a deploy and *not* a code change: this file is ~17.6k lines and an agent pointed at it
will otherwise "improve" it. Say deploy-only, leave `supabase/config.toml` alone (`verify_jwt =
false` is load-bearing for every dashboard call), and don't touch `analyze-data`. Then verify
yourself — a POST with the anon key should return the action's own error, not `Unknown action`.

**The standalone product does not live here.** Its edge function (`mcp-auth`), its migrations
(`mcp_keys`, `resolve_mcp_key`) and its setup script are in `geryslov/ads-manager-hub-2bd81d31`.
Run `python3 scripts/setup.py` **from that repo**, not this one. Both deploy to the same Supabase
project, so `profiles` / `user_roles` / `has_role()` are shared — but this function is the shared
LinkedIn *reporting* surface only, and the product's auth must not be duplicated into it.

Idempotent. Everything it cannot do (Railway service, Lovable env vars, LinkedIn redirect URLs) it
prints at the end.

## Key directories

```
src/
  hooks/useLinkedInAuth.ts        # LinkedIn OAuth + MCP token sync
  hooks/useCreativeReporting.ts   # Creative Gallery data hook
  hooks/useBulkCreativeCopy.ts    # Bulk Editing data + copy hook
  components/dashboard/
    ConnectClaude.tsx             # MCP setup modal
    CreativeGallery.tsx           # Creatives tab UI
    CreativeThumbnail.tsx         # Reusable thumbnail
    BulkCreativeCopy.tsx          # Bulk Editing → Add Ads to Campaigns
    CampaignTargetingEditor.tsx   # Bulk Editing → Campaign Editor
  pages/Dashboard.tsx             # Tab routing

mcp-server/
  src/server.ts                   # LEGACY entrypoint — do not modify
  src/server-product.ts           # PRODUCT entrypoint — multi-tenant, RPC resolver
  src/index.ts                    # stdio entrypoint — do not modify
  src/tools.ts                    # createLinkedInAdsServer() — shared by all three
  railway.toml

supabase/
  functions/linkedin-api/index.ts # All LinkedIn API actions (67) — reporting only
  migrations/                     # Schema — mcp_api_keys (legacy)
```

The product's own pieces live in `geryslov/ads-manager-hub-2bd81d31`:
`supabase/functions/mcp-auth/` (sign-in + key lifecycle), `supabase/migrations/` (`mcp_keys`,
`resolve_mcp_key`), `scripts/setup.py`.

## MCP server

- Production URL: `https://linkedin-ads-buddy-production.up.railway.app/mcp`
- OAuth Client ID (users type manually in Claude web): `linkedin-ads-buddy`
- **Connector icon:** the servers serve the Pipelight logo ([logo.ts](mcp-server/src/logo.ts)) at `/logo.png`, `/favicon.ico` and in `serverInfo.icons`, but Claude ignores all three for this connector and shows **Railway's train icon**, taken from the `*.up.railway.app` host. Don't iterate on the served logo to fix it; the fix is a custom domain (`mcp.<domain>`, Railway → Networking → Custom Domain + CNAME) on a domain whose root site has the Pipelight favicon. OAuth URLs come from the request host (`getBaseUrl`), so the move needs no server change, only the URL in [ConnectClaude](src/components/dashboard/ConnectClaude.tsx) and these docs
- Auth model: user pastes their MCP API key UUID on the OAuth page → server resolves UUID → fresh LinkedIn token from `mcp_api_keys` table on every call
- `call_linkedin_action` here is **unrestricted** — it reaches all 71 edge actions, as it always has (except the platform-only writes, which 401 from MCP by construction — see Bulk Editing). The allowlist (`PASSTHROUGH_READ` / `PASSTHROUGH_WRITE` in `mcp-server/src/tools.ts`) applies only in `mode: "product"`, so the legacy server is unchanged. When extending the product allowlist, keep it an allowlist — a blocklist silently reopens every time someone adds a `case` to the edge switch.

## Token flow

**Legacy (old dashboard, still live):**
1. User logs into LinkedIn Ads Buddy → LinkedIn OAuth token stored in `localStorage`
2. `syncMcpToken()` calls edge action `sync_mcp_token` → upserts `{api_key: UUID, linkedin_token}` into `mcp_api_keys` (service role bypasses RLS)
3. Claude sends MCP request with UUID → server resolves it → calls edge function → LinkedIn API

Do NOT try direct browser upsert to `mcp_api_keys` — always sync via the edge function.
`ConnectClaude.tsx` now syncs through `sync_mcp_token` too (anon has no grants on the table).

**New (standalone MCP product):** a **separate Railway service** running a **separate entrypoint**
against a **separate table**. The key carries a `user_id`; resolution goes through
`resolve_mcp_key()`, re-checked every 60s so revocation lands on live sessions.

Sign-in does **not** use Supabase's `linkedin_oidc` provider — that needs a dashboard toggle whose
credentials already exist as edge secrets, and it was a persistent source of
`provider is not enabled`. Instead `linkedin_signin` exchanges the code, reads `/v2/userinfo`,
finds-or-creates the Supabase user, stores the ads token, and returns a one-time `hashed_token`
from `generateLink` that the browser redeems with `verifyOtp`. The LinkedIn token never reaches
the client.

⚠️ **That action is not in this function.** `linkedin_signin`, `connect_linkedin`, `link_mcp_key`
and `revoke_mcp_key` live in the product repo's `mcp-auth` function
(`geryslov/ads-manager-hub-2bd81d31`). Do not re-add them here — this file is the shared reporting
surface, and duplicating auth into it is how the two systems start to drift.

## Two MCP servers — keep them separate

| | Legacy | Product |
|---|---|---|
| Entrypoint | `src/server.ts` | `src/server-product.ts` |
| Start | `npm run start:remote` | `npm run start:product` |
| Table | `mcp_api_keys` | `mcp_keys` |
| Resolution | `lookup_mcp_token()` RPC (falls back to the old select) | `resolve_mcp_key()` RPC, fail-closed |
| Key lifecycle | none — possessing the UUID is the auth | owner-scoped, revocable, expiry-aware |
| Passthrough | unrestricted | allowlist-gated |
| Railway service | existing | new |

**Keep the legacy server's behaviour unchanged.** It is the user's own working integration. The one
change since the original (2026-11-22) is how it reads a key's token: `lookupLinkedInToken` calls the
`lookup_mcp_token(p_api_key)` RPC, falling back to the old table select if the RPC is missing; `/health`
reports `tokenLookup: "rpc"` so the Railway deploy can be confirmed. Second change (same day): a POST
carrying an unknown `mcp-session-id` that isn't an `initialize` is answered **statelessly** instead of
400 "Server not initialized". Sessions are in memory and Railway restarts on every push to `main`, so
Claude kept a dead session id and every call failed until it happened to re-initialize. A GET with an
unknown session gets 404 (the spec's "re-initialize" signal). `/health` reports `staleSessions:
"stateless"`. `src/index.ts` (stdio) is
untouched. Everything new in `tools.ts` is behind `mode: "product"` and **defaults to `"legacy"`** — do
not flip that default. If you need new behaviour, add an option that defaults to off.

The two share only the 16 tool definitions, which is the point: fixes land in both, and there is no
fork to drift. (`/Users/gery/linkedin-ads-mcp` is what a fork looks like after six months — stale,
no remote, predates OAuth entirely. Don't create another.)

`sync_mcp_token` stays — the old dashboard depends on it. It is service-role with **zero caller
auth**, so anyone can overwrite any key's token; it is blocked from the product passthrough.

**`mcp_api_keys` has no anon/authenticated access** ([20261117170000_security_lockdown.sql](supabase/migrations/20261117170000_security_lockdown.sql)).
Until 2026-11-22 it was anon-readable (`USING (true)`), and the anon key is committed in this public
repo, so every stored LinkedIn token was listable. Reads go through `lookup_mcp_token()` (exact key
only), writes through `sync_mcp_token`. Never re-add a table policy or grant for anon. `mcp_keys` was
locked down from creation.

Env vars for the product server: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_MCP_JWT` (the
`{"role":"mcp_server"}` JWT — **required**, no useful default), `SETUP_URL`, `OAUTH_CLIENT_ID`,
`PUBLIC_URL`, `PORT`. The legacy server reads only `PORT`, as before.

## Google Ads

Two layers, one credential path.

**Dashboard (existing).** Budget Pacing pulls live Google spend per client. Each LinkedIn ad account
is linked to a Google customer in `account_google_links` via
[GoogleAccountLinkPicker](src/components/dashboard/GoogleAccountLinkPicker.tsx); `account_budgets`
carries `google_budget_amount` / `google_spend`. Actions: `list_google_ads_accounts`,
`get_google_ads_links`, `save_google_ads_link`, `get_google_spend`.

**MCP (new).** Ten read-only tools so Claude can read Google Ads the way it reads LinkedIn —
campaigns, ad groups, ads, **ad copy**, keywords, search terms, **change history**, plus a raw GAQL
escape hatch. Tool
definitions in [google-tools.ts](mcp-server/src/google-tools.ts); they wrap read actions in
`linkedin-api` and reuse `tools.ts`'s own `callEdge`, so there is one transport path, not two.

### No second Google credential

Everything goes through the **Lovable connector gateway**:

```
GOOGLE_ADS_GATEWAY = https://connector-gateway.lovable.dev/google_ads
auth: Authorization: Bearer ${LOVABLE_API_KEY} + X-Connection-Api-Key: ${GOOGLE_ADS_API_KEY}
```

So there is **no developer token, no Google Cloud OAuth client, and no refresh token** in this
codebase — Lovable's connector owns all of that. Don't add a parallel OAuth path without deciding to
migrate off the gateway first; `googleAdsSearch()` is the single entry point and every action reuses
it.

⚠️ **`GOOGLE_ADS_API_KEY` is the Lovable *connection* key, not a Google Ads developer token.** The
name invites that mistake. Putting a developer token there breaks gateway auth and presents as an
unrelated outage.

### The MCP tools are opt-in and legacy-only

`ServerOptions.enableGoogleAds` **defaults to false**; `server.ts` sets it from
`GOOGLE_ADS_MCP_TOOLS=1` on the Railway service. Unset, the server advertises the same 17 tools it
always has (verified: 17 → 26 with the flag, none removed; 27 since change history). `GET /health` reports
`googleAdsTools: "on" | "off"`.

🔴 **They are blocked in `mode: "product"` even with the flag set**, and that is not a style choice:
the gateway connection is **account-wide, not per-user**, so in the multi-tenant server every tenant
would be reading one shared Google account. `tools.ts` enforces `enableGoogleAds && !productMode`;
the Google actions are also absent from `PASSTHROUGH_READ`, so `call_linkedin_action` cannot reach
them in product mode either. Keep both.

### 🔴 `get_google_ads_links` / `get_google_spend` leak across users

Both scope to the caller only `if (ownerId)` — and `supabaseClient` is the **service role**, which
bypasses RLS:

```js
const ownerForLinks = await resolveOwnerId(req);
if (ownerForLinks) linkQuery = linkQuery.eq('user_id', ownerForLinks);  // ← skipped when null
```

`resolveOwnerId` returns null whenever no user JWT is present. `linkedin-api` is `verify_jwt = false`
and the anon key is committed to this **public** repo, so an unauthenticated caller can read **every
user's** Google customer IDs and names. `getGoogleLinks()` has the same shape, so `get_google_spend`
and budget pacing share it.

Not yet fixed, because failing closed would regress the LinkedIn-only-session path the code
deliberately allows (`resolveOwnerId`'s own comment says owner "may be null"). Deciding that is a
product call. In the meantime neither action is exposed as an MCP tool or allowlisted — Claude gets
customer IDs from `list_google_ads_accounts`, which is scoped by the connected Google account rather
than by table row.

### Two guards worth knowing

**`googleAdsSearch()` rejects a missing customer id.** It used to interpolate whatever it was given,
so a missing or malformed value became `customers//googleAds:searchStream` and returned an opaque
gateway error. Now it strips to digits and throws if nothing remains. This covers the dashboard
callers too, not just the MCP ones.

**`get_google_keywords` degrades rather than fails.** `metrics.search_impression_share` could not be
verified as selectable on `keyword_view` — Google's field reference renders client-side, so it is not
checkable without a live call. If Google rejects the field, the action retries without it and the
response carries `impressionShareAvailable: false`. The retry fires only on a field-selection
complaint; a bad customer id, an auth failure or a sunset version surfaces as itself. **Live
2026-12-20: the field is fine** (`impressionShareAvailable: true`, Hyro), so the retry is dead code
kept as a guard. Keywords are filtered to `metrics.impressions > 0` and capped by `limit` (default
500): an old account returned all 1,702 keywords it ever had, ~750k characters in one call.

### Verified live (2026-12-20)

The gateway connection reaches the **Gery Slov MCC (`2439341070`)**, which manages 32 of the 35
client accounts `list_google_ads_accounts` returns (Onebeat and WINN.AI moved under it the same
day). The other three (`8355642434`, `8394577790` "Old - Do not use - Datafy", `1262914458` SOSA) are
granted to the connected Google login directly, so they act as their own login customer. Account list, campaign
report, keywords, search terms, ad copy and raw GAQL all answered on v25 through the legacy
`call_linkedin_action` passthrough. `get_google_campaigns` did **not**: v25 rejects
`campaign.start_date` / `end_date` (`UNRECOGNIZED_FIELD`); it now selects `start_date_time` /
`end_date_time` and returns the date part. When bumping `GOOGLE_ADS_API_VERSION`, run every Google
action once: a renamed field fails the whole query, not just its column. The ad group and ad
reports have still not run live.

Also checked through raw GAQL: quality score (`ad_group_criterion.quality_info.*`), device and
geographic splits, conversion actions all work. 🔴 **Auction insights do not**: Google answers
`METRIC_ACCESS_DENIED` for `metrics.auction_insight_*` — the gateway's developer token lacks that
access. Not fixable in code; don't build a tool on it.

**`get_google_change_history`** reads `change_event`: time, user email, client (web UI / API),
resource type, operation, campaign / ad group, and the old and new value of each changed field
(picked out of `old_resource` / `new_resource` by the `changed_fields` paths). Google keeps ~30 days
and rejects older ranges, and the query needs a `LIMIT` (≤ 10,000), so the start is clamped to 29
days back (with a `note`) and `limit` defaults to 200. Default range 7 days. Filters: `campaignIds`,
`resourceTypes`. Money fields stay in micros.

Also live: time splits (`segments.hour`, `segments.day_of_week` on `customer`) and placements
(`group_placement_view` = channels / sites / apps, `detail_placement_view` = individual videos).
Placement rows are per ad group, so one channel repeats. **`google_ads_search` pushes its `limit`
into the GAQL** when the query has none: it used to fetch everything and slice afterwards, and a
30-day placement view on monday's YouTube account hit `WORKER_RESOURCE_LIMIT` with `limit: 4`.
`metrics.video_views` is unrecognized on v25.

The campaign report returns every campaign, including paused and removed ones with zero metrics
(Hyro: 52 rows, 3 spending). Fine for budget context, noisy for analysis.

### API version — pinned versions are a time bomb

```js
const GOOGLE_ADS_API_VERSION = Deno.env.get('GOOGLE_ADS_API_VERSION') || 'v25';
```

Google retires each major version ~12 months after release and keeps ~four alive. This was hardcoded
to `v22`, which sunset **2026-10-07** — a sunset version doesn't degrade, every call errors, which
would have taken Google spend to zero silently. Now env-overridable: the next sunset is a secret
change, not a code change plus an edge deploy. If the gateway lags a version, set
`GOOGLE_ADS_API_VERSION=v24`.

## Prospect Finder (MoltSets)

Turns campaign demographics into named people. Sidebar group **Prospecting** →
[ProspectFinder.tsx](src/components/dashboard/ProspectFinder.tsx) +
[useProspectFinder.ts](src/hooks/useProspectFinder.ts); edge actions `find_prospects` and
`moltsets_status`. All MoltSets traffic goes through `moltsetsCall()` — one credential, one entry
point, like `googleAdsSearch()`.

Needs `MOLTSETS_API_KEY` as a Supabase edge secret on `linkedin-api`. Without it the audience panels
still load (that is plain LinkedIn data) and the people search shows a setup banner.

⚠️ **LinkedIn aggregates each demographic pivot independently.** There is no company × title
cross-tab and no member-level data, so results are people who *match* the engaged audience's
profile — not who saw or clicked the ad. The UI states this; keep it that way.

Verified against the live API 2026-10-21 — `get_account` and `search_people` both answer the exact
request shapes `find_prospects` sends. Non-obvious behaviours, all encoded in the code:
- **A miss is HTTP 200 with `status: "not_found"`** — read the field, not the status code, or quota
  errors silently become "no results".
- **A missing `User-Agent` header is a 403**, which reads exactly like a bad key.
- **Search concurrency is plan-dependent** (3 on Free/$27, 8 on top plans) and over-limit returns
  `429 search_concurrency_exceeded`, not a queue. `MOLTSETS_CONCURRENCY = 3` is the only safe value;
  25 companies per run.
- 🔴 **`limit` is silently CLAMPED, not rejected.** A trial/free key reports
  `search_trial.max_per_call: 5` and returns 5 rows for `limit: 6` with HTTP 200 and no error. The
  UI reads that cap from `moltsets_status` and only offers values at or under it — a dropdown
  offering 25 on a 5-row plan is a lie, not a bug in the API.
- 🔴 **`metadata.fair_use` is not what every plan returns.** A free/trial key carries
  `tokens_remaining` plus a `search_trial` block and *no* `fair_use` at all; paid keys carry
  `fair_use`. `moltsetsBudget()` normalizes whichever is present, so never read `fair_use` directly —
  on a trial key it is `undefined` and the remaining-rows figure silently disappears.

**Two separate budgets, and the row one is small.** `token_balance` is consumed per call;
`search_trial.results_remaining` is consumed per *returned row* and starts at 100 on the free plan.
25 companies × 5 rows is 125 rows — more than a whole trial in one click. The UI shows rows
remaining and warns before a run exceeds it.

Company matching prefers `company_domain`, resolved from `localizedWebsite` via
`organizationsLookup`, because a bare company name matches the wrong "Acme" too often. Name-matched
rows are labelled as such in the results.

**LinkedIn profiles only, on purpose.** `search_people` returns `business_email` for free in the same
payload and `find_prospects` drops it. Emails (`linkedin_to_best_email`) and carrier-verified mobiles
(`linkedin_to_mobile_phone`, ~$0.15/token) are separate billed endpoints and a privacy decision —
adding them is a product call, not a wider SELECT.

Both actions are **platform-only**: they require a user JWT, so MCP's anon key 401s them by
construction (same gate as `bulk_copy_creatives`). That keeps per-record spend behind the dashboard.

🔴 **Platform-only means signed-in, and this dashboard does not require that.** `/dashboard` has no
route guard; its real credential is the LinkedIn token in `localStorage`. So for a LinkedIn-only
session both Prospect Finder actions 401 — the gate is working, the feature is simply unreachable.
Modelling the gate on `bulk_copy_creatives` without checking what the dashboard guarantees is the
mistake; "MCP cannot reach it" was verified and "the dashboard can" was not. The UI now detects a
missing session and says to sign in, rather than reporting it as a MoltSets failure. Removing the
gate is **not** the fix: legacy `call_linkedin_action` is unrestricted, so an MCP key could then
spend MoltSets credits through the public anon key.

⚠️ **A platform-only action cannot be probed from a mount effect.** `moltsets_status` ran in
`useEffect` on mount, which beats the Supabase session's hydration from storage — supabase-js then
sends the anon key, the gate 401s correctly, and the status sticks because nothing re-probes.
`bulk_copy_creatives` never showed this because a click is always late enough. `checkStatus` now
waits for `getSession()` and re-probes on `onAuthStateChange`. Any *thrown* error from that probe is
flagged `callFailed`, because only a 200 carrying `connected: false` is the action's own report
about the key — a 401 or a stale-deploy 400 says nothing about it, and advising a key change on
those sends people to fix something that is already right.

## LinkedIn OAuth scopes

Two **mutually exclusive** scope sets, one per product — served by two different functions:

```
this app    linkedin-api → get_auth_url
            r_liteprofile r_ads r_ads_reporting rw_ads w_member_social r_marketing_leadgen_automation

MCP product mcp-auth → get_auth_url   (in geryslov/ads-manager-hub-2bd81d31)
            openid profile email r_ads r_ads_reporting rw_ads r_marketing_leadgen_automation
```

They can't be merged: `r_liteprofile` is deprecated and ungrantable for apps created after Aug 2023,
and requesting it alongside `openid` returns `unauthorized_scope_error`. This app keeps
`r_liteprofile` because `get_profile` calls `/v2/me`, which requires it. That incompatibility is
*why* the product has its own authorize call rather than a flag on this one — OIDC callers read
identity from `/v2/userinfo` instead.

Bump `REQUIRED_SCOPE_VERSION` in [src/hooks/useLinkedInAuth.ts](src/hooks/useLinkedInAuth.ts) when scopes change — forces existing users to re-auth.

## Client-accessible weekly reports

Agency-facing feature: generate a Claude-written narrative report for a client's week, publish it to a shareable public URL.

- **Table**: `published_reports` — see [migration](supabase/migrations/20260705130557_34183441-072a-4dde-b818-8b93628e8cb2.sql). RLS: owners manage own rows via `auth.uid() = user_id`. No `to anon` policy.
- **Public read**: `SECURITY DEFINER` RPC `get_published_report(token)` — returns at most one non-revoked row by exact-token lookup. `grant execute` to `anon` + `authenticated`. Anon cannot query the table directly.
- **Edge function actions** (in `linkedin-api/index.ts`): `publish_weekly_report`, `list_published_reports`, `revoke_published_report`. All three verify the caller's JWT via `supabaseClient.auth.getUser()` before touching the table.
- **Claude prompt**: new `client_weekly_report` reportType in `analyze-data/index.ts` — 400-600 word markdown narrative with fixed section structure (TL;DR, What Happened, What's Working, What's Not, Actions, Looking Ahead). Uses `MODEL_BY_REPORT_TYPE` override for a newer Sonnet than the other digest modes.
- **UI flow**: [WeeklyReport.tsx](src/components/dashboard/WeeklyReport.tsx) has a "Publish for client" button that opens [GenerateClientReportDialog](src/components/dashboard/GenerateClientReportDialog.tsx). Dialog: preview → stream from Claude → edit textarea + live preview → publish. "Past reports" tab lists prior publishes with Copy/Revoke.
- **Public route**: `/report/:token` → [src/pages/PublishedReport.tsx](src/pages/PublishedReport.tsx) → [PublishedReportView](src/components/dashboard/PublishedReportView.tsx). No auth. Renders KPI cards + markdown narrative.
- **Data path**: platform assembles data via [`useWeeklyReport`](src/hooks/useWeeklyReport.ts) hook, then hands compact payload to Claude via [serializeReportForClaude](src/lib/serializeReportForClaude.ts). No agentic tool loop — single Claude API call.

## Bulk Editing

Sidebar group with two tools. Both are **platform-only writes** (JWT + can_write gated, so they 401 from MCP by construction — the same pattern as `probe_creative_create`).

- **Add Ads to Campaigns** — [BulkCreativeCopy.tsx](src/components/dashboard/BulkCreativeCopy.tsx) + [useBulkCreativeCopy.ts](src/hooks/useBulkCreativeCopy.ts). A LinkedIn creative is bound to one campaign, so there is no move/share: `bulk_copy_creatives` reads each source's `content.reference` and POSTs a new creative (`/rest/adAccounts/{acct}/creatives`) per source×target, DRAFT by default; the new URN comes back in the `x-restli-id` header. Only *duplicable* ads are listed (must have a ugcPost/share reference — no text/spotlight/follower, Message/InMail or dynamic). Names resolve REST `name` → post text (`/v2/ugcPosts`) → analytics report → id. `get_creatives` is paginated and takes an optional `status` (defaults to ACTIVE for speed).
- **Lead gen form/CTA on copy** — `leadgenCallToAction` (`destination` = `urn:li:adForm:{id}`, `label` = CTA) is editable **only while DRAFT**. So when `bulk_copy_creatives` gets `adFormId`/`ctaLabel`, it creates the copy DRAFT, sets the field via `partial_update`, then re-activates if Active was requested. Forms come from `list_lead_forms` (`/rest/leadForms?q=owner`).
- **Campaign Editor** — [CampaignTargetingEditor.tsx](src/components/dashboard/CampaignTargetingEditor.tsx), action `update_campaign_targeting`. Bulk append/replace of job-title + skill targeting across selected campaigns. (Moved here from the Reports section.)

## Account Overview (default tab)

[AccountOverview.tsx](src/components/dashboard/AccountOverview.tsx) is modelled on the client reports the agency sends. Design context for it lives in [.impeccable.md](.impeccable.md). Edge actions it owns, all additive and read-only:

| Action | Feeds | Notes |
|---|---|---|
| `get_account_overview` | headline, KPIs, By activity, trend, What moved, campaigns | per-campaign totals for the period **and** the equal prior period, daily account series, campaign schedule / audit stamps / budgets. Video + InMail fields are optional: a 400 retries without them and sets `videoAvailable: false` |
| `get_overview_top_ads` | Top ads | one CREATIVE-pivot call, `readCreative` for the top 30 only, v2 creative list for `reference`, merges copies of one post, previews in the same response. Do not route Top ads back through `get_creative_report` (it resolves every creative and loops posts serially) |
| `get_overview_companies` | Companies most engaged (paid) | MEMBER_COMPANY per delivering campaign, org lookup (with `logoV2`) for the top N only |
| `get_account_brand` | sidebar header, rebuilt previews | ad account `reference` → organization name + logo |

Rules learned the hard way:
- **Objective and format decide a campaign's activity; names only re-label.** "TL" in the name applies only to engagement / website-visit / awareness campaigns. `tl_vv_video…` is Video (JiBe, Dec 3).
- **`adPreviews` 422s lead gen ads** ("Unsupported Creative Type"). Top ads rebuilds those from intro text / image / headline / CTA and labels them "Rebuilt from the ad's content". A null preview is not an error.
- **Direct sponsored content creatives often have no `name`**, and the single-creative read often lacks `content.reference`. Name = name → headline → first 80 chars of intro text; reference from `/v2/adCreativesV2`.
- **`changeAuditStamps.lastModified` says when, not what**, and LinkedIn bumps it on drafts in bulk. "Edited" uses it only for ACTIVE campaigns.
- **Account momentum is heavy** (three Account Intel calls, ~11 s and ~1.2 MB each, truncated around 2,000 companies). It loads in the background, cached per account; keep it off the critical path.
- Overview **is** in `CLIENT_PRESET_VIEWS` since Dec 7, 2026, so every new sign-up sees it.

## Known constraints

- **Creative thumbnails are not available for most creatives.** LinkedIn's `/rest/posts/{urn}` returns 403 `partnerApiPostsExternal` — that's a Marketing Developer Platform Partner-gated endpoint, not a scope issue. `/v2/shares` is deprecated. Without Partner status, `imageUrl` will be empty for `SPONSORED_STATUS_UPDATE`, `SPONSORED_UPDATE_NATIVE_DOCUMENT`, and `SPONSORED_INMAILS`. The Creative Gallery UI handles this by splitting into "with images" vs "No Preview Available" sections.
- **Ad copy (intro text / headline) is gated — verified 2026-09-07.** The copy lives on the post a
  creative references, not on the creative, and every route to that post is refused for this app's
  token: `/v2/ugcPosts`, `/v2/shares` and `/v2/activities` all return 403 `ACCESS_DENIED`
  (`Not enough permissions to access: ugcPosts.GET.NO_VERSION`), and `/rest/posts` returns 403
  `partnerApiPostsExternal` — the same Marketing Partner gate that blocks thumbnails. The creative
  object itself (`/rest/adAccounts/{acct}/creatives`) returns 200 but carries only
  `content.reference`, `name` and `leadgenCallToAction`. **This is why `get_creatives` can show a
  name but no ad text: the name is the advertiser-typed ad name on the creative, a different object
  with a different ACL — not the post.** The post-text fallbacks scattered through this function
  (`get_creatives`, `get_creative_report`, `get_creative_fatigue`) have been failing silently for
  the same reason; they treat any non-200 as "no text". Reproduce with `probe_ad_copy_sources`.
  Ads are `directSponsoredContent: true`, so there is no Page post to be an admin of. Open avenues,
  neither validated: `r_organization_social` (needs Page-admin rights per client org, and may still
  not cover DSC) or Marketing Developer Platform partner status (would fix thumbnails too).
- **`SPONSORED_INMAILS` ads reference `urn:li:adInMailContent:` URNs**, not posts. Filter these out before calling share content APIs — they will never resolve.
- **Demographic analytics returns empty below LinkedIn's 300-impression privacy threshold.** Not a bug.
- **`adAnalyticsV2?q=analytics` `paging.total` lies for demographic pivots** — it reports the underlying record count (campaign×creative×company), not the number of pivot rows, and the finder does not reliably honor `&start=`. Pagination loops must terminate on "page came back not completely full" (+ a duplicate-page guard), never on `paging.total`, or metrics inflate ~10× (see HISTORY, Jul 23).
- **LinkedIn-Version is one constant, `LINKEDIN_VERSION` in `index.ts`** (default `202610`, overridable via the `LINKEDIN_API_VERSION` edge secret). LinkedIn sunsets each version ~12 months on and a sunset version 426s *every* call (`NONEXISTENT_VERSION`) — 202511 took the whole function down on 2026-11-16. Never hardcode a version string in a new call site; `account-intel.ts`, `creative-metadata.ts` and `ad-library.ts` have their own constants to bump too.
- **Edge function `linkedin-api` is monolithic** (~17.6k lines). Search by `case '<action>':` to find handlers.

## UI / design

Design system is **Pipelight light** (rules in [.impeccable.md](.impeccable.md)): ink on a dotted canvas, brand orange for data and the logo, orange-dark as `--primary` text, lime highlight, one ink tile per layout, Bricolage Grotesque + Inter. Tokens (palette, type, shadows, radius) live in [src/index.css](src/index.css) + [tailwind.config.ts](tailwind.config.ts); shared widgets in [widgets.tsx](src/components/dashboard/widgets.tsx). See FEATURES.md → **Design system**. Nav items carry an optional `hidden?: boolean` (frozen tabs) that the sidebar and ⌘K command palette both filter out while the route still works. A dashboard-wide [ErrorBoundary](src/components/ErrorBoundary.tsx) wraps the tab content so a render crash shows a recoverable error card (with the message) instead of unmounting the whole tree to a blank page.

## Common pitfalls

- Editing edge function without deploying → changes never take effect. Watch for stale behavior.
- **`bun run build` / `vite build` is NOT the type gate.** esbuild strips types without checking them, and root `tsconfig.json` has no `files`, so `tsc --noEmit` checks nothing. Always type-check with **`tsc -p tsconfig.app.json --noEmit`** — that's what catches "X is not defined" and generics regressions before they ship.
- `imageUrl: undefined` gets stripped by `JSON.stringify` — so a missing key in the response means the extraction produced empty, not that the field doesn't exist in the code.
- The MCP server hardcodes Supabase URL + anon key (no env vars) — intentional for simplicity, do not add env setup unless there's a reason.
- A Radix `<SelectItem>` value can never be `""` — when mapping user-supplied data (e.g. CSV headers) into items, trim + drop empties first or the whole view crashes.

## Workflow (push, deploy, verify)

- **Ask before every `git push`.** The user approves each release by replying "push". Never push as part of another request, even a doc-only change. Pushing to `main` auto-deploys the frontend.
- **Push:** `git pull --rebase -q && git push -q origin main`. Always rebase first, because Lovable sometimes commits small fixes of its own.
- **Publish:** after the push, wait until Lovable's `get_project` `latest_commit_sha` equals the pushed commit, then call `deploy_project` (Lovable project `539b46c2-186a-4486-ba83-9e736dbde054`). A pending result is not proof it's live.
- **Edge function changes** (`supabase/functions/**`): also send Lovable a message along these lines: "DEPLOY ONLY — no code changes. Wait until commit X has synced, then deploy the `linkedin-api` edge function. Do not edit any files, do not touch supabase/config.toml, and do not deploy analyze-data."
- **Schema changes** go through Lovable's agent as Drizzle migrations, not raw DDL.
- **Verify** with the Pipelight MCP `call_linkedin_action` on a real account. Good test accounts: JiBe `508942994`, Plaee `534260251`, Classiq `514447235`.
- **Before calling it done:** `npx tsc -p tsconfig.app.json --noEmit`; for edge changes also `npx esbuild supabase/functions/linkedin-api/index.ts --loader:.ts=ts --format=esm --outfile=/dev/null`. Update FEATURES.md and HISTORY.md in the same change.
- **Commit trailer:** `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Preferences

- Concise, direct changes
- No unnecessary abstractions
- Prefer editing existing files
