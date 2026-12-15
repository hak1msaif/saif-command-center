# Implementation checklist

Updated 2026-12-15. "Completed" means implemented **and** covered by passing tests. Nothing is marked complete on a demo alone.

## Completed
- [x] Environment audit (repos, files, connectors, credentials, hosting) — docs/ARCHITECTURE.md §1
- [x] Platform integration availability matrix incl. Trial Reels, with official sources — docs/INTEGRATION_MATRIX.md
- [x] Stack selection and architecture — docs/ARCHITECTURE.md §2–3
- [x] Cost estimate — docs/ARCHITECTURE.md §5
- [x] Database schema v1 (accounts, integrations, permissions, master content, assets, scripts, hooks, transcripts, publications, Trial Reel experiments/variations, metric definitions, append-only metric observations, imports, approvals, revision history, AI agents + immutable versions, brand memory, briefs, intelligence reports, tasks + dependencies + transitions, agent messages/runs, editor submissions, publish jobs/attempts, competitors, leads, revenue, alerts, reports, quota ledger, audit/system logs, data-quality issues) — db/migrations/0001_foundation.sql
- [x] DB-enforced guards: append-only metrics, audited purge, exact-hash publish approval, emergency pause, idempotency, agent self-modification block, revision-loop limit — tests/db/schema.test.ts
- [x] Metric registry (documented-only fields, deprecated-field refusal) — src/platforms/registry.ts
- [x] Snapshot calculation engine (deltas, averages, acceleration, value-at-age, per-1,000 ratios, engagement rate with explicit denominator, medians, percentiles, Wilson intervals) — src/metrics/snapshots.ts
- [x] Adaptive polling scheduler and request budget planner — src/polling/schedule.ts, `npm run budget`
- [x] Token encryption (AES-256-GCM) and secret redaction — src/security/crypto.ts
- [x] Publish job hashing / idempotency / Trial Reel options — src/publishing/jobHash.ts
- [x] Code pushed to github.com/hak1msaif/saif-command-center
- [x] Owner-confirmed Trial Reel tagging (1,425 hidden Reels marked, audited) — src/importers/trialReels.ts, `npm run confirm:trials`
- [x] Buzzfy Instagram historical importer (600 posts, 100 with insights, 30-day account totals, 90-day follower growth; idempotent; suspect days flagged) — src/importers/buzzfy.ts, `npm run import:buzzfy`

## In progress
- [ ] Phase 2 data foundation (see Pending)

## Pending (next, Phase 2 — no credentials needed to start)
- [ ] Next.js app shell with brand palette, owner login, RBAC middleware
- [ ] Ingestion worker (pg-boss) and connector framework with fixture-based tests
- [ ] Instagram connector: OAuth, token refresh, media discovery + pagination, media/account insights
- [ ] TikTok Display API connector: OAuth, user info, video list/query (20-id batching), cover URL refresh
- [ ] YouTube connector: Data API (50-id batching, quota ledger) + Analytics API daily pulls
- [ ] Import pipeline: native export CSV, vidIQ (YouTube history), screenshot entry form for Trial Reels (Buzzfy done)
- [ ] Cross-platform content matching (publish-job link, asset hash, caption similarity with confidence)
- [ ] Data-quality detector (counter decreases, gaps, stale integrations)
- Phase 3–7 per brief (dashboard, AI HQ, creative ops, distribution, production readiness)

## Blocked
- [ ] Live Instagram data — needs a Meta developer app owned by Hakim + Instagram professional account login
- [ ] Live TikTok data — needs a TikTok developer app (Login Kit + Display API approved)
- [ ] TikTok organic insights — needs TikTok Business Account + Accounts API approval; fields unverified until portal access
- [ ] Live YouTube data — needs a Google Cloud project with YouTube Data + Analytics APIs enabled and OAuth client
- [ ] AI HQ live runs — needs OpenAI, Anthropic and xAI API keys (website chats are not accessible via API)
- [ ] Historical imports from Muse / native exports — files not yet provided (Buzzfy received and imported)

## Requires Hakim's approval
- [ ] GitHub repository owner/name
- [x] Hosting option: lean (single owned server, Docker Compose), chosen 2026-12-15
- [ ] Approval to provision that server and its monthly spend (≈ $140–220/mo at full volume)
- [ ] Object storage provider (R2) for video assets
- [ ] AI provider spend caps per agent
- [ ] Any use of Trial Reel `SS_PERFORMANCE` auto-graduation
- [ ] Scaling Instagram publishing to 52 posts/day (above the conservative 50/24 h documented cap)
