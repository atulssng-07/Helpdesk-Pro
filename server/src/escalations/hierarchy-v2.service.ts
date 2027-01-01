/**
 * Escalation Hierarchy V2 — persistent service layer.
 *
 * Integrates the pure working-day hierarchy engine (`hierarchy-v2.ts`) with existing
 * PostgreSQL tables (`escalations`, `escalation_actions`, `escalation_deliveries`) and
 * company calendar (`loadCalendar`).
 *
 * Safety invariants:
 *  - Additive only: stores V2 state inside `escalations.context_snapshot.hierarchyV2`.
 *    Preserves existing `escalations.level` CHECK constraint (`L0`/`L1`/`L2`).
 *  - Transaction-safe with `FOR UPDATE` row locking to prevent races between
 *    concurrent scheduler progression and user resolution.
 *  - Persistent deduplication via `escalation_deliveries.dedupe_key` unique index.
 *  - Distinguishes `director_monitoring` from `formal_level_3_assignment`.
 *  - Fails closed when configured recipient IDs are missing or inactive.
 *  - Zero external network calls inside database transactions.
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import {
  escalationActions,
  escalationDeliveries,
  escalations,
  users,
  type EscalationChannel,
} from '../db/schema.js';
import { level } from '../auth/permissions.js';
import { HttpError } from '../lib/errors.js';
import { loadCalendar } from '../sla/sla.service.js';
import {
  buildDirectorOversightNotification,
  computeHierarchySchedule,
  computeWorkingDayAge,
  evaluateHierarchyTransition,
  HIERARCHY_ROLE_FOR_LEVEL,
  type DirectorEventType,
  type DirectorOversightNotification,
  type HierarchyActionRecord,
  type HierarchyLevel,
  type HierarchyScheduleConfig,
  type HierarchyState,
  type HierarchyStatus,
} from './hierarchy-v2.js';
import { getVisibleEscalation, scopeCondition, type Viewer } from './escalations.service.js';

export type StoredHierarchyV2 = {
  version: 2;
  eligibleStartAt: string;
  day1Date: string;
  level1At: string;
  level2At: string;
  level3At: string;
  currentLevel: HierarchyLevel;
  responsibleRole: 'coordinator' | 'manager' | 'director';
  responsibleUserId: number | null;
  workingDayAge: number;
  nextEscalationAt: string | null;
  reminderCount: number;
  resolutionLevel: HierarchyLevel | null;
  resolvedByUserId: number | null;
  resolutionDurationMinutes: number | null;
  coordinatorUserId: number | null;
  managerUserId: number | null;
  directorUserIds: number[];
  lastDirectorEvent: DirectorEventType | null;
  lastDirectorCategory: 'director_monitoring' | 'formal_level_3_assignment' | null;
  updatedAt: string;
};

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

function mapDbStatusToHierarchy(status: string): HierarchyStatus {
  switch (status) {
    case 'ACKNOWLEDGED':
      return 'acknowledged';
    case 'IN_PROGRESS':
      return 'in_progress';
    case 'RESOLVED':
      return 'resolved';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'open';
  }
}

export async function filterActiveUserIds(tx: Tx | Db, ids: number[]): Promise<number[]> {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (!unique.length) return [];
  const rows = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, unique), eq(users.isActive, true)));
  return rows.map((r) => r.id);
}

function readStoredV2(snapshot: Record<string, unknown> | null | undefined): StoredHierarchyV2 | null {
  const raw = snapshot?.hierarchyV2;
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Partial<StoredHierarchyV2>;
  if (v.version !== 2 || !v.eligibleStartAt || (v.currentLevel !== 1 && v.currentLevel !== 2 && v.currentLevel !== 3)) {
    return null;
  }
  return v as StoredHierarchyV2;
}

async function loadActionHistory(tx: Tx | Db, escalationId: number): Promise<HierarchyActionRecord[]> {
  const rows = await tx
    .select({
      id: escalationActions.id,
      actorId: escalationActions.actorId,
      actionType: escalationActions.actionType,
      note: escalationActions.note,
      metadata: escalationActions.metadata,
      createdAt: escalationActions.createdAt,
    })
    .from(escalationActions)
    .where(eq(escalationActions.escalationId, escalationId))
    .orderBy(escalationActions.id);

  return rows.map((r, idx) => ({
    sequence: idx + 1,
    actorUserId: r.actorId ?? 0,
    actorRole: (r.metadata?.actorRole as HierarchyActionRecord['actorRole']) ?? 'system',
    action: `${r.actionType}: ${r.note}`.slice(0, 240),
    at: r.createdAt.toISOString(),
  }));
}

function toHierarchyState(params: {
  escalationNo: string;
  dbStatus: string;
  stored: StoredHierarchyV2;
  actions: HierarchyActionRecord[];
}): HierarchyState {
  const { escalationNo, dbStatus, stored, actions } = params;
  return {
    complaintRef: escalationNo,
    eligibleStartAt: new Date(stored.eligibleStartAt),
    currentLevel: stored.currentLevel,
    status: mapDbStatusToHierarchy(dbStatus),
    responsibleUserId: stored.responsibleUserId,
    workingDayAge: stored.workingDayAge,
    nextEscalationAt: stored.nextEscalationAt ? new Date(stored.nextEscalationAt) : null,
    reminderCount: stored.reminderCount,
    resolutionLevel: stored.resolutionLevel,
    resolvedByUserId: stored.resolvedByUserId,
    resolutionDurationMinutes: stored.resolutionDurationMinutes,
    actions,
  };
}

async function enqueueDirectorNotifications(
  tx: Tx | Db,
  escalationId: number,
  directorUserIds: number[],
  channels: EscalationChannel[],
  notification: DirectorOversightNotification,
  maxAttempts = 3,
): Promise<number> {
  const activeDirectors = await filterActiveUserIds(tx, directorUserIds);
  const validChannels = [...new Set(channels)].filter((c): c is EscalationChannel => c === 'in_app' || c === 'email');
  if (!activeDirectors.length || !validChannels.length) return 0;

  const rows: (typeof escalationDeliveries.$inferInsert)[] = [];
  for (const recipientUserId of activeDirectors) {
    for (const channel of validChannels) {
      rows.push({
        escalationId,
        recipientUserId,
        channel,
        dedupeKey: `${notification.dedupeKey}:u${recipientUserId}:${channel}`.slice(0, 260),
        status: 'PENDING',
        attempts: 0,
        maxAttempts: Math.max(1, Math.min(maxAttempts, 10)),
        nextRetryAt: new Date(notification.occurredAt),
        payloadSnapshot: {
          version: 2,
          ...notification,
        },
      });
    }
  }

  const inserted = await tx
    .insert(escalationDeliveries)
    .values(rows)
    .onConflictDoNothing({ target: escalationDeliveries.dedupeKey })
    .returning({ id: escalationDeliveries.id });
  return inserted.length;
}

export type InitHierarchyV2Input = {
  escalationId: number;
  eligibleStartAt?: Date;
  coordinatorUserId?: number | null;
  managerUserId?: number | null;
  directorUserIds: number[];
  channels?: EscalationChannel[];
  timezone?: string;
  now?: Date;
};

/**
 * Initializes Escalation Hierarchy V2 tracking on an existing escalation row and
 * enqueues the `entered_level_1` Director monitoring notification.
 */
export async function initHierarchyV2(db: Db, input: InitHierarchyV2Input): Promise<{ stored: StoredHierarchyV2; queued: number }> {
  const cal = await loadCalendar(db, input.timezone ?? 'Asia/Kolkata');
  const now = input.now ?? new Date();
  const channels: EscalationChannel[] = input.channels?.length ? input.channels : ['in_app'];

  return db.transaction(async (tx) => {
    const locked = await tx.execute<{ id: string }>(sql`
      select id from escalations where id = ${input.escalationId} for update
    `);
    if (!locked.rows.length) throw new HttpError(404, 'Escalation not found.');

    const [row] = await tx.select().from(escalations).where(eq(escalations.id, input.escalationId)).limit(1);
    if (!row) throw new HttpError(404, 'Escalation not found.');

    const activeDirectors = await filterActiveUserIds(tx, input.directorUserIds);
    if (!activeDirectors.length) {
      throw new HttpError(422, 'At least one active Director user ID is required to initialize Escalation Hierarchy V2.');
    }

    const activeCoord = input.coordinatorUserId ? (await filterActiveUserIds(tx, [input.coordinatorUserId]))[0] ?? null : null;
    const activeMgr = input.managerUserId ? (await filterActiveUserIds(tx, [input.managerUserId]))[0] ?? null : null;

    const schedule = computeHierarchySchedule(input.eligibleStartAt ?? row.breachedAt ?? now, cal);
    const workingDayAge = computeWorkingDayAge(schedule.eligibleStartAt, now, cal);
    const actions = await loadActionHistory(tx, row.id);

    const stored: StoredHierarchyV2 = {
      version: 2,
      eligibleStartAt: schedule.eligibleStartAt.toISOString(),
      day1Date: schedule.day1Date,
      level1At: schedule.level1At.toISOString(),
      level2At: schedule.level2At.toISOString(),
      level3At: schedule.level3At.toISOString(),
      currentLevel: 1,
      responsibleRole: 'coordinator',
      responsibleUserId: activeCoord ?? row.coordinatorUserId ?? row.assignedUserId ?? null,
      workingDayAge,
      nextEscalationAt: schedule.level2At.toISOString(),
      reminderCount: 0,
      resolutionLevel: null,
      resolvedByUserId: null,
      resolutionDurationMinutes: null,
      coordinatorUserId: activeCoord ?? row.coordinatorUserId ?? null,
      managerUserId: activeMgr,
      directorUserIds: activeDirectors,
      lastDirectorEvent: 'entered_level_1',
      lastDirectorCategory: 'director_monitoring',
      updatedAt: now.toISOString(),
    };

    const note = buildDirectorOversightNotification({
      event: 'entered_level_1',
      state: toHierarchyState({ escalationNo: row.escalationNo, dbStatus: row.status, stored, actions }),
      occurredAt: now,
    });

    await tx
      .update(escalations)
      .set({
        contextSnapshot: sql`coalesce(${escalations.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ hierarchyV2: stored })}::jsonb`,
        nextReminderAt: schedule.level2At,
        updatedAt: now,
      })
      .where(eq(escalations.id, row.id));

    await tx.insert(escalationActions).values({
      escalationId: row.id,
      actionType: 'hierarchy_v2_initialized',
      fromStatus: row.status,
      toStatus: row.status,
      actorId: null,
      note: `Hierarchy V2 started at Level 1 (Service Coordinator). Next escalation at ${schedule.level2At.toISOString()}.`,
      metadata: { actorRole: 'system', currentLevel: 1, day1Date: schedule.day1Date, directorCategory: note.category },
    });

    const queued = await enqueueDirectorNotifications(tx, row.id, activeDirectors, channels, note);
    return { stored, queued };
  });
}

export type AdvanceHierarchyV2Options = {
  now?: Date;
  timezone?: string;
  scheduleConfig?: HierarchyScheduleConfig;
  channels?: EscalationChannel[];
  actorId?: number | null;
};

/**
 * Concurrency-safe evaluation & advancement of a single Hierarchy V2 escalation.
 * Locks the row with `FOR UPDATE` so concurrent scheduler runs or resolution cannot race.
 */
export async function advanceEscalationHierarchyV2(
  db: Db,
  escalationId: number,
  opts: AdvanceHierarchyV2Options = {},
): Promise<{
  progressed: boolean;
  sentReminder: boolean;
  previousLevel: HierarchyLevel;
  currentLevel: HierarchyLevel;
  queued: number;
  skippedReason?: string;
}> {
  const cal = await loadCalendar(db, opts.timezone ?? 'Asia/Kolkata');
  const now = opts.now ?? new Date();
  const channels: EscalationChannel[] = opts.channels?.length ? opts.channels : ['in_app'];

  return db.transaction(async (tx) => {
    const locked = await tx.execute<{ id: string }>(sql`
      select id from escalations where id = ${escalationId} for update
    `);
    if (!locked.rows.length) {
      return { progressed: false, sentReminder: false, previousLevel: 1, currentLevel: 1, queued: 0, skippedReason: 'not_found' };
    }

    const [row] = await tx.select().from(escalations).where(eq(escalations.id, escalationId)).limit(1);
    if (!row) {
      return { progressed: false, sentReminder: false, previousLevel: 1, currentLevel: 1, queued: 0, skippedReason: 'not_found' };
    }

    const stored = readStoredV2(row.contextSnapshot);
    if (!stored) {
      return { progressed: false, sentReminder: false, previousLevel: 1, currentLevel: 1, queued: 0, skippedReason: 'not_v2' };
    }

    const prevLevel = stored.currentLevel;
    const actions = await loadActionHistory(tx, row.id);
    const currentState = toHierarchyState({ escalationNo: row.escalationNo, dbStatus: row.status, stored, actions });
    const evalRes = evaluateHierarchyTransition(currentState, now, cal, opts.scheduleConfig);

    if (!evalRes.progressed && !evalRes.sendReminder) {
      return {
        progressed: false,
        sentReminder: false,
        previousLevel: prevLevel,
        currentLevel: prevLevel,
        queued: 0,
        skippedReason: row.status === 'RESOLVED' || row.status === 'CANCELLED' ? 'terminal_status' : 'not_due',
      };
    }

    const newLevel = evalRes.nextLevel;
    const newRole = HIERARCHY_ROLE_FOR_LEVEL[newLevel];
    const nextResponsibleUserId =
      newLevel === 1
        ? stored.coordinatorUserId
        : newLevel === 2
          ? stored.managerUserId
          : stored.directorUserIds[0] ?? null;

    const newReminderCount = evalRes.sendReminder ? stored.reminderCount + 1 : stored.reminderCount;
    const event = evalRes.directorEvent!;
    const updatedStored: StoredHierarchyV2 = {
      ...stored,
      currentLevel: newLevel,
      responsibleRole: newRole,
      responsibleUserId: nextResponsibleUserId,
      workingDayAge: evalRes.workingDayAge,
      nextEscalationAt: evalRes.nextEscalationAt ? evalRes.nextEscalationAt.toISOString() : null,
      reminderCount: newReminderCount,
      lastDirectorEvent: event,
      lastDirectorCategory: event === 'progressed_to_level_3' || event === 'level_3_reminder' ? 'formal_level_3_assignment' : 'director_monitoring',
      updatedAt: now.toISOString(),
    };

    const note = buildDirectorOversightNotification({
      event,
      state: toHierarchyState({ escalationNo: row.escalationNo, dbStatus: row.status, stored: updatedStored, actions }),
      occurredAt: now,
    });

    await tx
      .update(escalations)
      .set({
        contextSnapshot: sql`coalesce(${escalations.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ hierarchyV2: updatedStored })}::jsonb`,
        reminderCount: newReminderCount,
        lastRemindedAt: evalRes.sendReminder ? now : row.lastRemindedAt,
        nextReminderAt: evalRes.nextEscalationAt,
        updatedAt: now,
      })
      .where(eq(escalations.id, row.id));

    await tx.insert(escalationActions).values({
      escalationId: row.id,
      actionType: evalRes.sendReminder ? 'hierarchy_v2_reminder' : 'hierarchy_v2_progressed',
      fromStatus: row.status,
      toStatus: row.status,
      actorId: opts.actorId ?? null,
      note: evalRes.sendReminder
        ? `Level 3 reminder #${newReminderCount} dispatched to Director.`
        : `Escalated from Level ${prevLevel} to Level ${newLevel} (${newRole}).`,
      metadata: {
        actorRole: 'system',
        previousLevel: prevLevel,
        currentLevel: newLevel,
        workingDayAge: evalRes.workingDayAge,
        directorCategory: note.category,
        event,
      },
    });

    const queued = await enqueueDirectorNotifications(tx, row.id, stored.directorUserIds, channels, note);
    return {
      progressed: evalRes.progressed,
      sentReminder: evalRes.sendReminder,
      previousLevel: prevLevel,
      currentLevel: newLevel,
      queued,
    };
  });
}

/**
 * Records a Hierarchy V2 status/action event (`coordinator_action`, `manager_action`,
 * `resolved`, `cancelled`, `reopened`) and enqueues a deduplicated Director monitoring update.
 */
export async function recordHierarchyV2LifecycleEvent(
  db: Db,
  escalationId: number,
  params: {
    event: Extract<DirectorEventType, 'coordinator_action' | 'manager_action' | 'resolved' | 'cancelled' | 'reopened'>;
    actorUserId: number;
    note: string;
    channels?: EscalationChannel[];
    timezone?: string;
    now?: Date;
  },
): Promise<{ queued: number; stored: StoredHierarchyV2 } | null> {
  const cal = await loadCalendar(db, params.timezone ?? 'Asia/Kolkata');
  const now = params.now ?? new Date();
  const channels: EscalationChannel[] = params.channels?.length ? params.channels : ['in_app'];

  return db.transaction(async (tx) => {
    const locked = await tx.execute<{ id: string }>(sql`
      select id from escalations where id = ${escalationId} for update
    `);
    if (!locked.rows.length) return null;

    const [row] = await tx.select().from(escalations).where(eq(escalations.id, escalationId)).limit(1);
    if (!row) return null;

    const stored = readStoredV2(row.contextSnapshot);
    if (!stored) return null;

    const workingDayAge = computeWorkingDayAge(new Date(stored.eligibleStartAt), now, cal);
    const isResolved = params.event === 'resolved';
    const isCancelled = params.event === 'cancelled';
    const isReopened = params.event === 'reopened';
    const resolutionDurationMinutes = isResolved
      ? Math.max(0, Math.round((now.getTime() - new Date(stored.eligibleStartAt).getTime()) / 60_000))
      : stored.resolutionDurationMinutes;

    const updatedStored: StoredHierarchyV2 = {
      ...stored,
      workingDayAge,
      nextEscalationAt: isResolved || isCancelled ? null : stored.nextEscalationAt,
      resolutionLevel: isResolved ? stored.currentLevel : isReopened ? null : stored.resolutionLevel,
      resolvedByUserId: isResolved ? params.actorUserId : isReopened ? null : stored.resolvedByUserId,
      resolutionDurationMinutes: isReopened ? null : resolutionDurationMinutes,
      lastDirectorEvent: params.event,
      lastDirectorCategory: 'director_monitoring',
      updatedAt: now.toISOString(),
    };

    const actions = await loadActionHistory(tx, row.id);
    const notif = buildDirectorOversightNotification({
      event: params.event,
      state: toHierarchyState({ escalationNo: row.escalationNo, dbStatus: row.status, stored: updatedStored, actions }),
      occurredAt: now,
    });

    await tx
      .update(escalations)
      .set({
        contextSnapshot: sql`coalesce(${escalations.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ hierarchyV2: updatedStored })}::jsonb`,
        nextReminderAt: isResolved || isCancelled ? null : row.nextReminderAt,
        updatedAt: now,
      })
      .where(eq(escalations.id, row.id));

    await tx.insert(escalationActions).values({
      escalationId: row.id,
      actionType: `hierarchy_v2_${params.event}`,
      fromStatus: row.status,
      toStatus: row.status,
      actorId: params.actorUserId,
      note: params.note.slice(0, 2000),
      metadata: {
        actorRole: params.event === 'coordinator_action' ? 'coordinator' : params.event === 'manager_action' ? 'manager' : 'system',
        currentLevel: updatedStored.currentLevel,
        directorCategory: notif.category,
        event: params.event,
      },
    });

    const queued = await enqueueDirectorNotifications(tx, row.id, stored.directorUserIds, channels, notif);
    return { queued, stored: updatedStored };
  });
}

/**
 * Returns the live Hierarchy V2 snapshot (including recalculated working-day age)
 * for a single visible escalation.
 */
export async function getHierarchyV2ForEscalation(
  db: Db,
  escalationId: number,
  viewer: Viewer,
  timezone = 'Asia/Kolkata',
  now = new Date(),
) {
  const esc = await getVisibleEscalation(db, escalationId, viewer);
  const stored = readStoredV2(esc.contextSnapshot);
  if (!stored) return { enabled: false as const, hierarchy: null };
  const cal = await loadCalendar(db, timezone);
  const workingDayAge = computeWorkingDayAge(new Date(stored.eligibleStartAt), now, cal);
  return {
    enabled: true as const,
    hierarchy: {
      ...stored,
      workingDayAge,
      isTerminal: esc.status === 'RESOLVED' || esc.status === 'CANCELLED',
    },
  };
}

/**
 * Returns the aggregated Escalation Hierarchy V2 dashboard overview:
 * level-wise pending counts and Director monitoring list.
 */
export async function getHierarchyV2Overview(
  db: Db,
  viewer: Viewer,
  timezone = 'Asia/Kolkata',
  now = new Date(),
) {
  const canView =
    viewer.access.isAdmin ||
    level(viewer.access, 'Escalation', 'read') === 'all' ||
    level(viewer.access, 'Escalation', 'report') !== null;
  if (!canView) {
    throw new HttpError(403, 'Not permitted to view Escalation Hierarchy V2 overview.');
  }

  const cal = await loadCalendar(db, timezone);
  const rows = await db
    .select({
      id: escalations.id,
      escalationNo: escalations.escalationNo,
      sourceType: escalations.sourceType,
      ticketId: escalations.ticketId,
      serviceCallId: escalations.serviceCallId,
      status: escalations.status,
      reason: escalations.reason,
      contextSnapshot: escalations.contextSnapshot,
      updatedAt: escalations.updatedAt,
    })
    .from(escalations)
    .where(and(scopeCondition(viewer), sql`${escalations.contextSnapshot}->'hierarchyV2'->>'version' = '2'`))
    .orderBy(desc(escalations.updatedAt))
    .limit(200);

  const pendingByLevel = { L1: 0, L2: 0, L3: 0 };
  const monitoringItems: {
    id: number;
    escalationNo: string;
    sourceType: string;
    ticketId: number | null;
    serviceCallId: number | null;
    status: string;
    reason: string;
    currentLevel: HierarchyLevel;
    responsibleRole: string;
    responsibleUserId: number | null;
    workingDayAge: number;
    nextEscalationAt: string | null;
    lastDirectorEvent: string | null;
    lastDirectorCategory: string | null;
    resolutionLevel: HierarchyLevel | null;
    resolvedByUserId: number | null;
    resolutionDurationMinutes: number | null;
  }[] = [];

  for (const r of rows) {
    const h = readStoredV2(r.contextSnapshot);
    if (!h) continue;
    const isActive = r.status !== 'RESOLVED' && r.status !== 'CANCELLED';
    if (isActive) {
      if (h.currentLevel === 1) pendingByLevel.L1 += 1;
      else if (h.currentLevel === 2) pendingByLevel.L2 += 1;
      else pendingByLevel.L3 += 1;
    }
    const workingDayAge = computeWorkingDayAge(new Date(h.eligibleStartAt), now, cal);
    monitoringItems.push({
      id: r.id,
      escalationNo: r.escalationNo,
      sourceType: r.sourceType,
      ticketId: r.ticketId,
      serviceCallId: r.serviceCallId,
      status: r.status,
      reason: r.reason,
      currentLevel: h.currentLevel,
      responsibleRole: h.responsibleRole,
      responsibleUserId: h.responsibleUserId,
      workingDayAge,
      nextEscalationAt: isActive ? h.nextEscalationAt : null,
      lastDirectorEvent: h.lastDirectorEvent,
      lastDirectorCategory: h.lastDirectorCategory,
      resolutionLevel: h.resolutionLevel,
      resolvedByUserId: h.resolvedByUserId,
      resolutionDurationMinutes: h.resolutionDurationMinutes,
    });
  }

  return {
    pendingByLevel,
    totalActive: pendingByLevel.L1 + pendingByLevel.L2 + pendingByLevel.L3,
    totalTracked: monitoringItems.length,
    items: monitoringItems,
  };
}

export type HierarchyV2TickSummary = {
  skipped: boolean;
  skipReason?: string;
  scanned: number;
  initialized: number;
  progressed: number;
  reminded: number;
  queued: number;
};

/**
 * Batch scheduler tick for Escalation Hierarchy V2.
 * Runs inside the existing advisory-locked escalation scheduler (no competing timer).
 *  1. Progresses active V2-managed escalations whose working-day deadline has elapsed.
 *  2. Optionally initializes eligible active escalations that do not yet carry `hierarchyV2`
 *     when active Director user IDs are explicitly configured.
 */
export async function processHierarchyV2Tick(
  db: Db,
  opts: {
    enabled: boolean;
    timezone?: string;
    now?: Date;
    limit?: number;
    scheduleConfig?: HierarchyScheduleConfig;
    channels?: EscalationChannel[];
    defaultDirectorUserIds?: number[];
  },
): Promise<HierarchyV2TickSummary> {
  if (!opts.enabled) {
    return { skipped: true, skipReason: 'ESCALATION_HIERARCHY_V2_ENABLED is false.', scanned: 0, initialized: 0, progressed: 0, reminded: 0, queued: 0 };
  }
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const summary: HierarchyV2TickSummary = { skipped: false, scanned: 0, initialized: 0, progressed: 0, reminded: 0, queued: 0 };

  // 1. Advance existing active V2-managed escalations (including ACKNOWLEDGED / IN_PROGRESS).
  const activeV2 = await db
    .select({ id: escalations.id })
    .from(escalations)
    .where(
      and(
        sql`${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')`,
        sql`${escalations.contextSnapshot}->'hierarchyV2'->>'version' = '2'`,
      ),
    )
    .orderBy(escalations.id)
    .limit(limit);

  for (const row of activeV2) {
    summary.scanned += 1;
    const res = await advanceEscalationHierarchyV2(db, row.id, {
      now,
      timezone: opts.timezone,
      scheduleConfig: opts.scheduleConfig,
      channels: opts.channels,
    });
    if (res.progressed) summary.progressed += 1;
    if (res.sentReminder) summary.reminded += 1;
    summary.queued += res.queued;
  }

  // 2. Auto-initialize newly opened eligible escalations when active Director IDs are provided.
  const directorIds = opts.defaultDirectorUserIds?.length ? await filterActiveUserIds(db, opts.defaultDirectorUserIds) : [];
  if (directorIds.length > 0) {
    const uninitialized = await db
      .select({
        id: escalations.id,
        breachedAt: escalations.breachedAt,
        coordinatorUserId: escalations.coordinatorUserId,
        assignedUserId: escalations.assignedUserId,
      })
      .from(escalations)
      .where(
        and(
          sql`${escalations.status} in ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS')`,
          sql`coalesce(${escalations.contextSnapshot}->'hierarchyV2'->>'version', '') <> '2'`,
        ),
      )
      .orderBy(escalations.id)
      .limit(limit);

    for (const row of uninitialized) {
      const initRes = await initHierarchyV2(db, {
        escalationId: row.id,
        eligibleStartAt: row.breachedAt,
        coordinatorUserId: row.coordinatorUserId ?? row.assignedUserId,
        directorUserIds: directorIds,
        channels: opts.channels,
        timezone: opts.timezone,
        now,
      });
      summary.initialized += 1;
      summary.queued += initRes.queued;
    }
  }

  return summary;
}

/**
 * Propagates source ticket / work-order lifecycle transitions (`resolved`, `cancelled`, `reopened`)
 * to any Hierarchy V2-managed escalations linked to that ticket.
 * Safe no-op for legacy (non-V2) escalations.
 */
export async function syncHierarchyV2FromSourceTicket(
  db: Db,
  ticketId: number,
  params: {
    event: 'resolved' | 'cancelled' | 'reopened';
    actorUserId: number;
    note: string;
    timezone?: string;
    now?: Date;
  },
): Promise<{ affected: number; suppressed: number; queued: number }> {
  const now = params.now ?? new Date();
  const linked = await db
    .select({ id: escalations.id })
    .from(escalations)
    .where(
      and(
        eq(escalations.sourceType, 'ticket'),
        eq(escalations.ticketId, ticketId),
        sql`${escalations.contextSnapshot}->'hierarchyV2'->>'version' = '2'`,
      ),
    );
  if (!linked.length) return { affected: 0, suppressed: 0, queued: 0 };

  let suppressed = 0;
  let queued = 0;
  for (const row of linked) {
    if (params.event === 'resolved' || params.event === 'cancelled') {
      const cancelled = await db
        .update(escalationDeliveries)
        .set({
          status: 'SKIPPED',
          lastError: `Suppressed on source ticket ${params.event}.`,
          updatedAt: now,
        })
        .where(
          and(
            eq(escalationDeliveries.escalationId, row.id),
            eq(escalationDeliveries.status, 'PENDING'),
            sql`${escalationDeliveries.payloadSnapshot}->>'event' in ('entered_level_1', 'progressed_to_level_2', 'progressed_to_level_3', 'level_3_reminder')`,
          ),
        )
        .returning({ id: escalationDeliveries.id });
      suppressed += cancelled.length;
    }
    const res = await recordHierarchyV2LifecycleEvent(db, row.id, {
      event: params.event,
      actorUserId: params.actorUserId,
      note: params.note,
      timezone: params.timezone,
      now,
    });
    if (res) queued += res.queued;
  }

  return { affected: linked.length, suppressed, queued };
}
