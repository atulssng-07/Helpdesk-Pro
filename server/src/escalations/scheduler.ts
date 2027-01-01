/**
 * Escalation Matrix — Persistent Advisory-Locked Scheduler (Phase 4).
 *
 * Guarantees:
 *  - Dedicated PostgreSQL session advisory lock acquired AND released on the SAME client
 *    connection in `finally` (never mismatched across pooled connections).
 *  - Multi-instance safe: overlapping ticks record `SKIPPED_LOCKED` in `escalation_runs`.
 *  - Persistent cursor continuation across restarts via `app_settings`.
 *  - Never starts automatically in test environments or when flags default to `false`.
 */
import type pg from 'pg';
import type { Config } from '../config.js';
import type { Db } from '../db/client.js';
import { escalationRuns } from '../db/schema.js';
import { evaluateEscalations, type EvaluationSummary } from './engine.service.js';
import { readSchedulerCursor, writeSchedulerCursor } from './cursor.js';
import { enqueueDueReminders, processDeliveryOutbox, type EmailSenderFn, type WorkerSummary } from './notifications.service.js';
import { processHierarchyV2Tick, type HierarchyV2TickSummary } from './hierarchy-v2.service.js';

/** Fixed 64-bit PostgreSQL advisory lock key dedicated exclusively to the Escalation Matrix scheduler. */
export const ESCALATION_LOCK_KEY = '724910385201';

export type TickResult = {
  locked: boolean;
  skippedReason?: string;
  evaluation?: EvaluationSummary;
  remindersEnqueued?: number;
  hierarchyV2?: HierarchyV2TickSummary;
  deliveries?: WorkerSummary;
};

export async function runEscalationTick(
  db: Db,
  pool: pg.Pool,
  config: Config,
  opts: { now?: Date; allowInTest?: boolean; emailSender?: EmailSenderFn; batchSize?: number; maxPages?: number } = {},
): Promise<TickResult> {
  const esc = config.escalation;
  const allowEval = esc.engineEnabled || (config.env === 'test' && Boolean(opts.allowInTest));
  if (!esc.schedulerEnabled && !(config.env === 'test' && opts.allowInTest)) {
    return { locked: false, skippedReason: 'ESCALATION_SCHEDULER_ENABLED is false.' };
  }
  if (!allowEval) {
    return { locked: false, skippedReason: 'ESCALATION_ENGINE_ENABLED is false.' };
  }

  const client = await pool.connect();
  let acquired = false;
  try {
    const lockRes = await client.query<{ ok: boolean }>(`select pg_try_advisory_lock(${ESCALATION_LOCK_KEY}::bigint) as ok`);
    acquired = Boolean(lockRes.rows[0]?.ok);
    if (!acquired) {
      await db.insert(escalationRuns).values({
        triggerSource: 'scheduler',
        status: 'SKIPPED_LOCKED',
        startedAt: opts.now ?? new Date(),
        finishedAt: opts.now ?? new Date(),
        errorSummary: 'Skipped because another scheduler instance holds the advisory lock.',
      });
      return { locked: false, skippedReason: 'advisory_lock_held' };
    }

    const cursor = await readSchedulerCursor(db);
    const evaluation = await evaluateEscalations(db, {
      dryRun: false,
      engineEnabled: esc.engineEnabled,
      allowInTest: opts.allowInTest,
      env: config.env,
      timezone: config.timezone,
      now: opts.now,
      batchSize: opts.batchSize ?? 200,
      maxPages: opts.maxPages ?? 10,
      ticketCursorId: cursor.ticketCursorId ?? undefined,
      callCursorId: cursor.callCursorId ?? undefined,
      triggerSource: 'scheduler',
    });

    await writeSchedulerCursor(db, {
      ticketCursorId: evaluation.nextTicketCursorId,
      callCursorId: evaluation.nextCallCursorId,
      updatedAt: new Date().toISOString(),
    });

    const hierarchyV2 = await processHierarchyV2Tick(db, {
      enabled: esc.hierarchyV2Enabled || (config.env === 'test' && Boolean(opts.allowInTest)),
      timezone: config.timezone,
      now: opts.now,
    });

    const remindersEnqueued = await enqueueDueReminders(db, {
      remindersEnabled: esc.remindersEnabled,
      now: opts.now,
    });

    const deliveries = await processDeliveryOutbox(db, pool, {
      workerEnabled: esc.deliveryWorkerEnabled,
      inAppEnabled: esc.inAppNotificationsEnabled,
      externalEnabled: esc.externalNotificationsEnabled,
      publicUrl: config.maps.publicUrl || undefined,
      now: opts.now,
      emailSender: opts.emailSender,
    });

    return { locked: true, evaluation, remindersEnqueued, hierarchyV2, deliveries };
  } finally {
    if (acquired) {
      await client.query(`select pg_advisory_unlock(${ESCALATION_LOCK_KEY}::bigint)`).catch(() => undefined);
    }
    client.release();
  }
}

let timer: NodeJS.Timeout | null = null;
let busy = false;

export function startEscalationScheduler(db: Db, pool: pg.Pool, config: Config): void {
  if (config.env === 'test') return;
  if (!config.escalation.schedulerEnabled || !config.escalation.engineEnabled) return;
  if (timer) return; // prevent duplicate registration

  const intervalMs = config.escalation.intervalSeconds * 1000;
  timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void runEscalationTick(db, pool, config)
      .catch((err) => console.error('Escalation scheduler tick failed:', err instanceof Error ? err.message : err))
      .finally(() => {
        busy = false;
      });
  }, intervalMs);
  timer.unref();
}

export function stopEscalationScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
