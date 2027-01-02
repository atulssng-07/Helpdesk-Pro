# Director Action Centre

- **Lifecycle:** `open` → `acknowledged` → `in_progress` → `blocked` → `resolved` / `cancelled` (with explicit reopen `resolved|cancelled → open`).
- **Auditability:** Every create and transition writes immutable `before_json` / `after_json` into `director_action_audit`.
- **RBAC:** Company-wide view requires `Admin`, `Escalation:report=all`, or `Ticket:report=all`. Transitions restricted to `Admin` or assigned `owner_user_id`.
- **Export:** Formula-safe CSV export at `GET /api/director/action-centre/export.csv`.
