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
- [x] Buzzfy Instagram historical importer (full history: 1,446 posts with insights, account totals, follower growth, audience; idempotent; suspect days flagged) — src/importers/buzzfy.ts, `npm run import:buzzfy`
- [x] Instagram connector: token check, media discovery + pagination, media/account insights, placeholder reconciliation — src/connectors/instagram*.ts. Live check passed 2026-12-15 (Actions run 49515031489: 25/25 insights)
- [x] TikTok Display API connector: desktop PKCE sign-in, token refresh (rotating refresh token), user info, video list (cursor) / query (20-id batches), cover-URL expiry — src/connectors/tiktok*.ts (fixture-tested; live run pending owner sign-in)
- [x] YouTube connector: Google OAuth (offline + PKCE), uploads discovery, videos.list 50-id batches, quota ledger with Pacific-midnight reset and reserve, daily per-video Analytics (never before publish date; last 72 h provisional) — src/connectors/youtube*.ts (fixture-tested; live run pending owner sign-in)
- [x] Encrypted token storage, refresh manager and re-auth alerts — src/connectors/oauth.ts, tokens.ts
- [x] Local sign-in command `npm run connect -- tiktok|youtube` and `npm run sync:tiktok|sync:youtube`

- [x] Dashboard shell (web/, Next.js 16 + Tailwind 4): brand palette, owner sign-in with lockout, server-side sessions, RBAC on every page, Overview / Content (filters, Trial Reels, provenance + provisional markers) / Integrations (token lifetimes, budgets) — tests/db/auth.test.ts, CI web build

- [x] Hosted TikTok/YouTube sign-in (owner-only, PKCE, state bound to the signed-in owner) on the Integrations page — web/app/api/auth/
- [x] Scheduled read-only sync worker (Instagram hourly + daily deep pass; TikTok/YouTube every 6 h once connected; advisory locks; runs logged to system_logs) — scripts/scheduler.ts, `worker` service
- [x] Production import workflow for historical exports (Actions → Production import) — .github/workflows/production-import.yml

## In progress
- [ ] Phase 2 data foundation (see Pending)

## Pending (next, Phase 2 — no credentials needed to start)
- [ ] Ingestion worker (pg-boss) and connector framework with fixture-based tests
- [ ] Import pipeline: native export CSV, vidIQ (YouTube history), screenshot entry form for Trial Reels (Buzzfy done)
- [ ] Cross-platform content matching (publish-job link, asset hash, caption similarity with confidence)
- [ ] Data-quality detector (counter decreases, gaps, stale integrations)
- Phase 3–7 per brief (dashboard, AI HQ, creative ops, distribution, production readiness)

## Blocked
- [ ] Live TikTok data — app + sandbox ready; needs Hakim to run `npm run connect -- tiktok` once on his machine
- [ ] TikTok organic insights — needs TikTok Business Account + Accounts API approval; fields unverified until portal access
- [ ] Live YouTube data — Google project ready; needs Hakim to run `npm run connect -- youtube` (Testing mode: re-sign-in every 7 days until the app is published)
- [ ] AI HQ live runs — keys saved; Anthropic has no credits loaded, xAI extra usage is $0
- [ ] Historical imports from Muse / native exports — files not yet provided (Buzzfy received and imported)

## Requires Hakim's approval
- [x] GitHub repository: hak1msaif/saif-command-center
- [x] Hosting option: lean (single owned server, Docker Compose), chosen 2026-12-15
- [ ] Approval to provision that server and its monthly spend (≈ $140–220/mo at full volume)
- [ ] Object storage provider (R2) for video assets
- [ ] AI provider spend caps per agent
- [ ] Any use of Trial Reel `SS_PERFORMANCE` auto-graduation
- [ ] Scaling Instagram publishing to 52 posts/day (above the conservative 50/24 h documented cap)
