import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  docPermissions,
  escalationDeliveries,
  escalationRules,
  escalations,
  notifications,
  roles,
} from '../src/db/schema.js';
import { loadConfig } from '../src/config.js';
import { loadAccess } from '../src/auth/permissions.js';
import {
  acknowledgeEscalation,
  addEscalationInstruction,
  resolveEscalation,
} from '../src/escalations/escalations.service.js';
import {
  advanceEscalationHierarchyV2,
  initHierarchyV2,
  processHierarchyV2Tick,
} from '../src/escalations/hierarchy-v2.service.js';
import {
  enqueueDueReminders,
  processDeliveryOutbox,
} from '../src/escalations/notifications.service.js';
import { runEscalationTick } from '../src/escalations/scheduler.js';
import { changeStatus } from '../src/tickets/tickets.service.js';
import { TEST_DATABASE_URL } from './test-db.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, pool, testApp, ZONE } from './helpers.js';

async function seedHierarchyV2Fixture() {
  const admin = await makeUser('v2_admin', 'test-pass-123', true, 'Admin');
  const director = await makeUser('v2_director', 'test-pass-123', true, 'Director');
  const manager = await makeUser('v2_manager', 'test-pass-123', true, 'Manager');
  const coordinator = await makeUser('v2_coord', 'test-pass-123', true, 'Service Coordinator');
  const outsider = await makeUser('v2_outsider', 'test-pass-123', true, 'Engineer');

  const [directorRole] = await db.select({ id: roles.id }).from(roles).where(eq(roles.name, 'Director')).limit(1);
  if (!directorRole) throw new Error('Seeded Director role not found.');
  await db
    .insert(docPermissions)
    .values([
      { roleId: directorRole.id, doctype: 'Escalation', permlevel: 0, actions: ['read', 'report'], onlyIfOwner: false, isEnabled: true },
      { roleId: directorRole.id, doctype: 'Ticket', permlevel: 0, actions: ['read'], onlyIfOwner: false, isEnabled: true },
    ])
    .onConflictDoNothing({ target: [docPermissions.roleId, docPermissions.doctype, docPermissions.permlevel] });

  const cust = await makeCustomer({ customerName: 'V2 Hierarchy Customer' });
  const contact = await makeContact(cust.id);
  const site = (
    await pool.query(
      `insert into sites (customer_id, site_code, site_name, address, city, state, pincode, zone_id, status)
       values ($1, 'S-V2-1', 'V2 Site', '1 Test Rd', 'Dehradun', 'Uttarakhand', '248001', $2, 'Active') returning id`,
      [cust.id, ZONE.dehradun],
    )
  ).rows[0];
  const cat = (await pool.query(`insert into ticket_categories (category_name, default_priority) values ('V2Cat', 'P1') returning id`)).rows[0];
  const sub = (await pool.query(`insert into ticket_categories (category_name, parent_id, default_priority) values ('V2Sub', $1, 'P1') returning id`, [cat.id])).rows[0];
  const sla = (await pool.query(`insert into sla_policies (policy_name, is_default, is_active) values ('V2 SLA', true, true) returning id`)).rows[0];
  const t = (
    await pool.query(
      `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status, created_at)
       values ('WO-2701-9101', 'Phone', $1, $2, $3, $4, $5, 'V2 Test Outage', 'Hierarchy V2 test', 'AMC', 'P1', $6, now() - interval '2 hour', now() - interval '1 hour', 'Free (AMC)', 'New', now() - interval '3 hour')
       returning id`,
      [cust.id, site.id, contact.id, cat.id, sub.id, sla.id],
    )
  ).rows[0];

  const [rule] = await db
    .insert(escalationRules)
    .values({
      name: 'V2 Test Rule',
      isActive: true,
      sourceType: 'ticket',
      triggerType: 'resolution_sla_breached',
      targetLevel: 'L1',
      directToManagement: false,
      priority: 'P1',
      thresholdMinutes: 0,
      useBusinessHours: false,
      reminderIntervalMinutes: 30,
      maxReminders: 3,
      recipientMode: 'user',
      recipientUserId: coordinator.id,
      channels: ['in_app'],
      includeExistingOpen: true,
    })
    .returning();

  const [esc] = await db
    .insert(escalations)
    .values({
      escalationNo: 'ESC-2701-0901',
      ruleId: rule!.id,
      sourceType: 'ticket',
      ticketId: Number(t.id),
      customerId: cust.id,
      assignedUserId: coordinator.id,
      coordinatorUserId: coordinator.id,
      triggerType: 'resolution_sla_breached',
      level: 'L1',
      directManagement: false,
      status: 'OPEN',
      reason: 'Resolution SLA breached for Hierarchy V2 test',
      occurrenceKey: 'v2-test-occ-1',
      breachedAt: new Date('2027-01-04T04:00:00Z'), // Mon 09:30 IST
    })
    .returning();

  return { admin, director, manager, coordinator, outsider, ticketId: Number(t.id), escalationId: esc!.id, ruleId: rule!.id };
}

describe('Escalation Hierarchy V2 — DB, scheduler, outbox & RBAC', () => {
  it('progresses Day 1 -> Day 2 -> Day 3 via scheduler tick even after acknowledgement & partial action', async () => {
    const f = await seedHierarchyV2Fixture();
    const day1 = new Date('2027-01-04T04:00:00Z'); // Mon 09:30 IST
    const init = await initHierarchyV2(db, {
      escalationId: f.escalationId,
      eligibleStartAt: day1,
      coordinatorUserId: f.coordinator.id,
      managerUserId: f.manager.id,
      directorUserIds: [f.director.id],
      channels: ['in_app'],
      now: day1,
    });
    expect(init.stored.currentLevel).toBe(1);
    expect(init.stored.lastDirectorCategory).toBe('director_monitoring');
    expect(init.queued).toBe(1);

    // Acknowledge and add an instruction — MUST NOT stop hierarchy progression.
    const adminAccess = await loadAccess(db, f.admin);
    await acknowledgeEscalation(db, f.escalationId, { note: 'Coord acknowledged' }, { userId: f.admin.id, access: adminAccess }, new Date('2027-01-04T05:00:00Z'));
    await addEscalationInstruction(db, f.escalationId, { note: 'Checked site status', markInProgress: true }, { userId: f.admin.id, access: adminAccess }, new Date('2027-01-04T06:00:00Z'));

    const cfg = loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: TEST_DATABASE_URL,
      ESCALATION_ENGINE_ENABLED: 'true',
      ESCALATION_SCHEDULER_ENABLED: 'true',
      ESCALATION_HIERARCHY_V2_ENABLED: 'true',
      ESCALATION_DELIVERY_WORKER_ENABLED: 'true',
      ESCALATION_IN_APP_NOTIFICATIONS_ENABLED: 'true',
    });

    // Day 2: Tuesday 09:35 IST -> progresses to Level 2 (Service Manager)
    const day2 = new Date('2027-01-05T04:05:00Z');
    const tick2 = await runEscalationTick(db, pool, cfg, { now: day2, allowInTest: true });
    expect(tick2.locked).toBe(true);
    expect(tick2.hierarchyV2?.progressed).toBe(1);

    // Re-running same Day 2 tick must be idempotent (no duplicate progression or delivery)
    const tick2Dup = await runEscalationTick(db, pool, cfg, { now: day2, allowInTest: true });
    expect(tick2Dup.hierarchyV2?.progressed).toBe(0);

    // Day 3: Wednesday 09:35 IST -> progresses to Level 3 (Director formal assignment)
    const day3 = new Date('2027-01-06T04:05:00Z');
    const tick3 = await runEscalationTick(db, pool, cfg, { now: day3, allowInTest: true });
    expect(tick3.hierarchyV2?.progressed).toBe(1);

    const [after] = await db.select().from(escalations).where(eq(escalations.id, f.escalationId)).limit(1);
    const stored = (after?.contextSnapshot as { hierarchyV2?: { currentLevel: number; lastDirectorCategory: string } })?.hierarchyV2;
    expect(stored?.currentLevel).toBe(3);
    expect(stored?.lastDirectorCategory).toBe('formal_level_3_assignment');

    // Outbox delivers Director in-app notifications without legacy duplication
    const dirNotes = await db.select().from(notifications).where(eq(notifications.userId, f.director.id));
    expect(dirNotes.length).toBeGreaterThanOrEqual(3);
  });

  it('skips V2-managed escalations in legacy enqueueDueReminders and suppresses stale deliveries on resolution', async () => {
    const f = await seedHierarchyV2Fixture();
    await initHierarchyV2(db, {
      escalationId: f.escalationId,
      eligibleStartAt: new Date('2027-01-04T04:00:00Z'),
      coordinatorUserId: f.coordinator.id,
      managerUserId: f.manager.id,
      directorUserIds: [f.director.id],
      channels: ['in_app'],
      now: new Date('2027-01-04T04:00:00Z'),
    });

    // Legacy reminder engine must ignore V2-managed escalations
    const legacyCount = await enqueueDueReminders(db, { remindersEnabled: true, now: new Date('2027-01-10T04:00:00Z') });
    expect(legacyCount).toBe(0);

    // Trigger Day 2 progression (enqueues PENDING delivery)
    await advanceEscalationHierarchyV2(db, f.escalationId, { now: new Date('2027-01-05T04:05:00Z') });

    // Resolve escalation before delivery worker runs -> stale progression deliveries MUST be SKIPPED
    const adminAccess = await loadAccess(db, f.admin);
    await resolveEscalation(db, f.escalationId, { note: 'Issue fully resolved and confirmed.' }, { userId: f.admin.id, access: adminAccess }, new Date('2027-01-05T05:00:00Z'));

    const dels = await db.select().from(escalationDeliveries).where(eq(escalationDeliveries.escalationId, f.escalationId));
    const staleProg = dels.filter((d) => (d.payloadSnapshot as { event?: string })?.event === 'progressed_to_level_2');
    expect(staleProg.length).toBeGreaterThan(0);
    expect(staleProg.every((d) => d.status === 'SKIPPED')).toBe(true);

    // Subsequent tick must NOT advance resolved escalation
    const afterResolve = await processHierarchyV2Tick(db, { enabled: true, now: new Date('2027-01-08T05:00:00Z') });
    expect(afterResolve.progressed).toBe(0);

    // Process outbox cleanly without errors
    const summary = await processDeliveryOutbox(db, pool, { workerEnabled: true, inAppEnabled: true, externalEnabled: false, now: new Date('2027-01-05T05:05:00Z') });
    expect(summary.skipped).toBe(false);
  });

  it('fails closed when Director recipients are missing and enforces RBAC on V2 API endpoints', async () => {
    const f = await seedHierarchyV2Fixture();
    await expect(
      initHierarchyV2(db, {
        escalationId: f.escalationId,
        directorUserIds: [],
        now: new Date('2027-01-04T04:00:00Z'),
      }),
    ).rejects.toThrow(/Director/i);

    await initHierarchyV2(db, {
      escalationId: f.escalationId,
      coordinatorUserId: f.coordinator.id,
      managerUserId: f.manager.id,
      directorUserIds: [f.director.id],
      now: new Date('2027-01-04T04:00:00Z'),
    });

    const { app } = testApp();
    const adminAgent = await loggedIn(app, 'v2_admin');
    const dirAgent = await loggedIn(app, 'v2_director');
    const outAgent = await loggedIn(app, 'v2_outsider');

    // Authorized Admin & Director can read overview & detail
    const adminOv = await adminAgent.get('/api/escalations/hierarchy-v2/overview');
    expect(adminOv.status).toBe(200);
    expect(adminOv.body.pendingByLevel.L1).toBe(1);

    const dirOv = await dirAgent.get('/api/escalations/hierarchy-v2/overview');
    expect(dirOv.status).toBe(200);

    // Unauthorized Engineer is rejected with 403
    const outOv = await outAgent.get('/api/escalations/hierarchy-v2/overview');
    expect(outOv.status).toBe(403);
    const outDetail = await outAgent.get(`/api/escalations/${f.escalationId}/hierarchy-v2`);
    expect(outDetail.status).toBe(403);
    const outAdv = await outAgent.post(`/api/escalations/${f.escalationId}/hierarchy-v2/advance`);
    expect(outAdv.status).toBe(403);
  });

  it('propagates source ticket resolution at Levels 1, 2, and 3 via changeStatus() and delivers Director completion notifications', async () => {
    const f = await seedHierarchyV2Fixture();
    const adminAccess = await loadAccess(db, f.admin);
    const ctx = { userId: f.admin.id, access: adminAccess, timezone: 'Asia/Kolkata' };
    const slaPolicyRow = (await pool.query<{ id: string }>(`select id from sla_policies limit 1`)).rows[0]!;
    const catRow = (await pool.query<{ id: string }>(`select id from ticket_categories where parent_id is null limit 1`)).rows[0]!;
    const subRow = (await pool.query<{ id: string }>(`select id from ticket_categories where parent_id is not null limit 1`)).rows[0]!;
    const siteRow = (await pool.query<{ id: string; customer_id: string }>(`select id, customer_id from sites limit 1`)).rows[0]!;
    const contactRow = (await pool.query<{ id: string }>(`select id from contacts limit 1`)).rows[0]!;

    const levelsToVerify = [
      { level: 1 as const, suffix: 'L1', advanceAt: null, resolveAt: new Date('2027-01-04T06:00:00Z') },
      { level: 2 as const, suffix: 'L2', advanceAt: new Date('2027-01-05T04:05:00Z'), resolveAt: new Date('2027-01-05T06:00:00Z') },
      { level: 3 as const, suffix: 'L3', advanceAt: new Date('2027-01-06T04:05:00Z'), resolveAt: new Date('2027-01-06T06:00:00Z') },
    ];

    for (const item of levelsToVerify) {
      const tRow = (
        await pool.query<{ id: string }>(
          `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status, created_at)
           values ($1, 'Phone', $2, $3, $4, $5, $6, 'Resolve Test', 'V2 ticket resolve test', 'AMC', 'P1', $7, now() - interval '2 hour', now() - interval '1 hour', 'Free (AMC)', 'New', now() - interval '3 hour')
           returning id`,
          [`WO-V2-${item.suffix}`, siteRow.customer_id, siteRow.id, contactRow.id, catRow.id, subRow.id, slaPolicyRow.id],
        )
      ).rows[0]!;

      const [escRow] = await db
        .insert(escalations)
        .values({
          escalationNo: `ESC-RES-${item.suffix}`,
          ruleId: f.ruleId,
          sourceType: 'ticket',
          ticketId: Number(tRow.id),
          customerId: Number(siteRow.customer_id),
          assignedUserId: f.coordinator.id,
          coordinatorUserId: f.coordinator.id,
          triggerType: 'resolution_sla_breached',
          level: 'L1',
          directManagement: false,
          status: 'OPEN',
          reason: `Level ${item.level} resolve test`,
          occurrenceKey: `v2-res-${item.suffix}`,
          breachedAt: new Date('2027-01-04T04:00:00Z'),
        })
        .returning();

      await initHierarchyV2(db, {
        escalationId: escRow!.id,
        coordinatorUserId: f.coordinator.id,
        managerUserId: f.manager.id,
        directorUserIds: [f.director.id],
        channels: ['in_app'],
        now: new Date('2027-01-04T04:00:00Z'),
      });
      if (item.advanceAt) {
        await advanceEscalationHierarchyV2(db, escRow!.id, { now: item.advanceAt });
      }

      // Resolve actual source ticket via tickets.service.ts changeStatus()
      await changeStatus(
        db,
        Number(tRow.id),
        { status: 'Resolved', resolutionType: 'Fixed remotely', resolutionNotes: `Resolved at hierarchy level ${item.level}.` },
        { ...ctx, now: item.resolveAt },
      );

      const [afterEsc] = await db.select().from(escalations).where(eq(escalations.id, escRow!.id)).limit(1);
      const v2 = (afterEsc?.contextSnapshot as { hierarchyV2?: { resolutionLevel: number; resolvedByUserId: number; lastDirectorEvent: string; resolutionDurationMinutes: number } })?.hierarchyV2;
      expect(v2?.resolutionLevel).toBe(item.level);
      expect(v2?.resolvedByUserId).toBe(f.admin.id);
      expect(v2?.lastDirectorEvent).toBe('resolved');
      expect(v2?.resolutionDurationMinutes).toBeGreaterThan(0);

      // Process real in-app outbox (external email disabled) and verify Director received resolved event
      await processDeliveryOutbox(db, pool, { workerEnabled: true, inAppEnabled: true, externalEnabled: false, now: item.resolveAt });
      const resolvedDels = await db.select().from(escalationDeliveries).where(eq(escalationDeliveries.escalationId, escRow!.id));
      const resolvedEvent = resolvedDels.find((d) => (d.payloadSnapshot as { event?: string })?.event === 'resolved');
      expect(resolvedEvent?.status).toBe('SENT');
    }
  });

  it('propagates source ticket cancellation and reopening via changeStatus() without duplicate notifications', async () => {
    const f = await seedHierarchyV2Fixture();
    const adminAccess = await loadAccess(db, f.admin);
    const ctx = { userId: f.admin.id, access: adminAccess, timezone: 'Asia/Kolkata' };

    await initHierarchyV2(db, {
      escalationId: f.escalationId,
      coordinatorUserId: f.coordinator.id,
      managerUserId: f.manager.id,
      directorUserIds: [f.director.id],
      channels: ['in_app'],
      now: new Date('2027-01-04T04:00:00Z'),
    });

    // Resolve then reopen the SAME ticket via changeStatus()
    await changeStatus(
      db,
      f.ticketId,
      { status: 'Resolved', resolutionType: 'Fixed remotely', resolutionNotes: 'Initial remote fix applied.' },
      { ...ctx, now: new Date('2027-01-04T06:00:00Z') },
    );
    await changeStatus(
      db,
      f.ticketId,
      { status: 'In Progress', note: 'Customer reported issue returned after restart.' },
      { ...ctx, now: new Date('2027-01-04T08:00:00Z') },
    );

    const [reopenedEsc] = await db.select().from(escalations).where(eq(escalations.id, f.escalationId)).limit(1);
    const v2Reopened = (reopenedEsc?.contextSnapshot as { hierarchyV2?: { resolutionLevel: number | null; lastDirectorEvent: string } })?.hierarchyV2;
    expect(v2Reopened?.resolutionLevel).toBeNull();
    expect(v2Reopened?.lastDirectorEvent).toBe('reopened');

    // Reopening resumes working-day progression on Day 2
    const tickRes = await processHierarchyV2Tick(db, { enabled: true, now: new Date('2027-01-05T04:05:00Z') });
    expect(tickRes.progressed).toBe(1);

    // Now test cancellation on a fresh ticket: cancels escalation V2 state and stops progression
    const slaPolicyRow = (await pool.query<{ id: string }>(`select id from sla_policies limit 1`)).rows[0]!;
    const catRow = (await pool.query<{ id: string }>(`select id from ticket_categories where parent_id is null limit 1`)).rows[0]!;
    const subRow = (await pool.query<{ id: string }>(`select id from ticket_categories where parent_id is not null limit 1`)).rows[0]!;
    const siteRow = (await pool.query<{ id: string; customer_id: string }>(`select id, customer_id from sites limit 1`)).rows[0]!;
    const contactRow = (await pool.query<{ id: string }>(`select id from contacts limit 1`)).rows[0]!;
    const cancelTicket = (
      await pool.query<{ id: string }>(
        `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status, created_at)
         values ('WO-V2-CANC', 'Phone', $1, $2, $3, $4, $5, 'Cancel Test', 'V2 ticket cancel test', 'AMC', 'P1', $6, now() - interval '2 hour', now() - interval '1 hour', 'Free (AMC)', 'New', now() - interval '3 hour')
         returning id`,
        [siteRow.customer_id, siteRow.id, contactRow.id, catRow.id, subRow.id, slaPolicyRow.id],
      )
    ).rows[0]!;
    const [cancelEsc] = await db
      .insert(escalations)
      .values({
        escalationNo: 'ESC-V2-CANC',
        ruleId: f.ruleId,
        sourceType: 'ticket',
        ticketId: Number(cancelTicket.id),
        customerId: Number(siteRow.customer_id),
        assignedUserId: f.coordinator.id,
        coordinatorUserId: f.coordinator.id,
        triggerType: 'resolution_sla_breached',
        level: 'L1',
        directManagement: false,
        status: 'OPEN',
        reason: 'Cancellation test',
        occurrenceKey: 'v2-cancel-occ',
        breachedAt: new Date('2027-01-04T04:00:00Z'),
      })
      .returning();

    await initHierarchyV2(db, {
      escalationId: cancelEsc!.id,
      coordinatorUserId: f.coordinator.id,
      managerUserId: f.manager.id,
      directorUserIds: [f.director.id],
      channels: ['in_app'],
      now: new Date('2027-01-04T04:00:00Z'),
    });

    await changeStatus(
      db,
      Number(cancelTicket.id),
      { status: 'Cancelled', note: 'Duplicate work order logged by mistake.' },
      { ...ctx, now: new Date('2027-01-04T07:00:00Z') },
    );

    const [afterCancel] = await db.select().from(escalations).where(eq(escalations.id, cancelEsc!.id)).limit(1);
    const v2Cancel = (afterCancel?.contextSnapshot as { hierarchyV2?: { lastDirectorEvent: string; nextEscalationAt: string | null } })?.hierarchyV2;
    expect(v2Cancel?.lastDirectorEvent).toBe('cancelled');
    expect(v2Cancel?.nextEscalationAt).toBeNull();

    const cancelDels = await db.select().from(escalationDeliveries).where(eq(escalationDeliveries.escalationId, cancelEsc!.id));
    const staleEntry = cancelDels.find((d) => (d.payloadSnapshot as { event?: string })?.event === 'entered_level_1');
    expect(staleEntry?.status).toBe('SKIPPED');

    const dedupeKeys = cancelDels.map((d) => d.dedupeKey);
    expect(new Set(dedupeKeys).size).toBe(dedupeKeys.length);
  });
});
