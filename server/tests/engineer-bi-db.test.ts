import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.js';
import { eq } from 'drizzle-orm';
import { docPermissions, roles, userRoles, users } from '../src/db/schema.js';
import { ZONE, db, loggedIn, pool, testApp } from './helpers.js';

describe('Phase 4 Engineer BI — PostgreSQL Reconciliation & RBAC', () => {
  beforeEach(async () => {
    await pool.query('truncate erp_payment_allocations, erp_financial_documents, director_financial_targets, director_financial_audit restart identity cascade');
    const [adminRole] = await db.select().from(roles).where(eq(roles.name, 'Admin')).limit(1);
    const [dir] = await db.insert(users).values({
      username: 'dir.eng',
      fullName: 'Director Eng',
      email: 'dir.eng@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: dir!.id, roleId: adminRole!.id });

    const [ownRole] = await db.insert(roles).values({ name: 'Own Eng Viewer', isActive: true }).returning();
    await db.insert(docPermissions).values({ roleId: ownRole!.id, doctype: 'Engineer Performance', permlevel: 0, actions: ['read'], onlyIfOwner: true, isEnabled: true });
    const [u1] = await db.insert(users).values({
      username: 'eng.own',
      fullName: 'Eng One',
      email: 'eng.own@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: u1!.id, roleId: ownRole!.id });

    const [u2] = await db.insert(users).values({
      username: 'eng.two',
      fullName: 'Eng Two',
      email: 'eng.two@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();

    const c1 = (await pool.query<{ id: number }>(`insert into customers (customer_name, erpnext_id, status) values ('EngCust', 'EC-1', 'Active') returning id`)).rows[0]!.id;
    const s1 = (await pool.query<{ id: number }>(`insert into sites (site_code, customer_id, site_name, address, city, state, pincode, zone_id) values ('ES-1', $1, 'HQ', 'Rd', 'Dehradun', 'Uttarakhand', '248001', $2) returning id`, [c1, ZONE.dehradun])).rows[0]!.id;
    const ct1 = (await pool.query<{ id: number }>(`insert into contacts (customer_id, contact_name, mobile, is_primary) values ($1, 'Ct', '9800001111', true) returning id`, [c1])).rows[0]!.id;
    const cat1 = (await pool.query<{ id: number }>(`insert into ticket_categories (category_name, default_priority) values ('Net', 'P3') returning id`)).rows[0]!.id;
    const slaId = (await pool.query<{ id: number }>(`insert into sla_policies (policy_name, is_default) values ('SLA E', true) returning id`)).rows[0]!.id;

    await pool.query(`insert into engineers (engineer_name, erpnext_employee_id, mobile, department, branch, base_zone_id, user_id, status, max_jobs_per_day) values ('Eng One', 'EE-1', '9800001122', 'Field', 'Dehradun', $1, $2, 'Active', 4)`, [ZONE.dehradun, u1!.id]);
    await pool.query(`insert into engineers (engineer_name, erpnext_employee_id, mobile, department, branch, base_zone_id, user_id, status, max_jobs_per_day) values ('Eng Two', 'EE-2', '9800001133', 'HVAC', 'Delhi', $1, $2, 'Active', 4)`, [ZONE.delhi, u2!.id]);

    // Eng One: 1 resolved on time, 1 On Hold: Customer past due (MUST NOT count in overdueExclBlockers!), 1 repeat ticket
    await pool.query(`
      insert into tickets (ticket_no, customer_id, site_id, contact_id, category_id, subcategory_id, sla_policy_id, agent_id, created_by, subject, description, priority, status, source, coverage, charge_type, created_at, updated_at, response_due_at, resolution_due_at, resolved_at, reopen_count)
      values
        ('WO-E1', $1, $2, $3, $4, $4, $5, $6, $6, 'On time', 'd', 'P2', 'Resolved', 'Phone', 'AMC', 'AMC Covered', now() - interval '2 hours', now(), now() + interval '1 hour', now() + interval '2 hours', now(), 1),
        ('WO-E2', $1, $2, $3, $4, $4, $5, $6, $6, 'External Hold', 'd', 'P2', 'On Hold: Customer', 'Phone', 'Chargeable', 'Chargeable', now() - interval '1 hour', now(), now() - interval '2 hours', now() - interval '1 hour', null, 0),
        ('WO-E3', $1, $2, $3, $4, $4, $5, $7, $7, 'Other Eng', 'd', 'P3', 'New', 'Phone', 'Warranty', 'Warranty', now(), now(), now() - interval '2 hours', now() - interval '1 hour', null, 0)
    `, [c1, s1, ct1, cat1, slaId, u1!.id, u2!.id]);
  });

  it('excludes external blockers, withholds final rankings, reconciles KPIs, and enforces own-scope RBAC', async () => {
    const { app, erp } = testApp();
    erp.state.calls.length = 0;

    const dirAgent = await loggedIn(app, 'dir.eng');
    const res = await dirAgent.get('/api/director/engineer-intelligence?preset=this_month');
    expect(res.status).toBe(200);
    expect(res.body.governance.finalRankingsPublished).toBe(false);
    expect(res.body.governance.leaveDataAvailable).toBe(false);
    expect(res.body.engineers.length).toBe(2);

    const eng1 = res.body.engineers.find((e: { name: string }) => e.name === 'Eng One');
    expect(eng1.externalHold).toBe(1);
    expect(eng1.overdueExclBlockers).toBe(0); // external hold excluded from penalty!
    expect(eng1.reopened).toBe(1);
    expect(eng1.repeatComplaints).toBeGreaterThanOrEqual(1); // same site+category within 30d
    expect(eng1.fairSlaPct).toBe(100);
    expect(eng1.confidence).toBe('medium'); // no GPS -> medium, never penalized
    expect(erp.state.calls.length).toBe(0);

    // Own-scope engineer sees ONLY themselves and never company-wide revenue
    const ownAgent = await loggedIn(app, 'eng.own');
    const ownRes = await ownAgent.get('/api/director/engineer-intelligence?preset=this_month');
    expect(ownRes.status).toBe(200);
    expect(ownRes.body.scope).toBe('own');
    expect(ownRes.body.engineers.length).toBe(1);
    expect(ownRes.body.engineers[0].name).toBe('Eng One');
    expect(ownRes.body.totals.verifiedServiceRevenue).toBeNull();
  });
});
