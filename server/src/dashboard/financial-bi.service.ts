/**
 * Phase 3 — Director ERPNext Financial Intelligence Analytics.
 *
 * Accounting & safety invariants:
 *  - ZERO outbound calls to ERPNext during reads; strictly local PostgreSQL.
 *  - Excludes drafts (docstatus=0) and cancelled docs (docstatus=2) from totals.
 *  - Subtracts submitted Credit Notes / Returns (is_return=true) from Gross Billed Sales.
 *  - Aggregates Collections from `erp_payment_allocations.allocated_amount_base`
 *    (NEVER double counts multi-invoice Payment Entries).
 *  - Unavailable cost data returns `null` (displayed as `Unavailable`), NEVER `0`.
 *  - Unavailable targets return `null`, NEVER fabricated targets.
 *  - Clearly separates: Outstanding Payments vs Actual Losses vs Estimated Opportunities vs Unavailable Data.
 *  - Writes an immutable audit log entry on every financial read.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Access } from '../auth/permissions.js';
import { level } from '../auth/permissions.js';
import type { Db } from '../db/client.js';
import { directorFinancialAudit } from '../db/schema.js';
import { HttpError, invalid } from '../lib/errors.js';
import { todayIn } from '../assets/assets.service.js';
import { PERIOD_PRESETS, resolvePeriod, type DirectorCtx } from './director.service.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const querySchema = z.object({
  preset: z.enum(PERIOD_PRESETS).default('last_month'),
  from: z.string().regex(DAY_RE).optional(),
  to: z.string().regex(DAY_RE).optional(),
  customerId: z.coerce.number().int().positive().optional(),
  department: z.string().trim().max(140).optional(),
  project: z.string().trim().max(140).optional(),
});

/** Strict financial RBAC: requires Admin or explicit company-wide (`all`) Ticket:report + AMC Contract:read. */
export function canAccessFinancialBi(access: Access): boolean {
  if (access.isAdmin) return true;
  return (
    level(access, 'Ticket', 'report') === 'all' &&
    level(access, 'AMC Contract', 'read') === 'all'
  );
}

/** Pure helper: returns null when cost data is unavailable (NEVER inflates margin to 100%). */
export function computeGrossProfit(netSales: number, verifiedCost: number | null): { grossProfit: number | null; grossMarginPct: number | null } {
  if (verifiedCost === null) return { grossProfit: null, grossMarginPct: null };
  const gp = Math.round((netSales - verifiedCost) * 100) / 100;
  const pct = netSales > 0 ? Math.round((gp / netSales) * 1000) / 10 : null;
  return { grossProfit: gp, grossMarginPct: pct };
}

const rows = async <T>(db: Db, q: SQL) => (await db.execute(q)).rows as T[];
const one = async <T>(db: Db, q: SQL) => (await rows<T>(db, q))[0];

export async function getFinancialIntelligence(
  db: Db,
  ctx: DirectorCtx,
  rawQuery: Record<string, unknown>,
  opts: { liveSyncEnabled?: boolean } = {},
) {
  if (!canAccessFinancialBi(ctx.access)) {
    throw new HttpError(403, 'Not permitted: Financial Intelligence requires explicit company-wide authorization.');
  }
  const cleaned = Object.fromEntries(Object.entries(rawQuery).filter(([, v]) => v !== '' && v !== undefined));
  const parsed = querySchema.safeParse(cleaned);
  if (!parsed.success) throw invalid({ filters: 'Check financial filter values.' });
  const f = parsed.data;
  const today = todayIn(ctx.timezone);
  const period = resolvePeriod(f.preset, today, f.from, f.to);

  // Immutable read audit log
  await db.insert(directorFinancialAudit).values({
    actorUserId: ctx.userId,
    action: 'read_financial_intelligence',
    filtersJson: { ...f, from: period.from, to: period.to },
  });

  const dimFilter = sql`
    ${f.customerId ? sql`and d.customer_id = ${f.customerId}` : sql``}
    ${f.department ? sql`and d.department = ${f.department}` : sql``}
    ${f.project ? sql`and d.project_name = ${f.project}` : sql``}
  `;
  const inPeriod = (from: string, to: string) => sql`d.posting_date between ${from}::date and ${to}::date`;

  const [
    salesRow,
    prevSalesRow,
    collectionsRow,
    receivablesRow,
    costRow,
    targetRow,
    aging,
    trend,
    byCustomer,
    byProject,
    byDepartment,
    byServiceClass,
    funnelRow,
    documents,
    reconRow,
  ] = await Promise.all([
    one<Record<string, number>>(db, sql`
      select
        coalesce(sum(d.base_net_total) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1 and not d.is_return), 0)::float as "grossBilled",
        coalesce(sum(abs(d.base_net_total)) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1 and d.is_return), 0)::float as "creditNotes",
        coalesce(sum(d.base_tax_total) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1 and not d.is_return), 0)::float as "taxCollected",
        coalesce(sum(d.base_net_total) filter (where d.doctype = 'Sales Order' and d.docstatus = 1), 0)::float as "bookedSalesOrders",
        count(*) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 2)::int as "cancelledInvoices",
        count(*) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 0)::int as "draftInvoices"
      from erp_financial_documents d
      where ${inPeriod(period.from, period.to)} ${dimFilter}
    `),
    one<Record<string, number>>(db, sql`
      select
        (coalesce(sum(d.base_net_total) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1 and not d.is_return), 0)
         - coalesce(sum(abs(d.base_net_total)) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1 and d.is_return), 0))::float as "netBilled"
      from erp_financial_documents d
      where ${inPeriod(period.comparisonFrom, period.comparisonTo)} ${dimFilter}
    `),
    one<{ collected: number; allocCount: number }>(db, sql`
      select
        coalesce(sum(pa.allocated_amount_base), 0)::float as collected,
        count(*)::int as "allocCount"
      from erp_payment_allocations pa
      join erp_financial_documents pe on pe.doctype = 'Payment Entry' and pe.docname = pa.payment_docname and pe.docstatus = 1
      left join erp_financial_documents d on d.doctype = pa.reference_doctype and d.docname = pa.reference_name
      where pa.posting_date between ${period.from}::date and ${period.to}::date
        ${f.customerId ? sql`and d.customer_id = ${f.customerId}` : sql``}
        ${f.department ? sql`and d.department = ${f.department}` : sql``}
        ${f.project ? sql`and d.project_name = ${f.project}` : sql``}
    `),
    one<{ outstanding: number; overdue: number; openInvoices: number }>(db, sql`
      select
        coalesce(sum(d.base_outstanding_amount), 0)::float as outstanding,
        coalesce(sum(d.base_outstanding_amount) filter (where d.due_date is not null and d.due_date < ${today}::date), 0)::float as overdue,
        count(*) filter (where d.base_outstanding_amount > 0)::int as "openInvoices"
      from erp_financial_documents d
      where d.doctype = 'Sales Invoice' and d.docstatus = 1 and not d.is_return and d.base_outstanding_amount > 0
        ${dimFilter}
    `),
    one<{ verifiedCost: number | null; costDocs: number }>(db, sql`
      select
        case when count(*) filter (where d.cost_verified) > 0
          then coalesce(sum(case when d.is_return then -abs(d.base_net_total) else d.base_net_total end) filter (where d.cost_verified), 0)::float
          else null end as "verifiedCost",
        count(*) filter (where d.cost_verified)::int as "costDocs"
      from erp_financial_documents d
      where d.doctype = 'Purchase Invoice' and d.docstatus = 1 and ${inPeriod(period.from, period.to)} ${dimFilter}
    `),
    one<{ targetNetSales: number | null }>(db, sql`
      select sum(target_net_sales)::float as "targetNetSales"
      from director_financial_targets
      where period_month between ${period.from.slice(0, 7)} and ${period.to.slice(0, 7)}
        and approved_at is not null
        ${f.department ? sql`and department = ${f.department}` : sql``}
    `),
    rows<{ bucket: string; amount: number; count: number }>(db, sql`
      select b.bucket,
        coalesce(sum(d.base_outstanding_amount), 0)::float as amount,
        count(d.id)::int as count
      from (values (1, 'Current', -99999, 0), (2, '1-30 days', 1, 30), (3, '31-60 days', 31, 60), (4, '61-90 days', 61, 90), (5, '90+ days', 91, 99999)) b(ord, bucket, lo, hi)
      left join erp_financial_documents d
        on d.doctype = 'Sales Invoice' and d.docstatus = 1 and not d.is_return and d.base_outstanding_amount > 0
        and d.due_date is not null
        and (${today}::date - d.due_date) between b.lo and b.hi
        ${dimFilter}
      group by b.ord, b.bucket order by b.ord
    `),
    rows<{ day: string; netBilled: number; collected: number }>(db, sql`
      with days as (
        select distinct posting_date::text as day from erp_financial_documents d where ${inPeriod(period.from, period.to)} ${dimFilter}
        union
        select distinct posting_date::text as day from erp_payment_allocations where posting_date between ${period.from}::date and ${period.to}::date
      )
      select days.day,
        coalesce((
          select sum(case when d.is_return then -abs(d.base_net_total) else d.base_net_total end)
          from erp_financial_documents d
          where d.doctype = 'Sales Invoice' and d.docstatus = 1 and d.posting_date::text = days.day ${dimFilter}
        ), 0)::float as "netBilled",
        coalesce((
          select sum(pa.allocated_amount_base)
          from erp_payment_allocations pa
          join erp_financial_documents pe on pe.doctype = 'Payment Entry' and pe.docname = pa.payment_docname and pe.docstatus = 1
          where pa.posting_date::text = days.day
        ), 0)::float as collected
      from days order by days.day
    `),
    rows<{ customer: string; netBilled: number; verifiedCost: number | null; outstanding: number }>(db, sql`
      select coalesce(nullif(d.erp_customer, ''), 'Unmapped') as customer,
        coalesce(sum(case when d.doctype = 'Sales Invoice' and d.docstatus = 1 then (case when d.is_return then -abs(d.base_net_total) else d.base_net_total end) else 0 end), 0)::float as "netBilled",
        case when count(*) filter (where d.doctype = 'Purchase Invoice' and d.cost_verified) > 0
          then sum(case when d.doctype = 'Purchase Invoice' and d.cost_verified then d.base_net_total else 0 end)::float
          else null end as "verifiedCost",
        coalesce(sum(d.base_outstanding_amount) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1 and not d.is_return), 0)::float as outstanding
      from erp_financial_documents d
      where ${inPeriod(period.from, period.to)} ${dimFilter}
      group by 1 order by "netBilled" desc limit 10
    `),
    rows<{ project: string; netBilled: number; verifiedCost: number | null }>(db, sql`
      select coalesce(nullif(d.project_name, ''), 'Unassigned') as project,
        coalesce(sum(case when d.doctype = 'Sales Invoice' and d.docstatus = 1 then (case when d.is_return then -abs(d.base_net_total) else d.base_net_total end) else 0 end), 0)::float as "netBilled",
        case when count(*) filter (where d.doctype = 'Purchase Invoice' and d.cost_verified) > 0
          then sum(case when d.doctype = 'Purchase Invoice' and d.cost_verified then d.base_net_total else 0 end)::float
          else null end as "verifiedCost"
      from erp_financial_documents d
      where ${inPeriod(period.from, period.to)} ${dimFilter}
      group by 1 order by "netBilled" desc limit 10
    `),
    rows<{ department: string; netBilled: number; verifiedCost: number | null }>(db, sql`
      select coalesce(nullif(d.department, ''), 'Unassigned') as department,
        coalesce(sum(case when d.doctype = 'Sales Invoice' and d.docstatus = 1 then (case when d.is_return then -abs(d.base_net_total) else d.base_net_total end) else 0 end), 0)::float as "netBilled",
        case when count(*) filter (where d.doctype = 'Purchase Invoice' and d.cost_verified) > 0
          then sum(case when d.doctype = 'Purchase Invoice' and d.cost_verified then d.base_net_total else 0 end)::float
          else null end as "verifiedCost"
      from erp_financial_documents d
      where ${inPeriod(period.from, period.to)} ${dimFilter}
      group by 1 order by "netBilled" desc limit 10
    `),
    rows<{ classification: string; netBilled: number; count: number }>(db, sql`
      select d.service_classification as classification,
        coalesce(sum(case when d.is_return then -abs(d.base_net_total) else d.base_net_total end), 0)::float as "netBilled",
        count(*)::int as count
      from erp_financial_documents d
      where d.doctype = 'Sales Invoice' and d.docstatus = 1 and ${inPeriod(period.from, period.to)} ${dimFilter}
      group by 1 order by "netBilled" desc
    `),
    one<Record<string, number>>(db, sql`
      select
        count(*) filter (where d.doctype = 'Quotation' and d.docstatus = 1)::int as quotations,
        count(*) filter (where d.doctype = 'Sales Order' and d.docstatus = 1)::int as "salesOrders",
        count(*) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1 and not d.is_return)::int as invoices,
        count(*) filter (where d.doctype = 'Payment Entry' and d.docstatus = 1)::int as payments
      from erp_financial_documents d
      where ${inPeriod(period.from, period.to)} ${dimFilter}
    `),
    rows<Record<string, unknown>>(db, sql`
      select d.id, d.doctype, d.docname, d.docstatus, d.is_return as "isReturn", d.return_against as "returnAgainst",
        d.status, d.erp_customer as customer, d.project_name as project, d.department,
        d.posting_date::text as "postingDate", d.due_date::text as "dueDate",
        d.currency, d.conversion_rate::float as "conversionRate",
        d.base_net_total::float as "baseNetTotal", d.base_tax_total::float as "baseTaxTotal",
        d.base_grand_total::float as "baseGrandTotal", d.base_outstanding_amount::float as "baseOutstandingAmount",
        d.service_classification as "serviceClassification"
      from erp_financial_documents d
      where ${inPeriod(period.from, period.to)} ${dimFilter}
      order by d.posting_date desc, d.id desc limit 40
    `),
    one<{ totalDocs: number; lastSyncedAt: string | null }>(db, sql`
      select count(*)::int as "totalDocs", max(synced_at)::text as "lastSyncedAt" from erp_financial_documents
    `),
  ]);

  const grossBilled = salesRow?.grossBilled ?? 0;
  const creditNotes = salesRow?.creditNotes ?? 0;
  const netBilled = Math.round((grossBilled - creditNotes) * 100) / 100;
  const prevNetBilled = prevSalesRow?.netBilled ?? 0;
  const verifiedCost = costRow?.verifiedCost ?? null;
  const { grossProfit, grossMarginPct } = computeGrossProfit(netBilled, verifiedCost);
  const target = targetRow?.targetNetSales ?? null;
  const targetAchievementPct = target && target > 0 ? Math.round((netBilled / target) * 1000) / 10 : null;
  const totalDocs = reconRow?.totalDocs ?? 0;
  const hasFinancialData = totalDocs > 0;

  return {
    generatedAt: new Date().toISOString(),
    period,
    liveSyncEnabled: Boolean(opts.liveSyncEnabled),
    dataStatus: hasFinancialData ? 'available' : 'unavailable',
    lastSyncedAt: reconRow?.lastSyncedAt ?? null,
    currency: 'INR',
    kpis: {
      grossBilled: hasFinancialData ? grossBilled : null,
      creditNotes: hasFinancialData ? creditNotes : null,
      netBilled: hasFinancialData ? netBilled : null,
      taxCollected: hasFinancialData ? (salesRow?.taxCollected ?? 0) : null,
      bookedSalesOrders: hasFinancialData ? (salesRow?.bookedSalesOrders ?? 0) : null,
      actualCollections: hasFinancialData ? (collectionsRow?.collected ?? 0) : null,
      outstandingReceivables: hasFinancialData ? (receivablesRow?.outstanding ?? 0) : null,
      overdueReceivables: hasFinancialData ? (receivablesRow?.overdue ?? 0) : null,
      openInvoices: receivablesRow?.openInvoices ?? 0,
      cancelledInvoicesExcluded: salesRow?.cancelledInvoices ?? 0,
      draftInvoicesExcluded: salesRow?.draftInvoices ?? 0,
      verifiedCost,
      grossProfit,
      grossMarginPct,
      targetNetSales: target,
      targetAchievementPct,
    },
    comparison: {
      prevNetBilled: hasFinancialData ? prevNetBilled : null,
    },
    distinction: {
      outstandingPayments: hasFinancialData ? (receivablesRow?.outstanding ?? 0) : null,
      actualRealizedLosses: hasFinancialData ? creditNotes : null,
      estimatedOpportunities: null,
      estimatedOpportunitiesNote: 'Not computed without Finance-approved attribution rules.',
      unavailableData: [
        ...(opts.liveSyncEnabled ? [] : ['Live ERPNext financial API sync is disabled (credentials/permissions pending approval).']),
        ...(verifiedCost === null ? ['Verified COGS / direct service expenses are unavailable (shown as Unavailable, never ₹0).'] : []),
        ...(target === null ? ['Approved sales target is not configured for this period.'] : []),
      ],
    },
    aging,
    trend,
    byCustomer: byCustomer.map((r) => ({ ...r, ...computeGrossProfit(r.netBilled, r.verifiedCost) })),
    byProject: byProject.map((r) => ({ ...r, ...computeGrossProfit(r.netBilled, r.verifiedCost) })),
    byDepartment: byDepartment.map((r) => ({ ...r, ...computeGrossProfit(r.netBilled, r.verifiedCost) })),
    byServiceClass,
    funnel: funnelRow ?? { quotations: 0, salesOrders: 0, invoices: 0, payments: 0 },
    documents,
    reconciliation: {
      totalCachedDocs: totalDocs,
      paymentAllocationsCount: collectionsRow?.allocCount ?? 0,
      cancelledExcluded: salesRow?.cancelledInvoices ?? 0,
      draftsExcluded: salesRow?.draftInvoices ?? 0,
    },
  };
}
