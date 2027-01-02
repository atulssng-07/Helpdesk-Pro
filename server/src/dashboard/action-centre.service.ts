/**
 * Phase 7 — Director Escalation, Executive Alerts & Business Action Centre.
 *
 * Strict invariants:
 *  - ZERO duplicate escalation scheduler; reuses existing Escalation Hierarchy V2.
 *  - ZERO outbound emails or external notifications; all 7 ESCALATION_* flags remain false.
 *  - Idempotent alert/action creation via unique `occurrence_key`.
 *  - Immutable audit log (`director_action_audit`) for every action transition.
 *  - Never invents financial impact values; explicitly distinguishes
 *    `confirmed_loss`, `outstanding_receivable`, `estimated_opportunity`, `unavailable`.
 *  - Dynamic server-side RBAC; confidential coaching alerts shown to Admin only.
 */
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Access } from '../auth/permissions.js';
import { level } from '../auth/permissions.js';
import type { Db } from '../db/client.js';
import { directorActionAudit, directorActionItems } from '../db/schema.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { toCsv } from '../lib/csv.js';
import { todayIn } from '../assets/assets.service.js';
import type { DirectorCtx } from './director.service.js';

export const ACTION_STATUSES = ['open', 'acknowledged', 'in_progress', 'blocked', 'resolved', 'cancelled'] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];
export const ACTION_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const IMPACT_KINDS = ['confirmed_loss', 'outstanding_receivable', 'estimated_opportunity', 'unavailable'] as const;

export function canAccessActionCentre(access: Access): boolean {
  if (access.isAdmin) return true;
  return (
    level(access, 'Escalation', 'report') === 'all' ||
    level(access, 'Ticket', 'report') === 'all'
  );
}

export const ALLOWED_ACTION_MOVES: Record<ActionStatus, readonly ActionStatus[]> = {
  open: ['acknowledged', 'in_progress', 'blocked', 'resolved', 'cancelled'],
  acknowledged: ['in_progress', 'blocked', 'resolved', 'cancelled'],
  in_progress: ['blocked', 'resolved', 'cancelled'],
  blocked: ['in_progress', 'resolved', 'cancelled'],
  resolved: ['open'], // explicit reopen supported
  cancelled: ['open'],
};

/** Pure transition check. */
export function isValidActionTransition(from: ActionStatus, to: ActionStatus): boolean {
  return ALLOWED_ACTION_MOVES[from].includes(to);
}

const rows = async <T>(db: Db, q: ReturnType<typeof sql>) => (await db.execute(q)).rows as T[];
const one = async <T>(db: Db, q: ReturnType<typeof sql>) => (await rows<T>(db, q))[0];

export async function getActionCentreOverview(db: Db, ctx: DirectorCtx) {
  if (!canAccessActionCentre(ctx.access)) {
    throw new HttpError(403, 'Not permitted: Action Centre requires explicit company-wide reporting access.');
  }
  const today = todayIn(ctx.timezone);

  const [alertCounts, items, byDepartment, hierarchyV2, audits] = await Promise.all([
    one<Record<string, number>>(db, sql`
      select
        (select count(*)::int from escalations where status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS')) as "activeEscalations",
        (select count(*)::int from escalations where status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS') and coalesce(context_snapshot->'hierarchyV2'->>'currentLevel','') = '3') as "l3Escalations",
        (select count(*)::int from tickets where deleted_at is null and status not in ('Resolved','Closed','Cancelled','On Hold: Customer','On Hold: Material') and resolution_due_at < now()) as "overdueWorkOrders",
        (select count(*)::int from runo_call_logs r left join director_call_attributions a on a.call_id = r.id where r.direction = 'missed' and coalesce(a.callback_status, 'pending') in ('pending','overdue')) as "pendingCallbacks",
        (select count(*)::int from erp_financial_documents where doctype = 'Sales Invoice' and docstatus = 1 and not is_return and base_outstanding_amount > 0 and due_date is not null and due_date < ${today}::date) as "overdueInvoices",
        (select count(*)::int from amc_contracts where deleted_at is null and not is_draft and renewed_by_id is null and end_date between ${today}::date and ${today}::date + 30) as "expiringAmc30",
        (select count(*)::int from error_logs where status in ('New','Acknowledged','Investigating')) as "openIntegrationErrors",
        ${ctx.access.isAdmin ? sql`(select count(*)::int from employee_improvement_plans where status in ('open','in_progress') and review_due_date is not null and review_due_date < ${today}::date)` : sql`0`} as "overdueCoachingPlans"
    `),
    rows<Record<string, unknown>>(db, sql`
      select
        a.id, a.occurrence_key as "occurrenceKey", a.title, a.category, a.severity,
        a.source_system as "sourceSystem", a.source_ref as "sourceRef",
        a.escalation_id as "escalationId", a.department,
        a.owner_user_id as "ownerUserId", u.full_name as "ownerName",
        a.recommended_action as "recommendedAction",
        a.due_date::text as "dueDate", a.status,
        a.verified_financial_impact::float as "verifiedFinancialImpact",
        a.impact_kind as "impactKind", a.confidence,
        a.resolution_note as "resolutionNote",
        a.resolved_at::text as "resolvedAt",
        a.updated_at::text as "updatedAt"
      from director_action_items a
      left join users u on u.id = a.owner_user_id
      order by
        case a.severity when 'critical' then 1 when 'high' then 2 when 'medium' then 3 else 4 end,
        a.updated_at desc
      limit 100
    `),
    rows<{ department: string; open: number; resolved: number }>(db, sql`
      select coalesce(nullif(department, ''), 'Unassigned') as department,
        count(*) filter (where status in ('open','acknowledged','in_progress','blocked'))::int as open,
        count(*) filter (where status = 'resolved')::int as resolved
      from director_action_items
      group by 1 order by open desc, resolved desc
    `),
    one<{ l1: number; l2: number; l3: number }>(db, sql`
      select
        count(*) filter (where status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS') and coalesce(context_snapshot->'hierarchyV2'->>'currentLevel','') = '1')::int as l1,
        count(*) filter (where status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS') and coalesce(context_snapshot->'hierarchyV2'->>'currentLevel','') = '2')::int as l2,
        count(*) filter (where status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS') and coalesce(context_snapshot->'hierarchyV2'->>'currentLevel','') = '3')::int as l3
      from escalations
    `),
    ctx.access.isAdmin
      ? db.select().from(directorActionAudit).orderBy(desc(directorActionAudit.createdAt)).limit(25)
      : Promise.resolve([]),
  ]);

  const counts = alertCounts ?? {
    activeEscalations: 0,
    l3Escalations: 0,
    overdueWorkOrders: 0,
    pendingCallbacks: 0,
    overdueInvoices: 0,
    expiringAmc30: 0,
    openIntegrationErrors: 0,
    overdueCoachingPlans: 0,
  };

  const liveAlerts = [
    { key: 'l3_escalations', title: 'Level 3 Director Escalations', count: counts.l3Escalations, severity: counts.l3Escalations ? 'critical' : 'low', source: 'Escalation Hierarchy V2', link: '/escalations' },
    { key: 'overdue_work_orders', title: 'Overdue Work Orders (excl. external holds)', count: counts.overdueWorkOrders, severity: counts.overdueWorkOrders ? 'high' : 'low', source: 'HelpDesk Pro Tickets', link: '/tickets?overdue=1' },
    { key: 'pending_callbacks', title: 'Missed Calls Pending Callback', count: counts.pendingCallbacks, severity: counts.pendingCallbacks ? 'high' : 'low', source: 'Runo T-1 BI', link: '/call-management' },
    { key: 'overdue_invoices', title: 'Overdue Sales Invoices', count: counts.overdueInvoices, severity: counts.overdueInvoices ? 'high' : 'low', source: 'ERPNext Cache', link: '/home?view=director' },
    { key: 'expiring_amc', title: 'AMC Contracts Expiring ≤30 Days', count: counts.expiringAmc30, severity: counts.expiringAmc30 ? 'medium' : 'low', source: 'AMC Contracts', link: '/home?view=amc' },
    { key: 'integration_errors', title: 'Open Integration Errors', count: counts.openIntegrationErrors, severity: counts.openIntegrationErrors ? 'high' : 'low', source: 'Error Logs', link: '/system/error-logs' },
  ];
  if (ctx.access.isAdmin) {
    liveAlerts.push({
      key: 'overdue_coaching',
      title: 'Confidential Coaching Reviews Overdue',
      count: counts.overdueCoachingPlans,
      severity: counts.overdueCoachingPlans ? 'medium' : 'low',
      source: 'Phase 6 Coaching (Admin Only)',
      link: '/home?view=director',
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    notificationsEnabled: false,
    schedulerNote: 'Reuses existing Escalation Hierarchy V2 (Day 1 Coordinator, Day 2 Manager, Day 3 Director). Zero duplicate schedulers; all 7 automation flags remain false.',
    hierarchyV2: hierarchyV2 ?? { l1: 0, l2: 0, l3: 0 },
    alertCounts: counts,
    liveAlerts,
    items,
    byDepartment,
    audits,
  };
}

const createItemSchema = z.object({
  occurrenceKey: z.string().trim().min(3).max(160),
  title: z.string().trim().min(3).max(200),
  category: z.string().trim().min(2).max(60),
  severity: z.enum(ACTION_SEVERITIES).default('medium'),
  sourceSystem: z.string().trim().min(2).max(60),
  sourceRef: z.string().trim().max(120).default(''),
  escalationId: z.number().int().positive().nullable().optional(),
  department: z.string().trim().max(140).default(''),
  ownerUserId: z.number().int().positive().nullable().optional(),
  recommendedAction: z.string().trim().max(2000).default(''),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  verifiedFinancialImpact: z.number().finite().nullable().optional(),
  impactKind: z.enum(IMPACT_KINDS).default('unavailable'),
  confidence: z.enum(['high', 'medium', 'low']).default('medium'),
});

export async function createActionItem(db: Db, ctx: DirectorCtx, rawBody: unknown) {
  if (!ctx.access.isAdmin) {
    throw new HttpError(403, 'Not permitted: only Admin may create executive action items.');
  }
  const parsed = createItemSchema.safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ item: parsed.error.issues[0]?.message ?? 'Invalid action item.' });
  const p = parsed.data;

  return db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(directorActionItems)
      .values({
        occurrenceKey: p.occurrenceKey,
        title: p.title,
        category: p.category,
        severity: p.severity,
        sourceSystem: p.sourceSystem,
        sourceRef: p.sourceRef,
        escalationId: p.escalationId ?? null,
        department: p.department,
        ownerUserId: p.ownerUserId ?? null,
        recommendedAction: p.recommendedAction,
        dueDate: p.dueDate ?? null,
        status: 'open',
        verifiedFinancialImpact: p.verifiedFinancialImpact ?? null,
        impactKind: p.impactKind,
        confidence: p.confidence,
        createdBy: ctx.userId,
      })
      .onConflictDoNothing({ target: directorActionItems.occurrenceKey })
      .returning();

    if (!inserted) {
      throw new HttpError(409, 'Duplicate alert: an action item with this occurrence_key already exists.');
    }

    await tx.insert(directorActionAudit).values({
      actionItemId: inserted.id,
      actorUserId: ctx.userId,
      action: 'created',
      note: p.recommendedAction || p.title,
      beforeJson: null,
      afterJson: inserted,
    });
    return inserted;
  });
}

export async function transitionActionItem(db: Db, ctx: DirectorCtx, itemId: number, rawBody: unknown) {
  const parsed = z.object({
    status: z.enum(ACTION_STATUSES),
    note: z.string().trim().max(2000).default(''),
  }).safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ status: 'Invalid transition payload.' });

  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(directorActionItems).where(eq(directorActionItems.id, itemId)).limit(1);
    if (!existing) throw notFound('Action item');
    if (!ctx.access.isAdmin && existing.ownerUserId !== ctx.userId) {
      throw new HttpError(403, 'Not permitted to modify this action item.');
    }
    const from = existing.status as ActionStatus;
    const to = parsed.data.status;
    if (!isValidActionTransition(from, to)) {
      throw new HttpError(409, `Cannot move action item from ${from} to ${to}.`);
    }

    const [updated] = await tx
      .update(directorActionItems)
      .set({
        status: to,
        resolutionNote: to === 'resolved' ? parsed.data.note : existing.resolutionNote,
        resolvedBy: to === 'resolved' ? ctx.userId : (to === 'open' ? null : existing.resolvedBy),
        resolvedAt: to === 'resolved' ? new Date() : (to === 'open' ? null : existing.resolvedAt),
        updatedAt: new Date(),
      })
      .where(eq(directorActionItems.id, itemId))
      .returning();

    await tx.insert(directorActionAudit).values({
      actionItemId: itemId,
      actorUserId: ctx.userId,
      action: `${from}->${to}`,
      note: parsed.data.note,
      beforeJson: existing,
      afterJson: updated!,
    });
    return updated!;
  });
}

export async function exportActionCentreCsv(db: Db, ctx: DirectorCtx) {
  const ov = await getActionCentreOverview(db, ctx);
  const cols = ['ID', 'Title', 'Category', 'Severity', 'Source', 'Department', 'Status', 'Due Date', 'Impact Kind', 'Verified Impact (INR)', 'Confidence'];
  const data = ov.items.map((r) => ({
    ID: r.id,
    Title: r.title,
    Category: r.category,
    Severity: r.severity,
    Source: r.sourceSystem,
    Department: r.department,
    Status: r.status,
    'Due Date': r.dueDate ?? '',
    'Impact Kind': r.impactKind,
    'Verified Impact (INR)': r.verifiedFinancialImpact ?? 'Unavailable',
    Confidence: r.confidence,
  }));
  return { filename: `director-action-centre-${todayIn(ctx.timezone)}.csv`, csv: toCsv(cols, data) };
}
