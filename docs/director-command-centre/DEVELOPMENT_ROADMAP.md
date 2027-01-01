# Director Command Centre — Development Roadmap

**Project:** HelpDesk Pro — Dreamzcraft Infomatics Pvt. Ltd.  
**Worktree:** `C:\projects\helpdesk-pro.worktrees\director-command-centre`  
**Branch:** `feature/director-command-centre`  
**Base Commit:** `d8184c9373bbc839040234eb32362c4bbe5cbb2b` (`origin/main`)  
**Status:** Phase 0 Complete — Awaiting Approval for Phase 1

## Isolation Guarantees

- Separate Git worktree and branch; no modifications to `C:\projects\helpdesk-pro` or any sibling worktrees (Runo, Escalation Hierarchy V2, Production Readiness Docker).
- Dedicated development DB (`helpdesk_director_dev`) and test DB (`helpdesk_director_test`) with least-privilege roles provisioned via `scripts/provision-director-dbs.ps1`.
- Proposed dev port: `3300` (port `3000` app and port `3200` Docker staging untouched).
- All external schedulers and automation flags disabled by default (`RUNO_ENABLED=false`, `RUNO_AUTO_SYNC=false`, all 7 `ESCALATION_*` flags `false`).
- Zero live provider requests during dashboard rendering, filtering, searching, or exporting.

## Phased Delivery Plan

| Phase | Scope | Dependencies / Approvals | Exit Criteria |
| --- | --- | --- | --- |
| **Phase 0** *(Done)* | Isolated workspace verification, existing app & schema audit, documentation suite, DB provisioning script | None | Docs committed, safety rules respected, approval requested |
| **Phase 1** | Director Executive Overview extending existing `/home` Command Centre with global filters, freshness indicators, drill-downs, and 11-module shell | Approval of KPI dictionary & RBAC plan; isolated DBs provisioned | Typecheck, build, unit + PG integration tests, RBAC checks, Playwright desktop/mobile screenshots |
| **Phase 2** | Runo Business Intelligence (T-1 local PG analytics, conversion funnel, attribution review queue, service billing classification) | Verified Runo field availability (`answered` vs `duration`, `source_status`), reviewed user/customer mappings | Zero live Runo calls during analytics; honest T-1 labeling; attribution tests |
| **Phase 3** | ERPNext Financial Intelligence (Sales Orders, Sales Invoices, Credit Notes, Payment Entries, Quotations, Costs/Expenses) | **Finance & ERPNext API approval** — current integration does NOT sync financial DocTypes | Reconciliation tests, zero double counting, unavailable costs shown as `Unavailable` (not `0`) |
| **Phase 4** | Engineer & Service Performance (extend Engineer 360° + `/performance`, Lystloc attendance vs productive work, Traccar coverage) | Policy on leave data source & minimum sample size | Verified medians, sample-size guards, no invented GPS data |
| **Phase 5** | Role-Specific Employee Performance Framework (configurable, versioned scorecards, private coaching vs approved positive recognition) | Management approval of role weights, targets, leave handling, consent policy | Audit trail, human-review workflow, zero public negative rankings |
| **Phase 6** | Director Escalation & Action Centre (reuse Escalation Hierarchy V2 working-day engine, add Action Centre tracking table) | Director monitoring recipients verified; all 7 flags remain `false` in dev | Integration tests covering L1→L2→L3 & resolution oversight, zero external notifications |
| **Phase 7** | Enterprise Executive UI Polish (responsive desktop/tablet/mobile, accessible CVD-safe palettes, Pareto/waterfall/heatmap charts) | Phase 1–6 APIs stable | Playwright visual & overflow checks, Lighthouse/perf baselines |
| **Phase 8** | Analytics Architecture & Security Hardening (indexes, server-side aggregation, field/row RBAC, audit logs, secure exports) | Ongoing across phases | Full RBAC test matrix, query EXPLAIN baselines, secrets guard |
| **Phase 9** | Release Verification & Readiness Review (full regression, benchmark, synthetic fixture suite, PR prep) | Explicit approval before merge or push | All checks passing with recorded evidence |
