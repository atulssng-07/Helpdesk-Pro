/**
 * Isolated synthetic E2E seeder for Escalation Hierarchy V2 Director Dashboard & Detail verification.
 *
 * Safety invariants:
 *  - Strictly refuses any database other than `helpdesk_escalation_v2_test`.
 *  - Matches exact Drizzle schema columns & unique constraints (zero schema relaxation).
 *  - Transactional & idempotent: safe to re-run after partial failures without deleting unrelated data.
 *  - Delivers Director in-app notifications through the REAL `processDeliveryOutbox()` worker
 *    (with external email disabled) rather than manually inserting notification rows.
 */
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { createDatabase, runMigrations } from '../src/db/client.js';
import {
  contacts,
  customers,
  docPermissions,
  escalationDeliveries,
  escalationRules,
  escalations,
  notifications,
  roles,
  sites,
  slaPolicies,
  ticketCategories,
  tickets,
  userRoles,
  users,
  zones,
} from '../src/db/schema.js';
import { advanceEscalationHierarchyV2, initHierarchyV2 } from '../src/escalations/hierarchy-v2.service.js';
import { processDeliveryOutbox } from '../src/escalations/notifications.service.js';

const randPass = () => `V2-${crypto.randomBytes(10).toString('base64url')}!9`;

async function main() {
  const dbUrl = process.env.TEST_DATABASE_URL ?? '';
  if (!dbUrl) throw new Error('TEST_DATABASE_URL is required.');
  const { db, pool } = createDatabase(dbUrl);
  try {
    await runMigrations(db);
    const idCheck = await pool.query<{ db: string; usr: string }>('select current_database() as db, current_user as usr');
    const actualDb = idCheck.rows[0]?.db ?? '';
    if (actualDb !== 'helpdesk_escalation_v2_test') {
      throw new Error(`Refusing to seed unexpected database: ${actualDb}`);
    }

    const dirPass = randPass();
    const mgrPass = randPass();
    const coordPass = randPass();

    const ids = await db.transaction(async (tx) => {
      const [dirRole] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, 'Director')).limit(1);
      const [mgrRole] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, 'Manager')).limit(1);
      const [coordRole] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.name, 'Service Coordinator')).limit(1);
      if (!dirRole || !mgrRole || !coordRole) {
        throw new Error('Expected roles Director / Manager / Service Coordinator not found.');
      }

      await tx
        .insert(docPermissions)
        .values([
          { roleId: dirRole.id, doctype: 'Escalation', permlevel: 0, actions: ['read', 'report', 'write', 'approve', 'close'], onlyIfOwner: false, isEnabled: true },
          { roleId: dirRole.id, doctype: 'Ticket', permlevel: 0, actions: ['read'], onlyIfOwner: false, isEnabled: true },
        ])
        .onConflictDoNothing({ target: [docPermissions.roleId, docPermissions.doctype, docPermissions.permlevel] });

      async function upsertUser(username: string, fullName: string, email: string, password: string, roleId: number) {
        const passwordHash = await bcrypt.hash(password, 10);
        const [found] = await tx.select({ id: users.id }).from(users).where(eq(users.username, username)).limit(1);
        let id: number;
        if (found) {
          await tx
            .update(users)
            .set({ fullName, email, passwordHash, isActive: true, updatedAt: new Date() })
            .where(eq(users.id, found.id));
          id = found.id;
        } else {
          const [created] = await tx
            .insert(users)
            .values({ username, fullName, email, passwordHash, isActive: true })
            .returning({ id: users.id });
          id = created!.id;
        }
        await tx.delete(userRoles).where(eq(userRoles.userId, id));
        await tx.insert(userRoles).values({ userId: id, roleId });
        return id;
      }

      const dirId = await upsertUser('v2_e2e_director', 'Director E2E', 'v2_dir@example.test', dirPass, dirRole.id);
      const mgrId = await upsertUser('v2_e2e_manager', 'Manager E2E', 'v2_mgr@example.test', mgrPass, mgrRole.id);
      const coordId = await upsertUser('v2_e2e_coord', 'Coordinator E2E', 'v2_coord@example.test', coordPass, coordRole.id);

      const [zone] = await tx.select({ id: zones.id }).from(zones).limit(1);
      if (!zone) throw new Error('No zone found in DB.');

      // 1. Customer (erpnext_id is NOT NULL & UNIQUE)
      const [cust] = await tx
        .insert(customers)
        .values({
          customerName: 'V2 E2E Customer',
          erpnextId: 'SYNTH-V2-E2E-CUST',
          customerGroup: 'Enterprise',
          status: 'Active',
        })
        .onConflictDoUpdate({
          target: customers.erpnextId,
          set: { customerName: 'V2 E2E Customer', status: 'Active' },
        })
        .returning({ id: customers.id });

      // 2. Contact (actual columns: contact_name, mobile, erpnext_id)
      const [existingContact] = await tx
        .select({ id: contacts.id })
        .from(contacts)
        .where(and(eq(contacts.customerId, cust!.id), eq(contacts.erpnextId, 'SYNTH-V2-E2E-CONTACT')))
        .limit(1);
      const contactId = existingContact
        ? existingContact.id
        : (
            await tx
              .insert(contacts)
              .values({
                customerId: cust!.id,
                contactName: 'V2 E2E Contact',
                mobile: '9000000001',
                erpnextId: 'SYNTH-V2-E2E-CONTACT',
                isPrimary: false,
              })
              .returning({ id: contacts.id })
          )[0]!.id;

      // 3. Site (unique site_code)
      const [site] = await tx
        .insert(sites)
        .values({
          customerId: cust!.id,
          siteCode: 'S-V2-E2E',
          siteName: 'V2 E2E Site',
          address: '1 Demo Rd',
          city: 'Dehradun',
          state: 'Uttarakhand',
          pincode: '248001',
          zoneId: zone.id,
          status: 'Active',
        })
        .onConflictDoUpdate({
          target: sites.siteCode,
          set: { siteName: 'V2 E2E Site', status: 'Active' },
        })
        .returning({ id: sites.id });

      // 4. Ticket Category & Subcategory (unique on coalesce(parent_id, 0), lower(category_name))
      const [existingCat] = await tx
        .select({ id: ticketCategories.id })
        .from(ticketCategories)
        .where(and(isNull(ticketCategories.parentId), sql`lower(${ticketCategories.categoryName}) = 'v2e2ecat'`, isNull(ticketCategories.deletedAt)))
        .limit(1);
      const catId = existingCat
        ? existingCat.id
        : (
            await tx
              .insert(ticketCategories)
              .values({ categoryName: 'V2E2ECat', defaultPriority: 'P1' })
              .returning({ id: ticketCategories.id })
          )[0]!.id;

      const [existingSub] = await tx
        .select({ id: ticketCategories.id })
        .from(ticketCategories)
        .where(and(eq(ticketCategories.parentId, catId), sql`lower(${ticketCategories.categoryName}) = 'v2e2esub'`, isNull(ticketCategories.deletedAt)))
        .limit(1);
      const subId = existingSub
        ? existingSub.id
        : (
            await tx
              .insert(ticketCategories)
              .values({ categoryName: 'V2E2ESub', parentId: catId, defaultPriority: 'P1' })
              .returning({ id: ticketCategories.id })
          )[0]!.id;

      // 5. SLA Policy (respect partial unique index sla_policies_one_default)
      const [existingSla] = await tx
        .select({ id: slaPolicies.id })
        .from(slaPolicies)
        .where(and(sql`lower(${slaPolicies.policyName}) = 'v2 e2e sla'`, isNull(slaPolicies.deletedAt)))
        .limit(1);
      const slaId = existingSla
        ? existingSla.id
        : (
            await tx
              .insert(slaPolicies)
              .values({ policyName: 'V2 E2E SLA', isDefault: false, isActive: true })
              .returning({ id: slaPolicies.id })
          )[0]!.id;

      // 6. Escalation Rule (idempotent by name)
      const [existingRule] = await tx
        .select({ id: escalationRules.id })
        .from(escalationRules)
        .where(and(eq(escalationRules.name, 'V2 E2E Rule'), isNull(escalationRules.deletedAt)))
        .limit(1);
      const ruleId = existingRule
        ? existingRule.id
        : (
            await tx
              .insert(escalationRules)
              .values({
                name: 'V2 E2E Rule',
                isActive: true,
                sourceType: 'ticket',
                triggerType: 'resolution_sla_breached',
                targetLevel: 'L1',
                directToManagement: false,
                priority: 'P1',
                thresholdMinutes: 0,
                useBusinessHours: false,
                reminderIntervalMinutes: 30,
                maxReminders: 2,
                recipientMode: 'user',
                recipientUserId: coordId,
                channels: ['in_app'],
                includeExistingOpen: true,
              })
              .returning({ id: escalationRules.id })
          )[0]!.id;

      // 7. Tickets & Escalations (idempotent by ticket_no / occurrence_key)
      const upsertEsc = async (suffix: string, breachedAt: Date) => {
        const ticketNo = `WO-V2-${suffix}`;
        const [existingTicket] = await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.ticketNo, ticketNo)).limit(1);
        const ticketId = existingTicket
          ? existingTicket.id
          : (
              await tx
                .insert(tickets)
                .values({
                  ticketNo,
                  source: 'Phone',
                  customerId: cust!.id,
                  siteId: site!.id,
                  contactId,
                  categoryId: catId,
                  subcategoryId: subId,
                  subject: `Hierarchy V2 Level ${suffix}`,
                  description: 'V2 E2E Complaint',
                  coverage: 'AMC',
                  priority: 'P1',
                  slaPolicyId: slaId,
                  responseDueAt: new Date(breachedAt.getTime() - 2 * 3600_000),
                  resolutionDueAt: new Date(breachedAt.getTime() - 3600_000),
                  chargeType: 'Free (AMC)',
                  status: 'New',
                })
                .returning({ id: tickets.id })
            )[0]!.id;

        const occKey = `v2-e2e-${suffix}`;
        const [existingEsc] = await tx
          .select({ id: escalations.id })
          .from(escalations)
          .where(eq(escalations.occurrenceKey, occKey))
          .limit(1);
        if (existingEsc) {
          return existingEsc.id;
        }
        const [createdEsc] = await tx
          .insert(escalations)
          .values({
            escalationNo: `ESC-V2E-${suffix}`,
            ruleId,
            sourceType: 'ticket',
            ticketId,
            customerId: cust!.id,
            assignedUserId: coordId,
            coordinatorUserId: coordId,
            triggerType: 'resolution_sla_breached',
            level: 'L1',
            directManagement: false,
            status: 'OPEN',
            reason: `Synthetic Hierarchy V2 complaint ${suffix}`,
            occurrenceKey: occKey,
            breachedAt,
          })
          .returning({ id: escalations.id });
        return createdEsc!.id;
      };

      const l1Id = await upsertEsc('101', new Date('2027-01-04T04:00:00Z'));
      const l2Id = await upsertEsc('102', new Date('2027-01-04T04:00:00Z'));
      const l3Id = await upsertEsc('103', new Date('2027-01-04T04:00:00Z'));

      return { dirId, mgrId, coordId, l1Id, l2Id, l3Id };
    });

    // Initialize & advance Hierarchy V2 state (each call is transactional & idempotent)
    const ensureV2Init = async (escId: number, now: Date) => {
      const [row] = await db.select({ snap: escalations.contextSnapshot }).from(escalations).where(eq(escalations.id, escId)).limit(1);
      const v2 = (row?.snap as { hierarchyV2?: { version?: number } } | null)?.hierarchyV2;
      if (v2?.version !== 2) {
        await initHierarchyV2(db, {
          escalationId: escId,
          coordinatorUserId: ids.coordId,
          managerUserId: ids.mgrId,
          directorUserIds: [ids.dirId],
          channels: ['in_app'],
          now,
        });
      }
    };

    await ensureV2Init(ids.l1Id, new Date('2027-01-04T04:00:00Z'));
    await ensureV2Init(ids.l2Id, new Date('2027-01-04T04:00:00Z'));
    await advanceEscalationHierarchyV2(db, ids.l2Id, { now: new Date('2027-01-05T04:05:00Z') });
    await ensureV2Init(ids.l3Id, new Date('2027-01-04T04:00:00Z'));
    await advanceEscalationHierarchyV2(db, ids.l3Id, { now: new Date('2027-01-06T04:05:00Z') });

    // Deliver Director in-app notifications through the REAL outbox worker (external email disabled).
    const outbox = await processDeliveryOutbox(db, pool, {
      workerEnabled: true,
      inAppEnabled: true,
      externalEnabled: false,
      batchSize: 50,
      now: new Date('2027-01-06T04:10:00Z'),
    });

    const deliveredCount = await db
      .select({ id: notifications.id })
      .from(notifications)
      .where(eq(notifications.userId, ids.dirId));
    const pendingCount = await db
      .select({ id: escalationDeliveries.id })
      .from(escalationDeliveries)
      .where(and(eq(escalationDeliveries.recipientUserId, ids.dirId), eq(escalationDeliveries.status, 'PENDING')));

    console.log(JSON.stringify({
      ok: true,
      database: actualDb,
      directorUser: 'v2_e2e_director',
      directorPass: dirPass,
      managerUser: 'v2_e2e_manager',
      managerPass: mgrPass,
      coordinatorUser: 'v2_e2e_coord',
      coordinatorPass: coordPass,
      escalationIds: { l1Id: ids.l1Id, l2Id: ids.l2Id, l3Id: ids.l3Id },
      outbox: { sent: outbox.sent, suppressed: outbox.suppressed, pendingAfter: pendingCount.length, directorNotifications: deliveredCount.length },
    }));
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
