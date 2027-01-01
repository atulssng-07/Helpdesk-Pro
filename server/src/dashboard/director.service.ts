/**
 * Director Operational Command Centre MVP (Phase 1).
 *
 * Strictly read-only, local PostgreSQL analytics queries ONLY:
 *  - ZERO outbound calls to Runo, ERPNext, Lystloc, Traccar, or email providers.
 *  - Server-side RBAC enforced per section: no user receives company-wide data
 *    without explicit permission (`all` scope or Admin).
 *  - Financial analytics are explicitly marked as integration pending; no
 *    revenue, profit, loss, or paid/unpaid figures are invented or estimated.
 *  - Employee scoring weights remain proposed/unapproved; missing leave data
 *    is surfaced transparently and never triggers automatic penalties.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Access } from '../auth/permissions.js';
import { can, level } from '../auth/permissions.js';
import type { Db } from '../db/client.js';
import { HttpError, invalid } from '../lib/errors.js';
import { todayIn } from '../assets/assets.service.js';

export type DirectorCtx = { userId: number; access: Access; timezone: string };

export const PERIOD_PRESETS = [
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'this_month',
  'last_month',
  'custom',
] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const querySchema = z.object({
  preset: z.enum(PERIOD_PRESETS).default('this_month'),
  from: z.string().regex(DAY_RE).optional(),
  to: z.string().regex(DAY_RE).optional(),
  department: z.string().trim().max(140).optional(),
  branch: z.string().trim().max(140).optional(),
  engineerId: z.coerce.number().int().positive().optional(),
  customerId: z.coerce.number().int().positive().optional(),
  categoryId: z.coerce.number().int().positive().optional(),
});
export type DirectorFilters = z.infer<typeof querySchema>;

export function addDaysIso(day: string, delta: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

export function resolvePeriod(preset: PeriodPreset, today: string, rawFrom?: string, rawTo?: string): { from: string; to: string; preset: PeriodPreset; label: string; comparisonFrom: string; comparisonTo: string } {
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  let from: string;
  let to: string;
  let label: string;

  switch (preset) {
    case 'today':
      from = today;
      to = today;
      label = 'Today';
      break;
    case 'yesterday':
      from = addDaysIso(today, -1);
      to = from;
      label = 'Yesterday';
      break;
    case 'this_week':
      from = addDaysIso(today, -dow);
      to = today;
      label = 'This week';
      break;
    case 'last_week': {
      const lastMon = addDaysIso(today, -dow - 7);
      from = lastMon;
      to = addDaysIso(lastMon, 6);
      label = 'Last week';
      break;
    }
    case 'last_month': {
      const firstThis = `${today.slice(0, 7)}-01`;
      to = addDaysIso(firstThis, -1);
      from = `${to.slice(0, 7)}-01`;
      label = 'Last month';
      break;
    }
    case 'custom':
      if (!rawFrom || !rawTo) throw invalid({ from: 'Custom period requires both From and To dates.' });
      from = rawFrom;
      to = rawTo;
      label = `${from} to ${to}`;
      break;
    case 'this_month':
    default:
      from = `${today.slice(0, 7)}-01`;
      to = today;
      label = 'This month';
      break;
  }

  if (from > to) throw invalid({ from: 'Start date cannot be after end date.' });
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > 400) throw invalid({ from: 'Choose a period of at most 400 days.' });

  const comparisonTo = addDaysIso(from, -1);
  const comparisonFrom = addDaysIso(comparisonTo, -(days - 1));
  return { from, to, preset, label, comparisonFrom, comparisonTo };
}

/** Explicit authorization check for company-wide Director Command Centre. */
export function canAccessDirectorCentre(access: Access): boolean {
  if (access.isAdmin) return true;
  // Require explicit company-wide (`all`) reporting access on Tickets or Escalations.
  return (
    level(access, 'Ticket', 'report') === 'all' ||
    level(access, 'Escalation', 'report') === 'all'
  );
}

const rows = async <T>(db: Db, q: SQL) => (await db.execute(q)).rows as T[];
const one = async <T>(db: Db, q: SQL) => (await rows<T>(db, q))[0];

const OPEN_TICKET = sql`t.status not in ('Resolved','Closed','Cancelled')`;
const IN_RANGE = (col: SQL, tz: string, from: string, to: string) =>
  sql`(${col} at time zone ${tz})::date between ${from}::date and ${to}::date`;

export async function getDirectorFilters(db: Db, ctx: DirectorCtx) {
  if (!canAccessDirectorCentre(ctx.access)) {
    throw new HttpError(403, 'Not permitted: Director Command Centre requires company-wide reporting access.');
  }
  const canEng = ctx.access.isAdmin || level(ctx.access, 'Engineer', 'read') === 'all';
  const canCust = ctx.access.isAdmin || level(ctx.access, 'Customer', 'read') === 'all';
  const canCat = ctx.access.isAdmin || can(ctx.access, 'Ticket Category', 'read');

  const [departments, branches, engineersList, customersList, categoriesList] = await Promise.all([
    canEng
      ? rows<{ value: string }>(db, sql`select distinct department as value from engineers where deleted_at is null and coalesce(department, '') <> '' order by 1`)
      : Promise.resolve([]),
    canEng
      ? rows<{ value: string }>(db, sql`select distinct branch as value from engineers where deleted_at is null and coalesce(branch, '') <> '' order by 1`)
      : Promise.resolve([]),
    canEng
      ? rows<{ id: number; name: string }>(db, sql`select id, engineer_name as name from engineers where deleted_at is null and status <> 'Left' order by engineer_name`)
      : Promise.resolve([]),
    canCust
      ? rows<{ id: number; name: string }>(db, sql`select id, customer_name as name from customers where deleted_at is null order by customer_name limit 500`)
      : Promise.resolve([]),
    canCat
      ? rows<{ id: number; name: string }>(db, sql`select id, category_name as name from ticket_categories order by category_name`)
      : Promise.resolve([]),
  ]);

  return {
    departments: departments.map((r) => r.value),
    branches: branches.map((r) => r.value),
    engineers: engineersList,
    customers: customersList,
    categories: categoriesList,
    filterSupport: {
      department: 'Engineers & Work Orders linked to engineer logins (not applied to AMC or unmapped Runo calls).',
      branch: 'Engineers & Work Orders linked to engineer logins where branch is populated.',
      engineer: 'Work Orders, Engineer Workload, Attendance, and Escalations.',
      customer: 'Work Orders, Feedback, AMC contracts, and Escalations.',
      category: 'Work Orders, SLA, and Backlog.',
    },
  };
}

export async function getDirectorOverview(db: Db, ctx: DirectorCtx, rawQuery: Record<string, unknown>) {
  if (!canAccessDirectorCentre(ctx.access)) {
    throw new HttpError(403, 'Not permitted: Director Command Centre requires company-wide reporting access.');
  }

  const cleaned = Object.fromEntries(Object.entries(rawQuery).filter(([, v]) => v !== '' && v !== undefined));
  const parsed = querySchema.safeParse(cleaned);
  if (!parsed.success) throw invalid({ filters: 'Check filter values.' });
  const f = parsed.data;
  const tz = ctx.timezone;
  const today = todayIn(tz);
  const period = resolvePeriod(f.preset, today, f.from, f.to);

  // Per-module explicit server-side permission gates (strict `all` scope for company-wide views)
  const allowTickets = ctx.access.isAdmin || level(ctx.access, 'Ticket', 'read') === 'all';
  const allowEngineers = ctx.access.isAdmin || level(ctx.access, 'Engineer', 'read') === 'all';
  const allowFeedback = ctx.access.isAdmin || level(ctx.access, 'Customer Feedback', 'read') === 'all';
  const allowRuno = ctx.access.isAdmin || level(ctx.access, 'Call Management', 'read') === 'all';
  const allowAttendance = ctx.access.isAdmin || level(ctx.access, 'Attendance', 'read') === 'all';
  const allowEscalations = ctx.access.isAdmin || level(ctx.access, 'Escalation', 'read') === 'all';
  const allowAmc = ctx.access.isAdmin || level(ctx.access, 'AMC Contract', 'read') === 'all';
  const allowSyncHealth = ctx.access.isAdmin || level(ctx.access, 'Sync Log', 'read') === 'all';

  // Common SQL filters for tickets
  const ticketEngFilter = (f.engineerId || f.department || f.branch)
    ? sql`and exists (
        select 1 from engineers ef
        where ef.deleted_at is null and ef.user_id = t.agent_id
        ${f.engineerId ? sql`and ef.id = ${f.engineerId}` : sql``}
        ${f.department ? sql`and ef.department = ${f.department}` : sql``}
        ${f.branch ? sql`and ef.branch = ${f.branch}` : sql``}
      )`
    : sql``;
  const tFilter = sql`t.deleted_at is null
    ${f.customerId ? sql`and t.customer_id = ${f.customerId}` : sql``}
    ${f.categoryId ? sql`and t.category_id = ${f.categoryId}` : sql``}
    ${ticketEngFilter}`;

  const engFilter = sql`e.deleted_at is null and e.status <> 'Left'
    ${f.engineerId ? sql`and e.id = ${f.engineerId}` : sql``}
    ${f.department ? sql`and e.department = ${f.department}` : sql``}
    ${f.branch ? sql`and e.branch = ${f.branch}` : sql``}`;

  // 1–5. Work Orders, Open/Pending, Resolved/Closed, SLA Achievement, Overdue & Aging
  const workOrdersPromise = allowTickets
    ? Promise.all([
        one<Record<string, number>>(db, sql`
          select
            count(*) filter (where ${IN_RANGE(sql`t.created_at`, tz, period.from, period.to)})::int as total,
            count(*) filter (where ${OPEN_TICKET})::int as open,
            count(*) filter (where t.status in ('On Hold: Customer','On Hold: Material'))::int as pending,
            count(*) filter (where t.status = 'Resolved' and t.resolved_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)})::int as resolved,
            count(*) filter (where t.status = 'Closed' and ${IN_RANGE(sql`t.updated_at`, tz, period.from, period.to)})::int as closed,
            count(*) filter (where ${OPEN_TICKET} and t.resolution_due_at < now())::int as overdue,
            count(*) filter (where t.status in ('Resolved','Closed') and t.resolved_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)} and t.resolution_due_at is not null)::int as "slaEligible",
            count(*) filter (where t.status in ('Resolved','Closed') and t.resolved_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)} and t.resolution_due_at is not null and t.resolved_at <= t.resolution_due_at)::int as "slaMet"
          from tickets t where ${tFilter}
        `),
        one<Record<string, number>>(db, sql`
          select
            count(*) filter (where ${IN_RANGE(sql`t.created_at`, tz, period.comparisonFrom, period.comparisonTo)})::int as total,
            count(*) filter (where t.status in ('Resolved','Closed') and t.resolved_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.comparisonFrom, period.comparisonTo)})::int as "resolvedOrClosed"
          from tickets t where ${tFilter}
        `),
        rows<{ day: string; logged: number; resolved: number; slaEligible: number; slaMet: number }>(db, sql`
          with d as (
            select generate_series(${period.from}::date, ${period.to}::date, interval '1 day')::date as day
          )
          select to_char(d.day, 'YYYY-MM-DD') as day,
            (select count(*)::int from tickets t where ${tFilter} and (t.created_at at time zone ${tz})::date = d.day) as logged,
            (select count(*)::int from tickets t where ${tFilter} and t.status in ('Resolved','Closed') and t.resolved_at is not null and (t.resolved_at at time zone ${tz})::date = d.day) as resolved,
            (select count(*)::int from tickets t where ${tFilter} and t.status in ('Resolved','Closed') and t.resolved_at is not null and t.resolution_due_at is not null and (t.resolved_at at time zone ${tz})::date = d.day) as "slaEligible",
            (select count(*)::int from tickets t where ${tFilter} and t.status in ('Resolved','Closed') and t.resolved_at is not null and t.resolution_due_at is not null and t.resolved_at <= t.resolution_due_at and (t.resolved_at at time zone ${tz})::date = d.day) as "slaMet"
          from d order by d.day
        `),
        rows<{ status: string; count: number }>(db, sql`
          select t.status, count(*)::int as count
          from tickets t where ${tFilter} and (${IN_RANGE(sql`t.created_at`, tz, period.from, period.to)} or ${OPEN_TICKET})
          group by t.status order by count desc
        `),
        rows<{ department: string; open: number; overdue: number; resolved: number }>(db, sql`
          select coalesce(nullif(e.department, ''), 'Unassigned') as department,
            count(*) filter (where ${OPEN_TICKET})::int as open,
            count(*) filter (where ${OPEN_TICKET} and t.resolution_due_at < now())::int as overdue,
            count(*) filter (where t.status in ('Resolved','Closed') and t.resolved_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)})::int as resolved
          from tickets t
          left join engineers e on e.user_id = t.agent_id and e.deleted_at is null
          where ${tFilter}
          group by 1 order by open desc, overdue desc limit 10
        `),
        rows<{ bucket: string; count: number }>(db, sql`
          select b.bucket, count(t.id)::int as count
          from (values (1, '0-2 days', 0, 3), (2, '3-7 days', 3, 8), (3, '8-15 days', 8, 16), (4, '16-30 days', 16, 31), (5, '30+ days', 31, 100000)) b(ord, bucket, lo, hi)
          left join tickets t on ${tFilter} and ${OPEN_TICKET}
            and extract(epoch from (now() - t.created_at)) / 86400 >= b.lo
            and extract(epoch from (now() - t.created_at)) / 86400 < b.hi
          group by b.ord, b.bucket order by b.ord
        `),
      ])
    : Promise.resolve(null);

  // 6. Engineer Workload
  const workloadPromise = allowEngineers
    ? rows<{ id: number; name: string; department: string; branch: string; open: number; overdue: number; resolved: number; maxJobsPerDay: number }>(db, sql`
        select e.id, e.engineer_name as name, coalesce(nullif(e.department, ''), 'Unassigned') as department,
          coalesce(nullif(e.branch, ''), 'Unassigned') as branch, e.max_jobs_per_day as "maxJobsPerDay",
          count(t.id) filter (where ${OPEN_TICKET})::int as open,
          count(t.id) filter (where ${OPEN_TICKET} and t.resolution_due_at < now())::int as overdue,
          count(t.id) filter (where t.status in ('Resolved','Closed') and t.resolved_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)})::int as resolved
        from engineers e
        left join tickets t on t.agent_id = e.user_id and t.deleted_at is null
          ${f.customerId ? sql`and t.customer_id = ${f.customerId}` : sql``}
          ${f.categoryId ? sql`and t.category_id = ${f.categoryId}` : sql``}
        where ${engFilter}
        group by e.id, e.engineer_name, e.department, e.branch, e.max_jobs_per_day
        order by open desc, overdue desc, e.engineer_name limit 15
      `)
    : Promise.resolve(null);

  // 7. Customer Feedback
  const feedbackPromise = allowFeedback && allowTickets
    ? one<{ responses: number; avgRating: number | null; positive: number; low: number }>(db, sql`
        select
          count(*) filter (where t.feedback_rating is not null)::int as responses,
          round(avg(t.feedback_rating) filter (where t.feedback_rating is not null)::numeric, 2)::float as "avgRating",
          count(*) filter (where t.feedback_rating >= 4)::int as positive,
          count(*) filter (where t.feedback_rating <= 2)::int as low
        from tickets t
        where ${tFilter} and t.feedback_at is not null and ${IN_RANGE(sql`t.feedback_at`, tz, period.from, period.to)}
      `)
    : Promise.resolve(null);

  // 8. Runo Historical Call Summary (T-1 local PG only; zero external requests)
  const runoPromise = allowRuno
    ? Promise.all([
        one<Record<string, number | string | null>>(db, sql`
          select
            count(*)::int as total,
            count(*) filter (where r.direction = 'incoming')::int as incoming,
            count(*) filter (where r.direction = 'outgoing')::int as outgoing,
            count(*) filter (where r.direction = 'missed')::int as missed,
            count(*) filter (where r.contact_match_status = 'matched')::int as matched,
            count(*) filter (where r.contact_match_status = 'ambiguous')::int as ambiguous,
            count(*) filter (where r.contact_match_status = 'unmatched')::int as unmatched,
            max(r.source_date)::text as "latestSourceDate"
          from runo_call_logs r
          where r.source_date between ${period.from}::date and ${period.to}::date
          ${f.engineerId ? sql`and r.engineer_id = ${f.engineerId}` : sql``}
          ${f.customerId ? sql`and r.customer_id = ${f.customerId}` : sql``}
        `),
        rows<{ day: string; incoming: number; outgoing: number; missed: number }>(db, sql`
          select r.source_date::text as day,
            count(*) filter (where r.direction = 'incoming')::int as incoming,
            count(*) filter (where r.direction = 'outgoing')::int as outgoing,
            count(*) filter (where r.direction = 'missed')::int as missed
          from runo_call_logs r
          where r.source_date between ${period.from}::date and ${period.to}::date
          ${f.engineerId ? sql`and r.engineer_id = ${f.engineerId}` : sql``}
          ${f.customerId ? sql`and r.customer_id = ${f.customerId}` : sql``}
          group by r.source_date order by r.source_date
        `),
        one<{ lastSuccessAt: string | null; lastCompletedDate: string | null }>(db, sql`
          select last_success_at::text as "lastSuccessAt", last_completed_date::text as "lastCompletedDate"
          from runo_sync_state where process_name = 'all' limit 1
        `),
      ])
    : Promise.resolve(null);

  // 9. Lystloc Attendance Summary (physical attendance only; no leave table in HelpDesk Pro)
  const attendancePromise = allowAttendance
    ? one<{ records: number; present: number; checkedOut: number; absent: number; employeesTracked: number; lastSyncedAt: string | null }>(db, sql`
        select
          count(*)::int as records,
          count(*) filter (where a.status = 'Present')::int as present,
          count(*) filter (where a.status = 'Checked out')::int as "checkedOut",
          count(*) filter (where a.status = 'Absent')::int as absent,
          count(distinct a.emp_id)::int as "employeesTracked",
          max(a.synced_at)::text as "lastSyncedAt"
        from lystloc_attendance a
        where a.day between ${period.from}::date and ${period.to}::date
        ${f.engineerId ? sql`and a.engineer_id = ${f.engineerId}` : sql``}
      `)
    : Promise.resolve(null);

  // 10. Escalation Hierarchy V2 Overview
  const escalationPromise = allowEscalations
    ? Promise.all([
        one<Record<string, number>>(db, sql`
          select
            count(*) filter (where e.status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS'))::int as active,
            count(*) filter (where e.status = 'OPEN')::int as open,
            count(*) filter (where e.status = 'RESOLVED' and e.resolved_at is not null and ${IN_RANGE(sql`e.resolved_at`, tz, period.from, period.to)})::int as resolved,
            count(*) filter (where e.status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS') and coalesce(e.context_snapshot->'hierarchyV2'->>'currentLevel', '') = '1')::int as "v2L1",
            count(*) filter (where e.status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS') and coalesce(e.context_snapshot->'hierarchyV2'->>'currentLevel', '') = '2')::int as "v2L2",
            count(*) filter (where e.status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS') and coalesce(e.context_snapshot->'hierarchyV2'->>'currentLevel', '') = '3')::int as "v2L3"
          from escalations e
          where 1=1
          ${f.customerId ? sql`and e.customer_id = ${f.customerId}` : sql``}
        `),
        rows<{ level: string; active: number; resolved: number }>(db, sql`
          select e.level,
            count(*) filter (where e.status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS'))::int as active,
            count(*) filter (where e.status = 'RESOLVED' and e.resolved_at is not null and ${IN_RANGE(sql`e.resolved_at`, tz, period.from, period.to)})::int as resolved
          from escalations e
          where 1=1
          ${f.customerId ? sql`and e.customer_id = ${f.customerId}` : sql``}
          group by e.level order by e.level
        `),
      ])
    : Promise.resolve(null);

  // 11. AMC & Warranty Summary
  const amcPromise = allowAmc
    ? one<{ active: number; expiring: number; expired: number; renewed: number; upcoming: number; expiring30: number; expiring60: number; expiring90: number }>(db, sql`
        select
          count(*) filter (where not a.is_draft and a.renewed_by_id is null and a.start_date <= ${today}::date and a.end_date >= ${today}::date)::int as active,
          count(*) filter (where not a.is_draft and a.renewed_by_id is null and a.end_date >= ${today}::date and a.end_date - ${today}::date <= a.renewal_alert_days)::int as expiring,
          count(*) filter (where not a.is_draft and a.renewed_by_id is null and a.end_date < ${today}::date)::int as expired,
          count(*) filter (where not a.is_draft and a.renewed_by_id is not null)::int as renewed,
          count(*) filter (where not a.is_draft and a.renewed_by_id is null and a.start_date > ${today}::date)::int as upcoming,
          count(*) filter (where not a.is_draft and a.renewed_by_id is null and a.end_date between ${today}::date and ${today}::date + 30)::int as expiring30,
          count(*) filter (where not a.is_draft and a.renewed_by_id is null and a.end_date between ${today}::date + 31 and ${today}::date + 60)::int as expiring60,
          count(*) filter (where not a.is_draft and a.renewed_by_id is null and a.end_date between ${today}::date + 61 and ${today}::date + 90)::int as expiring90
        from amc_contracts a
        where a.deleted_at is null
        ${f.customerId ? sql`and a.customer_id = ${f.customerId}` : sql``}
      `)
    : Promise.resolve(null);

  // 12. Integration Health (zero credentials exposed)
  const healthPromise = allowSyncHealth
    ? Promise.all([
        rows<{ source: string; entity: string; status: string; lastStartedAt: string; lastFinishedAt: string | null }>(db, sql`
          select distinct on (source, entity)
            source, entity, status, started_at::text as "lastStartedAt", finished_at::text as "lastFinishedAt"
          from sync_logs
          order by source, entity, started_at desc
        `),
        one<{ openErrors: number; criticalErrors: number }>(db, sql`
          select
            count(*) filter (where status in ('New','Acknowledged','Investigating'))::int as "openErrors",
            count(*) filter (where status in ('New','Acknowledged','Investigating') and severity in ('Critical','High'))::int as "criticalErrors"
          from error_logs
        `),
      ])
    : Promise.resolve(null);

  const [wo, workload, feedback, runo, attendance, esc, amc, health] = await Promise.all([
    workOrdersPromise,
    workloadPromise,
    feedbackPromise,
    runoPromise,
    attendancePromise,
    escalationPromise,
    amcPromise,
    healthPromise,
  ]);

  const woCards = wo?.[0];
  const woComp = wo?.[1];
  const slaEligible = woCards?.slaEligible ?? 0;
  const slaMet = woCards?.slaMet ?? 0;
  const slaPct = slaEligible > 0
    ? Math.round((slaMet / slaEligible) * 1000) / 10
    : null;

  return {
    generatedAt: new Date().toISOString(),
    timezone: tz,
    period,
    appliedFilters: f,
    sections: {
      workOrders: wo
        ? {
            available: true as const,
            source: 'HelpDesk Pro PostgreSQL (tickets)',
            cards: {
              total: woCards?.total ?? 0,
              open: woCards?.open ?? 0,
              pending: woCards?.pending ?? 0,
              resolved: woCards?.resolved ?? 0,
              closed: woCards?.closed ?? 0,
              overdue: woCards?.overdue ?? 0,
              slaEligible: woCards?.slaEligible ?? 0,
              slaMet: woCards?.slaMet ?? 0,
              slaAchievementPct: slaPct,
            },
            comparison: {
              total: woComp?.total ?? 0,
              resolvedOrClosed: woComp?.resolvedOrClosed ?? 0,
            },
            trend: wo[2],
            byStatus: wo[3],
            byDepartment: wo[4],
            agingBuckets: wo[5],
          }
        : { available: false as const, reason: 'Insufficient permission (Ticket: read=all required).' },
      engineerWorkload: workload
        ? {
            available: true as const,
            source: 'HelpDesk Pro PostgreSQL (engineers + tickets)',
            items: workload,
          }
        : { available: false as const, reason: 'Insufficient permission (Engineer: read=all required).' },
      customerFeedback: feedback
        ? {
            available: true as const,
            source: 'HelpDesk Pro PostgreSQL (tickets.feedback_rating)',
            ...feedback,
          }
        : { available: false as const, reason: 'Insufficient permission (Customer Feedback: read=all required).' },
      runoCalls: runo
        ? {
            available: true as const,
            source: 'Local PostgreSQL runo_call_logs (T-1 Historical Only — NOT real-time)',
            isRealTime: false,
            lastSuccessAt: runo[2]?.lastSuccessAt ?? null,
            lastCompletedDate: runo[2]?.lastCompletedDate ?? null,
            summary: {
              total: Number(runo[0]?.total ?? 0),
              incoming: Number(runo[0]?.incoming ?? 0),
              outgoing: Number(runo[0]?.outgoing ?? 0),
              missed: Number(runo[0]?.missed ?? 0),
              matched: Number(runo[0]?.matched ?? 0),
              ambiguous: Number(runo[0]?.ambiguous ?? 0),
              unmatched: Number(runo[0]?.unmatched ?? 0),
              latestSourceDate: runo[0]?.latestSourceDate ?? null,
            },
            trend: runo[1],
            note: 'Runo REST serves T-1 historical data only. Missed calls are not treated as lost sales.',
          }
        : { available: false as const, reason: 'Insufficient permission (Call Management: read=all required).' },
      attendance: attendance
        ? {
            available: true as const,
            source: 'Local PostgreSQL lystloc_attendance',
            ...attendance,
            leaveDataAvailable: false,
            note: 'Physical attendance only. Approved leave records are not yet available in HelpDesk Pro; absence counts must not trigger automatic penalties.',
          }
        : { available: false as const, reason: 'Insufficient permission (Attendance: read=all required).' },
      escalations: esc
        ? {
            available: true as const,
            source: 'HelpDesk Pro PostgreSQL (escalations + Hierarchy V2)',
            cards: esc[0] ?? { active: 0, open: 0, resolved: 0, v2L1: 0, v2L2: 0, v2L3: 0 },
            byLevel: esc[1],
          }
        : { available: false as const, reason: 'Insufficient permission (Escalation: read=all required).' },
      amc: amc
        ? {
            available: true as const,
            source: 'HelpDesk Pro PostgreSQL (amc_contracts)',
            ...amc,
            note: 'Contract counts only. Revenue recognition requires Finance-approved ERPNext integration.',
          }
        : { available: false as const, reason: 'Insufficient permission (AMC Contract: read=all required).' },
      integrationHealth: health
        ? {
            available: true as const,
            source: 'Local PostgreSQL sync_logs & error_logs',
            syncs: health[0],
            errors: health[1] ?? { openErrors: 0, criticalErrors: 0 },
          }
        : { available: false as const, reason: 'Insufficient permission (Sync Log: read=all required).' },
    },
    financialReadiness: {
      authoritativeReportingEnabled: false,
      status: 'integration_pending',
      items: [
        { key: 'sales_order', label: 'Sales Order', status: 'Integration pending', note: 'ERPNext read-only sync not yet authorized.' },
        { key: 'sales_invoice', label: 'Sales Invoice', status: 'Integration pending', note: 'Authoritative billed sales & credit notes pending Finance approval.' },
        { key: 'payment_entry', label: 'Payment Entry', status: 'Integration pending', note: 'Actual collections & receivables aging pending ERPNext sync.' },
        { key: 'profitability', label: 'Profitability & Margin', status: 'Required cost data pending', note: 'Verified COGS / direct service expenses not yet integrated.' },
      ],
    },
    scoringGovernance: {
      employeeWeightsApproved: false,
      note: 'Proposed employee scoring weights are not yet approved by management. Missing leave and eligibility data must not penalize employees.',
    },
  };
}
