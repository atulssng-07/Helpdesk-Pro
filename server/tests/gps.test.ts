/**
 * Live Engineer Tracking (Traccar Client → HelpDesk Pro): device registration / verification / replacement,
 * privacy (no storage off duty), GPS validation, sessions from Start Visit to Reached, arrival detection,
 * clean-up of ended / reassigned / silent sessions, both Traccar Client formats, permissions.
 */
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { engineerLocations, engineers, notifications, trackingSessions } from '../src/db/schema.js';
import { cleanupSessions, judge, parseTraccar, GPS_DEFAULTS } from '../src/gps/gps.service.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, testApp, ZONE } from './helpers.js';

const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const OFFICE = { lat: 30.3345, lng: 78.0107 };
const SITE = { lat: 29.8649, lng: 77.8966 };

async function setup() {
  const t = testApp();
  const { app } = t;
  await makeUser('nitin', 'test-pass-123', true, 'Admin');
  const admin = await loggedIn(app, 'nitin');
  const coord = await loggedIn(app);
  const rUser = await makeUser('rahul', 'test-pass-123', true, 'Engineer');
  const rahulApp = await loggedIn(app, 'rahul');
  const customer = await makeCustomer({ customerName: 'IIT Roorkee' });
  const contact = await makeContact(customer.id);
  const site = (await coord.post(`/api/customers/${customer.id}/sites`, { siteName: 'Main Gate', address: 'Haridwar Road', city: 'Roorkee', state: 'Uttarakhand', pincode: '247667', zoneId: ZONE.rishikesh, latitude: SITE.lat, longitude: SITE.lng, contactId: contact.id }).expect(201)).body;
  const skill = (await coord.post('/api/skills', { name: 'CCTV', category: 'CCTV' }).expect(201)).body;
  const cat = (await coord.post('/api/ticket-categories', { categoryName: 'CCTV', defaultPriority: 'P3', skillId: skill.id }).expect(201)).body;
  const rahul = (await coord.post('/api/engineers', { baseZoneId: ZONE.dehradun, status: 'Active', skills: [{ skillId: skill.id, level: 2 }], canLead: true, engineerName: 'Rahul Negi', erpnextEmployeeId: 'HR-EMP-0001', mobile: '9000000001', userId: rUser.id }).expect(201)).body;
  const amit = (await coord.post('/api/engineers', { baseZoneId: ZONE.dehradun, status: 'Active', skills: [{ skillId: skill.id, level: 2 }], canLead: true, engineerName: 'Amit', erpnextEmployeeId: 'HR-EMP-0002', mobile: '9000000002' }).expect(201)).body;
  const newCall = async () => {
    const c = (await coord.post('/api/calls', { callType: 'Inspection', customerId: customer.id, siteId: site.id, contactId: contact.id, categoryId: cat.id, subject: 'Yearly inspection', priority: 'P3' }).expect(201)).body;
    await coord.put(`/api/calls/${c.id}/schedule`, { scheduledDate: TODAY, slotStart: '10:00', slotEnd: '12:00', leadEngineerId: rahul.id, confirmWarnings: true }).expect(200);
    return c;
  };
  const phone = request(app);
  const send = (deviceId: string, locs: { lat: number; lng: number; at: Date; acc?: number; mock?: boolean }[]) =>
    phone.post('/api/integrations/traccar').set('Content-Type', 'application/json').send({
      device_id: deviceId,
      location: locs.map((l) => ({ timestamp: l.at.toISOString(), coords: { latitude: l.lat, longitude: l.lng, accuracy: l.acc ?? 8, speed: 10, heading: 200 }, battery: { level: 0.76, is_charging: false }, ...(l.mock ? { mock: true } : {}) })),
    });
  return { ...t, admin, coord, rahulApp, rahul, amit, customer, site, newCall, phone, send };
}

describe('Live Engineer Tracking', () => {
  it('registers a device (identifier shown once), verifies it on the first message, refuses duplicates, replaces with history', async () => {
    const { admin, coord, rahul, send, rahulApp } = await setup();
    await coord.post('/api/live/gps/devices', { engineerId: rahul.id }).expect(403);
    const reg = (await admin.post('/api/live/gps/devices', { engineerId: rahul.id, platform: 'Android', model: 'Redmi Note 13' }).expect(201)).body;
    expect(reg.identifier).toMatch(/^dz[a-z2-9]{14}$/);
    expect(reg.device).toMatchObject({ status: 'Pending', identifierHint: reg.identifier.slice(-4) });
    const list = (await coord.get('/api/live/gps/devices').expect(200)).body;
    expect(JSON.stringify(list)).not.toContain(reg.identifier);
    expect(list[0]).toMatchObject({ engineerName: 'Rahul Negi', connection: 'Pending' });
    await admin.post('/api/live/gps/devices', { engineerId: rahul.id }).expect(409);
    expect((await rahulApp.get('/api/my/gps-status').expect(200)).body).toMatchObject({ receiving: false, device: { status: 'Pending' } });

    // Unknown identifier refused; first real message verifies
    await send('dzwrongwrongwrong', [{ ...OFFICE, at: new Date() }]).expect(404);
    await send(reg.identifier, [{ ...OFFICE, at: new Date() }]).expect(200);
    const d = (await coord.get(`/api/live/gps/devices/${reg.device.id}`).expect(200)).body;
    expect(d.device).toMatchObject({ status: 'Active', lastBatteryPct: 76 });
    expect(d.events.map((e: { action: string }) => e.action)).toEqual(['Verified', 'Registered']);
    expect((await rahulApp.get('/api/my/gps-status').expect(200)).body).toMatchObject({ receiving: true });

    // Replace: old one stops working
    const rep = (await admin.post(`/api/live/gps/devices/${reg.device.id}/replace`, { model: 'Samsung A15' }).expect(201)).body;
    await send(reg.identifier, [{ ...OFFICE, at: new Date() }]).expect(403);
    await send(rep.identifier, [{ ...OFFICE, at: new Date() }]).expect(200);
    const old = (await coord.get(`/api/live/gps/devices/${reg.device.id}`).expect(200)).body;
    expect(old.device).toMatchObject({ status: 'Replaced', replacedById: rep.device.id });
    // Disable / enable
    await admin.post(`/api/live/gps/devices/${rep.device.id}/disable`, { reason: 'Phone lost' }).expect(200);
    await send(rep.identifier, [{ ...OFFICE, at: new Date() }]).expect(403);
    await admin.post(`/api/live/gps/devices/${rep.device.id}/enable`).expect(200);
    await send(rep.identifier, [{ ...OFFICE, at: new Date() }]).expect(200);
  });

  it('stores nothing off duty; during a visit validates points, measures GPS km, detects arrival, ends on Reached', async () => {
    const { admin, coord, rahulApp, rahul, newCall, send, phone } = await setup();
    const reg = (await admin.post('/api/live/gps/devices', { engineerId: rahul.id }).expect(201)).body;
    const now = Date.now();
    // Off duty: device online, no location kept
    expect((await send(reg.identifier, [{ ...OFFICE, at: new Date(now - 60_000) }]).expect(200)).body).toMatchObject({ stored: 0 });
    expect((await db.select().from(engineerLocations)).length).toBe(0);

    const c = await newCall();
    const st = (await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start', latitude: OFFICE.lat, longitude: OFFICE.lng, accuracyM: 10 }).expect(200)).body;
    expect(st.trackingRef).toMatch(/^TRK-[0-9A-F]{10}$/);
    // Start again = same session (idempotent)
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start', latitude: OFFICE.lat, longitude: OFFICE.lng, accuracyM: 10 }).expect(200);
    expect((await db.select().from(trackingSessions)).length).toBe(1);
    // (test) pretend the visit started 25 minutes ago, so the points below fall inside it
    await db.update(trackingSessions).set({ startedAt: new Date(now - 25 * 60_000), lastAt: new Date(now - 25 * 60_000) });
    await db.update(engineers).set({ lastSeenAt: new Date(now - 25 * 60_000) }).where(eq(engineers.id, rahul.id));
    // Off-duty points from before the start are not stored
    expect((await send(reg.identifier, [{ ...OFFICE, at: new Date(now - 40 * 60_000) }]).expect(200)).body).toMatchObject({ stored: 0, rejected: 1 });

    // 10 points ~1 km apart, one minute apart, along the way; plus bad ones
    const t0 = now - 20 * 60_000;
    const step = (k: number) => ({ lat: OFFICE.lat - 0.009 * k, lng: OFFICE.lng, at: new Date(t0 + k * 60_000) });
    const good = Array.from({ length: 10 }, (_, k) => step(k + 1));
    const r = (
      await send(reg.identifier, [
        ...good,
        { lat: 31.5, lng: 78.0, at: new Date(t0 + 10.5 * 60_000) }, // 130 km jump in 30 s
        { ...step(11), acc: 450, at: new Date(t0 + 11 * 60_000) }, // poor accuracy
        { ...step(11), mock: true, at: new Date(t0 + 11.2 * 60_000) }, // mock
        { ...step(10), at: new Date(t0 + 10 * 60_000 + 20_000) }, // same place: still
      ]).expect(200)
    ).body;
    expect(r).toMatchObject({ stored: 13, rejected: 3 });
    // A late point older than the last one
    expect((await send(reg.identifier, [{ ...step(3), at: new Date(t0 + 2 * 60_000) }]).expect(200)).body).toMatchObject({ rejected: 1 });

    const [s] = await db.select().from(trackingSessions);
    expect(s).toMatchObject({ status: 'Active', validPoints: 10, rejectedPoints: 5 });
    expect(s!.gpsKm).toBeGreaterThan(9.5);
    expect(s!.gpsKm).toBeLessThan(10.5); // not inflated by the jump
    const [e] = await db.select().from(engineers).where(eq(engineers.id, rahul.id));
    expect(e).toMatchObject({ lastSource: 'Traccar' });
    expect(e!.lastLatitude).toBeCloseTo(step(10).lat, 4);

    // OsmAnd query-string format (older clients), speed in knots
    await phone.get(`/api/integrations/traccar?id=${reg.identifier}&lat=${step(12).lat}&lon=${OFFICE.lng}&timestamp=${Math.floor((t0 + 12 * 60_000) / 1000)}&speed=20&accuracy=6&batt=55`).expect(200);
    expect((await db.select().from(trackingSessions))[0]!.validPoints).toBe(11);

    // Arrival detected near the site → coordinator told, still Active until engineer confirms
    // (test) the drive itself happened earlier: put the last point 2 hours back so this is not a "jump"
    await db.update(trackingSessions).set({ startedAt: new Date(now - 3 * 3_600_000), lastAt: new Date(now - 2 * 3_600_000) });
    await send(reg.identifier, [{ lat: SITE.lat + 0.0003, lng: SITE.lng, at: new Date(now - 30_000) }]).expect(200);
    const [s2] = await db.select().from(trackingSessions);
    expect(s2!.arrivalDetectedAt).not.toBeNull();
    expect(s2!.status).toBe('Active');
    const n = await db.select().from(notifications).where(eq(notifications.userId, coord.user.id));
    expect(n.map((x) => x.title)).toContain(`Arrival detected: Rahul Negi — ${c.callNo}`);

    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'reached', latitude: SITE.lat + 0.0003, longitude: SITE.lng, accuracyM: 10 }).expect(200);
    const list = (await coord.get('/api/live/gps/sessions').expect(200)).body;
    expect(list.items[0]).toMatchObject({ status: 'Completed', callNo: c.callNo, engineerName: 'Rahul Negi', endReason: 'Reached site' });
    const det = (await coord.get(`/api/live/gps/sessions/${list.items[0].id}`).expect(200)).body;
    expect(det.route.length).toBe(12);
    expect(det.rejectedBy).toMatchObject({ jump: 1, poor_accuracy: 1, mock: 1, out_of_order: 1 });
    // After the visit, positions are no longer stored
    expect((await send(reg.identifier, [{ ...SITE, at: new Date() }]).expect(200)).body.stored).toBe(0);
    const sum = (await coord.get('/api/live/gps/summary').expect(200)).body;
    expect(sum).toMatchObject({ devices: 1, active: 0, today: 1 });
  });

  it('clean-up closes sessions of cancelled calls, reassigned engineers and silent phones', async () => {
    const { coord, rahulApp, rahul, amit, newCall } = await setup();
    const a = await newCall();
    await rahulApp.post(`/api/calls/${a.id}/trip`, { action: 'start' }).expect(200);
    await rahulApp.post(`/api/calls/${a.id}/trip`, { action: 'cancel' }).expect(200);
    expect((await db.select().from(trackingSessions))[0]).toMatchObject({ status: 'Cancelled', endReason: 'Trip stopped by engineer' });

    const b = await newCall();
    await rahulApp.post(`/api/calls/${b.id}/trip`, { action: 'start' }).expect(200);
    await coord.put(`/api/calls/${b.id}/schedule`, { scheduledDate: TODAY, slotStart: '10:00', slotEnd: '12:00', leadEngineerId: amit.id, confirmWarnings: true }).expect(200);
    expect(await cleanupSessions(db)).toMatchObject({ reassigned: 1 });
    expect((await db.select().from(trackingSessions).where(eq(trackingSessions.callId, b.id)))[0]).toMatchObject({ status: 'Cancelled', endReason: 'Engineer reassigned' });

    const c = await newCall();
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start' }).expect(200);
    await db.update(trackingSessions).set({ startedAt: new Date(Date.now() - 9 * 3_600_000), lastAt: null }).where(eq(trackingSessions.callId, c.id));
    expect(await cleanupSessions(db)).toMatchObject({ abandoned: 1 });
    expect((await db.select().from(trackingSessions).where(eq(trackingSessions.callId, c.id)))[0]).toMatchObject({ status: 'Abandoned', endReason: 'No GPS for 8 hours' });

    // Call cancelled → its session is closed
    const d = await newCall();
    await rahulApp.post(`/api/calls/${d.id}/trip`, { action: 'start' }).expect(200);
    await db.execute(sql`update service_calls set status = 'Cancelled' where id = ${d.id}`);
    expect(await cleanupSessions(db)).toMatchObject({ ended: 1 });
    void rahul;
    void sql;
  });

  it('settings: Admin only, validated; "require a device" blocks Start Visit until GPS arrives', async () => {
    const { admin, coord, rahulApp, rahul, newCall, send } = await setup();
    await coord.put('/api/live/gps/settings', { requireDevice: true }).expect(403);
    await admin.put('/api/live/gps/settings', { maxAccuracyM: 5 }).expect(422);
    await admin.put('/api/live/gps/settings', { requireDevice: true }).expect(200);
    const c = await newCall();
    expect((await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start' }).expect(409)).body.error).toMatch(/not registered/);
    const reg = (await admin.post('/api/live/gps/devices', { engineerId: rahul.id }).expect(201)).body;
    const w = (await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start' }).expect(409)).body;
    expect(w).toMatchObject({ needsConfirm: true });
    await send(reg.identifier, [{ ...OFFICE, at: new Date() }]).expect(200);
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start' }).expect(200);
  });
});

describe('GPS parsing and validation (unit)', () => {
  it('reads both Traccar Client formats and judges points', () => {
    const j = parseTraccar({}, { device_id: 'dzabc', location: { timestamp: '2026-12-31T05:00:00Z', coords: { latitude: 30.1, longitude: 78.1, accuracy: 5, speed: 10 }, battery: { level: 0.5, is_charging: true } } });
    expect(j).toMatchObject({ deviceId: 'dzabc', fixes: [{ lat: 30.1, lng: 78.1, accuracyM: 5, speedKmh: 36, batteryPct: 50, charging: true }] });
    const q = parseTraccar({ id: 'dzabc', lat: '30.1', lon: '78.1', timestamp: '1798693200', speed: '10', batt: '40' }, {});
    expect(q.fixes[0]).toMatchObject({ speedKmh: 18.52, batteryPct: 40 });
    expect(q.fixes[0]!.at.toISOString()).toBe('2026-12-31T05:00:00.000Z');
    const now = Date.parse('2026-12-31T06:00:00Z');
    const f = (o: Partial<{ lat: number; lng: number; at: Date; accuracyM: number | null; mock: boolean }>) => ({ lat: 30, lng: 78, accuracyM: 5, speedKmh: null, heading: null, at: new Date(now - 60_000), batteryPct: null, charging: null, mock: false, ...o });
    expect(judge(f({ lat: 0, lng: 0 }), null, GPS_DEFAULTS, now)).toBe('invalid');
    expect(judge(f({ at: new Date(now + 600_000) }), null, GPS_DEFAULTS, now)).toBe('future');
    expect(judge(f({ at: new Date(now - 2 * 86_400_000) }), null, GPS_DEFAULTS, now)).toBe('stale');
    expect(judge(f({ accuracyM: 300 }), null, GPS_DEFAULTS, now)).toBe('poor_accuracy');
    expect(judge(f({}), null, GPS_DEFAULTS, now)).toBeNull();
  });
});

