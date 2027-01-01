/**
 * Escalation Matrix — Persistent Notification Outbox, Delivery Worker & Reminders (Phase 4).
 *
 * Guarantees:
 *  - ZERO external network requests inside database transactions.
 *  - Logical notification intent created transactionally in `escalation_deliveries`
 *    guarded by global unique `dedupe_key`.
 *  - Supported channels: 'in_app' and 'email' only (WhatsApp & Web Push excluded).
 *  - In-app notifications write into `notifications` and mark delivery 'SENT' in one DB transaction.
 *  - Email notifications reuse existing `sendSystemMail` (HTML escaped + plain-text fallback),
 *    strictly gated by `externalNotificationsEnabled` (default false).
 *  - Worker claims rows using `SELECT ... FOR UPDATE SKIP LOCKED` with exponential backoff + jitter.
 *  - Ambiguous email timeout/network outcomes are marked FAILED (no blind auto-resend).
 *  - Reminders respect `remindersEnabled` (default false), `maxReminders`, `reminderIntervalMinutes`,
 *    and stop immediately once an escalation is ACKNOWLEDGED, RESOLVED, or CANCELLED.
 */
import { and, desc, eq, isNull, lte, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Db } from '../db/client.js';
import {
  escalationActions,
  escalationDeliveries,
  escalationRules,
  escalationRuns,
  escalations,
  notifications,
  serviceCalls,
  tickets,
  users,
  type EscalationChannel,
} from '../db/schema.js';
import { can, canOnTicket, level, loadAccess } from '../auth/permissions.js';
import { sendSystemMail } from '../communications/comms.service.js';
import { buildDeliveryDedupeKey } from './identity.js';
import { readSchedulerCursor } from './cursor.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export type EmailSenderFn = (to: string, subject: string, html: string, text: string) => Promise<unknown>;

export type EnqueueInput = {
  escalationId: number;
  escalationNo: string;
  level: string;
  sourceType: string;
  sourceRef: string;
  reason: string;
  status: string;
  slaDeadlineAt: Date | null;
  recipientUserIds: number[];
  channels: EscalationChannel[];
  kind: 'opened' | 'reminder' | 'instruction' | 'resolved' | 'cancelled';
  sequence: number;
  maxAttempts?: number;
};

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function backoffDelayMs(attempt: number, baseMs = 30_000, maxMs = 3_600_000, jitter = Math.random()): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  const factor = 0.8 + Math.min(1, Math.max(0, jitter)) * 0.4; // +/-20% jitter
  return Math.round(exp * factor);
}

export function formatEscalationEmail(payload: {
  escalationId: number;
  escalationNo: string;
  level: string;
  sourceRef: string;
  reason: string;
  status: string;
  slaDeadlineAt: string | null;
  publicUrl?: string;
}) {
  const subject = `HelpDesk Pro | Management Escalation | ${payload.escalationNo}`;
  const link = payload.publicUrl ? `${payload.publicUrl.replace(/\/+$/, '')}/escalations/${payload.escalationId}` : `/escalations/${payload.escalationId}`;
  const text = [
    `Management Escalation: ${payload.escalationNo}`,
    `Level: ${payload.level}`,
    `Reference: ${payload.sourceRef}`,
    `Status: ${payload.status}`,
    payload.slaDeadlineAt ? `SLA Deadline: ${payload.slaDeadlineAt}` : null,
    `Reason: ${payload.reason}`,
    `Review: ${link}`,
  ]
    .filter(Boolean)
    .join('\n');

  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1f2933">',
    `<h2 style="margin:0 0 12px;color:#14213d">Management Escalation: ${escapeHtml(payload.escalationNo)}</h2>`,
    '<table style="border-collapse:collapse;margin-bottom:12px">',
    `<tr><td style="padding:4px 12px 4px 0;color:#616e7c">Level</td><td><b>${escapeHtml(payload.level)}</b></td></tr>`,
    `<tr><td style="padding:4px 12px 4px 0;color:#616e7c">Reference</td><td>${escapeHtml(payload.sourceRef)}</td></tr>`,
    `<tr><td style="padding:4px 12px 4px 0;color:#616e7c">Status</td><td>${escapeHtml(payload.status)}</td></tr>`,
    payload.slaDeadlineAt
      ? `<tr><td style="padding:4px 12px 4px 0;color:#616e7c">SLA Deadline</td><td>${escapeHtml(payload.slaDeadlineAt)}</td></tr>`
      : '',
    `<tr><td style="padding:4px 12px 4px 0;color:#616e7c">Reason</td><td>${escapeHtml(payload.reason)}</td></tr>`,
    '</table>',
    `<p><a href="${escapeHtml(link)}" style="color:#1d5fbf">Review escalation in HelpDesk Pro</a></p>`,
    '</div>',
  ].join('');

  return { subject, html, text };
}

/** Insert persistent notification intents inside the caller's transaction. */
export async function enqueueEscalationDeliveries(tx: Tx | Db, input: EnqueueInput): Promise<number> {
  const uniqueUsers = [...new Set(input.recipientUserIds.filter((id) => Number.isInteger(id) && id > 0))];
  const uniqueChannels = [...new Set(input.channels)].filter((c): c is EscalationChannel => c === 'in_app' || c === 'email');
  if (!uniqueUsers.length || !uniqueChannels.length) return 0;

  const rows: (typeof escalationDeliveries.$inferInsert)[] = [];
  for (const recipientUserId of uniqueUsers) {
    for (const channel of uniqueChannels) {
      rows.push({
        escalationId: input.escalationId,
        recipientUserId,
        channel,
        dedupeKey: buildDeliveryDedupeKey({
          escalationId: input.escalationId,
          recipientUserId,
          channel,
          kind: input.kind,
          sequence: input.sequence,
        }),
        status: 'PENDING',
        attempts: 0,
        maxAttempts: Math.max(1, Math.min(input.maxAttempts ?? 3, 10)),
        nextRetryAt: new Date(),
        payloadSnapshot: {
          escalationId: input.escalationId,
          escalationNo: input.escalationNo,
          level: input.level,
          sourceType: input.sourceType,
          sourceRef: input.sourceRef,
          reason: input.reason.slice(0, 500),
          status: input.status,
          kind: input.kind,
          sequence: input.sequence,
          slaDeadlineAt: input.slaDeadlineAt ? input.slaDeadlineAt.toISOString() : null,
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

export type WorkerOptions = {
  workerEnabled: boolean;
  inAppEnabled: boolean;
  externalEnabled: boolean;
  publicUrl?: string;
  batchSize?: number;
  now?: Date;
  emailSender?: EmailSenderFn;
};

export type WorkerSummary = {
  skipped: boolean;
  skipReason?: string;
  claimed: number;
  sent: number;
  suppressed: number;
  retried: number;
  failedPermanent: number;
  ambiguous: number;
};

function isPermanentEmailError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /invalid|not found|recipient rejected|550|551|553|554|mailbox unavailable|no email/i.test(msg);
}

function isAmbiguousNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /timeout|ETIMEDOUT|ECONNRESET|socket hang up|aborted/i.test(msg);
}

export async function processDeliveryOutbox(db: Db, _pool: pg.Pool, opts: WorkerOptions): Promise<WorkerSummary> {
  const out: WorkerSummary = { skipped: false, claimed: 0, sent: 0, suppressed: 0, retried: 0, failedPermanent: 0, ambiguous: 0 };
  if (!opts.workerEnabled) {
    return { ...out, skipped: true, skipReason: 'ESCALATION_DELIVERY_WORKER_ENABLED is false.' };
  }
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(opts.batchSize ?? 25, 100));
  const mailFn: EmailSenderFn = opts.emailSender ?? ((to, subject, html, text) => sendSystemMail(to, subject, html, text, { source: 'Escalation' }));

  // Claim rows atomically using FOR UPDATE SKIP LOCKED with a unique fencing claimToken
  // stored in payload_snapshot so a stale worker resuming after lease expiry cannot overwrite
  // a newer worker's outcome.
  const claims = await db.transaction(async (tx) => {
    const res = await tx.execute<{ id: string }>(sql`
      select id
      from escalation_deliveries
      where status = 'PENDING'
        and (next_retry_at is null or next_retry_at <= ${now})
      order by id
      limit ${limit}
      for update skip locked
    `);
    const ids = res.rows.map((r) => Number(r.id));
    const result: { id: number; claimToken: string }[] = [];
    for (const id of ids) {
      const claimToken = randomUUID();
      await tx
        .update(escalationDeliveries)
        .set({
          nextRetryAt: new Date(now.getTime() + 5 * 60_000),
          payloadSnapshot: sql`coalesce(${escalationDeliveries.payloadSnapshot}, '{}'::jsonb) || ${JSON.stringify({ claimToken, claimedAt: now.toISOString() })}::jsonb`,
          updatedAt: now,
        })
        .where(eq(escalationDeliveries.id, id));
      result.push({ id, claimToken });
    }
    return result;
  });

  if (!claims.length) return out;
  out.claimed = claims.length;

  for (const { id: deliveryId, claimToken } of claims) {
    const [d] = await db.select().from(escalationDeliveries).where(eq(escalationDeliveries.id, deliveryId)).limit(1);
    if (!d || d.status !== 'PENDING') continue;
    const ownsClaim = () =>
      and(
        eq(escalationDeliveries.id, d.id),
        eq(escalationDeliveries.status, 'PENDING'),
        sql`${escalationDeliveries.payloadSnapshot}->>'claimToken' = ${claimToken}`,
      );

    const [esc] = await db.select().from(escalations).where(eq(escalations.id, d.escalationId)).limit(1);
    const [user] = await db
      .select({ id: users.id, isActive: users.isActive, email: users.email, roleProfileId: users.roleProfileId })
      .from(users)
      .where(eq(users.id, d.recipientUserId))
      .limit(1);

    const payload = (d.payloadSnapshot ?? {}) as Record<string, unknown>;
    const kind = String(payload.kind ?? payload.event ?? 'opened');
    const isV2 = payload.version === 2;
    const v2Event = isV2 ? String(payload.event ?? '') : '';

    // Suppress obsolete queued reminders or inactive recipients
    if (!esc || !user || !user.isActive) {
      const [sup] = await db
        .update(escalationDeliveries)
        .set({ status: 'SKIPPED', lastError: !esc ? 'Escalation missing.' : 'Recipient inactive or deleted.', updatedAt: now })
        .where(ownsClaim())
        .returning({ id: escalationDeliveries.id });
      if (sup) out.suppressed++;
      continue;
    }

    // Revalidate recipient RBAC & underlying source record authorization immediately before dispatch.
    const access = await loadAccess(db, user);
    let sourceAuthorized = access.isAdmin;
    if (!sourceAuthorized && can(access, 'Escalation', 'read')) {
      if (esc.sourceType === 'ticket' && esc.ticketId) {
        const [t] = await db.select({ agentId: tickets.agentId, createdBy: tickets.createdBy }).from(tickets).where(eq(tickets.id, esc.ticketId)).limit(1);
        sourceAuthorized = !!t && canOnTicket(access, user.id, t, 'read');
      } else if (esc.sourceType === 'service_call' && esc.serviceCallId) {
        const [c] = await db.select({ coordinatorId: serviceCalls.coordinatorId, createdBy: serviceCalls.createdBy }).from(serviceCalls).where(eq(serviceCalls.id, esc.serviceCallId)).limit(1);
        const cLevel = level(access, 'Service Call', 'read');
        sourceAuthorized = !!c && (cLevel === 'all' || (cLevel === 'own' && (c.coordinatorId === user.id || c.createdBy === user.id)));
      }
    }
    if (!sourceAuthorized) {
      const [sup] = await db
        .update(escalationDeliveries)
        .set({ status: 'SKIPPED', lastError: 'Recipient no longer authorized for escalation or source record.', updatedAt: now })
        .where(ownsClaim())
        .returning({ id: escalationDeliveries.id });
      if (sup) out.suppressed++;
      continue;
    }

    // Suppress stale V2 progression/reminder deliveries once resolved or cancelled.
    // Acknowledgement and in-progress intentionally do NOT suppress V2 progression.
    if (
      isV2 &&
      (v2Event === 'progressed_to_level_2' || v2Event === 'progressed_to_level_3' || v2Event === 'level_3_reminder' || v2Event === 'entered_level_1') &&
      (esc.status === 'RESOLVED' || esc.status === 'CANCELLED')
    ) {
      const [sup] = await db
        .update(escalationDeliveries)
        .set({ status: 'SKIPPED', lastError: `Stale Hierarchy V2 event (${v2Event}) suppressed (escalation is ${esc.status}).`, updatedAt: now })
        .where(ownsClaim())
        .returning({ id: escalationDeliveries.id });
      if (sup) out.suppressed++;
      continue;
    }

    if (kind === 'reminder' && (esc.status === 'ACKNOWLEDGED' || esc.status === 'RESOLVED' || esc.status === 'CANCELLED')) {
      const [sup] = await db
        .update(escalationDeliveries)
        .set({ status: 'SKIPPED', lastError: `Obsolete reminder suppressed (escalation is ${esc.status}).`, updatedAt: now })
        .where(ownsClaim())
        .returning({ id: escalationDeliveries.id });
      if (sup) out.suppressed++;
      continue;
    }

    if (d.channel === 'in_app') {
      if (!opts.inAppEnabled) {
        // Leave PENDING without silently marking delivered; reset lease.
        await db
          .update(escalationDeliveries)
          .set({ nextRetryAt: now, updatedAt: now })
          .where(ownsClaim());
        continue;
      }
      // Single DB transaction: insert persistent notification + mark delivery SENT (fenced by claimToken)
      let sentInApp = false;
      await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(escalationDeliveries)
          .set({ status: 'SENT', attempts: d.attempts + 1, sentAt: now, lastError: '', updatedAt: now })
          .where(ownsClaim())
          .returning({ id: escalationDeliveries.id });
        if (!updated) return;
        sentInApp = true;
        await tx.insert(notifications).values({
          userId: user.id,
          kind: `escalation.${kind}`,
          title: `Management Escalation: ${esc.escalationNo} (${esc.level})`.slice(0, 140),
          body: esc.reason.slice(0, 1000),
          link: `/escalations/${esc.id}`,
          refModule: 'Escalation',
          refId: esc.id,
          actorId: null,
        });
      });
      if (sentInApp) out.sent++;
      continue;
    }

    // Email channel
    if (!opts.externalEnabled) {
      await db
        .update(escalationDeliveries)
        .set({ nextRetryAt: now, updatedAt: now })
        .where(ownsClaim());
      continue;
    }
    if (!user.email) {
      const [failed] = await db
        .update(escalationDeliveries)
        .set({ status: 'FAILED', attempts: d.attempts + 1, lastError: 'Recipient has no email address.', updatedAt: now })
        .where(ownsClaim())
        .returning({ id: escalationDeliveries.id });
      if (failed) out.failedPermanent++;
      continue;
    }

    // Crash-safety gate: if a previous worker already stamped dispatchAttemptedAt before
    // losing its lease or crashing, do NOT blindly resend a potentially accepted email.
    if (typeof payload.dispatchAttemptedAt === 'string' && payload.dispatchAttemptedAt.length > 0) {
      const [amb] = await db
        .update(escalationDeliveries)
        .set({
          status: 'FAILED',
          attempts: d.attempts + 1,
          lastError: 'AMBIGUOUS: Previous worker started email dispatch before lease expiry; manual review required.',
          updatedAt: now,
        })
        .where(ownsClaim())
        .returning({ id: escalationDeliveries.id });
      if (amb) out.ambiguous++;
      continue;
    }

    const email = formatEscalationEmail({
      escalationId: esc.id,
      escalationNo: esc.escalationNo,
      level: esc.level,
      sourceRef: String(payload.sourceRef ?? `${esc.sourceType}:${esc.ticketId ?? esc.serviceCallId}`),
      reason: esc.reason,
      status: esc.status,
      slaDeadlineAt: esc.slaDeadlineAt ? esc.slaDeadlineAt.toISOString() : null,
      publicUrl: opts.publicUrl,
    });

    const nextAttempts = d.attempts + 1;
    // Persist dispatch marker atomically before calling the external mail provider.
    const [marked] = await db
      .update(escalationDeliveries)
      .set({
        payloadSnapshot: sql`coalesce(${escalationDeliveries.payloadSnapshot}, '{}'::jsonb) || ${JSON.stringify({ dispatchAttemptedAt: now.toISOString(), dispatchClaimToken: claimToken })}::jsonb`,
        updatedAt: now,
      })
      .where(ownsClaim())
      .returning({ id: escalationDeliveries.id });
    if (!marked) continue;

    try {
      await mailFn(user.email, email.subject, email.html, email.text);
      const [sent] = await db
        .update(escalationDeliveries)
        .set({ status: 'SENT', attempts: nextAttempts, sentAt: now, lastError: '', updatedAt: now })
        .where(ownsClaim())
        .returning({ id: escalationDeliveries.id });
      if (sent) out.sent++;
    } catch (err) {
      const sanitized = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      if (isAmbiguousNetworkError(err)) {
        // Safe policy: do NOT blindly resend ambiguous email timeouts/resets.
        const [amb] = await db
          .update(escalationDeliveries)
          .set({ status: 'FAILED', attempts: nextAttempts, lastError: `AMBIGUOUS: ${sanitized}`.slice(0, 400), updatedAt: now })
          .where(ownsClaim())
          .returning({ id: escalationDeliveries.id });
        if (amb) out.ambiguous++;
      } else if (isPermanentEmailError(err) || nextAttempts >= d.maxAttempts) {
        const [failed] = await db
          .update(escalationDeliveries)
          .set({ status: 'FAILED', attempts: nextAttempts, lastError: sanitized, updatedAt: now })
          .where(ownsClaim())
          .returning({ id: escalationDeliveries.id });
        if (failed) out.failedPermanent++;
      } else {
        const retryAt = new Date(now.getTime() + backoffDelayMs(nextAttempts));
        const [retried] = await db
          .update(escalationDeliveries)
          .set({
            status: 'PENDING',
            attempts: nextAttempts,
            nextRetryAt: retryAt,
            lastError: sanitized,
            // Definite non-ambiguous rejection before acceptance: clear dispatch marker so retry is allowed.
            payloadSnapshot: sql`coalesce(${escalationDeliveries.payloadSnapshot}, '{}'::jsonb) - 'dispatchAttemptedAt' - 'dispatchClaimToken'`,
            updatedAt: now,
          })
          .where(ownsClaim())
          .returning({ id: escalationDeliveries.id });
        if (retried) out.retried++;
      }
    }
  }

  return out;
}

/** Enqueue reminder intents for OPEN escalations when remindersEnabled = true. */
export async function enqueueDueReminders(db: Db, opts: { remindersEnabled: boolean; now?: Date; limit?: number }): Promise<number> {
  if (!opts.remindersEnabled) return 0;
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));

  const openEscs = await db
    .select({ e: escalations, r: escalationRules })
    .from(escalations)
    .innerJoin(escalationRules, eq(escalationRules.id, escalations.ruleId))
    .where(
      and(
        eq(escalations.status, 'OPEN'),
        isNull(escalationRules.deletedAt),
        eq(escalationRules.isActive, true),
        // Exclude V2-managed escalations so legacy reminders cannot duplicate notifications or overwrite nextReminderAt.
        sql`coalesce(${escalations.contextSnapshot}->'hierarchyV2'->>'version', '') <> '2'`,
        lte(sql`coalesce(${escalations.nextReminderAt}, ${escalations.breachedAt} + make_interval(mins => ${escalationRules.reminderIntervalMinutes}))`, now),
      ),
    )
    .orderBy(escalations.id)
    .limit(limit);

  let created = 0;
  for (const { e, r } of openEscs) {
    if (r.maxReminders <= 0 || r.reminderIntervalMinutes <= 0) continue;
    if (e.reminderCount >= r.maxReminders) continue;

    const seq = e.reminderCount + 1;
    const recipients = Array.isArray((e.contextSnapshot as { recipients?: unknown }).recipients)
      ? ((e.contextSnapshot as { recipients: number[] }).recipients)
      : [];
    if (!recipients.length) continue;

    const didEnqueue = await db.transaction(async (tx) => {
      const nextAt = new Date(now.getTime() + r.reminderIntervalMinutes * 60_000);
      const [updated] = await tx
        .update(escalations)
        .set({ reminderCount: seq, lastRemindedAt: now, nextReminderAt: nextAt, updatedAt: now })
        .where(and(eq(escalations.id, e.id), eq(escalations.status, 'OPEN'), eq(escalations.reminderCount, e.reminderCount)))
        .returning({ id: escalations.id });
      if (!updated) return 0;

      const count = await enqueueEscalationDeliveries(tx, {
        escalationId: e.id,
        escalationNo: e.escalationNo,
        level: e.level,
        sourceType: e.sourceType,
        sourceRef: `${e.sourceType}:${e.ticketId ?? e.serviceCallId}`,
        reason: e.reason,
        status: e.status,
        slaDeadlineAt: e.slaDeadlineAt,
        recipientUserIds: recipients,
        channels: r.channels,
        kind: 'reminder',
        sequence: seq,
      });
      await tx.insert(escalationActions).values({
        escalationId: e.id,
        actionType: 'reminder_enqueued',
        fromStatus: e.status,
        toStatus: e.status,
        actorId: null,
        note: `Reminder #${seq} enqueued.`,
        metadata: { sequence: seq, recipients: recipients.length },
      });
      return count;
    });
    created += didEnqueue;
  }
  return created;
}

export async function listEscalationDeliveries(db: Db, escalationId: number) {
  return db
    .select({
      id: escalationDeliveries.id,
      escalationId: escalationDeliveries.escalationId,
      recipientUserId: escalationDeliveries.recipientUserId,
      channel: escalationDeliveries.channel,
      status: escalationDeliveries.status,
      attempts: escalationDeliveries.attempts,
      maxAttempts: escalationDeliveries.maxAttempts,
      nextRetryAt: escalationDeliveries.nextRetryAt,
      sentAt: escalationDeliveries.sentAt,
      lastError: escalationDeliveries.lastError,
      createdAt: escalationDeliveries.createdAt,
    })
    .from(escalationDeliveries)
    .where(eq(escalationDeliveries.escalationId, escalationId))
    .orderBy(desc(escalationDeliveries.createdAt), desc(escalationDeliveries.id));
}

export async function escalationOperationalStatus(db: Db) {
  const [recentRuns, counts, cursor] = await Promise.all([
    db.select().from(escalationRuns).orderBy(desc(escalationRuns.startedAt), desc(escalationRuns.id)).limit(20),
    db.execute<{ pending: number; retryable: number; failed: number; sent: number; skipped: number }>(sql`
      select
        count(*) filter (where status = 'PENDING')::int as pending,
        count(*) filter (where status = 'PENDING' and attempts > 0)::int as retryable,
        count(*) filter (where status = 'FAILED')::int as failed,
        count(*) filter (where status = 'SENT')::int as sent,
        count(*) filter (where status = 'SKIPPED')::int as skipped
      from escalation_deliveries
    `),
    readSchedulerCursor(db),
  ]);

  return {
    lastSuccessRun: recentRuns.find((r) => r.status === 'COMPLETED') ?? null,
    lastFailedRun: recentRuns.find((r) => r.status === 'FAILED') ?? null,
    recentRuns,
    deliveries: counts.rows[0] ?? { pending: 0, retryable: 0, failed: 0, sent: 0, skipped: 0 },
    cursor,
  };
}
