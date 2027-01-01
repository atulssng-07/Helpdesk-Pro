import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.js';
import { eq } from 'drizzle-orm';
import { docPermissions, roles, userRoles, users } from '../src/db/schema.js';
import { ZONE, db, loggedIn, pool, testApp } from './helpers.js';

describe('Director Operational Command Centre — DB & API Integration', () => {
  beforeEach(async () => {
    // Create Admin (Director) user
    const [adminRole] = await db.select().from(roles).where(eq(roles.name, 'Admin')).limit(1);
    const [dirUser] = await db.insert(users).values({
      username: 'director.test',
      fullName: 'Director Test',
      email: 'director.test@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: dirUser!.id, roleId: adminRole!.id });

    // Create restricted own-scope user (NO company-wide Ticket:report)
    const [engRole] = await db.insert(roles).values({ name: 'Restricted Viewer', isActive: true }).returning();
    await db.insert(docPermissions).values({ roleId: engRole!.id, doctype: 'Ticket', permlevel: 0, actions: ['read', 'report'], onlyIfOwner: true, isEnabled: true });
    const [ownUser] = await db.insert(users).values({
      username: 'eng.restricted',
      fullName: 'Restricted User',
      email: 'eng.restricted@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: ownUser!.id, roleId: engRole!.id });

    // Seed operational fixtures
    const c1 = (await pool.query<{ id: number }>(`insert into customers (customer_name, erpnext_id, status) values ('Test Corp', 'TC-001', 'Active') returning id`)).rows[0]!.id;
    const s1 = (await pool.query<{ id: number }>(`insert into sites (site_code, customer_id, site_name, address, city, state, pincode, zone_id) values ('TS-1', $1, 'HQ', 'Rajpur Rd', 'Dehradun', 'Uttarakhand', '248001', $2) returning id`, [c1, ZONE.dehradun])).rows[0]!.id;
    const ct1 = (await pool.query<{ id: number }>(`insert into contacts (customer_id, contact_name, mobile, is_primary) values ($1, 'Contact One', '9800000002', true) returning id`, [c1])).rows[0]!.id;
    const cat1 = (await pool.query<{ id: number }>(`insert into ticket_categories (category_name, default_priority) values ('Networking', 'P3') returning id`)).rows[0]!.id;
    const slaId = (await pool.query<{ id: number }>(`insert into sla_policies (policy_name, is_default) values ('Test SLA', true) returning id`)).rows[0]!.id;
    await pool.query(`insert into engineers (engineer_name, erpnext_employee_id, mobile, department, branch, base_zone_id, user_id, status) values ('Eng One', 'EMP-T1', '9800000010', 'Field Service', 'Dehradun', $1, $2, 'Active')`, [ZONE.dehradun, dirUser!.id]);

    // 1 open overdue, 1 resolved within SLA with rating 5
    await pool.query(`
      insert into tickets (ticket_no, customer_id, site_id, contact_id, category_id, subcategory_id, sla_policy_id, agent_id, created_by, subject, description, priority, status, source, coverage, charge_type, created_at, updated_at, response_due_at, resolution_due_at)
      values ('WO-T-1', $1, $2, $5, $3, $3, $6, $4, $4, 'Open overdue', 'desc', 'P1', 'New', 'Phone', 'AMC', 'AMC Covered', now(), now(), now() - interval '2 hours', now() - interval '1 hour');
    `, [c1, s1, cat1, dirUser!.id, ct1, slaId]);
    await pool.query(`
      insert into tickets (ticket_no, customer_id, site_id, contact_id, category_id, subcategory_id, sla_policy_id, agent_id, created_by, subject, description, priority, status, source, coverage, charge_type, created_at, updated_at, response_due_at, resolution_due_at, resolved_at, feedback_rating, feedback_at)
      values ('WO-T-2', $1, $2, $5, $3, $3, $6, $4, $4, 'Resolved ok', 'desc', 'P2', 'Resolved', 'Phone', 'AMC', 'AMC Covered', now(), now(), now() + interval '1 hour', now() + interval '5 hours', now(), 5, now());
    `, [c1, s1, cat1, dirUser!.id, ct1, slaId]);

    // 1 Runo T-1 call, 1 Lystloc attendance, 1 AMC, 1 Hierarchy V2 L3 escalation
    await pool.query(`
      insert into runo_call_logs (external_call_id, source_date, process_name, runo_user_id, phone_number, normalized_phone, contact_match_status, started_at, duration_seconds, direction)
      values ('RUNO-T-1', current_date, 'all', 'ru1', '9800000001', '9800000001', 'matched', now(), 120, 'incoming');
    `);
    await pool.query(`
      insert into lystloc_attendance (emp_id, emp_name, day, status, worked_min) values ('L1', 'Eng One', current_date, 'Present', 300);
    `);
    await pool.query(`
      insert into amc_contracts (contract_no, customer_id, contract_type, start_date, end_date, contract_value, categories, pm_visits_per_year, renewal_alert_days, is_draft)
      values ('AMC-T-1', $1, 'Comprehensive', current_date - 10, current_date + 20, 50000, array['Networking'], 4, 30, false);
    `, [c1]);
    const tId = (await pool.query<{ id: number }>(`select id from tickets where ticket_no = 'WO-T-1'`)).rows[0]!.id;
    await pool.query(`
      insert into escalations (escalation_no, source_type, ticket_id, customer_id, assigned_user_id, trigger_type, level, direct_management, status, reason, occurrence_key, breached_at, context_snapshot)
      values ('ESC-T-1', 'ticket', $1, $2, $3, 'critical_complaint', 'L2', true, 'OPEN', 'Test L3', 'occ-t-1', now(), '{"hierarchyV2":{"version":2,"currentLevel":3}}'::jsonb);
    `, [tId, c1, dirUser!.id]);
  });

  it('reconciles KPIs, filters, graph series, and financial-pending states for authorized Director', async () => {
    const { app, erp } = testApp();
    erp.state.calls.length = 0;
    const agent = await loggedIn(app, 'director.test');
    const filtersRes = await agent.get('/api/director/filters');
    expect(filtersRes.status).toBe(200);
    expect(filtersRes.body.departments).toContain('Field Service');
    expect(filtersRes.body.branches).toContain('Dehradun');

    const t0 = performance.now();
    const res = await agent.get('/api/director/overview?preset=this_month');
    const elapsedMs = Math.round(performance.now() - t0);
    console.log(`[BENCHMARK] GET /api/director/overview?preset=this_month => ${elapsedMs}ms`);
    expect(res.status).toBe(200);
    expect(res.body.sections.workOrders.available).toBe(true);
    expect(res.body.sections.workOrders.cards.total).toBe(2);
    expect(res.body.sections.workOrders.cards.open).toBe(1);
    expect(res.body.sections.workOrders.cards.overdue).toBe(1);
    expect(res.body.sections.workOrders.cards.resolved).toBe(1);
    expect(res.body.sections.workOrders.cards.slaAchievementPct).toBe(100);
    expect(res.body.sections.customerFeedback.avgRating).toBe(5);
    expect(res.body.sections.runoCalls.isRealTime).toBe(false);
    expect(res.body.sections.runoCalls.summary.incoming).toBe(1);
    expect(res.body.sections.attendance.present).toBe(1);
    expect(res.body.sections.attendance.leaveDataAvailable).toBe(false);
    expect(res.body.sections.escalations.cards.v2L3).toBe(1);
    expect(res.body.sections.amc.expiring30).toBe(1);
    expect(res.body.financialReadiness.authoritativeReportingEnabled).toBe(false);
    expect(res.body.scoringGovernance.employeeWeightsApproved).toBe(false);
    expect(res.body.period.comparisonFrom).toBeTruthy();

    // Verify ZERO external integration calls during dashboard rendering
    expect(erp.state.calls.length).toBe(0);

    // Filter by non-matching department yields 0 tickets
    const filtered = await agent.get('/api/director/overview?preset=this_month&department=NonExistent');
    expect(filtered.status).toBe(200);
    expect(filtered.body.sections.workOrders.cards.total).toBe(0);
  });

  it('denies restricted own-scope user with 403 on Director endpoints', async () => {
    const { app } = testApp();
    const restricted = await loggedIn(app, 'eng.restricted');
    expect((await restricted.get('/api/director/filters')).status).toBe(403);
    expect((await restricted.get('/api/director/overview?preset=this_month')).status).toBe(403);
  });
});
