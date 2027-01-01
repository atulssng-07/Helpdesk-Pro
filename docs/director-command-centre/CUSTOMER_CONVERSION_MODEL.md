# Customer Conversion Model

## End-to-End Traceable Funnel

| Stage | Source | Availability | Deduplication Key |
| --- | --- | --- | --- |
| 1. Calls / Contacts | `runo_call_logs` | **Available (T-1)** | `external_call_id` |
| 2. Qualified Enquiries | `director_call_attributions` (`is_qualified_enquiry = true`) | **Available** | `coalesce(opportunity_key, 'call:' || id)` |
| 3. Linked Work Orders | `director_call_attributions.linked_ticket_id` → `tickets` | **Available** | `DISTINCT linked_ticket_id` |
| 4. Sales Orders | ERPNext `Sales Order` | **Integration Pending** | Planned: `docname` |
| 5. Invoices | ERPNext `Sales Invoice` (net of Credit Notes) | **Integration Pending** | Planned: `docname` |
| 6. Payments | ERPNext `Payment Entry Reference` | **Integration Pending** | Planned: `allocated_amount` |

## Anti-Double-Counting Invariants

- Multiple calls referencing the same `opportunity_key` (e.g., `OPP-001`) count as **1** qualified enquiry, never multiple leads.
- Unavailable ERPNext stages return `count: null, available: false` with `"ERPNext integration pending"` — never `0` and never estimated revenue.
- Missed calls are **never** classified as lost sales.
