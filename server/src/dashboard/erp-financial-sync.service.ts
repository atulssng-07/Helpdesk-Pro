/**
 * Phase 3 — Incremental, read-only ERPNext financial synchronization engine.
 *
 * Safety invariants:
 *  - Read-only (`client.list` / `client.getDoc` only; NEVER writes to ERPNext).
 *  - Disabled by default (`enabled: false`) so zero outbound calls occur until
 *    IT/Finance explicitly authorize ERPNext financial API access.
 *  - Idempotent UPSERT by `(doctype, docname)` and `(payment_docname, reference_doctype, reference_name)`.
 *  - Multi-currency normalized strictly via ERPNext `conversion_rate` (never assumes 1.0 when missing/zero).
 */
import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { customers, erpFinancialDocuments, erpPaymentAllocations, syncLogs, type ErpFinDoctype } from '../db/schema.js';
import type { ErpnextClient } from '../erpnext/client.js';

export type SyncFinResult = {
  skipped: boolean;
  reason?: string;
  upserted: number;
  allocationsUpserted: number;
  errors: string[];
};

const num = (v: unknown, fallback = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());

/** Pure normalizer: converts an ERPNext document into INR base amounts using explicit conversion_rate. */
export function normalizeErpFinancialRow(doctype: ErpFinDoctype, raw: Record<string, unknown>) {
  const docname = str(raw.name);
  if (!docname) throw new Error(`${doctype} row missing docname`);

  const currency = str(raw.currency) || 'INR';
  const rateRaw = raw.conversion_rate === undefined || raw.conversion_rate === null
    ? (currency === 'INR' ? 1 : 0)
    : num(raw.conversion_rate, 0);
  if (rateRaw <= 0) {
    throw new Error(`${doctype} ${docname} has invalid/missing conversion_rate for currency ${currency}`);
  }

  const netTotal = num(raw.net_total ?? raw.paid_amount ?? raw.received_amount, 0);
  const taxTotal = num(raw.total_taxes_and_charges, 0);
  const grandTotal = num(raw.grand_total ?? raw.paid_amount ?? raw.received_amount, netTotal + taxTotal);
  const baseNetTotal = raw.base_net_total !== undefined ? num(raw.base_net_total, 0) : Math.round(netTotal * rateRaw * 100) / 100;
  const baseTaxTotal = raw.base_total_taxes_and_charges !== undefined ? num(raw.base_total_taxes_and_charges, 0) : Math.round(taxTotal * rateRaw * 100) / 100;
  const baseGrandTotal = raw.base_grand_total !== undefined ? num(raw.base_grand_total, 0) : Math.round(grandTotal * rateRaw * 100) / 100;
  const baseOutstanding = raw.outstanding_amount !== undefined
    ? (raw.base_outstanding_amount !== undefined ? num(raw.base_outstanding_amount, 0) : Math.round(num(raw.outstanding_amount, 0) * rateRaw * 100) / 100)
    : 0;

  return {
    doctype,
    docname,
    docstatus: num(raw.docstatus, 1),
    isReturn: Boolean(Number(raw.is_return ?? 0) === 1 || raw.is_return === true),
    returnAgainst: str(raw.return_against) || null,
    status: str(raw.status),
    erpCustomer: str(raw.customer ?? raw.party_name ?? raw.party ?? raw.supplier),
    projectName: str(raw.project),
    department: str(raw.department),
    postingDate: str(raw.posting_date ?? raw.transaction_date).slice(0, 10) || '1970-01-01',
    dueDate: str(raw.due_date).slice(0, 10) || null,
    currency,
    conversionRate: rateRaw,
    netTotal,
    taxTotal,
    grandTotal,
    baseNetTotal,
    baseTaxTotal,
    baseGrandTotal,
    baseOutstandingAmount: baseOutstanding,
    costVerified: doctype === 'Purchase Invoice' && num(raw.docstatus, 1) === 1,
    sourceModifiedAt: raw.modified ? new Date(String(raw.modified)) : null,
  };
}

export async function runErpFinancialSync(params: {
  db: Db;
  client: ErpnextClient;
  enabled: boolean;
  since?: string;
}): Promise<SyncFinResult> {
  if (!params.enabled) {
    return { skipped: true, reason: 'ERPNEXT_FINANCE_SYNC_ENABLED is false.', upserted: 0, allocationsUpserted: 0, errors: [] };
  }
  if (!params.client.isConfigured()) {
    return { skipped: true, reason: 'ERPNext API credentials are not configured.', upserted: 0, allocationsUpserted: 0, errors: [] };
  }

  const startedAt = new Date();
  let upserted = 0;
  let allocationsUpserted = 0;
  const errors: string[] = [];

  const custRows = await params.db.select({ id: customers.id, erpnextId: customers.erpnextId }).from(customers);
  const custByErp = new Map(custRows.map((c) => [c.erpnextId, c.id]));
  const filters = params.since ? [['modified', '>=', params.since]] : [];

  const specs: { doctype: ErpFinDoctype; fields: string[] }[] = [
    { doctype: 'Quotation', fields: ['name', 'docstatus', 'status', 'party_name', 'transaction_date', 'currency', 'conversion_rate', 'net_total', 'total_taxes_and_charges', 'grand_total', 'modified'] },
    { doctype: 'Sales Order', fields: ['name', 'docstatus', 'status', 'customer', 'project', 'transaction_date', 'delivery_date', 'currency', 'conversion_rate', 'net_total', 'total_taxes_and_charges', 'grand_total', 'modified'] },
    { doctype: 'Sales Invoice', fields: ['name', 'docstatus', 'is_return', 'return_against', 'status', 'customer', 'project', 'posting_date', 'due_date', 'currency', 'conversion_rate', 'net_total', 'total_taxes_and_charges', 'grand_total', 'outstanding_amount', 'modified'] },
    { doctype: 'Payment Entry', fields: ['name', 'docstatus', 'status', 'party', 'posting_date', 'currency', 'paid_amount', 'received_amount', 'modified'] },
    { doctype: 'Purchase Invoice', fields: ['name', 'docstatus', 'is_return', 'status', 'supplier', 'project', 'posting_date', 'due_date', 'currency', 'conversion_rate', 'net_total', 'total_taxes_and_charges', 'grand_total', 'modified'] },
  ];

  for (const spec of specs) {
    try {
      for await (const raw of params.client.list(spec.doctype, spec.fields, filters, 'modified asc')) {
        try {
          const norm = normalizeErpFinancialRow(spec.doctype, raw);
          const customerId = norm.erpCustomer ? (custByErp.get(norm.erpCustomer) ?? null) : null;
          await params.db
            .insert(erpFinancialDocuments)
            .values({ ...norm, customerId, syncedAt: new Date() })
            .onConflictDoUpdate({
              target: [erpFinancialDocuments.doctype, erpFinancialDocuments.docname],
              set: {
                docstatus: norm.docstatus,
                isReturn: norm.isReturn,
                returnAgainst: norm.returnAgainst,
                status: norm.status,
                customerId,
                erpCustomer: norm.erpCustomer,
                projectName: norm.projectName,
                department: norm.department,
                postingDate: norm.postingDate,
                dueDate: norm.dueDate,
                currency: norm.currency,
                conversionRate: norm.conversionRate,
                netTotal: norm.netTotal,
                taxTotal: norm.taxTotal,
                grandTotal: norm.grandTotal,
                baseNetTotal: norm.baseNetTotal,
                baseTaxTotal: norm.baseTaxTotal,
                baseGrandTotal: norm.baseGrandTotal,
                baseOutstandingAmount: norm.baseOutstandingAmount,
                costVerified: norm.costVerified,
                sourceModifiedAt: norm.sourceModifiedAt,
                syncedAt: new Date(),
              },
            });
          upserted += 1;

          // Fetch child payment references for submitted Payment Entries to prevent double counting
          if (spec.doctype === 'Payment Entry' && norm.docstatus === 1) {
            const fullDoc = await params.client.getDoc('Payment Entry', norm.docname);
            const refs = Array.isArray(fullDoc.references) ? (fullDoc.references as Record<string, unknown>[]) : [];
            for (const ref of refs) {
              const refDt = str(ref.reference_doctype);
              const refName = str(ref.reference_name);
              const alloc = Math.round(num(ref.allocated_amount, 0) * norm.conversionRate * 100) / 100;
              if (!refDt || !refName) continue;
              await params.db
                .insert(erpPaymentAllocations)
                .values({
                  paymentDocname: norm.docname,
                  referenceDoctype: refDt,
                  referenceName: refName,
                  allocatedAmountBase: alloc,
                  postingDate: norm.postingDate,
                })
                .onConflictDoUpdate({
                  target: [erpPaymentAllocations.paymentDocname, erpPaymentAllocations.referenceDoctype, erpPaymentAllocations.referenceName],
                  set: { allocatedAmountBase: alloc, postingDate: norm.postingDate },
                });
              allocationsUpserted += 1;
            }
          }
        } catch (rowErr) {
          errors.push(`${spec.doctype}: ${(rowErr as Error).message}`);
        }
      }
    } catch (docErr) {
      errors.push(`${spec.doctype} list failed: ${(docErr as Error).message}`);
    }
  }

  await params.db.insert(syncLogs).values({
    source: 'erpnext',
    entity: 'financials',
    direction: 'in',
    mode: params.since ? 'incremental' : 'full',
    trigger: 'manual',
    status: errors.length ? 'failed' : 'success',
    createdCount: upserted,
    updatedCount: allocationsUpserted,
    message: errors.length ? errors.slice(0, 5).join(' | ') : `Synced ${upserted} docs, ${allocationsUpserted} payment allocations.`,
    startedAt,
    finishedAt: new Date(),
  });

  // Ensure references exist check via no-op read safety
  void eq;
  void sql;
  return { skipped: false, upserted, allocationsUpserted, errors };
}
