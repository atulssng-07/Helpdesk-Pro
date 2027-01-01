# Phase 2 Report — Runo Business Intelligence & Customer Conversion

**Branch:** `feature/director-command-centre`  
**Base Phase 1 Commit:** `378b733`  
**Status:** Phase 2 Complete & Verified — Stopped Awaiting Approval for Phase 3

## 1. Phase 1 Observations Resolved (Step 0)

- **`ERR-000001` (`Lystloc live tracking`):** Root cause confirmed — `LYSTLOC_API_KEY` was inherited from the Windows OS/User environment even though `.env` omitted it. Added minimal opt-in flag `LYSTLOC_SCHEDULER_ENABLED` (defaults to `true` so production deployments are unaffected) in `server/src/config.ts` and `server/src/server.ts`, and set `LYSTLOC_SCHEDULER_ENABLED=false` in this isolated `.env`. Restarted port `3300` with zero new Lystloc background errors.
- **`487ms` API outlier:** Confirmed as first-connection pool warmup + JIT. Warm benchmarks are now **`23 ms` median (`p95 37 ms`)** for `/api/director/overview` and **`13 ms` median (`p95 19 ms`)** for `/api/director/call-intelligence`.

## 2. Implemented Changes

- **Additive Migration:**
  - `drizzle/0059_director_call_intelligence.sql` + `drizzle/meta/_journal.json` + `server/src/db/schema.ts`:
    - `director_call_attributions` (12 dispositions, `opportunity_key`, `is_qualified_enquiry`, `service_entitlement`, `billing_status`, `linked_ticket_id`, `customer_id`, `contact_id`, `callback_status`, `callback_due_at`, `callback_completed_at`, `callback_call_id`, `owner_user_id`, audit fields).
    - `director_call_attribution_audit` (immutable before/after JSON snapshots + reason).
    - Indexes: `runo_calls_src_user_dir_idx`, `runo_calls_phone_started_idx`.
    - Applied **only** to `helpdesk_director_dev` and `helpdesk_director_test`.
- **Backend API (Zero External Calls, Dynamic RBAC):**
  - `server/src/dashboard/runo-bi.service.ts` *(new)*
  - `GET /api/director/call-intelligence`
  - `PUT /api/director/call-intelligence/:callId/attribution`
  - `GET /api/director/call-intelligence/:callId/audit`
- **Frontend UI (Zero Duplicate Navigation):**
  - `web/src/pages/home/RunoIntelligencePanel.tsx` *(new)* embedded inside `web/src/pages/home/DirectorCommandCentre.tsx` (`/home?view=director`).
  - Executive KPI cards, Verified Conversion Funnel (ERPNext stages marked `Integration pending`), Service Entitlement & Billing Status, Dispositions, Peak Calling Hours Heatmap, Employee-wise Call Performance, and Call Action Queue with quick triage.
- **Tests & Synthetic Data:**
  - `server/src/scripts/seed-director-dev.ts` *(expanded with 40 Phase 2 synthetic Runo calls + attributions)*
  - `server/tests/runo-bi-unit.test.ts` *(new)*
  - `server/tests/runo-bi-db.test.ts` *(new)*
- **Docs:**
  - `docs/director-command-centre/RUNO_BUSINESS_INTELLIGENCE.md`
  - `docs/director-command-centre/CALL_DISPOSITION_DICTIONARY.md`
  - `docs/director-command-centre/CUSTOMER_CONVERSION_MODEL.md`
  - `docs/director-command-centre/PHASE_2_REPORT.md`

## 3. Actual Verification Results

| Check | Result | Evidence |
| --- | --- | --- |
| `npm run typecheck` | **PASS** | 0 errors |
| `npm run build` | **PASS** | `2434 modules`, built in `1.33s` |
| `director-unit.test.ts` | **PASS** | `8/8` (`12ms`) |
| `runo-bi-unit.test.ts` | **PASS** | `4/4` (`5ms`) |
| `runo-bi-db.test.ts` | **PASS** | `2/2` (status semantics, `OPP-001` dedupe, callbacks, audit trail, RBAC `403`, 0 external calls) |
| `director-db.test.ts` | **PASS** | `2/2` (`364ms` cold) |
| Warm API Latency (`overview`) | **PASS** | median `23 ms`, p95 `37 ms` |
| Warm API Latency (`call-intelligence`) | **PASS** | median `13 ms`, p95 `19 ms` |
| Playwright Desktop/Tablet/Mobile | **PASS** | `1429 ms` load, `horizontalOverflow=false` on all 3 viewports |
| `git diff --check` | **PASS** | 0 whitespace errors |

## 4. Remaining Gaps (Gated on Phase 3 / Approvals)

- **ERPNext Financial DocTypes** (`Sales Order`, `Sales Invoice`, `Credit Note`, `Payment Entry`, `Purchase Invoice`) remain **Integration Pending**.
- **Runo Live Same-Day Calls** require Runo Webhooks (REST serves T-1 historical only).
- **Approved Leave Records** remain unavailable in HelpDesk Pro.

## 5. Live Preview

Running at: `http://127.0.0.1:3300/home?view=director` (daemon `task-368`, `LYSTLOC_SCHEDULER_ENABLED=false`, `RUNO_ENABLED=false`, all 7 `ESCALATION_*` flags `false`).
