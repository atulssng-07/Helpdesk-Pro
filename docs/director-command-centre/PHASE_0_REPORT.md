# Phase 0 Report — Director Command Centre

**Date:** 2027-01-01  
**Project:** HelpDesk Pro — Dreamzcraft Infomatics Pvt. Ltd.  
**Status:** Phase 0 Complete — Stopped and Awaiting Approval for Phase 1

## 1. Workspace & Git Verification (Phase 0A)

| Item | Verified Value |
| --- | --- |
| Worktree Path | `C:\projects\helpdesk-pro.worktrees\director-command-centre` |
| Git Branch | `feature/director-command-centre` (tracking `origin/main`) |
| Base Commit SHA | `d8184c9373bbc839040234eb32362c4bbe5cbb2b` (`d8184c9`) |
| Working Tree Status | Clean before Phase 0 docs/script additions |
| Sibling Worktrees Touched | **None** |
| Local `node_modules` | Not yet installed (`False`) — run `npm ci` inside this worktree after DB setup |
| Local `.env` | Not yet created (`False`) — do NOT copy production `.env` |
| Port `3000`, `3200`, `3300` | No listening TCP connections detected during check |
| Guarded DB Provisioning Script | Created at `scripts/provision-director-dbs.ps1` (not executed — requires interactive PostgreSQL admin password) |

### Command for User to Provision Isolated Dev & Test Databases

```powershell
pwsh -File .\scripts\provision-director-dbs.ps1
# Or on Windows PowerShell 5.1:
powershell -ExecutionPolicy Bypass -File .\scripts\provision-director-dbs.ps1
```

This creates least-privilege roles `helpdesk_director_dev` and `helpdesk_director_test`, their matching isolated databases, locks down `PUBLIC` grants, and verifies the test role **cannot** connect to `helpdesk_pro_senior`.

## 2. Upstream Check & Existing Capabilities (Phase 0B)

`origin/main` already contains:
- Escalation Hierarchy V2 (working-day L1→L2→L3 engine, Director monitoring, outbox, UI panel)
- Runo + Lystloc + Dynamic RBAC hotfix (15-min scheduler, shared PG API budget, zero-call contract, `Call Management` & `Attendance` scopes)
- Live Engineer Tracking / Traccar Client (devices, sessions, hashed customer links, travel reports)

**Existing modules we will REUSE and EXTEND (no duplicates):**
- `server/src/dashboard/command.service.ts` + `web/src/pages/home/CommandCentre.tsx` (`/home`)
- `server/src/dashboard/dashboard.service.ts` (`/api/dashboard/:key`)
- `server/src/engineers/engineer360.ts` (`/engineers/:id/360`)
- `server/src/performance/metrics.service.ts` (`/performance`)
- `server/src/escalations/hierarchy-v2.service.ts` + `escalations.service.ts` (`/escalations/*`)
- `server/src/runo/queries.ts` + `contract.ts` + `snapshots.ts` (`/call-management/*`)
- `server/src/lystloc/lystloc.service.ts`, `server/src/gps/*`, `server/src/amc/*`, `server/src/serials/*`, `server/src/projects/*`, `server/src/feedback/*`

## 3. Data Source Readiness Summary

- **Ready in local PG:** Work Orders, SLA achievement, visit-level operational charges, AMC contract lifecycle & value, Escalation Matrix & Hierarchy V2, Engineer 360° & median Performance metrics (excl. leave), Lystloc check-ins, Traccar GPS/travel, Customer Feedback, Integration Sync Health.
- **Runo Attribution Limitations:**
  - REST API serves **historical T-1 data only** (same-day live calls require Runo Webhooks).
  - Never label T-1 data as real-time.
  - Contact/customer matching preserves `matched` / `unmatched` / `ambiguous`; no automatic guessing.
  - Do not infer lost sales or paid/unpaid status from missed calls or call duration.
  - `answered` semantics depend on verifying Runo `source_status` / `source_tag` values against synced data.
- **ERPNext Financial Data Readiness — NOT READY:**
  - Current ERPNext integration syncs **only** `Customer`, `Contact`, `Address`, `Project`, `Employee`, `Holiday List`, `Delivery Note`, `Maintenance Visit`, `Sales Person`, `Company`, and `Custom Field` (plus on-demand serial lookup metadata).
  - **No** local PostgreSQL tables or bulk sync exist for `Sales Order`, `Sales Invoice`, `Credit Note`, `Payment Entry`, `Quotation`, `Purchase Invoice`, or direct service expenses.
  - Therefore, authoritative **Booked Sales, Net Billed Sales, Actual Collections, Receivables Aging, Gross Profit, Contribution Margin, and Net Profit** are **gated on ERPNext API authorization and Finance approval**.

## 4. Required Business & Technical Approvals Before Implementation

1. **Isolated DB provisioning & local `.env`** — Run `scripts/provision-director-dbs.ps1` and install independent `node_modules` (`npm ci`).
2. **ERPNext Financial API Contract (Finance + IT)** — Confirm read-only API access to `Sales Order`, `Sales Invoice`, `Payment Entry`, `Quotation`, returns/credit notes, and cost/expense DocTypes, plus approved accounting recognition formulas.
3. **Runo Semantics (Operations)** — Confirm `answered` vs `unanswered` classification, callback completion SLA window, and process for reviewing `unmatched`/`ambiguous` mappings.
4. **Leave Data Source (HR / Ops)** — Confirm where approved employee leave is tracked so Engineer Performance and Scorecards do not penalize leave.
5. **Employee Scorecard Weights & Consent Policy (Management + HR)** — Approve role-specific weights, minimum sample sizes, human-review workflow, and consent rules for positive recognition.
6. **Phase 1 Go-Ahead** — Confirm scope to begin Phase 1 (Executive Overview extending `/home` with global filters, freshness metadata, unavailable-state honesty, and 11-module navigation shell).

## 5. Phase 1 Implementation Plan (Upon Approval)

1. Provision `helpdesk_director_dev` & `helpdesk_director_test`, create isolated `.env` (`APP_PORT=3300`, all external sync/escalation flags `false`), run `npm ci && npm run db:migrate`.
2. Add global period preset helper (Today, Yesterday, This/Last week, This/Last month, Quarter, Financial Year `Apr–Mar`, Custom) + department/branch/employee/customer/service-category filters.
3. Extend `/api/dashboard-command` (or add additive `/api/director/*` read-only endpoints) to return structured KPI payloads carrying `source`, `period`, `comparisonPeriod`, `lastRefreshedAt`, `readiness`, and `drillDownUrl`.
4. Extend `/home` Command Centre UI with the 11-module navigation structure, honest `Unavailable` / `Requires approval` / `Stale` / `Empty` states, and CVD-safe accessible charts.
5. Verify with `npm run typecheck`, `npm run build`, unit tests, isolated PG integration tests, RBAC matrix checks, and Playwright desktop/mobile screenshots.

## 6. Actual Phase 0 Verification Evidence

- Git worktree & branch verified: `feature/director-command-centre` @ `d8184c9373bbc839040234eb32362c4bbe5cbb2b` (matches `origin/main`).
- Ports `3000`, `3200`, `3300` probed: no active listeners returned by `Get-NetTCPConnection`.
- Codebase audit completed directly from `server/src/db/schema.ts`, `server/src/routes.ts`, `server/src/dashboard/*`, `server/src/engineers/engineer360.ts`, `server/src/performance/metrics.service.ts`, `server/src/escalations/*`, `server/src/runo/*`, `server/src/erpnext/*`, `server/src/auth/permissions.ts`, `web/src/App.tsx`, and `web/src/nav/routeMeta.ts`.
- Documentation suite created in `docs/director-command-centre/` (7 files).
- Guarded provisioning script created at `scripts/provision-director-dbs.ps1`.
- **Not run in Phase 0 (by design):** `npm run typecheck`, `npm run build`, unit/integration tests, and Playwright (because `node_modules` and isolated DBs are not yet provisioned in this new worktree).
