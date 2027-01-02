# Business Impact Model

Every tracked action item explicitly classifies financial impact:

- **`confirmed_loss`** — Verified realized loss (e.g., approved credit notes/returns).
- **`outstanding_receivable`** — Unpaid submitted invoice balance (NOT a loss).
- **`estimated_opportunity`** — Separately labeled potential business opportunity (never mixed with losses).
- **`unavailable`** — Required cost/financial evidence absent (`verified_financial_impact = null`, never `0`).

Each item carries a `confidence` level (`high`, `medium`, `low`) and never triggers automatic employee punishment.
