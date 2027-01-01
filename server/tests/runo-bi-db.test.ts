import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.js';
import { eq } from 'drizzle-orm';
import { docPermissions, roles, userRoles, users } from '../src/db/schema.js';
import { ZONE, db, loggedIn, pool, testApp } from './helpers.js';

describe('Phase 2 Runo BI — PostgreSQL & API Integration', () => {
  let ticketId = 0;
  let callIds: Record<string, number> = {};

  beforeEach(async () => {
    const [adminRole] = await db.select().from(roles).where(eq(roles.name, 'Admin')).limit(1);
    const [dirUser] = await db.insert(users).values({
      username: 'dir.bi',
      fullName: 'Director BI',
      email: 'dir.bi@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: dirUser!.id, roleId: adminRole!.id });

    // Unauthorized role (no Call Management access)
    const [noCallRole] = await db.insert(roles).values({ name: 'No Call Access', isActive: true }).returning();
    await db.insert(docPermissions).values({ roleId: noCallRole!.id, doctype: 'Ticket', permlevel: 0, actions: ['read'], onlyIfOwner: true, isEnabled: true });
    const [blockedUser] = await db.insert(users).values({
      username: 'blocked.bi',
      fullName: 'Blocked BI',
      email: 'blocked.bi@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: blockedUser!.id, roleId: noCallRole!.id });

    // Own-scope mapped user
    const [ownRole] = await db.insert(roles).values({ name: 'Own Call User', isActive: true }).returning();
    await db.insert(docPermissions).values({ roleId: ownRole!.id, doctype: 'Call Management', permlevel: 0, actions: ['read', 'write'], onlyIfOwner: true, isEnabled: true });
    const [ownUser] = await db.insert(users).values({
      username: 'own.bi',
      fullName: 'Own BI',
      email: 'own.bi@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: ownUser!.id, roleId: ownRole!.id });

    const c1 = (await pool.query<{ id: number }>(`insert into customers (customer_name, erpnext_id, status) values ('Alpha Co', 'AC-1', 'Active') returning id`)).rows[0]!.id;
    const s1 = (await pool.query<{ id: number }>(`insert into sites (site_code, customer_id, site_name, address, city, state, pincode, zone_id) values ('BS-1', $1, 'HQ', 'Rd', 'Dehradun', 'Uttarakhand', '248001', $2) returning id`, [c1, ZONE.dehradun])).rows[0]!.id;
    const ct1 = (await pool.query<{ id: number }>(`insert into contacts (customer_id, contact_name, mobile, is_primary) values ($1, 'Alice', '9800000111', true) returning id`, [c1])).rows[0]!.id;
    const cat1 = (await pool.query<{ id: number }>(`insert into ticket_categories (category_name, default_priority) values ('Net', 'P3') returning id`)).rows[0]!.id;
    const slaId = (await pool.query<{ id: number }>(`insert into sla_policies (policy_name, is_default) values ('SLA BI', true) returning id`)).rows[0]!.id;
    const eng1 = (await pool.query<{ id: number }>(`insert into engineers (engineer_name, erpnext_employee_id, mobile, department, branch, base_zone_id, user_id, status) values ('Eng A', 'E-BI-1', '9800000222', 'Field', 'Dehradun', $1, $2, 'Active') returning id`, [ZONE.dehradun, ownUser!.id])).rows[0]!.id;
    await pool.query(`insert into runo_user_mappings (runo_user_id, engineer_id, user_id, reviewed_at) values ('ru-own', $1, $2, now())`, [eng1, ownUser!.id]);

    ticketId = (await pool.query<{ id: number }>(`
      insert into tickets (ticket_no, customer_id, site_id, contact_id, category_id, subcategory_id, sla_policy_id, agent_id, created_by, subject, description, priority, status, source, coverage, charge_type, created_at, updated_at, response_due_at, resolution_due_at)
      values ('WO-BI-1', $1, $2, $3, $4, $4, $5, $6, $6, 'BI Ticket', 'desc', 'P2', 'New', 'Phone', 'AMC', 'AMC Covered', now(), now(), now() + interval '1 hour', now() + interval '4 hours') returning id
    `, [c1, s1, ct1, cat1, slaId, dirUser!.id])).rows[0]!.id;

    // 6 diverse calls:
    //  c_in1: connected incoming (mapped to ru-own, Alpha Co)
    //  c_in2: repeat connected incoming (same phone, same opportunity_key!)
    //  c_out_unk: outgoing with NULL source_status and 300s duration -> MUST be classified UNKNOWN, NOT connected!
    //  c_missed_cb: missed call with completed callback
    //  c_missed_ovd: missed call overdue
    //  c_ambig: ambiguous unmatched customer on another employee (ru-other)
    const inserted = await pool.query<{ id: number; external_call_id: string }>(`
      insert into runo_call_logs (external_call_id, source_date, process_name, runo_user_id, phone_number, normalized_phone, contact_match_status, started_at, duration_seconds, direction, source_status, customer_id, contact_id, engineer_id)
      values
        ('c_in1', current_date, 'all', 'ru-own', '9800000111', '9800000111', 'matched', now() - interval '3 hours', 120, 'incoming', 'answered', $1, $2, $3),
        ('c_in2', current_date, 'all', 'ru-own', '9800000111', '9800000111', 'matched', now() - interval '2 hours', 180, 'incoming', 'connected', $1, $2, $3),
        ('c_out_unk', current_date, 'all', 'ru-own', '9800000333', '9800000333', 'unmatched', now() - interval '1 hour', 300, 'outgoing', null, null, null, $3),
        ('c_missed_cb', current_date, 'all', 'ru-own', '9800000444', '9800000444', 'unmatched', now() - interval '4 hours', 0, 'missed', 'missed', null, null, $3),
        ('c_missed_ovd', current_date, 'all', 'ru-other', '9800000555', '9800000555', 'unmatched', now() - interval '5 hours', 0, 'missed', 'missed', null, null, null),
        ('c_ambig', current_date, 'all', 'ru-other', '9800000666', '9800000666', 'ambiguous', now() - interval '30 minutes', 60, 'incoming', 'answered', null, null, null)
      returning id, external_call_id
    `, [c1, ct1, eng1]);
    callIds = Object.fromEntries(inserted.rows.map((r) => [r.external_call_id, Number(r.id)]));

    // Seed attributions: two calls sharing one opportunity_key -> MUST deduplicate to 1 qualified enquiry!
    await pool.query(`
      insert into director_call_attributions (call_id, disposition, opportunity_key, is_qualified_enquiry, service_entitlement, billing_status, linked_ticket_id, callback_status, callback_completed_at)
      values
        ($1, 'new_sales_enquiry', 'OPP-001', true, 'chargeable', 'unknown', $5, 'not_required', null),
        ($2, 'quotation_followup', 'OPP-001', true, 'chargeable', 'unknown', $5, 'not_required', null),
        ($3, 'general_followup', null, false, 'amc', 'not_invoiced', null, 'completed', now() - interval '3 hours'),
        ($4, 'service_complaint', null, false, 'warranty', 'unknown', null, 'overdue', null)
    `, [callIds.c_in1, callIds.c_in2, callIds.c_missed_cb, callIds.c_missed_ovd, ticketId]);
  });

  it('reconciles call KPIs, status semantics, opportunity dedupe, callbacks, and zero external calls', async () => {
    const { app, erp } = testApp();
    erp.state.calls.length = 0;
    const agent = await loggedIn(app, 'dir.bi');

    const res = await agent.get('/api/director/call-intelligence?preset=today');
    expect(res.status).toBe(200);
    expect(res.body.isRealTime).toBe(false);
    expect(res.body.kpis.totalCalls).toBe(6);
    expect(res.body.kpis.incoming).toBe(3);
    expect(res.body.kpis.outgoing).toBe(1);
    expect(res.body.kpis.connected).toBe(3); // c_in1, c_in2, c_ambig (NOT c_out_unk!)
    expect(res.body.kpis.missed).toBe(2);
    expect(res.body.kpis.unknown).toBe(1); // c_out_unk (duration 300s NOT inferred as connected)
    expect(res.body.kpis.repeatContacts).toBe(1); // 9800000111 called twice
    expect(res.body.reach.knownCustomerReach).toBe(1);
    expect(res.body.reach.ambiguousCalls).toBe(1);
    expect(res.body.reach.unmatchedUniquePhones).toBe(3);
    expect(res.body.callbacks.missedRequiringCallback).toBe(2);
    expect(res.body.callbacks.completed).toBe(1);
    expect(res.body.callbacks.overdue).toBe(1);
    expect(res.body.callbacks.completionRatePct).toBe(50);

    // Opportunity dedupe: 2 calls linked to OPP-001 = 1 qualified enquiry!
    const funnel = Object.fromEntries(res.body.conversionFunnel.stages.map((s: { key: string; count: number | null }) => [s.key, s.count]));
    expect(funnel.calls).toBe(6);
    expect(funnel.qualified_enquiries).toBe(1);
    expect(funnel.work_orders).toBe(1);
    expect(funnel.sales_orders).toBeNull();
    expect(funnel.invoices).toBeNull();
    expect(funnel.payments).toBeNull();

    // Zero external provider calls
    expect(erp.state.calls.length).toBe(0);

    // Auditable disposition update & history
    const upd = await agent.put(`/api/director/call-intelligence/${callIds.c_out_unk}/attribution`).send({
      disposition: 'amc_enquiry',
      serviceEntitlement: 'amc',
      reason: 'Reviewed call notes',
    });
    expect(upd.status).toBe(200);
    expect(upd.body.disposition).toBe('amc_enquiry');

    const audit = await agent.get(`/api/director/call-intelligence/${callIds.c_out_unk}/audit`);
    expect(audit.status).toBe(200);
    expect(audit.body.items.length).toBe(1);
    expect(audit.body.items[0].action).toBe('created');
  });

  it('enforces dynamic RBAC: blocks unauthorized users and isolates own-scope users', async () => {
    const { app } = testApp();
    const blocked = await loggedIn(app, 'blocked.bi');
    expect((await blocked.get('/api/director/call-intelligence?preset=today')).status).toBe(403);

    const own = await loggedIn(app, 'own.bi');
    const ownRes = await own.get('/api/director/call-intelligence?preset=today');
    expect(ownRes.status).toBe(200);
    expect(ownRes.body.scope).toBe('own');
    expect(ownRes.body.kpis.totalCalls).toBe(4); // only ru-own calls

    // Foreign call classification MUST be 403
    const foreignPatch = await own.put(`/api/director/call-intelligence/${callIds.c_ambig}/attribution`).send({
      disposition: 'other',
      reason: 'Should fail',
    });
    expect(foreignPatch.status).toBe(403);
  });
});
