/**
 * HelpDesk Pro → ERPNext Maintenance Visit sync using ONLY the three existing custom fields
 * (custom_fsm_work_order_id / _no / _status): read-only Check ERPNext, explicit status mapping,
 * the one-work-order test, create / update / submit, no duplicates (ID, number, Zoho FSM ID),
 * serial validation, conflicts kept for review, ERPNext down + retry, initial sync preview,
 * permissions. Nothing else is ever created in ERPNext.
 */
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, loggedIn, makeContact, makeCustomer, makeUser, testApp, ZONE } from './helpers.js';

const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const MV = 'Maintenance Visit';
const ON_HOLD = { 'On Hold: Customer': 'On Hold', 'On Hold: Material': 'On Hold' };
const COMPANY = 'Dreamzcraft Infomatics Pvt. Ltd.';

async function setup() {
  const { app, erp } = testApp();
  await makeUser('admin', 'test-pass-123', true, 'Admin');
  const admin = await loggedIn(app, 'admin');
  const coord = await loggedIn(app); // Service Coordinator: Sync Log read only
  const customer = await makeCustomer({ customerName: 'ABC School' });
  erp.state.docs.Customer = { [customer.erpnextId!]: { customer_name: 'ABC School' } };
  erp.state.customers.push({ name: customer.erpnextId!, customer_name: 'ABC School', disabled: 0 });
  const contact = await makeContact(customer.id, { contactName: 'Rakesh Kumar', mobile: '9876500001' });
  const site = (await admin.post(`/api/customers/${customer.id}/sites`, { siteName: 'Main Campus', address: 'Rajpur Road', city: 'Dehradun', state: 'Uttarakhand', pincode: '248001', zoneId: ZONE.dehradun }).expect(201)).body;
  const r = (p: string) => ({ priority: p, responseHrs: 2, resolutionHrs: 24, businessHoursOnly: false, includeSaturday: true, escalateL1UserId: admin.user.id, escalateL2UserId: admin.user.id });
  await admin.post('/api/sla-policies', { policyName: 'Std', rules: ['P1', 'P2', 'P3', 'P4'].map(r) }).expect(201);
  const skill = (await admin.post('/api/skills', { name: 'CCTV', category: 'CCTV' }).expect(201)).body;
  const cat = (await admin.post('/api/ticket-categories', { categoryName: 'CCTV', defaultPriority: 'P3', skillId: skill.id }).expect(201)).body;
  const sub = (await admin.post('/api/ticket-categories', { categoryName: 'Camera offline', parentId: cat.id, defaultPriority: 'P3' }).expect(201)).body;
  const rahul = (await admin.post('/api/engineers', { engineerName: 'Rahul Negi', erpnextEmployeeId: 'HR-EMP-0001', mobile: '9000000001', baseZoneId: ZONE.dehradun, status: 'Active', skills: [{ skillId: skill.id, level: 3 }], maxJobsPerDay: 3, canLead: true }).expect(201)).body;
  erp.state.docs['Sales Person'] = { 'Rahul Negi SP': { employee: 'HR-EMP-0001', enabled: 1, is_group: 0 }, 'Service Team': { employee: '', enabled: 1, is_group: 0 } };
  erp.state.docs.Company = { [COMPANY]: {} };
  erp.state.docs[MV] = {};
  const wo = (extra: Record<string, unknown> = {}) =>
    admin.post('/api/tickets', { source: 'Phone', customerId: customer.id, siteId: site.id, contactId: contact.id, categoryId: cat.id, subcategoryId: sub.id, subject: 'Camera 4 offline', description: 'No video since morning', priority: 'P3', chargeType: 'Visit charge', serviceCharge: 500, confirmDuplicate: true, ...extra });
  /** A work order for another customer (its own site and contact). */
  const woFor = async (cust: { id: number }, subject: string) => {
    const ct = await makeContact(cust.id, { contactName: `Guest ${subject}` });
    const st = (await admin.post(`/api/customers/${cust.id}/sites`, { siteName: `Site ${subject}`, address: 'Road', city: 'Dehradun', state: 'Uttarakhand', pincode: '248001', zoneId: ZONE.dehradun }).expect(201)).body;
    return (await wo({ customerId: cust.id, siteId: st.id, contactId: ct.id, subject }).expect(201)).body;
  };
  const visits = () => Object.entries(erp.state.docs[MV] ?? {}).map(([name, d]) => ({ name, ...d }) as Record<string, unknown>);
  const byWoId = (id: number) => visits().filter((v) => v.custom_fsm_work_order_id === String(id));
  const run = async () => (await admin.post('/api/erp-wo-sync/run').expect(200)).body;
  const info = async (id: number) => (await admin.get(`/api/tickets/${id}/erp-sync`).expect(200)).body;
  const configure = async () => {
    await admin.get('/api/erp-wo-sync/check').expect(200);
    await admin.put('/api/erp-wo-sync/settings', { company: COMPANY, salesPerson: 'Service Team', maintenanceType: 'Breakdown', statusMap: ON_HOLD }).expect(200);
  };
  /** Check, settings, the one-work-order test, switch on. Returns the test work order. */
  const enable = async () => {
    await configure();
    const t = (await wo({ subject: 'TEST — HelpDesk sync' }).expect(201)).body;
    const rep = (await admin.post('/api/erp-wo-sync/test', { workOrder: t.ticketNo }).expect(200)).body;
    expect(rep.passed).toBe(true);
    await admin.put('/api/erp-wo-sync/settings', { enabled: true }).expect(200);
    return t;
  };
  return { app, erp, admin, coord, customer, contact, site, cat, sub, rahul, wo, woFor, visits, byWoId, run, info, configure, enable };
}

describe('ERPNext Maintenance Visit sync — three existing custom fields only', () => {
  it('Check ERPNext reads the fields and creates nothing; the sync stays locked until mapping and test are done', async () => {
    const { erp, admin } = await setup();
    const c = (await admin.get('/api/erp-wo-sync/check').expect(200)).body;
    expect(c.connection.apiUser).toBe('hdp-sync@dreamzcraft.test');
    expect(c.inspection).toMatchObject({ ok: true, problems: [], source: 'doctype' });
    expect(c.inspection.fields.custom_fsm_work_order_id).toMatchObject({ exists: true, fieldtype: 'Data' });
    expect(c.inspection.fields.custom_fsm_work_order_no).toMatchObject({ exists: true, fieldtype: 'Data' });
    expect(c.inspection.fields.custom_fsm_status).toMatchObject({ exists: true, fieldtype: 'Select', allowOnSubmit: true, options: ['', 'New', 'Acknowledged', 'In Progress', 'Visit Required', 'On Hold', 'Resolved', 'Closed', 'Cancelled'] });
    expect(c.inspection.standard.project).toBe(false);
    expect(c.inspection.notes.join(' ')).toMatch(/no Project field/);
    // Exact matches are filled in; the two On Hold statuses are not substituted silently
    expect(c.statusMap).toMatchObject({ New: 'New', Resolved: 'Resolved', Closed: 'Closed', 'On Hold: Customer': '', 'On Hold: Material': '' });
    expect(c.unmapped).toEqual(['On Hold: Customer', 'On Hold: Material']);
    // Nothing written to ERPNext
    expect(erp.writes).toEqual([]);
    expect(erp.state.docs['Custom Field']).toBeUndefined();

    // Locked: unmapped statuses, no company / Sales Person, no test
    const locked = (await admin.put('/api/erp-wo-sync/settings', { enabled: true }).expect(400)).body.error;
    expect(locked).toMatch(/choose an ERPNext status for: On Hold: Customer, On Hold: Material/);
    expect(locked).toMatch(/pass the one-work-order test/);
    // Only real options of custom_fsm_status are accepted
    expect((await admin.put('/api/erp-wo-sync/settings', { statusMap: { 'On Hold: Customer': 'Waiting' } }).expect(422)).body.error).toMatch(/Not an option.*Waiting/);
    await admin.put('/api/erp-wo-sync/settings', { company: COMPANY, salesPerson: 'Service Team', statusMap: ON_HOLD }).expect(200);
    expect((await admin.get('/api/erp-wo-sync').expect(200)).body).toMatchObject({ unmapped: [], readiness: [] });
    expect((await admin.put('/api/erp-wo-sync/settings', { enabled: true }).expect(400)).body.error).toMatch(/^Before switching the sync on: pass the one-work-order test\.$/);

    // A missing or wrong-type field is reported, never created
    erp.state.meta[MV] = erp.state.meta[MV]!.filter((f) => f.fieldname !== 'custom_fsm_status').map((f) => (f.fieldname === 'custom_fsm_work_order_no' ? { ...f, fieldtype: 'Date' } : f));
    const bad = (await admin.get('/api/erp-wo-sync/check').expect(200)).body.inspection;
    expect(bad.ok).toBe(false);
    expect(bad.problems).toEqual(['custom_fsm_status is missing on Maintenance Visit', 'custom_fsm_work_order_no is a Date field (expected Data)']);
    expect((await admin.post('/api/erp-wo-sync/test', { workOrder: 'X' }).expect(400)).body.error).toMatch(/fix in ERPNext: custom_fsm_status is missing/);
    expect(erp.writes).toEqual([]);

    // Status not "Allow on Submit": submitting at Resolved is refused (Closed could never be written)
    erp.state.meta[MV] = [...erp.state.meta[MV]!.map((f) => (f.fieldname === 'custom_fsm_work_order_no' ? { ...f, fieldtype: 'Data' } : f)), { fieldname: 'custom_fsm_status', fieldtype: 'Select', options: '\nNew\nAcknowledged\nIn Progress\nVisit Required\nOn Hold\nResolved\nClosed\nCancelled', allow_on_submit: 0 }];
    expect((await admin.get('/api/erp-wo-sync/check').expect(200)).body.inspection.notes.join(' ')).toMatch(/not "Allow on Submit"/);
    expect((await admin.put('/api/erp-wo-sync/settings', { submitOn: 'resolved' }).expect(422)).body.error).toMatch(/Allow on Submit/);
    await admin.put('/api/erp-wo-sync/settings', { submitOn: 'closed' }).expect(200);

    // Fallback when the DocType definition can't be read: the Custom Field records
    erp.state.forbidden.push('getdoctype');
    erp.state.docs['Custom Field'] = Object.fromEntries(erp.state.meta[MV]!.filter((f) => String(f.fieldname).startsWith('custom_fsm_')).map((f) => [`${MV}-${String(f.fieldname)}`, { dt: MV, ...f }]));
    expect((await admin.get('/api/erp-wo-sync/check').expect(200)).body.inspection).toMatchObject({ ok: true, source: 'custom-field-list' });
  });

  it('one real test, then creates and updates one visit per work order with the three fields; status mapping; submit when Closed; no duplicates', async () => {
    const { erp, admin, rahul, wo, visits, byWoId, run, info, configure } = await setup();
    await configure();
    const test = (await wo({ subject: 'TEST — HelpDesk sync' }).expect(201)).body;
    const rep = (await admin.post('/api/erp-wo-sync/test', { workOrder: test.ticketNo }).expect(200)).body;
    expect(rep.passed).toBe(true);
    expect(rep.steps.map((s: { step: string; ok: boolean }) => `${s.ok ? '✓' : '✗'} ${s.step}`)).toEqual([
      '✓ First sync', '✓ Second sync (same work order again)', '✓ ERPNext custom_fsm_work_order_id', '✓ ERPNext custom_fsm_work_order_no', '✓ ERPNext custom_fsm_status', '✓ ERPNext customer', '✓ Visits carrying this ID',
    ]);
    expect(rep.mvName).toMatch(/^MAT-MVS-/);
    expect(visits()).toHaveLength(1);
    expect(visits()[0]).toMatchObject({ custom_fsm_work_order_id: String(test.id), custom_fsm_work_order_no: test.ticketNo, custom_fsm_status: 'New', company: COMPANY, maintenance_type: 'Breakdown', completion_status: 'Partially Completed', mntc_date: TODAY, docstatus: 0 });
    expect((visits()[0]!.purposes as Record<string, unknown>[])[0]).toMatchObject({ service_person: 'Service Team', description: expect.stringContaining('TEST — HelpDesk sync') });
    // Only the three custom fields — never any other custom field
    const sentKeys = new Set(erp.writes.flatMap((w) => Object.keys(w.body)));
    expect([...sentKeys].filter((k) => k.startsWith('custom_')).sort()).toEqual(['custom_fsm_status', 'custom_fsm_work_order_id', 'custom_fsm_work_order_no']);
    await admin.put('/api/erp-wo-sync/settings', { enabled: true }).expect(200);
    expect(await info(test.id)).toMatchObject({ status: 'synced', mvName: rep.mvName });

    // A new work order → created; the number is kept exactly (TKT-… / WO-…)
    const t = (await wo().expect(201)).body;
    expect(await run()).toMatchObject({ created: 1, failed: 0 });
    expect(byWoId(t.id)).toHaveLength(1);
    expect(byWoId(t.id)[0]).toMatchObject({ custom_fsm_work_order_no: t.ticketNo, custom_fsm_status: 'New' });
    // Nothing changed → nothing sent
    expect((await run()).processed).toBe(0);
    // Updates → the same visit
    await admin.post(`/api/tickets/${t.id}/status`, { status: 'Acknowledged' }).expect(200);
    const call = (await admin.post('/api/calls', { ticketId: t.id, callType: 'Complaint' }).expect(201)).body;
    await admin.put(`/api/calls/${call.id}/schedule`, { scheduledDate: TODAY, slotStart: '10:00', slotEnd: '12:00', leadEngineerId: rahul.id, helperIds: [], skillOverrideReason: 'Only engineer', confirmWarnings: true }).expect(200);
    expect(await run()).toMatchObject({ updated: 1, created: 0 });
    expect(byWoId(t.id)).toHaveLength(1);
    expect(byWoId(t.id)[0]).toMatchObject({ custom_fsm_status: 'Visit Required', mntc_date: TODAY });
    expect((byWoId(t.id)[0]!.purposes as Record<string, unknown>[])[0]).toMatchObject({ service_person: 'Rahul Negi SP', name: expect.any(String) });
    // Explicit mapping: On Hold: Material → On Hold
    await admin.post(`/api/tickets/${t.id}/status`, { status: 'On Hold: Material', reason: 'Waiting for camera' }).expect(200);
    await run();
    expect(byWoId(t.id)[0]).toMatchObject({ custom_fsm_status: 'On Hold' });
    // Resolved: work done from the resolution; stays Draft (submit: never)
    await admin.post(`/api/tickets/${t.id}/status`, { status: 'In Progress' }).expect(200);
    await admin.post(`/api/tickets/${t.id}/status`, { status: 'Resolved', resolutionType: 'Fixed on site', resolutionNotes: 'Replaced the PoE injector' }).expect(200);
    await run();
    expect(byWoId(t.id)[0]).toMatchObject({ custom_fsm_status: 'Resolved', completion_status: 'Fully Completed', docstatus: 0 });
    expect((byWoId(t.id)[0]!.purposes as Record<string, unknown>[])[0]).toMatchObject({ work_done: 'Replaced the PoE injector' });
    // Submit when Closed
    await admin.put('/api/erp-wo-sync/settings', { submitOn: 'closed' }).expect(200);
    await admin.post(`/api/tickets/${t.id}/feedback`, { rating: 5, comment: 'Quick fix' }).expect(200);
    await admin.post(`/api/tickets/${t.id}/status`, { status: 'Closed' }).expect(200);
    expect((await run()).failed).toBe(0);
    expect(byWoId(t.id)[0]).toMatchObject({ docstatus: 1, custom_fsm_status: 'Closed', customer_feedback: 'Quick fix' });
    expect(await info(t.id)).toMatchObject({ status: 'synced', submitted: true });
    expect(byWoId(t.id)).toHaveLength(1);

    // Duplicate guard: a visit already carrying the ID is linked (no second visit)
    const cust = byWoId(t.id)[0]!.customer as string;
    const t2 = (await wo({ subject: 'NVR beeping' }).expect(201)).body;
    erp.state.docs[MV]!['MAT-MVS-2026-09999'] = { customer: cust, custom_fsm_work_order_id: String(t2.id), custom_fsm_work_order_no: t2.ticketNo, docstatus: 0, purposes: [{ name: 'p1', service_person: 'Service Team', work_done: 'x' }] };
    expect(await run()).toMatchObject({ linked: 1, created: 0 });
    expect(byWoId(t2.id)).toHaveLength(1);
    expect((await info(t2.id)).mvName).toBe('MAT-MVS-2026-09999');
    // Two visits with the ID: stop and report
    const t3 = (await wo({ subject: 'DVR' }).expect(201)).body;
    erp.state.docs[MV]!.A = { custom_fsm_work_order_id: String(t3.id), docstatus: 0 };
    erp.state.docs[MV]!.B = { custom_fsm_work_order_id: String(t3.id), docstatus: 0 };
    expect((await run()).conflicts).toBe(1);
    expect(await info(t3.id)).toMatchObject({ status: 'conflict', mvName: null, error: expect.stringMatching(/Several ERPNext visits carry work order ID/) });
    expect((await run()).processed).toBe(0); // not repeated every pass
    // Same visible number with another ID: stop and report
    const t4 = (await wo({ subject: 'Switch' }).expect(201)).body;
    erp.state.docs[MV]!.C = { custom_fsm_work_order_id: '999999', custom_fsm_work_order_no: t4.ticketNo, docstatus: 0 };
    await run();
    expect(await info(t4.id)).toMatchObject({ status: 'conflict', error: expect.stringMatching(/already shows number .* with ID "999999"/) });
    // The work order's Zoho FSM ID already on a visit: stop and report
    const t5 = (await wo({ subject: 'Monitor', fsmWoId: 'ZFSM-777' }).expect(201)).body;
    erp.state.docs[MV]!.D = { custom_fsm_work_order_id: 'ZFSM-777', docstatus: 1 };
    await run();
    expect(await info(t5.id)).toMatchObject({ status: 'conflict', error: expect.stringMatching(/Zoho FSM ID ZFSM-777/) });
    expect(byWoId(t5.id)).toHaveLength(0);

    // Serial numbers: linked only when ERPNext has it and it is not another customer's
    await db.execute(sql`insert into erp_serials (serial_no, exists_in_erpnext, item_code, erp_customer) values ('CAM-001', true, 'IPC-4MP', ${cust}), ('CAM-OTHER', true, 'IPC-4MP', 'CUST-ELSE')`);
    // (the work order form checks a typed serial live in ERPNext; here it is set directly)
    const withSerial = async (subject: string, serial: string) => {
      const x = (await wo({ subject }).expect(201)).body;
      await db.execute(sql`update tickets set serial_no = ${serial} where id = ${x.id}`);
      return x;
    };
    const t6 = await withSerial('Cam 1', 'CAM-001');
    const t7 = await withSerial('Cam 404', 'CAM-404');
    const t8 = await withSerial('Cam other', 'CAM-OTHER');
    await run();
    expect((byWoId(t6.id)[0]!.purposes as Record<string, unknown>[])[0]).toMatchObject({ serial_no: 'CAM-001', item_code: 'IPC-4MP' });
    expect((byWoId(t7.id)[0]!.purposes as Record<string, unknown>[])[0]).not.toHaveProperty('serial_no');
    expect((byWoId(t8.id)[0]!.purposes as Record<string, unknown>[])[0]).not.toHaveProperty('serial_no');
    const msgs = (await admin.get('/api/erp-wo-sync/log?status=success').expect(200)).body.items.map((i: { message: string }) => i.message).join(' | ');
    expect(msgs).toMatch(/serial CAM-404 is not in ERPNext \(not linked\)/);
    expect(msgs).toMatch(/serial CAM-OTHER belongs to CUST-ELSE in ERPNext \(not linked\)/);

    const h = (await admin.get('/api/erp-wo-sync').expect(200)).body;
    expect(h.counts).toMatchObject({ blocked: 3, duplicates_prevented: 1 });
  });

  it('keeps ERPNext edits for review, survives ERPNext being down, skips customers without an ERPNext ID, waits on data errors', async () => {
    const { erp, admin, coord, wo, woFor, byWoId, run, info, enable } = await setup();
    await enable();
    const t = (await wo().expect(201)).body;
    await run();
    const name = byWoId(t.id)[0]!.name as string;

    // Someone edits our status in ERPNext; HelpDesk Pro changes it too → HelpDesk value applied, ERPNext value kept, flagged
    erp.state.docs[MV]![name]!.custom_fsm_status = 'Closed';
    await admin.post(`/api/tickets/${t.id}/status`, { status: 'Acknowledged' }).expect(200);
    await run();
    expect(erp.state.docs[MV]![name]).toMatchObject({ custom_fsm_status: 'Acknowledged' });
    const conflicts = (await admin.get('/api/erp-wo-sync/log?status=open-conflict').expect(200)).body.items;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ previous: { custom_fsm_status: 'Closed' }, sent: { custom_fsm_status: 'Acknowledged' }, reviewedAt: null });
    await admin.post(`/api/erp-wo-sync/log/${conflicts[0].id}/review`).expect(200);
    expect((await admin.get('/api/erp-wo-sync/log?status=open-conflict').expect(200)).body.items).toHaveLength(0);
    // A visit re-pointed to another work order in ERPNext is never overwritten
    erp.state.docs[MV]![name]!.custom_fsm_work_order_id = '424242';
    await admin.post(`/api/tickets/${t.id}/status`, { status: 'In Progress' }).expect(200);
    await run();
    expect(await info(t.id)).toMatchObject({ status: 'conflict', error: expect.stringMatching(/now carries work order ID 424242/) });
    expect(erp.state.docs[MV]![name]).toMatchObject({ custom_fsm_status: 'Acknowledged' });

    // ERPNext down: work goes on here, the sync waits and retries; no duplicate when it is back
    erp.state.down = true;
    const t2 = (await wo({ subject: 'PoE switch dead' }).expect(201)).body;
    const r = await run();
    expect(r.failed).toBe(1);
    expect(r.stoppedBy).toMatch(/Could not reach ERPNext/);
    expect(await info(t2.id)).toMatchObject({ status: 'failed', nextRetryAt: expect.any(String) });
    erp.state.down = false;
    expect((await run()).processed).toBe(0); // waits for its retry time…
    await admin.post(`/api/erp-wo-sync/tickets/${t2.id}/retry`).expect(200); // …or a manual retry
    await admin.post(`/api/erp-wo-sync/tickets/${t2.id}/retry`).expect(200);
    expect(byWoId(t2.id)).toHaveLength(1);

    // Customer without an ERPNext ID: skipped; customer unknown to ERPNext: ERPNext's error, nothing created
    const t3 = await woFor(await makeCustomer({ customerName: 'Walk-in', erpnextId: '' }), 'Wi-Fi');
    const t5 = await woFor(await makeCustomer({ customerName: 'Renamed in ERPNext', erpnextId: 'CUST-GONE' }), 'UPS');
    await run();
    expect(await info(t3.id)).toMatchObject({ status: 'skipped', error: expect.stringMatching(/no ERPNext Customer ID/) });
    expect(await info(t5.id)).toMatchObject({ status: 'failed', nextRetryAt: null, error: expect.stringMatching(/Could not find Customer: CUST-GONE/) });
    expect(byWoId(t3.id)).toHaveLength(0);

    // A setting removed: the sync pauses (nothing half-sent) until it is fixed
    await admin.put('/api/erp-wo-sync/settings', { salesPerson: '' }).expect(200);
    const t4 = (await wo({ subject: 'Monitor' }).expect(201)).body;
    expect((await run()).stoppedBy).toMatch(/Not ready: choose the default Sales Person/);
    await admin.put('/api/erp-wo-sync/settings', { salesPerson: 'Service Team' }).expect(200);
    await run();
    expect(await info(t4.id)).toMatchObject({ status: 'synced' });

    // ERPNext refuses to submit: still resolved here; the reason is shown
    await admin.put('/api/erp-wo-sync/settings', { submitOn: 'resolved' }).expect(200);
    erp.state.refuseSubmit = 'Serial No CAM-9 does not exist';
    await admin.post(`/api/tickets/${t4.id}/status`, { status: 'Resolved', resolutionType: 'Fixed remotely', resolutionNotes: 'Re-plugged' }).expect(200);
    await run();
    expect(await info(t4.id)).toMatchObject({ status: 'failed', submitted: false, error: expect.stringMatching(/refused to submit.*CAM-9/) });
    expect((await admin.get(`/api/tickets/${t4.id}`).expect(200)).body.status).toBe('Resolved');

    // Permissions: a coordinator sees the sync but cannot run, test, check or change it
    expect((await coord.get('/api/erp-wo-sync').expect(200)).body.counts).toBeTruthy();
    expect((await coord.get(`/api/tickets/${t2.id}/erp-sync`).expect(200)).body).toMatchObject({ status: 'synced', canRetry: false });
    await coord.post('/api/erp-wo-sync/run').expect(403);
    await coord.post('/api/erp-wo-sync/test', { workOrder: t.ticketNo }).expect(403);
    await coord.get('/api/erp-wo-sync/check').expect(403);
    await coord.put('/api/erp-wo-sync/settings', { enabled: false }).expect(403);
    await coord.get('/api/erp-wo-sync/initial/preview').expect(403);
  });

  it('initial sync preview: create, link, missing / invalid customers, duplicates, Zoho FSM IDs, unmatched; CSV; confirm', async () => {
    const { erp, admin, wo, woFor, byWoId, visits, run, info, enable, customer } = await setup();
    const a = (await wo({ subject: 'Old A' }).expect(201)).body;
    const b = (await wo({ subject: 'Old B' }).expect(201)).body;
    await woFor(await makeCustomer({ customerName: 'No ERP', erpnextId: '' }), 'Old C');
    const d = await woFor(await makeCustomer({ customerName: 'Renamed in ERPNext', erpnextId: 'CUST-GONE' }), 'Old D');
    const e = (await wo({ subject: 'Old E', fsmWoId: 'ZFSM-100' }).expect(201)).body;
    await new Promise((r) => setTimeout(r, 30));
    const test = await enable(); // the test work order is linked; the old ones wait
    const cust = customer.erpnextId!;
    erp.state.docs[MV]!['MAT-MVS-2025-00001'] = { custom_fsm_work_order_id: String(b.id), custom_fsm_work_order_no: b.ticketNo, docstatus: 1, customer: cust };
    erp.state.docs[MV]!['MAT-MVS-2025-00002'] = { custom_fsm_work_order_id: '', docstatus: 1, customer: cust }; // made in ERPNext
    erp.state.docs[MV]!['MAT-MVS-2025-00003'] = { custom_fsm_work_order_id: 'ZFSM-100', docstatus: 1, customer: cust }; // Zoho FSM ID of E
    erp.state.docs[MV]!['MAT-MVS-2025-00004'] = { custom_fsm_work_order_id: '88888', docstatus: 1, customer: cust }; // unknown ID

    const p = (await admin.get('/api/erp-wo-sync/initial/preview').expect(200)).body;
    expect(p.metrics).toEqual({
      totalWorkOrders: 6, alreadyLinked: 1, inScope: 5, existingErpRecords: 5, matching: 2, toCreate: 1, toUpdate: 1,
      unmatchedErp: 3, duplicateCandidates: 1, missingCustomers: 1, invalidMappings: 1, validationErrors: 0, withWarnings: 5, // test contacts are not from ERPNext
    });
    expect(p.samples.link).toEqual([expect.objectContaining({ workOrder: b.ticketNo, visit: 'MAT-MVS-2025-00001', action: 'link' })]);
    expect(p.samples.create).toEqual([expect.objectContaining({ workOrder: a.ticketNo, action: 'create' })]);
    expect(p.samples.invalidMapping).toEqual([expect.objectContaining({ workOrder: d.ticketNo, note: expect.stringMatching(/no Customer "CUST-GONE"/) })]);
    expect(p.samples.duplicate).toEqual([expect.objectContaining({ workOrder: e.ticketNo, note: expect.stringMatching(/Zoho FSM ID ZFSM-100/) })]);
    expect(p.erpnext.orphans).toEqual(expect.arrayContaining([{ workOrderId: 'ZFSM-100', zohoFsmId: true, visits: ['MAT-MVS-2025-00003'] }, { workOrderId: '88888', zohoFsmId: false, visits: ['MAT-MVS-2025-00004'] }]));
    expect(p).not.toHaveProperty('plan');
    const csv = (await admin.get('/api/erp-wo-sync/initial/preview.csv').expect(200)).text;
    expect(csv).toContain('Records to create,1');
    expect(csv.split('\r\n').filter((l) => /,(create|link|skip|blocked),/.test(l))).toHaveLength(5);
    expect(visits()).toHaveLength(5); // preview writes nothing
    expect((await run()).processed).toBe(0);

    expect((await admin.post('/api/erp-wo-sync/initial/confirm', {}).expect(200)).body.approved).toBe(5);
    expect(await run()).toMatchObject({ created: 1, linked: 1, skipped: 1, failed: 1, conflicts: 1 });
    expect(await info(a.id)).toMatchObject({ status: 'synced' });
    expect(await info(b.id)).toMatchObject({ status: 'synced', mvName: 'MAT-MVS-2025-00001' });
    expect(await info(e.id)).toMatchObject({ status: 'conflict' });
    expect(byWoId(b.id)).toHaveLength(1);
    expect(byWoId(test.id)).toHaveLength(1);
    expect((await admin.post('/api/erp-wo-sync/initial/confirm', {}).expect(200)).body.approved).toBe(0);
    const rows = await db.execute(sql`select count(*)::int as n from erp_wo_sync_log where operation = 'initial'`);
    expect((rows.rows[0] as { n: number }).n).toBe(2);
  });
});
