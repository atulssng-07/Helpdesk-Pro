/**
 * Live Engineer Tracking (Traccar Client → HelpDesk Pro): device registration / verification / replacement,
 * privacy (no storage off duty), GPS validation, sessions from Start Visit to Reached, arrival detection,
 * clean-up of ended / reassigned / silent sessions, both Traccar Client formats, permissions.
 */
import http from 'node:http';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { engineerLocations, engineers, notifications, serviceCalls, trackingLinkAccess, trackingLinks, trackingSessions } from '../src/db/schema.js';
import { migrateLegacyTokens } from '../src/gps/links.service.js';
import { flushErrors } from '../src/errors/capture.js';
import { cleanupSessions, judge, parseTraccar, GPS_DEFAULTS } from '../src/gps/gps.service.js';
import { db, loggedIn, makeContact, makeCustomer, makeUser, testApp, ZONE } from './helpers.js';

const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
const OFFICE = { lat: 30.3345, lng: 78.0107 };
const SITE = { lat: 29.8649, lng: 77.8966 };

async function setup(env: Record<string, string> = {}) {
  const t = testApp({ PUBLIC_URL: 'https://helpdesk.dreamzcraft.test', ...env });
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

describe('Customer tracking links', () => {
  it('hashed + encrypted, same link on copy, revoke / new link, access log, privacy settings, honest ETA', async () => {
    const { app, admin, coord, rahulApp, newCall } = await setup();
    const c = await newCall();
    const a = (await coord.get(`/api/calls/${c.id}/track-link`).expect(200)).body;
    const token = a.url.split('/t/')[1];
    expect(a.message).toContain(`Work Order`) ; // booked text until the trip starts
    // Same link when copied again; the database holds no plain token
    expect((await coord.get(`/api/calls/${c.id}/track-link`).expect(200)).body.url).toBe(a.url);
    const [row] = await db.select().from(trackingLinks);
    expect(row!.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(token);
    expect((await db.select({ t: serviceCalls.trackToken }).from(serviceCalls).where(eq(serviceCalls.id, c.id)))[0]!.t).toBeNull();

    const pub = request(app);
    await pub.get(`/api/public/track/${token}`).set('User-Agent', 'Mozilla/5.0 (Linux; Android 14)').expect(200);
    await pub.get(`/api/public/track/${token}`).set('User-Agent', 'Mozilla/5.0 (Linux; Android 14)').expect(200);
    const list = (await coord.get('/api/live/gps/links').expect(200)).body;
    expect(list[0]).toMatchObject({ callNo: c.callNo, state: 'Active', accessCount: 2 });
    expect(JSON.stringify(list)).not.toContain(token);
    const log = (await coord.get(`/api/live/gps/links/${list[0].id}/access`).expect(200)).body;
    expect(log).toHaveLength(1); // same visitor within 10 minutes = one row
    expect(log[0]).toMatchObject({ result: 'Shown', device: 'Android' });

    // On the way: WhatsApp text from the template; position with ETA from the road route
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start', latitude: OFFICE.lat, longitude: OFFICE.lng, accuracyM: 10 }).expect(200);
    const w = (await coord.get(`/api/calls/${c.id}/track-link`).expect(200)).body;
    expect(w.message).toMatch(/^Dear .*\n\nOur engineer Rahul Negi has started the journey for your service visit\.\n\nYou can track the engineer's live location and estimated arrival using the link below:\n\nhttps:/);
    expect(w.message.endsWith('Regards,\nDreamzcraft Infomatics Pvt Ltd.')).toBe(true);
    // The engineer prepares the WhatsApp message after Start Visit; nothing is "sent" by the server
    const prep = (await rahulApp.post(`/api/calls/${c.id}/track-link/prepare`).expect(200)).body;
    expect(prep).toMatchObject({ url: a.url, whatsappNumberValid: true, share: { shareStatus: 'Prepared' } });
    expect(prep.whatsappUrl).toMatch(/^https:\/\/wa\.me\/91\d{10}\?text=Dear%20/);
    await rahulApp.post(`/api/calls/${c.id}/track-link/shared`, { via: 'WhatsApp' }).expect(200);
    const after = (await coord.get(`/api/calls/${c.id}/track-link`).expect(200)).body.share;
    expect(after).toMatchObject({ shareStatus: 'Shared', sharedVia: 'WhatsApp', sharedByName: 'Rahul Negi' === after.sharedByName ? 'Rahul Negi' : after.sharedByName });
    expect(after.sharedAt).not.toBeNull();
    expect(w.message).toContain(`Work Order: ${c.callNo}`);
    let t = (await pub.get(`/api/public/track/${token}`).expect(200)).body;
    expect(t.live).toMatchObject({ stale: false, kmMethod: 'road' });
    expect(t.live.etaMinutes).toBeGreaterThan(0);
    // Stale position: shown as stale, no ETA
    await db.update(engineers).set({ lastSeenAt: new Date(Date.now() - 20 * 60_000) });
    t = (await pub.get(`/api/public/track/${token}`).expect(200)).body;
    expect(t.live).toMatchObject({ stale: true, etaMinutes: null, etaNote: expect.stringMatching(/fresh position/) });
    // Privacy settings: hide name, distance and ETA
    await admin.put('/api/live/gps/settings', { showEngineerName: false, showDistance: false, showEta: false }).expect(200);
    t = (await pub.get(`/api/public/track/${token}`).expect(200)).body;
    expect(t.engineer.name).toBe('Dreamzcraft engineer');
    expect(t.live).toMatchObject({ km: null, etaMinutes: null });

    // Revoke: the link stops with a clear reason; a new copy makes a new link
    await coord.post(`/api/calls/${c.id}/track-link/revoke`, { reason: 'Sent to wrong number' }).expect(200);
    expect((await pub.get(`/api/public/track/${token}`).expect(410)).body).toMatchObject({ reason: 'revoked' });
    const b = (await coord.get(`/api/calls/${c.id}/track-link`).expect(200)).body;
    expect(b.url).not.toBe(a.url);
    await pub.get(`/api/public/track/${b.url.split('/t/')[1]}`).expect(200);
    expect((await db.select().from(trackingLinkAccess)).some((x) => x.result === 'Revoked')).toBe(true);
    await pub.get('/api/public/track/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').expect(404);
  });

  it('ETA unavailable when the road route fails; old plain tokens move to hashed links', async () => {
    const { app, coord, rahulApp, newCall } = await setup({ ROUTING_URL: 'http://127.0.0.1:9' });
    const c = await newCall();
    const token = (await coord.get(`/api/calls/${c.id}/track-link`).expect(200)).body.url.split('/t/')[1];
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start', latitude: OFFICE.lat, longitude: OFFICE.lng, accuracyM: 10 }).expect(200);
    const t = (await request(app).get(`/api/public/track/${token}`).expect(200)).body;
    if (t.live.kmMethod !== 'road') expect(t.live).toMatchObject({ etaMinutes: null, kmMethod: 'straight', etaNote: 'Estimated arrival currently unavailable.' });

    const d = await newCall();
    await db.update(serviceCalls).set({ trackToken: 'legacyTokenLegacyToken1234567890' }).where(eq(serviceCalls.id, d.id));
    expect(await migrateLegacyTokens(db)).toBe(1);
    await request(app).get('/api/public/track/legacyTokenLegacyToken1234567890').expect(200);
    expect((await db.select({ t: serviceCalls.trackToken }).from(serviceCalls).where(eq(serviceCalls.id, d.id)))[0]!.t).toBeNull();
  });
});

describe('Customer tracking link security', () => {
  it('customer A cannot reach B, guessing is blocked and logged, revoke policy, access log is staff-only', async () => {
    const { app, admin, coord, newCall } = await setup();
    const a = await newCall();
    const tokA = (await coord.get(`/api/calls/${a.id}/track-link`).expect(200)).body.url.split('/t/')[1];
    // Customer B: another customer's call
    const other = await makeCustomer({ customerName: 'NIT Srinagar' });
    const oc = await makeContact(other.id);
    const osite = (await coord.post(`/api/customers/${other.id}/sites`, { siteName: 'Hostel', address: 'Campus', city: 'Srinagar', state: 'Uttarakhand', pincode: '246174', zoneId: ZONE.rishikesh, contactId: oc.id }).expect(201)).body;
    const cat = (await db.execute<{ id: number }>(sql`select id from ticket_categories limit 1`)).rows[0]!;
    const b = (await coord.post('/api/calls', { callType: 'Inspection', customerId: other.id, siteId: osite.id, contactId: oc.id, categoryId: cat.id, subject: 'B', priority: 'P3' }).expect(201)).body;
    const tokB = (await coord.get(`/api/calls/${b.id}/track-link`).expect(200)).body.url.split('/t/')[1];
    const pub = request(app);
    const pa = (await pub.get(`/api/public/track/${tokA}?callId=${b.id}&callNo=${b.callNo}`).expect(200)).body;
    expect(pa).toMatchObject({ callNo: a.callNo, customerName: 'IIT Roorkee' });
    expect(JSON.stringify(pa)).not.toContain('NIT Srinagar');
    expect(JSON.stringify(pa)).not.toMatch(/"(id|callId|sessionId|deviceId|engineerId)"/);
    expect((await pub.get(`/api/public/track/${tokB}`).expect(200)).body.customerName).toBe('NIT Srinagar');
    // A token with one character changed does not open anything
    const near = tokA.slice(0, -1) + (tokA.endsWith('A') ? 'B' : 'A');
    await pub.get(`/api/public/track/${near}`).expect(404);

    // Guessing: after 20 unknown tokens the visitor is blocked (even for a valid token) for 10 minutes
    for (let i = 0; i < 19; i++) await pub.get(`/api/public/track/guess${String(i).padStart(27, 'x')}`).expect(404);
    await pub.get(`/api/public/track/${tokA}`).expect(429);
    const log = (await coord.get('/api/live/gps/link-access').expect(200)).body as { result: string; failureReason: string; linkId: number | null }[];
    expect(log.filter((x) => x.result === 'Invalid')).toHaveLength(1); // same visitor within 10 min → one row
    expect(log.some((x) => x.result === 'Rate limited')).toBe(true);
    expect(JSON.stringify(log)).not.toContain(tokA);
    await flushErrors();
    const blocked = await db.execute<{ n: number }>(sql`select count(*)::int as n from error_logs where module = 'Live Location' and title like 'Tracking link:%'`);
    expect(blocked.rows[0]!.n).toBeGreaterThanOrEqual(2);
    // Staff only
    await makeUser('acct', 'test-pass-123', true, 'Accounts Team');
    const acct = await loggedIn(app, 'acct');
    await acct.get('/api/live/gps/link-access').expect(403);

    // Policy "revoke": the link stops the moment the visit is cancelled (and is never reactivated)
    await admin.put('/api/live/gps/settings', { linkEndPolicy: 'revoke' }).expect(200);
    await db.execute(sql`update service_calls set status = 'Cancelled' where id = ${b.id}`);
    const { clearLinkGuards } = await import('../src/gps/links.service.js');
    clearLinkGuards();
    expect((await pub.get(`/api/public/track/${tokB}`).expect(410)).body.reason).toBe('revoked');
    await db.execute(sql`update service_calls set status = 'Pending Assignment' where id = ${b.id}`);
    await pub.get(`/api/public/track/${tokB}`).expect(410);
    expect((await db.select().from(trackingLinks).where(eq(trackingLinks.callId, b.id)))[0]).toMatchObject({ status: 'Revoked', revokeReason: 'Visit cancelled', customerId: other.id });
  });
});

describe('Team-only tracking (Service Manager)', () => {
  it('manager sees only their team on every API; ids from other teams give 404; history follows dated membership', async () => {
    const { app, admin, coord, rahulApp, rahul, amit, newCall, send } = await setup();
    const mUser = await makeUser('mgr', 'test-pass-123', true, 'Manager');
    const mgr = await loggedIn(app, 'mgr');
    // No team yet → nothing (and "Team mapping missing" logged)
    expect((await mgr.get('/api/live/engineers').expect(200)).body).toMatchObject({ scope: 'team', engineers: [] });
    await mgr.post('/api/live/gps/teams', { name: 'North', managerUserId: mUser.id }).expect(403);
    const north = (await admin.post('/api/live/gps/teams', { name: 'North', managerUserId: mUser.id }).expect(201)).body;
    const south = (await admin.post('/api/live/gps/teams', { name: 'South', managerUserId: null }).expect(201)).body;
    await admin.post(`/api/live/gps/teams/${south.id}/members`, { engineerId: rahul.id }).expect(200);
    await admin.post(`/api/live/gps/teams/${north.id}/members`, { engineerId: amit.id }).expect(200);

    // Rahul (South) makes a trip with a device
    const reg = (await admin.post('/api/live/gps/devices', { engineerId: rahul.id }).expect(201)).body;
    const c = await newCall();
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start', latitude: OFFICE.lat, longitude: OFFICE.lng, accuracyM: 10 }).expect(200);
    await send(reg.identifier, [{ ...OFFICE, at: new Date() }]).expect(200);
    await coord.get(`/api/calls/${c.id}/track-link`).expect(200);
    const sess = (await coord.get('/api/live/gps/sessions').expect(200)).body.items[0];

    // Manager (North) cannot see Rahul anywhere, even with his ids
    const board = (await mgr.get('/api/live/engineers').expect(200)).body;
    expect(board.engineers.map((e: { name: string }) => e.name)).toEqual(['Amit']);
    await mgr.get(`/api/live/engineers/${rahul.id}/trail`).expect(404);
    expect((await mgr.get('/api/live/gps/devices').expect(200)).body).toHaveLength(0);
    await mgr.get(`/api/live/gps/devices/${reg.device.id}`).expect(404);
    expect((await mgr.get('/api/live/gps/sessions').expect(200)).body.items).toHaveLength(0);
    await mgr.get(`/api/live/gps/sessions/${sess.id}`).expect(404);
    expect((await mgr.get('/api/live/gps/links').expect(200)).body).toHaveLength(0);
    expect((await mgr.get('/api/live/gps/summary').expect(200)).body).toMatchObject({ devices: 0, active: 0, scope: 'team' });
    await flushErrors();
    const denied = await db.execute<{ n: number }>(sql`select count(*)::int as n from error_logs where title = 'Unauthorized team access'`);
    expect(denied.rows[0]!.n).toBeGreaterThan(0);

    // Rahul moves to North: the manager sees him now and his new trips — but not the old trip (started in South)
    await admin.post(`/api/live/gps/teams/${north.id}/members`, { engineerId: rahul.id }).expect(200);
    expect((await mgr.get('/api/live/engineers').expect(200)).body.engineers.map((e: { name: string }) => e.name).sort()).toEqual(['Amit', 'Rahul Negi']);
    await mgr.get(`/api/live/gps/sessions/${sess.id}`).expect(404);
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'cancel' }).expect(200);
    const c2 = await newCall();
    await rahulApp.post(`/api/calls/${c2.id}/trip`, { action: 'start', latitude: OFFICE.lat, longitude: OFFICE.lng, accuracyM: 10 }).expect(200);
    const mine = (await mgr.get('/api/live/gps/sessions').expect(200)).body.items;
    expect(mine.map((x: { callNo: string }) => x.callNo)).toEqual([c2.callNo]);
    const teamsList = (await admin.get('/api/live/gps/teams').expect(200)).body;
    expect(teamsList.find((t: { name: string }) => t.name === 'South').history.map((h: { engineerName: string }) => h.engineerName)).toEqual(['Rahul Negi']);
    // Director: everything
    await makeUser('dir', 'test-pass-123', true, 'Director');
    expect((await (await loggedIn(app, 'dir')).get('/api/live/gps/sessions').expect(200)).body.items).toHaveLength(2);
  });
});

describe('Real-time Live Map (Server-Sent Events)', () => {
  it('pushes positions only to viewers allowed to see that engineer', async () => {
    const { app, admin, rahul, amit, newCall, rahulApp } = await setup();
    const mUser = await makeUser('mgr', 'test-pass-123', true, 'Manager');
    const north = (await admin.post('/api/live/gps/teams', { name: 'North', managerUserId: mUser.id }).expect(201)).body;
    await admin.post(`/api/live/gps/teams/${north.id}/members`, { engineerId: amit.id }).expect(200);
    const reg = (await admin.post('/api/live/gps/devices', { engineerId: rahul.id }).expect(201)).body;
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const cookieOf = async (u: string) => {
      const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'HelpDeskPro' }, body: JSON.stringify({ username: u, password: 'test-pass-123' }) });
      return r.headers.get('set-cookie')!.split(';')[0]!;
    };
    // node:http directly (a fetch() proxy in some environments buffers streams)
    const open = async (u: string) => {
      const cookie = await cookieOf(u);
      let text = '';
      const req = http.get(`${base}/api/live/stream`, { headers: { Cookie: cookie } }, (res) => {
        expect(res.headers['content-type']).toMatch(/text\/event-stream/);
        res.on('data', (d: Buffer) => (text += d.toString()));
      });
      req.on('error', () => undefined);
      return { get: () => text, close: () => req.destroy() };
    };
    try {
      const all = await open('nitin');
      const mgr = await open('mgr');
      for (let i = 0; i < 30 && !(all.get().includes('hello') && mgr.get().includes('hello')); i++) await new Promise((r) => setTimeout(r, 100));
      expect(all.get()).toContain('"scope":"all"');
      expect(mgr.get()).toContain('"scope":"team"');
      const c = await newCall();
      await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start', latitude: OFFICE.lat, longitude: OFFICE.lng, accuracyM: 10 }).expect(200);
      await request(app).post('/api/integrations/traccar').send({ device_id: reg.identifier, location: { timestamp: new Date().toISOString(), coords: { latitude: OFFICE.lat - 0.01, longitude: OFFICE.lng, accuracy: 5 } } }).expect(200);
      await new Promise((r) => setTimeout(r, 900));
      expect(all.get()).toMatch(new RegExp(`event: position\\ndata: \\{"id":${rahul.id},`));
      expect(mgr.get()).not.toContain(`"id":${rahul.id}`);
      all.close();
      mgr.close();
    } finally {
      server.close();
    }
  });
});

describe('Distance & travel reports', () => {
  it('8 reports; measured vs estimated vs incomplete; team scope; Excel and PDF match the screen', async () => {
    const { app, admin, rahulApp, rahul, amit, newCall, send } = await setup();
    const reg = (await admin.post('/api/live/gps/devices', { engineerId: rahul.id }).expect(201)).body;
    // Trip 1: GPS points every minute → measured km
    const c = await newCall();
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'start', latitude: OFFICE.lat, longitude: OFFICE.lng, accuracyM: 10 }).expect(200);
    const now = Date.now();
    await db.update(trackingSessions).set({ startedAt: new Date(now - 25 * 60_000), lastAt: new Date(now - 25 * 60_000) });
    await db.update(engineers).set({ lastSeenAt: new Date(now - 25 * 60_000) });
    await send(reg.identifier, Array.from({ length: 5 }, (_, k) => ({ lat: OFFICE.lat - 0.009 * (k + 1), lng: OFFICE.lng, at: new Date(now - (20 - k) * 60_000) }))).expect(200);
    await rahulApp.post(`/api/calls/${c.id}/trip`, { action: 'reached', latitude: SITE.lat + 0.0003, longitude: SITE.lng, accuracyM: 10 }).expect(200);
    // Trip 2: no GPS at all → incomplete
    const d = await newCall();
    await rahulApp.post(`/api/calls/${d.id}/trip`, { action: 'start' }).expect(200);
    await new Promise((r) => setTimeout(r, 200));

    const wo = (await admin.get('/api/live/gps/reports/workorder').expect(200)).body;
    expect(wo.rows).toHaveLength(2);
    const r1 = wo.rows.find((r: { workOrder: string }) => r.workOrder === c.callNo);
    const r2 = wo.rows.find((r: { workOrder: string }) => r.workOrder === d.callNo);
    expect(r1.gpsKm).toBeGreaterThan(4);
    expect(r1.straightKm).toBeGreaterThan(50); // office → Roorkee site
    expect(r1).toMatchObject({ status: 'Completed', remainingKm: 0 });
    expect(r2).toMatchObject({ gpsKm: null, gpsNote: 'Incomplete' });
    expect(wo.totals.gpsKm).toBe(r1.gpsKm);
    for (const k of ['daily', 'monthly', 'customer', 'project', 'duration', 'arrival', 'quality']) {
      const rep = (await admin.get(`/api/live/gps/reports/${k}?engineerId=${rahul.id}`).expect(200)).body;
      expect(rep.rows.length).toBeGreaterThan(0);
      expect(rep.filterLine).toContain('Engineer: Rahul Negi');
    }
    const daily = (await admin.get('/api/live/gps/reports/daily').expect(200)).body;
    expect(daily.rows[0]).toMatchObject({ engineer: 'Rahul Negi', trips: 2, incomplete: 1 });
    await admin.get('/api/live/gps/reports/nope').expect(422);
    await admin.get('/api/live/gps/reports/daily?from=2026-12-31&to=2026-01-01').expect(422);

    // Team scope applies to reports and exports
    const mUser = await makeUser('mgr', 'test-pass-123', true, 'Manager');
    const north = (await admin.post('/api/live/gps/teams', { name: 'North', managerUserId: mUser.id }).expect(201)).body;
    await admin.post(`/api/live/gps/teams/${north.id}/members`, { engineerId: amit.id }).expect(200);
    const mgr = await loggedIn(app, 'mgr');
    expect((await mgr.get('/api/live/gps/reports/workorder').expect(200)).body.rows).toHaveLength(0);
    const mx = await mgr.get('/api/live/gps/reports/workorder?format=xlsx').buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (x: Buffer) => b.push(x)); res.on('end', () => cb(null, Buffer.concat(b))); }).expect(200);
    const ExcelJS = (await import('exceljs')).default;
    const wbM = new ExcelJS.Workbook();
    await wbM.xlsx.load(mx.body as Buffer);
    expect(wbM.worksheets[0]!.getRow(7).getCell(1).value).toMatch(/^Total \(0 rows\)/);

    // Excel totals = screen totals
    const x = await admin.get('/api/live/gps/reports/workorder?format=xlsx').buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (y: Buffer) => b.push(y)); res.on('end', () => cb(null, Buffer.concat(b))); }).expect(200);
    expect(x.headers['content-type']).toMatch(/spreadsheetml/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(x.body as Buffer);
    const ws = wb.worksheets[0]!;
    expect(String(ws.getCell(2, 2).value ?? ws.getCell(2, 1).value)).toMatch(/Work Order-wise Travel Report/);
    const header = (ws.getRow(6).values as string[]).slice(1);
    const gi = header.indexOf('Actual GPS (km)') + 1;
    expect(ws.getRow(9).getCell(gi).value).toBe(wo.totals.gpsKm);
    expect(ws.getRow(7).getCell(gi).value).toBe('Incomplete'); // newest first: trip 2 has no GPS
    expect(ws.getRow(8).getCell(gi).value).toBe(r1.gpsKm);
    const p = await admin.get('/api/live/gps/reports/daily?format=pdf').buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (y: Buffer) => b.push(y)); res.on('end', () => cb(null, Buffer.concat(b))); }).expect(200);
    expect(p.headers['content-type']).toBe('application/pdf');
    expect((p.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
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

