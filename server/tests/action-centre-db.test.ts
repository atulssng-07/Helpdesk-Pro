import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/auth.js';
import { eq } from 'drizzle-orm';
import { docPermissions, roles, userRoles, users } from '../src/db/schema.js';
import { db, loggedIn, pool, testApp } from './helpers.js';

describe('Phase 7 Action Centre — Dedupe, Lifecycle, Audit, CSV & RBAC', () => {
  beforeEach(async () => {
    await pool.query('truncate director_action_audit, director_action_items restart identity cascade');
    const [adminRole] = await db.select().from(roles).where(eq(roles.name, 'Admin')).limit(1);
    const [dir] = await db.insert(users).values({
      username: 'dir.act',
      fullName: 'Director Act',
      email: 'dir.act@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: dir!.id, roleId: adminRole!.id });

    const [ownRole] = await db.insert(roles).values({ name: 'Restricted Act', isActive: true }).returning();
    await db.insert(docPermissions).values({ roleId: ownRole!.id, doctype: 'Ticket', permlevel: 0, actions: ['read'], onlyIfOwner: true, isEnabled: true });
    const [emp] = await db.insert(users).values({
      username: 'emp.act',
      fullName: 'Emp Act',
      email: 'emp.act@example.local',
      passwordHash: await hashPassword('test-pass-123'),
      isActive: true,
      accountStatus: 'Active',
    }).returning();
    await db.insert(userRoles).values({ userId: emp!.id, roleId: ownRole!.id });
  });

  it('deduplicates alerts, transitions lifecycle with audit trail, exports CSV, and enforces RBAC', async () => {
    const { app, erp } = testApp();
    erp.state.calls.length = 0;
    const admin = await loggedIn(app, 'dir.act');
    const emp = await loggedIn(app, 'emp.act');

    // Restricted user gets 403
    expect((await emp.get('/api/director/action-centre')).status).toBe(403);
    expect((await emp.post('/api/director/action-centre/items').send({ occurrenceKey: 'k1', title: 'Test', category: 'ops', sourceSystem: 'test' })).status).toBe(403);

    // Admin creates action item
    const created = await admin.post('/api/director/action-centre/items').send({
      occurrenceKey: 'alert:overdue-inv:SINV-001',
      title: 'Follow up overdue invoice SINV-001',
      category: 'collections',
      severity: 'high',
      sourceSystem: 'ERPNext Cache',
      sourceRef: 'SINV-001',
      department: 'Accounts',
      verifiedFinancialImpact: 95000,
      impactKind: 'outstanding_receivable',
      confidence: 'high',
    });
    expect(created.status).toBe(201);

    // Duplicate occurrence_key rejected (409)
    const dup = await admin.post('/api/director/action-centre/items').send({
      occurrenceKey: 'alert:overdue-inv:SINV-001',
      title: 'Duplicate',
      category: 'collections',
      sourceSystem: 'ERPNext Cache',
    });
    expect(dup.status).toBe(409);

    // Full lifecycle: open -> acknowledged -> in_progress -> resolved -> open (reopen)
    const id = created.body.id;
    expect((await admin.post(`/api/director/action-centre/items/${id}/transition`).send({ status: 'acknowledged', note: 'Reviewed' })).status).toBe(200);
    expect((await admin.post(`/api/director/action-centre/items/${id}/transition`).send({ status: 'in_progress', note: 'Calling customer' })).status).toBe(200);
    expect((await admin.post(`/api/director/action-centre/items/${id}/transition`).send({ status: 'resolved', note: 'Payment promised' })).status).toBe(200);
    expect((await admin.post(`/api/director/action-centre/items/${id}/transition`).send({ status: 'open', note: 'Reopened: payment delayed' })).status).toBe(200);

    // Audit trail contains created + 4 transitions = 5 rows
    const auditCnt = (await pool.query<{ n: number }>(`select count(*)::int as n from director_action_audit`)).rows[0]!.n;
    expect(auditCnt).toBe(5);

    // Overview & CSV export work with zero external calls
    const ov = await admin.get('/api/director/action-centre');
    expect(ov.status).toBe(200);
    expect(ov.body.notificationsEnabled).toBe(false);
    expect(ov.body.items.length).toBe(1);
    expect(ov.body.byDepartment.length).toBe(1);

    const csv = await admin.get('/api/director/action-centre/export.csv');
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('SINV-001');
    expect(erp.state.calls.length).toBe(0);
  });
});
