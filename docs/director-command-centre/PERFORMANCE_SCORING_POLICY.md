# Performance Scoring Policy

1. **Normalization:** Applicable metrics normalize to a `0–100` scale against configured targets.
2. **Weight Validation:** Template weights must be non-negative, unique per metric key, and sum strictly to `100`.
3. **Missing Data Rule:** Missing metrics are **excluded from the denominator** and lower `data_coverage_pct`; they NEVER score `0` and NEVER penalize an employee.
4. **Score States:**
   - `verified` — sample size ≥ `min_sample_size` AND `data_coverage_pct === 100%`
   - `provisional` — partial metrics or sample < `min_sample_size`
   - `unavailable` — zero measurable metrics (`normalized_score = null`)
5. **External Blockers:** Customer/material holds and missing GPS/leave records are excluded from individual penalties.
6. **Appeals & Corrections:** Every employee may appeal or comment on their scorecard (`POST /api/director/employee-performance/reviews/:reviewId/appeal`); all actions write an immutable audit entry in `employee_score_audit`.
