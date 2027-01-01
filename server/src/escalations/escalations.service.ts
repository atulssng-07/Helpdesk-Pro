/**
 * Escalation Matrix lifecycle & query service (Phase 3).
 *
 * Lifecycle transitions:
 *   OPEN         -> ACKNOWLEDGED | IN_PROGRESS | RESOLVED | CANCELLED
 *   ACKNOWLEDGED -> IN_PROGRESS  | RESOLVED    | CANCELLED
 *   IN_PROGRESS  -> RESOLVED     | CANCELLED
 *   RESOLVED     -> (terminal)
 *   CANCELLED    -> (terminal)
 *
 * Invariants:
 *  - Acknowledging or resolving an escalation NEVER resolves/closes the underlying Ticket or Service Call.
 *  - Customer, assigned user, and coordinator are derived strictly from the source record (never client-supplied).
 *  - Enforces both Escalation RBAC AND underlying Ticket/Service Call read scope.
 *  - Zero external notifications or delivery jobs created in Phase 3.
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, ilike, isNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import {
  customers,
  escalationActions,
  escalationDeliveries,
  escalations,
  ESCALATION_LEVELS,
  ESCALATION_SOURCE_TYPES,
  ESCALATION_STATUSES,
  ESCALATION_TRIGGERS,
  serviceCalls,
  tickets,
  users,
  type EscalationLevel,
  type EscalationSourceType,
  type EscalationStatus,
  type EscalationTrigger,
} from '../db/schema.js';
import { canOnTicket, level, type Access } from '../auth/permissions.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { buildOccurrenceKey, nextEscalationNo } from './identity.js';
import { assertActiveUsers } from './recipients.js';
import { recordHierarchyV2LifecycleEvent } from './hierarchy-v2.service.js';

export type EscalationRow = typeof escalations.$inferSelect;
export type Viewer = { userId: number; access: Access };

export const ESCALATION_ALLOWED_MOVES: Record<EscalationStatus, readonly EscalationStatus[]> = {
  OPEN: ['ACKNOWLEDGED', 'IN_PROGRESS', 'RESOLVED', 'CANCELLED'],
  ACKNOWLEDGED: ['IN_PROGRESS', 'RESOLVED', 'CANCELLED'],
  IN_PROGRESS: ['RESOLVED', 'CANCELLED'],
  RESOLVED: [],
  CANCELLED: [],
};

export function scopeCondition(viewer: Viewer): SQL {
  if (viewer.access.isAdmin) return sql`true`;
  const escLevel = level(viewer.access, 'Escalation', 'read');
  if (!escLevel) return sql`false`;
  const parts: SQL[] = [];
  if (escLevel === 'own') {
    parts.push(
      sql`(${escalations.assignedUserId} = ${viewer.userId} or ${escalations.coordinatorUserId} = ${viewer.userId} or ${escalations.createdBy} = ${viewer.userId})`,
    );
  }
  // Enforce underlying Ticket / Service Call scope too (Escalation read never bypasses source scope)
  const tLevel = level(viewer.access, 'Ticket', 'read');
  const cLevel = level(viewer.access, 'Service Call', 'read');
  const sourceChecks: SQL[] = [];
  if (tLevel === 'all') sourceChecks.push(sql`${escalations.sourceType} = 'ticket'`);
  else if (tLevel === 'own') {
    sourceChecks.push(
      sql`(${escalations.sourceType} = 'ticket' and exists (select 1 from tickets t0 where t0.id = ${escalations.ticketId} and (t0.agent_id = ${viewer.userId} or t0.created_by = ${viewer.userId})))`,
    );
  }
  if (cLevel === 'all') sourceChecks.push(sql`${escalations.sourceType} = 'service_call'`);
  else if (cLevel === 'own') {
    sourceChecks.push(
      sql`(${escalations.sourceType} = 'service_call' and exists (select 1 from service_calls c0 where c0.id = ${escalations.serviceCallId} and (c0.coordinator_id = ${viewer.userId} or c0.created_by = ${viewer.userId} or exists (select 1 from call_engineers ce0 join engineers e0 on e0.id = ce0.engineer_id where ce0.call_id = c0.id and e0.user_id = ${viewer.userId}))))`,
    );
  }
  if (!sourceChecks.length) return sql`false`;
  parts.push(sql`(${sql.join(sourceChecks, sql` or `)})`);
  return parts.length === 1 ? parts[0]! : and(...parts)!;
}

const listSchema = z.object({
  status: z.enum(ESCALATION_STATUSES).optional().or(z.literal('').transform(() => undefined)),
  activeOnly: z.enum(['true', '1', 'false', '0']).optional().transform((v) => v === 'true' || v === '1'),
  level: z.enum(ESCALATION_LEVELS).optional().or(z.literal('').transform(() => undefined)),
  sourceType: z.enum(ESCALATION_SOURCE_TYPES).optional().or(z.literal('').transform(() => undefined)),
  sourceId: z.coerce.number().int().positive().optional(),
  triggerType: z.enum(ESCALATION_TRIGGERS).optional().or(z.literal('').transform(() => undefined)),
  customerId: z.coerce.number().int().positive().optional(),
  siteId: z.coerce.number().int().positive().optional(),
  assignedUserId: z.coerce.number().int().positive().optional(),
  q: z.string().max(120).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export async function listEscalations(db: Db, rawQuery: Record<string, unknown>, viewer: Viewer) {
  const parsed = listSchema.safeParse(rawQuery);
  if (!parsed.success) throw invalid({ filters: 'Check the filter values.' });
  const q = parsed.data;
  const conds: SQL[] = [scopeCondition(viewer)];
  if (q.activeOnly && (q.status === 'RESOLVED' || q.status === 'CANCELLED')) {
    // Active-only view must never return terminal records even if a conflicting status is supplied.
    conds.push(sql`false`);
  } else if (q.status) {
    conds.push(eq(escalations.status, q.status as EscalationStatus));
  } else if (q.activeOnly) {
    conds.push(sql`${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')`);
  }
  if (q.level) conds.push(eq(escalations.level, q.level as EscalationLevel));
  if (q.sourceType) conds.push(eq(escalations.sourceType, q.sourceType as EscalationSourceType));
  if (q.sourceId) {
    conds.push(
      q.sourceType === 'service_call'
        ? eq(escalations.serviceCallId, q.sourceId)
        : q.sourceType === 'ticket'
          ? eq(escalations.ticketId, q.sourceId)
          : or(eq(escalations.ticketId, q.sourceId), eq(escalations.serviceCallId, q.sourceId))!,
    );
  }
  if (q.triggerType) conds.push(eq(escalations.triggerType, q.triggerType as EscalationTrigger));
  if (q.customerId) conds.push(eq(escalations.customerId, q.customerId));
  if (q.siteId) {
    conds.push(
      sql`((${escalations.sourceType} = 'ticket' and exists (select 1 from tickets ts where ts.id = ${escalations.ticketId} and ts.site_id = ${q.siteId})) or (${escalations.sourceType} = 'service_call' and exists (select 1 from service_calls cs where cs.id = ${escalations.serviceCallId} and cs.site_id = ${q.siteId})))`,
    );
  }
  if (q.assignedUserId) conds.push(eq(escalations.assignedUserId, q.assignedUserId));
  if (q.q?.trim()) {
    const p = `%${q.q.trim()}%`;
    conds.push(or(ilike(escalations.escalationNo, p), ilike(escalations.reason, p), ilike(customers.customerName, p))!);
  }
  const where = and(...conds);
  const offset = (q.page - 1) * q.pageSize;

  const [countRow] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(escalations)
    .innerJoin(customers, eq(customers.id, escalations.customerId))
    .where(where);

  const items = await db
    .select({
      id: escalations.id,
      escalationNo: escalations.escalationNo,
      sourceType: escalations.sourceType,
      ticketId: escalations.ticketId,
      serviceCallId: escalations.serviceCallId,
      customerId: escalations.customerId,
      customerName: customers.customerName,
      assignedUserId: escalations.assignedUserId,
      coordinatorUserId: escalations.coordinatorUserId,
      triggerType: escalations.triggerType,
      level: escalations.level,
      directManagement: escalations.directManagement,
      status: escalations.status,
      reason: escalations.reason,
      slaDeadlineAt: escalations.slaDeadlineAt,
      breachedAt: escalations.breachedAt,
      acknowledgedAt: escalations.acknowledgedAt,
      resolvedAt: escalations.resolvedAt,
      createdAt: escalations.createdAt,
      updatedAt: escalations.updatedAt,
    })
    .from(escalations)
    .innerJoin(customers, eq(customers.id, escalations.customerId))
    .where(where)
    .orderBy(desc(escalations.breachedAt), desc(escalations.id))
    .limit(q.pageSize)
    .offset(offset);

  const total = countRow?.n ?? 0;
  return { items, page: q.page, pageSize: q.pageSize, total, pages: Math.max(1, Math.ceil(total / q.pageSize)) };
}

const dashFilterSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
  customerId: z.coerce.number().int().positive().optional(),
  siteId: z.coerce.number().int().positive().optional(),
  level: z.enum(ESCALATION_LEVELS).optional().or(z.literal('').transform(() => undefined)),
  status: z.enum(ESCALATION_STATUSES).optional().or(z.literal('').transform(() => undefined)),
  triggerType: z.enum(ESCALATION_TRIGGERS).optional().or(z.literal('').transform(() => undefined)),
  sourceType: z.enum(ESCALATION_SOURCE_TYPES).optional().or(z.literal('').transform(() => undefined)),
  sourceId: z.coerce.number().int().positive().optional(),
  assignedUserId: z.coerce.number().int().positive().optional(),
});

export async function escalationDashboard(db: Db, rawQuery: Record<string, unknown>, viewer: Viewer, timezone = 'Asia/Kolkata') {
  const parsed = dashFilterSchema.safeParse(rawQuery);
  if (!parsed.success) throw invalid({ filters: 'Check dashboard filter values.' });
  const q = parsed.data;
  const baseConds: SQL[] = [scopeCondition(viewer)];
  if (q.customerId) baseConds.push(eq(escalations.customerId, q.customerId));
  if (q.siteId) {
    baseConds.push(
      sql`((${escalations.sourceType} = 'ticket' and exists (select 1 from tickets ts where ts.id = ${escalations.ticketId} and ts.site_id = ${q.siteId})) or (${escalations.sourceType} = 'service_call' and exists (select 1 from service_calls cs where cs.id = ${escalations.serviceCallId} and cs.site_id = ${q.siteId})))`,
    );
  }
  if (q.level) baseConds.push(eq(escalations.level, q.level as EscalationLevel));
  if (q.status) baseConds.push(eq(escalations.status, q.status as EscalationStatus));
  if (q.triggerType) baseConds.push(eq(escalations.triggerType, q.triggerType as EscalationTrigger));
  if (q.sourceType) baseConds.push(eq(escalations.sourceType, q.sourceType as EscalationSourceType));
  if (q.sourceId) {
    baseConds.push(
      q.sourceType === 'service_call'
        ? eq(escalations.serviceCallId, q.sourceId)
        : q.sourceType === 'ticket'
          ? eq(escalations.ticketId, q.sourceId)
          : or(eq(escalations.ticketId, q.sourceId), eq(escalations.serviceCallId, q.sourceId))!,
    );
  }
  if (q.assignedUserId) baseConds.push(eq(escalations.assignedUserId, q.assignedUserId));

  const conds: SQL[] = [...baseConds];
  if (q.from) conds.push(sql`(${escalations.breachedAt} at time zone ${timezone})::date >= ${q.from}::date`);
  if (q.to) conds.push(sql`(${escalations.breachedAt} at time zone ${timezone})::date <= ${q.to}::date`);
  const where = and(...conds);

  const createdTrendConds: SQL[] = [...baseConds];
  if (q.from) createdTrendConds.push(sql`(${escalations.createdAt} at time zone ${timezone})::date >= ${q.from}::date`);
  if (q.to) createdTrendConds.push(sql`(${escalations.createdAt} at time zone ${timezone})::date <= ${q.to}::date`);
  const createdTrendWhere = and(...createdTrendConds);

  const resolvedTrendConds: SQL[] = [...baseConds, eq(escalations.status, 'RESOLVED'), sql`${escalations.resolvedAt} is not null`];
  if (q.from) resolvedTrendConds.push(sql`(${escalations.resolvedAt} at time zone ${timezone})::date >= ${q.from}::date`);
  if (q.to) resolvedTrendConds.push(sql`(${escalations.resolvedAt} at time zone ${timezone})::date <= ${q.to}::date`);
  const resolvedTrendWhere = and(...resolvedTrendConds);

  const [kpi] = await db
    .select({
      active: sql<number>`count(*) filter (where ${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'))::int`,
      uniqueActiveComplaints: sql<number>`count(distinct case when ${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS') then ${escalations.sourceType} || ':' || coalesce(${escalations.ticketId}, ${escalations.serviceCallId})::text end)::int`,
      critical: sql<number>`count(*) filter (where ${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS') and (${escalations.level} = 'L2' or ${escalations.directManagement} or ${escalations.triggerType} = 'critical_complaint'))::int`,
      slaBreached: sql<number>`count(*) filter (where ${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS') and ${escalations.triggerType} in ('first_response_sla_breached', 'resolution_sla_breached'))::int`,
      pendingAck: sql<number>`count(*) filter (where ${escalations.status} = 'OPEN')::int`,
      unassigned: sql<number>`count(*) filter (where ${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS') and ${escalations.triggerType} = 'ticket_unassigned')::int`,
      missedVisits: sql<number>`count(*) filter (where ${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS') and ${escalations.triggerType} = 'scheduled_visit_missed')::int`,
      resolved: sql<number>`count(*) filter (where ${escalations.status} = 'RESOLVED')::int`,
      cancelled: sql<number>`count(*) filter (where ${escalations.status} = 'CANCELLED')::int`,
      avgResolutionMinutes: sql<number | null>`round(avg(extract(epoch from (${escalations.resolvedAt} - ${escalations.breachedAt})) / 60.0) filter (where ${escalations.status} = 'RESOLVED' and ${escalations.resolvedAt} is not null))::int`,
    })
    .from(escalations)
    .where(where);

  const [byStatus, byLevel, byTrigger, byPriorityRes, agingRes, trendCreatedRes, trendResolvedRes, recent] = await Promise.all([
    db.select({ status: escalations.status, count: sql<number>`count(*)::int` }).from(escalations).where(where).groupBy(escalations.status),
    db.select({ level: escalations.level, count: sql<number>`count(*)::int` }).from(escalations).where(where).groupBy(escalations.level),
    db.select({ triggerType: escalations.triggerType, count: sql<number>`count(*)::int` }).from(escalations).where(where).groupBy(escalations.triggerType),
    db
      .select({
        priority: sql<string>`coalesce(${tickets.priority}, ${serviceCalls.priority}, 'Unknown')`,
        count: sql<number>`count(*)::int`,
      })
      .from(escalations)
      .leftJoin(tickets, eq(tickets.id, escalations.ticketId))
      .leftJoin(serviceCalls, eq(serviceCalls.id, escalations.serviceCallId))
      .where(where)
      .groupBy(sql`coalesce(${tickets.priority}, ${serviceCalls.priority}, 'Unknown')`),
    db
      .select({
        bucket: sql<string>`case
          when now() - ${escalations.breachedAt} < interval '1 hour' then '< 1h'
          when now() - ${escalations.breachedAt} < interval '4 hours' then '1h–4h'
          when now() - ${escalations.breachedAt} < interval '24 hours' then '4h–24h'
          else '> 24h'
        end`,
        count: sql<number>`count(*)::int`,
      })
      .from(escalations)
      .where(and(where, eq(escalations.status, 'OPEN')))
      .groupBy(sql`case
        when now() - ${escalations.breachedAt} < interval '1 hour' then '< 1h'
        when now() - ${escalations.breachedAt} < interval '4 hours' then '1h–4h'
        when now() - ${escalations.breachedAt} < interval '24 hours' then '4h–24h'
        else '> 24h'
      end`),
    db
      .select({
        day: sql<string>`to_char(${escalations.createdAt} at time zone ${timezone}, 'YYYY-MM-DD')`,
        count: sql<number>`count(*)::int`,
      })
      .from(escalations)
      .where(createdTrendWhere)
      .groupBy(sql`1`),
    db
      .select({
        day: sql<string>`to_char(${escalations.resolvedAt} at time zone ${timezone}, 'YYYY-MM-DD')`,
        count: sql<number>`count(*)::int`,
      })
      .from(escalations)
      .where(resolvedTrendWhere)
      .groupBy(sql`1`),
    db
      .select({
        id: escalations.id,
        escalationNo: escalations.escalationNo,
        sourceType: escalations.sourceType,
        ticketId: escalations.ticketId,
        serviceCallId: escalations.serviceCallId,
        customerName: customers.customerName,
        triggerType: escalations.triggerType,
        level: escalations.level,
        directManagement: escalations.directManagement,
        status: escalations.status,
        reason: escalations.reason,
        breachedAt: escalations.breachedAt,
        slaDeadlineAt: escalations.slaDeadlineAt,
      })
      .from(escalations)
      .innerJoin(customers, eq(customers.id, escalations.customerId))
      .where(where)
      .orderBy(desc(escalations.breachedAt), desc(escalations.id))
      .limit(10),
  ]);

  const trendMap = new Map<string, { day: string; created: number; resolved: number }>();
  for (const r of trendCreatedRes) {
    trendMap.set(r.day, { day: r.day, created: r.count, resolved: 0 });
  }
  for (const r of trendResolvedRes) {
    const cur = trendMap.get(r.day) ?? { day: r.day, created: 0, resolved: 0 };
    cur.resolved = r.count;
    trendMap.set(r.day, cur);
  }
  // Fill missing dates with zeroes when an explicit range (<= 31 days) is provided
  if (q.from && q.to) {
    const start = new Date(`${q.from}T00:00:00Z`);
    const end = new Date(`${q.to}T00:00:00Z`);
    const days = Math.floor((end.getTime() - start.getTime()) / 86_400_000);
    if (days >= 0 && days <= 30) {
      for (let i = 0; i <= days; i++) {
        const d = new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10);
        if (!trendMap.has(d)) trendMap.set(d, { day: d, created: 0, resolved: 0 });
      }
    }
  }
  const trend = [...trendMap.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-30);

  return {
    cards: kpi ?? {
      active: 0,
      uniqueActiveComplaints: 0,
      critical: 0,
      slaBreached: 0,
      pendingAck: 0,
      unassigned: 0,
      missedVisits: 0,
      resolved: 0,
      cancelled: 0,
      avgResolutionMinutes: null,
    },
    byStatus,
    byLevel,
    byTrigger,
    byPriority: byPriorityRes,
    pendingAckAging: agingRes,
    trend,
    recent,
  };
}

export async function getVisibleEscalation(db: Db, id: number, viewer: Viewer): Promise<EscalationRow> {
  const [row] = await db
    .select()
    .from(escalations)
    .where(and(eq(escalations.id, id), scopeCondition(viewer)))
    .limit(1);
  if (!row) throw notFound('Escalation');
  return row;
}

export async function listEscalationActions(db: Db, id: number, viewer: Viewer) {
  await getVisibleEscalation(db, id, viewer);
  return db
    .select({
      id: escalationActions.id,
      escalationId: escalationActions.escalationId,
      actionType: escalationActions.actionType,
      fromStatus: escalationActions.fromStatus,
      toStatus: escalationActions.toStatus,
      actorId: escalationActions.actorId,
      actorName: users.fullName,
      note: escalationActions.note,
      metadata: escalationActions.metadata,
      createdAt: escalationActions.createdAt,
    })
    .from(escalationActions)
    .leftJoin(users, eq(users.id, escalationActions.actorId))
    .where(eq(escalationActions.escalationId, id))
    .orderBy(desc(escalationActions.createdAt), desc(escalationActions.id));
}

const manualSchema = z.object({
  sourceType: z.enum(ESCALATION_SOURCE_TYPES),
  sourceId: z.coerce.number().int().positive(),
  level: z.enum(['L1', 'L2']).default('L2'),
  directManagement: z.boolean().default(true),
  reason: z.string().trim().min(5, 'Provide a reason (at least 5 characters).').max(2000),
  idempotencyKey: z.string().trim().regex(/^[a-zA-Z0-9._:-]{6,64}$/, 'Idempotency key must be 6 to 64 safe characters.').optional(),
});

export async function createManualEscalation(db: Db, raw: unknown, viewer: Viewer, todayIso: string, now = new Date()) {
  const parsed = manualSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const f: Record<string, string> = {};
    for (const issue of parsed.error.issues) f[String(issue.path[0] ?? 'form')] = issue.message;
    throw invalid(f);
  }
  const i = parsed.data;
  if (i.directManagement && i.level !== 'L2') {
    throw invalid({ directManagement: 'Direct management escalation requires level L2.' });
  }

  let customerId: number;
  let ticketId: number | null = null;
  let serviceCallId: number | null = null;
  let assignedUserId: number | null = null;
  let coordinatorUserId: number | null = null;
  let slaDeadlineAt: Date | null = null;
  let contextSnapshot: Record<string, unknown> = {};

  if (i.sourceType === 'ticket') {
    const [t] = await db.select().from(tickets).where(and(eq(tickets.id, i.sourceId), isNull(tickets.deletedAt))).limit(1);
    if (!t || (!viewer.access.isAdmin && !canOnTicket(viewer.access, viewer.userId, t, 'read'))) {
      throw notFound('Ticket');
    }
    ticketId = t.id;
    customerId = t.customerId;
    assignedUserId = t.agentId;
    slaDeadlineAt = t.resolutionDueAt;
    contextSnapshot = { ticketNo: t.ticketNo, priority: t.priority, status: t.status, manual: true };
  } else {
    const [c] = await db.select().from(serviceCalls).where(and(eq(serviceCalls.id, i.sourceId), isNull(serviceCalls.deletedAt))).limit(1);
    if (!c) throw notFound('Service Call');
    const cLevel = viewer.access.isAdmin ? 'all' : level(viewer.access, 'Service Call', 'read');
    if (!cLevel) throw notFound('Service Call');
    if (cLevel === 'own' && c.coordinatorId !== viewer.userId && c.createdBy !== viewer.userId) {
      throw notFound('Service Call');
    }
    serviceCallId = c.id;
    customerId = c.customerId;
    coordinatorUserId = c.coordinatorId;
    contextSnapshot = { callNo: c.callNo, priority: c.priority, status: c.status, manual: true };
  }

  const occurrenceKey = buildOccurrenceKey({
    ruleId: null,
    sourceType: i.sourceType,
    sourceId: i.sourceId,
    triggerType: 'manual',
    cycleToken: i.idempotencyKey ? `idem:${viewer.userId}:${i.idempotencyKey}` : `manual:${randomUUID()}`,
  });

  return db.transaction(async (tx) => {
    const escalationNo = await nextEscalationNo(tx, todayIso);
    const [created] = await tx
      .insert(escalations)
      .values({
        escalationNo,
        ruleId: null,
        sourceType: i.sourceType,
        ticketId,
        serviceCallId,
        customerId,
        assignedUserId,
        coordinatorUserId,
        triggerType: 'manual',
        level: i.level,
        directManagement: i.directManagement,
        status: 'OPEN',
        reason: i.reason,
        occurrenceKey,
        slaDeadlineAt,
        breachedAt: now,
        contextSnapshot,
        createdBy: viewer.userId,
      })
      .onConflictDoNothing({ target: escalations.occurrenceKey })
      .returning();
    if (!created) {
      const [existing] = await tx.select().from(escalations).where(eq(escalations.occurrenceKey, occurrenceKey)).limit(1);
      if (!existing) throw new HttpError(409, 'Duplicate manual escalation request.');
      // Revalidate authorization scope and detect conflicting payload reuse of the same idempotency key.
      const payloadMatches =
        existing.sourceType === i.sourceType &&
        (i.sourceType === 'ticket' ? existing.ticketId === i.sourceId : existing.serviceCallId === i.sourceId) &&
        existing.level === i.level &&
        existing.directManagement === i.directManagement &&
        existing.reason === i.reason &&
        existing.createdBy === viewer.userId;
      if (!payloadMatches) {
        throw new HttpError(409, 'Idempotency key was already used with a different escalation payload.');
      }
      return existing;
    }
    await tx.insert(escalationActions).values({
      escalationId: created.id,
      actionType: 'manual_created',
      fromStatus: null,
      toStatus: 'OPEN',
      actorId: viewer.userId,
      note: i.reason,
      metadata: { level: i.level, directManagement: i.directManagement, idempotencyKey: i.idempotencyKey ?? null },
    });
    return created;
  });
}

function assertTransition(current: EscalationStatus, to: EscalationStatus) {
  if (!ESCALATION_ALLOWED_MOVES[current].includes(to)) {
    throw new HttpError(409, `Escalation cannot move from ${current} to ${to}.`);
  }
}

export async function acknowledgeEscalation(db: Db, id: number, raw: unknown, viewer: Viewer, now = new Date()) {
  const cur = await getVisibleEscalation(db, id, viewer);
  assertTransition(cur.status, 'ACKNOWLEDGED');
  const note = String((raw as { note?: unknown })?.note ?? '').trim().slice(0, 2000);
  return db.transaction(async (tx) => {
    // IMPORTANT: Never resolves or closes the underlying Ticket or Service Call.
    const [updated] = await tx
      .update(escalations)
      .set({
        status: 'ACKNOWLEDGED',
        acknowledgedBy: viewer.userId,
        acknowledgedAt: now,
        acknowledgementNote: note,
        updatedAt: now,
      })
      .where(and(eq(escalations.id, id), eq(escalations.status, cur.status)))
      .returning();
    if (!updated) throw new HttpError(409, 'Escalation status changed concurrently. Please reload.');
    await tx.insert(escalationActions).values({
      escalationId: id,
      actionType: 'acknowledged',
      fromStatus: cur.status,
      toStatus: 'ACKNOWLEDGED',
      actorId: viewer.userId,
      note: note || 'Management acknowledged escalation.',
    });
    return updated!;
  });
}

export async function addEscalationInstruction(db: Db, id: number, raw: unknown, viewer: Viewer, now = new Date()) {
  const cur = await getVisibleEscalation(db, id, viewer);
  if (cur.status === 'RESOLVED' || cur.status === 'CANCELLED') {
    throw new HttpError(409, `Cannot add instructions to a ${cur.status} escalation.`);
  }
  const parsed = z.object({
    note: z.string().trim().min(2, 'Write an instruction.').max(2000),
    markInProgress: z.boolean().default(false),
  }).safeParse(raw ?? {});
  if (!parsed.success) throw invalid({ note: 'Write an instruction (2 to 2000 characters).' });

  const toStatus: EscalationStatus = parsed.data.markInProgress ? 'IN_PROGRESS' : cur.status;
  if (toStatus !== cur.status) assertTransition(cur.status, toStatus);

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(escalations)
      .set({ status: toStatus, updatedAt: now })
      .where(and(eq(escalations.id, id), eq(escalations.status, cur.status)))
      .returning();
    if (!updated) throw new HttpError(409, 'Escalation status changed concurrently. Please reload.');
    const [action] = await tx
      .insert(escalationActions)
      .values({
        escalationId: id,
        actionType: 'instruction',
        fromStatus: cur.status,
        toStatus,
        actorId: viewer.userId,
        note: parsed.data.note,
      })
      .returning();
    return { escalation: updated!, action: action! };
  }).then(async (res) => {
    const v2 = (res.escalation.contextSnapshot as { hierarchyV2?: { version?: number; currentLevel?: number } } | null)?.hierarchyV2;
    if (v2?.version === 2 && (v2.currentLevel === 1 || v2.currentLevel === 2)) {
      await recordHierarchyV2LifecycleEvent(db, id, {
        event: v2.currentLevel === 1 ? 'coordinator_action' : 'manager_action',
        actorUserId: viewer.userId,
        note: parsed.data.note,
        now,
      });
    }
    return res;
  });
}

export async function assignEscalation(db: Db, id: number, raw: unknown, viewer: Viewer, now = new Date()) {
  const cur = await getVisibleEscalation(db, id, viewer);
  if (cur.status === 'RESOLVED' || cur.status === 'CANCELLED') {
    throw new HttpError(409, `Cannot reassign a ${cur.status} escalation.`);
  }
  const parsed = z.object({
    assignedUserId: z.coerce.number().int().positive(),
    note: z.string().trim().max(2000).default(''),
  }).safeParse(raw ?? {});
  if (!parsed.success) throw invalid({ assignedUserId: 'Choose an active user.' });
  if (!(await assertActiveUsers(db, [parsed.data.assignedUserId]))) {
    throw invalid({ assignedUserId: 'Choose an active user.' });
  }

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(escalations)
      .set({ assignedUserId: parsed.data.assignedUserId, updatedAt: now })
      .where(
        cur.assignedUserId === null
          ? and(eq(escalations.id, id), eq(escalations.status, cur.status), sql`${escalations.assignedUserId} is null`)
          : and(eq(escalations.id, id), eq(escalations.status, cur.status), eq(escalations.assignedUserId, cur.assignedUserId)),
      )
      .returning();
    if (!updated) throw new HttpError(409, 'Escalation status changed concurrently. Please reload.');
    await tx.insert(escalationActions).values({
      escalationId: id,
      actionType: 'assigned',
      fromStatus: cur.status,
      toStatus: cur.status,
      actorId: viewer.userId,
      note: parsed.data.note || `Assigned escalation to user #${parsed.data.assignedUserId}.`,
      metadata: { previousUserId: cur.assignedUserId, assignedUserId: parsed.data.assignedUserId },
    });
    return updated!;
  });
}

export async function resolveEscalation(db: Db, id: number, raw: unknown, viewer: Viewer, now = new Date()) {
  const cur = await getVisibleEscalation(db, id, viewer);
  assertTransition(cur.status, 'RESOLVED');
  const parsed = z.object({ note: z.string().trim().min(5, 'Provide a resolution note (at least 5 characters).').max(2000) }).safeParse(raw ?? {});
  if (!parsed.success) throw invalid({ note: 'Provide a resolution note (at least 5 characters).' });

  return db.transaction(async (tx) => {
    // IMPORTANT: Never closes or resolves the underlying Ticket or Service Call.
    const [updated] = await tx
      .update(escalations)
      .set({
        status: 'RESOLVED',
        resolvedBy: viewer.userId,
        resolvedAt: now,
        resolutionNote: parsed.data.note,
        updatedAt: now,
      })
      .where(and(eq(escalations.id, id), eq(escalations.status, cur.status)))
      .returning();
    if (!updated) throw new HttpError(409, 'Escalation status changed concurrently. Please reload.');
    await tx.insert(escalationActions).values({
      escalationId: id,
      actionType: 'resolved',
      fromStatus: cur.status,
      toStatus: 'RESOLVED',
      actorId: viewer.userId,
      note: parsed.data.note,
    });
    // Immediately cancel any stale PENDING V2 progression/reminder deliveries inside the same transaction.
    await tx
      .update(escalationDeliveries)
      .set({
        status: 'SKIPPED',
        lastError: 'Suppressed on escalation resolution.',
        updatedAt: now,
      })
      .where(
        and(
          eq(escalationDeliveries.escalationId, id),
          eq(escalationDeliveries.status, 'PENDING'),
          sql`${escalationDeliveries.payloadSnapshot}->>'event' in ('entered_level_1', 'progressed_to_level_2', 'progressed_to_level_3', 'level_3_reminder')`,
        ),
      );
    return updated!;
  }).then(async (updated) => {
    const v2 = (updated.contextSnapshot as { hierarchyV2?: { version?: number } } | null)?.hierarchyV2;
    if (v2?.version === 2) {
      await recordHierarchyV2LifecycleEvent(db, id, {
        event: 'resolved',
        actorUserId: viewer.userId,
        note: parsed.data.note,
        now,
      });
    }
    return updated;
  });
}

export async function cancelEscalation(db: Db, id: number, raw: unknown, viewer: Viewer, now = new Date()) {
  const cur = await getVisibleEscalation(db, id, viewer);
  assertTransition(cur.status, 'CANCELLED');
  const parsed = z.object({ reason: z.string().trim().min(5, 'Provide a cancellation reason (at least 5 characters).').max(2000) }).safeParse(raw ?? {});
  if (!parsed.success) throw invalid({ reason: 'Provide a cancellation reason (at least 5 characters).' });

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(escalations)
      .set({
        status: 'CANCELLED',
        cancelledBy: viewer.userId,
        cancelledAt: now,
        cancelReason: parsed.data.reason,
        updatedAt: now,
      })
      .where(and(eq(escalations.id, id), eq(escalations.status, cur.status)))
      .returning();
    if (!updated) throw new HttpError(409, 'Escalation status changed concurrently. Please reload.');
    await tx.insert(escalationActions).values({
      escalationId: id,
      actionType: 'cancelled',
      fromStatus: cur.status,
      toStatus: 'CANCELLED',
      actorId: viewer.userId,
      note: parsed.data.reason,
    });
    // Immediately cancel any stale PENDING V2 progression/reminder deliveries inside the same transaction.
    await tx
      .update(escalationDeliveries)
      .set({
        status: 'SKIPPED',
        lastError: 'Suppressed on escalation cancellation.',
        updatedAt: now,
      })
      .where(
        and(
          eq(escalationDeliveries.escalationId, id),
          eq(escalationDeliveries.status, 'PENDING'),
          sql`${escalationDeliveries.payloadSnapshot}->>'event' in ('entered_level_1', 'progressed_to_level_2', 'progressed_to_level_3', 'level_3_reminder')`,
        ),
      );
    return updated!;
  }).then(async (updated) => {
    const v2 = (updated.contextSnapshot as { hierarchyV2?: { version?: number } } | null)?.hierarchyV2;
    if (v2?.version === 2) {
      await recordHierarchyV2LifecycleEvent(db, id, {
        event: 'cancelled',
        actorUserId: viewer.userId,
        note: parsed.data.reason,
        now,
      });
    }
    return updated;
  });
}
