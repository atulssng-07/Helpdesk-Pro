# Database Design — Proposed Additive Changes

**Rule:** Phase 0 makes **zero** schema changes and runs **zero** migrations against any existing database. All future additions will be strictly additive Drizzle migrations in `drizzle/` applied only to `helpdesk_director_dev` / `helpdesk_director_test` until approved for release.

## 1. Existing Tables Reused Directly (No Modification Required)

- **Core Operations:** `tickets`, `ticket_categories`, `ticket_activities`, `service_calls`, `call_engineers`, `call_visit_days`, `call_reschedules`, `service_reports`, `amc_contracts`, `assets`, `customers`, `contacts`, `sites`, `zones`, `engineers`, `users`, `holidays`, `business_hours`
- **Escalation Hierarchy V2:** `escalations`, `escalation_actions`, `escalation_deliveries`, `escalation_rules`, `escalation_runs`
- **Runo BI:** `runo_call_logs`, `runo_call_follow_ups`, `runo_user_mappings`, `runo_user_directory`, `runo_sync_state`, `runo_snapshot_follow_ups`, `runo_snapshot_customer_links`, `runo_snapshot_customer_link_audit`
- **Field & Tracking:** `lystloc_attendance`, `lystloc_employees`, `lystloc_events`, `visit_verifications`, `travel_claims`, `engineer_locations`, `tracking_sessions`, `gps_devices`
- **Sync & Observability:** `sync_logs`, `erp_wo_sync_log`, `erp_employee_sync_log`, `erp_serial_syncs`, `error_logs`

## 2. Proposed Additive Tables (Future Phases Only)

| Phase | Proposed Table | Purpose | Key Columns & Constraints |
| --- | --- | --- | --- |
| **Phase 2** | `director_call_attributions` | Traceable, human-reviewable links from Runo call → Customer/Contact → Enquiry/Ticket → Sales Doc | `call_id` FK (`runo_call_logs`), `service_classification` enum (`chargeable`, `amc`, `warranty`, `complimentary`, `unclassified`), `billing_status` enum (`not_invoiced`, `invoiced`, `outstanding`, `partially_paid`, `paid`), `match_confidence`, `reviewed_by`, `reviewed_at` |
| **Phase 3** *(gated on ERPNext approval)* | `erp_financial_snapshots` | Local read-only cache of Finance-approved ERPNext Sales Orders, Sales Invoices, Credit Notes, Payment Entries, Quotations | `doctype`, `docname` UNIQUE, `customer_id` FK nullable, `posting_date`, `due_date`, `net_total`, `grand_total`, `outstanding_amount`, `is_return`, `currency`, `source_modified_at`, `synced_at` |
| **Phase 3** *(gated)* | `erp_financial_cost_items` | Approved direct cost/expense lines for gross/contribution margin | `source_ref`, `cost_category`, `amount`, `is_verified`, `posting_date` |
| **Phase 4/5** | `director_kpi_definitions` | Versioned KPI formula registry for auditability | `kpi_key`, `version` UNIQUE(`kpi_key`,`version`), `formula_text`, `owner_role`, `approved_by`, `approved_at`, `effective_from` |
| **Phase 5** | `employee_scorecard_templates` | Role-specific configurable weights (Coordinator, Manager, Engineer, Sales, Accounts) | `role_key`, `version`, `weights_json` (validated sum = 100), `min_sample_size`, `approved_by`, `approved_at` |
| **Phase 5** | `employee_scorecard_reviews` | Human-reviewed periodic scorecards + private coaching notes | `user_id` FK, `template_id` FK, `period_from`, `period_to`, `status` (`provisional`, `reviewed`, `disputed`, `approved`), `is_private_coaching`, `reviewer_id`, `notes` |
| **Phase 5** | `employee_recognitions` | Positive recognition records (consent-gated before display of names/photos) | `user_id` FK, `award_type`, `period_label`, `consent_verified`, `approved_by`, `published_at` |
| **Phase 6** | `director_action_items` | Management Action Centre items beyond ticket escalations | `issue_title`, `severity`, `owner_user_id` FK, `due_date`, `escalation_id` FK nullable, `verified_impact_amount` nullable, `estimated_impact_amount` nullable, `recommended_action`, `status`, `completed_at` |
| **Phase 8** | `director_analytics_audit` | Audit log for KPI exports, financial views, scorecard edits, and mapping overrides | `actor_user_id`, `action`, `resource`, `filter_snapshot_json`, `created_at` |

## 3. Recommended Indexes (Verify with `EXPLAIN ANALYZE` in Phase 1–2)

- `runo_call_logs(source_date, runo_user_id, direction)`
- `runo_call_logs(normalized_phone, started_at)`
- `tickets(created_at, status, customer_id)` (verify existing coverage before adding)
- `service_calls(scheduled_date, status, invoice_status, payment_status)`
- `escalations(status, breached_at)` (verify existing coverage before adding)
