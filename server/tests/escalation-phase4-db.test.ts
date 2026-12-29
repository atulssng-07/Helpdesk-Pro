import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  docPermissions,
  escalationDeliveries,
  escalationRules,
  escalationRuns,
  escalations,
  notifications,
  roles,
} from '../src/db/schema.js';
import { can, loadAccess } from '../src/auth/permissions.js';
import { loadConfig } from '../src/config.js';
import { evaluateEscalations } from '../src/escalations/engine.service.js';
import {
  enqueueDueReminders,
  processDeliveryOutbox,
} from '../src/escalations/notifications.service.js';
import { ESCALATION_LOCK_KEY, runEscalationTick } from '../src/escalations/scheduler.js';
import { TEST_DATABASE_URL } from './test-db.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, pool, testApp, ZONE } from './helpers.js';

async function seedPhase4Fixture() {
  const admin = await makeUser('p4_admin', 'test-pass-123', true, 'Admin');
  const director = await makeUser('p4_director', 'test-pass-123', true, 'Director');
  await pool.query(`update users set email = 'director@example.test' where id = $1`, [director.id]);
  // Migration 0051 intentionally grants zero automatic Escalation permissions.
  // Grant synthetic Director fixture read rights using typed docPermissions schema so
  // Phase 5.2 recipient revalidation passes for this authorized test.
  const [directorRole] = await db.select({ id: roles.id }).from(roles).where(eq(roles.name, 'Director')).limit(1);
  if (!directorRole) throw new Error('Seeded Director role not found in test database.');
  await db
    .insert(docPermissions)
    .values([
      { roleId: directorRole.id, doctype: 'Escalation', permlevel: 0, actions: ['read'], onlyIfOwner: false, isEnabled: true },
      { roleId: directorRole.id, doctype: 'Ticket', permlevel: 0, actions: ['read'], onlyIfOwner: false, isEnabled: true },
    ])
    .onConflictDoNothing({ target: [docPermissions.roleId, docPermissions.doctype, docPermissions.permlevel] });
  const dirAccess = await loadAccess(db, director);
  expect(can(dirAccess, 'Escalation', 'read')).toBe(true);
  expect(can(dirAccess, 'Ticket', 'read')).toBe(true);
  const coord = await makeUser('p4_coord', 'test-pass-123', true, 'Service Coordinator');
  const cust = await makeCustomer({ customerName: 'Phase 4 Customer' });
  const contact = await makeContact(cust.id);
  const site = (
    await pool.query(
      `insert into sites (customer_id, site_code, site_name, address, city, state, pincode, zone_id, status)
       values ($1, 'S-P4-1', 'P4 Site', '10 Test Rd', 'Dehradun', 'Uttarakhand', '248001', $2, 'Active') returning id`,
      [cust.id, ZONE.dehradun],
    )
  ).rows[0];
  const cat = (await pool.query(`insert into ticket_categories (category_name, default_priority) values ('P4Cat', 'P1') returning id`)).rows[0];
  const sub = (await pool.query(`insert into ticket_categories (category_name, parent_id, default_priority) values ('P4Sub', $1, 'P1') returning id`, [cat.id])).rows[0];
  const sla = (await pool.query(`insert into sla_policies (policy_name, is_default, is_active) values ('P4 SLA', true, true) returning id`)).rows[0];
  await pool.query(
    `insert into sla_policy_rules (policy_id, priority, response_hrs, resolution_hrs, business_hours_only, include_saturday, escalate_l1_user_id, escalate_l2_user_id)
     values ($1, 'P1', 1, 2, false, false, $2, $2)`,
    [sla.id, director.id],
  );
  const t = (
    await pool.query(
      `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status, created_at)
       values ('WO-2612-8401', 'Phone', $1, $2, $3, $4, $5, 'Core Outage', 'Critical outage', 'AMC', 'P1', $6, now() - interval '2 hour', now() - interval '1 hour', 'Free (AMC)', 'New', now() - interval '3 hour')
       returning id`,
      [cust.id, site.id, contact.id, cat.id, sub.id, sla.id],
    )
  ).rows[0];

  const [rule] = await db
    .insert(escalationRules)
    .values({
      name: 'P4 Direct L2 Rule',
      isActive: true,
      sourceType: 'ticket',
      triggerType: 'resolution_sla_breached',
      targetLevel: 'L2',
      directToManagement: true,
      priority: 'P1',
      thresholdMinutes: 0,
      useBusinessHours: false,
      reminderIntervalMinutes: 30,
      maxReminders: 2,
      recipientMode: 'user',
      recipientUserId: director.id,
      channels: ['in_app', 'email'],
      includeExistingOpen: true,
    })
    .returning();

  return { admin, director, coord, cust, ticketId: Number(t.id), ruleId: rule!.id };
}

describe('Escalation Matrix Phase 4 — scheduler, advisory lock, outbox, worker & reminders', () => {
  it('skips tick safely when disabled and records SKIPPED_LOCKED when advisory lock is held', async () => {
    await seedPhase4Fixture();
    const cfg = loadConfig({ NODE_ENV: 'test', DATABASE_URL: TEST_DATABASE_URL });

    // Disabled by default
    const off = await runEscalationTick(db, pool, cfg);
    expect(off.locked).toBe(false);
    expect(off.skippedReason).toMatch(/disabled|false/i);

    // Hold advisory lock on a dedicated client to simulate a second app instance
    const holder = await pool.connect();
    try {
      await holder.query(`select pg_advisory_lock(${ESCALATION_LOCK_KEY}::bigint)`);
      const contended = await runEscalationTick(db, pool, cfg, { allowInTest: true });
      expect(contended.locked).toBe(false);
      expect(contended.skippedReason).toBe('advisory_lock_held');
    } finally {
      await holder.query(`select pg_advisory_unlock(${ESCALATION_LOCK_KEY}::bigint)`);
      holder.release();
    }

    const runs = await db.select().from(escalationRuns);
    expect(runs.some((r) => r.status === 'SKIPPED_LOCKED')).toBe(true);
  });

  it('delivers in-app in single TX, gates email off by default, mocks email sends, and handles ambiguous timeouts safely', async () => {
    const { director } = await seedPhase4Fixture();
    await evaluateEscalations(db, { dryRun: false, engineEnabled: false, allowInTest: true, env: 'test', timezone: 'Asia/Kolkata' });

    const fakeEmail = vi.fn().mockResolvedValue({ messageId: 'mock-1' });

    // Both channels disabled: rows remain PENDING, zero emails sent, zero notifications created
    await processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: false,
      externalEnabled: false,
      emailSender: fakeEmail,
    });
    expect(fakeEmail).not.toHaveBeenCalled();
    expect(await db.select().from(notifications)).toHaveLength(0);
    expect((await db.select().from(escalationDeliveries)).every((d) => d.status === 'PENDING')).toBe(true);

    // Enable in-app + mocked email
    const res = await processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: true,
      externalEnabled: true,
      publicUrl: 'https://service.dreamzcraft.test',
      emailSender: fakeEmail,
    });
    expect(res.sent).toBe(2);
    expect(fakeEmail).toHaveBeenCalledTimes(1);
    const notifs = await db.select().from(notifications).where(eq(notifications.userId, director.id));
    expect(notifs).toHaveLength(1);
    expect(notifs[0]!.refModule).toBe('Escalation');

    // Ambiguous network timeout marks FAILED without blind auto-resend
    const [esc] = await db.select().from(escalations);
    await db.insert(escalationDeliveries).values({
      escalationId: esc!.id,
      recipientUserId: director.id,
      channel: 'email',
      dedupeKey: `esc${esc!.id}:u${director.id}:email:reminder:99`,
      status: 'PENDING',
      payloadSnapshot: { kind: 'opened', sourceRef: 'WO-2612-8401' },
    });
    const timeoutMail = vi.fn().mockRejectedValue(new Error('ETIMEDOUT socket hang up'));
    const amb = await processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: true,
      externalEnabled: true,
      emailSender: timeoutMail,
    });
    expect(amb.ambiguous).toBe(1);
    const [ambRow] = await db.select().from(escalationDeliveries).where(eq(escalationDeliveries.dedupeKey, `esc${esc!.id}:u${director.id}:email:reminder:99`));
    expect(ambRow!.status).toBe('FAILED');
    expect(ambRow!.lastError).toMatch(/^AMBIGUOUS:/);
  });

  it('enforces reminder caps, stops after acknowledgement, and suppresses obsolete queued reminders', async () => {
    const { admin } = await seedPhase4Fixture();
    // Use an evaluation clock strictly past the ticket's seeded resolution_due_at (now() - 1h).
    const t0 = new Date();
    const evalRes = await evaluateEscalations(db, { dryRun: false, engineEnabled: false, allowInTest: true, env: 'test', timezone: 'Asia/Kolkata', now: t0 });
    expect(evalRes.createdCount).toBe(1);

    // Disabled reminders enqueue nothing even at/after the first interval
    expect(await enqueueDueReminders(db, { remindersEnabled: false, now: new Date(t0.getTime() + 30 * 60_000) })).toBe(0);

    // Before the first 30-min interval: nothing queued
    expect(await enqueueDueReminders(db, { remindersEnabled: true, now: t0 })).toBe(0);
    expect(await enqueueDueReminders(db, { remindersEnabled: true, now: new Date(t0.getTime() + 29 * 60_000) })).toBe(0);

    // Exactly at t0 + 30 min: reminder #1 creates 2 channel intents (in_app + email) for 1 logical cycle
    const firstDue = new Date(t0.getTime() + 30 * 60_000);
    const r1 = await enqueueDueReminders(db, { remindersEnabled: true, now: firstDue });
    expect(r1).toBe(2);

    // Verify logical reminder_count incremented by 1 (NOT 2 for 2 channels)
    let [esc] = await db.select().from(escalations);
    expect(esc!.reminderCount).toBe(1);

    // Repeated evaluation at the same timestamp creates zero duplicates
    expect(await enqueueDueReminders(db, { remindersEnabled: true, now: firstDue })).toBe(0);

    // Acknowledge escalation -> future reminders stop AND queued reminders are suppressed!
    await db.update(escalations).set({ status: 'ACKNOWLEDGED', acknowledgedAt: firstDue, acknowledgedBy: admin.id }).where(eq(escalations.id, esc!.id));

    expect(await enqueueDueReminders(db, { remindersEnabled: true, now: new Date(t0.getTime() + 90 * 60_000) })).toBe(0);
    const worker = await processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: true,
      externalEnabled: false,
      now: new Date(t0.getTime() + 90 * 60_000),
    });
    expect(worker.suppressed).toBeGreaterThanOrEqual(2);
    [esc] = await db.select().from(escalations);
    expect(esc!.reminderCount).toBe(1);
  });

  it('returns 409 on manual idempotency key reuse with conflicting payload and enforces ops API RBAC', async () => {
    const { app } = testApp();
    const { admin, coord, ticketId } = await seedPhase4Fixture();
    const adminAgent = await loggedIn(app, admin.username);
    const coordAgent = await loggedIn(app, coord.username);

    // Operational status denied to non-admin
    expect((await coordAgent.get('/api/escalations/operations/status')).status).toBe(403);
    expect((await adminAgent.get('/api/escalations/operations/status')).status).toBe(200);

    // Manual idempotency key conflict (different reason -> 409)
    const ok = await adminAgent.post('/api/escalations/manual', {
      sourceType: 'ticket',
      sourceId: ticketId,
      level: 'L2',
      directManagement: true,
      reason: 'First escalation reason',
      idempotencyKey: 'conflict-key-01',
    });
    expect(ok.status).toBe(201);

    const conflict = await adminAgent.post('/api/escalations/manual', {
      sourceType: 'ticket',
      sourceId: ticketId,
      level: 'L2',
      directManagement: true,
      reason: 'Different conflicting reason',
      idempotencyKey: 'conflict-key-01',
    });
    expect(conflict.status).toBe(409);

    // Delivery history endpoint works for authorized Admin and denies non-admin
    expect((await coordAgent.get(`/api/escalations/${ok.body.id}/deliveries`)).status).toBe(403);
    expect((await adminAgent.get(`/api/escalations/${ok.body.id}/deliveries`)).status).toBe(200);
  });
});
