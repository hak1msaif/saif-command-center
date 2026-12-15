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

## Layout
- `db/migrations/` — SQL migrations (forward-only)
- `src/platforms/registry.ts` — official metric availability (connectors refuse anything not listed)
- `src/metrics/` — snapshot math and dedupe keys
- `src/polling/` — adaptive cadence and quota planner
- `src/security/` — token encryption, redaction
- `src/publishing/` — exact-version approval hashing, idempotency
- `docs/ARCHITECTURE.md`, `docs/INTEGRATION_MATRIX.md`, `docs/CHECKLIST.md`
