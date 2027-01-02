# Phase 3 Report — ERPNext Financial Intelligence

**Branch:** `feature/director-command-centre`  
**Base Phase 2 Commit:** `31efee9`  
**Status:** Phase 3 Complete & Offline-Verified — Stopped Awaiting Approval (Live ERPNext Credentials Pending)

## 1. Live ERPNext Credential Audit (Step 1)

Checked boolean presence only (zero secret values printed):
- `ERPNEXT_URL`, `ERPNEXT_API_KEY`, `ERPNEXT_API_SECRET`, `ERPNEXT_FINANCE_SYNC_ENABLED`: **NOT SET** in `.env` or environment.
- Therefore, **zero live ERPNext API calls** were made. The incremental sync engine is fully implemented and disabled by default (`ERPNEXT_FINANCE_SYNC_ENABLED=false`).

## 2. Implemented Changes

- **Additive Migration & Schema:**
  - `drizzle/0060_director_financial_intelligence.sql` + `drizzle/meta/_journal.json` + `server/src/db/schema.ts`:
    - `erp_financial_documents` (`Quotation`, `Sales Order`, `Sales Invoice`, `Payment Entry`, `Purchase Invoice`, `docstatus`, `is_return`, `conversion_rate`, base INR amounts, `cost_verified`, `service_classification`).
    - `erp_payment_allocations` (prevents multi-invoice double counting).
    - `director_financial_targets` (approved targets only; returns `null` when absent).
    - `director_financial_audit` (immutable audit log on every financial read).
  - Applied **only** to `helpdesk_director_dev` and `helpdesk_director_test`.
- **Services & API (Zero External Calls on Read):**
  - `server/src/dashboard/erp-financial-sync.service.ts` *(new)* — read-only incremental watermark sync, idempotent `UPSERT`, multi-currency normalization requiring valid `conversion_rate`, child payment allocation sync, disabled by default.
  - `server/src/dashboard/financial-bi.service.ts` *(new)* — server-side reconciliation, strict RBAC (`isAdmin` or `Ticket:report=all` + `AMC Contract:read=all`), immutable read audit log, `null` unavailable costs/targets (never `0`), 4-bucket distinction (`Outstanding Payments`, `Actual Realized Losses`, `Estimated Opportunities`, `Unavailable Data`).
  - `server/src/routes.ts` *(edited)* — mounted `GET /api/director/financial-intelligence`.
- **Frontend UI (No Duplicate Navigation):**
  - `web/src/pages/home/FinancialIntelligencePanel.tsx` *(new)* embedded inside `web/src/pages/home/DirectorCommandCentre.tsx` (`/home?view=director`).
- **Tests & Synthetic Fixtures:**
  - `server/src/scripts/seed-director-dev.ts` *(expanded with `SYN-*` Phase 3 financial docs, allocations, and approved target)*
  - `server/tests/financial-bi-unit.test.ts` *(new)*
  - `server/tests/financial-bi-db.test.ts` *(new)*
  - `vitest.config.ts` *(edited)*

## 3. Financial KPI Definitions

| KPI | Formula | Null / Unavailable Rule |
| --- | --- | --- |
| Gross Billed Sales | `SUM(base_net_total)` where `Sales Invoice`, `docstatus=1`, `is_return=false` | `null` if no cached docs |
| Credit Notes / Returns | `SUM(ABS(base_net_total))` where `Sales Invoice`, `docstatus=1`, `is_return=true` | `null` if no cached docs |
| Net Billed Sales | `Gross Billed - Credit Notes` (taxes reported separately) | `null` if no cached docs |
| Actual Collections | `SUM(erp_payment_allocations.allocated_amount_base)` for submitted `Payment Entry` | Prevents multi-invoice double counting |
| Outstanding / Overdue | `SUM(base_outstanding_amount)` for submitted open non-return invoices | Overdue where `due_date < today` |
| Gross Profit / Margin | `Net Billed - Verified Purchase Costs` | **`null` (`Unavailable`), never `0`**, when cost docs absent |
| Target Achievement % | `Net Billed / Approved Target × 100` | **`null`** when no approved target exists |

## 4. Actual Verification Evidence

| Check | Result | Evidence |
| --- | --- | --- |
| `npm run typecheck` | **PASS** | 0 errors |
| `npm run build` | **PASS** | `2435 modules`, built in `1.56s` |
| `director-unit.test.ts` | **PASS** | `8/8` |
| `runo-bi-unit.test.ts` | **PASS** | `4/4` |
| `financial-bi-unit.test.ts` | **PASS** | `4/4` |
| `director-db.test.ts` | **PASS** | `2/2` (`298ms` cold) |
| `runo-bi-db.test.ts` | **PASS** | `2/2` |
| `financial-bi-db.test.ts` | **PASS** | `2/2` (reconciled `184k` gross, `20k` returns, `164k` net, `122k` collections, `62k` outstanding, `20k` overdue, `90k` cost, `74k` GP, `82%` target, cancelled/draft excluded, USD×84, RBAC `403`, audit log, 0 external calls) |
| Warm API Latency (`overview`) | **PASS** | median `20 ms`, p95 `29 ms` |
| Warm API Latency (`call-intelligence`) | **PASS** | median `12 ms`, p95 `23 ms` |
| Warm API Latency (`financial-intelligence`) | **PASS** | median `16 ms`, p95 `18 ms` |
| Playwright Desktop/Tablet/Mobile | **PASS** | `1304 ms` load, `horizontalOverflow=false` on all 3 viewports |
| `git diff --check` | **PASS** | 0 whitespace errors |

## 5. Screenshots
- `docs/director-command-centre/screenshots/director-desktop-1440x900.png`
- `docs/director-command-centre/screenshots/director-tablet-768x1024.png`
- `docs/director-command-centre/screenshots/director-mobile-390x844.png`

## 6. Remaining Blockers for Live Production Financials
1. Read-only ERPNext API credentials & permissions (`Director Analytics Reader` role) for `Quotation`, `Sales Order`, `Sales Invoice`, `Payment Entry`, and `Purchase Invoice`.
2. Finance sign-off on posting-date recognition rules, verified direct service cost source, and sales targets.
3. Explicit approval before enabling `ERPNEXT_FINANCE_SYNC_ENABLED=true`.

## 7. Live Preview
Running on `http://127.0.0.1:3300/home?view=director` (daemon `task-432`, `ERPNEXT_FINANCE_SYNC_ENABLED=false`, `LYSTLOC_SCHEDULER_ENABLED=false`, `RUNO_ENABLED=false`, all 7 `ESCALATION_*` flags `false`).
