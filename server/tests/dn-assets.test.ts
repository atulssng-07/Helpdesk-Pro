/**
 * ERPNext Delivery Note → HelpDesk Pro assets (read-only on ERPNext):
 * one-Delivery-Note test, serialized / non-serialized / v15 bundle rows, site matching,
 * item group → category, no duplicates on re-import, HelpDesk Pro edits kept,
 * attention cases, preview + background bulk import, customer asset filters, permissions.
 */
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, loggedIn, makeCustomer, makeUser, testApp, ZONE } from './helpers.js';

const DN = 'Delivery Note';

async function setup() {
  const { app, erp } = testApp();
  await makeUser('admin', 'test-pass-123', true, 'Admin');
  const admin = await loggedIn(app, 'admin');
  const coord = await loggedIn(app);
  const customer = await makeCustomer({ customerName: 'ABC School' });
  const other = await makeCustomer({ customerName: 'XYZ Hospital' });
  const mkSite = async (cid: number, name: string, addr: string | null) => {
    const s = (await admin.post(`/api/customers/${cid}/sites`, { siteName: name, address: 'Rajpur Road', city: 'Dehradun', state: 'Uttarakhand', pincode: '248001', zoneId: ZONE.dehradun }).expect(201)).body;
    if (addr) await db.execute(sql`update sites set erpnext_address_id = ${addr} where id = ${s.id}`);
    return s;
  };
  const main = await mkSite(customer.id, 'Main Campus', 'ABC-Billing');
  const hostel = await mkSite(customer.id, 'Hostel Block', 'ABC-Hostel-Shipping');
  await mkSite(other.id, 'XYZ Main', null);
  erp.state.docs.Item = {
    'CAM-4MP': { item_name: '4MP Dome Camera', item_group: 'CCTV Cameras', has_serial_no: 1, brand: 'Hikvision', warranty_period: 365 },
    'CAT6-305': { item_name: 'Cat6 Cable', item_group: 'Cables', has_serial_no: 0, brand: '' },
    'NVR-32': { item_name: '32ch NVR', item_group: 'CCTV Recorders', has_serial_no: 1, brand: 'Hikvision' },
  };
  erp.state.docs['Serial and Batch Bundle'] = { 'SABB-0001': { voucher_type: DN, entries: [{ serial_no: 'NVR-9001', batch_no: '' }] } };
  erp.state.docs[DN] = {
    'MAT-DN-2026-00001': {
      docstatus: 1, is_return: 0, customer: customer.erpnextId, customer_name: 'ABC School', posting_date: '2026-11-20', project: 'PROJ-0007', company: 'Dreamzcraft',
      shipping_address_name: 'ABC-Hostel-Shipping', customer_address: 'ABC-Billing', modified: '2026-11-20 10:00:00',
      items: [
        { name: 'dni-1', item_code: 'CAM-4MP', item_name: '4MP Dome Camera', description: 'IR dome', item_group: 'CCTV Cameras', qty: 2, uom: 'Nos', warehouse: 'Stores', serial_no: 'CAM-A1\nCAM-A2', against_sales_order: 'SO-0001' },
        { name: 'dni-2', item_code: 'CAT6-305', item_name: 'Cat6 Cable', description: 'Box of 305 m', item_group: 'Cables', qty: 305, uom: 'Meter', warehouse: 'Stores', batch_no: 'B-77' },
        { name: 'dni-3', item_code: 'NVR-32', item_name: '32ch NVR', item_group: 'CCTV Recorders', qty: 1, uom: 'Nos', serial_and_batch_bundle: 'SABB-0001' },
      ],
    },
  };
  const status = async () => (await admin.get('/api/asset-import').expect(200)).body;
  const dnAssets = (dn: string) => db.execute<Record<string, unknown>>(sql`select * from assets where erp_delivery_note = ${dn} order by asset_code`).then((r) => r.rows);
  return { app, erp, admin, coord, customer, other, main, hostel, status, dnAssets };
}

describe('ERPNext Delivery Note → assets', () => {
  it('one Delivery Note test: serialized, non-serialized and bundle rows; site, category, no duplicates; then edits are kept', async () => {
    const { erp, admin, coord, customer, main, hostel, status, dnAssets } = await setup();

    // Admin only; bulk import and the schedule are locked until a test passes
    await coord.get('/api/asset-import').expect(403);
    await coord.post('/api/asset-import/test', { deliveryNote: 'MAT-DN-2026-00001' }).expect(403);
    await admin.post('/api/asset-import/run', {}).expect(409);
    await admin.put('/api/asset-import/settings', { scheduleOn: true }).expect(409);
    await admin.put('/api/asset-import/settings', { groupMap: { 'CCTV Cameras': 'Not a category' } }).expect(422);
    await admin.put('/api/asset-import/settings', { groupMap: { 'CCTV Cameras': 'CCTV', 'CCTV Recorders': 'CCTV' } }).expect(200);
    await admin.post('/api/asset-import/test', { deliveryNote: 'MAT-DN-404' }).expect(404);

    const rep = (await admin.post('/api/asset-import/test', { deliveryNote: 'MAT-DN-2026-00001' }).expect(200)).body;
    expect(rep.passed).toBe(true);
    expect(rep.steps.find((s: { step: string }) => s.step.startsWith('Second import')).ok).toBe(true);
    const rows = await dnAssets('MAT-DN-2026-00001');
    // 2 cameras (one per serial) + 1 cable row (qty kept, no invented serial) + 1 NVR from the v15 bundle
    expect(rows.map((r) => [r.erp_dn_item, r.serial_no, Number(r.delivered_qty)])).toEqual([
      ['dni-1', 'CAM-A1', 2], ['dni-1', 'CAM-A2', 2], ['dni-2', '', 305], ['dni-3', 'NVR-9001', 1],
    ]);
    const cam = rows[0]!;
    expect(cam).toMatchObject({ customer_id: String(customer.id), site_id: String(hostel.id), category: 'CCTV', brand: 'Hikvision', model_no: '', source: 'ERPNext Delivery Note', asset_name: '4MP Dome Camera', erpnext_item_code: 'CAM-4MP', erpnext_so: 'SO-0001', erp_project: 'PROJ-0007', uom: 'Nos' });
    expect(rows[2]).toMatchObject({ category: 'Other', batch_no: 'B-77', uom: 'Meter', item_name: 'Cat6 Cable' });
    // Nothing written to ERPNext
    expect(erp.writes.length).toBe(0);
    expect((await status()).settings.testPassedAt).toBeTruthy();

    // Edit one imported asset in HelpDesk Pro (brand may stay blank for imports)
    const cable = rows[2]!;
    const d = (await admin.get(`/api/customers/${customer.id}/assets/${cable.id}`).expect(200)).body;
    await admin.put(`/api/customers/${customer.id}/assets/${cable.id}`, { ...d, siteId: main.id, locationDetail: 'Server room rack 2', status: 'Under repair', assetName: 'Backbone cabling', remarks: 'Checked on site', category: 'Network', brand: '', modelNo: '', floorId: null, parentAssetId: null, amcId: null }).expect(200);
    // A manual asset still needs brand and model
    const manual = await admin.post(`/api/customers/${customer.id}/assets`, { siteId: main.id, category: 'CCTV', brand: '', modelNo: '', status: 'Active' }).expect(422);
    expect(manual.body.fields.brand).toBeTruthy();

    // ERPNext changes the row text; re-run the test: ERPNext fields refreshed, local edits kept, nothing new
    (erp.state.docs[DN]!['MAT-DN-2026-00001']!.items as Record<string, unknown>[])[1]!.item_name = 'Cat6 UTP Cable';
    const rep2 = (await admin.post('/api/asset-import/test', { deliveryNote: 'MAT-DN-2026-00001' }).expect(200)).body;
    expect(rep2.passed).toBe(true);
    expect(rep2.steps.find((s: { step: string }) => s.step === 'HelpDesk Pro edits kept').ok).toBe(true);
    const after = (await dnAssets('MAT-DN-2026-00001'))[2]!;
    expect(after).toMatchObject({ item_name: 'Cat6 UTP Cable', asset_name: 'Backbone cabling', site_id: String(main.id), location_detail: 'Server room rack 2', status: 'Under repair', remarks: 'Checked on site', category: 'Network' });
    expect((await dnAssets('MAT-DN-2026-00001')).length).toBe(4);

    // Customer asset list: search by serial, filter by project and delivery date; Work Order picker shows serials
    const list = (await admin.get(`/api/assets?customerId=${customer.id}&q=CAM-A2`).expect(200)).body;
    expect(list.items.map((a: { serialNo: string }) => a.serialNo)).toEqual(['CAM-A2']);
    expect(list.items[0]).toMatchObject({ erpDeliveryNote: 'MAT-DN-2026-00001', erpProject: 'PROJ-0007', assetName: '4MP Dome Camera' });
    expect((await admin.get(`/api/assets?customerId=${customer.id}&project=PROJ-0007`).expect(200)).body.total).toBe(4);
    expect((await admin.get(`/api/assets?customerId=${customer.id}`).expect(200)).body.projects).toEqual([{ name: 'PROJ-0007', projectName: null, n: 4 }]);
    expect((await admin.get(`/api/assets?customerId=${customer.id}&deliveredFrom=2026-12-01`).expect(200)).body.total).toBe(0);
    expect((await admin.get(`/api/assets?customerId=${customer.id}&source=dn`).expect(200)).body.total).toBe(4);
    expect((await admin.get(`/api/assets?customerId=${customer.id}&source=manual`).expect(200)).body.total).toBe(0);
    // Serial, item code and sales order of an imported asset cannot be changed in HelpDesk Pro
    const camD = (await admin.get(`/api/customers/${customer.id}/assets/${cam.id}`).expect(200)).body;
    await admin.put(`/api/customers/${customer.id}/assets/${cam.id}`, { ...camD, serialNo: 'CHANGED', erpnextItemCode: 'X', erpnextSo: 'Y', locationDetail: 'Gate 1' }).expect(200);
    expect((await admin.get(`/api/customers/${customer.id}/assets/${cam.id}`).expect(200)).body).toMatchObject({ serialNo: 'CAM-A1', erpnextItemCode: 'CAM-4MP', erpnextSo: 'SO-0001', locationDetail: 'Gate 1' });
    expect((await admin.get(`/api/customers/${customer.id}/assets/${cam.id}/history`).expect(200)).body).toEqual({ items: [], allowed: true });
    const picker = (await admin.get(`/api/customers/${customer.id}/sites/${hostel.id}/assets`).expect(200)).body;
    expect(picker.map((a: { serialNo: string }) => a.serialNo).sort()).toEqual(['CAM-A1', 'CAM-A2', 'NVR-9001']);
  });

  it('attention cases, linking a hand-entered serial, removed assets, preview and background bulk import', async () => {
    const { erp, admin, customer, other, main, status, dnAssets } = await setup();
    await admin.post('/api/asset-import/test', { deliveryNote: 'MAT-DN-2026-00001' }).expect(200);

    // A hand-entered asset with the same serial for the same customer: linked, not duplicated
    const hand = (await admin.post(`/api/customers/${customer.id}/assets`, { siteId: main.id, category: 'CCTV', brand: 'Hikvision', modelNo: 'DS-2CD', serialNo: 'CAM-B1', status: 'Active' }).expect(201)).body;
    // The same serial on another customer's asset: attention
    const xyzSite = (await db.execute<{ id: number }>(sql`select id from sites where customer_id = ${other.id}`)).rows[0]!;
    await admin.post(`/api/customers/${other.id}/assets`, { siteId: xyzSite.id, category: 'CCTV', brand: 'Hikvision', modelNo: 'DS-2CD', serialNo: 'CAM-X9', status: 'Active' }).expect(201);
    const base = { docstatus: 1, is_return: 0, customer: customer.erpnextId, customer_name: 'ABC School', posting_date: '2026-12-02', company: 'Dreamzcraft', customer_address: 'ABC-Billing' };
    erp.state.docs[DN]!['MAT-DN-2026-00002'] = {
      ...base, modified: '2026-12-02 09:00:00',
      items: [
        { name: 'dni-21', item_code: 'CAM-4MP', item_name: '4MP Dome Camera', item_group: 'CCTV Cameras', qty: 3, uom: 'Nos', serial_no: 'CAM-B1, CAM-X9, CAM-B3' },
        { name: 'dni-22', item_code: 'NVR-32', item_name: '32ch NVR', item_group: 'CCTV Recorders', qty: 1, uom: 'Nos' }, // serialized item, no serial
      ],
    };
    erp.state.docs[DN]!['MAT-DN-2026-00003'] = { ...base, customer: 'CUST-UNKNOWN', customer_name: 'Unknown Ltd', modified: '2026-12-03 09:00:00', items: [{ name: 'dni-31', item_code: 'CAT6-305', qty: 10, uom: 'Meter' }] };
    erp.state.docs[DN]!['MAT-DN-2026-00004'] = { ...base, is_return: 1, modified: '2026-12-04 09:00:00', items: [{ name: 'dni-41', item_code: 'CAT6-305', qty: -10 }] }; // returns are not read
    erp.state.docs[DN]!['MAT-DN-2026-00005'] = { ...base, docstatus: 0, modified: '2026-12-05 09:00:00', items: [{ name: 'dni-51', item_code: 'CAT6-305', qty: 5 }] }; // drafts are not read

    // Remove one imported asset in HelpDesk Pro: it must not come back
    const first = (await dnAssets('MAT-DN-2026-00001'))[0]!;
    await admin.del(`/api/customers/${customer.id}/assets/${first.id}`).expect(204);

    const pv = (await admin.post('/api/asset-import/preview', {}).expect(200)).body;
    expect(pv.metrics).toMatchObject({ deliveryNotes: 3, toCreate: 1, skipped: 1, attention: 3 });
    expect(pv.metrics.existing).toBe(4); // 3 already imported + the hand-entered serial to link
    const why = pv.samples.attention.map((x: { message: string }) => x.message).join(' | ');
    expect(why).toMatch(/CAM-X9 is already registered as .* for another customer/);
    expect(why).toMatch(/serialized item in ERPNext, but this Delivery Note row has no serial/);
    expect(why).toMatch(/CUST-UNKNOWN .* is not in HelpDesk Pro/);
    expect(pv.samples.skipped[0].message).toMatch(/removed in HelpDesk Pro/);

    // Bulk import runs in the background; nothing is lost silently
    await admin.post('/api/asset-import/run', {}).expect(202);
    for (let i = 0; i < 50 && (await status()).state.running; i++) await new Promise((r) => setTimeout(r, 100));
    const st = await status();
    expect(st.state.last).toMatchObject({ deliveryNotes: 3, created: 1, linked: 1, skipped: 1, attention: 3, failed: 0 });
    const linked = (await db.execute<Record<string, unknown>>(sql`select * from assets where id = ${hand.id}`)).rows[0]!;
    expect(linked).toMatchObject({ erp_delivery_note: 'MAT-DN-2026-00002', erp_dn_item: 'dni-21', brand: 'Hikvision', model_no: 'DS-2CD', source: 'Manual' });
    expect((await db.execute(sql`select 1 from assets where lower(serial_no) = 'cam-b1'`)).rows.length).toBe(1);
    expect((await db.execute(sql`select 1 from assets where erp_dn_item = ${first.erp_dn_item} and lower(serial_no) = lower(${first.serial_no})`)).rows.length).toBe(1); // still only the removed one
    const log = (await admin.get('/api/asset-import/log?action=attention').expect(200)).body.items;
    expect(log.length).toBeGreaterThanOrEqual(3);

    // A second bulk run changes nothing
    await admin.post('/api/asset-import/run', {}).expect(202);
    for (let i = 0; i < 50 && (await status()).state.running; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await status()).state.last).toMatchObject({ created: 0, linked: 0, failed: 0 });

    // ERPNext unreachable / not permitted
    erp.state.down = true;
    expect((await admin.post('/api/asset-import/preview', {}).expect(502)).body.error).toMatch(/not reachable/);
    erp.state.down = false;
    erp.state.forbidden.push(DN);
    expect((await admin.post('/api/asset-import/preview', {}).expect(502)).body.error).toMatch(/permission denied for Delivery Note/);
  });
});
