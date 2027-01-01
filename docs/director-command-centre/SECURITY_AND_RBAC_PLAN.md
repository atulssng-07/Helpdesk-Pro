# Security & RBAC Plan — Director Command Centre

## 1. Existing RBAC Foundations (Reused)

HelpDesk Pro already implements ERPNext-style dynamic RBAC in `server/src/auth/permissions.ts`:
- Roles & Role Profiles mapped to `DOCTYPES` (`read`, `create`, `write`, `delete`, `report`, `export`, `approve`, `settings`, etc.).
- `onlyIfOwner` (`own` vs `all` scope) enforced server-side.
- Field-level protection via `LEVEL_FIELDS` (e.g., `Service Call`: `estimate`, `approvalAmount`, `billing`; `AMC Contract`: `contractValue`; `Serial Number`: `salesDetails`, `salesperson`).
- Dynamic `Call Management` scope (`all` vs `own` mapped via `runo_user_mappings`).
- Independent `Attendance` vs `Live Location` permissions.
- `Escalation` scope enforces **both** `Escalation: read` and underlying `Ticket` / `Service Call` read scope.

## 2. Target Access Matrix for Command Centre

| Role / Persona | Executive Overview | Financial Intelligence | Runo BI | Engineer / Service | Employee Scorecards | Escalation & Action Centre | Integration Health |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Admin** | All | All (once approved) | All | All | All | All | All |
| **Authorized Director** | Company-wide | Approved company financials | Company-wide | Company-wide | Approved + private coaching view | Company-wide + L3 oversight | Read |
| **Department / Service Manager** | Department/team scope | Denied unless granted | Team/authorized scope | Department engineers | Own dept only (no unauthorized peer pay/financials) | L1/L2 authorized scope | Summary only |
| **Finance** | Financial summary | Approved financial data | Conversion/billing link only | Read-only billing context | Denied | Financial-impact actions only | ERPNext sync status |
| **Employee / Engineer** | Own permitted work | Denied | Own mapped calls only (`runo_user_mappings`) | Own metrics (`Engineer Performance: own`) | Own scorecard only | Own assigned escalations | Denied |

## 3. Hard Security & Privacy Invariants

1. **No hardcoded role names** — authorize solely through `DOCTYPES`, `LEVEL_FIELDS`, and explicit permission checks on the server.
2. **No credential leakage** — never return API keys, webhook secrets, SMTP passwords, `RUNO_BUDGET_DATABASE_URL`, or raw connection strings in dashboard/status payloads.
3. **No private location leakage** — raw GPS trails require `Live Location: read` + team scope (`gps/scope.ts`); never embed raw coordinates in executive summaries or CSV exports.
4. **No public negative employee rankings** — employee improvement/coaching records are strictly private (human-reviewed, role-scoped); positive recognition requires company approval and consent.
5. **Auditability** — every export, scorecard definition change, mapping override, and Action Centre status transition records actor, timestamp, and reason.
6. **External call isolation** — zero outbound calls to Runo, ERPNext, Lystloc, Traccar, or SMTP/Graph during dashboard reads, filters, or exports.
7. **Database role isolation** — `helpdesk_director_dev` and `helpdesk_director_test` use `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT` and are verified unable to connect to `helpdesk_pro_senior`.
