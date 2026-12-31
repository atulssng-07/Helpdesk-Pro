import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { escalationDeliveries, escalationRuleAudit, escalationRules, escalations, tickets } from '../src/db/schema.js';
import { buildDeliveryDedupeKey, buildOccurrenceKey } from '../src/escalations/identity.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, pool, testApp, ZONE } from './helpers.js';

async function seedSite(customerId: number, siteCode: string, siteName: string) {
  const res = await pool.query(
    `insert into sites (customer_id, site_code, site_name, address, city, state, pincode, zone_id, status)
     values ($1, $2, $3, '12 Test Road', 'Dehradun', 'Uttarakhand', '248001', $4, 'Active')
     returning id`,
    [customerId, siteCode, siteName, ZONE.dehradun],
  );
  return Number(res.rows[0].id);
}

async function seedCategoryPair(parentName: string, childName: string) {
  const cat = await pool.query(
    `insert into ticket_categories (category_name, default_priority) values ($1, 'P2') returning id`,
    [parentName],
  );
  const sub = await pool.query(
    `insert into ticket_categories (category_name, parent_id, default_priority) values ($1, $2, 'P2') returning id`,
    [childName, cat.rows[0].id],
  );
  return { categoryId: Number(cat.rows[0].id), subcategoryId: Number(sub.rows[0].id) };
}

async function seedDefaultSla(escalateUserId: number) {
  const sla = await pool.query(
    `insert into sla_policies (policy_name, is_default, is_active) values ('Default', true, true) returning id`,
  );
  const policyId = Number(sla.rows[0].id);
  for (const p of ['P1', 'P2', 'P3', 'P4']) {
    await pool.query(
      `insert into sla_policy_rules (policy_id, priority, response_hrs, resolution_hrs, business_hours_only, include_saturday, escalate_l1_user_id, escalate_l2_user_id)
       values ($1, $2, 1, 4, false, false, $3, $3)`,
      [policyId, p, escalateUserId],
    );
  }
  return policyId;
}

describe('Escalation Matrix Phase 2 — database, RBAC, rules & assignment tracking', () => {

  it('applies migration 0051 cleanly, creates all 6 tables, preserves Runo tables, and grants zero auto permissions', async () => {
    const migrations = await pool.query('select count(*)::int as count from drizzle.__drizzle_migrations');
    expect(migrations.rows[0]?.count).toBe(56);

    const runo = await pool.query(`select tablename from pg_tables where schemaname = 'public' and tablename like 'runo_%' order by tablename`);
    expect(runo.rows).toHaveLength(10);

    const escTables = await pool.query(`select tablename from pg_tables where schemaname = 'public' and tablename like 'escalation%' order by tablename`);
    expect(escTables.rows.map((r: { tablename: string }) => r.tablename)).toEqual([
      'escalation_actions',
      'escalation_deliveries',
      'escalation_rule_audit',
      'escalation_rules',
      'escalation_runs',
      'escalations',
    ]);

    const grants = await pool.query(`select count(*)::int as count from doc_permissions where doctype in ('Escalation', 'Escalation Rule')`);
    expect(grants.rows[0]?.count).toBe(0);

    const assignedCol = await pool.query(`select is_nullable from information_schema.columns where table_schema = 'public' and table_name = 'tickets' and column_name = 'assigned_at'`);
    expect(assignedCol.rows[0]?.is_nullable).toBe('YES');
  });

  it('enforces exactly-one-source, status, level, occurrence_key uniqueness, and delivery deduplication', async () => {
    const cust = await makeCustomer();
    const user = await makeUser('esc_owner', 'test-pass-123', true, 'Admin');
    const siteId = await seedSite(cust.id, 'S-ESC1', 'Main Site');
    const contact = await makeContact(cust.id);
    const { categoryId, subcategoryId } = await seedCategoryPair('HVAC', 'Cooling');
    const slaPolicyId = await seedDefaultSla(user.id);
    const t = await pool.query(
      `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status)
       values ('WO-2612-9001', 'Phone', $1, $2, $3, $4, $5, 'Test', 'Desc', 'AMC', 'P1', $6, now() + interval '1 hour', now() + interval '4 hour', 'Free (AMC)', 'New') returning id`,
      [cust.id, siteId, contact.id, categoryId, subcategoryId, slaPolicyId],
    );
    const ticketId = Number(t.rows[0].id);

    // Reject missing source
    await expect(
      pool.query(
        `insert into escalations (escalation_no, source_type, customer_id, trigger_type, level, reason, occurrence_key)
         values ('ESC-2612-0001', 'ticket', $1, 'manual', 'L2', 'Test', 'k-bad-1')`,
        [cust.id],
      ),
    ).rejects.toThrow();

    // Reject invalid status
    await expect(
      pool.query(
        `insert into escalations (escalation_no, source_type, ticket_id, customer_id, trigger_type, level, status, reason, occurrence_key)
         values ('ESC-2612-0002', 'ticket', $1, $2, 'manual', 'L2', 'INVALID', 'Test', 'k-bad-2')`,
        [ticketId, cust.id],
      ),
    ).rejects.toThrow();

    // Reject invalid level
    await expect(
      pool.query(
        `insert into escalations (escalation_no, source_type, ticket_id, customer_id, trigger_type, level, status, reason, occurrence_key)
         values ('ESC-2612-0002B', 'ticket', $1, $2, 'manual', 'L9', 'OPEN', 'Test', 'k-bad-3')`,
        [ticketId, cust.id],
      ),
    ).rejects.toThrow();

    // Valid escalation inserted and resolved
    const occKey = buildOccurrenceKey({
      ruleId: null,
      sourceType: 'ticket',
      sourceId: ticketId,
      triggerType: 'manual',
      cycleToken: 'cycle-1',
    });
    const [inserted] = await db
      .insert(escalations)
      .values({
        escalationNo: 'ESC-2612-0003',
        sourceType: 'ticket',
        ticketId,
        customerId: cust.id,
        triggerType: 'manual',
        level: 'L2',
        directManagement: true,
        status: 'RESOLVED',
        reason: 'Management review',
        occurrenceKey: occKey,
        resolvedBy: user.id,
        resolvedAt: new Date(),
      })
      .returning();

    // Duplicate occurrence key MUST be rejected even when prior row is RESOLVED
    await expect(
      db.insert(escalations).values({
        escalationNo: 'ESC-2612-0004',
        sourceType: 'ticket',
        ticketId,
        customerId: cust.id,
        triggerType: 'manual',
        level: 'L2',
        directManagement: true,
        status: 'OPEN',
        reason: 'Duplicate attempt',
        occurrenceKey: occKey,
      }),
    ).rejects.toThrow();

    // Notification delivery deduplication + invalid channel rejection
    const dedupeKey = buildDeliveryDedupeKey({
      escalationId: inserted!.id,
      recipientUserId: user.id,
      channel: 'in_app',
      kind: 'opened',
      sequence: 0,
    });
    await db.insert(escalationDeliveries).values({
      escalationId: inserted!.id,
      recipientUserId: user.id,
      channel: 'in_app',
      dedupeKey,
      status: 'PENDING',
    });
    await expect(
      db.insert(escalationDeliveries).values({
        escalationId: inserted!.id,
        recipientUserId: user.id,
        channel: 'in_app',
        dedupeKey,
        status: 'PENDING',
      }),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `insert into escalation_deliveries (escalation_id, recipient_user_id, channel, dedupe_key)
         values ($1, $2, 'whatsapp', 'bad-ch-key')`,
        [inserted!.id, user.id],
      ),
    ).rejects.toThrow();
  });

  it('validates rule APIs (422), blocks activation (409), records transactional audit, rolls back on failure, and denies unauthorized users (403)', async () => {
    const { app } = testApp();
    const admin = await makeUser('esc_admin', 'test-pass-123', true, 'Admin');
    const coordinator = await makeUser('esc_coord', 'test-pass-123', true, 'Service Coordinator');
    const adminAgent = await loggedIn(app, admin.username);
    const nonAdminAgent = await loggedIn(app, coordinator.username);

    // Non-admin has zero grants on Escalation Rule
    const denied = await nonAdminAgent.get('/api/escalation-rules');
    expect(denied.status).toBe(403);

    // Reject unsupported whatsapp channel (repo validation contract: HTTP 422)
    const badChannel = await adminAgent.post('/api/escalation-rules', {
      name: 'Bad Channel Rule',
      sourceType: 'ticket',
      triggerType: 'resolution_sla_breached',
      targetLevel: 'L2',
      directToManagement: true,
      recipientMode: 'user',
      recipientUserId: admin.id,
      channels: ['whatsapp'],
    });
    expect(badChannel.status).toBe(422);
    expect(badChannel.body.fields?.channels).toMatch(/unsupported/i);

    // Reject invalid recipient reference (HTTP 422)
    const badRecipient = await adminAgent.post('/api/escalation-rules', {
      name: 'Bad Recipient Rule',
      sourceType: 'ticket',
      triggerType: 'resolution_sla_breached',
      targetLevel: 'L2',
      directToManagement: true,
      recipientMode: 'user',
      recipientUserId: 999999,
      channels: ['in_app'],
    });
    expect(badRecipient.status).toBe(422);
    expect(badRecipient.body.fields?.recipientUserId).toMatch(/active recipient/i);

    // Reject active creation (HTTP 422)
    const badActive = await adminAgent.post('/api/escalation-rules', {
      name: 'Active Rule Attempt',
      isActive: true,
      sourceType: 'ticket',
      triggerType: 'resolution_sla_breached',
      targetLevel: 'L2',
      directToManagement: true,
      recipientMode: 'user',
      recipientUserId: admin.id,
      channels: ['in_app'],
    });
    expect(badActive.status).toBe(422);
    expect(badActive.body.fields?.isActive).toMatch(/inactive/i);

    // Confirm none of the invalid rules were persisted
    const afterInvalid = await db.select().from(escalationRules);
    expect(afterInvalid).toHaveLength(0);

    // Valid inactive rule creation
    const created = await adminAgent.post('/api/escalation-rules', {
      name: 'P1 Resolution Breach Direct L2',
      sourceType: 'ticket',
      triggerType: 'resolution_sla_breached',
      targetLevel: 'L2',
      directToManagement: true,
      priority: 'P1',
      thresholdMinutes: 0,
      reminderIntervalMinutes: 30,
      maxReminders: 3,
      recipientMode: 'user',
      recipientUserId: admin.id,
      channels: ['in_app', 'email'],
      remarks: 'Initial draft',
    });
    expect(created.status).toBe(201);
    expect(created.body.isActive).toBe(false);

    // Update blocks activation (409 Conflict)
    const activate = await adminAgent.put(`/api/escalation-rules/${created.body.id}`, {
      ...created.body,
      isActive: true,
    });
    expect(activate.status).toBe(409);

    // Valid update records audit row
    const updated = await adminAgent.put(`/api/escalation-rules/${created.body.id}`, {
      name: 'P1 Resolution Breach Direct L2',
      sourceType: 'ticket',
      triggerType: 'resolution_sla_breached',
      targetLevel: 'L2',
      directToManagement: true,
      priority: 'P1',
      thresholdMinutes: 15,
      reminderIntervalMinutes: 30,
      maxReminders: 4,
      recipientMode: 'user',
      recipientUserId: admin.id,
      channels: ['in_app', 'email'],
      remarks: 'Increased grace period',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.thresholdMinutes).toBe(15);

    const auditRes = await adminAgent.get(`/api/escalation-rules/${created.body.id}/audit`);
    expect(auditRes.status).toBe(200);
    expect(auditRes.body).toHaveLength(2);
    expect(auditRes.body[0].action).toBe('updated');
    expect(auditRes.body[1].action).toBe('created');

    // Verify transactional rollback when audit insert fails
    await expect(
      db.transaction(async (tx) => {
        const [temp] = await tx
          .insert(escalationRules)
          .values({
            name: 'Rollback Test Rule',
            sourceType: 'ticket',
            triggerType: 'resolution_sla_breached',
            targetLevel: 'L2',
            directToManagement: true,
            recipientMode: 'user',
            recipientUserId: admin.id,
          })
          .returning();
        await tx.insert(escalationRuleAudit).values({
          ruleId: temp!.id + 99999, // FK violation forces rollback
          action: 'created',
          actorId: admin.id,
        });
      }),
    ).rejects.toThrow();
    const rolledBack = await db.select().from(escalationRules).where(eq(escalationRules.name, 'Rollback Test Rule'));
    expect(rolledBack).toHaveLength(0);

    // Sanity check direct DB rows
    const [ruleRow] = await db.select().from(escalationRules).where(eq(escalationRules.id, created.body.id));
    expect(ruleRow?.isActive).toBe(false);
    const auditRows = await db.select().from(escalationRuleAudit).where(eq(escalationRuleAudit.ruleId, created.body.id));
    expect(auditRows).toHaveLength(2);
  });

  it('keeps historical tickets.assigned_at null and tracks assign/reassign/unassign without resetting on unrelated edits', async () => {
    const { app } = testApp();
    const admin = await makeUser('assign_admin', 'test-pass-123', true, 'Admin');
    const eng1 = await makeUser('assign_eng1', 'test-pass-123', true, 'Engineer');
    const eng2 = await makeUser('assign_eng2', 'test-pass-123', true, 'Engineer');
    const agent = await loggedIn(app, admin.username);

    const cust = await makeCustomer();
    const siteId = await seedSite(cust.id, 'S-A1', 'Site A');
    const contact = await makeContact(cust.id);
    const { categoryId, subcategoryId } = await seedCategoryPair('Display', 'LED');
    await seedDefaultSla(admin.id);

    // Create unassigned -> assignedAt is null
    const basePayload = {
      source: 'Phone',
      customerId: cust.id,
      siteId,
      contactId: contact.id,
      categoryId,
      subcategoryId,
      subject: 'Screen flicker',
      description: 'Intermittent display issue',
      priority: 'P2',
      coverage: 'Chargeable',
      chargeType: 'Visit charge',
      serviceCharge: 500,
      agentId: null,
    };
    const t1 = await agent.post('/api/tickets', basePayload);
    expect(t1.status).toBe(201);
    let [row] = await db.select().from(tickets).where(eq(tickets.id, t1.body.id));
    expect(row?.assignedAt).toBeNull();

    // Assign eng1 -> assignedAt populated
    const u1 = await agent.put(`/api/tickets/${t1.body.id}`, { ...basePayload, agentId: eng1.id });
    expect(u1.status).toBe(200);
    [row] = await db.select().from(tickets).where(eq(tickets.id, t1.body.id));
    expect(row?.assignedAt).toBeInstanceOf(Date);
    const firstAssignedAt = row!.assignedAt!.getTime();

    // Unrelated edit -> assignedAt unchanged
    const u2 = await agent.put(`/api/tickets/${t1.body.id}`, { ...basePayload, agentId: eng1.id, subject: 'Screen flicker updated' });
    expect(u2.status).toBe(200);
    [row] = await db.select().from(tickets).where(eq(tickets.id, t1.body.id));
    expect(row!.assignedAt!.getTime()).toBe(firstAssignedAt);

    // Reassign eng2 -> assignedAt updated
    await new Promise((r) => setTimeout(r, 15));
    const u3 = await agent.put(`/api/tickets/${t1.body.id}`, { ...basePayload, agentId: eng2.id, subject: 'Screen flicker updated' });
    expect(u3.status).toBe(200);
    [row] = await db.select().from(tickets).where(eq(tickets.id, t1.body.id));
    expect(row!.assignedAt!.getTime()).toBeGreaterThan(firstAssignedAt);

    // Clear assignment -> assignedAt null
    const u4 = await agent.put(`/api/tickets/${t1.body.id}`, { ...basePayload, agentId: null, subject: 'Screen flicker updated' });
    expect(u4.status).toBe(200);
    [row] = await db.select().from(tickets).where(eq(tickets.id, t1.body.id));
    expect(row?.assignedAt).toBeNull();
  });
});
