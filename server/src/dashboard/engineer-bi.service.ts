/**
 * Phase 4 — Engineer & Service Performance Intelligence.
 *
 * Extends existing Engineer 360° & median Performance infrastructure using strictly
 * local PostgreSQL reads across HelpDesk Pro, Lystloc, Traccar/travel, Runo,
 * Escalation Hierarchy V2, and the cached ERPNext financial layer.
 *
 * Fairness & safety invariants:
 *  - External blockers (`On Hold: Customer`, `On Hold: Material`) are tracked
 *    separately and excluded from individual SLA penalty calculations.
 *  - Approved leave records are not yet available (`leaveDataAvailable: false`);
 *    missing leave never penalizes an engineer.
 *  - Missing GPS / Lystloc check-ins reduce data confidence only — NEVER penalized.
 *  - Zero final employee rankings or composite scores published while
 *    management-approved scoring policy is pending (`finalRankingsPublished: false`).
 *  - Zero live external API requests.
 */
import { eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Access } from '../auth/permissions.js';
import { level } from '../auth/permissions.js';
import type { Db } from '../db/client.js';
import { engineers } from '../db/schema.js';
import { HttpError, invalid } from '../lib/errors.js';
import { todayIn } from '../assets/assets.service.js';
import { PERIOD_PRESETS, resolvePeriod, type DirectorCtx } from './director.service.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const querySchema = z.object({
  preset: z.enum(PERIOD_PRESETS).default('last_month'),
  from: z.string().regex(DAY_RE).optional(),
  to: z.string().regex(DAY_RE).optional(),
  department: z.string().trim().max(140).optional(),
  branch: z.string().trim().max(140).optional(),
  engineerId: z.coerce.number().int().positive().optional(),
});

export function engineerBiScope(access: Access): 'all' | 'own' | 'none' {
  if (access.isAdmin) return 'all';
  const perf = level(access, 'Engineer Performance', 'read');
  const rep = level(access, 'Ticket', 'report');
  if (perf === 'all' || rep === 'all') return 'all';
  if (perf === 'own' || rep === 'own') return 'own';
  return 'none';
}

/** Pure helper: data confidence level (missing GPS lowers confidence, NEVER adds a penalty). */
export function computeDataConfidence(input: {
  assigned: number;
  hasAttendance: boolean;
  hasVerifiedVisits: boolean;
}): 'high' | 'medium' | 'low' {
  if (input.assigned >= 3 && input.hasAttendance && input.hasVerifiedVisits) return 'high';
  if (input.assigned >= 1 || input.hasAttendance) return 'medium';
  return 'low';
}

/** Pure helper: fair SLA % excluding external blockers (`On Hold: Customer`, `On Hold: Material`). */
export function computeFairSlaPct(slaMet: number, slaEligibleExclBlockers: number): number | null {
  if (slaEligibleExclBlockers <= 0) return null;
  return Math.round((slaMet / slaEligibleExclBlockers) * 1000) / 10;
}

/** Pure helper: constructive operational insight tags (never disciplinary rankings). */
export function deriveEngineerInsights(row: {
  open: number;
  maxJobsPerDay: number;
  repeatComplaints: number;
  reopened: number;
  overdueExclBlockers: number;
  hasAttendance: boolean;
  verifiedVisits: number;
}): { code: string; label: string; severity: 'info' | 'warn' }[] {
  const out: { code: string; label: string; severity: 'info' | 'warn' }[] = [];
  if (row.open > Math.max(1, row.maxJobsPerDay) * 2) {
    out.push({ code: 'overloaded', label: 'High active backlog — consider workload redistribution', severity: 'warn' });
  } else if (row.open === 0) {
    out.push({ code: 'available', label: 'Available capacity for reassignment', severity: 'info' });
  }
  if (row.repeatComplaints >= 2 || row.reopened >= 2) {
    out.push({ code: 'repeat_failures', label: 'Repeat/reopened tickets — review process or training needs', severity: 'warn' });
  }
  if (row.overdueExclBlockers > 0) {
    out.push({ code: 'delayed_resolution', label: `${row.overdueExclBlockers} overdue (excl. external blockers)`, severity: 'warn' });
  }
  if (!row.hasAttendance || row.verifiedVisits === 0) {
    out.push({ code: 'limited_gps', label: 'Limited GPS/check-in data (no penalty applied)', severity: 'info' });
  }
  return out;
}

const rows = async <T>(db: Db, q: SQL) => (await db.execute(q)).rows as T[];
const one = async <T>(db: Db, q: SQL) => (await rows<T>(db, q))[0];

const IN_RANGE = (col: SQL, tz: string, from: string, to: string) =>
  sql`(${col} at time zone ${tz})::date between ${from}::date and ${to}::date`;

export async function getEngineerIntelligence(
  db: Db,
  ctx: DirectorCtx,
  rawQuery: Record<string, unknown>,
) {
  const scope = engineerBiScope(ctx.access);
  if (scope === 'none') {
    throw new HttpError(403, 'Not permitted: Engineer Performance or company reporting access required.');
  }
  const cleaned = Object.fromEntries(Object.entries(rawQuery).filter(([, v]) => v !== '' && v !== undefined));
  const parsed = querySchema.safeParse(cleaned);
  if (!parsed.success) throw invalid({ filters: 'Check engineer filter values.' });
  const f = parsed.data;
  const tz = ctx.timezone;
  const today = todayIn(tz);
  const period = resolvePeriod(f.preset, today, f.from, f.to);

  let ownEngineerId: number | null = null;
  if (scope === 'own') {
    const [e] = await db.select({ id: engineers.id }).from(engineers).where(eq(engineers.userId, ctx.userId)).limit(1);
    if (!e) {
      throw new HttpError(403, 'Your login is not linked to an engineer record.');
    }
    ownEngineerId = e.id;
  }

  const engFilter = sql`e.deleted_at is null and e.status <> 'Left'
    ${ownEngineerId !== null ? sql`and e.id = ${ownEngineerId}` : sql``}
    ${f.engineerId ? sql`and e.id = ${f.engineerId}` : sql``}
    ${f.department ? sql`and e.department = ${f.department}` : sql``}
    ${f.branch ? sql`and e.branch = ${f.branch}` : sql``}`;

  const [engRows, weeklyTrend, finSummary] = await Promise.all([
    rows<{
      id: number;
      name: string;
      department: string;
      branch: string;
      maxJobsPerDay: number;
      assigned: number;
      completed: number;
      pending: number;
      externalHold: number;
      overdueExclBlockers: number;
      reopened: number;
      slaEligible: number;
      slaMet: number;
      avgResolutionHours: number | null;
      avgRating: number | null;
      feedbackCount: number;
      amcCount: number;
      warrantyCount: number;
      chargeableCount: number;
      repeatComplaints: number;
      attendanceDays: number;
      presentDays: number;
      workedMinutes: number;
      travelKm: number;
      verifiedVisits: number;
      runoCalls: number;
      activeEscalations: number;
    }>(db, sql`
      select
        e.id,
        e.engineer_name as name,
        coalesce(nullif(e.department, ''), 'Unassigned') as department,
        coalesce(nullif(e.branch, ''), 'Unassigned') as branch,
        e.max_jobs_per_day as "maxJobsPerDay",
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and ${IN_RANGE(sql`t.created_at`, tz, period.from, period.to)}) as assigned,
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.status in ('Resolved','Closed') and t.resolved_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)}) as completed,
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.status not in ('Resolved','Closed','Cancelled')) as pending,
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.status in ('On Hold: Customer','On Hold: Material')) as "externalHold",
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.status not in ('Resolved','Closed','Cancelled','On Hold: Customer','On Hold: Material') and t.resolution_due_at < now()) as "overdueExclBlockers",
        (select coalesce(sum(t.reopen_count), 0)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and ${IN_RANGE(sql`t.created_at`, tz, period.from, period.to)}) as reopened,
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.status in ('Resolved','Closed') and t.resolved_at is not null and t.resolution_due_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)}) as "slaEligible",
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.status in ('Resolved','Closed') and t.resolved_at is not null and t.resolution_due_at is not null and t.resolved_at <= t.resolution_due_at and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)}) as "slaMet",
        (select round(avg(extract(epoch from (t.resolved_at - t.created_at)) / 3600.0)::numeric, 1)::float from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.status in ('Resolved','Closed') and t.resolved_at is not null and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)}) as "avgResolutionHours",
        (select round(avg(t.feedback_rating)::numeric, 2)::float from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.feedback_rating is not null and ${IN_RANGE(sql`t.feedback_at`, tz, period.from, period.to)}) as "avgRating",
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.feedback_rating is not null and ${IN_RANGE(sql`t.feedback_at`, tz, period.from, period.to)}) as "feedbackCount",
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.coverage = 'AMC' and ${IN_RANGE(sql`t.created_at`, tz, period.from, period.to)}) as "amcCount",
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.coverage = 'Warranty' and ${IN_RANGE(sql`t.created_at`, tz, period.from, period.to)}) as "warrantyCount",
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and t.coverage = 'Chargeable' and ${IN_RANGE(sql`t.created_at`, tz, period.from, period.to)}) as "chargeableCount",
        (select count(*)::int from tickets t where t.deleted_at is null and t.agent_id = e.user_id and ${IN_RANGE(sql`t.created_at`, tz, period.from, period.to)}
          and exists (select 1 from tickets prev where prev.site_id = t.site_id and prev.category_id = t.category_id and prev.id <> t.id and prev.deleted_at is null and prev.created_at < t.created_at and prev.created_at >= t.created_at - interval '30 days')) as "repeatComplaints",
        (select count(*)::int from lystloc_attendance a where a.engineer_id = e.id and a.day between ${period.from}::date and ${period.to}::date) as "attendanceDays",
        (select count(*)::int from lystloc_attendance a where a.engineer_id = e.id and a.day between ${period.from}::date and ${period.to}::date and a.status in ('Present','Checked out')) as "presentDays",
        (select coalesce(sum(a.worked_min), 0)::int from lystloc_attendance a where a.engineer_id = e.id and a.day between ${period.from}::date and ${period.to}::date) as "workedMinutes",
        (select coalesce(sum(tc.round_trip_km), 0)::float from travel_claims tc where tc.engineer_id = e.id and tc.status <> 'Rejected' and tc.visit_date between ${period.from}::date and ${period.to}::date) as "travelKm",
        (select count(*)::int from visit_verifications vv where vv.engineer_id = e.id and vv.status = 'VERIFIED') as "verifiedVisits",
        (select count(*)::int from runo_call_logs r where r.engineer_id = e.id and r.source_date between ${period.from}::date and ${period.to}::date) as "runoCalls",
        (select count(*)::int from escalations esc where esc.assigned_user_id = e.user_id and esc.status in ('OPEN','ACKNOWLEDGED','IN_PROGRESS')) as "activeEscalations"
      from engineers e
      where ${engFilter}
      order by e.engineer_name
    `),
    rows<{ week: string; completed: number; slaMet: number; slaEligible: number }>(db, sql`
      select to_char(date_trunc('week', t.resolved_at at time zone ${tz}), 'YYYY-MM-DD') as week,
        count(*)::int as completed,
        count(*) filter (where t.resolution_due_at is not null and t.resolved_at <= t.resolution_due_at)::int as "slaMet",
        count(*) filter (where t.resolution_due_at is not null)::int as "slaEligible"
      from tickets t
      join engineers e on e.user_id = t.agent_id and ${engFilter}
      where t.deleted_at is null and t.status in ('Resolved','Closed') and t.resolved_at is not null
        and ${IN_RANGE(sql`t.resolved_at`, tz, period.from, period.to)}
      group by 1 order by 1
    `),
    one<{ verifiedRevenue: number | null; verifiedCost: number | null }>(db, sql`
      select
        case when count(*) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1) > 0
          then coalesce(sum(case when d.is_return then -abs(d.base_net_total) else d.base_net_total end) filter (where d.doctype = 'Sales Invoice' and d.docstatus = 1), 0)::float
          else null end as "verifiedRevenue",
        case when count(*) filter (where d.doctype = 'Purchase Invoice' and d.docstatus = 1 and d.cost_verified) > 0
          then coalesce(sum(d.base_net_total) filter (where d.doctype = 'Purchase Invoice' and d.docstatus = 1 and d.cost_verified), 0)::float
          else null end as "verifiedCost"
      from erp_financial_documents d
      where d.posting_date between ${period.from}::date and ${period.to}::date
    `),
  ]);

  const enriched = engRows.map((r) => {
    const slaPct = computeFairSlaPct(r.slaMet, r.slaEligible);
    const hasAttendance = r.attendanceDays > 0;
    const confidence = computeDataConfidence({
      assigned: r.assigned,
      hasAttendance,
      hasVerifiedVisits: r.verifiedVisits > 0,
    });
    const insights = deriveEngineerInsights({
      open: r.pending - r.externalHold,
      maxJobsPerDay: r.maxJobsPerDay,
      repeatComplaints: r.repeatComplaints,
      reopened: r.reopened,
      overdueExclBlockers: r.overdueExclBlockers,
      hasAttendance,
      verifiedVisits: r.verifiedVisits,
    });
    return {
      ...r,
      fairSlaPct: slaPct,
      productiveHours: Math.round((r.workedMinutes / 60) * 10) / 10,
      utilizationPct: r.maxJobsPerDay > 0 ? Math.round(((r.pending - r.externalHold) / r.maxJobsPerDay) * 100) : null,
      confidence,
      insights,
    };
  });

  const totals = enriched.reduce(
    (acc, r) => ({
      assigned: acc.assigned + r.assigned,
      completed: acc.completed + r.completed,
      pending: acc.pending + r.pending,
      externalHold: acc.externalHold + r.externalHold,
      overdueExclBlockers: acc.overdueExclBlockers + r.overdueExclBlockers,
      repeatComplaints: acc.repeatComplaints + r.repeatComplaints,
      reopened: acc.reopened + r.reopened,
      slaMet: acc.slaMet + r.slaMet,
      slaEligible: acc.slaEligible + r.slaEligible,
      travelKm: Math.round((acc.travelKm + r.travelKm) * 10) / 10,
      verifiedVisits: acc.verifiedVisits + r.verifiedVisits,
    }),
    { assigned: 0, completed: 0, pending: 0, externalHold: 0, overdueExclBlockers: 0, repeatComplaints: 0, reopened: 0, slaMet: 0, slaEligible: 0, travelKm: 0, verifiedVisits: 0 },
  );

  return {
    generatedAt: new Date().toISOString(),
    scope,
    period,
    governance: {
      finalRankingsPublished: false,
      employeeWeightsApproved: false,
      leaveDataAvailable: false,
      note: 'Final employee rankings are withheld pending management-approved weights and verified leave data. External blockers (customer/material hold) and missing GPS data are never penalized.',
    },
    totals: {
      ...totals,
      fairSlaPct: computeFairSlaPct(totals.slaMet, totals.slaEligible),
      verifiedServiceRevenue: scope === 'all' ? (finSummary?.verifiedRevenue ?? null) : null,
      verifiedServiceCost: scope === 'all' ? (finSummary?.verifiedCost ?? null) : null,
    },
    weeklyTrend: weeklyTrend.map((w) => ({
      ...w,
      slaPct: computeFairSlaPct(w.slaMet, w.slaEligible),
    })),
    engineers: enriched,
  };
}
