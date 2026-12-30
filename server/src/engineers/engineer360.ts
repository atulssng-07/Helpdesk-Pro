/**
 * Engineer 360°: call statistics from the actual Work Orders (nothing stored, nothing editable).
 *
 * Counting rule (agreed): a Work Order belongs to an engineer through its "Assigned to" login
 * (tickets.agent_id = engineers.user_id). An engineer without a linked login has no calls.
 *   Assigned  = Work Orders whose "Assigned to" is the engineer's login (created in the period)
 *   Created   = Work Orders created by the engineer's login
 *   Handled   = Work Orders where the engineer's login recorded any activity (note, status, call…)
 *   Completed = assigned Work Orders now Resolved or Closed
 * Completion % = completed ÷ (assigned − cancelled); cancelled calls never count as completed.
 */
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { HttpError, notFound } from '../lib/errors.js';
import { toCsv } from '../lib/csv.js';

const OPEN = ['New', 'Acknowledged', 'In Progress', 'Visit Required', 'On Hold: Customer', 'On Hold: Material'];
const inList = (xs: string[]) => sql.join(xs.map((x) => sql`${x}`), sql`, `);

type Eng = { id: number; name: string; userId: number | null; designation: string; department: string; status: string; mobile: string; erpnextEmployeeId: string; officialEmail: string; branch: string; reportsToName: string; imageUrl: string; source: string; detailsPending: boolean; lastSeenAt: string | null; zone: string | null; dateOfJoining: string | null; company: string; erpSyncStatus: string };

async function engineerOf(db: Db, id: number): Promise<Eng> {
  const r = (await db.execute<Eng>(sql`select e.id, e.engineer_name as name, e.user_id as "userId", e.designation, e.department, e.status, e.mobile, e.erpnext_employee_id as "erpnextEmployeeId",
      e.official_email as "officialEmail", e.branch, e.reports_to_name as "reportsToName", e.image_url as "imageUrl", e.source, e.details_pending as "detailsPending", e.last_seen_at as "lastSeenAt",
      z.name as zone, e.date_of_joining as "dateOfJoining", e.company, e.erp_sync_status as "erpSyncStatus"
    from engineers e left join zones z on z.id = e.base_zone_id where e.id = ${id} and e.deleted_at is null`)).rows[0];
  if (!r) throw notFound('Engineer');
  return { ...r, id: Number(r.id), userId: r.userId === null ? null : Number(r.userId) };
}

const filterSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
});
const period = (raw: unknown, tz: string, col = sql`t.created_at`) => {
  const f = filterSchema.safeParse(raw ?? {});
  if (!f.success) throw new HttpError(400, 'Invalid date.');
  const c: SQL[] = [];
  if (f.data.from) c.push(sql`(${col} at time zone ${tz})::date >= ${f.data.from}::date`);
  if (f.data.to) c.push(sql`(${col} at time zone ${tz})::date <= ${f.data.to}::date`);
  return { cond: c.length ? sql.join(c, sql` and `) : sql`true`, ...f.data };
};

/** Counts per engineer for the Engineer list (same rule as the 360°). */
export async function engineerCounts(db: Db, ids: number[], raw: unknown, tz: string) {
  if (!ids.length) return new Map<number, Record<string, unknown>>();
  const p = period(raw, tz);
  const rows = await db.execute<Record<string, unknown>>(sql`select e.id,
      count(t.id)::int as assigned,
      count(t.id) filter (where t.status in ('New', 'Acknowledged'))::int as open,
      count(t.id) filter (where t.status in ('In Progress', 'Visit Required', 'On Hold: Customer', 'On Hold: Material'))::int as "inProgress",
      count(t.id) filter (where t.status = 'Resolved')::int as completed,
      count(t.id) filter (where t.status = 'Closed')::int as closed,
      greatest(max(t.updated_at), e.last_seen_at, e.updated_at) as "lastActive"
    from engineers e left join tickets t on t.agent_id = e.user_id and e.user_id is not null and t.deleted_at is null and ${p.cond}
    where e.id in (${inList(ids.map(String))}) group by e.id`);
  return new Map(rows.rows.map((r) => [Number(r.id), r]));
}

/** KPIs, metrics and charts for one engineer. */
export async function engineer360(db: Db, id: number, raw: unknown, tz: string) {
  const e = await engineerOf(db, id);
  const p = period(raw, tz);
  const u = e.userId ?? -1;
  const mine = sql`t.agent_id = ${u} and t.deleted_at is null and ${p.cond}`;
  const one = async <T>(q: SQL) => (await db.execute<T & Record<string, unknown>>(q)).rows;
  const [k] = await one<Record<string, number>>(sql`select
      count(*)::int as assigned,
      count(*) filter (where t.status = 'New')::int as "new",
      count(*) filter (where t.status = 'Acknowledged')::int as acknowledged,
      count(*) filter (where t.status = 'In Progress')::int as "inProgress",
      count(*) filter (where t.status in ('On Hold: Customer', 'On Hold: Material'))::int as pending,
      count(*) filter (where t.status = 'Visit Required')::int as "visitRequired",
      count(*) filter (where t.status = 'Resolved')::int as resolved,
      count(*) filter (where t.status = 'Closed')::int as closed,
      count(*) filter (where t.status = 'Cancelled')::int as cancelled,
      count(*) filter (where t.status in (${inList(OPEN)}))::int as "openTotal",
      count(*) filter (where t.status in (${inList(OPEN)}) and t.resolution_due_at < now())::int as overdue,
      round(avg(extract(epoch from (t.resolved_at - t.created_at)) / 3600) filter (where t.resolved_at is not null and t.status in ('Resolved', 'Closed'))::numeric, 1)::float as "avgResolutionHours"
    from tickets t where ${mine}`);
  const [created] = await one<{ n: number }>(sql`select count(*)::int as n from tickets t where t.created_by = ${u} and t.deleted_at is null and ${p.cond}`);
  const [handled] = await one<{ n: number }>(sql`select count(distinct a.ticket_id)::int as n from ticket_activities a join tickets t on t.id = a.ticket_id
    where a.user_id = ${u} and t.deleted_at is null and ${period(raw, tz, sql`a.created_at`).cond}`);
  const [month] = await one<{ n: number }>(sql`select count(*)::int as n from tickets t where t.agent_id = ${u} and t.deleted_at is null and t.status in ('Resolved', 'Closed')
    and date_trunc('month', t.resolved_at at time zone ${tz}) = date_trunc('month', now() at time zone ${tz})`);
  const [rating] = await one<{ avg: number | null; n: number }>(sql`select round(avg(r.rating)::numeric, 2)::float as avg, count(*)::int as n from ticket_engineer_ratings r where r.engineer_id = ${id}`);
  const completed = Number(k?.resolved ?? 0) + Number(k?.closed ?? 0);
  const base = Number(k?.assigned ?? 0) - Number(k?.cancelled ?? 0);

  const months = await one<{ m: string; assigned: number; completed: number; avgHours: number | null }>(sql`
    with m as (select generate_series(date_trunc('month', now() at time zone ${tz}) - interval '11 months', date_trunc('month', now() at time zone ${tz}), interval '1 month')::date as m)
    select to_char(m.m, 'YYYY-MM') as m,
      (select count(*)::int from tickets t where t.agent_id = ${u} and t.deleted_at is null and date_trunc('month', t.created_at at time zone ${tz})::date = m.m) as assigned,
      (select count(*)::int from tickets t where t.agent_id = ${u} and t.deleted_at is null and t.status in ('Resolved', 'Closed') and date_trunc('month', t.resolved_at at time zone ${tz})::date = m.m) as completed,
      (select round(avg(extract(epoch from (t.resolved_at - t.created_at)) / 3600)::numeric, 1)::float from tickets t where t.agent_id = ${u} and t.deleted_at is null and t.status in ('Resolved', 'Closed') and date_trunc('month', t.resolved_at at time zone ${tz})::date = m.m) as "avgHours"
    from m order by m.m`);
  const group = (col: SQL, join: SQL = sql``, limit = 10) =>
    one<{ k: string; n: number }>(sql`select coalesce(${col}, '—') as k, count(*)::int as n from tickets t ${join} where ${mine} group by 1 order by 2 desc limit ${limit}`);
  const [byStatus, byCustomer, byCategory, byProject] = await Promise.all([
    group(sql`t.status`, sql``, 12),
    group(sql`c.customer_name`, sql`join customers c on c.id = t.customer_id`),
    group(sql`tc.category_name`, sql`join ticket_categories tc on tc.id = t.category_id`),
    group(sql`coalesce(p.project_name, t.project_id)`, sql`left join erp_projects p on p.name = t.project_id`),
  ]);
  // Repeat complaints: another Work Order for the same site and category within 30 days before
  const repeats = await one<{ ticketNo: string; id: number; customer: string; site: string; category: string; prevNo: string; days: number }>(sql`
    select t.ticket_no as "ticketNo", t.id, c.customer_name as customer, s.site_name as site, tc.category_name as category, prev.ticket_no as "prevNo",
      floor(extract(epoch from (t.created_at - prev.created_at)) / 86400)::int as days
    from tickets t join customers c on c.id = t.customer_id join sites s on s.id = t.site_id join ticket_categories tc on tc.id = t.category_id
    join lateral (select p.ticket_no, p.created_at from tickets p where p.site_id = t.site_id and p.category_id = t.category_id and p.id <> t.id and p.deleted_at is null
      and p.created_at < t.created_at and p.created_at >= t.created_at - interval '30 days' order by p.created_at desc limit 1) prev on true
    where ${mine} order by t.created_at desc limit 20`);
  const aging = await one<{ k: string; n: number }>(sql`select b.k, count(t.id)::int as n from (values (1, '0–2 days', 0, 3), (2, '3–7 days', 3, 8), (3, '8–15 days', 8, 16), (4, '16–30 days', 16, 31), (5, 'Over 30 days', 31, 100000)) b(o, k, lo, hi)
    left join tickets t on t.agent_id = ${u} and t.deleted_at is null and t.status in (${inList(OPEN)}) and extract(epoch from (now() - t.created_at)) / 86400 >= b.lo and extract(epoch from (now() - t.created_at)) / 86400 < b.hi
    group by b.o, b.k order by b.o`);

  return {
    engineer: e,
    period: { from: p.from ?? null, to: p.to ?? null },
    noLogin: e.userId === null,
    kpis: {
      assigned: Number(k?.assigned ?? 0),
      created: Number(created?.n ?? 0),
      handled: Number(handled?.n ?? 0),
      completed,
      new: Number(k?.new ?? 0),
      acknowledged: Number(k?.acknowledged ?? 0),
      inProgress: Number(k?.inProgress ?? 0),
      pending: Number(k?.pending ?? 0),
      visitRequired: Number(k?.visitRequired ?? 0),
      resolved: Number(k?.resolved ?? 0),
      closed: Number(k?.closed ?? 0),
      cancelled: Number(k?.cancelled ?? 0),
      completedThisMonth: Number(month?.n ?? 0),
      avgResolutionHours: k?.avgResolutionHours ?? null,
    },
    metrics: {
      completionPct: base > 0 ? Math.round((completed / base) * 1000) / 10 : null,
      pending: Number(k?.openTotal ?? 0),
      overdue: Number(k?.overdue ?? 0),
      rating: rating?.avg ?? null,
      ratings: Number(rating?.n ?? 0),
    },
    charts: { months, byStatus, byCustomer, byCategory, byProject, aging },
    repeats,
  };
}

// ---- Call history ------------------------------------------------------------------------------

const histSchema = z.object({
  q: z.string().max(120).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('').transform(() => undefined)),
  customerId: z.coerce.number().int().positive().optional().or(z.literal('').transform(() => undefined)),
  project: z.string().max(140).optional(),
  status: z.string().max(40).optional(),
  categoryId: z.coerce.number().int().positive().optional().or(z.literal('').transform(() => undefined)),
  page: z.coerce.number().int().min(1).max(100000).default(1),
});

function histWhere(u: number, q: z.infer<typeof histSchema>, tz: string) {
  const c: SQL[] = [sql`t.agent_id = ${u}`, sql`t.deleted_at is null`];
  if (q.q) {
    const p = `%${q.q.trim()}%`;
    c.push(sql`(t.ticket_no ilike ${p} or t.subject ilike ${p} or c.customer_name ilike ${p} or s.site_name ilike ${p} or coalesce(ct.contact_name, '') ilike ${p})`);
  }
  if (q.from) c.push(sql`(t.created_at at time zone ${tz})::date >= ${q.from}::date`);
  if (q.to) c.push(sql`(t.created_at at time zone ${tz})::date <= ${q.to}::date`);
  if (q.customerId) c.push(sql`t.customer_id = ${q.customerId}`);
  if (q.project === '-') c.push(sql`t.project_id is null`);
  else if (q.project) c.push(sql`t.project_id = ${q.project}`);
  if (q.status === 'open') c.push(sql`t.status in (${inList(OPEN)})`);
  else if (q.status) c.push(sql`t.status = ${q.status}`);
  if (q.categoryId) c.push(sql`t.category_id = ${q.categoryId}`);
  return sql.join(c, sql` and `);
}

const HIST_SELECT = (tz: string) => sql`select t.id, t.ticket_no as "ticketNo", t.created_at as "createdAt", c.customer_name as customer, t.customer_id as "customerId", ct.contact_name as contact, s.site_name as site,
    coalesce(p.project_name, t.project_id) as project, t.project_id as "projectId",
    (select coalesce(nullif(a.asset_name, ''), nullif(trim(a.brand || ' ' || a.model_no), ''), a.category) from ticket_assets ta join assets a on a.id = ta.asset_id where ta.ticket_id = t.id order by a.id limit 1) as asset,
    tc.category_name as category, t.subject, u.full_name as "assignedTo", t.priority, t.status,
    (select to_char(max(sc.scheduled_date), 'YYYY-MM-DD') from service_calls sc where sc.ticket_id = t.id and sc.status <> 'Cancelled') as "visitDate",
    to_char(t.resolved_at at time zone ${tz}, 'YYYY-MM-DD HH24:MI') as "resolvedAt"
  from tickets t join customers c on c.id = t.customer_id join sites s on s.id = t.site_id left join contacts ct on ct.id = t.contact_id
    left join erp_projects p on p.name = t.project_id join ticket_categories tc on tc.id = t.category_id left join users u on u.id = t.agent_id`;

export async function engineerHistory(db: Db, id: number, raw: unknown, tz: string) {
  const e = await engineerOf(db, id);
  const p = histSchema.safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid filter.');
  const u = e.userId ?? -1;
  const where = histWhere(u, p.data, tz);
  const size = 25;
  const rows = await db.execute(sql`${HIST_SELECT(tz)} where ${where} order by t.created_at desc limit ${size} offset ${(p.data.page - 1) * size}`);
  const [n] = (await db.execute<{ n: number }>(sql`select count(*)::int as n from tickets t join customers c on c.id = t.customer_id join sites s on s.id = t.site_id left join contacts ct on ct.id = t.contact_id where ${where}`)).rows;
  // Filter choices from this engineer's own Work Orders
  const facets = (await db.execute<{ kind: string; id: string; name: string }>(sql`
      select 'customer' as kind, c.id::text as id, c.customer_name as name from tickets t join customers c on c.id = t.customer_id where t.agent_id = ${u} and t.deleted_at is null group by 1, 2, 3
      union all select 'project', t.project_id, coalesce(p.project_name, t.project_id) from tickets t left join erp_projects p on p.name = t.project_id where t.agent_id = ${u} and t.deleted_at is null and t.project_id is not null group by 1, 2, 3
      union all select 'category', tc.id::text, tc.category_name from tickets t join ticket_categories tc on tc.id = t.category_id where t.agent_id = ${u} and t.deleted_at is null group by 1, 2, 3
      order by 1, 3`)).rows;
  const total = Number(n?.n ?? 0);
  return { items: rows.rows, page: p.data.page, total, pages: Math.max(1, Math.ceil(total / size)), facets };
}

export async function engineerHistoryCsv(db: Db, id: number, raw: unknown, tz: string) {
  const e = await engineerOf(db, id);
  const p = histSchema.safeParse(raw ?? {});
  if (!p.success) throw new HttpError(400, 'Invalid filter.');
  const rows = (await db.execute<Record<string, unknown>>(sql`${HIST_SELECT(tz)} where ${histWhere(e.userId ?? -1, p.data, tz)} order by t.created_at desc limit 20000`)).rows;
  const cols: [string, string][] = [
    ['ticketNo', 'Work Order'], ['createdAt', 'Created'], ['customer', 'Customer'], ['contact', 'Contact Person'], ['site', 'Site'], ['project', 'Project'], ['asset', 'Asset'],
    ['category', 'Category'], ['subject', 'Subject'], ['assignedTo', 'Assigned Engineer'], ['priority', 'Priority'], ['status', 'Status'], ['visitDate', 'Visit Date'], ['resolvedAt', 'Resolution Date'],
  ];
  const data = rows.map((r) => Object.fromEntries(cols.map(([k, l]) => [l, k === 'createdAt' && r[k] ? new Date(String(r[k])).toISOString().slice(0, 16).replace('T', ' ') : (r[k] ?? '')])));
  return { name: `${e.name.replace(/[^\w]+/g, '-')}-calls.csv`, csv: toCsv(cols.map(([, l]) => l), data) };
}

// ---- Activity timeline ---------------------------------------------------------------------------

export async function engineerTimeline(db: Db, id: number, raw: unknown, tz: string) {
  const e = await engineerOf(db, id);
  const u = e.userId ?? -1;
  const p = period(raw, tz, sql`x.at`);
  const rows = await db.execute(sql`select * from (
      select a.created_at as at, case a.activity_type when 'Assignment' then 'Work Order assigned' when 'Status change' then
          -- by the new status ("Old → New")
          case when a.message ilike 'Reopened%' then 'Work Order reopened' when a.message ilike '%→ Acknowledged%' then 'Work Order acknowledged' when a.message ilike '%→ In Progress%' then 'Work started'
               when a.message ilike '%→ Resolved%' then 'Work completed / resolution submitted' when a.message ilike '%→ Closed%' then 'Work Order closed'
               when a.message ilike '%→ Visit Required%' then 'Visit required' when a.message ilike '%→ Cancelled%' then 'Work Order cancelled' else 'Status changed' end
          else a.activity_type end as activity,
        a.message as detail, t.ticket_no as "ticketNo", t.id as "ticketId", au.full_name as "byName"
      from ticket_activities a join tickets t on t.id = a.ticket_id left join users au on au.id = a.user_id
      where t.agent_id = ${u} and t.deleted_at is null and a.activity_type in ('Assignment', 'Status change')
      union all
      select sc.created_at, 'Visit scheduled', 'Visit on ' || to_char(sc.scheduled_date, 'DD Mon YYYY') || coalesce(' (' || sc.status || ')', ''), t.ticket_no, t.id, cu.full_name
      from service_calls sc join call_engineers ce on ce.call_id = sc.id join tickets t on t.id = sc.ticket_id left join users cu on cu.id = sc.created_by
      where ce.engineer_id = ${id} and sc.scheduled_date is not null
      union all
      select sr.submitted_at, 'Service report submitted', sr.status, t.ticket_no, t.id, su.full_name
      from service_reports sr join tickets t on t.id = sr.ticket_id left join users su on su.id = sr.submitted_by
      where sr.submitted_at is not null and (sr.submitted_by = ${u} or t.agent_id = ${u})
      union all
      select t.feedback_at, 'Customer feedback received', coalesce(t.feedback_rating::text || '★ ', '') || coalesce(t.feedback_comment, ''), t.ticket_no, t.id, null
      from tickets t where t.agent_id = ${u} and t.feedback_at is not null and t.deleted_at is null
    ) x where x.at is not null and ${p.cond} order by x.at desc limit 150`);
  return { items: rows.rows };
}
