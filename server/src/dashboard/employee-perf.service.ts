/**
 * Phase 5 — Company-wide Employee Performance Framework & Role-Based Scorecards.
 *
 * Governance & fairness invariants:
 *  - Zero hardcoded employee IDs or role names.
 *  - Policies remain `draft` until explicit management approval (`approved_at`).
 *  - Missing data NEVER equates to 0 or poor performance; returns `provisional`
 *    or `unavailable` (`null`).
 *  - External blockers and missing leave records never trigger automatic penalties.
 *  - No public offender rankings or automated disciplinary actions.
 *  - Dynamic RBAC: `all` (company-wide), `own` (personal only), `none` (403).
 *  - All policy changes, approvals, and appeals audited in `employee_score_audit`.
 */
import { desc, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Access } from '../auth/permissions.js';
import { level } from '../auth/permissions.js';
import type { Db } from '../db/client.js';
import {
  employeeKpiTemplates,
  employeeRecognitions,
  employeeScoreAudit,
  employeeScorecardReviews,
} from '../db/schema.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { todayIn } from '../assets/assets.service.js';
import { PERIOD_PRESETS, resolvePeriod, type DirectorCtx } from './director.service.js';

export type KpiWeightItem = {
  key: string;
  label: string;
  weight: number;
  target: number;
  higherIsBetter: boolean;
};

export function employeePerfScope(access: Access): 'all' | 'own' | 'none' {
  if (access.isAdmin) return 'all';
  const rep = level(access, 'Ticket', 'report');
  const perf = level(access, 'Engineer Performance', 'read');
  if (rep === 'all' || perf === 'all') return 'all';
  if (rep === 'own' || perf === 'own') return 'own';
  return 'none';
}

/** Pure validator: weights must be non-negative finite numbers summing strictly to 100. */
export function validateTemplateWeights(items: KpiWeightItem[]): { valid: boolean; total: number; error?: string } {
  if (!items.length) return { valid: false, total: 0, error: 'At least one KPI metric is required.' };
  const keys = new Set<string>();
  let total = 0;
  for (const it of items) {
    if (!it.key.trim()) return { valid: false, total, error: 'Metric key cannot be empty.' };
    if (keys.has(it.key)) return { valid: false, total, error: `Duplicate metric key '${it.key}'.` };
    keys.add(it.key);
    if (!Number.isFinite(it.weight) || it.weight < 0) return { valid: false, total, error: `Invalid weight for '${it.key}'.` };
    if (!Number.isFinite(it.target) || it.target <= 0) return { valid: false, total, error: `Target for '${it.key}' must be > 0.` };
    total += it.weight;
  }
  const rounded = Math.round(total * 1000) / 1000;
  if (Math.abs(rounded - 100) > 0.001) {
    return { valid: false, total: rounded, error: `Weights must sum to 100 (got ${rounded}).` };
  }
  return { valid: true, total: rounded };
}

/** Pure 0–100 normalizer: returns null when raw value or target is missing. */
export function normalizeMetricTo100(raw: number | null | undefined, target: number, higherIsBetter: boolean): number | null {
  if (raw === null || raw === undefined || !Number.isFinite(raw) || !Number.isFinite(target) || target <= 0) return null;
  const ratio = higherIsBetter ? raw / target : target / Math.max(raw, 0.0001);
  return Math.round(Math.max(0, Math.min(100, ratio * 100)) * 10) / 10;
}

/** Pure configurable scoring engine: never penalizes missing metrics. */
export function computeWeightedScore(
  items: KpiWeightItem[],
  rawValues: Record<string, number | null | undefined>,
  sampleSize: number,
  minSampleSize: number,
): {
  score: number | null;
  scoreStatus: 'verified' | 'provisional' | 'unavailable';
  dataCoveragePct: number;
  confidence: 'high' | 'medium' | 'low';
  breakdown: { key: string; label: string; raw: number | null; normalized: number | null; weight: number }[];
} {
  let availableWeight = 0;
  let weightedSum = 0;
  const breakdown = items.map((it) => {
    const raw = rawValues[it.key] ?? null;
    const normalized = normalizeMetricTo100(raw, it.target, it.higherIsBetter);
    if (normalized !== null) {
      availableWeight += it.weight;
      weightedSum += normalized * it.weight;
    }
    return { key: it.key, label: it.label, raw, normalized, weight: it.weight };
  });

  const dataCoveragePct = Math.round(availableWeight * 10) / 10;
  if (availableWeight <= 0) {
    return { score: null, scoreStatus: 'unavailable', dataCoveragePct: 0, confidence: 'low', breakdown };
  }
  const score = Math.round((weightedSum / availableWeight) * 10) / 10;
  const meetsSample = sampleSize >= minSampleSize;
  const scoreStatus = meetsSample && dataCoveragePct >= 100 ? 'verified' : 'provisional';
  const confidence = meetsSample && dataCoveragePct >= 80 ? 'high' : dataCoveragePct >= 50 ? 'medium' : 'low';
  return { score, scoreStatus, dataCoveragePct, confidence, breakdown };
}

const querySchema = z.object({
  preset: z.enum(PERIOD_PRESETS).default('last_month'),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  department: z.string().trim().max(140).optional(),
});

const rows = async <T>(db: Db, q: SQL) => (await db.execute(q)).rows as T[];
const one = async <T>(db: Db, q: SQL) => (await rows<T>(db, q))[0];

export async function getEmployeePerformanceOverview(
  db: Db,
  ctx: DirectorCtx,
  rawQuery: Record<string, unknown>,
) {
  const scope = employeePerfScope(ctx.access);
  if (scope === 'none') {
    throw new HttpError(403, 'Not permitted: Employee Performance access required.');
  }
  const cleaned = Object.fromEntries(Object.entries(rawQuery).filter(([, v]) => v !== '' && v !== undefined));
  const parsed = querySchema.safeParse(cleaned);
  if (!parsed.success) throw invalid({ filters: 'Check employee performance filters.' });
  const f = parsed.data;
  const today = todayIn(ctx.timezone);
  const period = resolvePeriod(f.preset, today, f.from, f.to);

  const [identity, templates, reviews, recognitions, deptSummary] = await Promise.all([
    one<{
      totalUsers: number;
      linkedEngineers: number;
      mappedRuno: number;
      unmappedEngineers: number;
      duplicateRunoMappings: number;
    }>(db, sql`
      select
        (select count(*)::int from users where is_active = true) as "totalUsers",
        (select count(*)::int from engineers where deleted_at is null and user_id is not null) as "linkedEngineers",
        (select count(distinct user_id)::int from runo_user_mappings where user_id is not null and reviewed_at is not null) as "mappedRuno",
        (select count(*)::int from engineers where deleted_at is null and user_id is null) as "unmappedEngineers",
        (select count(*)::int from (select user_id from runo_user_mappings where user_id is not null group by user_id having count(*) > 1) d) as "duplicateRunoMappings"
    `),
    db.select().from(employeeKpiTemplates).orderBy(employeeKpiTemplates.templateKey, desc(employeeKpiTemplates.version)),
    rows<Record<string, unknown>>(db, sql`
      select
        sr.id, sr.user_id as "userId", u.full_name as "employeeName",
        coalesce(nullif(e.department, ''), 'Unassigned') as department,
        coalesce(nullif(e.designation, ''), 'Staff') as designation,
        t.role_label as "roleLabel", t.version as "templateVersion", t.status as "policyStatus",
        sr.period_from::text as "periodFrom", sr.period_to::text as "periodTo",
        sr.score_status as "scoreStatus", sr.normalized_score::float as "normalizedScore",
        sr.data_coverage_pct::float as "dataCoveragePct", sr.confidence,
        sr.eligibility_note as "eligibilityNote", sr.review_status as "reviewStatus",
        sr.is_private_coaching as "isPrivateCoaching"
      from employee_scorecard_reviews sr
      join users u on u.id = sr.user_id
      join employee_kpi_templates t on t.id = sr.template_id
      left join engineers e on e.user_id = u.id and e.deleted_at is null
      where 1=1
        ${scope === 'own' ? sql`and sr.user_id = ${ctx.userId}` : sql``}
        ${f.department ? sql`and e.department = ${f.department}` : sql``}
      order by sr.period_to desc, u.full_name
      limit 100
    `),
    db
      .select({
        id: employeeRecognitions.id,
        userId: employeeRecognitions.userId,
        awardType: employeeRecognitions.awardType,
        periodLabel: employeeRecognitions.periodLabel,
        reason: employeeRecognitions.reason,
        consentVerified: employeeRecognitions.consentVerified,
        publishedAt: employeeRecognitions.publishedAt,
      })
      .from(employeeRecognitions)
      .where(scope === 'own' ? eq(employeeRecognitions.userId, ctx.userId) : eq(employeeRecognitions.consentVerified, true))
      .orderBy(desc(employeeRecognitions.createdAt))
      .limit(20),
    rows<{ department: string; employees: number; avgCoverage: number | null }>(db, sql`
      select coalesce(nullif(e.department, ''), 'Unassigned') as department,
        count(distinct e.id)::int as employees,
        round(avg(sr.data_coverage_pct)::numeric, 1)::float as "avgCoverage"
      from engineers e
      left join employee_scorecard_reviews sr on sr.user_id = e.user_id
      where e.deleted_at is null and e.status <> 'Left'
        ${scope === 'own' ? sql`and e.user_id = ${ctx.userId}` : sql``}
      group by 1 order by employees desc
    `),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    scope,
    period,
    governance: {
      policiesRequireApproval: true,
      leaveDataAvailable: false,
      noPublicNegativeRanking: true,
      noAutomatedDiscipline: true,
      note: 'All KPI scoring policies remain Draft until management approval. Missing leave/metrics never penalize employees.',
    },
    identityReconciliation: identity ?? {
      totalUsers: 0,
      linkedEngineers: 0,
      mappedRuno: 0,
      unmappedEngineers: 0,
      duplicateRunoMappings: 0,
    },
    templates,
    reviews,
    recognitions,
    departmentSummary: deptSummary,
  };
}

const createTemplateSchema = z.object({
  templateKey: z.string().trim().regex(/^[a-z0-9_]{2,60}$/),
  roleLabel: z.string().trim().min(2).max(100),
  minSampleSize: z.number().int().min(1).max(200).default(5),
  weights: z.array(z.object({
    key: z.string().trim().min(1).max(60),
    label: z.string().trim().min(1).max(100),
    weight: z.number().finite().min(0).max(100),
    target: z.number().finite().positive(),
    higherIsBetter: z.boolean().default(true),
  })).min(1),
});

export async function createKpiTemplate(db: Db, ctx: DirectorCtx, rawBody: unknown) {
  if (!ctx.access.isAdmin) {
    throw new HttpError(403, 'Not permitted: only Admin may create KPI scoring templates.');
  }
  const parsed = createTemplateSchema.safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ template: parsed.error.issues[0]?.message ?? 'Invalid template.' });
  const p = parsed.data;
  const check = validateTemplateWeights(p.weights);
  if (!check.valid) throw invalid({ weights: check.error ?? 'Invalid weights.' });

  return db.transaction(async (tx) => {
    const [latest] = await tx
      .select({ v: sql<number>`coalesce(max(${employeeKpiTemplates.version}), 0)::int` })
      .from(employeeKpiTemplates)
      .where(eq(employeeKpiTemplates.templateKey, p.templateKey));
    const version = (latest?.v ?? 0) + 1;

    const [created] = await tx
      .insert(employeeKpiTemplates)
      .values({
        templateKey: p.templateKey,
        roleLabel: p.roleLabel,
        version,
        status: 'draft',
        weightsJson: p.weights,
        minSampleSize: p.minSampleSize,
        createdBy: ctx.userId,
      })
      .returning();

    await tx.insert(employeeScoreAudit).values({
      entityType: 'kpi_template',
      entityId: created!.id,
      actorUserId: ctx.userId,
      action: 'created_draft',
      reason: `Created draft KPI template ${p.templateKey} v${version}`,
      beforeJson: null,
      afterJson: created!,
    });
    return created!;
  });
}

export async function approveKpiTemplate(db: Db, ctx: DirectorCtx, templateId: number, reason = 'Management approval') {
  if (!ctx.access.isAdmin) {
    throw new HttpError(403, 'Not permitted: only Admin may approve KPI scoring templates.');
  }
  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(employeeKpiTemplates).where(eq(employeeKpiTemplates.id, templateId)).limit(1);
    if (!existing) throw notFound('KPI template');
    if (existing.status === 'approved') return existing;

    const [updated] = await tx
      .update(employeeKpiTemplates)
      .set({ status: 'approved', approvedBy: ctx.userId, approvedAt: new Date(), updatedAt: new Date() })
      .where(eq(employeeKpiTemplates.id, templateId))
      .returning();

    await tx.insert(employeeScoreAudit).values({
      entityType: 'kpi_template',
      entityId: templateId,
      actorUserId: ctx.userId,
      action: 'approved',
      reason,
      beforeJson: existing,
      afterJson: updated!,
    });
    return updated!;
  });
}

export async function appealScorecardReview(db: Db, ctx: DirectorCtx, reviewId: number, rawBody: unknown) {
  const parsed = z.object({ note: z.string().trim().min(5).max(2000) }).safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ note: 'Provide an appeal/correction note (min 5 chars).' });

  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(employeeScorecardReviews).where(eq(employeeScorecardReviews.id, reviewId)).limit(1);
    if (!existing) throw notFound('Scorecard review');
    if (!ctx.access.isAdmin && existing.userId !== ctx.userId) {
      throw new HttpError(403, 'Not permitted to appeal another employee’s scorecard.');
    }
    const [updated] = await tx
      .update(employeeScorecardReviews)
      .set({ reviewStatus: 'appealed', reviewNotes: parsed.data.note, updatedAt: new Date() })
      .where(eq(employeeScorecardReviews.id, reviewId))
      .returning();

    await tx.insert(employeeScoreAudit).values({
      entityType: 'scorecard_review',
      entityId: reviewId,
      actorUserId: ctx.userId,
      action: 'appealed',
      reason: parsed.data.note,
      beforeJson: existing,
      afterJson: updated!,
    });
    return updated!;
  });
}
