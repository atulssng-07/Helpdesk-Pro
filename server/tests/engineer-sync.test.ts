/**
 * ERPNext Employee → Engineer sync, ERPNext → HelpDesk assignment (off by default), Engineer 360°.
 * Spec tests 1–14 against the fake ERPNext (test database only).
 */
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, loggedIn, makeContact, makeCustomer, makeUser, testApp, testConfig, ZONE } from './helpers.js';

const emp = (id: string, name: string, designation: string, extra: Record<string, unknown> = {}) => ({
  employee_name: name, designation, department: 'Service - DZ', company: 'Dreamzcraft', company_email: `${id.toLowerCase()}@dz.test`, cell_number: '', status: 'Active',
  date_of_joining: '2024-04-01', branch: 'Dehradun', reports_to: 'HR-EMP-0001', user_id: '', image: '', modified: '2026-12-01 10:00:00', ...extra,
});

async function setup() {
  const t = testApp();
  await makeUser('admin', 'test-pass-123', true, 'Admin');
  const admin = await loggedIn(t.app, 'admin');
  const coord = await loggedIn(t.app);
  // Logins that the sync may link (by e-mail = ERPNext User ID)
  const rahulU = await makeUser('rahul', 'test-pass-123', true, 'Engineer');
  const amitU = await makeUser('amit', 'test-pass-123', true, 'Engineer');
  await db.execute(sql`update users set email = 'rahul@dz.test', full_name = 'Rahul Sharma' where id = ${rahulU.id}`);
  await db.execute(sql`update users set email = 'amit@dz.test', full_name = 'Amit Negi' where id = ${amitU.id}`);
  t.erp.state.docs.Employee = {
    'HR-EMP-0001': emp('HR-EMP-0001', 'Nitin Jain', 'Managing Director', { reports_to: '' }),
    'HR-EMP-0010': emp('HR-EMP-0010', 'Rahul Sharma', 'Engineer', { cell_number: '+91 98765 11111', user_id: 'rahul@dz.test' }),
    'HR-EMP-0011': emp('HR-EMP-0011', 'Amit Negi', 'Network Engineer', { cell_number: '9876522222', user_id: 'amit@dz.test', branch: 'Haldwani' }),
    'HR-EMP-0012': emp('HR-EMP-0012', 'Sunil Rawat', 'Field Engineer', { cell_number: '', branch: '' }),
    'HR-EMP-0013': emp('HR-EMP-0013', 'Pooja Bisht', 'Accountant', { cell_number: '9876533333' }),
    'HR-EMP-0014': emp('HR-EMP-0014', 'Old Engineer', 'Engineer', { status: 'Left' }),
  };
  return { ...t, admin, coord, rahulU, amitU };
}

describe('ERPNext Employee → Engineer sync', () => {
  it('preview, initial sync, no duplicates, designation change, disable, new employee, retry (tests 1–9)', async () => {
    const { erp, admin, coord } = await setup();
    await coord.get('/api/erp-employee-sync').expect(403);
    await coord.post('/api/erp-employee-sync/run').expect(403);

    // Check: designations that exist in ERPNext
    const chk = (await admin.get('/api/erp-employee-sync/check').expect(200)).body;
    expect(chk.designations.map((x: { name: string }) => x.name).sort()).toEqual(['Accountant', 'Engineer', 'Field Engineer', 'Managing Director', 'Network Engineer']);

    // Without a default zone, new engineers need attention
    let pv = (await admin.post('/api/erp-employee-sync/preview').expect(200)).body;
    expect(pv.metrics).toMatchObject({ create: 0, attention: 3 });
    await admin.put('/api/erp-employee-sync/settings', { defaultZoneId: 999999 }).expect(422);
    await admin.put('/api/erp-employee-sync/settings', { defaultZoneId: ZONE.dehradun, branchZones: { Haldwani: ZONE.kumaon } }).expect(200);
    await admin.put('/api/erp-employee-sync/settings', { enabled: true }).expect(409); // initial sync first

    // An engineer entered by hand earlier, with the same ERPNext ID (letter case differs)
    const skill = (await coord.post('/api/skills', { name: 'CCTV', category: 'CCTV' }).expect(201)).body;
    const manual = (await coord.post('/api/engineers', { engineerName: 'Rahul S', erpnextEmployeeId: 'hr-emp-0010', mobile: '9000000001', baseZoneId: ZONE.dehradun, status: 'Active', skills: [{ skillId: skill.id, level: 2 }] }).expect(201)).body;

    // 1–4. Preview: Engineer, Network Engineer, Field Engineer only; others excluded
    pv = (await admin.post('/api/erp-employee-sync/preview').expect(200)).body;
    expect(pv.metrics).toMatchObject({ found: 4, eligible: 3, create: 2, update: 1, attention: 0, needsDetails: 1 });
    const byId = (id: string) => pv.items.find((x: { employeeId: string }) => x.employeeId === id);
    expect(byId('HR-EMP-0013')).toBeUndefined(); // Accountant: not read at all
    expect(byId('HR-EMP-0014')).toMatchObject({ op: 'skip' }); // Left
    expect(byId('HR-EMP-0010')).toMatchObject({ op: 'update', engineerId: manual.id }); // linked, not duplicated
    expect(byId('HR-EMP-0012').notes.join(' ')).toMatch(/no mobile.*default zone used/);
    expect(await db.execute(sql`select 1 from engineers where source = 'ERPNext'`).then((r) => r.rows.length)).toBe(0); // preview writes nothing

    const run = (await admin.post('/api/erp-employee-sync/run').expect(200)).body;
    expect(run).toMatchObject({ mode: 'initial', created: 2, updated: 1, failed: 0 });
    const rows = (await db.execute<Record<string, unknown>>(sql`select erpnext_employee_id as id, engineer_name as name, designation, mobile, base_zone_id as zone, status, source, details_pending as pending, user_id, department, reports_to_name as boss, official_email as email from engineers where deleted_at is null order by lower(erpnext_employee_id)`)).rows;
    // 5. Details and the Employee ID mapping
    expect(rows).toEqual([
      expect.objectContaining({ id: 'hr-emp-0010', name: 'Rahul Sharma', designation: 'Engineer', mobile: '9000000001', source: 'ERPNext', pending: false, department: 'Service - DZ', boss: 'Nitin Jain', email: 'hr-emp-0010@dz.test' }),
      expect.objectContaining({ id: 'HR-EMP-0011', name: 'Amit Negi', designation: 'Network Engineer', mobile: '9876522222', zone: String(ZONE.kumaon), pending: false, status: 'Active' }),
      expect.objectContaining({ id: 'HR-EMP-0012', name: 'Sunil Rawat', mobile: '', zone: String(ZONE.dehradun), pending: true }),
    ]);
    // Logins linked by e-mail only; none created
    expect(Number(rows[0]!.user_id)).toBeGreaterThan(0);
    expect(Number(rows[1]!.user_id)).toBeGreaterThan(0);
    expect(rows[2]!.user_id).toBeNull();
    expect((await db.execute(sql`select count(*)::int as n from users`)).rows[0]).toMatchObject({ n: 4 });

    // 6. Running again: updated, never duplicated
    const again = (await admin.post('/api/erp-employee-sync/run').expect(200)).body;
    expect(again).toMatchObject({ mode: 'manual', created: 0, updated: 0, unchanged: 3 });
    expect((await db.execute(sql`select count(*)::int as n from engineers where deleted_at is null`)).rows[0]).toMatchObject({ n: 3 });

    // 7. Designation change in ERPNext → updated; to a non-engineer designation → Left (history kept)
    erp.state.docs.Employee!['HR-EMP-0011']!.designation = 'Field Engineer';
    erp.state.docs.Employee!['HR-EMP-0012']!.designation = 'Store Keeper';
    // 8. Disabled in ERPNext → Left
    erp.state.docs.Employee!['HR-EMP-0010']!.status = 'Left';
    // 9. New eligible employee → picked up automatically
    erp.state.docs.Employee!['HR-EMP-0015'] = emp('HR-EMP-0015', 'Deepak Thapa', 'Engineer', { cell_number: '9876544444', branch: 'Haldwani' });
    await admin.put('/api/erp-employee-sync/settings', { enabled: true }).expect(200);
    const { runEmployeeSync } = await import('../src/erpnext/employee-sync.js');
    const sched = await runEmployeeSync({ db, erp: testConfig().erpnext, fetchFn: erp.fetch }, 'schedule', null);
    expect(sched).toMatchObject({ created: 1, deactivated: 2, updated: 1, attention: 0 });
    const after = Object.fromEntries((await db.execute<Record<string, unknown>>(sql`select erpnext_employee_id as id, status, designation, erp_sync_status as s from engineers where deleted_at is null`)).rows.map((r) => [String(r.id), r]));
    expect(after['HR-EMP-0011']).toMatchObject({ designation: 'Field Engineer', status: 'Active' });
    expect(after['HR-EMP-0012']).toMatchObject({ status: 'Left', s: 'Not an engineer designation' });
    expect(after['hr-emp-0010']).toMatchObject({ status: 'Left', s: 'Left in ERPNext' }); // linked at the initial sync → ERPNext is the master
    expect(after['HR-EMP-0015']).toMatchObject({ status: 'Active' });
    // Becomes an engineer again → Active again
    erp.state.docs.Employee!['HR-EMP-0012']!.designation = 'Engineer';
    await admin.post('/api/erp-employee-sync/run').expect(200);
    expect((await db.execute(sql`select status from engineers where erpnext_employee_id = 'HR-EMP-0012'`)).rows[0]).toMatchObject({ status: 'Active' });

    // Failed record + retry: mobile clash with a hand-entered engineer is caught as a note, so force a failure
    erp.state.docs.Employee!['HR-EMP-0016'] = emp('HR-EMP-0016', 'X'.repeat(10), 'Engineer', { cell_number: '9876555555' });
    await db.execute(sql`create or replace function hdp_test_block() returns trigger language plpgsql as $$ begin if new.erpnext_employee_id = 'HR-EMP-0016' then raise exception 'simulated write failure'; end if; return new; end $$`);
    await db.execute(sql`create trigger hdp_test_block before insert on engineers for each row execute function hdp_test_block()`);
    expect((await admin.post('/api/erp-employee-sync/run').expect(200)).body.failed).toBe(1);
    await db.execute(sql`drop trigger hdp_test_block on engineers`);
    const log = (await admin.get('/api/erp-employee-sync/log?status=failed').expect(200)).body.items;
    expect(log[0]).toMatchObject({ employeeId: 'HR-EMP-0016', canRetry: true });
    const retry = (await admin.post(`/api/erp-employee-sync/log/${log[0].id}/retry`).expect(200)).body;
    expect(retry).toMatchObject({ created: 1, failed: 0 });
    expect((await admin.get('/api/erp-employee-sync').expect(200)).body.counts).toMatchObject({ failedOpen: 0 });
    // Secrets never in the log
    expect(JSON.stringify(log)).not.toMatch(/apiSecret|token /);

    // Engineer form: name / ID / designation stay as ERPNext has them; filling the mobile clears "needs details"
    const sunil = (await db.execute<{ id: number }>(sql`select id from engineers where erpnext_employee_id = 'HR-EMP-0012'`)).rows[0]!;
    const d = (await admin.get(`/api/engineers/${sunil.id}`).expect(200)).body;
    await admin.put(`/api/engineers/${sunil.id}`, { ...d, engineerName: 'Changed', mobile: '9876566666', skills: [{ skillId: skill.id, level: 2 }] }).expect(200);
    expect((await admin.get(`/api/engineers/${sunil.id}`).expect(200)).body).toMatchObject({ engineerName: 'Sunil Rawat', mobile: '9876566666', detailsPending: false });
    // Engineer list: filters and ERPNext columns
    const list = (await admin.get('/api/engineers?source=ERPNext&active=active').expect(200)).body;
    expect(list.items.length).toBe(4); // 0011, 0012, 0015, 0016 (0010 left)
    expect(list.facets.designations).toEqual(expect.arrayContaining(['Engineer', 'Field Engineer']));
  });
});

describe('Engineer 360° and ERPNext assignment sync', () => {
  it('counts from Work Orders "Assigned to" (tests 10–14), assignment from ERPNext only when mapped (Phase 2)', async () => {
    const { erp, admin, coord, rahulU, amitU, app } = await setup();
    await admin.put('/api/erp-employee-sync/settings', { defaultZoneId: ZONE.dehradun }).expect(200);
    await admin.post('/api/erp-employee-sync/run').expect(200);
    const eng = Object.fromEntries((await db.execute<{ id: number; erp: string }>(sql`select id, erpnext_employee_id as erp from engineers`)).rows.map((r) => [r.erp, Number(r.id)]));
    const rahul = eng['HR-EMP-0010']!;
    const amit = eng['HR-EMP-0011']!;
    const sunil = eng['HR-EMP-0012']!;

    const customer = await makeCustomer({ customerName: 'Welham Boys School' });
    const contact = await makeContact(customer.id);
    const site = (await coord.post(`/api/customers/${customer.id}/sites`, { siteName: 'Main', address: 'Rajpur Road', city: 'Dehradun', state: 'Uttarakhand', pincode: '248001', zoneId: ZONE.dehradun }).expect(201)).body;
    const r = (p: string) => ({ priority: p, responseHrs: 2, resolutionHrs: 24, businessHoursOnly: false, includeSaturday: true, escalateL1UserId: coord.user.id, escalateL2UserId: coord.user.id });
    await coord.post('/api/sla-policies', { policyName: 'Std', rules: ['P1', 'P2', 'P3', 'P4'].map(r) }).expect(201);
    const cat = (await coord.post('/api/ticket-categories', { categoryName: 'CCTV', defaultPriority: 'P3' }).expect(201)).body;
    const sub = (await coord.post('/api/ticket-categories', { categoryName: 'No video', parentId: cat.id, defaultPriority: 'P3' }).expect(201)).body;
    const wo = (subject: string) =>
      coord.post('/api/tickets', { source: 'Phone', customerId: customer.id, siteId: site.id, contactId: contact.id, categoryId: cat.id, subcategoryId: sub.id, subject, description: 'x', priority: 'P3', chargeType: 'Visit charge', serviceCharge: 1500, confirmDuplicate: true }).then((x) => { if (x.status !== 201) throw new Error(JSON.stringify(x.body)); return x.body; });
    const assignTo = (ids: number[], agentId: number | null) => coord.post('/api/tickets/bulk-assign', { ids, agentId }).expect(200);

    // 10. Assign → count goes up
    const w1 = await wo('Camera 1 down');
    const w2 = await wo('Camera 2 down');
    const w3 = await wo('NVR beeping');
    await assignTo([w1.id, w2.id, w3.id], rahulU.id);
    let k = (await admin.get(`/api/engineers/${rahul}/360`).expect(200)).body;
    expect(k.kpis).toMatchObject({ assigned: 3, new: 3, completed: 0, created: 0 });
    // 11. Reassign → both dashboards change
    await assignTo([w3.id], amitU.id);
    k = (await admin.get(`/api/engineers/${rahul}/360`).expect(200)).body;
    expect(k.kpis.assigned).toBe(2);
    expect((await admin.get(`/api/engineers/${amit}/360`).expect(200)).body.kpis.assigned).toBe(1);
    // 12. Resolve / close / cancel → completed counts; cancelled not counted as completed
    await coord.post(`/api/tickets/${w1.id}/status`, { status: 'In Progress' }).expect(200);
    await coord.post(`/api/tickets/${w1.id}/status`, { status: 'Resolved', resolutionType: 'Fixed on site', resolutionNotes: 'Replaced adaptor' }).expect(200);
    await coord.post(`/api/tickets/${w2.id}/status`, { status: 'Cancelled', note: 'Duplicate call' }).expect(200);
    k = (await admin.get(`/api/engineers/${rahul}/360`).expect(200)).body;
    expect(k.kpis).toMatchObject({ assigned: 2, resolved: 1, cancelled: 1, completed: 1, completedThisMonth: 1, inProgress: 0 });
    expect(k.metrics.completionPct).toBe(100); // 1 ÷ (2 − 1 cancelled)
    expect(k.kpis.avgResolutionHours).not.toBeNull();
    // 13. Date filters
    const today = new Date().toISOString().slice(0, 10);
    expect((await admin.get(`/api/engineers/${rahul}/360?from=2020-01-01&to=2020-12-31`).expect(200)).body.kpis.assigned).toBe(0);
    expect((await admin.get(`/api/engineers/${rahul}/360?from=${today}`).expect(200)).body.kpis.assigned).toBe(2);
    expect(k.charts.months.at(-1)).toMatchObject({ assigned: 2, completed: 1 });
    // 14. Consistent with the Work Order list, the Engineer list and the history table
    const hist = (await admin.get(`/api/engineers/${rahul}/calls`).expect(200)).body;
    expect(hist.total).toBe(2);
    expect(hist.items.map((x: { ticketNo: string }) => x.ticketNo).sort()).toEqual([w1.ticketNo, w2.ticketNo].sort());
    expect((await admin.get(`/api/engineers/${rahul}/calls?status=Resolved`).expect(200)).body.total).toBe(1);
    const lst = (await admin.get('/api/engineers?source=ERPNext').expect(200)).body.items;
    expect(lst.find((x: { id: number }) => x.id === rahul).calls).toMatchObject({ assigned: 2, completed: 1, closed: 0 });
    const csv = await admin.get(`/api/engineers/${rahul}/calls.csv`).expect(200);
    expect(csv.text).toMatch(/Work Order,Created,Customer/);
    expect(csv.text).toContain(w1.ticketNo);
    const tl = (await admin.get(`/api/engineers/${rahul}/timeline`).expect(200)).body.items.map((x: { activity: string }) => x.activity);
    expect(tl).toEqual(expect.arrayContaining(['Work Order assigned', 'Work started', 'Work completed / resolution submitted']));
    // No login linked → no calls (counted by "Assigned to" only)
    expect((await admin.get(`/api/engineers/${sunil}/360`).expect(200)).body).toMatchObject({ noLogin: true, kpis: { assigned: 0 } });
    // An engineer sees only their own dashboard
    const rahulSession = await loggedIn(app, 'rahul');
    await rahulSession.get(`/api/engineers/${amit}/360`).expect(403);
    await rahulSession.get(`/api/engineers/${rahul}/360`).expect(200);

    // ---- Phase 2: ERPNext → HelpDesk assignment (off by default) ----
    erp.state.docs['Sales Person'] = { 'Amit N': { employee: 'HR-EMP-0011' }, 'No Emp': { employee: '' }, 'Pooja': { employee: 'HR-EMP-0013' } };
    const mv = (name: string, ticketId: number, sp: string, by = 'service.head@dz.test') => ({ docstatus: 0, custom_fsm_work_order_id: String(ticketId), modified: '2026-12-29 10:00:00', modified_by: by, purposes: [{ service_person: sp }], name });
    erp.state.docs['Maintenance Visit'] = {
      'MV-1': mv('MV-1', w1.id, 'Amit N'), // w1 is Resolved → review
      'MV-3': mv('MV-3', w3.id, 'Amit N'), // already Amit → nothing
      'MV-4': mv('MV-4', (await wo('UPS alarm')).id, 'Amit N'), // proposed: Amit
      'MV-5': mv('MV-5', (await wo('Switch down')).id, 'No Emp'), // review: no employee
      'MV-6': mv('MV-6', (await wo('PA hum')).id, 'Pooja'), // review: not an engineer
      'MV-7': mv('MV-7', (await wo('Our own write')).id, 'Amit N', 'hdp-sync@dreamzcraft.test'), // ignored
    };
    const scan = (await admin.post('/api/erp-assignment-sync/scan').expect(200)).body;
    expect(scan).toMatchObject({ scanned: 6, proposed: 1, review: 3, applied: 0 });
    const reviews = (await admin.get('/api/erp-assignment-sync/reviews').expect(200)).body as { id: number; state: string; mvName: string; reason: string }[];
    expect(reviews.map((x) => [x.mvName, x.state]).sort()).toEqual([['MV-1', 'review'], ['MV-4', 'proposed'], ['MV-5', 'review'], ['MV-6', 'review']]);
    expect(reviews.find((x) => x.mvName === 'MV-6')!.reason).toMatch(/not an engineer in HelpDesk Pro/);
    // Nothing was assigned while switched off; an Admin applies one by hand
    const p = reviews.find((x) => x.state === 'proposed')!;
    await admin.post(`/api/erp-assignment-sync/reviews/${reviews.find((x) => x.mvName === 'MV-5')!.id}/apply`).expect(409);
    await admin.post(`/api/erp-assignment-sync/reviews/${p.id}/apply`).expect(200);
    expect((await admin.get(`/api/engineers/${amit}/360`).expect(200)).body.kpis.assigned).toBe(2);
    await coord.post(`/api/erp-assignment-sync/scan`).expect(403);
  });
});
