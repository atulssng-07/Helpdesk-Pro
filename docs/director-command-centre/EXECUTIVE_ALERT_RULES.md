# Executive Alert Rules

- **Zero Duplicate Scheduler:** Reuses existing Escalation Hierarchy V2 (`Day 1: Service Coordinator`, `Day 2: Service Manager`, `Day 3: Director`).
- **All 7 Escalation Automation Flags Remain `false` in Dev.**
- **Deduplication:** `director_action_items.occurrence_key` is `UNIQUE` (duplicate creation returns HTTP `409`).
- **Evidence-Based Alerts:** Derived strictly from local PostgreSQL tables (`escalations`, `tickets`, `runo_call_logs`, `erp_financial_documents`, `amc_contracts`, `error_logs`, `employee_improvement_plans` [Admin only]).
- **Zero Notification Flooding:** No outbound emails or external notifications are sent.
