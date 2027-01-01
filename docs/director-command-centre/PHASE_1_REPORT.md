# Phase 1 Report — Director Operational Command Centre MVP

**Branch:** `feature/director-command-centre`  
**Base Commit:** `d8184c9373bbc839040234eb32362c4bbe5cbb2b`  
**Status:** Phase 1 MVP Implemented & Offline-Verified — Awaiting DB Provisioning / Phase 2 Approval

## 1. Environment & Database Isolation

- Installed independent `node_modules` via `npm ci` (358 packages added, 0 vulnerabilities).
- Created isolated local `.env` (git-ignored) with `APP_PORT=3300`, fresh random `SESSION_SECRET`, **zero** production credentials, `RUNO_ENABLED=false`, `RUNO_AUTO_SYNC=false`, and all 7 `ESCALATION_*` automation flags `false`.
- `scripts/provision-director-dbs.ps1` audited: strictly targets `helpdesk_director_dev` and `helpdesk_director_test` with least-privilege roles (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`), does **not** touch `pg_hba.conf`, and verifies the test role cannot connect to `helpdesk_pro_senior`.
- Verified port `3300` has no active listener.

## 2. Modified & Added Files

- **Backend:**
  - `server/src/dashboard/director.service.ts` *(new)* — Global period resolution, explicit server-side RBAC gating, 12 operational sections, chart series, Financial Readiness panel, and scoring governance notes.
  - `server/src/dashboard/dashboard.service.ts` *(edited)* — Added `director` entry to `DASHBOARDS` gated by `isAdmin` or `all`-scope `Ticket:report` / `Escalation:report`.
  - `server/src/routes.ts` *(edited)* — Mounted `GET /api/director/filters`, `GET /api/director/overview`, and `/api/dashboard/director`.
- **Frontend:**
  - `web/src/pages/home/DirectorCommandCentre.tsx` *(new)* — Centralized Director Command Centre extending `/home?view=director` with global filter bar, KPI cards, CVD-safe SVG trend charts, status/aging/department/escalation/AMC views, Integration Health, and Financial Readiness panel.
  - `web/src/pages/Home.tsx` *(edited)* — Added `Director Command Centre` to the existing dashboard switcher (zero duplicate navigation).
- **Tests & Config:**
  - `server/tests/director-unit.test.ts` *(new)* — Unit tests for period presets, leap-year/year-boundary dates, custom range validation, and RBAC gating.
  - `vitest.config.ts` *(edited)* — Registered `director-unit.test.ts` in the `unit` project.
- **Docs & Scripts:**
  - `docs/director-command-centre/ERPNEXT_FINANCIAL_DISCOVERY_PLAN.md` *(new)*
  - `docs/director-command-centre/*.md` *(Phase 0 suite)*
  - `scripts/provision-director-dbs.ps1` *(new)*

## 3. Verification Results (Actual Runs)

| Check | Result | Evidence |
| --- | --- | --- |
| `npm run typecheck` | **PASS** | `tsc -p tsconfig.server.json --noEmit && tsc -p tsconfig.web.json --noEmit` exited `0` |
| `npm run build` | **PASS** | Server TS + Vite web bundle (`2433 modules`) built cleanly in `1.48s` |
| `npx vitest run server/tests/director-unit.test.ts` | **PASS** | `8 passed (8)` in `5ms` |
| Isolated PostgreSQL API / RBAC / reconciliation tests | **PENDING** | Requires interactive DB provisioning (`scripts/provision-director-dbs.ps1`) + `npm run db:migrate` |
| Desktop & Mobile Playwright screenshots | **PENDING** | Requires provisioned `helpdesk_director_dev` / `helpdesk_director_test` DB |
| Performance benchmarks (`EXPLAIN ANALYZE`) | **PENDING** | Requires provisioned isolated PostgreSQL DB |

## 4. Business & Data Governance Compliance

- **No invented financials:** `financialReadiness` explicitly reports `Sales Order`, `Sales Invoice`, `Payment Entry`, and `Profitability & Margin` as pending integration / pending cost data.
- **T-1 Runo honesty:** Zero live Runo API calls; labeled `T-1 Historical Only`; missed calls are not treated as lost sales.
- **Leave & scoring honesty:** `lystloc_attendance` reports `leaveDataAvailable: false` and notes missing leave records must not penalize employees; `scoringGovernance.employeeWeightsApproved` is `false`.
- **RBAC:** All `/api/director/*` endpoints enforce explicit `all`-scope reporting access and per-section doctype checks.
- **No external schedulers or notifications:** All automation flags remain `false` in `.env`.

## 5. Next Steps for User

1. Provision isolated dev/test DBs:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\provision-director-dbs.ps1
   ```
2. Update `DATABASE_URL` in `.env` with your chosen `helpdesk_director_dev` password and run `npm run db:migrate`.
3. Once provisioned, approve Phase 1 live DB/Playwright verification or proceed to Phase 2 (Runo Business Intelligence).
