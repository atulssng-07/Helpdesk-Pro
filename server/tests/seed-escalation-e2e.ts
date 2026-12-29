/**
 * Repeatable, transactional, fully-typed synthetic fixture seeder for isolated
 * Escalation Matrix browser E2E verification.
 *
 * Safety:
 *  - Strictly requires TEST_DATABASE_URL pointing to an approved isolated *_test database
 *    (verified via assertTestDatabase). Never connects to helpdesk_pro_senior.
 *  - All fixture writes execute inside a single PostgreSQL transaction (db.transaction)
 *    so any failure rolls back completely with zero partial state.
 *  - Uses typed Drizzle schema tables exclusively (zero handwritten raw SQL inserts).
 *  - Generates disposable random passwords at runtime (never hardcoded or persisted).
 *  - All escalation rules remain inactive (isActive: false).
 */
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { eq, inArray, like, sql } from 'drizzle-orm';
import type pg from 'pg';
import bcrypt from 'bcryptjs';
import { createDatabase, runMigrations, type Db } from '../src/db/client.js';
import {
  contacts,
  customers,
  docPermissions,
  escalationActions,
  escalationDeliveries,
  escalationRuleAudit,
  escalationRules,
  escalationRuns,
  escalations,
  roles,
  serviceCalls,
  sites,
  slaPolicies,
  ticketCategories,
  tickets,
  userRoles,
  users,
  zones,
} from '../src/db/schema.js';
import { assertTestDatabase } from './test-db.js';
import { can, loadAccess } from '../src/auth/permissions.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

const randPass = () => `E2e-${crypto.randomBytes(12).toString('base64url')}!9`;

async function upsertUser(
  tx: Tx,
  username: string,
  fullName: string,
  email: string,
  roleName: string,
  password: string,
): Promise<number> {
  const passwordHash = await bcrypt.hash(password, 10);
  const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.username, username)).limit(1);
  let userId: number;
  if (existing) {
    await tx
      .update(users)
      .set({ fullName, email, passwordHash, isActive: true, updatedAt: new Date() })
      .where(eq(users.id, existing.id));
    userId = existing.id;
  } else {
    const [created] = await tx
      .insert(users)
      .values({ username, fullName, email, passwordHash, isActive: true })
      .returning({ id: users.id });
    userId = created!.id;
  }

  const [role] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, roleName)).limit(1);
  if (!role) throw new Error(`Required seeded role not found: ${roleName}`);

  await tx
    .insert(userRoles)
    .values({ userId, roleId: role.id })
    .onConflictDoNothing({ target: [userRoles.userId, userRoles.roleId] });

  return userId;
}

export async function seedEscalationE2eFixtures(db: Db) {
  const passwords = {
    admin: randPass(),
    director: randPass(),
    coord: randPass(),
    restricted: randPass(),
  };

  return db.transaction(async (tx) => {
    const adminId = await upsertUser(tx, 'e2e_admin', 'E2E Admin', 'e2e.admin@example.test', 'Admin', passwords.admin);
    const directorId = await upsertUser(tx, 'e2e_director', 'E2E Director', 'e2e.director@example.test', 'Director', passwords.director);
    const coordId = await upsertUser(tx, 'e2e_coord', 'E2E Coordinator', 'e2e.coord@example.test', 'Service Coordinator', passwords.coord);
    const restrictedId = await upsertUser(tx, 'e2e_restricted', 'E2E Restricted User', 'e2e.restricted@example.test', 'Read Only', passwords.restricted);

    // Explicitly grant minimum Escalation permissions to synthetic Director role (test DB only).
    const [dirRole] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, 'Director')).limit(1);
    if (!dirRole) throw new Error('Director role missing');

    await tx
      .insert(docPermissions)
      .values([
        {
          roleId: dirRole.id,
          doctype: 'Escalation',
          permlevel: 0,
          actions: ['read', 'create', 'write', 'approve', 'close', 'cancel', 'report', 'export'],
          onlyIfOwner: false,
          isEnabled: true,
        },
        {
          roleId: dirRole.id,
          doctype: 'Escalation Rule',
          permlevel: 0,
          actions: ['read', 'create', 'write', 'settings'],
          onlyIfOwner: false,
          isEnabled: true,
        },
        {
          roleId: dirRole.id,
          doctype: 'Ticket',
          permlevel: 0,
          actions: ['read', 'write'],
          onlyIfOwner: false,
          isEnabled: true,
        },
        {
          roleId: dirRole.id,
          doctype: 'Service Call',
          permlevel: 0,
          actions: ['read'],
          onlyIfOwner: false,
          isEnabled: true,
        },
      ])
      .onConflictDoUpdate({
        target: [docPermissions.roleId, docPermissions.doctype, docPermissions.permlevel],
        set: {
          actions: sql`excluded.actions`,
          onlyIfOwner: false,
          isEnabled: true,
          updatedAt: new Date(),
        },
      });

    // Self-contained reference provisioning: reuse existing active records when present,
    // or create explicitly identified synthetic records inside the same transaction.
    let [zoneRow] = await tx
      .select({ id: zones.id })
      .from(zones)
      .where(sql`${zones.deletedAt} is null`)
      .orderBy(zones.id)
      .limit(1);
    if (!zoneRow) {
      [zoneRow] = await tx
        .insert(zones)
        .values({ name: 'E2E Synthetic Zone', state: 'Uttarakhand', isActive: true })
        .returning({ id: zones.id });
    }

    let [catRow] = await tx
      .select({ id: ticketCategories.id })
      .from(ticketCategories)
      .where(sql`${ticketCategories.parentId} is null and ${ticketCategories.deletedAt} is null`)
      .orderBy(ticketCategories.id)
      .limit(1);
    if (!catRow) {
      [catRow] = await tx
        .insert(ticketCategories)
        .values({ categoryName: 'E2E AV Systems', defaultPriority: 'P2', isActive: true })
        .returning({ id: ticketCategories.id });
    }

    let [subRow] = await tx
      .select({ id: ticketCategories.id })
      .from(ticketCategories)
      .where(sql`${ticketCategories.parentId} = ${catRow!.id} and ${ticketCategories.deletedAt} is null`)
      .orderBy(ticketCategories.id)
      .limit(1);
    if (!subRow) {
      [subRow] = await tx
        .insert(ticketCategories)
        .values({ categoryName: 'E2E Display Systems', parentId: catRow!.id, defaultPriority: 'P2', isActive: true })
        .returning({ id: ticketCategories.id });
    }

    // Clear ONLY previous E2E-tagged synthetic records inside this transaction (FK-safe order).
    await tx.delete(escalationDeliveries).where(like(escalationDeliveries.dedupeKey, 'e2e-%'));
    const oldEscs = await tx
      .select({ id: escalations.id })
      .from(escalations)
      .where(like(escalations.occurrenceKey, 'e2e-%'));
    if (oldEscs.length) {
      const oldEscIds = oldEscs.map((e) => e.id);
      await tx.delete(escalationActions).where(inArray(escalationActions.escalationId, oldEscIds));
      await tx.delete(escalations).where(inArray(escalations.id, oldEscIds));
    }
    const oldRules = await tx
      .select({ id: escalationRules.id })
      .from(escalationRules)
      .where(like(escalationRules.name, '[E2E]%'));
    if (oldRules.length) {
      const oldRuleIds = oldRules.map((r) => r.id);
      await tx.delete(escalationRuleAudit).where(inArray(escalationRuleAudit.ruleId, oldRuleIds));
      await tx.delete(escalationRules).where(inArray(escalationRules.id, oldRuleIds));
    }
    await tx.delete(escalationRuns).where(eq(escalationRuns.triggerSource, 'e2e_synthetic'));
    await tx.delete(serviceCalls).where(like(serviceCalls.callNo, 'SC-E2E-%'));
    await tx.delete(tickets).where(like(tickets.ticketNo, 'WO-E2E-%'));
    await tx.delete(sites).where(like(sites.siteCode, 'S-E2E-%'));
    await tx.delete(contacts).where(like(contacts.contactName, 'E2E Contact%'));
    await tx.delete(customers).where(eq(customers.erpnextId, 'CUST-E2E-HOSPITAL'));

    // Typed Drizzle inserts matching server/src/db/schema.ts exactly
    const [cust] = await tx
      .insert(customers)
      .values({
        customerName: 'E2E Synthetic Hospital',
        erpnextId: 'CUST-E2E-HOSPITAL',
        customerGroup: 'Healthcare',
        status: 'Active',
      })
      .returning({ id: customers.id });

    const [contact] = await tx
      .insert(contacts)
      .values({
        customerId: cust!.id,
        contactName: 'E2E Contact Lead',
        mobile: '9000000001',
        email: 'contact@example.test',
        isPrimary: true,
      })
      .returning({ id: contacts.id });

    const [site] = await tx
      .insert(sites)
      .values({
        customerId: cust!.id,
        siteCode: 'S-E2E-1',
        siteName: 'Main Campus AV Wing',
        address: '12 Synthetic Road',
        city: 'Dehradun',
        state: 'Uttarakhand',
        pincode: '248001',
        zoneId: zoneRow.id,
        status: 'Active',
      })
      .returning({ id: sites.id });

    let [sla] = await tx
      .select({ id: slaPolicies.id })
      .from(slaPolicies)
      .where(sql`${slaPolicies.isDefault} = true and ${slaPolicies.deletedAt} is null`)
      .limit(1);
    if (!sla) {
      [sla] = await tx
        .insert(slaPolicies)
        .values({ policyName: 'E2E Default SLA', isDefault: true, isActive: true })
        .returning({ id: slaPolicies.id });
    }

    const now = new Date();
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);
    const hoursAhead = (h: number) => new Date(now.getTime() + h * 3_600_000);
    const todayIso = now.toISOString().slice(0, 10);

    const [t1] = await tx
      .insert(tickets)
      .values({
        ticketNo: 'WO-E2E-1001',
        source: 'Phone',
        customerId: cust!.id,
        siteId: site!.id,
        contactId: contact!.id,
        categoryId: catRow!.id,
        subcategoryId: subRow!.id,
        subject: 'ICU Display Outage',
        description: 'Critical screen failure in ICU wing.',
        coverage: 'AMC',
        priority: 'P1',
        slaPolicyId: sla!.id,
        responseDueAt: hoursAgo(6),
        resolutionDueAt: hoursAgo(2),
        chargeType: 'Free (AMC)',
        status: 'In Progress',
        createdAt: hoursAgo(8),
        updatedAt: hoursAgo(2),
      })
      .returning({ id: tickets.id });

    const [t2] = await tx
      .insert(tickets)
      .values({
        ticketNo: 'WO-E2E-1002',
        source: 'Email',
        customerId: cust!.id,
        siteId: site!.id,
        contactId: contact!.id,
        categoryId: catRow!.id,
        subcategoryId: subRow!.id,
        subject: 'Boardroom Projector Flicker',
        description: 'Unassigned complaint awaiting engineer.',
        coverage: 'Warranty',
        priority: 'P2',
        slaPolicyId: sla!.id,
        responseDueAt: hoursAgo(1),
        resolutionDueAt: hoursAhead(4),
        chargeType: 'Free (Warranty)',
        status: 'New',
        createdAt: hoursAgo(3),
        updatedAt: hoursAgo(1),
      })
      .returning({ id: tickets.id });

    const [call1] = await tx
      .insert(serviceCalls)
      .values({
        callNo: 'SC-E2E-1001',
        callType: 'Preventive Maintenance',
        customerId: cust!.id,
        siteId: site!.id,
        contactId: contact!.id,
        categoryId: catRow!.id,
        subject: 'Missed Scheduled PM Visit',
        description: 'Synthetic missed visit for escalation verification.',
        priority: 'P2',
        coverage: 'AMC',
        chargeType: 'Free (AMC)',
        status: 'Scheduled',
        scheduledDate: todayIso,
        slotStart: '09:00',
        slotEnd: '11:00',
        coordinatorId: coordId,
        createdBy: adminId,
      })
      .returning({ id: serviceCalls.id });

    // Inactive draft escalation rule
    const [rule1] = await tx
      .insert(escalationRules)
      .values({
        name: '[E2E] P1 Resolution SLA Direct L2',
        description: 'Draft inactive rule for P1 resolution breach.',
        isActive: false,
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
        recipientUserId: directorId,
        channels: ['in_app', 'email'],
        includeExistingOpen: false,
      })
      .returning();

    await tx.insert(escalationRuleAudit).values({
      ruleId: rule1!.id,
      action: 'created',
      actorId: adminId,
      remarks: 'E2E synthetic inactive draft rule created.',
      newValues: { isActive: false },
    });

    // 1. OPEN direct L2 escalation (lifecycle E2E test)
    const [escLifecycle] = await tx
      .insert(escalations)
      .values({
        escalationNo: 'ESC-E2E-1001',
        ruleId: rule1!.id,
        sourceType: 'ticket',
        ticketId: t1!.id,
        customerId: cust!.id,
        triggerType: 'resolution_sla_breached',
        level: 'L2',
        directManagement: true,
        status: 'OPEN',
        reason: 'Resolution SLA breached by 2h for critical ICU display.',
        occurrenceKey: 'e2e-esc-lifecycle-1',
        slaDeadlineAt: hoursAgo(2),
        breachedAt: hoursAgo(2),
        coordinatorUserId: coordId,
        createdAt: hoursAgo(2),
        updatedAt: hoursAgo(2),
      })
      .returning();

    // 2. OPEN escalation (cancel E2E test)
    const [escCancel] = await tx
      .insert(escalations)
      .values({
        escalationNo: 'ESC-E2E-1002',
        ruleId: rule1!.id,
        sourceType: 'ticket',
        ticketId: t2!.id,
        customerId: cust!.id,
        triggerType: 'ticket_unassigned',
        level: 'L1',
        directManagement: false,
        status: 'OPEN',
        reason: 'Ticket unassigned beyond 2h threshold.',
        occurrenceKey: 'e2e-esc-cancel-1',
        breachedAt: hoursAgo(1),
        coordinatorUserId: coordId,
        createdAt: hoursAgo(1),
        updatedAt: hoursAgo(1),
      })
      .returning();

    // 3. IN_PROGRESS service call missed visit escalation
    const [escCall] = await tx
      .insert(escalations)
      .values({
        escalationNo: 'ESC-E2E-1003',
        sourceType: 'service_call',
        serviceCallId: call1!.id,
        customerId: cust!.id,
        triggerType: 'scheduled_visit_missed',
        level: 'L2',
        directManagement: true,
        status: 'IN_PROGRESS',
        reason: 'Scheduled site visit missed by 4h.',
        occurrenceKey: 'e2e-esc-call-1',
        breachedAt: hoursAgo(4),
        acknowledgedAt: hoursAgo(3),
        acknowledgedBy: directorId,
        assignedUserId: coordId,
        coordinatorUserId: coordId,
        createdAt: hoursAgo(4),
        updatedAt: hoursAgo(3),
      })
      .returning();

    // 4. Historical RESOLVED escalation
    await tx.insert(escalations).values({
      escalationNo: 'ESC-E2E-1004',
      ruleId: rule1!.id,
      sourceType: 'ticket',
      ticketId: t1!.id,
      customerId: cust!.id,
      triggerType: 'first_response_sla_breached',
      level: 'L1',
      directManagement: false,
      status: 'RESOLVED',
      reason: 'First response SLA breached prior to initial triage.',
      resolutionNote: 'Customer contacted and engineer dispatched.',
      occurrenceKey: 'e2e-esc-resolved-1',
      breachedAt: hoursAgo(12),
      acknowledgedAt: hoursAgo(11),
      acknowledgedBy: directorId,
      resolvedAt: hoursAgo(9),
      resolvedBy: directorId,
      createdAt: hoursAgo(12),
      updatedAt: hoursAgo(9),
    });

    // 5. Historical CANCELLED escalation
    await tx.insert(escalations).values({
      escalationNo: 'ESC-E2E-1005',
      sourceType: 'ticket',
      ticketId: t2!.id,
      customerId: cust!.id,
      triggerType: 'manual',
      level: 'L2',
      directManagement: true,
      status: 'CANCELLED',
      reason: 'Duplicate manual escalation raised in error.',
      cancelReason: 'Cancelled as duplicate during triage review.',
      occurrenceKey: 'e2e-esc-cancelled-1',
      breachedAt: hoursAgo(10),
      cancelledAt: hoursAgo(9),
      cancelledBy: directorId,
      createdAt: hoursAgo(10),
      updatedAt: hoursAgo(9),
    });

    await tx.insert(escalationActions).values([
      { escalationId: escLifecycle!.id, actionType: 'opened', fromStatus: null, toStatus: 'OPEN', actorId: null, note: 'Synthetic SLA breach opened.' },
      { escalationId: escCancel!.id, actionType: 'opened', fromStatus: null, toStatus: 'OPEN', actorId: null, note: 'Synthetic unassigned escalation opened.' },
      { escalationId: escCall!.id, actionType: 'opened', fromStatus: null, toStatus: 'OPEN', actorId: null, note: 'Synthetic missed visit opened.' },
      { escalationId: escCall!.id, actionType: 'acknowledged', fromStatus: 'OPEN', toStatus: 'ACKNOWLEDGED', actorId: directorId, note: 'Director reviewed missed visit.' },
    ]);

    await tx.insert(escalationDeliveries).values([
      {
        escalationId: escLifecycle!.id,
        recipientUserId: directorId,
        channel: 'in_app',
        dedupeKey: 'e2e-del-sent-1',
        status: 'SENT',
        attempts: 1,
        maxAttempts: 3,
        sentAt: hoursAgo(2),
        payloadSnapshot: { kind: 'opened', sourceRef: 'WO-E2E-1001' },
      },
      {
        escalationId: escLifecycle!.id,
        recipientUserId: directorId,
        channel: 'email',
        dedupeKey: 'e2e-del-ambiguous-1',
        status: 'FAILED',
        attempts: 1,
        maxAttempts: 3,
        lastError: 'AMBIGUOUS: Previous worker started email dispatch before lease expiry; manual review required.',
        payloadSnapshot: { kind: 'opened', sourceRef: 'WO-E2E-1001', dispatchAttemptedAt: hoursAgo(2).toISOString() },
      },
      {
        escalationId: escCancel!.id,
        recipientUserId: coordId,
        channel: 'in_app',
        dedupeKey: 'e2e-del-pending-1',
        status: 'PENDING',
        attempts: 0,
        maxAttempts: 3,
        payloadSnapshot: { kind: 'opened', sourceRef: 'WO-E2E-1002' },
      },
      {
        escalationId: escCall!.id,
        recipientUserId: restrictedId,
        channel: 'in_app',
        dedupeKey: 'e2e-del-skipped-1',
        status: 'SKIPPED',
        attempts: 0,
        maxAttempts: 3,
        lastError: 'Recipient no longer authorized for escalation or source record.',
        payloadSnapshot: { kind: 'opened', sourceRef: 'SC-E2E-1001' },
      },
    ]);

    await tx.insert(escalationRuns).values([
      {
        triggerSource: 'e2e_synthetic',
        status: 'COMPLETED',
        startedAt: hoursAgo(2),
        finishedAt: new Date(hoursAgo(2).getTime() + 1200),
        evaluatedCount: 12,
        openedCount: 2,
        errorSummary: '',
      },
      {
        triggerSource: 'e2e_synthetic',
        status: 'SKIPPED_LOCKED',
        startedAt: hoursAgo(1),
        finishedAt: new Date(hoursAgo(1).getTime() + 50),
        evaluatedCount: 0,
        openedCount: 0,
        errorSummary: 'advisory_lock_held',
      },
      {
        triggerSource: 'e2e_synthetic',
        status: 'FAILED',
        startedAt: hoursAgo(3),
        finishedAt: new Date(hoursAgo(3).getTime() + 500),
        evaluatedCount: 4,
        openedCount: 0,
        errorSummary: 'Simulated partial batch failure (synthetic)',
      },
    ]);

    // Verify synthetic permissions using real loadAccess / can helpers
    const [dirUserRow] = await tx.select().from(users).where(eq(users.id, directorId)).limit(1);
    const [resUserRow] = await tx.select().from(users).where(eq(users.id, restrictedId)).limit(1);
    const dirAccess = await loadAccess(tx as unknown as Db, dirUserRow!);
    const resAccess = await loadAccess(tx as unknown as Db, resUserRow!);
    if (!can(dirAccess, 'Escalation', 'report') || !can(dirAccess, 'Escalation Rule', 'settings')) {
      throw new Error('Synthetic Director permission verification failed.');
    }
    if (can(resAccess, 'Escalation', 'read') || can(resAccess, 'Escalation Rule', 'read')) {
      throw new Error('Synthetic Restricted user unexpectedly has Escalation permissions.');
    }

    return {
      ok: true,
      users: {
        admin: { username: 'e2e_admin', password: passwords.admin, id: adminId },
        director: { username: 'e2e_director', password: passwords.director, id: directorId },
        coord: { username: 'e2e_coord', password: passwords.coord, id: coordId },
        restricted: { username: 'e2e_restricted', password: passwords.restricted, id: restrictedId },
      },
      ids: {
        ticketId: t1!.id,
        serviceCallId: call1!.id,
        lifecycleEscalationId: escLifecycle!.id,
        cancelEscalationId: escCancel!.id,
        callEscalationId: escCall!.id,
        ruleId: rule1!.id,
      },
    };
  });
}

async function runCli() {
  const testUrl = process.env.TEST_DATABASE_URL ?? '';
  if (!testUrl) {
    throw new Error('TEST_DATABASE_URL is required for E2E synthetic fixture seeding.');
  }
  const dbInfo = assertTestDatabase(testUrl);
  const { db, pool }: { db: Db; pool: pg.Pool } = createDatabase(testUrl);
  try {
    const idCheck = await pool.query<{ db: string; usr: string; super: boolean }>(
      `select current_database() as db, current_user as usr, r.rolsuper as super
       from pg_roles r where r.rolname = current_user`,
    );
    const live = idCheck.rows[0];
    if (!live || live.db !== dbInfo.databaseName || live.usr !== dbInfo.roleName || live.super) {
      throw new Error('Live PostgreSQL identity check failed for E2E seeding.');
    }
    await runMigrations(db);
    const result = await seedEscalationE2eFixtures(db);
    console.log(JSON.stringify({ ...result, database: live.db }));
  } finally {
    await pool.end();
  }
}

function formatSafePgError(err: unknown): string {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const e = cur as { code?: string; constraint?: string; table?: string; column?: string; cause?: unknown; message?: string };
    if (typeof e.code === 'string' && /^[0-9A-Z]{5}$/.test(e.code)) {
      return `PG ${e.code} constraint=${e.constraint ?? '-'} table=${e.table ?? '-'} column=${e.column ?? '-'}`;
    }
    cur = e.cause;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/postgres(?:ql)?:\/\/\S+/gi, '[REDACTED_URL]').slice(0, 240);
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  runCli().catch((err) => {
    console.error('E2E seed failed:', formatSafePgError(err));
    process.exit(1);
  });
}
