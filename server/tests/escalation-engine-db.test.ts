import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  escalationActions,
  escalationDeliveries,
  escalationRules,
  escalationRuns,
  escalations,
  tickets,
} from '../src/db/schema.js';
import { evaluateEscalations } from '../src/escalations/engine.service.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, pool, testApp, ZONE } from './helpers.js';

async function seedFixture() {
  const admin = await makeUser('p3_admin', 'test-pass-123', true, 'Admin');
  const director = await makeUser('p3_director', 'test-pass-123', true, 'Director');
  const coord = await makeUser('p3_coord', 'test-pass-123', true, 'Service Coordinator');
  const cust = await makeCustomer({ customerName: 'Phase 3 Customer' });
  const contact = await makeContact(cust.id);
  const site = (
    await pool.query(
      `insert into sites (customer_id, site_code, site_name, address, city, state, pincode, zone_id, status)
       values ($1, 'S-P3-1', 'P3 Site', '10 Test Rd', 'Dehradun', 'Uttarakhand', '248001', $2, 'Active') returning id`,
      [cust.id, ZONE.dehradun],
    )
  ).rows[0];
  const cat = (await pool.query(`insert into ticket_categories (category_name, default_priority) values ('P3Cat', 'P1') returning id`)).rows[0];
  const sub = (await pool.query(`insert into ticket_categories (category_name, parent_id, default_priority) values ('P3Sub', $1, 'P1') returning id`, [cat.id])).rows[0];
  const sla = (await pool.query(`insert into sla_policies (policy_name, is_default, is_active) values ('P3 SLA', true, true) returning id`)).rows[0];
  await pool.query(
    `insert into sla_policy_rules (policy_id, priority, response_hrs, resolution_hrs, business_hours_only, include_saturday, escalate_l1_user_id, escalate_l2_user_id)
     values ($1, 'P1', 1, 2, false, false, $2, $2)`,
    [sla.id, director.id],
  );
  const t = (
    await pool.query(
      `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status, created_at)
       values ('WO-2612-8001', 'Phone', $1, $2, $3, $4, $5, 'Server Down', 'Critical outage', 'AMC', 'P1', $6, now() - interval '2 hour', now() - interval '1 hour', 'Free (AMC)', 'New', now() - interval '3 hour')
       returning id`,
      [cust.id, site.id, contact.id, cat.id, sub.id, sla.id],
    )
  ).rows[0];

  const [rule] = await db
    .insert(escalationRules)
    .values({
      name: 'P3 Direct L2 Resolution Breach',
      isActive: true, // Synthetic test-only active rule in isolated *_test database
      sourceType: 'ticket',
      triggerType: 'resolution_sla_breached',
      targetLevel: 'L2',
      directToManagement: true,
      priority: 'P1',
      thresholdMinutes: 0,
      useBusinessHours: false,
      recipientMode: 'user',
      recipientUserId: director.id,
      channels: ['in_app', 'email'],
      includeExistingOpen: true,
    })
    .returning();

  return { admin, director, coord, cust, ticketId: Number(t.id), ruleId: rule!.id };
}

describe('Escalation Matrix Phase 3 — engine, concurrency, lifecycle & RBAC', () => {
  it('fails closed when engine is disabled and writes zero rows in dry-run mode', async () => {
    await seedFixture();

    const disabled = await evaluateEscalations(db, {
      dryRun: false,
      engineEnabled: false,
      timezone: 'Asia/Kolkata',
    });
    expect(disabled.skipped).toBe(true);
    expect(await db.select().from(escalations)).toHaveLength(0);
    expect(await db.select().from(escalationRuns)).toHaveLength(0);

    const preview = await evaluateEscalations(db, {
      dryRun: true,
      engineEnabled: false,
      timezone: 'Asia/Kolkata',
    });
    expect(preview.dryRun).toBe(true);
    expect(preview.matchedCount).toBe(1);
    expect(preview.createdCount).toBe(0);
    expect(preview.matches[0]?.persisted).toBe(false);
    // Strictly read-only: zero persistent writes across all escalation tables
    expect(await db.select().from(escalations)).toHaveLength(0);
    expect(await db.select().from(escalationActions)).toHaveLength(0);
    expect(await db.select().from(escalationDeliveries)).toHaveLength(0);
    expect(await db.select().from(escalationRuns)).toHaveLength(0);
  });

  it('creates direct L2 escalation idempotently under concurrent evaluation and creates zero Phase 3 delivery jobs', async () => {
    const { director, ticketId } = await seedFixture();
    const fixedNow = new Date();

    const [r1, r2] = await Promise.all([
      evaluateEscalations(db, { dryRun: false, engineEnabled: false, allowInTest: true, env: 'test', timezone: 'Asia/Kolkata', now: fixedNow }),
      evaluateEscalations(db, { dryRun: false, engineEnabled: false, allowInTest: true, env: 'test', timezone: 'Asia/Kolkata', now: fixedNow }),
    ]);
    expect(r1.createdCount + r2.createdCount).toBe(1);
    expect(r1.duplicateCount + r2.duplicateCount).toBe(1);

    const rows = await db.select().from(escalations);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sourceType: 'ticket',
      ticketId,
      serviceCallId: null,
      level: 'L2',
      directManagement: true,
      status: 'OPEN',
    });
    expect((rows[0]!.contextSnapshot as { recipients?: number[] }).recipients).toEqual([director.id]);
    expect(await db.select().from(escalationActions)).toHaveLength(1);
    // Phase 4 transactional outbox: 2 PENDING delivery intents created (in_app + email) for the Director
    const deliveries = await db.select().from(escalationDeliveries);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((d) => d.status === 'PENDING')).toBe(true);
    expect(deliveries.map((d) => d.channel).sort()).toEqual(['email', 'in_app']);
  });

  it('fails safely when configured recipient is inactive', async () => {
    const { director } = await seedFixture();
    await pool.query(`update users set is_active = false where id = $1`, [director.id]);

    const res = await evaluateEscalations(db, {
      dryRun: false,
      engineEnabled: false,
      allowInTest: true,
      env: 'test',
      timezone: 'Asia/Kolkata',
    });
    expect(res.createdCount).toBe(0);
    expect(res.failedCount).toBe(1);
    expect(res.errors[0]?.reason).toMatch(/inactive/i);
    expect(await db.select().from(escalations)).toHaveLength(0);
  });

  it('enforces manual escalation source derivation, separate lifecycle, RBAC denial, and preview endpoint', async () => {
    const { app } = testApp();
    const { admin, coord, cust, ticketId } = await seedFixture();
    const adminAgent = await loggedIn(app, admin.username);
    const coordAgent = await loggedIn(app, coord.username);

    // Non-admin has zero Escalation permissions by default
    expect((await coordAgent.get('/api/escalations')).status).toBe(403);
    expect((await coordAgent.post('/api/escalations/manual', { sourceType: 'ticket', sourceId: ticketId, reason: 'Try bypass' })).status).toBe(403);

    // Read-only preview endpoint
    const prev = await adminAgent.post('/api/escalations/evaluate/preview', {});
    expect(prev.status).toBe(200);
    expect(prev.body.dryRun).toBe(true);
    expect(await db.select().from(escalations)).toHaveLength(0);

    // Manual escalation ignores spoofed customerId and derives real customer from source ticket
    const created = await adminAgent.post('/api/escalations/manual', {
      sourceType: 'ticket',
      sourceId: ticketId,
      customerId: 999999,
      level: 'L2',
      directManagement: true,
      reason: 'Customer CEO called for urgent review',
    });
    expect(created.status).toBe(201);
    expect(created.body.customerId).toBe(cust.id);
    const escId = created.body.id;

    // Acknowledge -> does NOT resolve underlying ticket
    const ack = await adminAgent.post(`/api/escalations/${escId}/acknowledge`, { note: 'Reviewing immediately' });
    expect(ack.status).toBe(200);
    expect(ack.body.status).toBe('ACKNOWLEDGED');
    let [ticketRow] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    expect(ticketRow?.status).toBe('New');

    // Instruction + mark IN_PROGRESS
    const inst = await adminAgent.post(`/api/escalations/${escId}/instructions`, { note: 'Dispatch senior engineer', markInProgress: true });
    expect(inst.status).toBe(200);
    expect(inst.body.escalation.status).toBe('IN_PROGRESS');

    // Resolve escalation -> still does NOT close underlying ticket
    const res = await adminAgent.post(`/api/escalations/${escId}/resolve`, { note: 'Management intervention complete' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('RESOLVED');
    [ticketRow] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    expect(ticketRow?.status).toBe('New');

    // Terminal state rejects invalid transitions (409)
    expect((await adminAgent.post(`/api/escalations/${escId}/cancel`, { reason: 'Should be rejected' })).status).toBe(409);

    // Full append-only action history recorded
    const actions = await adminAgent.get(`/api/escalations/${escId}/actions`);
    expect(actions.status).toBe(200);
    expect(actions.body.map((a: { actionType: string }) => a.actionType)).toEqual([
      'resolved',
      'instruction',
      'acknowledged',
      'manual_created',
    ]);
  });

  it('prevents starvation beyond MAX_BATCH=500 via cursor pagination, enforces manual idempotency, and blocks restricted preview', async () => {
    const { app } = testApp();
    const { admin, coord, ticketId } = await seedFixture();
    const adminAgent = await loggedIn(app, admin.username);
    const coordAgent = await loggedIn(app, coord.username);

    // Grant ONLY Escalation Rule.read to Service Coordinator (no settings / no Escalation.read all)
    const coordRole = (await pool.query(`select id from roles where name = 'Service Coordinator' limit 1`)).rows[0];
    await pool.query(
      `insert into doc_permissions (role_id, doctype, permlevel, actions, only_if_owner, is_enabled)
       values ($1, 'Escalation Rule', 0, array['read'], false, true)`,
      [coordRole.id],
    );
    expect((await coordAgent.post('/api/escalations/evaluate/preview', {})).status).toBe(403);

    // Seed 505 newer non-matching P3 tickets so the original breached P1 ticket sits beyond page 1 (500)
    const base = (await pool.query(`select customer_id, site_id, contact_id, category_id, subcategory_id, sla_policy_id from tickets where id = $1`, [ticketId])).rows[0];
    await pool.query(
      `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status)
       select 'WO-PG-' || lpad(g::text, 4, '0'), 'Phone', $1, $2, $3, $4, $5, 'Filler', 'Non-matching', 'AMC', 'P3', $6, now() + interval '4 hour', now() + interval '8 hour', 'Free (AMC)', 'New'
       from generate_series(1, 505) g`,
      [base.customer_id, base.site_id, base.contact_id, base.category_id, base.subcategory_id, base.sla_policy_id],
    );

    const evalRes = await evaluateEscalations(db, {
      dryRun: false,
      engineEnabled: false,
      allowInTest: true,
      env: 'test',
      timezone: 'Asia/Kolkata',
      batchSize: 200,
      maxPages: 10,
    });
    expect(evalRes.evaluatedCount).toBe(506);
    expect(evalRes.createdCount).toBe(1);
    expect(evalRes.hasMore).toBe(false);

    // Manual escalation idempotency under double-submit / retry
    const [m1, m2] = await Promise.all([
      adminAgent.post('/api/escalations/manual', {
        sourceType: 'ticket',
        sourceId: ticketId,
        level: 'L2',
        directManagement: true,
        reason: 'Timeout retry test',
        idempotencyKey: 'retry-key-001',
      }),
      adminAgent.post('/api/escalations/manual', {
        sourceType: 'ticket',
        sourceId: ticketId,
        level: 'L2',
        directManagement: true,
        reason: 'Timeout retry test',
        idempotencyKey: 'retry-key-001',
      }),
    ]);
    expect(m1.status).toBe(201);
    expect(m2.status).toBe(201);
    expect(m1.body.id).toBe(m2.body.id);

    const distinct = await adminAgent.post('/api/escalations/manual', {
      sourceType: 'ticket',
      sourceId: ticketId,
      level: 'L2',
      directManagement: true,
      reason: 'Second distinct incident',
      idempotencyKey: 'retry-key-002',
    });
    expect(distinct.status).toBe(201);
    expect(distinct.body.id).not.toBe(m1.body.id);
  });
});
