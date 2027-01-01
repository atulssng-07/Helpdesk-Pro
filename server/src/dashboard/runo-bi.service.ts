/**
 * Phase 2 — Runo Business Intelligence & Customer Conversion Analytics.
 *
 * Strict invariants:
 *  - ZERO outbound calls to Runo or ERPNext; strictly local PostgreSQL reads.
 *  - Dynamic RBAC: respects Call Management `all` vs `own` scope (via runo_user_mappings).
 *  - Never infers `connected`/`answered` status solely from call duration.
 *  - Never presents distinct phone numbers as verified distinct customers.
 *  - Never treats missed calls as lost sales or chargeable services as paid.
 *  - Keeps original `runo_call_logs` rows immutable; all classifications live in
 *    `director_call_attributions` with immutable `director_call_attribution_audit`.
 */
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Access } from '../auth/permissions.js';
import { can, level } from '../auth/permissions.js';
import type { Db } from '../db/client.js';
import {
  CALLBACK_STATUSES,
  CALL_BILLING_STATUSES,
  CALL_DISPOSITIONS,
  SERVICE_ENTITLEMENTS,
  contacts,
  customers,
  directorCallAttributionAudit,
  directorCallAttributions,
  runoCallLogs,
  runoUserMappings,
  tickets,
} from '../db/schema.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { todayIn } from '../assets/assets.service.js';
import { PERIOD_PRESETS, resolvePeriod, type DirectorCtx } from './director.service.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const querySchema = z.object({
  preset: z.enum(PERIOD_PRESETS).default('last_month'),
  from: z.string().regex(DAY_RE).optional(),
  to: z.string().regex(DAY_RE).optional(),
  engineerId: z.coerce.number().int().positive().optional(),
  customerId: z.coerce.number().int().positive().optional(),
});

/** Pure classifier: NEVER infers connected/answered status solely from duration. */
export function classifyCallStatus(input: {
  direction: string;
  sourceStatus: string | null | undefined;
  sourceTag: string | null | undefined;
}): 'connected' | 'missed' | 'unanswered' | 'unknown' {
  const dir = (input.direction ?? '').trim().toLowerCase();
  const st = (input.sourceStatus ?? '').trim().toLowerCase();
  const tag = (input.sourceTag ?? '').trim().toLowerCase();

  if (tag === 'unanswered') return 'unanswered';
  if (dir === 'missed') return 'missed';
  if (st === 'answered' || st === 'connected' || st === 'completed') return 'connected';
  if (st === 'missed' || st === 'no answer' || st === 'no_answer' || st === 'unanswered' || st === 'rejected' || st === 'busy') {
    return dir === 'missed' ? 'missed' : 'unanswered';
  }
  return 'unknown';
}

export function canReadAllRunoBi(access: Access): boolean {
  return access.isAdmin || level(access, 'Call Management', 'read') === 'all';
}

export function canReadRunoBi(access: Access): boolean {
  return access.isAdmin || can(access, 'Call Management', 'read');
}

export function canWriteRunoBi(access: Access): boolean {
  return access.isAdmin || can(access, 'Call Management', 'write');
}

async function allowedRunoUserIds(db: Db, userId: number): Promise<string[]> {
  const res = await db
    .select({ runoUserId: runoUserMappings.runoUserId })
    .from(runoUserMappings)
    .where(eq(runoUserMappings.userId, userId));
  return res.map((r) => r.runoUserId);
}

const rows = async <T>(db: Db, q: SQL) => (await db.execute(q)).rows as T[];
const one = async <T>(db: Db, q: SQL) => (await rows<T>(db, q))[0];

/** SQL expression classifying verified connected status strictly from source_status / source_tag (NOT duration). */
const IS_CONNECTED = sql`coalesce(lower(r.source_status), '') in ('answered','connected','completed') and coalesce(lower(r.source_tag), '') <> 'unanswered' and r.direction <> 'missed'`;
const IS_MISSED = sql`(r.direction = 'missed' or coalesce(lower(r.source_tag), '') = 'unanswered' or coalesce(lower(r.source_status), '') in ('missed','no answer','no_answer','unanswered','rejected','busy'))`;
const IS_UNKNOWN = sql`(not (${IS_CONNECTED}) and not (${IS_MISSED}))`;

export async function getRunoBusinessIntelligence(
  db: Db,
  ctx: DirectorCtx,
  rawQuery: Record<string, unknown>,
) {
  if (!canReadRunoBi(ctx.access)) {
    throw new HttpError(403, 'Not permitted: Call Management read access is required.');
  }
  const cleaned = Object.fromEntries(Object.entries(rawQuery).filter(([, v]) => v !== '' && v !== undefined));
  const parsed = querySchema.safeParse(cleaned);
  if (!parsed.success) throw invalid({ filters: 'Check Runo BI filter values.' });
  const f = parsed.data;
  const tz = ctx.timezone;
  const today = todayIn(tz);
  const period = resolvePeriod(f.preset, today, f.from, f.to);

  const isAll = canReadAllRunoBi(ctx.access);
  let allowedIds: string[] = [];
  if (!isAll) {
    allowedIds = await allowedRunoUserIds(db, ctx.userId);
    if (!allowedIds.length) {
      return {
        generatedAt: new Date().toISOString(),
        timezone: tz,
        scope: 'own' as const,
        mapped: false,
        isRealTime: false,
        period,
        freshness: { mode: 'historical_t_minus_1', lastSuccessAt: null, lastCompletedDate: null, latestSourceDate: null },
        kpis: null,
        comparison: null,
        reach: null,
        callbacks: null,
        conversionFunnel: null,
        entitlements: [],
        billingStatuses: [],
        trends: [],
        byEmployee: [],
        heatmap: [],
        dispositions: [],
        actionQueue: [],
        note: 'Your login is not mapped to any Runo user ID.',
      };
    }
  }
  const scopeSql: SQL = isAll ? sql`true` : sql`r.runo_user_id = ANY(${sql.param(allowedIds)})`;
  const scopeSqlR2: SQL = isAll ? sql`true` : sql`r2.runo_user_id = ANY(${sql.param(allowedIds)})`;

  const baseWhere = (from: string, to: string) => sql`
    r.source_date between ${from}::date and ${to}::date
    and ${scopeSql}
    ${f.engineerId ? sql`and r.engineer_id = ${f.engineerId}` : sql``}
    ${f.customerId ? sql`and coalesce(a.customer_id, r.customer_id) = ${f.customerId}` : sql``}
  `;
  const wCur = baseWhere(period.from, period.to);
  const wPrev = baseWhere(period.comparisonFrom, period.comparisonTo);

  const [
    kpiRow,
    compRow,
    reachRow,
    callbackRow,
    funnelRow,
    entitlements,
    billingStatuses,
    trends,
    byEmployee,
    heatmap,
    dispositions,
    actionQueue,
    syncRow,
  ] = await Promise.all([
    one<Record<string, number | string | null>>(db, sql`
      select
        count(distinct r.external_call_id)::int as "totalCalls",
        count(*) filter (where r.direction = 'incoming')::int as incoming,
        count(*) filter (where r.direction = 'outgoing')::int as outgoing,
        count(*) filter (where ${IS_CONNECTED})::int as connected,
        count(*) filter (where ${IS_MISSED})::int as missed,
        count(*) filter (where ${IS_UNKNOWN})::int as unknown,
        count(distinct r.normalized_phone) filter (where coalesce(r.normalized_phone, '') <> '')::int as "uniqueAttemptedPhones",
        count(distinct r.normalized_phone) filter (where coalesce(r.normalized_phone, '') <> '' and ${IS_CONNECTED})::int as "uniqueConnectedPhones",
        (select count(*)::int from (
          select r2.normalized_phone from runo_call_logs r2
          left join director_call_attributions a2 on a2.call_id = r2.id
          where r2.source_date between ${period.from}::date and ${period.to}::date
            and coalesce(r2.normalized_phone, '') <> ''
            and ${scopeSqlR2}
            ${f.engineerId ? sql`and r2.engineer_id = ${f.engineerId}` : sql``}
            ${f.customerId ? sql`and coalesce(a2.customer_id, r2.customer_id) = ${f.customerId}` : sql``}
          group by r2.normalized_phone having count(*) > 1
        ) rep) as "repeatContacts",
        coalesce(sum(r.duration_seconds), 0)::int as "totalDurationSeconds",
        round(avg(r.duration_seconds) filter (where ${IS_CONNECTED}))::int as "avgConnectedDurationSeconds",
        round((percentile_cont(0.5) within group (order by r.duration_seconds) filter (where ${IS_CONNECTED}))::numeric)::int as "medianConnectedDurationSeconds",
        count(*) filter (where r.engineer_id is not null)::int as "mappedEmployees",
        max(r.source_date)::text as "latestSourceDate"
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
    `),
    one<Record<string, number>>(db, sql`
      select
        count(distinct r.external_call_id)::int as "totalCalls",
        count(*) filter (where ${IS_CONNECTED})::int as connected,
        count(*) filter (where ${IS_MISSED})::int as missed
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wPrev}
    `),
    one<Record<string, number>>(db, sql`
      select
        count(distinct coalesce(a.customer_id, r.customer_id)) filter (where coalesce(a.customer_id, r.customer_id) is not null)::int as "knownCustomerReach",
        count(distinct coalesce(a.contact_id, r.contact_id)) filter (where coalesce(a.contact_id, r.contact_id) is not null)::int as "knownContactReach",
        count(*) filter (where r.contact_match_status = 'matched')::int as "matchedCalls",
        count(*) filter (where r.contact_match_status = 'ambiguous')::int as "ambiguousCalls",
        count(*) filter (where r.contact_match_status = 'unmatched')::int as "unmatchedCalls",
        count(distinct r.normalized_phone) filter (where r.contact_match_status = 'unmatched' and coalesce(r.normalized_phone, '') <> '')::int as "unmatchedUniquePhones"
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
    `),
    one<Record<string, number | null>>(db, sql`
      select
        count(*) filter (where ${IS_MISSED})::int as "missedRequiringCallback",
        count(*) filter (where a.callback_status = 'attempted')::int as attempted,
        count(*) filter (where a.callback_status = 'completed')::int as completed,
        count(*) filter (where a.callback_status = 'pending' or (${IS_MISSED} and a.id is null))::int as pending,
        count(*) filter (where a.callback_status = 'overdue' or (a.callback_status in ('pending','attempted') and a.callback_due_at is not null and a.callback_due_at < now()))::int as overdue,
        round(avg(extract(epoch from (a.callback_completed_at - r.started_at)) / 60.0) filter (where a.callback_status = 'completed' and a.callback_completed_at is not null and a.callback_completed_at >= r.started_at))::int as "avgFirstResponseMinutes"
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
    `),
    one<Record<string, number>>(db, sql`
      select
        count(distinct r.external_call_id)::int as "calls",
        count(distinct coalesce(a.opportunity_key, 'call:' || r.id::text)) filter (where a.is_qualified_enquiry)::int as "qualifiedEnquiries",
        count(distinct a.linked_ticket_id) filter (where a.linked_ticket_id is not null)::int as "linkedWorkOrders"
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
    `),
    rows<{ entitlement: string; count: number }>(db, sql`
      select coalesce(a.service_entitlement, 'unclassified') as entitlement, count(*)::int as count
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
      group by 1 order by count desc
    `),
    rows<{ status: string; count: number }>(db, sql`
      select coalesce(a.billing_status, 'unknown') as status, count(*)::int as count
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
      group by 1 order by count desc
    `),
    rows<{ day: string; incoming: number; outgoing: number; connected: number; missed: number; unknown: number }>(db, sql`
      select r.source_date::text as day,
        count(*) filter (where r.direction = 'incoming')::int as incoming,
        count(*) filter (where r.direction = 'outgoing')::int as outgoing,
        count(*) filter (where ${IS_CONNECTED})::int as connected,
        count(*) filter (where ${IS_MISSED})::int as missed,
        count(*) filter (where ${IS_UNKNOWN})::int as unknown
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
      group by r.source_date order by r.source_date
    `),
    rows<{ employeeName: string; runoUserId: string; total: number; connected: number; missed: number; knownCustomers: number; totalDurationSeconds: number }>(db, sql`
      select coalesce(e.engineer_name, 'Unmapped (' || coalesce(r.runo_user_id, 'unknown') || ')') as "employeeName",
        coalesce(r.runo_user_id, 'unknown') as "runoUserId",
        count(*)::int as total,
        count(*) filter (where ${IS_CONNECTED})::int as connected,
        count(*) filter (where ${IS_MISSED})::int as missed,
        count(distinct coalesce(a.customer_id, r.customer_id)) filter (where coalesce(a.customer_id, r.customer_id) is not null)::int as "knownCustomers",
        coalesce(sum(r.duration_seconds), 0)::int as "totalDurationSeconds"
      from runo_call_logs r
      left join engineers e on e.id = r.engineer_id
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
      group by 1, 2 order by total desc limit 20
    `),
    rows<{ dow: number; hour: number; count: number }>(db, sql`
      select extract(dow from r.started_at at time zone ${tz})::int as dow,
        extract(hour from r.started_at at time zone ${tz})::int as hour,
        count(*)::int as count
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
      group by 1, 2 order by 1, 2
    `),
    rows<{ disposition: string; count: number }>(db, sql`
      select coalesce(a.disposition, 'unclassified') as disposition, count(*)::int as count
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      where ${wCur}
      group by 1 order by count desc
    `),
    rows<Record<string, unknown>>(db, sql`
      select
        r.id as "callId",
        r.external_call_id as "externalCallId",
        r.source_date::text as "sourceDate",
        r.started_at::text as "startedAt",
        r.direction,
        r.source_status as "sourceStatus",
        r.contact_match_status as "matchStatus",
        ${isAll || can(ctx.access, 'Customer', 'read') ? sql`r.phone_number` : sql`'REDACTED'`} as "phoneNumber",
        coalesce(c.customer_name, '') as "customerName",
        coalesce(a.disposition, 'unclassified') as disposition,
        coalesce(a.opportunity_key, '') as "opportunityKey",
        coalesce(a.service_entitlement, 'unclassified') as "serviceEntitlement",
        coalesce(a.billing_status, 'unknown') as "billingStatus",
        coalesce(a.callback_status, case when ${IS_MISSED} then 'pending' else 'not_required' end) as "callbackStatus",
        a.callback_due_at::text as "callbackDueAt",
        a.linked_ticket_id as "linkedTicketId",
        t.ticket_no as "linkedTicketNo",
        coalesce(e.engineer_name, 'Unmapped') as "ownerName",
        case
          when a.callback_status = 'overdue' or (a.callback_status in ('pending','attempted') and a.callback_due_at < now()) then 'Overdue callback'
          when ${IS_MISSED} and coalesce(a.callback_status, 'pending') = 'pending' then 'Missed call pending callback'
          when r.contact_match_status = 'ambiguous' then 'Ambiguous customer match'
          when coalesce(a.disposition, 'unclassified') = 'unclassified' then 'Unclassified call'
          else 'Unlinked opportunity'
        end as "actionReason"
      from runo_call_logs r
      left join director_call_attributions a on a.call_id = r.id
      left join customers c on c.id = coalesce(a.customer_id, r.customer_id)
      left join engineers e on e.id = r.engineer_id
      left join tickets t on t.id = a.linked_ticket_id
      where ${wCur}
        and (
          a.callback_status = 'overdue'
          or (a.callback_status in ('pending','attempted') and a.callback_due_at < now())
          or (${IS_MISSED} and coalesce(a.callback_status, 'pending') = 'pending')
          or r.contact_match_status = 'ambiguous'
          or coalesce(a.disposition, 'unclassified') = 'unclassified'
          or (a.is_qualified_enquiry and a.linked_ticket_id is null)
        )
      order by
        case
          when a.callback_status = 'overdue' or (a.callback_status in ('pending','attempted') and a.callback_due_at < now()) then 1
          when ${IS_MISSED} then 2
          when r.contact_match_status = 'ambiguous' then 3
          else 4
        end,
        r.started_at desc
      limit 40
    `),
    one<{ lastSuccessAt: string | null; lastCompletedDate: string | null }>(db, sql`
      select last_success_at::text as "lastSuccessAt", last_completed_date::text as "lastCompletedDate"
      from runo_sync_state where process_name = 'all' limit 1
    `),
  ]);

  const totalCalls = Number(kpiRow?.totalCalls ?? 0);
  const mappedEmployees = Number(kpiRow?.mappedEmployees ?? 0);
  const missedReq = Number(callbackRow?.missedRequiringCallback ?? 0);
  const cbCompleted = Number(callbackRow?.completed ?? 0);
  const cbCompletionRate = missedReq > 0 ? Math.round((cbCompleted / missedReq) * 1000) / 10 : null;
  const qualEnq = Number(funnelRow?.qualifiedEnquiries ?? 0);
  const linkedWo = Number(funnelRow?.linkedWorkOrders ?? 0);

  return {
    generatedAt: new Date().toISOString(),
    timezone: tz,
    scope: isAll ? ('all' as const) : ('own' as const),
    mapped: true,
    isRealTime: false,
    period,
    freshness: {
      mode: 'historical_t_minus_1',
      lastSuccessAt: syncRow?.lastSuccessAt ?? null,
      lastCompletedDate: syncRow?.lastCompletedDate ?? null,
      latestSourceDate: kpiRow?.latestSourceDate ?? null,
    },
    kpis: {
      totalCalls,
      incoming: Number(kpiRow?.incoming ?? 0),
      outgoing: Number(kpiRow?.outgoing ?? 0),
      connected: Number(kpiRow?.connected ?? 0),
      missed: Number(kpiRow?.missed ?? 0),
      unknown: Number(kpiRow?.unknown ?? 0),
      uniqueAttemptedPhones: Number(kpiRow?.uniqueAttemptedPhones ?? 0),
      uniqueConnectedPhones: Number(kpiRow?.uniqueConnectedPhones ?? 0),
      repeatContacts: Number(kpiRow?.repeatContacts ?? 0),
      totalDurationSeconds: Number(kpiRow?.totalDurationSeconds ?? 0),
      avgConnectedDurationSeconds: kpiRow?.avgConnectedDurationSeconds ?? null,
      medianConnectedDurationSeconds: kpiRow?.medianConnectedDurationSeconds ?? null,
      mappingCompletenessPct: totalCalls > 0 ? Math.round((mappedEmployees / totalCalls) * 1000) / 10 : null,
    },
    comparison: compRow ?? { totalCalls: 0, connected: 0, missed: 0 },
    reach: reachRow ?? {
      knownCustomerReach: 0,
      knownContactReach: 0,
      matchedCalls: 0,
      ambiguousCalls: 0,
      unmatchedCalls: 0,
      unmatchedUniquePhones: 0,
    },
    callbacks: {
      missedRequiringCallback: missedReq,
      attempted: Number(callbackRow?.attempted ?? 0),
      completed: cbCompleted,
      pending: Number(callbackRow?.pending ?? 0),
      overdue: Number(callbackRow?.overdue ?? 0),
      completionRatePct: cbCompletionRate,
      avgFirstResponseMinutes: callbackRow?.avgFirstResponseMinutes ?? null,
    },
    conversionFunnel: {
      stages: [
        { key: 'calls', label: 'Calls / Contacts', count: Number(funnelRow?.calls ?? 0), available: true },
        { key: 'qualified_enquiries', label: 'Qualified Enquiries', count: qualEnq, available: true },
        { key: 'work_orders', label: 'Linked Work Orders', count: linkedWo, available: true },
        { key: 'sales_orders', label: 'Sales Orders', count: null, available: false, note: 'ERPNext integration pending' },
        { key: 'invoices', label: 'Invoices', count: null, available: false, note: 'ERPNext integration pending' },
        { key: 'payments', label: 'Payments', count: null, available: false, note: 'ERPNext integration pending' },
      ],
      enquiryToWorkOrderPct: qualEnq > 0 ? Math.round((linkedWo / qualEnq) * 1000) / 10 : null,
    },
    entitlements,
    billingStatuses,
    trends,
    byEmployee,
    heatmap,
    dispositions,
    actionQueue,
    note: 'T-1 historical Runo data only (local PostgreSQL). Connected status is derived from verified source_status/source_tag, never solely from duration. Distinct phones are not treated as verified customers.',
  };
}

const attributionSchema = z.object({
  disposition: z.enum(CALL_DISPOSITIONS).optional(),
  opportunityKey: z.string().trim().max(80).nullable().optional(),
  isQualifiedEnquiry: z.boolean().optional(),
  serviceEntitlement: z.enum(SERVICE_ENTITLEMENTS).optional(),
  billingStatus: z.enum(CALL_BILLING_STATUSES).optional(),
  linkedTicketId: z.number().int().positive().nullable().optional(),
  customerId: z.number().int().positive().nullable().optional(),
  contactId: z.number().int().positive().nullable().optional(),
  callbackStatus: z.enum(CALLBACK_STATUSES).optional(),
  callbackDueAt: z.string().nullable().optional(),
  callbackCompletedAt: z.string().nullable().optional(),
  callbackCallId: z.number().int().positive().nullable().optional(),
  ownerUserId: z.number().int().positive().nullable().optional(),
  notes: z.string().max(2000).optional(),
  reason: z.string().trim().max(500).default('Manual review update'),
});

export async function upsertCallAttribution(
  db: Db,
  ctx: DirectorCtx,
  callId: number,
  rawBody: unknown,
) {
  if (!canWriteRunoBi(ctx.access)) {
    throw new HttpError(403, 'Not permitted: Call Management write access is required.');
  }
  const parsed = attributionSchema.safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ attribution: parsed.error.issues[0]?.message ?? 'Invalid attribution payload.' });
  const p = parsed.data;

  const [call] = await db.select().from(runoCallLogs).where(eq(runoCallLogs.id, callId)).limit(1);
  if (!call) throw notFound('Runo call');

  if (!ctx.access.isAdmin && level(ctx.access, 'Call Management', 'write') !== 'all') {
    const ids = await allowedRunoUserIds(db, ctx.userId);
    if (!call.runoUserId || !ids.includes(call.runoUserId)) {
      throw new HttpError(403, 'Not permitted to classify another employee’s call.');
    }
  }

  if (p.linkedTicketId) {
    const [t] = await db.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, p.linkedTicketId)).limit(1);
    if (!t) throw notFound('Work Order');
  }
  if (p.customerId) {
    const [c] = await db.select({ id: customers.id }).from(customers).where(eq(customers.id, p.customerId)).limit(1);
    if (!c) throw notFound('Customer');
  }
  if (p.contactId) {
    const [ct] = await db.select({ id: contacts.id }).from(contacts).where(eq(contacts.id, p.contactId)).limit(1);
    if (!ct) throw notFound('Contact');
  }
  if (p.callbackCallId) {
    if (p.callbackCallId === callId) throw invalid({ callbackCallId: 'A call cannot be its own callback.' });
    const [cb] = await db.select({ id: runoCallLogs.id }).from(runoCallLogs).where(eq(runoCallLogs.id, p.callbackCallId)).limit(1);
    if (!cb) throw notFound('Callback call');
  }

  const now = new Date();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(directorCallAttributions)
      .where(eq(directorCallAttributions.callId, callId))
      .limit(1);

    const nextValues = {
      disposition: p.disposition ?? existing?.disposition ?? 'unclassified',
      opportunityKey: p.opportunityKey !== undefined ? p.opportunityKey : (existing?.opportunityKey ?? null),
      isQualifiedEnquiry: p.isQualifiedEnquiry ?? existing?.isQualifiedEnquiry ?? false,
      serviceEntitlement: p.serviceEntitlement ?? existing?.serviceEntitlement ?? 'unclassified',
      billingStatus: p.billingStatus ?? existing?.billingStatus ?? 'unknown',
      linkedTicketId: p.linkedTicketId !== undefined ? p.linkedTicketId : (existing?.linkedTicketId ?? null),
      customerId: p.customerId !== undefined ? p.customerId : (existing?.customerId ?? call.customerId ?? null),
      contactId: p.contactId !== undefined ? p.contactId : (existing?.contactId ?? call.contactId ?? null),
      callbackStatus: p.callbackStatus ?? existing?.callbackStatus ?? 'not_required',
      callbackDueAt: p.callbackDueAt !== undefined ? (p.callbackDueAt ? new Date(p.callbackDueAt) : null) : (existing?.callbackDueAt ?? null),
      callbackCompletedAt: p.callbackCompletedAt !== undefined ? (p.callbackCompletedAt ? new Date(p.callbackCompletedAt) : null) : (existing?.callbackCompletedAt ?? null),
      callbackCallId: p.callbackCallId !== undefined ? p.callbackCallId : (existing?.callbackCallId ?? null),
      ownerUserId: p.ownerUserId !== undefined ? p.ownerUserId : (existing?.ownerUserId ?? null),
      notes: p.notes ?? existing?.notes ?? '',
      reviewedBy: ctx.userId,
      reviewedAt: now,
      updatedAt: now,
    };

    const [saved] = await tx
      .insert(directorCallAttributions)
      .values({ callId, ...nextValues })
      .onConflictDoUpdate({
        target: directorCallAttributions.callId,
        set: nextValues,
      })
      .returning();

    await tx.insert(directorCallAttributionAudit).values({
      attributionId: saved!.id,
      callId,
      actorUserId: ctx.userId,
      action: existing ? 'updated' : 'created',
      reason: p.reason,
      beforeJson: existing ?? null,
      afterJson: saved!,
    });

    return saved!;
  });
}

export async function getCallAttributionAudit(db: Db, ctx: DirectorCtx, callId: number) {
  if (!canReadRunoBi(ctx.access)) {
    throw new HttpError(403, 'Not permitted: Call Management read access is required.');
  }
  const [call] = await db.select().from(runoCallLogs).where(eq(runoCallLogs.id, callId)).limit(1);
  if (!call) throw notFound('Runo call');
  if (!canReadAllRunoBi(ctx.access)) {
    const ids = await allowedRunoUserIds(db, ctx.userId);
    if (!call.runoUserId || !ids.includes(call.runoUserId)) {
      throw new HttpError(403, 'Not permitted to view audit history for this call.');
    }
  }
  return db
    .select()
    .from(directorCallAttributionAudit)
    .where(and(eq(directorCallAttributionAudit.callId, callId)))
    .orderBy(desc(directorCallAttributionAudit.createdAt));
}
