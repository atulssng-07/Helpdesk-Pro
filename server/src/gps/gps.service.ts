/**
 * Live Engineer Tracking — background GPS from the free Traccar Client app, straight into HelpDesk Pro.
 *
 *  Phone (Traccar Client) ──HTTPS──▶ /api/gps/traccar ──▶ device check ──▶ active visit? ──▶ GPS validation ──▶ store
 *
 *  - Device: registered by an Admin for one engineer; the device identifier is a random secret shown once
 *    (only its SHA-256 is stored). The first message from the phone verifies it (Pending → Active).
 *  - Privacy: with "only during an active visit" (default) a position is stored only while the engineer has an
 *    active tracking session (Start Visit → Reached). Off duty, the phone only tells us it is online.
 *  - Validation: future / day-old fixes, mock locations, poor accuracy, out-of-order times and impossible jumps
 *    are kept out of the distance and the marker (rejected points are kept with the reason, for diagnosis).
 *  - Sessions: started by Start Visit, ended by Reached / Cancel / call completed or cancelled / reassignment /
 *    no GPS for hours (abandoned). Measured GPS km (validated points) and estimated road km are kept apart.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { appSettings, callEngineers, customers, engineerLocations, engineers, gpsDeviceEvents, gpsDevices, serviceCalls, sites, trackingSessions, users, type User } from '../db/schema.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { notify } from '../notifications/notifications.service.js';
import { captureError } from '../errors/capture.js';
import { metresBetween, round6, type Point } from '../maps/geo.js';
import { engineerCond, sessionCond, type Scope } from './scope.js';
import { emitLive } from './live-events.js';
import { roadDistance } from '../maps/routing.js';
import type { MapsDeps } from '../maps/travel.service.js';

// ---- Settings ------------------------------------------------------------------------------------------------------

export type GpsSettings = {
  enabled: boolean;
  onlyDuringVisit: boolean; // privacy: store positions only during an active visit
  maxAccuracyM: number; // worse fixes are not used
  maxSpeedKmh: number; // faster implied movement = GPS jump
  minMoveM: number; // smaller moves are not stored (fewer writes)
  staleMinutes: number; // older last position = shown as stale, never as live
  abandonHours: number; // active session without GPS this long → Abandoned
  arrivalDetection: boolean; // notify when GPS enters the site geo-fence (engineer still confirms Reached)
  requireDevice: boolean; // Start Visit only with a registered, verified device
  // Customer tracking link
  linkExpiryHours: number; // link stops this long after the visit is completed / cancelled
  teamScopedRoles: string[]; // these roles see only engineers in teams they manage
  linkEndPolicy: 'expire' | 'revoke'; // revoke = stops as soon as the visit is completed / cancelled
  showEngineerName: boolean;
  showDistance: boolean;
  showEta: boolean;
  showOfficePhone: boolean;
};
export const GPS_DEFAULTS: GpsSettings = { enabled: true, onlyDuringVisit: true, maxAccuracyM: 100, maxSpeedKmh: 150, minMoveM: 15, staleMinutes: 10, abandonHours: 8, arrivalDetection: true, requireDevice: false, linkExpiryHours: 24, teamScopedRoles: ['Manager'], linkEndPolicy: 'expire', showEngineerName: true, showDistance: true, showEta: true, showOfficePhone: true };
const KEY = 'gps_tracking';
let cache: { at: number; s: GpsSettings } | null = null;
/** Tests: forget cached settings after the database is reset. */
export const clearGpsSettingsCache = () => void (cache = null);

export async function getGpsSettings(db: Db): Promise<GpsSettings> {
  if (cache && Date.now() - cache.at < 30_000) return cache.s;
  const [r] = await db.select({ v: appSettings.value }).from(appSettings).where(eq(appSettings.key, KEY));
  let s = GPS_DEFAULTS;
  try {
    if (r) s = { ...GPS_DEFAULTS, ...(JSON.parse(r.v) as Partial<GpsSettings>) };
  } catch {
    /* defaults */
  }
  cache = { at: Date.now(), s };
  return s;
}
const settingsSchema = z.object({
  enabled: z.boolean(), onlyDuringVisit: z.boolean(), maxAccuracyM: z.number().int().min(10).max(1000), maxSpeedKmh: z.number().int().min(40).max(400), minMoveM: z.number().int().min(0).max(200),
  staleMinutes: z.number().int().min(2).max(120), abandonHours: z.number().int().min(1).max(48), arrivalDetection: z.boolean(), requireDevice: z.boolean(),
  linkExpiryHours: z.number().int().min(1).max(168), teamScopedRoles: z.array(z.string().trim().min(1).max(60)).max(20), linkEndPolicy: z.enum(['expire', 'revoke']), showEngineerName: z.boolean(), showDistance: z.boolean(), showEta: z.boolean(), showOfficePhone: z.boolean(),
});
export async function saveGpsSettings(db: Db, raw: unknown) {
  const p = settingsSchema.safeParse({ ...GPS_DEFAULTS, ...((raw ?? {}) as object) });
  if (!p.success) {
    const f: Record<string, string> = {};
    for (const i of p.error.issues) f[String(i.path[0])] ??= 'Value out of range.';
    throw invalid(f);
  }
  const v = JSON.stringify(p.data);
  await db.insert(appSettings).values({ key: KEY, value: v }).onConflictDoUpdate({ target: appSettings.key, set: { value: v, updatedAt: new Date() } });
  cache = null;
  return p.data;
}

// ---- Devices -------------------------------------------------------------------------------------------------------

const hashId = (s: string) => createHash('sha256').update(s.trim()).digest('hex');
/** Easy to type on a phone: lowercase letters and digits, no look-alikes (0/o, 1/l). */
function newIdentifier() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = 'dz';
  for (let i = 0; i < 14; i++) s += abc[randomInt(abc.length)];
  return s;
}
const devEvent = (db: Db, deviceId: number, action: string, detail: string, byUser: number | null) => db.insert(gpsDeviceEvents).values({ deviceId, action, detail, byUser });

export async function listDevices(db: Db, staleMinutes: number, scope: Scope = { kind: 'all' }) {
  const rows = await db
    .select({ d: gpsDevices, engineerName: engineers.engineerName, employeeId: engineers.erpnextEmployeeId, engineerStatus: engineers.status, registeredByName: users.fullName })
    .from(gpsDevices)
    .innerJoin(engineers, eq(engineers.id, gpsDevices.engineerId))
    .leftJoin(users, eq(users.id, gpsDevices.registeredBy))
    .where(engineerCond(scope, gpsDevices.engineerId))
    .orderBy(asc(sql`case ${gpsDevices.status} when 'Active' then 0 when 'Pending' then 1 else 2 end`), asc(engineers.engineerName), desc(gpsDevices.id));
  const now = Date.now();
  return rows.map(({ d, ...r }) => {
    const { identifierHash: _h, ...dev } = d;
    const onlineAge = d.lastOnlineAt ? (now - d.lastOnlineAt.getTime()) / 60_000 : null;
    return { ...dev, ...r, connection: d.status !== 'Active' ? d.status : onlineAge === null ? 'Never connected' : onlineAge <= staleMinutes ? 'Online' : onlineAge <= 24 * 60 ? 'Offline' : 'Offline (1 day+)' };
  });
}

const regSchema = z.object({
  engineerId: z.number().int().positive(),
  deviceName: z.string().trim().max(140).default(''),
  platform: z.enum(['Android', 'iOS']).default('Android'),
  model: z.string().trim().max(140).default(''),
  mobile: z.string().trim().max(20).default(''),
  remarks: z.string().trim().max(1000).default(''),
});
/** Register (or replace) the engineer's phone. Returns the identifier ONCE. */
export async function registerDevice(db: Db, raw: unknown, me: User, opts: { replace?: boolean } = {}) {
  const p = regSchema.safeParse(raw ?? {});
  if (!p.success) throw invalid({ engineerId: 'Choose an engineer.' });
  const i = p.data;
  const [e] = await db.select().from(engineers).where(and(eq(engineers.id, i.engineerId), isNull(engineers.deletedAt))).limit(1);
  if (!e) throw invalid({ engineerId: 'Engineer not found.' });
  if (e.status === 'Left') throw invalid({ engineerId: 'This engineer has left.' });
  if (i.mobile && !/^\+?[0-9 -]{10,16}$/.test(i.mobile)) throw invalid({ mobile: 'Enter a valid mobile number.' });
  const identifier = newIdentifier();
  const out = await db.transaction(async (tx) => {
    const [live] = await tx.select().from(gpsDevices).where(and(eq(gpsDevices.engineerId, e.id), inArray(gpsDevices.status, ['Pending', 'Active']))).for('update');
    if (live && !opts.replace) throw new HttpError(409, `${e.engineerName} already has a device (${live.deviceName || `…${live.identifierHint}`}). Use Replace device.`);
    if (live) await tx.update(gpsDevices).set({ status: 'Replaced', disabledAt: new Date() }).where(eq(gpsDevices.id, live.id));
    const [d] = await tx
      .insert(gpsDevices)
      .values({ engineerId: e.id, deviceName: i.deviceName || `${e.engineerName}'s phone`, identifierHash: hashId(identifier), identifierHint: identifier.slice(-4), platform: i.platform, model: i.model, mobile: i.mobile || e.mobile || '', remarks: i.remarks, registeredBy: me.id })
      .returning();
    if (live) {
      await tx.update(gpsDevices).set({ replacedById: d!.id }).where(eq(gpsDevices.id, live.id));
      await tx.insert(gpsDeviceEvents).values({ deviceId: live.id, action: 'Replaced', detail: `Replaced by device …${identifier.slice(-4)}`, byUser: me.id });
    }
    await tx.insert(gpsDeviceEvents).values({ deviceId: d!.id, action: live ? 'Registered (replacement)' : 'Registered', detail: `${i.platform}${i.model ? `, ${i.model}` : ''}`, byUser: me.id });
    return d!;
  });
  return { device: { ...out, identifierHash: undefined }, identifier };
}

export async function setDeviceStatus(db: Db, id: number, action: 'disable' | 'enable', me: User, reason = '') {
  const [d] = await db.select().from(gpsDevices).where(eq(gpsDevices.id, id));
  if (!d) throw notFound('Device');
  if (action === 'disable') {
    if (d.status === 'Disabled' || d.status === 'Replaced') return d;
    await db.update(gpsDevices).set({ status: 'Disabled', disabledAt: new Date() }).where(eq(gpsDevices.id, id));
    await devEvent(db, id, 'Disabled', reason.slice(0, 500), me.id);
  } else {
    if (d.status !== 'Disabled') throw new HttpError(409, `This device is ${d.status}.`);
    const [other] = await db.select({ id: gpsDevices.id }).from(gpsDevices).where(and(eq(gpsDevices.engineerId, d.engineerId), inArray(gpsDevices.status, ['Pending', 'Active'])));
    if (other) throw new HttpError(409, 'The engineer already has another working device. Disable it first.');
    await db.update(gpsDevices).set({ status: d.verifiedAt ? 'Active' : 'Pending', disabledAt: null }).where(eq(gpsDevices.id, id));
    await devEvent(db, id, 'Enabled', reason.slice(0, 500), me.id);
  }
  const [after] = await db.select().from(gpsDevices).where(eq(gpsDevices.id, id));
  return { ...after!, identifierHash: undefined };
}

export async function deviceDetail(db: Db, id: number) {
  const [d] = await db.select({ d: gpsDevices, engineerName: engineers.engineerName }).from(gpsDevices).innerJoin(engineers, eq(engineers.id, gpsDevices.engineerId)).where(eq(gpsDevices.id, id));
  if (!d) throw notFound('Device');
  const events = await db.select({ id: gpsDeviceEvents.id, action: gpsDeviceEvents.action, detail: gpsDeviceEvents.detail, at: gpsDeviceEvents.at, byName: users.fullName }).from(gpsDeviceEvents).leftJoin(users, eq(users.id, gpsDeviceEvents.byUser)).where(eq(gpsDeviceEvents.deviceId, id)).orderBy(desc(gpsDeviceEvents.id)).limit(100);
  // "Test GPS": the last few positions this device sent (stored ones only)
  const recent = await db
    .select({ lat: engineerLocations.latitude, lng: engineerLocations.longitude, at: engineerLocations.recordedAt, accuracyM: engineerLocations.accuracyM, quality: engineerLocations.quality, batteryPct: engineerLocations.batteryPct, sessionId: engineerLocations.sessionId })
    .from(engineerLocations)
    .where(eq(engineerLocations.deviceId, id))
    .orderBy(desc(engineerLocations.recordedAt))
    .limit(10);
  const { identifierHash: _h, ...dev } = d.d;
  return { device: { ...dev, engineerName: d.engineerName }, events, recent };
}

// ---- Sessions ------------------------------------------------------------------------------------------------------

const newRef = () => `TRK-${randomBytes(5).toString('hex').toUpperCase()}`;
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Start Visit: one active session per engineer (a new visit ends an unfinished one). Idempotent per call. */
export async function startSession(db: Db | Tx, callId: number, engineerId: number, userId: number | null, here: Point | null) {
  const [same] = await db.select().from(trackingSessions).where(and(eq(trackingSessions.callId, callId), eq(trackingSessions.engineerId, engineerId), eq(trackingSessions.status, 'Active')));
  if (same) return same;
  const now = new Date();
  await db.update(trackingSessions).set({ status: 'Cancelled', endedAt: now, endReason: 'Another visit was started' }).where(and(eq(trackingSessions.engineerId, engineerId), eq(trackingSessions.status, 'Active')));
  const [dev] = await db.select({ id: gpsDevices.id }).from(gpsDevices).where(and(eq(gpsDevices.engineerId, engineerId), inArray(gpsDevices.status, ['Pending', 'Active'])));
  const [site] = await db.select({ lat: sites.latitude, lng: sites.longitude }).from(serviceCalls).innerJoin(sites, eq(sites.id, serviceCalls.siteId)).where(eq(serviceCalls.id, callId));
  const [s] = await db
    .insert(trackingSessions)
    .values({ ref: newRef(), callId, engineerId, deviceId: dev?.id ?? null, startedBy: userId, startedAt: now, startLat: here ? round6(here.lat) : null, startLng: here ? round6(here.lng) : null, destLat: site?.lat ?? null, destLng: site?.lng ?? null, lastLat: here ? round6(here.lat) : null, lastLng: here ? round6(here.lng) : null, lastAt: here ? now : null })
    .onConflictDoNothing()
    .returning();
  if (s) return s;
  const [again] = await db.select().from(trackingSessions).where(and(eq(trackingSessions.callId, callId), eq(trackingSessions.engineerId, engineerId), eq(trackingSessions.status, 'Active')));
  return again!;
}

/** End the engineer's active session for this call (Reached / Cancel). */
export async function endSession(db: Db | Tx, callId: number, engineerId: number, status: 'Completed' | 'Cancelled', reason: string) {
  const now = new Date();
  const [s] = await db
    .update(trackingSessions)
    .set({ status, endedAt: now, endReason: reason.slice(0, 200), ...(status === 'Completed' ? { reachedAt: now } : {}) })
    .where(and(eq(trackingSessions.callId, callId), eq(trackingSessions.engineerId, engineerId), eq(trackingSessions.status, 'Active')))
    .returning();
  return s ?? null;
}

/** Fill in the estimated road distance (start → site) after a session ends. */
export async function addRoadDistance(deps: MapsDeps, sessionId: number) {
  const [s] = await deps.db.select().from(trackingSessions).where(eq(trackingSessions.id, sessionId));
  if (!s || s.startLat == null || s.startLng == null || s.destLat == null || s.destLng == null) return;
  const d = await roadDistance(deps.db, deps.config.maps, { lat: s.startLat, lng: s.startLng }, { lat: s.destLat, lng: s.destLng }, deps.routingFetch).catch(() => null);
  if (d) await deps.db.update(trackingSessions).set({ roadKm: d.km, roadMethod: d.method }).where(eq(trackingSessions.id, sessionId));
}

/** Background clean-up: sessions whose call ended, whose engineer was taken off the call, or that went silent. */
export async function cleanupSessions(db: Db) {
  const s = await getGpsSettings(db);
  const now = new Date();
  const ended = await db.execute<{ id: number }>(sql`
    update tracking_sessions t set status = case when c.status = 'Completed' then 'Completed' else 'Cancelled' end, ended_at = now(),
      end_reason = case when c.status = 'Completed' then 'Call completed' else 'Call ' || c.status end
    from service_calls c where c.id = t.call_id and t.status = 'Active' and (c.status in ('Completed', 'Cancelled') or c.deleted_at is not null)
    returning t.id`);
  const reassigned = await db.execute<{ id: number }>(sql`
    update tracking_sessions t set status = 'Cancelled', ended_at = now(), end_reason = 'Engineer reassigned'
    where t.status = 'Active' and not exists (select 1 from call_engineers ce where ce.call_id = t.call_id and ce.engineer_id = t.engineer_id)
    returning t.id`);
  const cutoff = new Date(now.getTime() - s.abandonHours * 3_600_000);
  const abandoned = await db
    .update(trackingSessions)
    .set({ status: 'Abandoned', endedAt: now, endReason: `No GPS for ${s.abandonHours} hours` })
    .where(and(eq(trackingSessions.status, 'Active'), sql`coalesce(${trackingSessions.lastAt}, ${trackingSessions.startedAt}) < ${cutoff}`))
    .returning({ id: trackingSessions.id });
  return { ended: ended.rows.length, reassigned: reassigned.rows.length, abandoned: abandoned.length };
}

// ---- Receiving positions (Traccar Client) -------------------------------------------------------------------------

export type Fix = { lat: number; lng: number; accuracyM: number | null; speedKmh: number | null; heading: number | null; at: Date; batteryPct: number | null; charging: boolean | null; mock: boolean };
const num = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
function parseTime(v: unknown): Date | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return new Date(n > 1e12 ? n : n * 1000); // ms or seconds
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Both formats: the current Traccar Client (JSON: device_id + location{coords, battery}) and the OsmAnd query string. */
export function parseTraccar(query: Record<string, unknown>, body: unknown): { deviceId: string; fixes: Fix[] } {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  if (b.location || b.device_id) {
    const deviceId = String(b.device_id ?? query.id ?? query.deviceid ?? '').trim();
    const locs = (Array.isArray(b.location) ? b.location : [b.location]).filter((l): l is Record<string, unknown> => !!l && typeof l === 'object');
    const fixes: Fix[] = [];
    for (const l of locs) {
      const c = (l.coords ?? {}) as Record<string, unknown>;
      const bat = (l.battery ?? {}) as Record<string, unknown>;
      const lat = num(c.latitude);
      const lng = num(c.longitude);
      const at = parseTime(l.timestamp);
      if (lat === null || lng === null || !at) continue;
      const sp = num(c.speed);
      const lvl = num(bat.level);
      fixes.push({ lat, lng, accuracyM: num(c.accuracy), speedKmh: sp !== null && sp >= 0 ? sp * 3.6 : null, heading: num(c.heading), at, batteryPct: lvl !== null && lvl >= 0 ? Math.round(lvl <= 1 ? lvl * 100 : lvl) : null, charging: typeof bat.is_charging === 'boolean' ? bat.is_charging : null, mock: l.mock === true });
    }
    return { deviceId, fixes };
  }
  const q = { ...b, ...query } as Record<string, unknown>;
  const deviceId = String(q.id ?? q.deviceid ?? '').trim();
  let lat = num(q.lat);
  let lng = num(q.lon);
  if ((lat === null || lng === null) && typeof q.location === 'string') [lat, lng] = q.location.split(',').map((x) => num(x)) as [number | null, number | null];
  const at = parseTime(q.timestamp) ?? new Date();
  const sp = num(q.speed); // OsmAnd: knots
  const batt = num(q.batt);
  if (lat === null || lng === null) return { deviceId, fixes: [] };
  return { deviceId, fixes: [{ lat, lng, accuracyM: num(q.accuracy), speedKmh: sp !== null && sp >= 0 ? sp * 1.852 : null, heading: num(q.bearing ?? q.heading), at, batteryPct: batt !== null ? Math.round(batt) : null, charging: q.charge === undefined ? null : String(q.charge) === 'true', mock: String(q.mock ?? '') === 'true' }] };
}

/** Classify one fix against the previous accepted one. null = valid. */
export function judge(f: Fix, prev: { lat: number; lng: number; at: Date } | null, s: GpsSettings, now = Date.now()): 'stale' | 'future' | 'invalid' | 'mock' | 'poor_accuracy' | 'out_of_order' | 'duplicate' | 'jump' | 'still' | null {
  if (!(f.lat >= -90 && f.lat <= 90 && f.lng >= -180 && f.lng <= 180) || (f.lat === 0 && f.lng === 0)) return 'invalid';
  if (f.at.getTime() > now + 120_000) return 'future';
  if (f.at.getTime() < now - 86_400_000) return 'stale';
  if (f.mock) return 'mock';
  if (f.accuracyM !== null && f.accuracyM > s.maxAccuracyM) return 'poor_accuracy';
  if (!prev) return null;
  const dt = (f.at.getTime() - prev.at.getTime()) / 1000;
  const d = metresBetween(prev, f);
  if (dt < 0) return 'out_of_order';
  if (dt === 0) return 'duplicate';
  if (d > 200 && (d / dt) * 3.6 > s.maxSpeedKmh) return 'jump';
  if (d < s.minMoveM) return 'still';
  return null;
}
const NOT_STORED = new Set(['stale', 'future', 'invalid', 'duplicate', 'still']);

export async function ingestTraccar(deps: MapsDeps, query: Record<string, unknown>, body: unknown, ip: string) {
  const { db } = deps;
  const { deviceId, fixes } = parseTraccar(query, body);
  if (!deviceId) throw new HttpError(400, 'Missing device identifier.');
  const [dev] = await db.select().from(gpsDevices).where(eq(gpsDevices.identifierHash, hashId(deviceId)));
  if (!dev || dev.status === 'Disabled' || dev.status === 'Replaced') {
    captureError({
      title: dev ? `GPS from a ${dev.status.toLowerCase()} device` : 'GPS from an unknown device',
      message: dev ? `A phone with a ${dev.status.toLowerCase()} device identifier (…${dev.identifierHint}) is still sending. Switch Traccar Client off on that phone, or register it again.` : `Traccar Client on some phone uses an identifier that is not registered (ends …${deviceId.slice(-4)}). Register the device, or fix the Device identifier in the app.`,
      category: 'Integration', severity: 'Low', source: 'API', module: 'Live Location', field: 'deviceIdentifier', recordId: dev?.id ?? '', operation: `Traccar Client from ${ip}`,
    });
    throw new HttpError(dev ? 403 : 404, dev ? 'Device disabled.' : 'Unknown device.');
  }
  const s = await getGpsSettings(db);
  const now = new Date();
  const lastFix = fixes.at(-1);
  // Device heartbeat (also verifies a new device)
  await db
    .update(gpsDevices)
    .set({
      lastOnlineAt: now, ...(lastFix ? { lastPositionAt: lastFix.at, lastAccuracyM: lastFix.accuracyM === null ? null : Math.round(lastFix.accuracyM), lastBatteryPct: lastFix.batteryPct, lastCharging: lastFix.charging } : {}),
      ...(dev.status === 'Pending' ? { status: 'Active', verifiedAt: now } : {}),
      messagesToday: sql`case when ${gpsDevices.lastOnlineAt}::date = current_date then ${gpsDevices.messagesToday} + 1 else 1 end`,
    })
    .where(eq(gpsDevices.id, dev.id));
  if (dev.status === 'Pending') await devEvent(db, dev.id, 'Verified', 'First message received from Traccar Client', null);
  if (!s.enabled || !fixes.length) return { ok: true, stored: 0 };

  const sorted = [...fixes].sort((a, b) => a.at.getTime() - b.at.getTime());
  const result = await db.transaction(async (tx) => {
    const [sess] = await tx.select().from(trackingSessions).where(and(eq(trackingSessions.engineerId, dev.engineerId), eq(trackingSessions.status, 'Active'))).for('update');
    if (!sess && s.onlyDuringVisit) return { stored: 0, rejected: 0, session: null as typeof sess | null, arrived: false }; // off duty: nothing kept
    let prev = sess?.lastAt && sess.lastLat != null && sess.lastLng != null ? { lat: sess.lastLat, lng: sess.lastLng, at: sess.lastAt } : null;
    // Without a session, compare with the engineer's last stored point
    if (!sess) {
      const [e] = await tx.select({ lat: engineers.lastLatitude, lng: engineers.lastLongitude, at: engineers.lastSeenAt }).from(engineers).where(eq(engineers.id, dev.engineerId));
      if (e?.lat != null && e.lng != null && e.at) prev = { lat: e.lat, lng: e.lng, at: e.at };
    }
    const rows: (typeof engineerLocations.$inferInsert)[] = [];
    let km = 0;
    let valid = 0;
    let rejected = 0;
    let best: Fix | null = null;
    let lastSeen: Date | null = null;
    for (const f of sorted) {
      // Privacy: nothing from before Start Visit (an offline batch may hold earlier, off-duty points)
      if (sess && f.at.getTime() < sess.startedAt.getTime() - 60_000) {
        rejected++;
        continue;
      }
      const q = judge(f, prev, s);
      if (q === 'still') {
        lastSeen = f.at; // still here: fresh, but nothing to store
        continue;
      }
      if (q && NOT_STORED.has(q)) {
        if (q !== 'duplicate') rejected++;
        continue;
      }
      rows.push({ engineerId: dev.engineerId, latitude: round6(f.lat), longitude: round6(f.lng), accuracyM: f.accuracyM === null ? null : Math.round(f.accuracyM), speedKmh: f.speedKmh === null ? null : Math.round(f.speedKmh * 10) / 10, heading: f.heading === null ? null : Math.round(f.heading) % 360, recordedAt: f.at, source: 'Traccar', callId: sess?.callId ?? null, deviceId: dev.id, sessionId: sess?.id ?? null, quality: q, batteryPct: f.batteryPct });
      if (q) {
        rejected++;
        continue;
      }
      if (prev) km += metresBetween(prev, f) / 1000;
      prev = { lat: f.lat, lng: f.lng, at: f.at };
      best = f;
      valid++;
    }
    if (rows.length) await tx.insert(engineerLocations).values(rows);
    const seen = best?.at ?? lastSeen;
    let arrived = false;
    if (sess) {
      let arrival: Date | null = null;
      if (best && s.arrivalDetection && !sess.arrivalDetectedAt && sess.destLat != null && sess.destLng != null) {
        const [site] = await tx.select({ r: sites.geofenceM }).from(serviceCalls).innerJoin(sites, eq(sites.id, serviceCalls.siteId)).where(eq(serviceCalls.id, sess.callId));
        if (metresBetween(best, { lat: sess.destLat, lng: sess.destLng }) <= (site?.r ?? 100)) arrival = best.at;
      }
      arrived = !!arrival;
      await tx
        .update(trackingSessions)
        .set({
          validPoints: sql`${trackingSessions.validPoints} + ${valid}`, rejectedPoints: sql`${trackingSessions.rejectedPoints} + ${rejected}`, gpsKm: sql`${trackingSessions.gpsKm} + ${Math.round(km * 100) / 100}`,
          ...(best ? { lastLat: round6(best.lat), lastLng: round6(best.lng), lastAccuracyM: best.accuracyM === null ? null : Math.round(best.accuracyM) } : {}),
          ...(seen ? { lastAt: seen } : {}),
          ...(arrival ? { arrivalDetectedAt: arrival } : {}),
          ...(!sess.deviceId ? { deviceId: dev.id } : {}),
          ...(sess.startLat == null && best ? { startLat: round6(best.lat), startLng: round6(best.lng) } : {}),
        })
        .where(eq(trackingSessions.id, sess.id));
    }
    // Live map marker: only forward in time
    if (best || lastSeen) {
      const at = (best ?? { at: lastSeen! }).at;
      await tx
        .update(engineers)
        .set({ ...(best ? { lastLatitude: round6(best.lat), lastLongitude: round6(best.lng), lastAccuracyM: best.accuracyM === null ? null : Math.round(best.accuracyM), lastSpeedKmh: best.speedKmh === null ? null : Math.round(best.speedKmh * 10) / 10 } : {}), lastSeenAt: at, lastSource: 'Traccar' })
        .where(and(eq(engineers.id, dev.engineerId), sql`(${engineers.lastSeenAt} is null or ${engineers.lastSeenAt} < ${at})`));
    }
    return { stored: rows.length, rejected, session: sess ?? null, arrived };
  });
  if (result.stored || result.session) emitLive({ engineerId: dev.engineerId, kind: 'position' });
  if (result.arrived && result.session) {
    const [c] = await db.select({ callNo: serviceCalls.callNo, coordinatorId: serviceCalls.coordinatorId, createdBy: serviceCalls.createdBy, name: engineers.engineerName }).from(serviceCalls).innerJoin(engineers, eq(engineers.id, dev.engineerId)).where(eq(serviceCalls.id, result.session.callId));
    if (c) await notify(db, [c.coordinatorId, c.createdBy], { kind: 'trip.arrival', title: `Arrival detected: ${c.name} — ${c.callNo}`, body: 'GPS shows the engineer inside the site geo-fence. The engineer still confirms “Reached”.', link: `/calls/${result.session.callId}`, refModule: 'Call', refId: result.session.callId }, null);
  }
  return { ok: true, stored: result.stored, rejected: result.rejected };
}

// ---- Views ---------------------------------------------------------------------------------------------------------

const sessionCols = {
  id: trackingSessions.id, ref: trackingSessions.ref, status: trackingSessions.status, startedAt: trackingSessions.startedAt, arrivalDetectedAt: trackingSessions.arrivalDetectedAt, reachedAt: trackingSessions.reachedAt, endedAt: trackingSessions.endedAt, endReason: trackingSessions.endReason,
  gpsKm: trackingSessions.gpsKm, roadKm: trackingSessions.roadKm, roadMethod: trackingSessions.roadMethod, validPoints: trackingSessions.validPoints, rejectedPoints: trackingSessions.rejectedPoints, lastAt: trackingSessions.lastAt, lastAccuracyM: trackingSessions.lastAccuracyM,
  callId: trackingSessions.callId, callNo: serviceCalls.callNo, engineerId: trackingSessions.engineerId, engineerName: engineers.engineerName, customerName: customers.customerName, siteName: sites.siteName, deviceId: trackingSessions.deviceId,
};
export async function listSessions(db: Db, q: Record<string, unknown>, scope: Scope = { kind: 'all' }) {
  const conds = [];
  const sc = sessionCond(scope, trackingSessions.engineerId, trackingSessions.startedAt);
  if (sc) conds.push(sc);
  if (q.status) conds.push(eq(trackingSessions.status, String(q.status)));
  if (Number(q.engineerId)) conds.push(eq(trackingSessions.engineerId, Number(q.engineerId)));
  if (q.from) conds.push(gte(trackingSessions.startedAt, new Date(`${String(q.from)}T00:00:00+05:30`)));
  if (q.to) conds.push(lt(trackingSessions.startedAt, new Date(new Date(`${String(q.to)}T00:00:00+05:30`).getTime() + 86_400_000)));
  if (q.q) conds.push(sql`(${serviceCalls.callNo} ilike ${`%${String(q.q)}%`} or ${customers.customerName} ilike ${`%${String(q.q)}%`} or ${trackingSessions.ref} ilike ${`%${String(q.q)}%`})`);
  const page = Math.max(1, Number(q.page) || 1);
  const base = db.select(sessionCols).from(trackingSessions).innerJoin(serviceCalls, eq(serviceCalls.id, trackingSessions.callId)).innerJoin(engineers, eq(engineers.id, trackingSessions.engineerId)).innerJoin(customers, eq(customers.id, serviceCalls.customerId)).innerJoin(sites, eq(sites.id, serviceCalls.siteId));
  const where = conds.length ? and(...conds) : undefined;
  const items = await base.where(where).orderBy(desc(trackingSessions.id)).limit(50).offset((page - 1) * 50);
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(trackingSessions).innerJoin(serviceCalls, eq(serviceCalls.id, trackingSessions.callId)).innerJoin(customers, eq(customers.id, serviceCalls.customerId)).where(where)) as [{ n: number }];
  return { items, total: n, page, pages: Math.max(1, Math.ceil(n / 50)) };
}

export async function sessionDetail(db: Db, id: number, scope: Scope = { kind: 'all' }) {
  const [s] = await db.select({ ...sessionCols, startLat: trackingSessions.startLat, startLng: trackingSessions.startLng, destLat: trackingSessions.destLat, destLng: trackingSessions.destLng, lastLat: trackingSessions.lastLat, lastLng: trackingSessions.lastLng }).from(trackingSessions).innerJoin(serviceCalls, eq(serviceCalls.id, trackingSessions.callId)).innerJoin(engineers, eq(engineers.id, trackingSessions.engineerId)).innerJoin(customers, eq(customers.id, serviceCalls.customerId)).innerJoin(sites, eq(sites.id, serviceCalls.siteId)).where(and(eq(trackingSessions.id, id), sessionCond(scope, trackingSessions.engineerId, trackingSessions.startedAt)));
  if (!s) throw notFound('Tracking session');
  const points = await db.select({ lat: engineerLocations.latitude, lng: engineerLocations.longitude, at: engineerLocations.recordedAt, accuracyM: engineerLocations.accuracyM, speedKmh: engineerLocations.speedKmh, quality: engineerLocations.quality }).from(engineerLocations).where(eq(engineerLocations.sessionId, id)).orderBy(asc(engineerLocations.recordedAt)).limit(5000);
  const rejectedBy: Record<string, number> = {};
  for (const p of points) if (p.quality) rejectedBy[p.quality] = (rejectedBy[p.quality] ?? 0) + 1;
  return { session: s, route: points.filter((p) => !p.quality), rejected: points.filter((p) => p.quality), rejectedBy };
}

/** Dashboard numbers for the tracking pages. */
export async function trackingSummary(db: Db, scope: Scope = { kind: 'all' }) {
  const s = await getGpsSettings(db);
  const eng = scope.kind === 'all' ? sql`true` : scope.engineerIds.length ? sql`engineer_id in ${scope.engineerIds}` : sql`false`;
  const [d] = (
    await db.execute<{ devices: number; online: number; pending: number; active: number; arrived: number; stale: number; today: number; km_today: number }>(sql`
      select (select count(*) from gps_devices where ${eng} and status in ('Pending', 'Active'))::int as devices,
             (select count(*) from gps_devices where ${eng} and status = 'Active' and last_online_at > now() - make_interval(mins => ${s.staleMinutes}))::int as online,
             (select count(*) from gps_devices where ${eng} and status = 'Pending')::int as pending,
             (select count(*) from tracking_sessions where ${eng} and status = 'Active')::int as active,
             (select count(*) from tracking_sessions where ${eng} and status = 'Active' and arrival_detected_at is not null)::int as arrived,
             (select count(*) from tracking_sessions where ${eng} and status = 'Active' and coalesce(last_at, started_at) < now() - make_interval(mins => ${s.staleMinutes}))::int as stale,
             (select count(*) from tracking_sessions where ${eng} and started_at >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata')::int as today,
             (select coalesce(sum(gps_km), 0)::float from tracking_sessions where ${eng} and started_at >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata') as km_today`)
  ).rows;
  return { ...d!, settings: s, scope: scope.kind };
}

/** For the engineer's own job screen: is background GPS arriving? */
export async function myGpsStatus(db: Db, engineerId: number) {
  const s = await getGpsSettings(db);
  const [dev] = await db.select({ id: gpsDevices.id, status: gpsDevices.status, lastOnlineAt: gpsDevices.lastOnlineAt, lastBatteryPct: gpsDevices.lastBatteryPct, hint: gpsDevices.identifierHint }).from(gpsDevices).where(and(eq(gpsDevices.engineerId, engineerId), inArray(gpsDevices.status, ['Pending', 'Active'])));
  const age = dev?.lastOnlineAt ? Math.round((Date.now() - dev.lastOnlineAt.getTime()) / 60_000) : null;
  return { device: dev ? { status: dev.status, lastOnlineAt: dev.lastOnlineAt, batteryPct: dev.lastBatteryPct, hint: dev.hint } : null, receiving: age !== null && age <= s.staleMinutes, ageMinutes: age, requireDevice: s.requireDevice, enabled: s.enabled };
}

