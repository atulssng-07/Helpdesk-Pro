# Call Disposition Dictionary

Stored in `director_call_attributions` (original `runo_call_logs` rows remain immutable). Every create/update/correction writes an immutable snapshot into `director_call_attribution_audit`.

## Allowed Dispositions

| Key | Label | Notes |
| --- | --- | --- |
| `new_sales_enquiry` | New sales enquiry | Eligible for `is_qualified_enquiry = true` and `opportunity_key` |
| `existing_customer_support` | Existing customer support | Standard support call |
| `service_complaint` | Service complaint | Eligible to link to an existing or newly created Work Order |
| `amc_enquiry` | AMC enquiry | Contract renewal or new AMC discussion |
| `warranty_enquiry` | Warranty enquiry | Serial/warranty verification request |
| `quotation_followup` | Quotation follow-up | Reuse same `opportunity_key` as original enquiry |
| `payment_followup` | Payment follow-up | Follow-up only; authoritative payment status requires ERPNext sync |
| `general_followup` | General follow-up | Routine relationship check-in |
| `no_answer` | No answer | Confirmed no-answer outcome |
| `wrong_number` | Wrong number | Excluded from qualified opportunity counts |
| `other` | Other | Add explanatory notes |
| `unclassified` | Unclassified | Default until reviewed; surfaced in Action Queue |

## Service Entitlement (Separate from Billing)

`chargeable` | `amc` | `warranty` | `complimentary` | `unclassified`

- Chargeable service does **not** mean paid.
- AMC / Warranty / Complimentary service is **not** a financial loss.

## Billing Status (Separate from Entitlement)

`not_invoiced` | `invoiced` | `outstanding` | `partially_paid` | `paid` | `unknown`

Default is `unknown` until verified against an authoritative invoice/payment record.
