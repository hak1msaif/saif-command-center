# SAIF Content Intelligence Command Center: audit and architecture

Phase 1 deliverable. Prepared 2026-12-15 by Saif Builder for Hakim Saif.

## 1. Environment audit

| Area | Finding | Implication |
|---|---|---|
| Existing dashboard code | None found. The project's shared folder was empty and no GitHub account is linked to this workspace, so no repositories were visible. | Greenfield build. Nothing to migrate or preserve yet. If GrokBot built anything, it lives somewhere this workspace can't see (see "Open questions"). |
| GrokBot components | None visible. | Ask Hakim where GrokBot's work lives (repo, Replit, n8n, Google Sheet). |
| Repositories | None attached; `list_repos` reports no linked GitHub account. | Hakim must connect GitHub and create (or name) a repo he owns. Code currently lives in this thread's workspace and a copy in project files. |
| Hosting | None provisioned. | Production hosting needs Hakim's approval (§5). |
| Database | None. PostgreSQL 16 available in the build sandbox for development and tests. | Schema built and tested on Postgres 16. |
| Connected APIs | vidIQ connector: active, authorised for YouTube **@hak1msaif** (1,990 subs, 112 videos, 105,311 views). No IG/TikTok accounts connected in vidIQ. Google Drive connector: active, contains Vyta Labs business files only (no analytics exports, dashboards or GrokBot artefacts found). Gmail and Google Calendar: installed but not connected. | vidIQ is the fastest route to YouTube history import. IG/TikTok need their own official app credentials. |
| Historical exports (Buzzfy, Muse, native) | None found in Drive or project files. | Hakim to upload exports; import pipeline accepts them. |
| Auth systems | None. | Owner-only auth first (§3). |
| Server resources | Sandbox only: 4 vCPU, 15 GB RAM, ephemeral disk (files lost within 30 days). | Not a production host. Code must be pushed to Hakim's GitHub. |
| Media storage | None. | Recommend Cloudflare R2 or Hakim's Google Drive links (§5). |
| Automation workflows | None found (no n8n, no cron). | Built-in job queue (§3). |
| Credentials | None provided for Meta, TikTok, Google Cloud, OpenAI, Anthropic API or xAI. | Every integration is built against official docs and tested with fixtures until Hakim supplies credentials. Nothing assumes access. |

## 2. Stack decision

Chosen for the simplest system that is reliable at the target volume (≈ 80 new publications/day, ≈ 75k polls/day at month 12):

| Concern | Choice | Why / what was rejected |
|---|---|---|
| App + API | **Next.js (App Router) + TypeScript + Tailwind + shadcn/ui** | One codebase for dashboard and server-side REST routes. |
| Charts | **Apache ECharts** | Handles large time series and drill-down. |
| Database | **PostgreSQL 16** | Relational core + append-only metric table with BRIN/b-tree indexes. **TimescaleDB not adopted yet**: ~75k rows/day ≈ 27M rows/year is comfortable for plain Postgres with partial indexes. The table is designed so it can become a Timescale hypertable later without app changes. |
| Jobs / polling | **pg-boss (Postgres-backed queue)** | Removes Redis as a required service. Redis only if SSE fan-out or rate-limit counters outgrow Postgres. n8n rejected for core ingestion (harder to test, version and secure); may be used later for notification glue. |
| Live updates | **Server-Sent Events** | One-way server → dashboard is all the live terminal needs; simpler than WebSockets. |
| Object storage | **S3-compatible (Cloudflare R2)** or Google Drive links | R2 has free egress, which matters for video. |
| Secrets | AES-256-GCM envelope in DB (`src/security/crypto.ts`), key from environment / host secret store | Tokens never in logs, frontend or AI prompts (`redact()`). |
| Deploy | Docker images, GitHub Actions CI, separate dev / staging / prod databases | Rollback = previous image tag; migrations are forward-only and backwards-compatible (planned, Phase 7). |
| Testing | Vitest; DB tests against a real Postgres | 52 tests passing today. |

## 3. System design

```
                 ┌────────────── Next.js app (dashboard + REST + SSE) ───────────────┐
 Hakim / editor ─┤  auth (owner/admin/editor/analyst/viewer RBAC)                    │
                 │  pages: executive, library, video intel, trial reels, AI HQ, ...  │
                 └───────────────┬───────────────────────────────────────────────────┘
                                 │ SQL
                       ┌─────────▼─────────┐
                       │   PostgreSQL      │  append-only metric_observations,
                       │   (+ pg-boss)     │  approvals bound to content hashes,
                       └─────────▲─────────┘  DB-enforced guards
       ┌─────────────────────────┼──────────────────────────────┐
┌──────┴──────┐  ┌───────────────┴─────┐  ┌──────────────────────┴───┐  ┌────────────────┐
│ Ingestion   │  │ Orchestrator        │  │ Publisher (separate      │  │ Importer       │
│ worker      │  │ (AI agents: OpenAI, │  │ service, no AI access)   │  │ CSV/screenshot │
│ adaptive    │  │ Anthropic, xAI)     │  │ idempotent, approval-    │  │ vidIQ/Buzzfy/  │
│ polling     │  │ budgets, loop limits│  │ gated, emergency pause   │  │ Muse/native    │
└─────────────┘  └─────────────────────┘  └──────────────────────────┘  └────────────────┘
```

Key invariants, enforced in the database (not just in app code), each covered by tests:

1. **Metrics are never overwritten.** `metric_observations` rejects UPDATE and DELETE. Corrections are new rows with `supersedes_id`; `current_metric_values` shows the latest. Deletion only via `purge_observations()` with a reason, always audited.
2. **Every observation carries provenance**: source, native metric name, kind (cumulative / interval / gauge / ratio / distribution), observed time, source time, interval bounds, quality status, import batch.
3. **No fabricated history.** Growth is only computed between two real observations; rates are labelled "average over interval"; value-at-age comparisons interpolate only between bracketing observations and never extrapolate (`src/metrics/snapshots.ts`).
4. **No unsupported fields.** Connectors must pass `assertSupported()`; deprecated fields (`impressions`, `plays`, `video_views`) and unverified ones are refused.
5. **Nothing publishes without Hakim's approval of the exact version.** `publish_jobs.job_hash` = sha256(asset bytes, caption, account, schedule, thumbnail, platform options). The DB refuses to queue a job unless an owner approval for that exact hash exists and has not been revoked; changing any approved field re-blocks it; `publishing_paused` is an emergency stop; `idempotency_key` prevents duplicates.
6. **Trial Reels default to MANUAL graduation**; graduating needs a `trial_graduation` approval.
7. **AI agents cannot change their own instructions or permissions.** Agent versions are immutable; activating a version requires an owner approval of its content hash.
8. **AI revision loops are bounded**: tasks refuse to re-enter `revision_required` after `max_revision_rounds` (default 3) and must escalate to Hakim.
9. **External text is data.** Captions, imports and competitor content are stored as data and passed to agents inside clearly delimited data blocks, never as instructions.

Canonical IDs: `master_contents.master_code` (`SAIF-000001`) per creative concept; every IG / TikTok / YouTube post and every Trial Reel variation is its own `publications` row linked to it; experiments use `trial_experiments.experiment_code` and `trial_variations.variation_code`.

Time: everything stored as `timestamptz` in UTC; `app_settings.display_timezone = America/New_York`.

## 4. Polling capacity (validated before activation)

`npm run budget` models the target volume (13 originals/day on IG + TikTok, 3 IG Trial Reels per original, optional YouTube Shorts) using the brief's cadence (1 min → 5 min → 15 min → 1 h → 6 h → daily; 428 polls per post over its first 30 days):

| Platform | Month 1 requests/day | Month 12 requests/day | Documented limit | Fits? |
|---|---|---|---|---|
| Instagram (52 posts/day) | ~22,800 | ~39,900 | 4,800 × account impressions / 24 h | Yes, for any account with ≥ ~30 impressions/day. Must read `X-Business-Use-Case-Usage` live. |
| TikTok (13/day, 20 ids per call) | ~480 | ~690 | 600 / minute | Yes (peak ≈ 1 req/min) |
| YouTube Data API (13/day, 50 ids per call) | ~410 units | ~500 units | 10,000 units / day | Yes (5%) |

Caveats that matter more than raw quota:
- Instagram insights can lag up to 48 h and several metrics are "in development". Minute-level polling may return unchanged values; the scheduler stretches the interval to the platform's observed refresh rate (`observedUpdateIntervalMin`) so we don't waste calls.
- **Instagram publishing cap**: 52 posts/day exceeds the conservative 50/24 h figure in Meta's docs (the same page also says 100). Must confirm with `content_publishing_limit` before scaling to 3 trials per original.
- YouTube Analytics data is 48–72 h behind; it is pulled daily, not polled.

## 5. Cost estimate

### Build cost
Engineering is done by Saif Builder; no contractor cost. Hakim's time: about 2–3 hours to create developer accounts and grant OAuth (checklist §"Requires Hakim").

### Platform API costs
Meta, TikTok and YouTube APIs: **$0** (free with quotas). TikTok Accounts API and Content Posting audit: free, but require approval.

### Monthly running cost (nothing provisioned until Hakim approves)

| Item | Lean option | Managed option | Notes |
|---|---|---|---|
| App + worker + Postgres hosting | Hetzner CPX31 US (4 vCPU / 8 GB): **€62.99/mo** + backups from €1.10/mo ([Hetzner](https://www.hetzner.com/cloud/regular-performance)) | Supabase Pro **$25/mo** (+compute/PITR add-ons; PITR $100/mo) ([Supabase](https://supabase.com/pricing)) + app host ~$20/mo | Lean = one box, Docker Compose. Managed = less ops, more vendors. |
| Object storage (video) | Cloudflare R2 **$0.015/GB-mo** ($0.0185 from 2027), free egress, 10 GB free ([R2](https://developers.cloudflare.com/r2/pricing/)) | same | 13 finals/day × ~300 MB ≈ 120 GB/mo growth → ~$2/mo month 1, ~$25/mo by month 12. Raw footage can stay in Google Drive (no new cost). |
| AI agents (OpenAI + Anthropic + xAI) | ≈ **$60–120/mo** at 13 briefs/scripts per day with mid-tier models | ≈ **$150–250/mo** with flagship models | Based on third-party Dec 2026 price lists (e.g. Claude Opus 5.5 $4/$20 per M tokens, Sonnet 5.5 $2/$10, Grok 4.7 $2/$6). Each agent has a hard daily budget cap in the DB. |
| Domain + email alerts | ~$12/yr; email via provider free tier | same | Discord webhooks are free. |
| Error monitoring | Sentry free tier | same | |
| **Total** | **≈ $140–220/mo** at full volume | **≈ $230–400/mo** | Phase 2 development runs at **$0** (sandbox + free tiers). |

Prices were checked on 2026-12-15 and should be rechecked at purchase time.

## 6. Open questions for Hakim
1. Which GitHub account/org should own the repo? (Connect GitHub to this workspace.)
2. Where does GrokBot's existing work live, if anywhere?
3. Is the Instagram account a Business or Creator professional account? Is the TikTok account a Business Account (needed for the Accounts API)?
4. Where are the Buzzfy / Muse / native exports? Upload them to the project and the importer will take them.
5. Hosting preference: lean (single server) or managed?
