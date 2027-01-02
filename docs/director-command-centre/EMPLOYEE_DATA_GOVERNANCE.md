# Employee Data Governance & Privacy

- **Zero Public Negative Rankings:** No offender lists, public negative photos, or automated disciplinary decisions.
- **Consent-Gated Positive Recognition:** `employee_recognitions` displays names/awards publicly only when `consent_verified = true` and `approved_by` is set.
- **Private Coaching:** Underperformance improvement notes are private (`is_private_coaching = true`) and restricted to authorized reviewers and the employee.
- **Dynamic RBAC:**
  - `all` scope (`Admin`, `Ticket:report=all`, `Engineer Performance:read=all`) — company-wide overview.
  - `own` scope — strictly personal records only; foreign appeals or policy edits return HTTP `403`.
- **Immutable Audit:** Every template creation, approval, and appeal writes `before_json` / `after_json` into `employee_score_audit`.
