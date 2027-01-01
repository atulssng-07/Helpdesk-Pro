# Runo Business Intelligence — Architecture & Semantics

**Phase:** 2 (Director Command Centre)  
**Data Mode:** Strictly local PostgreSQL (`runo_call_logs`, `director_call_attributions`, `director_call_attribution_audit`)  
**Freshness:** **T-1 Historical Only** (NOT real-time; same-day live calls require Runo Webhooks).  
**External Calls During Reads:** **Zero** (never hits Runo REST API during dashboard rendering, filtering, or export).

## Verified Status Classification (`classifyCallStatus`)

We **never** infer `connected`/`answered` solely from `duration_seconds`:

| Condition | Classification |
| --- | --- |
| `source_tag = 'unanswered'` | `unanswered` |
| `direction = 'missed'` | `missed` |
| `source_status` in `('answered','connected','completed')` (and not missed/unanswered) | `connected` |
| `source_status` in `('missed','no answer','no_answer','unanswered','rejected','busy')` | `missed` / `unanswered` |
| Missing or unrecognized `source_status`/`source_tag` | `unknown` |

## Customer Reach Separation

- **Known Customer Reach:** `COUNT(DISTINCT coalesce(attr.customer_id, call.customer_id))`
- **Known Contact Reach:** `COUNT(DISTINCT coalesce(attr.contact_id, call.contact_id))`
- **Unmatched Unique Phones:** `COUNT(DISTINCT normalized_phone)` where `contact_match_status = 'unmatched'`
- **Ambiguous Calls:** Preserved for manual review; never guessed automatically.

Distinct phone numbers are **never** labeled as verified distinct customers.

## Callback & Follow-Up Rules

- Missed calls default to `pending` until explicitly reviewed or linked via `callback_call_id` / `callback_completed_at`.
- Arbitrary outgoing calls are **never** automatically counted as completed callbacks.
- `overdue` flags both explicitly overdue rows and `pending`/`attempted` rows past `callback_due_at`.
- `callback_completion_rate = completed / missedRequiringCallback * 100`.
