import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.js';
import { eq } from 'drizzle-orm';
import { docPermissions, roles, userRoles, users } from '../src/db/schema.js';
import { db, loggedIn, pool, testApp } from './helpers.js';

describe('Phase 6 Weekly Recognition — Consent, Revocation, Duplicate Prevention & Privacy', () => {
  let empId = 0;

  beforeEach(async () => {
    await pool.query('truncate employee_improvement_plans, employee_score_audit, employee_recognitions, employee_scorecard_reviews, employee_kpi_templates restart identity cascade');
    const [adminRole] = await db.select().from(roles).where(eq(roles.name, 'Admin')).limit(1);
    const [dir] = await db.insert(users).values({
      username: 'dir.rec',
      fullName: 'Director Rec',
      email: 'dir.rec@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: dir!.id, roleId: adminRole!.id });

    const [ownRole] = await db.insert(roles).values({ name: 'Emp Rec Viewer', isActive: true }).returning();
    await db.insert(docPermissions).values({ roleId: ownRole!.id, doctype: 'Engineer Performance', permlevel: 0, actions: ['read'], onlyIfOwner: true, isEnabled: true });
    const [emp] = await db.insert(users).values({
      username: 'emp.rec',
      fullName: 'Star Engineer',
      email: 'emp.rec@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    empId = emp!.id;
    await db.insert(userRoles).values({ userId: empId, roleId: ownRole!.id });
  });

  it('prevents duplicates, enforces consent before publish, supports revoke, and isolates confidential coaching', async () => {
    const { app } = testApp();
    const admin = await loggedIn(app, 'dir.rec');
    const emp = await loggedIn(app, 'emp.rec');

    // Non-admin cannot nominate
    expect((await emp.post('/api/director/recognition/nominate').send({
      userId: empId,
      awardType: 'Employee of the Week',
      periodLabel: '2027-W01',
    })).status).toBe(403);

    // Admin nominates candidate
    const nom = await admin.post('/api/director/recognition/nominate').send({
      userId: empId,
      awardType: 'Employee of the Week',
      category: 'best_engineer',
      periodLabel: '2027-W01',
      reason: 'Outstanding SLA and customer care',
    });
    expect(nom.status).toBe(201);
    expect(nom.body.status).toBe('candidate');

    // Duplicate award rejected (409)
    const dup = await admin.post('/api/director/recognition/nominate').send({
      userId: empId,
      awardType: 'Employee of the Week',
      category: 'best_engineer',
      periodLabel: '2027-W01',
    });
    expect(dup.status).toBe(409);

    // Cannot publish WITHOUT employee consent (422)
    const noConsent = await admin.post(`/api/director/recognition/${nom.body.id}/approve`).send({
      consentVerified: false,
      publish: true,
    });
    expect(noConsent.status).toBe(422);

    // Publish WITH verified consent
    const pub = await admin.post(`/api/director/recognition/${nom.body.id}/approve`).send({
      consentVerified: true,
      publish: true,
    });
    expect(pub.status).toBe(200);
    expect(pub.body.status).toBe('published');

    // Create confidential coaching plan
    const plan = await admin.post('/api/director/improvement-plans').send({
      userId: empId,
      summary: 'Private documentation coaching',
      reviewDueDate: '2027-01-31',
    });
    expect(plan.status).toBe(201);

    // TV display shows ONLY published positive award — ZERO confidential plans!
    const tv = await emp.get('/api/director/recognition/display');
    expect(tv.status).toBe(200);
    expect(tv.body.awards.length).toBe(1);
    expect(tv.body.awards[0].employeeName).toBe('Star Engineer');
    expect(JSON.stringify(tv.body)).not.toContain('documentation coaching');

    // Revoke removes award from TV display immediately
    const rev = await admin.post(`/api/director/recognition/${nom.body.id}/revoke`).send({
      reason: 'Employee withdrew display consent',
    });
    expect(rev.status).toBe(200);
    expect(rev.body.status).toBe('revoked');

    const ovAdmin = await admin.get('/api/director/recognition');
    expect(ovAdmin.status).toBe(200);
    expect(ovAdmin.body.improvementPlans.length).toBe(1);

    const tvAfter = await emp.get('/api/director/recognition/display');
    expect(tvAfter.body.awards.length).toBe(0);

    // Audit trail recorded nominate + publish + confidential plan + revoke
    const auditCnt = (await pool.query<{ n: number }>(`select count(*)::int as n from employee_score_audit`)).rows[0]!.n;
    expect(auditCnt).toBe(4);
  });
});
