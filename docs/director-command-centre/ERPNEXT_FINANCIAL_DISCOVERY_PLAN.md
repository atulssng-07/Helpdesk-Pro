# ERPNext Financial Integration — Read-Only Technical Discovery Plan

**Status:** Pending Authorization (NO live ERPNext API calls made)  
**Policy:** Do not implement authoritative revenue, gross profit, receivables, or net profit calculations until Finance approves the recognition rules and IT grants read-only API access to the required DocTypes.

## 1. Required ERPNext DocTypes

| DocType | Purpose | Sync Mode | Priority |
| --- | --- | --- | --- |
| `Sales Order` | Booked sales pipeline, order value, status, customer, salesperson, project link | Incremental (`modified >= watermark`) | P1 |
| `Sales Invoice` | Net billed sales, tax breakdown, credit notes (`is_return=1`), outstanding receivables, due dates | Incremental (`modified >= watermark`) | P1 |
| `Payment Entry` | Actual collections, cleared vs unallocated payments, references to Sales Invoices | Incremental (`modified >= watermark`) | P1 |
| `Quotation` | Pre-order funnel (Call → Enquiry → Quotation → SO) | Incremental (`modified >= watermark`) | P2 |
| `Purchase Invoice` / `Expense Claim` | Direct service costs & project expenses for gross/contribution margin | Incremental (`modified >= watermark`) | P2 |
| `Item` / `Item Price` / `Stock Ledger Entry` | Product/service classification & verified COGS valuation | Incremental | P3 |

## 2. Minimum Required Read-Only Fields

- **Sales Order:** `name`, `customer`, `transaction_date`, `delivery_date`, `status`, `docstatus`, `currency`, `conversion_rate`, `net_total`, `grand_total`, `project`, `sales_team` (child), `modified`
- **Sales Invoice:** `name`, `customer`, `posting_date`, `due_date`, `status`, `docstatus`, `is_return`, `return_against`, `currency`, `net_total`, `total_taxes_and_charges`, `grand_total`, `outstanding_amount`, `project`, `modified`
- **Payment Entry:** `name`, `payment_type`, `party_type`, `party`, `posting_date`, `paid_amount`, `received_amount`, `docstatus`, `references` (`reference_doctype`, `reference_name`, `allocated_amount`), `modified`
- **Quotation:** `name`, `quotation_to`, `party_name`, `transaction_date`, `status`, `docstatus`, `grand_total`, `modified`
- **Purchase Invoice:** `name`, `supplier`, `posting_date`, `docstatus`, `is_return`, `net_total`, `grand_total`, `project`, `modified`

## 3. Incremental Sync & Safety Rules

1. Dedicated **read-only** ERPNext API role (`Director Analytics Reader`) with zero write/submit/cancel permissions.
2. Watermark-based polling with 5-minute overlap (`ERPNEXT_SYNC_OVERLAP_MINUTES`) stored in `sync_logs`.
3. Idempotent `UPSERT` by `(doctype, docname)` into additive local tables (`erp_financial_snapshots`).
4. Zero live ERPNext API requests during dashboard rendering, filtering, or export.
5. Soft-handle cancelled docs (`docstatus = 2`) and credit notes (`is_return = 1`) — never delete audit history.

## 4. Reconciliation & Double-Counting Guards

- **Booked vs Billed vs Collected** are reported as strictly separate metrics (never summed together).
- **Returns / Credit Notes** (`is_return = 1`) subtract from gross billed sales to yield **Net Billed Sales**.
- **Payments** aggregate `Payment Entry Reference.allocated_amount` (not parent `grand_total`) when matching to invoices to prevent multi-invoice double counting.
- **Currency** conversion uses ERPNext posting `conversion_rate` to INR; missing exchange rates are flagged, not assumed `1.0`.
- **Unavailable Cost Data** renders as `Unavailable`, never `0`, so gross margin cannot be artificially inflated to `100%`.

## 5. Authorization Checklist Before Phase 3

- [ ] IT verifies read-only API permissions for each DocType above on ERPNext staging/production.
- [ ] Finance signs off on recognition dates (`posting_date` vs `transaction_date`), return treatment, and discount definitions.
- [ ] Finance confirms authoritative source for direct service costs / COGS.
- [ ] Sample 3-month reconciliation validated against ERPNext Trial Balance / Accounts Receivable report (variance = ₹0.00).
