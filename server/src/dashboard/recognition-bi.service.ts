/**
 * Phase 6 — Weekly Employee Recognition, Performance Improvement & Management Review.
 *
 * Reuses existing Phase 5 tables (`employee_recognitions`, `employee_scorecard_reviews`,
 * `employee_score_audit`, `employee_kpi_templates`) plus additive `employee_improvement_plans`.
 *
 * Safety & fairness invariants:
 *  - Automated publishing is DISABLED by default (`autoPublishEnabled: false`).
 *  - Only `approved` KPI policies with `verified` scores can enter recognition candidates.
 *  - Publishing requires explicit Admin approval AND `consentVerified = true`.
 *  - Supports revocation with immutable audit trail.
 *  - Duplicate awards prevented by unique index `(user_id, award_type, period_label)`.
 *  - Confidential improvement plans are restricted strictly to Admin or the employee.
 *  - TV Display endpoint exposes ONLY `published` + `consent_verified = true` positive
 *    awards — NEVER salaries, financial records, confidential reviews, or negative rankings.
 */
import { desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import {
  employeeImprovementPlans,
  employeeRecognitions,
  employeeScoreAudit,
} from '../db/schema.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import type { DirectorCtx } from './director.service.js';
import { employeePerfScope } from './employee-perf.service.js';

export const RECOGNITION_CATEGORIES = [
  'best_engineer',
  'best_service_coordinator',
  'best_sales_performer',
  'most_improved_employee',
  'best_team',
] as const;
export type RecognitionCategory = (typeof RECOGNITION_CATEGORIES)[number];

export type CandidateInput = {
  userId: number;
  employeeName: string;
  department: string;
  policyStatus: string;
  scoreStatus: string;
  normalizedScore: number | null;
  previousScore: number | null;
};

/** Pure candidate filter: strictly excludes unapproved policies & provisional/unavailable scores. */
export function selectEligibleCandidates(inputs: CandidateInput[]) {
  const eligible = inputs.filter(
    (c) =>
      c.policyStatus === 'approved' &&
      c.scoreStatus === 'verified' &&
      c.normalizedScore !== null &&
      Number.isFinite(c.normalizedScore),
  );
  // Deterministic ordering: score DESC, then improvement delta DESC, then name ASC (handles ties fairly!)
  eligible.sort((a, b) => {
    const scoreDiff = (b.normalizedScore ?? 0) - (a.normalizedScore ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    const impA = a.previousScore !== null ? (a.normalizedScore ?? 0) - a.previousScore : -999;
    const impB = b.previousScore !== null ? (b.normalizedScore ?? 0) - b.previousScore : -999;
    if (impB !== impA) return impB - impA;
    return a.employeeName.localeCompare(b.employeeName);
  });
  return eligible.map((c, idx) => ({
    ...c,
    improvementDelta: c.previousScore !== null ? Math.round(((c.normalizedScore ?? 0) - c.previousScore) * 10) / 10 : null,
    isTiedWithPrevious: idx > 0 && eligible[idx - 1]?.normalizedScore === c.normalizedScore,
  }));
}

const rows = async <T>(db: Db, q: ReturnType<typeof sql>) => (await db.execute(q)).rows as T[];

export async function getRecognitionOverview(db: Db, ctx: DirectorCtx) {
  const scope = employeePerfScope(ctx.access);
  if (scope === 'none') {
    throw new HttpError(403, 'Not permitted: Recognition & Review access required.');
  }

  const [candidatesRaw, awards, improvementPlans, audits] = await Promise.all([
    rows<CandidateInput>(db, sql`
      select
        sr.user_id as "userId",
        u.full_name as "employeeName",
        coalesce(nullif(e.department, ''), 'Unassigned') as department,
        t.status as "policyStatus",
        sr.score_status as "scoreStatus",
        sr.normalized_score::float as "normalizedScore",
        (
          select prev.normalized_score::float
          from employee_scorecard_reviews prev
          where prev.user_id = sr.user_id and prev.template_id = sr.template_id and prev.period_to < sr.period_from
          order by prev.period_to desc limit 1
        ) as "previousScore"
      from employee_scorecard_reviews sr
      join users u on u.id = sr.user_id
      join employee_kpi_templates t on t.id = sr.template_id
      left join engineers e on e.user_id = u.id and e.deleted_at is null
      order by sr.period_to desc
      limit 100
    `),
    rows<Record<string, unknown>>(db, sql`
      select
        r.id, r.user_id as "userId", u.full_name as "employeeName",
        coalesce(nullif(e.designation, ''), 'Team Member') as designation,
        coalesce(nullif(e.department, ''), 'Unassigned') as department,
        coalesce(nullif(e.image_url, ''), '') as "imageUrl",
        r.award_type as "awardType", r.category, r.period_label as "periodLabel",
        r.status, r.reason, r.highlights_json as "highlights",
        r.consent_verified as "consentVerified",
        r.published_at::text as "publishedAt",
        r.revoked_at::text as "revokedAt",
        r.revoke_reason as "revokeReason"
      from employee_recognitions r
      join users u on u.id = r.user_id
      left join engineers e on e.user_id = u.id and e.deleted_at is null
      where 1=1
        ${scope === 'own' ? sql`and (r.user_id = ${ctx.userId} or (r.status = 'published' and r.consent_verified = true))` : sql``}
      order by r.created_at desc
      limit 100
    `),
    rows<Record<string, unknown>>(db, sql`
      select
        ip.id, ip.user_id as "userId", u.full_name as "employeeName",
        ip.review_id as "reviewId", ip.manager_user_id as "managerUserId",
        ip.summary, ip.contributing_factors as "contributingFactors",
        ip.coaching_tasks_json as "coachingTasks",
        ip.review_due_date::text as "reviewDueDate",
        ip.status, ip.employee_feedback as "employeeFeedback",
        ip.is_confidential as "isConfidential",
        ip.updated_at::text as "updatedAt"
      from employee_improvement_plans ip
      join users u on u.id = ip.user_id
      where 1=1
        ${ctx.access.isAdmin ? sql`and true` : sql`and ip.user_id = ${ctx.userId}`}
      order by ip.updated_at desc
      limit 50
    `),
    ctx.access.isAdmin
      ? db.select().from(employeeScoreAudit).orderBy(desc(employeeScoreAudit.createdAt)).limit(25)
      : Promise.resolve([]),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    scope,
    autoPublishEnabled: false,
    candidates: selectEligibleCandidates(candidatesRaw),
    awards,
    improvementPlans,
    audits,
  };
}

/** Safe TV / large-screen display feed: ONLY published + consent-verified positive awards. */
export async function getPublicRecognitionDisplay(db: Db) {
  const awards = await rows<{
    id: number;
    employeeName: string;
    designation: string;
    department: string;
    imageUrl: string;
    awardType: string;
    category: string;
    periodLabel: string;
    reason: string;
    publishedAt: string | null;
  }>(db, sql`
    select
      r.id, u.full_name as "employeeName",
      coalesce(nullif(e.designation, ''), 'Team Member') as designation,
      coalesce(nullif(e.department, ''), 'Dreamzcraft') as department,
      coalesce(nullif(e.image_url, ''), '') as "imageUrl",
      r.award_type as "awardType", r.category, r.period_label as "periodLabel",
      r.reason, r.published_at::text as "publishedAt"
    from employee_recognitions r
    join users u on u.id = r.user_id
    left join engineers e on e.user_id = u.id and e.deleted_at is null
    where r.status = 'published' and r.consent_verified = true
    order by r.published_at desc nulls last, r.id desc
    limit 20
  `);
  return {
    generatedAt: new Date().toISOString(),
    title: 'Dreamzcraft Infomatics — Employee Recognition Wall',
    awards,
  };
}

const nominateSchema = z.object({
  userId: z.number().int().positive(),
  awardType: z.string().trim().min(2).max(60),
  category: z.enum(RECOGNITION_CATEGORIES).default('best_engineer'),
  periodLabel: z.string().trim().min(2).max(40),
  reason: z.string().trim().max(1000).default(''),
});

export async function nominateRecognitionCandidate(db: Db, ctx: DirectorCtx, rawBody: unknown) {
  if (!ctx.access.isAdmin) {
    throw new HttpError(403, 'Not permitted: only Admin may nominate recognition candidates.');
  }
  const parsed = nominateSchema.safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ nomination: parsed.error.issues[0]?.message ?? 'Invalid nomination.' });
  const p = parsed.data;

  return db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(employeeRecognitions)
      .values({
        userId: p.userId,
        awardType: p.awardType,
        category: p.category,
        periodLabel: p.periodLabel,
        status: 'candidate',
        reason: p.reason,
        consentVerified: false,
      })
      .onConflictDoNothing()
      .returning();

    if (!inserted) {
      throw new HttpError(409, 'Duplicate award: this employee already has this award for the specified period.');
    }

    await tx.insert(employeeScoreAudit).values({
      entityType: 'recognition',
      entityId: inserted.id,
      actorUserId: ctx.userId,
      action: 'nominated',
      reason: p.reason || `Nominated for ${p.awardType} (${p.periodLabel})`,
      beforeJson: null,
      afterJson: inserted,
    });
    return inserted;
  });
}

export async function approveAndPublishRecognition(db: Db, ctx: DirectorCtx, recognitionId: number, rawBody: unknown) {
  if (!ctx.access.isAdmin) {
    throw new HttpError(403, 'Not permitted: only Admin may approve/publish recognition.');
  }
  const parsed = z.object({ consentVerified: z.boolean(), publish: z.boolean().default(true) }).safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ consent: 'Provide consentVerified boolean.' });
  if (parsed.data.publish && !parsed.data.consentVerified) {
    throw invalid({ consentVerified: 'Employee consent MUST be verified before publishing recognition.' });
  }

  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(employeeRecognitions).where(eq(employeeRecognitions.id, recognitionId)).limit(1);
    if (!existing) throw notFound('Recognition record');
    const nextStatus = parsed.data.publish ? 'published' : 'approved';
    const [updated] = await tx
      .update(employeeRecognitions)
      .set({
        status: nextStatus,
        consentVerified: parsed.data.consentVerified,
        approvedBy: ctx.userId,
        publishedAt: parsed.data.publish ? new Date() : null,
      })
      .where(eq(employeeRecognitions.id, recognitionId))
      .returning();

    await tx.insert(employeeScoreAudit).values({
      entityType: 'recognition',
      entityId: recognitionId,
      actorUserId: ctx.userId,
      action: nextStatus,
      reason: parsed.data.publish ? 'Approved & published with verified employee consent' : 'Approved (not yet published)',
      beforeJson: existing,
      afterJson: updated!,
    });
    return updated!;
  });
}

export async function revokeRecognition(db: Db, ctx: DirectorCtx, recognitionId: number, rawBody: unknown) {
  if (!ctx.access.isAdmin) {
    throw new HttpError(403, 'Not permitted: only Admin may revoke recognition.');
  }
  const parsed = z.object({ reason: z.string().trim().min(5).max(1000) }).safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ reason: 'Provide a revocation reason (min 5 chars).' });

  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(employeeRecognitions).where(eq(employeeRecognitions.id, recognitionId)).limit(1);
    if (!existing) throw notFound('Recognition record');
    const [updated] = await tx
      .update(employeeRecognitions)
      .set({
        status: 'revoked',
        revokedBy: ctx.userId,
        revokedAt: new Date(),
        revokeReason: parsed.data.reason,
      })
      .where(eq(employeeRecognitions.id, recognitionId))
      .returning();

    await tx.insert(employeeScoreAudit).values({
      entityType: 'recognition',
      entityId: recognitionId,
      actorUserId: ctx.userId,
      action: 'revoked',
      reason: parsed.data.reason,
      beforeJson: existing,
      afterJson: updated!,
    });
    return updated!;
  });
}

const improvementSchema = z.object({
  userId: z.number().int().positive(),
  reviewId: z.number().int().positive().nullable().optional(),
  summary: z.string().trim().min(5).max(2000),
  contributingFactors: z.string().trim().max(2000).default(''),
  reviewDueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

export async function createImprovementPlan(db: Db, ctx: DirectorCtx, rawBody: unknown) {
  if (!ctx.access.isAdmin) {
    throw new HttpError(403, 'Not permitted: only authorized management may create confidential coaching plans.');
  }
  const parsed = improvementSchema.safeParse(rawBody ?? {});
  if (!parsed.success) throw invalid({ plan: parsed.error.issues[0]?.message ?? 'Invalid improvement plan.' });
  const p = parsed.data;

  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(employeeImprovementPlans)
      .values({
        userId: p.userId,
        reviewId: p.reviewId ?? null,
        managerUserId: ctx.userId,
        summary: p.summary,
        contributingFactors: p.contributingFactors,
        reviewDueDate: p.reviewDueDate ?? null,
        status: 'open',
        isConfidential: true,
      })
      .returning();

    await tx.insert(employeeScoreAudit).values({
      entityType: 'improvement_plan',
      entityId: created!.id,
      actorUserId: ctx.userId,
      action: 'created_confidential_plan',
      reason: 'Private coaching/improvement plan created',
      beforeJson: null,
      afterJson: { id: created!.id, userId: created!.userId, status: created!.status, isConfidential: true },
    });
    return created!;
  });
}
