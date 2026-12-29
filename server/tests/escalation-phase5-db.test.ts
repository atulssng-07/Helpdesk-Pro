import { describe, expect, it } from 'vitest';
import { escalations } from '../src/db/schema.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, pool, testApp, ZONE } from './helpers.js';

describe('Escalation Matrix Phase 5 — dashboard aggregates, unique counts & RBAC', () => {
  it('computes accurate KPI cards, distinguishes unique complaints from occurrences, applies filters, and denies unauthorized users', async () => {
    const { app } = testApp();
    const admin = await makeUser('p5_admin', 'test-pass-123', true, 'Admin');
    const coord = await makeUser('p5_coord', 'test-pass-123', true, 'Service Coordinator');
    const adminAgent = await loggedIn(app, admin.username);
    const coordAgent = await loggedIn(app, coord.username);

    // Unauthorized access denied (zero auto grants)
    expect((await coordAgent.get('/api/escalations/dashboard')).status).toBe(403);

    const cust = await makeCustomer({ customerName: 'Phase 5 Customer' });
    const contact = await makeContact(cust.id);
    const site = (
      await pool.query(
        `insert into sites (customer_id, site_code, site_name, address, city, state, pincode, zone_id, status)
         values ($1, 'S-P5-1', 'P5 Site', '10 Test Rd', 'Dehradun', 'Uttarakhand', '248001', $2, 'Active') returning id`,
        [cust.id, ZONE.dehradun],
      )
    ).rows[0];
    const cat = (await pool.query(`insert into ticket_categories (category_name, default_priority) values ('P5Cat', 'P1') returning id`)).rows[0];
    const sub = (await pool.query(`insert into ticket_categories (category_name, parent_id, default_priority) values ('P5Sub', $1, 'P1') returning id`, [cat.id])).rows[0];
    const sla = (await pool.query(`insert into sla_policies (policy_name, is_default, is_active) values ('P5 SLA', true, true) returning id`)).rows[0];
    await pool.query(
      `insert into sla_policy_rules (policy_id, priority, response_hrs, resolution_hrs, business_hours_only, include_saturday, escalate_l1_user_id, escalate_l2_user_id)
       values ($1, 'P1', 1, 2, false, false, $2, $2)`,
      [sla.id, admin.id],
    );
    const t = (
      await pool.query(
        `insert into tickets (ticket_no, source, customer_id, site_id, contact_id, category_id, subcategory_id, subject, description, coverage, priority, sla_policy_id, response_due_at, resolution_due_at, charge_type, status)
         values ('WO-2612-8501', 'Phone', $1, $2, $3, $4, $5, 'Down', 'Outage', 'AMC', 'P1', $6, now(), now(), 'Free (AMC)', 'New') returning id`,
        [cust.id, site.id, contact.id, cat.id, sub.id, sla.id],
      )
    ).rows[0];
    const ticketId = Number(t.id);

    const breached = new Date(Date.now() - 60 * 60_000);
    const resolved = new Date();

    // Two active escalations on the SAME ticket + one resolved escalation
    await db.insert(escalations).values([
      {
        escalationNo: 'ESC-2612-5001',
        sourceType: 'ticket',
        ticketId,
        customerId: cust.id,
        triggerType: 'resolution_sla_breached',
        level: 'L2',
        directManagement: true,
        status: 'OPEN',
        reason: 'SLA breached',
        occurrenceKey: 'p5-k1',
        breachedAt: breached,
      },
      {
        escalationNo: 'ESC-2612-5002',
        sourceType: 'ticket',
        ticketId,
        customerId: cust.id,
        triggerType: 'ticket_unassigned',
        level: 'L1',
        directManagement: false,
        status: 'IN_PROGRESS',
        reason: 'Unassigned',
        occurrenceKey: 'p5-k2',
        breachedAt: breached,
      },
      {
        escalationNo: 'ESC-2612-5003',
        sourceType: 'ticket',
        ticketId,
        customerId: cust.id,
        triggerType: 'manual',
        level: 'L2',
        directManagement: true,
        status: 'RESOLVED',
        reason: 'Resolved manually',
        occurrenceKey: 'p5-k3',
        breachedAt: breached,
        resolvedAt: resolved,
        resolvedBy: admin.id,
      },
    ]);

    const res = await adminAgent.get('/api/escalations/dashboard');
    expect(res.status).toBe(200);
    expect(res.body.cards).toMatchObject({
      active: 2,
      uniqueActiveComplaints: 1, // same ticketId counted once!
      critical: 1,
      slaBreached: 1,
      pendingAck: 1,
      unassigned: 1,
      missedVisits: 0,
      resolved: 1,
      cancelled: 0,
    });
    expect(res.body.cards.avgResolutionMinutes).toBeGreaterThanOrEqual(59);
    expect(res.body.cards.avgResolutionMinutes).toBeLessThanOrEqual(61);

    // Filter by level=L2 narrows results consistently
    const filtered = await adminAgent.get('/api/escalations/dashboard?level=L2');
    expect(filtered.status).toBe(200);
    expect(filtered.body.cards.active).toBe(1);
    expect(filtered.body.cards.resolved).toBe(1);
  });
});
