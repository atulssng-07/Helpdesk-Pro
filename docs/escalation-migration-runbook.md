# HelpDesk Pro — Escalation Matrix Production Migration Runbook (`0051`)

> **Do NOT execute this runbook without explicit management/DBA approval.**
> This document covers migration `0051_escalation_matrix.sql` only (52 total Drizzle migrations: `0000`–`0051`).

## 1. Migration Summary & Risk Profile
- **File:** `drizzle/0051_escalation_matrix.sql`
- **Journal index:** `51` (`0049_dn_asset_import` → `0050_error_management` → `0051_escalation_matrix`)
- **Operations (100% additive):**
  - Adds nullable `tickets.assigned_at` (`timestamp with time zone`) + index `tickets_assigned_at_idx`.
  - Creates 6 tables: `escalation_rules`, `escalation_rule_audit`, `escalations`, `escalation_actions`, `escalation_deliveries`, `escalation_runs`.
  - Adds foreign keys, CHECK constraints, and unique indexes (`escalations_occurrence_key_unique`, `escalation_deliveries_dedupe_unique`, `escalation_rules_name_unique`).
- **Destructive operations:** **None.**
- **Automatic role grants:** **None** (0 rows inserted into `doc_permissions`).
- **Automatic rule activations:** **None** (0 active rules).
- **Default feature flags:** All 6 `ESCALATION_*_ENABLED` flags remain **`false`**.

## 2. Pre-Deployment Checklist
- [ ] Confirm Phase 8 full regression passes on `feature/escalation-matrix`.
- [ ] Run online `npm audit --omit=dev --audit-level=moderate` and review any advisories.
- [ ] Confirm production database currently has **51** migrations (`0000`–`0050`), **10** `runo_*` tables, `error_*` tables, and `erp_dn_asset_log`.
- [ ] Schedule a brief maintenance window (expect < 5 seconds DDL time; `ALTER TABLE tickets ADD COLUMN assigned_at` is metadata-only in PostgreSQL 11+ with no default value).
- [ ] Confirm all 6 `ESCALATION_*_ENABLED` environment variables are unset or `false`.
- [ ] Confirm backup disk space ≥ 2× current database size.

## 3. Backup & Verification (Before Migration)
1. Take a custom-format backup (do **not** store passwords in shell history):
   ```powershell
   pg_dump -h 127.0.0.1 -p 5432 -U <admin_role> -d <prod_db> -Fc -f "backups\pre_0051_$(Get-Date -Format 'yyyyMMdd_HHmmss').dump"
   ```
2. Record SHA-256 checksum:
   ```powershell
   Get-FileHash -Algorithm SHA256 "backups\pre_0051_*.dump"
   ```
3. Verify archive readability:
   ```powershell
   pg_restore --list "backups\pre_0051_*.dump" | Select-Object -First 20
   ```
4. Capture baseline row counts for `customers`, `contacts`, `sites`, `tickets`, `service_calls`, `runo_sync_state`, and `doc_permissions`.

## 4. Migration Execution Sequence
1. Stop application service(s).
2. Deploy release build (`npm run build` artifact).
3. Run migration command:
   ```powershell
   npm run db:migrate
   ```
4. Verify post-migration state (read-only SQL):
   - Migration journal count = **52**.
   - `runo_*` tables = **10**.
   - `escalation*` tables = **6**.
   - `tickets.assigned_at` exists and is nullable (`is_nullable = 'YES'`).
   - Historical tickets have `assigned_at IS NULL`.
   - `doc_permissions` rows for `('Escalation', 'Escalation Rule')` = **0**.
   - `escalation_rules` rows with `is_active = true` = **0**.
   - Baseline row counts unchanged.
5. Start application service(s) with all 6 `ESCALATION_*_ENABLED=false`.
6. Verify `GET /api/health` returns `{ "ok": true }`.

## 5. Rollback Decision Criteria & Recovery Procedure
Trigger rollback if:
- Migration fails partway or exits nonzero.
- Post-migration row counts or existing module health checks (`Tickets`, `Service Calls`, `Runo`, `ERPNext`, `Error Logs`) fail.
- Unexpected automatic permissions or active rules appear.

**Recovery procedure:**
1. Stop application service(s).
2. Restore the verified `pre_0051_*.dump` backup into a clean target database using `pg_restore --clean --if-exists` (never run ad-hoc destructive DDL against production without approval).
3. Redeploy the previous release build (`0050`).
4. Verify `GET /api/health` and row counts match the pre-migration baseline.

## 6. Post-Deployment Approval Gates (Separate From Migration)
1. **Role permissions:** Explicitly grant `Escalation` / `Escalation Rule` permissions via Role Permission Manager (never automatically).
2. **Rules:** Create and review inactive draft rules via `/settings/escalations`; run dry-run preview before any activation.
3. **Feature flags:** Enable `ESCALATION_ENGINE_ENABLED`, `ESCALATION_SCHEDULER_ENABLED`, `ESCALATION_IN_APP_NOTIFICATIONS_ENABLED`, `ESCALATION_EXTERNAL_NOTIFICATIONS_ENABLED`, `ESCALATION_REMINDERS_ENABLED`, and `ESCALATION_DELIVERY_WORKER_ENABLED` **one at a time** only after written approval.
