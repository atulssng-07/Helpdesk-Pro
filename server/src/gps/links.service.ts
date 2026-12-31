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
import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, gte, isNotNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { contacts, customers, serviceCalls, sites, trackingLinkAccess, trackingLinks, users } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { decryptSecret, encryptSecret } from '../email/crypto.js';
import { getGpsSettings } from './gps.service.js';

const MAX_DAYS = 30;
const hash = (t: string) => createHash('sha256').update(t).digest('hex');
export const newLinkToken = () => randomBytes(24).toString('base64url');

async function create(db: Db, callId: number, userId: number | null) {
  const token = newLinkToken();
  const [row] = await db.insert(trackingLinks).values({ callId, tokenHash: hash(token), tokenEnc: encryptSecret(token), createdBy: userId }).onConflictDoNothing().returning();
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
    ? `Dear ${who},\n\nOur engineer ${engineer === 'Our engineer' ? '' : `${engineer} `}has started travelling for your service visit.\n\nYou can track the engineer's live location and estimated arrival here:\n${url}\n\nWork Order: ${row?.callNo}\n\nRegards,\nDreamzcraft Infomatics Pvt Ltd`
    : `Dear ${who},\n\nYour Dreamzcraft service visit ${row?.callNo} for ${row?.siteName} is booked${row?.date ? ` for ${row.date}${row.slotStart ? ` at ${row.slotStart}` : ''}` : ''}.\n\nOn the day you can follow the engineer live here:\n${url}\n\nWork Order: ${row?.callNo}\n\nRegards,\nDreamzcraft Infomatics Pvt Ltd`;
  const digits = (row?.mobile ?? '').replace(/\D/g, '');
  const wa = digits.length === 10 ? `91${digits}` : digits.length === 12 && digits.startsWith('91') ? digits : '';
  return { url, message, whatsappUrl: `https://wa.me/${wa}?text=${encodeURIComponent(message)}`, contactName: row?.contactName ?? null, contactMobile: row?.mobile ?? null, whatsappNumberValid: !!wa };
}

export async function markShared(db: Db, callId: number, via: string) {
  await db.update(trackingLinks).set({ sharedAt: new Date(), sharedVia: via.slice(0, 20) }).where(and(eq(trackingLinks.callId, callId), eq(trackingLinks.status, 'Active')));
}

/** When does a link stop? (null = still open) */
export function expiryOf(link: { createdAt: Date }, call: { status: string; completedAt: Date | null; updatedAt: Date }, hours: number) {
  const done = call.status === 'Completed' ? call.completedAt : call.status === 'Cancelled' ? call.updatedAt : null;
  const cap = new Date(link.createdAt.getTime() + MAX_DAYS * 86_400_000);
  const after = done ? new Date(done.getTime() + hours * 3_600_000) : null;
  return after && after < cap ? after : cap;
}

/** Public page: find the link; refuse unknown (404), revoked or expired (410); log the view. */
export async function resolveLink(db: Db, token: string, visitor: { ip: string; ua: string }) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw notFound('Link');
  const [l] = await db.select().from(trackingLinks).where(eq(trackingLinks.tokenHash, hash(token)));
  if (!l) throw notFound('Link');
  const [c] = await db.select().from(serviceCalls).where(eq(serviceCalls.id, l.callId));
  if (!c || c.deletedAt) throw notFound('Link');
  const s = await getGpsSettings(db);
  const exp = expiryOf(l, c, s.linkExpiryHours);
  const result = l.status === 'Revoked' ? 'Revoked' : exp && exp.getTime() < Date.now() ? 'Expired' : 'Shown';
  const who = createHash('sha256').update(`${visitor.ip}|${l.id}`).digest('hex').slice(0, 16);
  const ua = /iphone|ipad/i.test(visitor.ua) ? 'iPhone' : /android/i.test(visitor.ua) ? 'Android' : /windows|macintosh|linux/i.test(visitor.ua) ? 'Computer' : 'Other';
  await db.update(trackingLinks).set({ accessCount: sql`${trackingLinks.accessCount} + 1`, lastAccessAt: new Date() }).where(eq(trackingLinks.id, l.id));
  const [recent] = await db.select({ id: trackingLinkAccess.id }).from(trackingLinkAccess).where(and(eq(trackingLinkAccess.linkId, l.id), eq(trackingLinkAccess.visitor, who), eq(trackingLinkAccess.result, result), gte(trackingLinkAccess.at, new Date(Date.now() - 10 * 60_000)))).limit(1);
  if (!recent) await db.insert(trackingLinkAccess).values({ linkId: l.id, visitor: who, result, device: ua });
  if (result === 'Revoked') throw new HttpError(410, 'This tracking link was withdrawn. Ask Dreamzcraft for the latest link.', undefined, { reason: 'revoked' });
  if (result === 'Expired') throw new HttpError(410, 'This tracking link has expired. The visit is finished.', undefined, { reason: 'expired' });
  return { link: l, call: c, settings: s, expiresAt: exp };
}

/** Tracking Links page. */
export async function listLinks(db: Db, q: Record<string, unknown>) {
  const s = await getGpsSettings(db);
  const rows = await db
    .select({ l: trackingLinks, callNo: serviceCalls.callNo, callStatus: serviceCalls.status, completedAt: serviceCalls.completedAt, updatedAt: serviceCalls.updatedAt, customerName: customers.customerName, siteName: sites.siteName, createdByName: users.fullName })
    .from(trackingLinks)
    .innerJoin(serviceCalls, eq(serviceCalls.id, trackingLinks.callId))
    .innerJoin(customers, eq(customers.id, serviceCalls.customerId))
    .innerJoin(sites, eq(sites.id, serviceCalls.siteId))
    .leftJoin(users, eq(users.id, trackingLinks.createdBy))
    .where(q.q ? sql`(${serviceCalls.callNo} ilike ${`%${String(q.q)}%`} or ${customers.customerName} ilike ${`%${String(q.q)}%`})` : undefined)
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

export async function linkAccess(db: Db, linkId: number) {
  return db.select({ at: trackingLinkAccess.at, result: trackingLinkAccess.result, device: trackingLinkAccess.device, visitor: trackingLinkAccess.visitor }).from(trackingLinkAccess).where(eq(trackingLinkAccess.linkId, linkId)).orderBy(desc(trackingLinkAccess.id)).limit(100);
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

