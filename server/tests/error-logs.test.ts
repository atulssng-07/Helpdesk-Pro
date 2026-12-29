/**
 * Error Management — controlled errors in the TEST database only:
 * form mistakes, invalid email, duplicate asset, ERPNext down, mail server refusing,
 * permission denied, background job failing repeatedly, upload refused, database failure,
 * screen errors; grouping, masking, role visibility, workflow, retry, delete, retention.
 */
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { Request } from 'express';
import { captureError, clearErrorSettingsCache, flushErrors, jobFailed, registerSecrets, sanitize } from '../src/errors/capture.js';
import { captureHttp } from '../src/errors/http.js';
import { purgeErrorLogs } from '../src/errors/error-logs.service.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, testApp, ZONE } from './helpers.js';

type Agent = Awaited<ReturnType<typeof loggedIn>>;
async function setup() {
  clearErrorSettingsCache();
  const t = testApp();
  await makeUser('admin', 'test-pass-123', true, 'Admin');
  await makeUser('director', 'test-pass-123', true, 'Director');
  await makeUser('manager', 'test-pass-123', true, 'Manager');
  await makeUser('engineer', 'test-pass-123', true, 'Engineer');
  const admin = await loggedIn(t.app, 'admin');
  const director = await loggedIn(t.app, 'director');
  const manager = await loggedIn(t.app, 'manager');
  const engineer = await loggedIn(t.app, 'engineer');
  const coord = await loggedIn(t.app);
  const customer = await makeCustomer({ customerName: 'Welham Boys School' });
  await makeContact(customer.id, { contactName: 'Mr Rawat', mobile: '9876500001', email: 'rawat@welham.test' });
  const logs = async (who: Agent = admin, q = '') => (await who.get(`/api/error-logs?${q}`).expect(200)).body;
  const notices = async () => (await db.execute<{ user_id: number; title: string; body: string }>(sql`select n.user_id, n.title, n.body from notifications n where n.kind = 'error' order by n.id`)).rows;
  const ids = async () => Object.fromEntries((await db.execute<{ id: number; username: string }>(sql`select id, username from users`)).rows.map((r) => [r.username, Number(r.id)]));
  return { ...t, admin, director, manager, engineer, coord, customer, logs, notices, ids };
}

describe('Error Management', () => {
  it('captures, classifies, groups and masks: form mistakes, invalid email, duplicate asset, permission, upload, mail, ERPNext, job, database, screen', async () => {
    const { admin, coord, engineer, customer, logs, notices, erp, mail } = await setup();

    // 1. Missing mandatory field and 2. invalid email (contact form) → User input, Low, per field, no alerts
    await coord.post(`/api/customers/${customer.id}/contacts`, { contactName: '', mobile: '9876500003', email: 'not-an-email' }).expect(422);
    await coord.post(`/api/customers/${customer.id}/contacts`, { contactName: '', mobile: '9876500004', email: 'still-bad' }).expect(422);
    // 3. Duplicate asset (serial already registered for the brand)
    const site = (await admin.post(`/api/customers/${customer.id}/sites`, { siteName: 'Main', address: 'Rajpur Road', city: 'Dehradun', state: 'Uttarakhand', pincode: '248001', zoneId: ZONE.dehradun }).expect(201)).body;
    const asset = { siteId: site.id, category: 'CCTV', brand: 'Hikvision', modelNo: 'DS-2CD', serialNo: 'SN-1', status: 'Active' };
    await admin.post(`/api/customers/${customer.id}/assets`, asset).expect(201);
    const dup = await admin.post(`/api/customers/${customer.id}/assets`, asset);
    expect([409, 422]).toContain(dup.status);
    // 6. Unauthorized action
    await engineer.post('/api/asset-import/test', { deliveryNote: 'X' }).expect(403);
    // 5. Mail server refusing (Microsoft 365 / SMTP) → Integration
    mail.state.fail = 'Invalid login: 535 Username and Password not accepted';
    await coord.post(`/api/customers/${customer.id}/email`, { from: 'Dreamzcraft Service <service@dreamzcraft.test>', to: ['rawat@welham.test'], subject: 'Hi', html: 'Hello' }).expect(502);
    // 4. ERPNext unreachable during a manual sync → Integration with a safe retry
    erp.state.down = true;
    await admin.post('/api/sync/run', { entity: 'customers' });
    erp.state.down = false;
    // 7. A background job failing again and again → grouped, then escalated to Critical
    await admin.put('/api/error-logs/settings', { escalateAfter: 3 }).expect(200);
    for (let i = 0; i < 4; i++) jobFailed('Lystloc attendance', 'Reports', new Error(`fetch failed: connect ECONNREFUSED 10.0.0.${i}:443`));
    // 9. Database failure (simulated error object; the real database is not touched)
    const fakeReq = { path: '/api/tickets/12', method: 'POST', get: () => '/tickets/12', user: { id: 1 }, access: { roles: ['Admin'] } } as unknown as Request;
    const dbErr = Object.assign(new Error('connection terminated unexpectedly'), { code: '08006' });
    const trace = captureHttp(fakeReq, dbErr, 500);
    expect(trace).toBeTruthy();
    // Screen errors from the browser (rate-limited per user)
    await coord.post('/api/client-errors', { kind: 'render', message: 'Cannot read properties of undefined', page: '/customers/5/assets', component: 'CustomerAssets', stack: 'at x (https://app/assets/index.js:1:2)' }).expect(200);
    await coord.post('/api/client-errors', { kind: 'bogus', message: 'x' }).expect(400);
    // Secrets never stored
    registerSecrets({ erpnext: { apiSecret: 'very-secret-value-123' } });
    captureError({ title: 'Probe', message: 'token abc123:very-secret-value-123 password=hunter2 mail rawat@welham.test phone 9876500001', category: 'System', source: 'Backend', module: 'System' });
    await flushErrors();

    const all = (await logs(admin, 'sort=first')).items as Record<string, unknown>[];
    const find = (pred: (r: Record<string, unknown>) => boolean) => all.find(pred);
    // Form mistakes: per field, grouped (two submissions → one log with 2 occurrences)
    const nameErr = find((r) => r.module === 'Customer Contacts' && r.fieldName === 'contactName');
    expect(nameErr).toMatchObject({ category: 'User input', severity: 'Low', source: 'Backend', occurrences: 2 });
    expect(find((r) => r.module === 'Customer Contacts' && r.fieldName === 'email')).toMatchObject({ category: 'User input' });
    expect(find((r) => r.module === 'Assets' && (r.category === 'User input' || r.category === 'Validation'))).toBeTruthy();
    expect(find((r) => r.category === 'Permission' && r.module === 'Assets')).toMatchObject({ severity: 'Medium' });
    expect(find((r) => r.category === 'Integration' && /mail server did not accept/i.test(String(r.title)))).toMatchObject({ module: 'Communication', severity: 'High', source: 'API' });
    const erpLog = find((r) => /ERPNext customers synchronization/.test(String(r.title)));
    expect(erpLog).toMatchObject({ category: 'Integration', module: 'ERPNext Synchronization', canRetry: true });
    const job = find((r) => r.title === 'Background job failed: Lystloc attendance');
    expect(job).toMatchObject({ occurrences: 4, severity: 'Critical', source: 'Background Job', category: 'Integration' });
    expect(find((r) => r.title === 'Database not reachable')).toMatchObject({ category: 'Database', severity: 'Critical', module: 'Work Orders' });
    expect(find((r) => r.source === 'Frontend')).toMatchObject({ module: 'Assets', severity: 'High' });

    const probe = (await admin.get(`/api/error-logs/${find((r) => r.title === 'Probe')!.id}`).expect(200)).body;
    expect(probe.message).not.toMatch(/very-secret-value-123|hunter2|rawat@welham|9876500001/);
    expect(probe.message).toMatch(/\[secret\]/);
    expect(sanitize('postgres://hdp:pw123@db:5432/x')).toBe('postgres://hdp:[secret]@db:5432/x');

    // Alerts: none for form mistakes; Admins told about integration / critical errors
    const n = await notices();
    expect(n.some((x) => /User input|contactName/.test(x.body))).toBe(false);
    expect(n.some((x) => /Escalated error · Reports/.test(x.title))).toBe(true);
    expect(n.some((x) => /Critical error · Work Orders/.test(x.title))).toBe(true);
    // KPIs
    const sum = (await admin.get('/api/error-logs/summary').expect(200)).body;
    expect(sum.kpis.total).toBe(all.length);
    expect(sum.kpis.critical).toBeGreaterThanOrEqual(2);
    expect(sum.fields.some((f: { k: string }) => f.k === 'contactName (Customer Contacts)')).toBe(true);
  });

  it('role visibility, workflow rules, assignment, escalation, retry, delete, retention', async () => {
    const { admin, director, manager, engineer, coord, logs, notices, ids } = await setup();
    const u = await ids();
    captureError({ title: 'Engineer form mistake', category: 'User input', source: 'Backend', module: 'Work Orders', field: 'workPerformed', userId: u.engineer, role: 'Engineer' });
    captureError({ title: 'Coordinator saw a crash', category: 'System', severity: 'High', source: 'Frontend', module: 'Work Orders', userId: u.coordinator, technical: 'stack line 1' });
    captureError({ title: 'ERPNext down', category: 'Integration', severity: 'Critical', source: 'Background Job', module: 'ERPNext Synchronization', technical: 'at erpnext client' });
    captureError({ title: 'Low thing', category: 'System', severity: 'Low', source: 'Backend', module: 'Settings' });
    await flushErrors();
    const titles = async (who: Agent) => ((await logs(who)).items as { title: string }[]).map((r) => r.title).sort();

    expect(await titles(admin)).toEqual(['Coordinator saw a crash', 'ERPNext down', 'Engineer form mistake', 'Low thing']);
    // Director: Critical and High only
    expect(await titles(director)).toEqual(['Coordinator saw a crash', 'ERPNext down']);
    // Engineer: own errors only; no user names, no technical details
    expect(await titles(engineer)).toEqual(['Engineer form mistake']);
    const crash = ((await logs(admin)).items as { id: number; title: string }[]).find((r) => r.title === 'Coordinator saw a crash')!;
    await engineer.get(`/api/error-logs/${crash.id}`).expect(404);
    const coordView = (await coord.get(`/api/error-logs/${crash.id}`).expect(200)).body;
    expect(coordView.technical).toBe('');
    expect((await admin.get(`/api/error-logs/${crash.id}`).expect(200)).body.technical).toBe('stack line 1');
    // Settings and deletion: Admin only; ordinary users cannot change anything
    await coord.put('/api/error-logs/settings', { enabled: false }).expect(403);
    await director.get('/api/error-logs/settings').expect(403);
    await coord.post(`/api/error-logs/${crash.id}/status`, { status: 'Resolved', note: 'x' }).expect(403);
    await engineer.post('/api/error-logs/1/assign', { userId: u.engineer }).expect(403);

    // Workflow
    const erpId = ((await logs(admin)).items as { id: number; title: string }[]).find((r) => r.title === 'ERPNext down')!.id;
    await admin.post(`/api/error-logs/${erpId}/status`, { status: 'Resolved' }).expect(422); // Critical needs notes
    await admin.post(`/api/error-logs/${erpId}/status`, { status: 'Ignored' }).expect(422); // reason needed
    await admin.post(`/api/error-logs/${erpId}/assign`, { userId: u.manager }).expect(200);
    expect((await notices()).some((x) => x.user_id === u.manager && /assigned to you/.test(x.title))).toBe(true);
    await manager.post(`/api/error-logs/${erpId}/status`, { status: 'Investigating', note: 'Checking the API user' }).expect(200);
    await manager.post(`/api/error-logs/${erpId}/note`, { note: 'API key rotated' }).expect(200);
    await admin.post(`/api/error-logs/${erpId}/retry`).expect(409); // no safe retry on this one
    await admin.del(`/api/error-logs/${erpId}`).expect(409); // open errors are never deleted
    const done = (await manager.post(`/api/error-logs/${erpId}/status`, { status: 'Resolved', note: 'Keys rotated, sync running again' }).expect(200)).body;
    expect(done).toMatchObject({ status: 'Resolved', resolutionNotes: 'Keys rotated, sync running again', resolvedBy: 'Test Coordinator' });
    expect(done.timeline.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['created', 'notified', 'viewed', 'assigned', 'status', 'note']));
    // Same error again after resolving → a new entry (history kept)
    captureError({ title: 'ERPNext down', category: 'Integration', severity: 'Critical', source: 'Background Job', module: 'ERPNext Synchronization' });
    await flushErrors();
    expect(((await logs(admin)).items as { title: string }[]).filter((r) => r.title === 'ERPNext down')).toHaveLength(2);
    // Reopen: blocked while the same error is open again
    await admin.post(`/api/error-logs/${erpId}/status`, { status: 'New' }).expect(409);

    // Escalation by a Director: Critical + Admin told
    const lowId = ((await logs(admin)).items as { id: number; title: string }[]).find((r) => r.title === 'Low thing')!.id;
    await admin.post(`/api/error-logs/${lowId}/escalate`, { reason: 'Seen by customers' }).expect(200);
    expect((await admin.get(`/api/error-logs/${lowId}`).expect(200)).body.severity).toBe('Critical');

    // Safe retry (Delivery Note import not set up → retry fails and is recorded)
    captureError({ title: 'Asset import failed for a Delivery Note', category: 'Integration', source: 'Background Job', module: 'Assets', retry: { kind: 'dn-import', deliveryNote: 'MAT-DN-1' } });
    await flushErrors();
    const dnId = ((await logs(admin)).items as { id: number; title: string }[]).find((r) => /Delivery Note/.test(r.title))!.id;
    const r = (await admin.post(`/api/error-logs/${dnId}/retry`).expect(200)).body;
    expect(r.ok).toBe(false);
    expect(r.detail.timeline.some((e: { action: string; detail: string }) => e.action === 'retry' && /Test one Delivery Note first/.test(e.detail))).toBe(true);
    await manager.post(`/api/error-logs/${dnId}/retry`).expect(403);

    // Admin delete of a closed log: recorded
    await coord.del(`/api/error-logs/${erpId}`).expect(403);
    await admin.del(`/api/error-logs/${erpId}?reason=Duplicate`).expect(204);
    expect((await admin.get('/api/error-logs/deletions').expect(200)).body[0]).toMatchObject({ status: 'Resolved', reason: 'Duplicate' });

    // Retention: closed logs older than the setting are removed and recorded; open ones stay
    await admin.post(`/api/error-logs/${lowId}/status`, { status: 'Ignored', note: 'Not actionable' }).expect(200);
    await db.execute(sql`update error_logs set resolved_at = now() - interval '40 days' where id = ${lowId}`);
    expect(await purgeErrorLogs(db)).toBe(1);
    expect(((await logs(admin)).items as { title: string }[]).some((x) => x.title === 'Low thing')).toBe(false);

    // Pop-up feed: open High/Critical visible to the user
    const al = (await admin.get('/api/error-logs/alerts').expect(200)).body;
    expect(al.items.length).toBeGreaterThan(0);
    expect((await engineer.get('/api/error-logs/alerts').expect(200)).body.items).toEqual([]);
  });

  it('truncates long error fields strictly within varchar limits and persists repeated >300-char Integration 502 errors', async () => {
    clearErrorSettingsCache();
    testApp();
    // Direct boundary check for sanitize() (previously returned max + 1 due to trailing ellipsis)
    expect(sanitize('x'.repeat(400), 300)).toHaveLength(300);
    expect(sanitize('x'.repeat(250), 200)).toHaveLength(200);
    expect(sanitize('x'.repeat(150), 120)).toHaveLength(120);
    expect(sanitize('x'.repeat(90), 60)).toHaveLength(60);
    expect(sanitize('x'.repeat(300), 300)).toHaveLength(300);

    registerSecrets({ lystloc: { apiKey: 'LY-SUPER-SECRET-999' } });
    const longTitle = `Lystloc refused live tracking with api_key=LY-SUPER-SECRET-999: ${'emp_id blank -> Invalid Input; '.repeat(14)}`;
    expect(longTitle.length).toBeGreaterThan(350);

    for (let i = 0; i < 2; i++) {
      captureError({
        title: longTitle,
        message: longTitle,
        category: 'Integration',
        source: 'API',
        module: 'Live Location',
        operation: 'POST /api/lystloc/live/refresh',
        httpStatus: 502,
      });
    }
    await flushErrors();

    const rows = (await db.execute<{ title: string; message: string; category: string; severity: string; module: string; occurrences: number }>(
      sql`select title, message, category, severity, module, occurrences from error_logs where operation = 'POST /api/lystloc/live/refresh'`,
    )).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.title.length).toBeLessThanOrEqual(300);
    expect(rows[0]!.title).not.toContain('LY-SUPER-SECRET-999');
    expect(rows[0]!.message).not.toContain('LY-SUPER-SECRET-999');
    expect(rows[0]!).toMatchObject({
      category: 'Integration',
      severity: 'High',
      module: 'Live Location',
      occurrences: 2,
    });
  });
});
