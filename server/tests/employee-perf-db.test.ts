import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.js';
import { eq } from 'drizzle-orm';
import { docPermissions, roles, userRoles, users } from '../src/db/schema.js';
import { ZONE, db, loggedIn, pool, testApp } from './helpers.js';

describe('Phase 5 Employee Performance — Policy Versioning, Appeals & RBAC', () => {
  let u1Id = 0;

  beforeEach(async () => {
    await pool.query('truncate employee_score_audit, employee_recognitions, employee_scorecard_reviews, employee_kpi_templates restart identity cascade');
    const [adminRole] = await db.select().from(roles).where(eq(roles.name, 'Admin')).limit(1);
    const [dir] = await db.insert(users).values({
      username: 'dir.emp',
      fullName: 'Director Emp',
      email: 'dir.emp@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: dir!.id, roleId: adminRole!.id });

    const [ownRole] = await db.insert(roles).values({ name: 'Own Emp Viewer', isActive: true }).returning();
    await db.insert(docPermissions).values({ roleId: ownRole!.id, doctype: 'Engineer Performance', permlevel: 0, actions: ['read'], onlyIfOwner: true, isEnabled: true });
    const [u1] = await db.insert(users).values({
      username: 'emp.one',
      fullName: 'Emp One',
      email: 'emp.one@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    u1Id = u1!.id;
    await db.insert(userRoles).values({ userId: u1Id, roleId: ownRole!.id });

    await pool.query(`insert into engineers (engineer_name, erpnext_employee_id, mobile, department, branch, base_zone_id, user_id, status) values ('Emp One', 'EP-1', '9800002211', 'Field', 'Dehradun', $1, $2, 'Active')`, [ZONE.dehradun, u1Id]);
  });

  it('creates versioned draft templates, approves with audit log, enforces RBAC, and supports appeals', async () => {
    const { app } = testApp();
    const admin = await loggedIn(app, 'dir.emp');
    const emp = await loggedIn(app, 'emp.one');

    // Non-admin CANNOT create templates
    const badCreate = await emp.post('/api/director/employee-performance/templates').send({
      templateKey: 'engineer_std',
      roleLabel: 'Field Engineer',
      weights: [{ key: 'sla', label: 'SLA', weight: 100, target: 90, higherIsBetter: true }],
    });
    expect(badCreate.status).toBe(403);

    // Invalid weight sum rejected
    const badWeights = await admin.post('/api/director/employee-performance/templates').send({
      templateKey: 'engineer_std',
      roleLabel: 'Field Engineer',
      weights: [{ key: 'sla', label: 'SLA', weight: 60, target: 90, higherIsBetter: true }],
    });
    expect(badWeights.status).toBe(422);

    // Admin creates valid v1 draft
    const t1 = await admin.post('/api/director/employee-performance/templates').send({
      templateKey: 'engineer_std',
      roleLabel: 'Field Engineer',
      minSampleSize: 5,
      weights: [
        { key: 'sla', label: 'SLA', weight: 60, target: 90, higherIsBetter: true },
        { key: 'ftf', label: 'FTF', weight: 40, target: 85, higherIsBetter: true },
      ],
    });
    expect(t1.status).toBe(201);
    expect(t1.body.version).toBe(1);
    expect(t1.body.status).toBe('draft');

    // Admin approves v1
    const appr = await admin.post(`/api/director/employee-performance/templates/${t1.body.id}/approve`).send({ reason: 'Board approved' });
    expect(appr.status).toBe(200);
    expect(appr.body.status).toBe('approved');

    // Seed scorecard review for u1 and test employee appeal
    const rId = (await pool.query<{ id: number }>(`
      insert into employee_scorecard_reviews (user_id, template_id, period_from, period_to, score_status, normalized_score, data_coverage_pct, confidence)
      values ($1, $2, '2026-12-01', '2026-12-31', 'provisional', 88, 60, 'medium') returning id
    `, [u1Id, t1.body.id])).rows[0]!.id;

    const appeal = await emp.post(`/api/director/employee-performance/reviews/${rId}/appeal`).send({
      note: 'Two tickets were delayed due to customer gate pass.',
    });
    expect(appeal.status).toBe(200);
    expect(appeal.body.reviewStatus).toBe('appealed');

    // Audit trail captured create + approve + appeal
    const audits = (await pool.query<{ n: number }>(`select count(*)::int as n from employee_score_audit`)).rows[0]!.n;
    expect(audits).toBe(3);

    // Overview works for both Director (all) and employee (own)
    const dirOv = await admin.get('/api/director/employee-performance?preset=last_month');
    expect(dirOv.status).toBe(200);
    expect(dirOv.body.governance.noPublicNegativeRanking).toBe(true);
    expect(dirOv.body.identityReconciliation.linkedEngineers).toBe(1);

    const empOv = await emp.get('/api/director/employee-performance?preset=last_month');
    expect(empOv.status).toBe(200);
    expect(empOv.body.scope).toBe('own');
    expect(empOv.body.reviews.length).toBe(1);
  });
});
