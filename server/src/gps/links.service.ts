/**
 * Customer tracking links (/t/{token}).
 *
 *  - 32-character random token; looked up by SHA-256, never by a predictable id. An AES-GCM copy lets the office
 *    copy / WhatsApp the same link again (key: EMAIL_ENCRYPTION_KEY or SESSION_SECRET).
 *  - One active link per call. "New link" revokes the old one; "Revoke" stops it without a new one.
 *  - The link stops a set time after the visit is completed or cancelled (Tracking Settings), and after 30 days.
 *  - Every view is counted; a visitor (hashed IP) is logged at most once per 10 minutes.
 *  - Old plain tokens (service_calls.track_token) are moved here once, at start-up.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gte, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { contacts, customers, serviceCalls, sites, trackingLinkAccess, trackingLinks, users } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { captureError } from '../errors/capture.js';
import { decryptSecret, encryptSecret } from '../email/crypto.js';
import { getGpsSettings } from './gps.service.js';
import { engineerCond, type Scope } from './scope.js';

const MAX_DAYS = 30;
const hash = (t: string) => createHash('sha256').update(t).digest('hex');
// Visitors are recorded as a keyed hash of the IP (the IP itself is never stored)
let visitorKey = randomBytes(32);
export const setVisitorKey = (secret: string) => void (visitorKey = Buffer.from(createHash('sha256').update(`tracking-visitor|${secret}`).digest()));
const visitorOf = (ip: string) => createHmac('sha256', visitorKey).update(ip).digest('hex').slice(0, 16);
const deviceOf = (ua: string) => (/iphone|ipad/i.test(ua) ? 'iPhone' : /android/i.test(ua) ? 'Android' : /windows|macintosh|linux/i.test(ua) ? 'Computer' : 'Other');
export const newLinkToken = () => randomBytes(24).toString('base64url');

async function create(db: Db, callId: number, userId: number | null) {
  const token = newLinkToken();
  const [c] = await db.execute<{ customer_id: number; engineer_id: number | null; session_id: number | null }>(sql`select c.customer_id,
      (select ce.engineer_id from call_engineers ce where ce.call_id = c.id order by ce.is_lead desc limit 1) as engineer_id,
      (select t.id from tracking_sessions t where t.call_id = c.id order by t.id desc limit 1) as session_id
    from service_calls c where c.id = ${callId}`).then((r) => r.rows);
  const [row] = await db.insert(trackingLinks).values({ callId, customerId: c?.customer_id ?? null, engineerId: c?.engineer_id ?? null, sessionId: c?.session_id ?? null, tokenHash: hash(token), tokenEnc: encryptSecret(token), createdBy: userId }).onConflictDoNothing().returning();
  return row ? { row, token } : null;
}

/** The call's active link (made now if there is none). */
export async function ensureLink(db: Db, callId: number, userId: number | null) {
  for (let i = 0; i < 2; i++) {
    const [a] = await db.select().from(trackingLinks).where(and(eq(trackingLinks.callId, callId), eq(trackingLinks.status, 'Active')));
    if (a) {
      try {
        const token = decryptSecret(a.tokenEnc);
        if (token) return { row: a, token };
      } catch {
        /* key changed: replace below */
      }
      await db.update(trackingLinks).set({ status: 'Revoked', revokedAt: new Date(), revokeReason: 'Could not be read (key changed); replaced' }).where(eq(trackingLinks.id, a.id));
    }
    const made = await create(db, callId, userId);
    if (made) return made;
  }
  throw new HttpError(409, 'Could not make the tracking link. Try again.');
}

export async function revokeLink(db: Db, callId: number, userId: number, reason: string) {
  const r = await db
    .update(trackingLinks)
    .set({ status: 'Revoked', revokedAt: new Date(), revokedBy: userId, revokeReason: reason.slice(0, 200) })
    .where(and(eq(trackingLinks.callId, callId), eq(trackingLinks.status, 'Active')))
    .returning({ id: trackingLinks.id });
  return r.length > 0;
}

export async function resetLink(db: Db, callId: number, userId: number) {
  await revokeLink(db, callId, userId, 'Replaced by a new link');
  return ensureLink(db, callId, userId);
}

/** Link + ready WhatsApp text for the coordinator. */
export async function shareInfo(db: Db, callId: number, baseUrl: string, userId: number | null) {
  const { token } = await ensureLink(db, callId, userId);
  const [row] = await db
    .select({ callNo: serviceCalls.callNo, siteName: sites.siteName, contactName: contacts.contactName, mobile: contacts.mobile, date: serviceCalls.scheduledDate, slotStart: serviceCalls.slotStart, customerName: customers.customerName })
    .from(serviceCalls)
    .innerJoin(sites, eq(sites.id, serviceCalls.siteId))
    .innerJoin(customers, eq(customers.id, serviceCalls.customerId))
    .leftJoin(contacts, eq(contacts.id, serviceCalls.contactId))
    .where(eq(serviceCalls.id, callId))
    .limit(1);
  const [eng] = await db.execute<{ name: string; on_the_way_at: Date | null }>(sql`select e.engineer_name as name, ce.on_the_way_at from call_engineers ce join engineers e on e.id = ce.engineer_id where ce.call_id = ${callId} order by ce.is_lead desc limit 1`).then((r) => r.rows);
  const url = `${baseUrl}/t/${token}`;
  const s = await getGpsSettings(db);
  const who = row?.contactName || row?.customerName || 'Customer';
  const engineer = s.showEngineerName && eng?.name ? eng.name : 'Our engineer';
  const message = eng?.on_the_way_at
    ? `Dear ${who},\n\nOur engineer ${engineer === 'Our engineer' ? '' : `${engineer} `}has started the journey for your service visit.\n\nYou can track the engineer's live location and estimated arrival using the link below:\n\n${url}\n\nWork Order: ${row?.callNo}\n\nRegards,\nDreamzcraft Infomatics Pvt Ltd.`
    : `Dear ${who},\n\nYour Dreamzcraft service visit ${row?.callNo} for ${row?.siteName} is booked${row?.date ? ` for ${row.date}${row.slotStart ? ` at ${row.slotStart}` : ''}` : ''}.\n\nOn the day you can follow the engineer live here:\n${url}\n\nWork Order: ${row?.callNo}\n\nRegards,\nDreamzcraft Infomatics Pvt Ltd`;
  const digits = (row?.mobile ?? '').replace(/\D/g, '');
  const wa = digits.length === 10 ? `91${digits}` : digits.length === 12 && digits.startsWith('91') ? digits : '';
  const [st] = await db.select({ shareStatus: trackingLinks.shareStatus, preparedAt: trackingLinks.preparedAt, sharedAt: trackingLinks.sharedAt, sharedVia: trackingLinks.sharedVia, sharedByName: users.fullName }).from(trackingLinks).leftJoin(users, eq(users.id, trackingLinks.sharedBy)).where(and(eq(trackingLinks.callId, callId), eq(trackingLinks.status, 'Active')));
  return { url, message, whatsappUrl: `https://wa.me/${wa}?text=${encodeURIComponent(message)}`, contactName: row?.contactName ?? null, contactMobile: row?.mobile ?? null, whatsappNumberValid: !!wa, share: st ?? null };
}

/** Start Visit: get the message ready for WhatsApp (click-to-chat; nothing is sent by the server). */
export async function prepareShare(db: Db, callId: number, baseUrl: string, userId: number) {
  let info: Awaited<ReturnType<typeof shareInfo>>;
  try {
    info = await shareInfo(db, callId, baseUrl, userId);
  } catch (e) {
    captureError({ title: 'WhatsApp: message preparation failed', message: 'The tracking link or message could not be prepared.', category: 'System', severity: 'Medium', source: 'Backend', module: 'Live Location', recordId: callId, userId, operation: 'Prepare WhatsApp tracking message', technical: e instanceof Error ? e.message : String(e) });
    throw e;
  }
  if (!info.whatsappNumberValid)
    captureError({ title: 'WhatsApp: invalid customer phone number', message: 'The customer contact has no valid Indian mobile number; WhatsApp opens without a chat. Fix the contact’s mobile.', category: 'Validation', severity: 'Low', source: 'Backend', module: 'Live Location', field: 'mobile', recordId: callId, userId, operation: 'Prepare WhatsApp tracking message', silent: true });
  await db.update(trackingLinks).set({ shareStatus: sql`case when ${trackingLinks.shareStatus} = 'Shared' then 'Shared' else 'Prepared' end`, preparedAt: new Date(), shareMobile: (info.contactMobile ?? '').slice(0, 20) }).where(and(eq(trackingLinks.callId, callId), eq(trackingLinks.status, 'Active')));
  return { ...info, share: { ...(info.share ?? {}), shareStatus: info.share?.shareStatus === 'Shared' ? 'Shared' : 'Prepared' } };
}

export async function setShareStatus(db: Db, callId: number, status: 'Shared' | 'Cancelled', via: string, userId: number) {
  const r = await db
    .update(trackingLinks)
    .set(status === 'Shared' ? { shareStatus: 'Shared', sharedAt: new Date(), sharedVia: via.slice(0, 20), sharedBy: userId } : { shareStatus: 'Cancelled' })
    .where(and(eq(trackingLinks.callId, callId), eq(trackingLinks.status, 'Active')))
    .returning({ id: trackingLinks.id });
  if (!r.length) throw new HttpError(409, 'There is no active tracking link for this work order.');
  return { ok: true, status };
}


/** When does a link stop? (null = still open) */
export function expiryOf(link: { createdAt: Date }, call: { status: string; completedAt: Date | null; updatedAt: Date }, hours: number) {
  const done = call.status === 'Completed' ? call.completedAt : call.status === 'Cancelled' ? call.updatedAt : null;
  const cap = new Date(link.createdAt.getTime() + MAX_DAYS * 86_400_000);
  const after = done ? new Date(done.getTime() + hours * 3_600_000) : null;
  return after && after < cap ? after : cap;
}

// Token guessing guard: unknown tokens per visitor (10 minutes)
const misses = new Map<string, { n: number; until: number }>();
const MAX_MISSES = 20;
// Overall views per visitor (10 minutes)
const views = new Map<string, { n: number; until: number }>();
const MAX_VIEWS = 120;
/** Tests: forget the in-memory counters. */
export const clearLinkGuards = () => (misses.clear(), views.clear());
const bump = (m: Map<string, { n: number; until: number }>, k: string) => {
  const now = Date.now();
  if (m.size > 20_000) for (const [x, v] of m) if (v.until < now) m.delete(x);
  const h = m.get(k);
  if (!h || h.until < now) {
    m.set(k, { n: 1, until: now + 10 * 60_000 });
    return 1;
  }
  return ++h.n;
};

async function logAccess(db: Db, v: { linkId: number | null; callId: number | null; customerId: number | null; visitor: string; result: string; reason?: string; ua: string }) {
  // One row per link (or unknown token) per visitor per result per 10 minutes
  const [recent] = await db
    .select({ id: trackingLinkAccess.id })
    .from(trackingLinkAccess)
    .where(and(v.linkId ? eq(trackingLinkAccess.linkId, v.linkId) : sql`${trackingLinkAccess.linkId} is null`, eq(trackingLinkAccess.visitor, v.visitor), eq(trackingLinkAccess.result, v.result), gte(trackingLinkAccess.at, new Date(Date.now() - 10 * 60_000))))
    .limit(1);
  if (!recent) await db.insert(trackingLinkAccess).values({ linkId: v.linkId, callId: v.callId, customerId: v.customerId, visitor: v.visitor, result: v.result, failureReason: (v.reason ?? '').slice(0, 200), device: deviceOf(v.ua), userAgent: v.ua.slice(0, 200) });
}

/** Public page: find the link; refuse unknown (404), revoked or expired (410), too many tries (429); log every attempt. */
export async function resolveLink(db: Db, token: string, visitor: { ip: string; ua: string }) {
  const who = visitorOf(visitor.ip);
  if (bump(views, who) > MAX_VIEWS || (misses.get(who)?.n ?? 0) >= MAX_MISSES) {
    await logAccess(db, { linkId: null, callId: null, customerId: null, visitor: who, result: 'Rate limited', reason: 'Too many requests from this visitor', ua: visitor.ua });
    captureError({ title: 'Tracking link: too many requests blocked', message: 'One visitor opened tracking links too often (possible token guessing). Requests are refused for 10 minutes.', category: 'Permission', severity: 'Medium', source: 'API', module: 'Live Location', field: 'trackingToken', operation: 'Customer tracking page' });
    throw new HttpError(429, 'Too many requests. Please wait a few minutes and try again.');
  }
  const unknown = async (reason: string) => {
    bump(misses, who);
    await logAccess(db, { linkId: null, callId: null, customerId: null, visitor: who, result: 'Invalid', reason, ua: visitor.ua });
    captureError({ title: 'Tracking link: invalid token', message: 'Someone opened a tracking link that does not exist (mistyped, cut off, or guessed).', category: 'Permission', severity: 'Low', source: 'API', module: 'Live Location', field: 'trackingToken', operation: 'Customer tracking page', silent: true });
    throw notFound('Link');
  };
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return unknown('Malformed token');
  const h = hash(token);
  const [l] = await db.select().from(trackingLinks).where(eq(trackingLinks.tokenHash, h));
  if (!l || !timingSafeEqual(Buffer.from(l.tokenHash), Buffer.from(h))) return unknown('Unknown token');
  const [c] = await db.select().from(serviceCalls).where(eq(serviceCalls.id, l.callId));
  if (!c || c.deletedAt) return unknown('Work order deleted');
  const s = await getGpsSettings(db);
  // Policy "revoke": the link stops as soon as the visit is completed / cancelled
  if (l.status === 'Active' && s.linkEndPolicy === 'revoke' && (c.status === 'Completed' || c.status === 'Cancelled')) {
    await db.update(trackingLinks).set({ status: 'Revoked', revokedAt: new Date(), revokeReason: `Visit ${c.status.toLowerCase()}` }).where(eq(trackingLinks.id, l.id));
    l.status = 'Revoked';
  }
  const exp = expiryOf(l, c, s.linkExpiryHours);
  const result = l.status === 'Revoked' ? 'Revoked' : exp.getTime() < Date.now() ? 'Expired' : 'Shown';
  await db.update(trackingLinks).set({ accessCount: sql`${trackingLinks.accessCount} + 1`, lastAccessAt: new Date() }).where(eq(trackingLinks.id, l.id));
  await logAccess(db, { linkId: l.id, callId: c.id, customerId: c.customerId, visitor: who, result, reason: result === 'Revoked' ? l.revokeReason : result === 'Expired' ? `Expired ${exp.toISOString()}` : '', ua: visitor.ua });
  if (result === 'Revoked') throw new HttpError(410, 'This tracking link was withdrawn. Ask Dreamzcraft for the latest link.', undefined, { reason: 'revoked' });
  if (result === 'Expired') throw new HttpError(410, 'This tracking link has expired. The visit is finished.', undefined, { reason: 'expired' });
  return { link: l, call: c, settings: s, expiresAt: exp };
}

/** Admin: every attempt (valid or not), newest first. */
export async function accessLog(db: Db, q: Record<string, unknown>, scope: Scope = { kind: 'all' }) {
  return db
    .select({ id: trackingLinkAccess.id, at: trackingLinkAccess.at, result: trackingLinkAccess.result, failureReason: trackingLinkAccess.failureReason, source: trackingLinkAccess.source, device: trackingLinkAccess.device, userAgent: trackingLinkAccess.userAgent, visitor: trackingLinkAccess.visitor, linkId: trackingLinkAccess.linkId, callId: trackingLinkAccess.callId, callNo: serviceCalls.callNo, customerName: customers.customerName })
    .from(trackingLinkAccess)
    .leftJoin(serviceCalls, eq(serviceCalls.id, trackingLinkAccess.callId))
    .leftJoin(customers, eq(customers.id, trackingLinkAccess.customerId))
    .leftJoin(trackingLinks, eq(trackingLinks.id, trackingLinkAccess.linkId))
    .where(and(q.result ? eq(trackingLinkAccess.result, String(q.result)) : undefined, scope.kind === 'all' ? undefined : engineerCond(scope, trackingLinks.engineerId)))
    .orderBy(desc(trackingLinkAccess.id))
    .limit(300);
}

/** Tracking Links page. */
export async function listLinks(db: Db, q: Record<string, unknown>, scope: Scope = { kind: 'all' }) {
  const s = await getGpsSettings(db);
  const rows = await db
    .select({ l: trackingLinks, callNo: serviceCalls.callNo, callStatus: serviceCalls.status, completedAt: serviceCalls.completedAt, updatedAt: serviceCalls.updatedAt, customerName: customers.customerName, siteName: sites.siteName, createdByName: users.fullName })
    .from(trackingLinks)
    .innerJoin(serviceCalls, eq(serviceCalls.id, trackingLinks.callId))
    .innerJoin(customers, eq(customers.id, serviceCalls.customerId))
    .innerJoin(sites, eq(sites.id, serviceCalls.siteId))
    .leftJoin(users, eq(users.id, trackingLinks.createdBy))
    .where(and(q.q ? sql`(${serviceCalls.callNo} ilike ${`%${String(q.q)}%`} or ${customers.customerName} ilike ${`%${String(q.q)}%`})` : undefined, engineerCond(scope, trackingLinks.engineerId)))
    .orderBy(desc(trackingLinks.id))
    .limit(200);
  const now = Date.now();
  const items = rows.map(({ l, ...r }) => {
    const exp = expiryOf(l, { status: r.callStatus, completedAt: r.completedAt, updatedAt: r.updatedAt }, s.linkExpiryHours);
    const state = l.status === 'Revoked' ? 'Revoked' : exp.getTime() < now ? 'Expired' : 'Active';
    const { tokenHash: _h, tokenEnc: _e, ...link } = l;
    return { ...link, ...r, state, expiresAt: exp };
  });
  const st = String(q.state ?? '');
  return st ? items.filter((x) => x.state === st) : items;
}

export async function linkAccess(db: Db, linkId: number, scope: Scope = { kind: 'all' }) {
  if (scope.kind !== 'all') {
    const [l] = await db.select({ e: trackingLinks.engineerId }).from(trackingLinks).where(eq(trackingLinks.id, linkId));
    if (!l || !l.e || !scope.engineerIds.includes(l.e)) throw notFound('Link');
  }
  return db.select({ at: trackingLinkAccess.at, result: trackingLinkAccess.result, failureReason: trackingLinkAccess.failureReason, device: trackingLinkAccess.device, visitor: trackingLinkAccess.visitor }).from(trackingLinkAccess).where(eq(trackingLinkAccess.linkId, linkId)).orderBy(desc(trackingLinkAccess.id)).limit(100);
}

/** One-time move of old plain tokens (service_calls.track_token) into hashed links; the old column is cleared. */
export async function migrateLegacyTokens(db: Db) {
  const old = await db.select({ id: serviceCalls.id, token: serviceCalls.trackToken }).from(serviceCalls).where(isNotNull(serviceCalls.trackToken)).limit(5000);
  let moved = 0;
  for (const o of old) {
    if (!o.token) continue;
    await db.transaction(async (tx) => {
      await tx.insert(trackingLinks).values({ callId: o.id, tokenHash: hash(o.token!), tokenEnc: encryptSecret(o.token!) }).onConflictDoNothing();
      await tx.update(serviceCalls).set({ trackToken: null }).where(eq(serviceCalls.id, o.id));
    });
    moved++;
  }
  return moved;
}


/** Start Visit: point the call's link at the new tracking session and engineer. */
export async function attachSession(db: Db, callId: number, sessionId: number, engineerId: number) {
  await db.update(trackingLinks).set({ sessionId, engineerId }).where(and(eq(trackingLinks.callId, callId), eq(trackingLinks.status, 'Active')));
}
