/**
 * Escalation Matrix evaluation engine (Phase 3).
 *
 * Safety invariants:
 *  - Fail-closed: `engineEnabled` defaults to false; when disabled, persisted evaluation returns
 *    immediately with `skipped: true` and writes nothing.
 *  - Dry-run mode is strictly READ-ONLY: zero inserts into escalations, escalation_actions,
 *    escalation_deliveries, or escalation_runs.
 *  - Zero external notifications or delivery jobs are created in Phase 3 (reserved for Phase 4).
 *  - Database-enforced duplicate prevention via unique `occurrence_key` + `ON CONFLICT DO NOTHING`.
 *  - Bounded batches to avoid full-table scans.
 */
import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  customers,
  escalationActions,
  escalationRules,
  escalationRuns,
  escalations,
  serviceCalls,
  tickets,
} from '../db/schema.js';
import { loadCalendar } from '../sla/sla.service.js';
import { repeatRules } from '../tickets/history.service.js';
import { todayIn } from '../assets/assets.service.js';
import { captureError } from '../errors/capture.js';
import {
  OPEN_CALL_STATUSES,
  OPEN_TICKET_STATUSES,
  evaluateServiceCallRule,
  evaluateTicketRule,
  type EvaluationMatch,
  type ServiceCallEvalCandidate,
  type TicketEvalCandidate,
} from './evaluators.js';
import { nextEscalationNo } from './identity.js';
import { resolveRecipientsForRule, type EscalationRuleRecord } from './recipients.js';
import { enqueueEscalationDeliveries } from './notifications.service.js';

export type EvaluateOptions = {
  dryRun?: boolean;
  engineEnabled: boolean;
  timezone: string;
  now?: Date;
  batchSize?: number;
  ruleIds?: number[];
  triggerSource?: string;
  /** Optional independent cursors (exclusive upper bound on source record id) for pagination across >batchSize records. */
  cursorId?: number;
  ticketCursorId?: number;
  callCursorId?: number;
  /** Maximum pages to scan in one invocation (default 10) to avoid starvation while bounding runtime. */
  maxPages?: number;
  /** Test-only escape hatch when NODE_ENV === 'test' to evaluate synthetic rules without mutating global config. */
  allowInTest?: boolean;
  env?: string;
};

export type EvaluationSummary = {
  dryRun: boolean;
  enabled: boolean;
  skipped: boolean;
  skipReason?: string;
  runId: number | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  rulesChecked: number;
  evaluatedCount: number;
  matchedCount: number;
  createdCount: number;
  duplicateCount: number;
  skippedCount: number;
  failedCount: number;
  hasMore: boolean;
  nextTicketCursorId: number | null;
  nextCallCursorId: number | null;
  matches: (EvaluationMatch & { recipients: number[]; persisted: boolean; duplicate?: boolean })[];
  errors: { ruleId: number; sourceType: string; sourceId: number; reason: string }[];
};

const MAX_BATCH = 500;
const MAX_PAGES = 20;

async function loadTicketCandidates(
  db: Db,
  repeatDays: number,
  exactSub: boolean,
  resolvedOnly: boolean,
  timezone: string,
  now: Date,
  limit: number,
  beforeId?: number,
): Promise<TicketEvalCandidate[]> {
  const today = todayIn(timezone, now);
  const conds = [isNull(tickets.deletedAt), inArray(tickets.status, [...OPEN_TICKET_STATUSES])];
  if (beforeId !== undefined) conds.push(lt(tickets.id, beforeId));
  const rows = await db
    .select({
      t: tickets,
      customerGroup: customers.customerGroup,
    })
    .from(tickets)
    .innerJoin(customers, eq(customers.id, tickets.customerId))
    .where(and(...conds))
    .orderBy(desc(tickets.id))
    .limit(limit);

  if (!rows.length) return [];

  // Single batched repeat-complaint query (no N+1)
  const siteIds = [...new Set(rows.map((r) => r.t.siteId))];
  const repeatRows = await db.execute<{ site_id: string; category_id: string; subcategory_id: string; n: number }>(sql`
    select site_id, category_id, subcategory_id, count(*)::int as n
    from tickets
    where deleted_at is null
      and status <> 'Cancelled'
      ${resolvedOnly ? sql`and status in ('Resolved', 'Closed')` : sql``}
      and site_id in (${sql.join(siteIds.map((id) => sql`${id}`), sql`, `)})
      and (created_at at time zone ${timezone})::date >= (${today}::date - ${repeatDays}::int)
    group by site_id, category_id, subcategory_id
  `);

  const countFor = (siteId: number, categoryId: number, subcategoryId: number) =>
    repeatRows.rows
      .filter((r) => Number(r.site_id) === siteId && Number(r.category_id) === categoryId && (!exactSub || Number(r.subcategory_id) === subcategoryId))
      .reduce((acc, r) => acc + Number(r.n), 0);

  return rows.map(({ t, customerGroup }) => ({
    id: t.id,
    ticketNo: t.ticketNo,
    customerId: t.customerId,
    customerGroup,
    siteId: t.siteId,
    categoryId: t.categoryId,
    subcategoryId: t.subcategoryId,
    coverage: t.coverage,
    priority: t.priority,
    slaPolicyId: t.slaPolicyId,
    status: t.status,
    agentId: t.agentId,
    assignedAt: t.assignedAt,
    createdAt: t.createdAt,
    firstResponseAt: t.firstResponseAt,
    responseDueAt: t.responseDueAt,
    resolutionDueAt: t.resolutionDueAt,
    resolvedAt: t.resolvedAt,
    closedAt: t.closedAt,
    holdStartedAt: t.holdStartedAt,
    slaPausedMinutes: t.slaPausedMinutes,
    reopenCount: t.reopenCount,
    repeatCountInWindow: countFor(t.siteId, t.categoryId, t.subcategoryId),
  }));
}

async function loadCallCandidates(db: Db, limit: number, beforeId?: number): Promise<ServiceCallEvalCandidate[]> {
  const conds = [isNull(serviceCalls.deletedAt), inArray(serviceCalls.status, [...OPEN_CALL_STATUSES])];
  if (beforeId !== undefined) conds.push(lt(serviceCalls.id, beforeId));
  const rows = await db
    .select({
      c: serviceCalls,
      customerGroup: customers.customerGroup,
      hasReached: sql<boolean>`exists (select 1 from call_engineers ce where ce.call_id = ${serviceCalls.id} and ce.reached_at is not null)`,
    })
    .from(serviceCalls)
    .innerJoin(customers, eq(customers.id, serviceCalls.customerId))
    .where(and(...conds))
    .orderBy(desc(serviceCalls.id))
    .limit(limit);

  return rows.map(({ c, customerGroup, hasReached }) => ({
    id: c.id,
    callNo: c.callNo,
    ticketId: c.ticketId,
    customerId: c.customerId,
    customerGroup,
    categoryId: c.categoryId,
    coverage: c.coverage,
    priority: c.priority,
    status: c.status,
    coordinatorId: c.coordinatorId,
    scheduledDate: c.scheduledDate,
    slotEnd: c.slotEnd,
    createdAt: c.createdAt,
    hasReached: Boolean(hasReached),
  }));
}

export async function evaluateEscalations(db: Db, opts: EvaluateOptions): Promise<EvaluationSummary> {
  const started = Date.now();
  const startedAt = new Date(started);
  const now = opts.now ?? startedAt;
  const dryRun = Boolean(opts.dryRun);
  const batchSize = Math.max(1, Math.min(opts.batchSize ?? 200, MAX_BATCH));
  const enabled = opts.engineEnabled || (opts.env === 'test' && Boolean(opts.allowInTest));

  const empty = (skipReason: string): EvaluationSummary => {
    const finished = Date.now();
    return {
      dryRun,
      enabled,
      skipped: true,
      skipReason,
      runId: null,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      rulesChecked: 0,
      evaluatedCount: 0,
      matchedCount: 0,
      createdCount: 0,
      duplicateCount: 0,
      skippedCount: 0,
      failedCount: 0,
      hasMore: false,
      nextTicketCursorId: null,
      nextCallCursorId: null,
      matches: [],
      errors: [],
    };
  };

  if (!dryRun && !enabled) {
    return empty('ESCALATION_ENGINE_ENABLED is false; persisted evaluation is disabled.');
  }

  const ruleConds = [isNull(escalationRules.deletedAt), eq(escalationRules.isActive, true)];
  if (opts.ruleIds?.length) ruleConds.push(inArray(escalationRules.id, opts.ruleIds));
  const activeRules: EscalationRuleRecord[] = await db
    .select()
    .from(escalationRules)
    .where(and(...ruleConds))
    .orderBy(escalationRules.id);

  if (!activeRules.length) {
    return empty('No active escalation rules configured.');
  }

  let runId: number | null = null;
  if (!dryRun) {
    const [runRow] = await db
      .insert(escalationRuns)
      .values({ triggerSource: opts.triggerSource ?? 'manual_api', status: 'RUNNING', startedAt })
      .returning({ id: escalationRuns.id });
    runId = runRow!.id;
  }

  const summary: EvaluationSummary = {
    dryRun,
    enabled,
    skipped: false,
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: startedAt.toISOString(),
    durationMs: 0,
    rulesChecked: activeRules.length,
    evaluatedCount: 0,
    matchedCount: 0,
    createdCount: 0,
    duplicateCount: 0,
    skippedCount: 0,
    failedCount: 0,
    hasMore: false,
    nextTicketCursorId: null,
    nextCallCursorId: null,
    matches: [],
    errors: [],
  };

  try {
    const [cal, repeat] = await Promise.all([loadCalendar(db, opts.timezone), repeatRules(db)]);
    const needTickets = activeRules.some((r) => r.sourceType === 'ticket');
    const needCalls = activeRules.some((r) => r.sourceType === 'service_call');
    const maxPages = Math.max(1, Math.min(opts.maxPages ?? 10, MAX_PAGES));
    const today = todayIn(opts.timezone, now);

    let ticketCursor = opts.ticketCursorId ?? opts.cursorId;
    let callCursor = opts.callCursorId ?? opts.cursorId;
    let ticketsDone = !needTickets;
    let callsDone = !needCalls;

    for (let page = 0; page < maxPages && (!ticketsDone || !callsDone); page++) {
      const [ticketCandidates, callCandidates] = await Promise.all([
        !ticketsDone
          ? loadTicketCandidates(db, repeat.days, repeat.exactSub, repeat.resolvedOnly, opts.timezone, now, batchSize, ticketCursor)
          : Promise.resolve([]),
        !callsDone ? loadCallCandidates(db, batchSize, callCursor) : Promise.resolve([]),
      ]);

      if (!ticketsDone) {
        if (ticketCandidates.length < batchSize) ticketsDone = true;
        else ticketCursor = ticketCandidates[ticketCandidates.length - 1]!.id;
      }
      if (!callsDone) {
        if (callCandidates.length < batchSize) callsDone = true;
        else callCursor = callCandidates[callCandidates.length - 1]!.id;
      }

      if (!ticketCandidates.length && !callCandidates.length) break;

      for (const rule of activeRules) {
        const candidates = rule.sourceType === 'ticket' ? ticketCandidates : callCandidates;
        for (const candidate of candidates) {
        summary.evaluatedCount++;
        const outcome =
          rule.sourceType === 'ticket'
            ? evaluateTicketRule(rule, candidate as TicketEvalCandidate, cal, repeat, now)
            : evaluateServiceCallRule(rule, candidate as ServiceCallEvalCandidate, cal, now);

        if (!outcome.matched) {
          summary.skippedCount++;
          continue;
        }
        const m = outcome.match;
        const resolved = await resolveRecipientsForRule(
          db,
          rule,
          rule.sourceType === 'ticket'
            ? { slaPolicyId: (candidate as TicketEvalCandidate).slaPolicyId, priority: candidate.priority }
            : { coordinatorUserId: (candidate as ServiceCallEvalCandidate).coordinatorId },
        );
        if (!resolved.ok) {
          summary.failedCount++;
          summary.errors.push({ ruleId: rule.id, sourceType: m.sourceType, sourceId: m.sourceId, reason: resolved.reason });
          continue;
        }

        summary.matchedCount++;
        if (dryRun) {
          summary.matches.push({ ...m, recipients: resolved.userIds, persisted: false });
          continue;
        }

        try {
          const created = await db.transaction(async (tx) => {
            const escalationNo = await nextEscalationNo(tx, today);
            const [row] = await tx
              .insert(escalations)
              .values({
                escalationNo,
                ruleId: rule.id,
                sourceType: m.sourceType,
                ticketId: m.ticketId,
                serviceCallId: m.serviceCallId,
                customerId: m.customerId,
                assignedUserId: m.assignedUserId,
                coordinatorUserId: m.coordinatorUserId,
                triggerType: m.triggerType,
                level: m.level,
                directManagement: m.directManagement,
                status: 'OPEN',
                reason: m.reason,
                occurrenceKey: m.occurrenceKey,
                slaDeadlineAt: m.slaDeadlineAt,
                breachedAt: m.breachedAt,
                nextReminderAt:
                  rule.maxReminders > 0 && rule.reminderIntervalMinutes > 0
                    ? new Date(m.breachedAt.getTime() + rule.reminderIntervalMinutes * 60_000)
                    : null,
                contextSnapshot: { ...m.contextSnapshot, recipients: resolved.userIds },
                createdBy: null,
              })
              .onConflictDoNothing({ target: escalations.occurrenceKey })
              .returning();
            if (!row) return null;

            await tx.insert(escalationActions).values({
              escalationId: row.id,
              actionType: 'created',
              fromStatus: null,
              toStatus: 'OPEN',
              actorId: null,
              note: m.reason,
              metadata: {
                ruleId: rule.id,
                triggerType: m.triggerType,
                level: m.level,
                directManagement: m.directManagement,
                recipientCount: resolved.userIds.length,
              },
            });
            // Transactional notification outbox intent (zero external I/O inside transaction)
            await enqueueEscalationDeliveries(tx, {
              escalationId: row.id,
              escalationNo: row.escalationNo,
              level: row.level,
              sourceType: row.sourceType,
              sourceRef: String(m.contextSnapshot.ticketNo ?? m.contextSnapshot.callNo ?? `${row.sourceType}:${row.ticketId ?? row.serviceCallId}`),
              reason: row.reason,
              status: row.status,
              slaDeadlineAt: row.slaDeadlineAt,
              recipientUserIds: resolved.userIds,
              channels: rule.channels,
              kind: 'opened',
              sequence: 0,
            });
            return row;
          });

          if (!created) {
            summary.duplicateCount++;
            summary.matches.push({ ...m, recipients: resolved.userIds, persisted: false, duplicate: true });
          } else {
            summary.createdCount++;
            summary.matches.push({ ...m, recipients: resolved.userIds, persisted: true });
          }
        } catch (err) {
          summary.failedCount++;
          const msg = err instanceof Error ? err.message : String(err);
          summary.errors.push({ ruleId: rule.id, sourceType: m.sourceType, sourceId: m.sourceId, reason: msg });
          captureError({
            title: 'Escalation evaluation insert failed',
            message: msg,
            category: 'Database',
            source: 'Backend',
            module: 'Escalations',
            operation: 'evaluateEscalations',
            recordId: `${m.sourceType}:${m.sourceId}`,
          });
        }
      }
      }
    }

    summary.hasMore = !ticketsDone || !callsDone;
    summary.nextTicketCursorId = !ticketsDone ? (ticketCursor ?? null) : null;
    summary.nextCallCursorId = !callsDone ? (callCursor ?? null) : null;

    const finished = Date.now();
    summary.finishedAt = new Date(finished).toISOString();
    summary.durationMs = finished - started;

    if (!dryRun && runId !== null) {
      await db
        .update(escalationRuns)
        .set({
          status: 'COMPLETED',
          finishedAt: new Date(finished),
          evaluatedCount: summary.evaluatedCount,
          openedCount: summary.createdCount,
          errorSummary: summary.failedCount ? `${summary.failedCount} item(s) failed.` : '',
        })
        .where(eq(escalationRuns.id, runId));
    }
    return summary;
  } catch (err) {
    const finished = Date.now();
    const msg = err instanceof Error ? err.message : String(err);
    if (!dryRun && runId !== null) {
      await db
        .update(escalationRuns)
        .set({ status: 'FAILED', finishedAt: new Date(finished), errorSummary: msg.slice(0, 1000) })
        .where(eq(escalationRuns.id, runId));
    }
    throw err;
  }
}
