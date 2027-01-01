# KPI Dictionary — Director Command Centre

**Governance Rule:** Every KPI must disclose its source system, reporting period, comparison period, last successful refresh, and data readiness classification. Never fabricate revenue, profit, employee scores, or financial statistics. Unavailable cost data is always displayed as `Unavailable`, never `0`.

## Readiness Classifications

- **Ready** — Existing local PostgreSQL tables & fields support accurate server-side calculation.
- **Requires mapping** — Source records exist locally, but require reviewed human/entity mapping (e.g., Runo user↔employee, contact↔customer, call↔work order) before authoritative reporting.
- **Requires additional data collection** — Schema/operational process gap (e.g., leave records, qualified enquiry stage, direct service expenses).
- **Requires provider API capability** — External provider API does not currently supply the data (e.g., same-day live Runo calls require webhooks; ERPNext financial DocTypes require authorized read permissions + sync).
- **Requires management or finance approval** — Business formula, weights, targets, or accounting recognition rules require formal sign-off before publishing as authoritative.

## KPI Definitions

| KPI Name | Module | Business Definition | Formula | Date Basis | Readiness |
| --- | --- | --- | --- | --- | --- |
| Open Work Orders | Executive Overview | Active tickets not in `Resolved`, `Closed`, `Cancelled` | `COUNT(tickets)` where open & `deleted_at IS NULL` | Current snapshot | **Ready** |
| Overdue Work Orders | Executive Overview | Open tickets past `resolution_due_at` | `COUNT(tickets)` where open & `resolution_due_at < now()` | Current snapshot | **Ready** |
| SLA Achievement % | Executive / Service | % of resolved tickets completed within `resolution_due_at` | `resolved_within_sla / total_resolved * 100` (excl. cancelled) | `resolved_at` in period | **Ready** |
| Visit-Level Recorded Charges | Executive Overview | Operational estimate/approved/invoiced/collected from `service_calls` | `SUM(estimated_total / approved_amount / actual_charge)` grouped by status | `coalesce(scheduled_date, created_at)` | **Ready** (Operational only — NOT GAAP revenue) |
| Pending Invoice Visits | Executive / Leakage | Completed chargeable visits marked `Not invoiced` with amount > 0 | `COUNT / SUM` where `status='Completed' AND invoice_status='Not invoiced'` | `completed_at` in period | **Requires finance approval** (potential leakage vs timing) |
| Active AMC Value | Service & AMC | Sum of `contract_value` for `Active` and `Expiring` AMC contracts | `SUM(amc_contracts.contract_value)` | Current snapshot | **Ready** (Contract value, NOT recognized revenue) |
| AMC Renewal Rate | Service & AMC | % of expiring/expired contracts renewed via `renewed_by_id` | `renewed / (renewed + expired_unrenewed) * 100` | `end_date` in period | **Ready** |
| Booked Sales | Sales & Profitability | Total submitted ERPNext Sales Orders net of cancelled | ERPNext `Sales Order.grand_total` | Posting/order date | **Requires provider API capability** + **Requires finance approval** |
| Net Billed Sales | Sales & Profitability | Submitted ERPNext Sales Invoices minus Credit Notes / Returns | `SUM(SI.net_total) - SUM(Returns.net_total)` | Posting date | **Requires provider API capability** + **Requires finance approval** |
| Actual Collections | Sales & Profitability | Cleared/submitted ERPNext Payment Entries against invoices | `SUM(Payment Entry.paid_amount)` | Posting date | **Requires provider API capability** + **Requires finance approval** |
| Outstanding Receivables & Aging | Sales & Profitability | Unpaid balance bucketed (0–30, 31–60, 61–90, 90+ days) | `SUM(SI.outstanding_amount)` by age bucket | Due date / Posting date | **Requires provider API capability** + **Requires finance approval** |
| Gross Profit / Margin % | Sales & Profitability | Net billed sales minus verified direct cost of goods/services | `(Net Sales - Verified COGS) / Net Sales * 100` | Posting date | **Requires additional data collection** + **Requires provider API capability** + **Requires finance approval** |
| Net Profit | Sales & Profitability | Full accounting profit after all reconciled operating expenses | Not computed until full GL/expense sync exists | Fiscal period | **Requires provider API capability** + **Requires finance approval** |
| Total / Incoming / Outgoing / Missed Calls | Runo BI | Volume of synced historical Runo calls (T-1) | `COUNT(runo_call_logs)` by `direction` | `source_date` (T-1) | **Ready** (T-1 historical only) |
| Answered Calls | Runo BI | Incoming/outgoing calls confirmed answered by source field | Requires verified Runo `status` / `duration` semantics (`unanswered` tag) | `source_date` (T-1) | **Requires mapping** |
| Unique Attempted / Connected Contacts | Runo BI | Distinct `normalized_phone` attempted vs connected | `COUNT(DISTINCT normalized_phone)` | `source_date` (T-1) | **Requires mapping** |
| Customer Reach % | Runo BI | % of matched target customers reached via connected call | `connected_customers / target_customers * 100` | `source_date` (T-1) | **Requires mapping** |
| Callback Completion Rate | Runo BI | % of missed calls with subsequent outgoing connected call or completed follow-up | Linked by `normalized_phone` within SLA window | `source_date` / `follow_up_at` | **Requires mapping** + **Requires management approval** (window) |
| Call → Enquiry → Quote/WO → SO → Invoice → Payment Funnel | Customer Reach | Traceable end-to-end conversion workflow | Explicit FK links; unmatched preserved for review | Event dates | **Requires additional data collection** (Enquiry/SO/SI/PE) + **Requires mapping** |
| Engineer First-Visit Resolution (FTF %) | Engineer Performance | Completed visits with no left-pending day, engineer reschedule, or follow-up | Existing `metrics.service.ts` formula (min sample guard) | `completed_at` in period | **Ready** |
| Repeat Complaints (30-day) | Engineer / Service | Another Work Order for same site + category within 30 days | Existing `engineer360.ts` lateral query | `created_at` in period | **Ready** |
| Attendance vs Productive Work | Engineer Performance | Physical Lystloc check-ins vs completed visit work time | `lystloc_attendance` kept strictly distinct from `onSiteMin` | Attendance day | **Requires additional data collection** (leave records) |
| Engineer Composite Scorecard | Employee Performance | Weighted score (SLA 25%, FTF 20%, CSAT 20%, Repeat/Quality 15%, Attendance 10%, Docs 10%) | Versioned configurable formula, human review required | Evaluation period | **Requires management approval** + **Requires additional data collection** (leave) |
| Pending Escalations by Level (L1/L2/L3) | Escalation Monitoring | Active Hierarchy V2 escalations grouped by current working-day level | Existing `getHierarchyV2Overview()` | Current snapshot | **Ready** |
| Working-Day Age & Overdue Escalations | Escalation Monitoring | Business-day age excluding holidays via `loadCalendar()` | Existing `computeWorkingDayAge()` | `eligibleStartAt` → now | **Ready** |
