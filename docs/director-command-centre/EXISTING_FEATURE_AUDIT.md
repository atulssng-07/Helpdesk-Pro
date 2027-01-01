# Existing Feature Audit — HelpDesk Pro

**Audited Base:** `origin/main` @ `d8184c9373bbc839040234eb32362c4bbe5cbb2b`  
**Stack:** React 19 + TypeScript + Vite | Node.js + Express 5 | PostgreSQL + Drizzle ORM

## 1. Upstream Features Already Present on `origin/main`

Recent commits already merged into `origin/main` include:
- **Escalation Hierarchy V2** (`0f982c7`, `424ee57`, `c389c77`, `d8184c9`): Working-day Day 1 / Day 2 / Day 3 engine, Director monitoring notifications, outbox integration, UI panel, and source-ticket lifecycle sync.
- **Runo + Lystloc + Dynamic RBAC Hotfix** (`ef48db2`, `5f7166c`, `cfd9d6c`): Dynamic `Call Management` and `Attendance` RBAC scopes, 15-min scheduler, shared PostgreSQL API budget, zero-call contract, and GPS/customer cooldown guards.
- **Live Engineer Tracking / Traccar** (`a9d023b`, `14e5e64`, `ae67225`): Traccar Client GPS ingestion, devices, tracking sessions, hashed customer tracking links, real-time map, travel reports.

## 2. Existing Dashboards & Modules (Reuse Inventory)

| Module | Backend Entry | Frontend Route / Page | Current Capabilities | Reuse Decision |
| --- | --- | --- | --- | --- |
| **Home Command Centre** | `server/src/dashboard/command.service.ts` (`GET /api/dashboard-command`) | `/home` (`web/src/pages/home/CommandCentre.tsx`) | Date range, customer, engineer, priority, status, callType filters; ticket/visit cards; daily/weekly/monthly logged vs resolved series; engineer status now; recorded visit money (`estimated`, `approved`, `invoiced`, `collected`, `pendingInvoice`); recent/upcoming/overdue lists; approval counts | **EXTEND** as the foundation for the Director Command Centre Executive Overview |
| **Role Dashboards** | `server/src/dashboard/dashboard.service.ts` (`GET /api/dashboard`, `/api/dashboard/:key`) | `/home?view=home\|calls\|tickets\|amc\|engineers` (`web/src/pages/Home.tsx`) | Separate views for Service Calls, Work Orders, AMC contracts, and Engineers with 60s refresh and own-scope filtering | **REUSE** queries and view switcher patterns; avoid duplicate dashboards |
| **Engineer 360°** | `server/src/engineers/engineer360.ts` | `/engineers/:engineerId/360` (`web/src/pages/Engineer360.tsx`) | Assigned/created/handled/completed Work Orders, completion %, aging buckets, repeat complaints (30-day same site+category), monthly trends, customer feedback rating, CSV export, activity timeline | **EXTEND** in Phase 4 rather than rebuilding |
| **Engineer Performance** | `server/src/performance/metrics.service.ts` (`GET /api/performance`, `/visits`, `/engineers/:id`, `/export.csv`) | `/performance`, `/engineers/:engineerId/performance`, `/performance-settings` | **Medians** (not averages) with minimum sample-size guard (`Insufficient data`), travel time, response time, on-site time, first-time fix %, travel claim km, Lystloc verification status (`VERIFIED`/`FLAGGED`/`UNVERIFIED`/`NEEDS_REVIEW`) | **REUSE** rigorously; note explicit limitation that HelpDesk Pro has **no leave records** |
| **Escalation Matrix & Hierarchy V2** | `server/src/escalations/escalations.service.ts`, `hierarchy-v2.service.ts`, `engine.service.ts`, `notifications.service.ts` | `/escalations`, `/escalations/active`, `/escalations/history`, `/escalations/monitoring`, `/escalations/:id`, `/settings/escalations` | Working-day L1 (Coordinator) → L2 (Manager) → L3 (Director), Director monitoring vs formal L3 assignment, row locking (`FOR UPDATE`), deduplicated outbox (`escalation_deliveries`), active/history/dashboard/V2 overview endpoints | **REUSE** directly in Phase 6; add Action Centre wrapper for non-ticket management actions |
| **Runo Call Management** | `server/src/runo/queries.ts`, `contract.ts`, `directory.ts`, `budget-db.ts`, `snapshots.ts`, `snapshot-customer-links.ts`, `snapshot-follow-ups.ts` | `/call-management/*` (`workspace`, `logs`, `missed`, `follow-ups`, `mappings`, `matching`, `status`) | Local PG call logs (`runo_call_logs`), T-1 historical snapshots, reviewed user mappings (`runo_user_mappings`), customer matching (`matched`/`unmatched`/`ambiguous`), follow-ups & Work Order links, shared PG API budget, 15-min scheduler | **EXTEND** with Phase 2 analytics (trends, peak hours, reach, conversion funnel) |
| **Lystloc Attendance & Check-ins** | `server/src/lystloc/lystloc.service.ts`, `server/src/performance/lystloc-adapter.ts`, `checkins.service.ts` | `/lystloc`, `/lystloc/customers`, `/lystloc/staff` | Attendance board, staff mapping (`lystloc_employees`), customer/site linking, visit verification events (`lystloc_events`, `visit_verifications`) | **REUSE** for attendance vs productive work separation |
| **Traccar Live Tracking** | `server/src/gps/gps.service.ts`, `links.service.ts`, `reports.service.ts`, `scope.ts` | `/live`, `/tracking/*` (`devices`, `sessions`, `links`, `teams`, `reports`, `settings`) | GPS devices, tracking sessions, hashed customer links, team scopes, distance/travel reports | **REUSE** for authorized service coverage maps & travel metrics |
| **Customer / AMC / Warranty / Serials** | `server/src/dashboards/customer360.ts`, `server/src/amc/amc.service.ts`, `server/src/serials/serials.service.ts` | `/customers/:id/*`, `/serials/*`, `/assets/*` | Customer 360°, AMC contract lifecycle (`Active`/`Expiring`/`Expired`/`Upcoming`/`Renewed`/`Draft`), PM visits vs contract value, Serial Number warranty lookup (with level-protected Sales Order/Invoice refs) | **REUSE** for Phase 1 & Phase 3 customer/AMC/warranty analytics |
| **Projects & Feedback** | `server/src/projects/project360.ts`, `server/src/feedback/report.service.ts` | `/projects/*`, `/feedback/*` | Project 360°, customer feedback links, summary & CSV export | **REUSE** for service quality & project segmentation |
| **Email Accounts & Comms** | `server/src/email/accounts.service.ts`, `server/src/communications/comms.service.ts` | `/settings/email-accounts/*`, `/customers/:id/communications` | Encrypted mailbox config, diagnostics, email templates, comms history | **REUSE**; keep external email sending disabled in dev |

## 3. Existing ERPNext Integration Reality Check (CRITICAL)

Verified by scanning every `client.list(...)` and `client.getDoc(...)` call in `server/src/erpnext/`, `server/src/serials/`, `server/src/projects/`, and `server/src/sla/`:

**DocTypes Currently Integrated:**
1. `Customer` (`sync.ts`, `wo-sync.ts`)
2. `Contact` (`sync.ts`)
3. `Address` (`sync.ts`)
4. `Project` (`sync.ts`, `projects.service.ts`)
5. `Employee` (`employee-sync.ts`)
6. `Holiday List` (`holiday-sync.ts`)
7. `Delivery Note` (`dn-assets.ts`)
8. `Maintenance Visit` (`assign-sync.ts`, `wo-sync.ts`)
9. `Sales Person` (`assign-sync.ts`, `wo-sync.ts`)
10. `Company` (`wo-sync.ts`)
11. `Custom Field` (`wo-sync.ts`)
12. Serial Number lookup (`serials/trace.ts` — references `Sales Order` / `Sales Invoice` metadata on-demand per serial, **NOT synced into local analytical tables**)

**Financial DocTypes NOT Currently Synced to PostgreSQL:**
- `Sales Order` (bulk sync)
- `Sales Invoice` (bulk sync)
- `Credit Note` / Return Sales Invoices
- `Payment Entry`
- `Quotation`
- `Purchase Invoice` / Cost / Direct Service Expenses
- `Stock Ledger` / Item Cost / Valuation

> **Finding:** HelpDesk Pro currently tracks **visit-level recorded money** in `service_calls` (`estimated_total`, `approved_amount`, `actual_charge`, `invoice_status`, `payment_status`) and `amc_contracts.contract_value`. It does **NOT** currently have local ERPNext accounting tables for authoritative company-wide revenue, gross profit, receivables aging, or net profit.
