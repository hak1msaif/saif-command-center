# SAIF Content Intelligence Command Center

Proprietary media operating system for SAIF MEDIA (owner: Hakim Saif).

Current state: **Phase 1 complete** — audit, integration matrix, architecture, cost estimate, and the data
foundation (PostgreSQL schema with enforced invariants, metric registry, snapshot calculation engine,
adaptive polling budget, token encryption, publish-approval hashing). See `docs/`.

## Quick start (development)
```bash
docker compose up -d db          # or any local Postgres 16
cp .env.example .env.local       # fill in values you have; never commit secrets
npm install
DATABASE_URL=postgres://saif:saif_dev@localhost:5432/saif_dev npm run db:migrate
TEST_DATABASE_URL=postgres://saif:saif_dev@localhost:5432/saif_test npm test
npm run budget                   # request budget at target volume
```

## Connecting accounts (owner's machine)
Tokens are stored encrypted in Postgres (AES-256-GCM, `TOKEN_ENCRYPTION_KEY`) and never printed.
```bash
# once per platform: prints a consent link, catches the redirect on localhost:3000
npm run connect -- tiktok        # TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET (sandbox app, target user @hak1m)
npm run connect -- youtube       # GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET
# then, any time (refreshes tokens automatically; raises a re-auth alert if sign-in expired)
npm run sync:tiktok  -- --videos 50
npm run sync:youtube -- --videos 50 --analytics 10 --days 28
npm run sync:instagram -- --media 50 --insights 25   # uses INSTAGRAM_ACCESS_TOKEN
```

## Dashboard (`web/`, Next.js 16)
```bash
npm run owner:set -- you@example.com "Your Name"   # create/reset the single owner login (hidden password prompt)
cd web && npm install && DATABASE_URL=… npm run dev  # http://localhost:3000
# production: `npx next build` → node web/.next/standalone/web/server.js (PORT, HOSTNAME); /healthz for health checks
```
Sign-in: scrypt password hashes, server-side sessions (only a hash of the cookie is stored), lockout after 8 failures
in 15 min, role checks on every page (owner > admin > editor > analyst > viewer). Pages: Overview, Content, Integrations.

## Layout
- `src/connectors/` — Instagram, TikTok, YouTube clients + sync, OAuth/token storage, quota ledger
- `db/migrations/` — SQL migrations (forward-only)
- `src/platforms/registry.ts` — official metric availability (connectors refuse anything not listed)
- `src/metrics/` — snapshot math and dedupe keys
- `src/polling/` — adaptive cadence and quota planner
- `src/security/` — token encryption, redaction
- `src/publishing/` — exact-version approval hashing, idempotency
- `docs/ARCHITECTURE.md`, `docs/INTEGRATION_MATRIX.md`, `docs/CHECKLIST.md`
