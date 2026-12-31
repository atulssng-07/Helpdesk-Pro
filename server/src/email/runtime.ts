/**
 * Which mailbox sends, and the app's email queue log.
 *
 *  - Outgoing routes: enabled Email Accounts (default outgoing first), then the .env mailbox (MS_* / SMTP_*).
 *  - Every send is written to email_log (Sending → Sent / Failed) with the account, the module and the result;
 *    failures also go to the Error Log (module "Email") with the field to check.
 *  - Bodies are stored only for mail marked retryable (never for password reset / invitation links).
 *  - A retry claims the Failed row atomically first, so two clicks never send twice.
 */
import nodemailer from 'nodemailer';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { appSettings, emailAccounts, emailLog } from '../db/schema.js';
import { createGraphSender, parseAddress } from '../communications/graph.js';
import type { MailMessage, MailSender } from '../communications/comms.service.js';
import { captureError, sanitize } from '../errors/capture.js';
import { classify } from './classify.js';
import { decryptSecret } from './crypto.js';

export type EnvMail = { host: string; port: number; secure: boolean; user: string; pass: string; from: string[]; graph?: { tenantId: string; clientId: string; clientSecret: string } | null };
export type AccountRow = typeof emailAccounts.$inferSelect;

/** Everything needed to connect (secrets decrypted, server-side only). */
export type MailConfig = {
  id: number | null; // null = .env mailbox
  label: string;
  email: string;
  displayName: string;
  provider: string;
  authMethod: string;
  tenantId: string;
  clientId: string;
  clientSecret: string | null;
  username: string;
  password: string | null;
  outgoingEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: string;
  smtpAuthRequired: boolean;
  incomingEnabled: boolean;
  imapHost: string;
  imapPort: number;
  imapSecurity: string;
  imapFolder: string;
  validateCert: boolean;
  timeoutSeconds: number;
  replyTo: string;
  alwaysBcc: string;
  signatureHtml: string;
  footerHtml: string;
  secretProblem: string; // set when a saved secret cannot be decrypted
};
export const isOAuth = (c: Pick<MailConfig, 'authMethod'>) => c.authMethod.startsWith('OAuth');

type Route = { cfg: MailConfig; from: string[]; send: MailSender };

let db: Db | null = null;
let env: EnvMail = { host: '', port: 587, secure: false, user: '', pass: '', from: [] };
let fake: MailSender | undefined;
let routesCache: { at: number; routes: Route[] } | null = null;
let ready = false;
const senderCache = new Map<string, MailSender>();

export function configureRuntime(mail: EnvMail, fakeSender?: MailSender) {
  env = mail;
  fake = fakeSender;
  routesCache = null;
  senderCache.clear();
  ready = !!fake || !!envConfig();
}
export function setMailDb(d: Db) {
  db = d;
  void refreshRoutes().catch(() => undefined);
}
export const mailReady = () => ready;

/** The .env mailbox as an account (read-only in the manager). */
export function envConfig(): MailConfig | null {
  const from = env.from.length ? env.from : fake ? ['Dreamzcraft Service <service@dreamzcraft.test>'] : [];
  if (!from.length) return null;
  const graph = env.graph ?? null;
  if (!fake && !graph && !(env.host && env.user && env.pass)) return null;
  const a = parseAddress(from[0]!);
  return {
    id: null, label: 'Server settings (.env)', email: a.address, displayName: a.name, provider: graph ? 'Microsoft 365' : 'Custom SMTP / IMAP',
    authMethod: graph ? 'OAuth (Microsoft 365 app)' : 'Password / App Password', tenantId: graph?.tenantId ?? '', clientId: graph?.clientId ?? '', clientSecret: graph?.clientSecret ?? null,
    username: env.user, password: env.pass || null, outgoingEnabled: true, smtpHost: env.host, smtpPort: env.port, smtpSecurity: env.secure ? 'SSL' : 'STARTTLS', smtpAuthRequired: true,
    incomingEnabled: false, imapHost: '', imapPort: 993, imapSecurity: 'SSL', imapFolder: 'INBOX', validateCert: true, timeoutSeconds: 20, replyTo: '', alwaysBcc: '', signatureHtml: '', footerHtml: '', secretProblem: '',
  };
}
export const envFromList = () => (env.from.length ? env.from : fake ? ['Dreamzcraft Service <service@dreamzcraft.test>'] : []);

export function accountConfig(a: AccountRow): MailConfig {
  let clientSecret: string | null = null;
  let password: string | null = null;
  let secretProblem = '';
  try {
    clientSecret = decryptSecret(a.clientSecretEnc);
    password = decryptSecret(a.passwordEnc);
  } catch (e) {
    secretProblem = e instanceof Error ? e.message : String(e);
  }
  return {
    id: a.id, label: a.name, email: a.email, displayName: a.displayName, provider: a.provider, authMethod: a.authMethod, tenantId: a.tenantId, clientId: a.clientId, clientSecret, username: a.username || a.email, password,
    outgoingEnabled: a.outgoingEnabled, smtpHost: a.smtpHost, smtpPort: a.smtpPort, smtpSecurity: a.smtpSecurity, smtpAuthRequired: a.smtpAuthRequired, incomingEnabled: a.incomingEnabled, imapHost: a.imapHost, imapPort: a.imapPort,
    imapSecurity: a.imapSecurity, imapFolder: a.imapFolder || 'INBOX', validateCert: a.validateCert, timeoutSeconds: a.timeoutSeconds, replyTo: a.replyTo, alwaysBcc: a.alwaysBcc,
    signatureHtml: a.signatureEnabled ? a.signatureHtml : '', footerHtml: a.footerEnabled ? a.footerHtml : '', secretProblem,
  };
}

/** Can this configuration send at all? '' = yes, otherwise what is missing. */
export function sendProblem(c: MailConfig): string {
  if (c.secretProblem) return c.secretProblem;
  if (!c.outgoingEnabled) return 'Outgoing is switched off.';
  if (isOAuth(c)) return c.tenantId && c.clientId && c.clientSecret ? '' : 'Tenant ID, Client ID and Client Secret are needed.';
  if (!c.smtpHost) return 'SMTP server is missing.';
  if (c.smtpAuthRequired && !(c.username && c.password)) return 'SMTP username and password are needed.';
  return '';
}

export function smtpOptions(c: MailConfig) {
  return {
    host: c.smtpHost,
    port: c.smtpPort,
    secure: c.smtpSecurity === 'SSL',
    requireTLS: c.smtpSecurity === 'STARTTLS',
    ignoreTLS: c.smtpSecurity === 'None',
    auth: c.smtpAuthRequired ? { user: c.username, pass: c.password ?? '' } : undefined,
    tls: { rejectUnauthorized: c.validateCert, servername: c.smtpHost },
    connectionTimeout: c.timeoutSeconds * 1000,
    greetingTimeout: c.timeoutSeconds * 1000,
    socketTimeout: Math.max(30, c.timeoutSeconds * 2) * 1000,
  };
}

function senderFor(c: MailConfig, version: string): MailSender {
  if (fake) return fake;
  const k = `${c.id ?? 'env'}:${version}`;
  const hit = senderCache.get(k);
  if (hit) return hit;
  let s: MailSender;
  if (isOAuth(c)) s = createGraphSender({ tenantId: c.tenantId, clientId: c.clientId, clientSecret: c.clientSecret ?? '' });
  else {
    const t = nodemailer.createTransport(smtpOptions(c));
    s = async (m) => {
      const r = await t.sendMail(m);
      return { messageId: String(r.messageId ?? '') };
    };
  }
  senderCache.set(k, s);
  return s;
}
const fromOf = (c: MailConfig) => (c.displayName ? `${c.displayName} <${c.email}>` : c.email);

export async function refreshRoutes(): Promise<Route[]> {
  const routes: Route[] = [];
  if (db) {
    const rows = await db.select().from(emailAccounts).where(and(eq(emailAccounts.enabled, true), eq(emailAccounts.outgoingEnabled, true))).orderBy(desc(emailAccounts.isDefaultOutgoing), asc(emailAccounts.name));
    for (const a of rows) {
      const c = accountConfig(a);
      if (sendProblem(c)) continue;
      routes.push({ cfg: c, from: [fromOf(c)], send: senderFor(c, a.updatedAt.toISOString()) });
    }
  }
  const e = envConfig();
  if (e) routes.push({ cfg: e, from: envFromList(), send: senderFor(e, 'env') });
  routesCache = { at: Date.now(), routes };
  ready = routes.length > 0;
  return routes;
}
async function routes() {
  if (routesCache && Date.now() - routesCache.at < 30_000) return routesCache.routes;
  return refreshRoutes();
}
export function invalidateRoutes() {
  routesCache = null;
  senderCache.clear();
  void refreshRoutes().catch(() => undefined);
}

/** From addresses users may pick (customer email), default first. */
export async function fromChoices(): Promise<string[]> {
  return [...new Set((await routes()).flatMap((r) => r.from))];
}

const addr = (s: string) => parseAddress(s).address.toLowerCase();
const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
const textOfHtml = (h: string) => h.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

export type SendOptions = {
  source: string; // module, e.g. "Password reset"
  userId?: number | null;
  retryable?: boolean; // store the body so an Admin can retry (never for mail with secret links)
  accountId?: number | null; // send from this account (null = .env)
  system?: boolean; // add the account signature (system mail)
};
export type SendResult = { messageId: string; logId: number | null; accountLabel: string; delivery: string };

/** Send through the right mailbox and record it. Throws the provider error after logging it. */
export async function sendLogged(msg: Omit<MailMessage, 'from'> & { from?: string }, o: SendOptions): Promise<SendResult> {
  const rs = await routes();
  let r: Route | undefined;
  if (o.accountId !== undefined) r = rs.find((x) => x.cfg.id === o.accountId);
  else if (msg.from) r = rs.find((x) => x.from.some((f) => addr(f) === addr(msg.from!)));
  else r = rs[0];
  if (!r) throw new Error(rs.length ? 'This sender mailbox is not available (disabled or not configured).' : 'Email is not configured.');
  const c = r.cfg;
  const from = msg.from && r.from.some((f) => addr(f) === addr(msg.from!)) ? msg.from : r.from[0]!;
  let html = msg.html;
  let text = msg.text;
  if (o.system && c.signatureHtml) (html += `<div style="margin-top:16px">${c.signatureHtml}</div>`), (text += `\n\n${textOfHtml(c.signatureHtml)}`);
  if (c.footerHtml) (html += `<div style="margin-top:20px;padding-top:10px;border-top:1px solid #e3e7ee;color:#6b7280;font-size:12px">${c.footerHtml}</div>`), (text += `\n\n--\n${textOfHtml(c.footerHtml)}`);
  const bcc = c.alwaysBcc && !msg.bcc.map((x) => x.toLowerCase()).includes(c.alwaysBcc.toLowerCase()) ? [...msg.bcc, c.alwaysBcc] : msg.bcc;
  const full: MailMessage = { ...msg, from, html, text, bcc, replyTo: msg.replyTo ?? (c.replyTo || undefined) };

  let logId: number | null = null;
  if (db) {
    try {
      const [row] = await db
        .insert(emailLog)
        .values({
          accountId: c.id, accountLabel: c.label.slice(0, 200), sender: from.slice(0, 300), recipients: [...msg.to, ...msg.cc].join(', ').slice(0, 4000), subject: msg.subject.slice(0, 500), source: o.source.slice(0, 60),
          status: 'Sending', attempts: 1, lastAttemptAt: new Date(), retryable: !!o.retryable && !msg.attachments.length,
          body: o.retryable && !msg.attachments.length ? { html: msg.html, text: msg.text, to: msg.to, cc: msg.cc, bcc: msg.bcc, replyTo: msg.replyTo ?? null, system: !!o.system } : null, createdBy: o.userId ?? null,
        })
        .returning({ id: emailLog.id });
      logId = row?.id ?? null;
    } catch (e) {
      console.error('[email] log write failed', e instanceof Error ? e.message : e);
    }
  }
  return attempt(r, full, logId, o.source, o.userId ?? null);
}

async function attempt(r: Route, m: MailMessage, logId: number | null, source: string, userId: number | null): Promise<SendResult> {
  const c = r.cfg;
  const delivery = isOAuth(c) ? 'Accepted by Microsoft 365' : 'Accepted by SMTP server';
  try {
    const res = await r.send(m);
    if (db) {
      const now = new Date();
      await Promise.all([
        logId ? db.update(emailLog).set({ status: 'Sent', delivery, sentAt: now, messageId: res.messageId.slice(0, 300), lastError: '' }).where(eq(emailLog.id, logId)) : null,
        c.id ? db.update(emailAccounts).set({ lastSentAt: now }).where(eq(emailAccounts.id, c.id)) : setEnvStatus({ lastSentAt: now.toISOString() }),
      ]).catch(() => undefined);
    }
    return { messageId: res.messageId, logId, accountLabel: c.label, delivery };
  } catch (err) {
    const k = classify(err, isOAuth(c) ? 'Graph' : 'SMTP');
    const code = captureError({
      title: `Email sending failed: ${k.title}`, message: `${k.message} ${k.solution}`, category: 'Integration', severity: k.kind === 'Authentication' ? 'High' : 'Medium', source: 'Backend', module: 'Email',
      field: k.field, recordId: c.id ?? 'env', userId, operation: `Send (${source}) via ${c.label}`, technical: sanitize(err),
    });
    if (db) {
      const why = sanitize(err instanceof Error ? err.message : String(err), 1000);
      await Promise.all([
        logId ? db.update(emailLog).set({ status: 'Failed', lastError: `${k.title}: ${why}`.slice(0, 1000), errorCode: `ERR-${code}`.slice(0, 20) }).where(eq(emailLog.id, logId)) : null,
        c.id ? db.update(emailAccounts).set({ lastError: `${k.title}: ${k.message}`, lastErrorAt: new Date() }).where(eq(emailAccounts.id, c.id)) : setEnvStatus({ lastError: `${k.title}: ${k.message}`, lastErrorAt: new Date().toISOString() }),
      ]).catch(() => undefined);
    }
    throw err;
  }
}

/** Retry a failed, retryable email once (atomic claim: never two sends). */
export async function retryLogged(id: number, userId: number) {
  if (!db) throw new Error('No database.');
  const [row] = await db
    .update(emailLog)
    .set({ status: 'Sending', attempts: sql`${emailLog.attempts} + 1`, lastAttemptAt: new Date() })
    .where(and(eq(emailLog.id, id), eq(emailLog.status, 'Failed'), eq(emailLog.retryable, true)))
    .returning();
  if (!row) return null;
  const b = row.body as { html: string; text: string; to: string[]; cc: string[]; bcc: string[]; replyTo: string | null; system: boolean } | null;
  const rs = await routes();
  const r = rs.find((x) => x.cfg.id === row.accountId) ?? rs[0];
  if (!b || !r) {
    await db.update(emailLog).set({ status: 'Failed', lastError: 'Cannot retry: the message or the sender mailbox is no longer available.' }).where(eq(emailLog.id, id));
    throw new Error('The message or the sender mailbox is no longer available.');
  }
  // The body already carries the signature / footer: send as is
  return attempt(r, { from: r.from[0]!, to: b.to, cc: b.cc, bcc: b.bcc, replyTo: b.replyTo ?? undefined, subject: row.subject, html: b.html, text: b.text, attachments: [] }, id, `${row.source} (retry)`, userId);
}

// ---- Status of the .env mailbox (it has no row) -------------------------------------------------------------------

export type EnvStatus = { connectionStatus?: string; healthStatus?: string; healthCheckedAt?: string; lastTestAt?: string; lastSentAt?: string; lastError?: string; lastErrorAt?: string; tokenExpiresAt?: string; grantedScopes?: string; lastAuthAt?: string };
export async function getEnvStatus(): Promise<EnvStatus> {
  if (!db) return {};
  const [r] = await db.select({ v: appSettings.value }).from(appSettings).where(eq(appSettings.key, 'email_env_status'));
  try {
    return r ? (JSON.parse(r.v) as EnvStatus) : {};
  } catch {
    return {};
  }
}
export async function setEnvStatus(p: EnvStatus) {
  if (!db) return;
  const v = JSON.stringify({ ...(await getEnvStatus()), ...p });
  await db.insert(appSettings).values({ key: 'email_env_status', value: v }).onConflictDoUpdate({ target: appSettings.key, set: { value: v, updatedAt: new Date() } });
}

export { esc as escapeHtml };
