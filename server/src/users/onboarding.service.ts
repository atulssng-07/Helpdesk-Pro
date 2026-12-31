/**
 * User onboarding: invitations, account activation, self-registration (off by default),
 * email verification, admin approval, deactivation, engineer login accounts, audit trail.
 *
 * Security
 *  - Tokens: 32 random bytes (base64url); only a SHA-256 hash is stored; single use; expiry.
 *  - Links are built only from the configured public address (PUBLIC_URL / APP_URL, or the
 *    Codespaces forwarded address outside production) — never from the request's Host header.
 *  - Activation asks for the invited email address and checks it against the invitation;
 *    5 wrong attempts revoke the link. The role is set by the Admin and cannot be chosen.
 *  - Public sign-up gives the same answer whether or not an email exists (no enumeration),
 *    never assigns privileged roles, and needs email verification + Admin approval by default.
 *  - "Copy activation link" exists only outside production.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { Config } from '../config.js';
import { ADMIN_ROLE, appSettings, engineers, roles, userAccountEvents, userInvitations, userRoles, users, type User } from '../db/schema.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { mailReady, sendSystemMail } from '../communications/comms.service.js';
import { hashPassword } from '../auth/auth.js';
import { notify } from '../notifications/notifications.service.js';
import { captureError } from '../errors/capture.js';
import { passwordProblem, activeAdminIds } from './users.service.js';
import { isValidMobile, normalizePhone } from '../lib/phone.js';

export type OnbDeps = { db: Db; access: Config['access']; names: { appName: string; companyName: string } };
const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const OPEN_INVITE = ['Draft', 'Sent', 'Pending Acceptance'];
/** Roles never given automatically (sign-up default, auto-link). */
export const PRIVILEGED_ROLES = [ADMIN_ROLE, 'Director', 'Manager'];
export const isProduction = (a: Config['access']) => a.appEnv === 'production';

// ---- Settings ------------------------------------------------------------------------------------

export type AccessSettings = {
  mode: 'invitation' | 'public';
  emailVerification: boolean;
  adminApproval: boolean;
  defaultRoleId: number | null;
  allowedDomains: string[];
  inviteExpiryHours: number;
  autoLinkEmployees: boolean;
  allowExistingJoin: boolean; // an existing (inactive) user may be re-invited
};
export const ACCESS_DEFAULTS: AccessSettings = { mode: 'invitation', emailVerification: true, adminApproval: true, defaultRoleId: null, allowedDomains: [], inviteExpiryHours: 72, autoLinkEmployees: true, allowExistingJoin: true };
export async function getAccessSettings(db: Db): Promise<AccessSettings> {
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, 'access_registration'));
  try {
    return { ...ACCESS_DEFAULTS, ...(row ? (JSON.parse(row.value) as Partial<AccessSettings>) : {}) };
  } catch {
    return { ...ACCESS_DEFAULTS };
  }
}

async function privilegedRoleIds(db: Db) {
  const rows = await db.execute<{ id: number }>(sql`select r.id from roles r where r.name in (${sql.join(PRIVILEGED_ROLES.map((x) => sql`${x}`), sql`, `)})
    or exists (select 1 from doc_permissions p where p.role_id = r.id and p.is_enabled and p.doctype in ('User', 'Role') and (p.actions && array['write', 'create']))`);
  return rows.rows.map((r) => Number(r.id));
}

export async function saveAccessSettings(db: Db, raw: Record<string, unknown>, me: User) {
  const cur = await getAccessSettings(db);
  const n: AccessSettings = { ...cur };
  if (raw.mode !== undefined) {
    if (raw.mode !== 'invitation' && raw.mode !== 'public') throw invalid({ mode: 'Choose Invitation only or Public sign-up.' });
    n.mode = raw.mode;
  }
  for (const k of ['emailVerification', 'adminApproval', 'autoLinkEmployees', 'allowExistingJoin'] as const) if (raw[k] !== undefined) n[k] = !!raw[k];
  if (raw.defaultRoleId !== undefined) {
    const id = raw.defaultRoleId === null || raw.defaultRoleId === '' ? null : Number(raw.defaultRoleId);
    if (id !== null) {
      const [r] = await db.select({ id: roles.id }).from(roles).where(and(eq(roles.id, id), eq(roles.isActive, true)));
      if (!r) throw invalid({ defaultRoleId: 'Choose an active role.' });
      if ((await privilegedRoleIds(db)).includes(id)) throw invalid({ defaultRoleId: 'This role manages users or is privileged; it cannot be given automatically.' });
    }
    n.defaultRoleId = id;
  }
  if (raw.allowedDomains !== undefined) {
    const list = (Array.isArray(raw.allowedDomains) ? raw.allowedDomains : String(raw.allowedDomains).split(/[\s,;]+/)).map((d) => String(d).trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
    if (list.some((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))) throw invalid({ allowedDomains: 'Enter domains like dreamzcraft.net, separated by commas.' });
    n.allowedDomains = [...new Set(list)];
  }
  if (raw.inviteExpiryHours !== undefined) {
    const h = Number(raw.inviteExpiryHours);
    if (!Number.isInteger(h) || h < 1 || h > 720) throw invalid({ inviteExpiryHours: 'Between 1 and 720 hours (30 days).' });
    n.inviteExpiryHours = h;
  }
  // Public sign-up must never make accounts usable without a check
  if (n.mode === 'public' && !n.emailVerification && !n.adminApproval) throw invalid({ mode: 'Public sign-up needs email verification or Admin approval (or both).' });
  const v = JSON.stringify(n);
  await db.insert(appSettings).values({ key: 'access_registration', value: v }).onConflictDoUpdate({ target: appSettings.key, set: { value: v, updatedAt: new Date() } });
  await event(db, null, 'settings_changed', `Registration: ${n.mode}, verification ${n.emailVerification ? 'on' : 'off'}, approval ${n.adminApproval ? 'on' : 'off'}`, me.id);
  return n;
}

// ---- Audit ------------------------------------------------------------------------------------------

export async function event(db: Db, userId: number | null, action: string, detail = '', byUser: number | null = null, ip = '') {
  try {
    await db.insert(userAccountEvents).values({ userId, action, detail: detail.slice(0, 1000), byUser, ip: ip.slice(0, 64) });
  } catch {
    /* audit must not break the flow */
  }
}

// ---- Links ---------------------------------------------------------------------------------------------

function mustHaveUrl(d: OnbDeps) {
  if (!d.access.publicUrl)
    throw new HttpError(503, 'The public address is not set. Set PUBLIC_URL in .env (production) — in GitHub Codespaces it is detected automatically.');
  return d.access.publicUrl;
}

async function issue(db: Db, user: User, kind: 'invite' | 'verify', hours: number, byUser: number | null, delivery: 'email' | 'link') {
  // A new link replaces older open ones of the same kind
  await db
    .update(userInvitations)
    .set({ status: 'Revoked', revokedAt: new Date(), revokedBy: byUser, failReason: 'Replaced by a newer link' })
    .where(and(eq(userInvitations.userId, user.id), eq(userInvitations.kind, kind), inArray(userInvitations.status, OPEN_INVITE)));
  const token = randomBytes(32).toString('base64url');
  const [inv] = await db
    .insert(userInvitations)
    .values({ userId: user.id, kind, email: (user.email ?? '').toLowerCase(), tokenHash: hashToken(token), status: 'Draft', expiresAt: new Date(Date.now() + hours * 3600_000), sentBy: byUser, delivery })
    .returning();
  return { token, inv: inv! };
}

const inviteUrl = (base: string, token: string) => `${base}/activate-account/${token}`;
const verifyUrl = (base: string, token: string) => `${base}/verify-email/${token}`;

function inviteMail(d: OnbDeps, user: User, link: string, hours: number, inviter: string) {
  const app = d.names.appName;
  const subject = `You're invited to ${app} — activate your account`;
  const text = `Hello ${user.fullName},\n\n${inviter} has created a ${app} account for you (${d.names.companyName}).\n\nActivate it and choose your password here (valid for ${hours} hours, works once):\n${link}\n\nYour login will be your email address: ${user.email}\n\nIf you were not expecting this, ignore this email.\n\n${d.names.companyName}`;
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1f2933;max-width:520px">
<p>Hello ${esc(user.fullName)},</p>
<p>${esc(inviter)} has created a <b>${esc(app)}</b> account for you at ${esc(d.names.companyName)}.</p>
<p style="margin:22px 0"><a href="${esc(link)}" style="background:#1d5fbf;color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600;display:inline-block">Activate my account</a></p>
<p style="color:#616e7c;font-size:13px">Your login will be <b>${esc(user.email ?? '')}</b>. The link works once and is valid for ${hours} hours. If you were not expecting this, ignore this email.</p>
<p style="color:#616e7c;font-size:13px">${esc(d.names.companyName)}</p></div>`;
  return { subject, text, html };
}

/** Send (or resend) the activation invitation. In development without email, the link is returned for copying. */
export async function sendInvitation(d: OnbDeps, userId: number, me: User, opts: { copyOnly?: boolean } = {}) {
  const [user] = await d.db.select().from(users).where(eq(users.id, userId));
  if (!user) throw notFound('User');
  const s = await getAccessSettings(d.db);
  if (user.accountStatus === 'Active') throw new HttpError(409, `${user.fullName} has already activated the account. Use “Send password reset” instead.`);
  if (user.accountStatus === 'Inactive' && !s.allowExistingJoin) throw new HttpError(409, 'Reactivate the account first (re-inviting existing users is switched off in Settings).');
  if (user.accountStatus === 'Unverified' || user.accountStatus === 'Pending Approval') throw new HttpError(409, 'This person signed up themselves — approve the account instead.');
  if (!user.email || !EMAIL_RE.test(user.email)) throw invalid({ email: 'The user needs a valid email address before an invitation can be sent.' });
  const base = mustHaveUrl(d);
  const prod = isProduction(d.access);
  if (opts.copyOnly && prod) throw new HttpError(403, 'Copying activation links is available only in development.');
  const canMail = mailReady();
  if (!opts.copyOnly && !canMail && prod) throw new HttpError(503, 'Email is not configured (SMTP or Microsoft 365 in .env). Invitations cannot be sent.');
  if (user.accountStatus === 'Inactive') {
    await d.db.update(users).set({ accountStatus: 'Invited', isActive: false, updatedAt: new Date() }).where(eq(users.id, user.id));
    user.accountStatus = 'Invited';
  }
  const delivery = opts.copyOnly || !canMail ? 'link' : 'email';
  const { token, inv } = await issue(d.db, user, 'invite', s.inviteExpiryHours, me.id, delivery);
  const link = inviteUrl(base, token);
  const prior = await d.db.select({ n: sql<number>`count(*)::int` }).from(userInvitations).where(and(eq(userInvitations.userId, user.id), eq(userInvitations.kind, 'invite')));
  const resend = Number(prior[0]?.n ?? 1) > 1;
  if (delivery === 'email') {
    const m = inviteMail(d, user, link, s.inviteExpiryHours, me.fullName || 'Your administrator');
    try {
      await sendSystemMail(user.email, m.subject, m.html, m.text, { source: 'User invitation' });
      await d.db.update(userInvitations).set({ status: 'Sent', sentAt: new Date() }).where(eq(userInvitations.id, inv.id));
      await event(d.db, user.id, resend ? 'invitation_resent' : 'invitation_sent', `Emailed to ${user.email}; valid ${s.inviteExpiryHours} h`, me.id);
      return { status: 'Sent', emailed: true, email: user.email, expiresAt: inv.expiresAt, link: null as string | null };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await d.db.update(userInvitations).set({ status: 'Failed', failReason: msg.slice(0, 500) }).where(eq(userInvitations.id, inv.id));
      await event(d.db, user.id, 'invitation_failed', msg.slice(0, 300), me.id);
      captureError({ title: 'Invitation email could not be sent', message: msg, category: 'Integration', source: 'API', module: 'User Management', recordId: user.id, userId: me.id });
      throw new HttpError(502, `The mail server did not accept the invitation: ${msg.slice(0, 200)}`);
    }
  }
  // Development: the Admin copies the link and shares it
  await d.db.update(userInvitations).set({ status: 'Sent', sentAt: new Date() }).where(eq(userInvitations.id, inv.id));
  await event(d.db, user.id, 'activation_link_copied', `Link created for ${user.email} (development, not emailed${canMail ? '' : ': email not configured'})`, me.id);
  return { status: 'Sent', emailed: false, email: user.email, expiresAt: inv.expiresAt, link: prod ? null : link };
}

export async function revokeInvitation(db: Db, userId: number, me: User) {
  const r = await db
    .update(userInvitations)
    .set({ status: 'Revoked', revokedAt: new Date(), revokedBy: me.id, failReason: 'Revoked by an Admin' })
    .where(and(eq(userInvitations.userId, userId), eq(userInvitations.kind, 'invite'), inArray(userInvitations.status, OPEN_INVITE)))
    .returning({ id: userInvitations.id });
  if (!r.length) throw new HttpError(409, 'There is no open invitation to revoke.');
  await event(db, userId, 'invitation_revoked', '', me.id);
  return { revoked: r.length };
}

// ---- Public: activation -----------------------------------------------------------------------------

async function findLink(db: Db, rawToken: unknown, kind: 'invite' | 'verify') {
  const token = String(rawToken ?? '');
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const [row] = await db
    .select({ inv: userInvitations, user: users })
    .from(userInvitations)
    .innerJoin(users, eq(users.id, userInvitations.userId))
    .where(and(eq(userInvitations.tokenHash, hashToken(token)), eq(userInvitations.kind, kind)))
    .limit(1);
  return row ?? null;
}

const LINK_PROBLEM = {
  invalid: 'This activation link is not valid. Check that you opened the whole link from the email, or ask your administrator for a new invitation.',
  used: 'This activation link was already used. Your account is active — sign in with your email and password.',
  revoked: 'This invitation was withdrawn or replaced by a newer one. Use the latest invitation email, or ask your administrator.',
  expired: 'This activation link has expired. Ask your administrator to resend the invitation.',
};
function linkState(row: NonNullable<Awaited<ReturnType<typeof findLink>>>) {
  const i = row.inv;
  if (i.status === 'Accepted') return 'used' as const;
  if (i.status === 'Revoked' || i.status === 'Failed') return 'revoked' as const;
  if (i.status === 'Expired' || i.expiresAt.getTime() < Date.now()) return 'expired' as const;
  return 'ok' as const;
}

export async function checkInvitation(db: Db, token: unknown) {
  const row = await findLink(db, token, 'invite');
  if (!row) throw new HttpError(410, LINK_PROBLEM.invalid, undefined, { reason: 'invalid' });
  const st = linkState(row);
  if (st === 'expired' && row.inv.status !== 'Expired') await db.update(userInvitations).set({ status: 'Expired' }).where(eq(userInvitations.id, row.inv.id));
  if (st !== 'ok') throw new HttpError(410, LINK_PROBLEM[st], undefined, { reason: st });
  if (row.user.accountStatus !== 'Invited') throw new HttpError(410, LINK_PROBLEM.used, undefined, { reason: 'used' });
  if (!row.inv.openedAt) {
    await db.update(userInvitations).set({ openedAt: new Date(), status: 'Pending Acceptance' }).where(eq(userInvitations.id, row.inv.id));
    await event(db, row.user.id, 'invitation_opened');
  }
  return { fullName: row.user.fullName, email: row.inv.email, expiresAt: row.inv.expiresAt.toISOString() };
}

export async function acceptInvitation(db: Db, raw: { token?: unknown; email?: unknown; password?: unknown; confirm?: unknown }, ip: string) {
  const row = await findLink(db, raw.token, 'invite');
  if (!row) throw new HttpError(410, LINK_PROBLEM.invalid, undefined, { reason: 'invalid' });
  const st = linkState(row);
  if (st !== 'ok') throw new HttpError(410, LINK_PROBLEM[st], undefined, { reason: st });
  if (row.user.accountStatus !== 'Invited') throw new HttpError(410, LINK_PROBLEM.used, undefined, { reason: 'used' });
  // Identity: the invited email must be typed
  const email = String(raw.email ?? '').trim().toLowerCase();
  if (email !== row.inv.email.toLowerCase()) {
    const n = row.inv.failedAttempts + 1;
    await db.update(userInvitations).set({ failedAttempts: n, ...(n >= 5 ? { status: 'Revoked', revokedAt: new Date(), failReason: 'Too many wrong email attempts' } : {}) }).where(eq(userInvitations.id, row.inv.id));
    await event(db, row.user.id, 'activation_failed', n >= 5 ? 'Wrong email 5 times: invitation revoked' : 'Wrong email entered', null, ip);
    if (n >= 5) throw new HttpError(410, 'Too many wrong attempts. This invitation was revoked — ask your administrator for a new one.', undefined, { reason: 'revoked' });
    throw invalid({ email: 'This is not the email address the invitation was sent to.' });
  }
  const password = String(raw.password ?? '');
  const problem = passwordProblem(password);
  if (problem) throw invalid({ password: problem });
  if (raw.confirm !== undefined && String(raw.confirm) !== password) throw invalid({ confirm: 'The two passwords are not the same.' });
  const passwordHash = await hashPassword(password);
  const now = new Date();
  await db.transaction(async (tx) => {
    // Single use, even with two clicks at the same moment
    const used = await tx
      .update(userInvitations)
      .set({ status: 'Accepted', acceptedAt: now })
      .where(and(eq(userInvitations.id, row.inv.id), inArray(userInvitations.status, OPEN_INVITE), sql`${userInvitations.expiresAt} > now()`))
      .returning({ id: userInvitations.id });
    if (!used.length) throw new HttpError(410, LINK_PROBLEM.used, undefined, { reason: 'used' });
    await tx.update(users).set({ passwordHash, accountStatus: 'Active', isActive: true, activatedAt: now, emailVerifiedAt: now, updatedAt: now }).where(eq(users.id, row.user.id));
  });
  await event(db, row.user.id, 'invitation_accepted', '', null, ip);
  await event(db, row.user.id, 'account_activated', 'Password set by the user', null, ip);
  return { username: row.user.username, email: row.user.email };
}

// ---- Public: self-registration (switched off by default) ------------------------------------------------

const GENERIC_SIGNUP = 'Thank you. If the address can be registered, an email with the next step is on its way.';

export async function publicOptions(db: Db, access: Config['access']) {
  const s = await getAccessSettings(db);
  return { signup: s.mode === 'public' && !!access.publicUrl, emailVerification: s.emailVerification, adminApproval: s.adminApproval, allowedDomains: s.allowedDomains };
}

export async function signUp(d: OnbDeps, raw: Record<string, unknown>, ip: string) {
  const s = await getAccessSettings(d.db);
  if (s.mode !== 'public') throw new HttpError(404, 'Sign-up is not open. Ask your administrator for an invitation.');
  const base = mustHaveUrl(d);
  const fullName = String(raw.fullName ?? '').trim().replace(/\s+/g, ' ');
  const email = String(raw.email ?? '').trim().toLowerCase();
  const mobile = normalizePhone(String(raw.mobile ?? ''));
  const password = String(raw.password ?? '');
  const f: Record<string, string> = {};
  if (fullName.length < 2 || fullName.length > 140) f.fullName = 'Enter your full name.';
  if (!EMAIL_RE.test(email) || email.length > 140) f.email = 'Enter a valid work email.';
  else if (s.allowedDomains.length && !s.allowedDomains.includes(email.split('@')[1]!)) f.email = `Use your work email (${s.allowedDomains.map((x) => `@${x}`).join(', ')}).`;
  if (mobile && !isValidMobile(mobile)) f.mobile = 'Enter a valid 10-digit Indian mobile number.';
  const p = passwordProblem(password);
  if (p) f.password = p;
  if (raw.confirm !== undefined && String(raw.confirm) !== password) f.confirm = 'The two passwords are not the same.';
  if (Object.keys(f).length) throw invalid(f);
  if (s.emailVerification && !mailReady()) throw new HttpError(503, 'Sign-up needs email, which is not set up yet. Contact your administrator.');

  const [exists] = await d.db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email} or ${users.username} = ${email}`).limit(1);
  if (exists) {
    await event(d.db, exists.id, 'signup_existing_email', 'Someone tried to sign up with this email', null, ip);
    return { ok: true, message: GENERIC_SIGNUP }; // same answer: no account enumeration
  }
  const status = s.emailVerification ? 'Unverified' : s.adminApproval ? 'Pending Approval' : 'Active';
  const [u] = await d.db
    .insert(users)
    .values({ username: email, email, fullName, mobile, passwordHash: await hashPassword(password), isActive: status === 'Active', accountStatus: status, accessType: 'Self-registration', activatedAt: status === 'Active' ? new Date() : null })
    .returning();
  await event(d.db, u!.id, 'signed_up', `Status: ${status}`, null, ip);
  if (status === 'Active') await grantDefault(d.db, u!, s);
  if (status === 'Pending Approval') await tellAdmins(d.db, u!);
  if (s.emailVerification) {
    const { token, inv } = await issue(d.db, u!, 'verify', 24, null, 'email');
    const link = verifyUrl(base, token);
    try {
      await sendSystemMail(email, `Verify your email for ${d.names.appName}`, `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;max-width:520px"><p>Hello ${esc(fullName)},</p><p>Confirm your email to continue your ${esc(d.names.appName)} sign-up:</p><p style="margin:22px 0"><a href="${esc(link)}" style="background:#1d5fbf;color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600;display:inline-block">Verify my email</a></p><p style="color:#616e7c;font-size:13px">The link works once, for 24 hours.${s.adminApproval ? ' After that an administrator approves your account.' : ''}</p></div>`, `Hello ${fullName},\n\nVerify your email for ${d.names.appName}: ${link}\n\nThe link works once, for 24 hours.`, { source: 'Email verification' });
      await d.db.update(userInvitations).set({ status: 'Sent', sentAt: new Date() }).where(eq(userInvitations.id, inv.id));
    } catch (e) {
      await d.db.update(userInvitations).set({ status: 'Failed', failReason: e instanceof Error ? e.message.slice(0, 300) : '' }).where(eq(userInvitations.id, inv.id));
      captureError({ title: 'Sign-up verification email could not be sent', message: e instanceof Error ? e.message : String(e), category: 'Integration', source: 'API', module: 'User Management', recordId: u!.id });
    }
  }
  return { ok: true, message: GENERIC_SIGNUP };
}

export async function verifyEmail(d: OnbDeps, token: unknown, ip: string) {
  const row = await findLink(d.db, token, 'verify');
  if (!row) throw new HttpError(410, 'This verification link is not valid.', undefined, { reason: 'invalid' });
  const st = linkState(row);
  if (st === 'used') return { status: row.user.accountStatus, message: 'Your email is already verified.' };
  if (st !== 'ok') throw new HttpError(410, st === 'expired' ? 'This verification link has expired. Sign up again or contact your administrator.' : 'This verification link is no longer valid.', undefined, { reason: st });
  const s = await getAccessSettings(d.db);
  const status = s.adminApproval ? 'Pending Approval' : 'Active';
  const now = new Date();
  await d.db.update(userInvitations).set({ status: 'Accepted', acceptedAt: now }).where(eq(userInvitations.id, row.inv.id));
  await d.db.update(users).set({ emailVerifiedAt: now, accountStatus: status, isActive: status === 'Active', ...(status === 'Active' ? { activatedAt: now } : {}), updatedAt: now }).where(eq(users.id, row.user.id));
  await event(d.db, row.user.id, 'email_verified', `Status: ${status}`, null, ip);
  if (status === 'Active') await grantDefault(d.db, row.user, s);
  else await tellAdmins(d.db, row.user);
  return { status, message: status === 'Active' ? 'Email verified. You can sign in now.' : 'Email verified. An administrator will approve your account; you will be able to sign in after that.' };
}

async function tellAdmins(db: Db, u: User) {
  const ids = await activeAdminIds(db);
  if (ids.length) await notify(db, ids, { kind: 'account', title: 'New sign-up waiting for approval', body: `${u.fullName} (${u.email})`, link: '/users?status=Pending%20Approval', refModule: 'User', refId: u.id }, null);
}

/** Default (non-privileged) role and, if allowed, the ERPNext engineer with the same email. */
async function grantDefault(db: Db, u: User, s: AccessSettings) {
  const have = await db.select({ id: userRoles.roleId }).from(userRoles).where(eq(userRoles.userId, u.id));
  if (!have.length && s.defaultRoleId && !(await privilegedRoleIds(db)).includes(s.defaultRoleId)) await db.insert(userRoles).values({ userId: u.id, roleId: s.defaultRoleId }).onConflictDoNothing();
  if (s.autoLinkEmployees && u.email) {
    const [e] = await db
      .select({ id: engineers.id, name: engineers.engineerName })
      .from(engineers)
      .where(and(isNull(engineers.deletedAt), isNull(engineers.userId), sql`(lower(${engineers.officialEmail}) = lower(${u.email}) or lower(${engineers.erpUserId}) = lower(${u.email}))`))
      .limit(1);
    if (e) {
      await db.update(engineers).set({ userId: u.id }).where(eq(engineers.id, e.id));
      await event(db, u.id, 'engineer_linked', `Linked to ${e.name} (same email)`);
    }
  }
}

// ---- Admin: approval, activation state -------------------------------------------------------------------

export async function approveUser(db: Db, userId: number, me: User, raw: { roleIds?: unknown }) {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u) throw notFound('User');
  if (u.accountStatus !== 'Pending Approval' && u.accountStatus !== 'Unverified') throw new HttpError(409, 'Only a sign-up waiting for approval can be approved.');
  const s = await getAccessSettings(db);
  const roleIds = Array.isArray(raw.roleIds) ? [...new Set(raw.roleIds.map(Number).filter(Number.isInteger))] : [];
  if (roleIds.length && (await db.select({ id: roles.id }).from(roles).where(inArray(roles.id, roleIds))).length !== roleIds.length) throw invalid({ roleIds: 'Choose roles from the list.' });
  const now = new Date();
  await db.update(users).set({ accountStatus: 'Active', isActive: true, activatedAt: now, updatedAt: now }).where(eq(users.id, userId));
  if (roleIds.length) await db.insert(userRoles).values(roleIds.map((roleId) => ({ userId, roleId }))).onConflictDoNothing();
  else await grantDefault(db, u, s);
  if (roleIds.length && s.autoLinkEmployees) await grantDefault(db, u, { ...s, defaultRoleId: null });
  await event(db, userId, 'approved', roleIds.length ? `Roles given by the Admin` : 'Default role', me.id);
  const rc = await db.select({ n: sql<number>`count(*)::int` }).from(userRoles).where(eq(userRoles.userId, userId));
  return { ok: true, hasRole: Number(rc[0]?.n ?? 0) > 0 };
}

export async function setActive(db: Db, userId: number, active: boolean, me: User) {
  const [u] = await db.select().from(users).where(eq(users.id, userId));
  if (!u) throw notFound('User');
  if (u.id === me.id && !active) throw new HttpError(409, 'You cannot deactivate your own account.');
  if (!active) {
    if (u.accountStatus === 'Inactive') return { status: 'Inactive' };
    await db.transaction(async (tx) => {
      await tx.update(users).set({ accountStatus: 'Inactive', isActive: false, updatedAt: new Date() }).where(eq(users.id, userId));
      await tx.update(userInvitations).set({ status: 'Revoked', revokedAt: new Date(), revokedBy: me.id, failReason: 'Account deactivated' }).where(and(eq(userInvitations.userId, userId), inArray(userInvitations.status, OPEN_INVITE)));
      const admins = (await tx.execute<{ id: number }>(sql`select u.id from users u join user_roles ur on ur.user_id = u.id join roles r on r.id = ur.role_id where r.name = ${ADMIN_ROLE} and r.is_active and u.is_active`)).rows;
      if (!admins.length) throw new HttpError(409, 'This is the last active Admin. Give someone else the Admin role first.');
    });
    try {
      await db.execute(sql`delete from "session" where sess->>'userId' = ${String(userId)}`);
    } catch {
      /* memory store in tests */
    }
    await event(db, userId, 'deactivated', '', me.id);
    return { status: 'Inactive' };
  }
  if (u.accountStatus !== 'Inactive') throw new HttpError(409, `The account is ${u.accountStatus}, not inactive.`);
  // Never activated (no password chosen yet) → back to Invited; send a new invitation
  const next = u.activatedAt ? 'Active' : 'Invited';
  await db.update(users).set({ accountStatus: next, isActive: next === 'Active', updatedAt: new Date() }).where(eq(users.id, userId));
  await event(db, userId, 'reactivated', next === 'Invited' ? 'Not activated yet: send a new invitation' : '', me.id);
  return { status: next };
}

// ---- Admin: dashboard, list extras, audit --------------------------------------------------------------------

export async function accountSummary(db: Db) {
  const [r] = (await db.execute<Record<string, number>>(sql`select
      count(*)::int as total,
      count(*) filter (where account_status = 'Active')::int as active,
      count(*) filter (where account_status = 'Inactive')::int as inactive,
      count(*) filter (where account_status in ('Pending Approval', 'Unverified'))::int as "pendingApproval",
      count(*) filter (where account_status = 'Invited' and exists (select 1 from user_invitations i where i.user_id = users.id and i.kind = 'invite' and i.status in ('Draft', 'Sent', 'Pending Acceptance') and i.expires_at > now()))::int as "pendingInvitations",
      count(*) filter (where account_status = 'Invited' and not exists (select 1 from user_invitations i where i.user_id = users.id and i.kind = 'invite' and i.status in ('Draft', 'Sent', 'Pending Acceptance') and i.expires_at > now())
        and exists (select 1 from user_invitations i where i.user_id = users.id and i.kind = 'invite'))::int as "expiredInvitations",
      count(*) filter (where account_status = 'Active' and last_login_at is null)::int as "neverLoggedIn"
    from users`)).rows;
  return r;
}

/** Latest invitation per user, with "Expired" worked out on the fly. */
export async function invitationStates(db: Db, ids: number[]) {
  if (!ids.length) return new Map<number, { status: string; sentAt: string | null; expiresAt: string; acceptedAt: string | null; delivery: string }>();
  const rows = await db.execute<{ user_id: number; status: string; sent_at: string | null; expires_at: string; accepted_at: string | null; delivery: string }>(sql`
    select distinct on (user_id) user_id, case when status in ('Draft', 'Sent', 'Pending Acceptance') and expires_at < now() then 'Expired' else status end as status,
      sent_at, expires_at, accepted_at, delivery
    from user_invitations where kind = 'invite' and user_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) order by user_id, id desc`);
  return new Map(rows.rows.map((r) => [Number(r.user_id), { status: r.status, sentAt: r.sent_at, expiresAt: r.expires_at, acceptedAt: r.accepted_at, delivery: r.delivery }]));
}

export async function accountEvents(db: Db, userId: number) {
  return (await db.execute(sql`select e.id, e.action, e.detail, e.at, e.ip, b.full_name as "byName" from user_account_events e left join users b on b.id = e.by_user where e.user_id = ${userId} order by e.at desc, e.id desc limit 200`)).rows;
}

// ---- Engineers: create / invite / link a login ------------------------------------------------------------------

export async function engineerAccount(db: Db, engineerId: number) {
  const [e] = await db.select().from(engineers).where(and(eq(engineers.id, engineerId), isNull(engineers.deletedAt)));
  if (!e) throw notFound('Engineer');
  const emails = [e.officialEmail, e.erpUserId].map((x) => x.trim().toLowerCase()).filter((x) => EMAIL_RE.test(x));
  const [linked] = e.userId ? await db.select().from(users).where(eq(users.id, e.userId)) : [];
  const candidates = !linked && emails.length
    ? await db
        .select({ id: users.id, fullName: users.fullName, email: users.email, accountStatus: users.accountStatus })
        .from(users)
        .where(and(sql`lower(${users.email}) in (${sql.join(emails.map((x) => sql`${x}`), sql`, `)})`, sql`not exists (select 1 from engineers x where x.user_id = ${users.id} and x.deleted_at is null)`))
    : [];
  const inv = linked ? (await invitationStates(db, [linked.id])).get(linked.id) ?? null : null;
  const rc = linked ? await db.select({ n: sql<number>`count(*)::int` }).from(userRoles).where(eq(userRoles.userId, linked.id)) : [];
  return {
    engineerId: e.id,
    erpEmployeeStatus: e.employmentStatus || (e.source === 'ERPNext' ? '' : 'Not from ERPNext'),
    suggestedEmail: emails[0] ?? '',
    account: linked ? { id: linked.id, fullName: linked.fullName, email: linked.email, accountStatus: linked.accountStatus, lastLoginAt: linked.lastLoginAt } : null,
    invitation: inv,
    loginAccess: linked ? (linked.accountStatus === 'Active' && Number(rc[0]?.n ?? 0) > 0 ? 'Can sign in' : linked.accountStatus === 'Active' ? 'No role' : `Cannot sign in (${linked.accountStatus})`) : 'No login',
    candidates,
  };
}

/** Create (or link) the engineer's login, give the Engineer role, and optionally send the invitation. */
export async function createEngineerLogin(d: OnbDeps, engineerId: number, raw: Record<string, unknown>, me: User) {
  const [e] = await d.db.select().from(engineers).where(and(eq(engineers.id, engineerId), isNull(engineers.deletedAt)));
  if (!e) throw notFound('Engineer');
  if (e.userId) throw new HttpError(409, `${e.engineerName} already has a login.`);
  const [engRole] = await d.db.select({ id: roles.id }).from(roles).where(and(eq(roles.name, 'Engineer'), eq(roles.isActive, true)));
  if (!engRole) throw new HttpError(409, 'There is no active "Engineer" role. Create it in Settings → Roles.');
  const linkId = raw.linkUserId === undefined || raw.linkUserId === null || raw.linkUserId === '' ? null : Number(raw.linkUserId);
  if (linkId !== null) {
    // Safe link: only an existing user whose email matches the employee's email / ERPNext User ID
    const info = await engineerAccount(d.db, engineerId);
    if (!info.candidates.some((c) => c.id === linkId)) throw invalid({ linkUserId: 'Only a user with the same email as the employee can be linked.' });
    await d.db.transaction(async (tx) => {
      await tx.update(engineers).set({ userId: linkId, updatedAt: new Date(), updatedBy: me.id }).where(eq(engineers.id, engineerId));
      await tx.insert(userRoles).values({ userId: linkId, roleId: engRole.id }).onConflictDoNothing();
    });
    await event(d.db, linkId, 'engineer_linked', `Linked to engineer ${e.engineerName} (${e.erpnextEmployeeId}); Engineer role added`, me.id);
    return { linked: true, userId: linkId, invitation: null };
  }
  const email = String(raw.email ?? '').trim().toLowerCase() || [e.officialEmail, e.erpUserId].map((x) => x.trim().toLowerCase()).find((x) => EMAIL_RE.test(x)) || '';
  if (!EMAIL_RE.test(email)) throw invalid({ email: 'Enter the engineer’s work email (ERPNext has none).' });
  const [taken] = await d.db.select({ id: users.id, fullName: users.fullName }).from(users).where(sql`lower(${users.email}) = ${email} or ${users.username} = ${email}`).limit(1);
  if (taken) throw new HttpError(409, `${taken.fullName} already uses ${email}. Link that user instead of creating a new one.`, undefined, { linkUserId: taken.id });
  const placeholder = await hashPassword(randomBytes(24).toString('base64url')); // unusable until activation
  const [u] = await d.db.transaction(async (tx) => {
    const r = await tx
      .insert(users)
      .values({ username: email, email, fullName: e.engineerName, mobile: e.mobile, passwordHash: placeholder, isActive: false, accountStatus: 'Invited', accessType: 'Invitation', designation: e.designation, department: e.department, createdBy: me.id })
      .returning();
    await tx.insert(userRoles).values({ userId: r[0]!.id, roleId: engRole.id });
    await tx.update(engineers).set({ userId: r[0]!.id, updatedAt: new Date(), updatedBy: me.id }).where(eq(engineers.id, engineerId));
    return r;
  });
  await event(d.db, u!.id, 'created', `Engineer login for ${e.engineerName} (${e.erpnextEmployeeId}); role Engineer`, me.id);
  const invitation = raw.send === false ? null : await sendInvitation(d, u!.id, me, { copyOnly: raw.copyOnly === true });
  return { linked: false, userId: u!.id, invitation };
}

// ---- Development Access ------------------------------------------------------------------------------------------

export function devAccess(access: Config['access']) {
  const warnings: string[] = [];
  if (!access.publicUrl) warnings.push('No public address: set PUBLIC_URL in .env (or run in GitHub Codespaces, where it is detected).');
  if (access.appEnv === 'production' && access.publicUrlSource === 'Codespaces') warnings.push('Production must not use a Codespaces address.');
  if (!mailReady()) warnings.push(access.appEnv === 'production' ? 'Email is not configured: invitations and password resets cannot be sent.' : 'Email is not configured: invitations are not emailed — copy the activation link and share it yourself.');
  return {
    appEnv: access.appEnv,
    publicUrl: access.publicUrl,
    source: access.publicUrlSource,
    port: access.port,
    codespace: access.codespaceName || null,
    mailReady: mailReady(),
    copyLinks: !isProduction(access),
    warnings,
  };
}

/** Is the public address reachable from outside? Read-only GET of /api/health without cookies. */
export async function testAccess(access: Config['access'], fetchFn: typeof fetch = fetch) {
  if (!access.publicUrl) return { ok: false, visibility: 'unknown', message: 'No public address is set.' };
  const url = `${access.publicUrl}/api/health`;
  try {
    const r = await fetchFn(url, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'X-Requested-With': 'HelpDeskPro' } });
    const loc = r.headers.get('location') ?? '';
    if (r.status === 200) return { ok: true, visibility: access.publicUrlSource === 'Codespaces' ? 'Public' : 'Reachable', message: 'Reachable from outside. Testers can open the link (they still need their own login).' };
    if ((r.status >= 300 && r.status < 400 && /github\.com|login/i.test(loc)) || r.status === 401) {
      return { ok: false, visibility: 'Private', message: 'The port is private: only you (signed in to GitHub) can open it. For other testers set the port to “Public” (or “Private to Organization”) in the Codespaces Ports tab.' };
    }
    return { ok: false, visibility: 'unknown', message: `The address answered HTTP ${r.status}.` };
  } catch (e) {
    return { ok: false, visibility: 'unknown', message: `Not reachable from the server: ${e instanceof Error ? e.message : String(e)}` };
  }
}


