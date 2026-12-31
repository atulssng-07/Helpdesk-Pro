/**
 * Email Account Manager: accounts (create / edit / enable / defaults), provider presets, masked views,
 * configuration audit, dashboard counts, email queue, health checks.
 *
 * Admin only (enforced in routes). Secrets are write-only: the browser gets hasPassword / hasClientSecret,
 * never the values; an empty secret field on save keeps the saved one.
 */
import { and, desc, eq, gte, ilike, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { EMAIL_AUTH_METHODS, EMAIL_PROVIDERS, EMAIL_PURPOSES, appSettings, emailAccountAudit, emailAccounts, emailLog, emailTestRuns, users, type User } from '../db/schema.js';
import { HttpError, invalid, notFound } from '../lib/errors.js';
import { cleanHtml } from '../communications/comms.service.js';
import { captureError } from '../errors/capture.js';
import { encryptSecret } from './crypto.js';
import { currentProbes, runAndRecord, type ProbeDeps, type TestKey } from './diagnostics.js';
import { accountConfig, envConfig, getEnvStatus, invalidateRoutes, isOAuth, retryLogged, sendLogged, sendProblem, setEnvStatus, type AccountRow, type MailConfig } from './runtime.js';

const EMAIL_RE = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/;

// ---- Provider presets (editable after selection) -----------------------------------------------------------------

export const PRESETS: Record<string, { authMethod: string; smtpHost: string; smtpPort: number; smtpSecurity: string; imapHost: string; imapPort: number; imapSecurity: string; note: string }> = {
  'Microsoft 365': { authMethod: 'OAuth (Microsoft 365 app)', smtpHost: 'smtp.office365.com', smtpPort: 587, smtpSecurity: 'STARTTLS', imapHost: 'outlook.office365.com', imapPort: 993, imapSecurity: 'SSL', note: 'Recommended: OAuth with an Entra ID app registration (Microsoft Graph Mail.Send, plus Mail.Read for incoming). Microsoft is retiring password (basic) SMTP sign-in.' },
  Outlook: { authMethod: 'OAuth (Microsoft 365 app)', smtpHost: 'smtp-mail.outlook.com', smtpPort: 587, smtpSecurity: 'STARTTLS', imapHost: 'outlook.office365.com', imapPort: 993, imapSecurity: 'SSL', note: 'Business Outlook mailboxes are Microsoft 365: use OAuth. Personal outlook.com accounts need an app password and may be refused by Microsoft.' },
  Gmail: { authMethod: 'Password / App Password', smtpHost: 'smtp.gmail.com', smtpPort: 587, smtpSecurity: 'STARTTLS', imapHost: 'imap.gmail.com', imapPort: 993, imapSecurity: 'SSL', note: 'Use a 16-character App Password (Google Account → Security → 2-Step Verification → App passwords).' },
  'Google Workspace': { authMethod: 'Password / App Password', smtpHost: 'smtp.gmail.com', smtpPort: 587, smtpSecurity: 'STARTTLS', imapHost: 'imap.gmail.com', imapPort: 993, imapSecurity: 'SSL', note: 'Use an App Password for the mailbox (the Workspace admin must allow them). Google OAuth for SMTP is not supported here yet.' },
  'Custom SMTP / IMAP': { authMethod: 'Password / App Password', smtpHost: '', smtpPort: 587, smtpSecurity: 'STARTTLS', imapHost: '', imapPort: 993, imapSecurity: 'SSL', note: 'Enter your provider’s servers. Common: SMTP 587 STARTTLS or 465 SSL; IMAP 993 SSL.' },
};
export const OPTIONS = { providers: EMAIL_PROVIDERS, purposes: EMAIL_PURPOSES, authMethods: EMAIL_AUTH_METHODS, security: ['STARTTLS', 'SSL', 'None'], presets: PRESETS };

// ---- Views (masked) ------------------------------------------------------------------------------------------------

const mask = (s: string) => (s.length <= 8 ? (s ? '••••' : '') : `${s.slice(0, 4)}••••${s.slice(-4)}`);
export type AccountView = ReturnType<typeof view>;
function view(a: AccountRow) {
  const { clientSecretEnc, passwordEnc, clientId, ...rest } = a;
  const c = accountConfig(a);
  return { ...rest, key: String(a.id), readOnly: false, clientIdMasked: mask(clientId), hasClientId: !!clientId, hasClientSecret: !!clientSecretEnc, hasPassword: !!passwordEnc, secretProblem: c.secretProblem, sendProblem: a.outgoingEnabled ? sendProblem(c) : '' };
}
async function envView() {
  const c = envConfig();
  if (!c) return null;
  const s = await getEnvStatus();
  return {
    id: 0, key: 'env', readOnly: true, name: c.label, email: c.email, company: '', provider: c.provider, purpose: 'Notifications', description: 'From MS_* / SMTP_* in the server .env file. Used when no enabled account is set as default outgoing.', displayName: c.displayName, replyTo: '',
    enabled: true, isDefaultOutgoing: false, isDefaultIncoming: false, authMethod: c.authMethod, tenantId: c.tenantId ? mask(c.tenantId) : '', clientIdMasked: mask(c.clientId), hasClientId: !!c.clientId, hasClientSecret: !!c.clientSecret, hasPassword: !!c.password,
    username: c.username, outgoingEnabled: true, smtpHost: c.smtpHost, smtpPort: c.smtpPort, smtpSecurity: c.smtpSecurity, smtpAuthRequired: true, alwaysBcc: '', incomingEnabled: false, imapHost: '', imapPort: 993, imapSecurity: 'SSL', imapFolder: 'INBOX', validateCert: true,
    signatureEnabled: false, signatureHtml: '', footerEnabled: false, footerHtml: '', timeoutSeconds: 20, maxAttachmentMb: 20, healthMonitoring: true, errorRecipient: '',
    connectionStatus: s.connectionStatus ?? 'Not tested', healthStatus: s.healthStatus ?? 'Not checked', healthCheckedAt: s.healthCheckedAt ?? null, lastTestAt: s.lastTestAt ?? null, lastSentAt: s.lastSentAt ?? null, lastIncomingCheckAt: null,
    lastError: s.lastError ?? '', lastErrorAt: s.lastErrorAt ?? null, tokenExpiresAt: s.tokenExpiresAt ?? null, grantedScopes: s.grantedScopes ?? '', lastAuthAt: s.lastAuthAt ?? null, secretProblem: '', sendProblem: '',
    createdBy: null, updatedBy: null, createdAt: null, updatedAt: null,
  };
}

/** Config for tests: an account row, or the .env mailbox ('env'). */
export async function configFor(db: Db, key: string): Promise<{ cfg: MailConfig; row: AccountRow | null }> {
  if (key === 'env') {
    const c = envConfig();
    if (!c) throw notFound('Email account');
    return { cfg: c, row: null };
  }
  const id = Number(key);
  if (!Number.isInteger(id) || id < 1) throw notFound('Email account');
  const [a] = await db.select().from(emailAccounts).where(eq(emailAccounts.id, id));
  if (!a) throw notFound('Email account');
  return { cfg: accountConfig(a), row: a };
}

// ---- Dashboard -----------------------------------------------------------------------------------------------------

const AUTH_RE = /authentication failed|auth disabled|invalid client|client secret|secret expired|secret cannot be read|credential|password|consent|permission|access denied|tenant not found|Mail\.Send/i;
const attention = (a: { enabled: boolean; connectionStatus: string; healthStatus: string; secretProblem?: string; sendProblem?: string }) =>
  a.enabled && (a.connectionStatus === 'Failed' || a.connectionStatus === 'Warning' || a.connectionStatus === 'Not tested' || ['Critical', 'Disconnected', 'Authentication Required', 'Warning'].includes(a.healthStatus) || !!a.secretProblem || !!a.sendProblem);

export async function dashboard(db: Db) {
  const rows = (await db.select().from(emailAccounts).orderBy(desc(emailAccounts.isDefaultOutgoing), emailAccounts.name)).map(view);
  const env = await envView();
  const all = [...rows, ...(env ? [env] : [])];
  const today = sql`date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'`;
  const [q] = (
    await db.execute<{ pending: number; failed: number; sent_today: number; failed_today: number }>(sql`
      select count(*) filter (where status in ('Queued', 'Sending'))::int as pending,
             count(*) filter (where status = 'Failed')::int as failed,
             count(*) filter (where status = 'Sent' and sent_at >= ${today})::int as sent_today,
             count(*) filter (where status = 'Failed' and created_at >= ${today})::int as failed_today
      from email_log`)
  ).rows;
  const [h] = await db.select({ v: appSettings.value }).from(appSettings).where(eq(appSettings.key, 'email_health_run'));
  return {
    accounts: all,
    kpis: {
      total: all.length,
      active: all.filter((a) => a.enabled).length,
      connected: all.filter((a) => a.enabled && a.connectionStatus === 'Connected').length,
      disconnected: all.filter((a) => a.enabled && (a.connectionStatus === 'Failed' || a.healthStatus === 'Disconnected')).length,
      authFailed: all.filter((a) => a.enabled && (a.healthStatus === 'Authentication Required' || (a.connectionStatus === 'Failed' && AUTH_RE.test(a.lastError)) || !!a.secretProblem)).length,
      incoming: all.filter((a) => a.enabled && a.incomingEnabled).length,
      outgoing: all.filter((a) => a.enabled && a.outgoingEnabled).length,
      pendingQueue: q?.pending ?? 0,
      failedEmails: q?.failed ?? 0,
      sentToday: q?.sent_today ?? 0,
      failedToday: q?.failed_today ?? 0,
      receivedToday: null as number | null, // incoming processing is not switched on yet
      attention: all.filter(attention).length,
    },
    health: h ? (JSON.parse(h.v) as { at: string; checked: number; problems: number }) : null,
    options: OPTIONS,
  };
}

export async function getAccount(db: Db, key: string) {
  if (key === 'env') {
    const e = await envView();
    if (!e) throw notFound('Email account');
    return e;
  }
  return view((await configFor(db, key)).row!);
}

// ---- Create / update ------------------------------------------------------------------------------------------------

const str = (max: number) => z.string().trim().max(max);
const schema = z.object({
  name: str(140), email: str(200), company: str(140), provider: z.enum(EMAIL_PROVIDERS), purpose: z.enum(EMAIL_PURPOSES).default('Notifications'), description: str(1000).default(''),
  displayName: str(140).default(''), replyTo: str(200).default(''), enabled: z.boolean().default(true), isDefaultOutgoing: z.boolean().default(false), isDefaultIncoming: z.boolean().default(false),
  authMethod: z.enum(EMAIL_AUTH_METHODS), tenantId: str(100).default(''), clientId: str(100).optional(), clientSecret: z.string().max(500).optional(), username: str(200).default(''), password: z.string().max(500).optional(),
  outgoingEnabled: z.boolean().default(true), smtpHost: str(200).default(''), smtpPort: z.coerce.number().int().default(587), smtpSecurity: z.enum(['STARTTLS', 'SSL', 'None']).default('STARTTLS'), smtpAuthRequired: z.boolean().default(true), alwaysBcc: str(200).default(''),
  incomingEnabled: z.boolean().default(false), imapHost: str(200).default(''), imapPort: z.coerce.number().int().default(993), imapSecurity: z.enum(['STARTTLS', 'SSL', 'None']).default('SSL'), imapFolder: str(200).default('INBOX'), validateCert: z.boolean().default(true),
  signatureEnabled: z.boolean().default(false), signatureHtml: z.string().max(20000).default(''), footerEnabled: z.boolean().default(false), footerHtml: z.string().max(20000).default(''),
  timeoutSeconds: z.coerce.number().int().default(20), maxAttachmentMb: z.coerce.number().int().default(20), healthMonitoring: z.boolean().default(true), errorRecipient: str(200).default(''),
});
const LABELS: Record<string, string> = {
  name: 'Account Name', email: 'Email Address', company: 'Company', provider: 'Service Provider', purpose: 'Account Purpose', description: 'Description', displayName: 'Sender Display Name', replyTo: 'Reply-To', enabled: 'Enable Account',
  isDefaultOutgoing: 'Default Outgoing', isDefaultIncoming: 'Default Incoming', authMethod: 'Authentication Method', tenantId: 'Tenant ID', clientId: 'Client ID', clientSecret: 'Client Secret', username: 'Username', password: 'Password',
  outgoingEnabled: 'Enable Outgoing', smtpHost: 'SMTP Server', smtpPort: 'SMTP Port', smtpSecurity: 'SMTP Security', smtpAuthRequired: 'Authentication Required', alwaysBcc: 'Always BCC', incomingEnabled: 'Enable Incoming', imapHost: 'Incoming Server',
  imapPort: 'Incoming Port', imapSecurity: 'Incoming Security', imapFolder: 'Mailbox / Folder', validateCert: 'Validate SSL Certificate', signatureEnabled: 'Enable Signature', signatureHtml: 'Signature', footerEnabled: 'Enable Footer', footerHtml: 'Footer',
  timeoutSeconds: 'Connection Timeout', maxAttachmentMb: 'Maximum Attachment Size', healthMonitoring: 'Account Health Monitoring', errorRecipient: 'Error Notification Recipient',
};
export const fieldLabel = (f: string) => LABELS[f] ?? f;

function validate(i: z.infer<typeof schema>, existing: AccountRow | null) {
  const f: Record<string, string> = {};
  if (!i.name) f.name = 'Enter an account name.';
  if (!EMAIL_RE.test(i.email)) f.email = 'Enter a valid email address.';
  if (!i.company) f.company = 'Enter the company.';
  for (const k of ['replyTo', 'alwaysBcc', 'errorRecipient'] as const) if (i[k] && !EMAIL_RE.test(i[k])) f[k] = 'Enter a valid email address.';
  if ((i.isDefaultOutgoing || i.isDefaultIncoming) && !i.enabled) f[i.isDefaultOutgoing ? 'isDefaultOutgoing' : 'isDefaultIncoming'] = 'A disabled account cannot be the default.';
  if (i.isDefaultOutgoing && !i.outgoingEnabled) f.isDefaultOutgoing = 'Switch Outgoing on to make this the default sending account.';
  if (i.isDefaultIncoming && !i.incomingEnabled) f.isDefaultIncoming = 'Switch Incoming on to make this the default incoming account.';
  const oauth = i.authMethod.startsWith('OAuth');
  if (oauth && !['Microsoft 365', 'Outlook'].includes(i.provider)) f.authMethod = 'OAuth here is for Microsoft 365 app registrations. For Gmail use an App Password.';
  if (oauth) {
    if (!/^[0-9a-f-]{36}$|^[a-z0-9.-]+\.[a-z]{2,}$/i.test(i.tenantId)) f.tenantId = 'Enter the Directory (tenant) ID (a GUID) or your domain (e.g. dreamzcraft.net).';
    const cid = i.clientId ?? '';
    if (cid ? !/^[0-9a-f-]{36}$/i.test(cid) : !existing?.clientId) f.clientId = 'Enter the Application (client) ID (a GUID).';
    if (!i.clientSecret && !existing?.clientSecretEnc) f.clientSecret = 'Enter the client secret Value.';
  } else if (i.authMethod === 'Password / App Password') {
    if (!i.username && !i.email) f.username = 'Enter the username.';
    if (!i.password && !existing?.passwordEnc) f.password = 'Enter the password or app password.';
  } else if (i.provider !== 'Custom SMTP / IMAP') f.authMethod = 'Only a custom (internal) SMTP relay may run without authentication.';
  if (i.outgoingEnabled && !oauth) {
    if (!i.smtpHost) f.smtpHost = 'SMTP server is required when Outgoing is on.';
    else if (!/^[a-z0-9.-]+$/i.test(i.smtpHost)) f.smtpHost = 'Enter a server name like smtp.example.com.';
    if (i.smtpPort < 1 || i.smtpPort > 65535) f.smtpPort = 'Port must be 1–65535.';
    else if (i.smtpSecurity === 'SSL' && i.smtpPort === 587) f.smtpSecurity = 'Port 587 uses STARTTLS. Use SSL with 465.';
    else if (i.smtpSecurity === 'STARTTLS' && i.smtpPort === 465) f.smtpSecurity = 'Port 465 uses SSL. Use STARTTLS with 587.';
    if (!i.smtpAuthRequired && i.provider !== 'Custom SMTP / IMAP') f.smtpAuthRequired = 'This provider requires SMTP authentication.';
    if (i.smtpSecurity === 'None' && i.smtpAuthRequired) f.smtpSecurity = 'Passwords would be sent unencrypted. Use STARTTLS or SSL.';
  }
  if (i.incomingEnabled && !oauth) {
    if (!i.imapHost) f.imapHost = 'Incoming server is required when Incoming is on.';
    else if (!/^[a-z0-9.-]+$/i.test(i.imapHost)) f.imapHost = 'Enter a server name like imap.example.com.';
    if (i.imapPort < 1 || i.imapPort > 65535) f.imapPort = 'Port must be 1–65535.';
    else if (i.imapSecurity === 'SSL' && i.imapPort === 143) f.imapSecurity = 'Port 143 uses STARTTLS. Use SSL with 993.';
  }
  if (i.incomingEnabled && !i.imapFolder) f.imapFolder = 'Enter the folder (INBOX).';
  if (i.timeoutSeconds < 5 || i.timeoutSeconds > 120) f.timeoutSeconds = '5–120 seconds.';
  if (i.maxAttachmentMb < 1 || i.maxAttachmentMb > 35) f.maxAttachmentMb = '1–35 MB.';
  return f;
}

const SECRET_FIELDS = ['clientSecret', 'password', 'clientId'];
const show = (k: string, v: unknown) => (SECRET_FIELDS.includes(k) ? '' : k.endsWith('Html') ? `${String(v ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)}` : String(v ?? ''));

export async function saveAccount(db: Db, key: string | null, raw: unknown, me: User, ip: string) {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    const f: Record<string, string> = {};
    for (const iss of parsed.error.issues) f[String(iss.path[0] ?? 'form')] ??= iss.code === 'invalid_value' ? 'Choose one of the options.' : 'This value is not valid.';
    logFieldErrors(f, key, me);
    throw invalid(f);
  }
  const i = parsed.data;
  i.email = i.email.toLowerCase();
  const existing = key ? (await configFor(db, key)).row : null;
  if (key === 'env') throw new HttpError(409, 'The .env mailbox is read-only. Add an account here instead.');
  const f = validate(i, existing);
  if (!f.name) {
    const [dup] = await db.select({ id: emailAccounts.id }).from(emailAccounts).where(and(sql`lower(${emailAccounts.name}) = ${i.name.toLowerCase()}`, existing ? ne(emailAccounts.id, existing.id) : sql`true`));
    if (dup) f.name = 'Another account already has this name.';
  }
  if (!f.email) {
    const [dup] = await db.select({ id: emailAccounts.id }).from(emailAccounts).where(and(eq(emailAccounts.email, i.email), existing ? ne(emailAccounts.id, existing.id) : sql`true`));
    if (dup) f.email = 'This email address already has an account.';
  }
  if (Object.keys(f).length) {
    logFieldErrors(f, key, me);
    throw invalid(f);
  }
  const oauth = i.authMethod.startsWith('OAuth');
  const values = {
    name: i.name, email: i.email, company: i.company, provider: i.provider, purpose: i.purpose, description: i.description, displayName: i.displayName, replyTo: i.replyTo.toLowerCase(), enabled: i.enabled,
    isDefaultOutgoing: i.isDefaultOutgoing, isDefaultIncoming: i.isDefaultIncoming, authMethod: i.authMethod, tenantId: oauth ? i.tenantId : '', username: oauth ? '' : i.username || i.email,
    outgoingEnabled: i.outgoingEnabled, smtpHost: i.smtpHost, smtpPort: i.smtpPort, smtpSecurity: i.smtpSecurity, smtpAuthRequired: i.smtpAuthRequired, alwaysBcc: i.alwaysBcc.toLowerCase(),
    incomingEnabled: i.incomingEnabled, imapHost: i.imapHost, imapPort: i.imapPort, imapSecurity: i.imapSecurity, imapFolder: i.imapFolder || 'INBOX', validateCert: i.validateCert,
    signatureEnabled: i.signatureEnabled, signatureHtml: cleanHtml(i.signatureHtml), footerEnabled: i.footerEnabled, footerHtml: cleanHtml(i.footerHtml),
    timeoutSeconds: i.timeoutSeconds, maxAttachmentMb: i.maxAttachmentMb, healthMonitoring: i.healthMonitoring, errorRecipient: i.errorRecipient.toLowerCase(), updatedBy: me.id, updatedAt: new Date(),
    ...(oauth && i.clientId ? { clientId: i.clientId } : {}),
    ...(oauth && i.clientSecret ? { clientSecretEnc: encryptSecret(i.clientSecret) } : {}),
    ...(!oauth && i.password ? { passwordEnc: encryptSecret(i.password) } : {}),
    // Switching method drops the other method's secrets
    ...(oauth ? { passwordEnc: null } : { clientId: '', clientSecretEnc: null }),
    // A changed connection is no longer "Connected" until tested again
    ...(existing && connectionChanged(existing, i) ? { connectionStatus: 'Not tested' } : {}),
  };
  const row = await db.transaction(async (tx) => {
    if (i.isDefaultOutgoing) await tx.update(emailAccounts).set({ isDefaultOutgoing: false }).where(and(eq(emailAccounts.isDefaultOutgoing, true), existing ? ne(emailAccounts.id, existing.id) : sql`true`));
    if (i.isDefaultIncoming) await tx.update(emailAccounts).set({ isDefaultIncoming: false }).where(and(eq(emailAccounts.isDefaultIncoming, true), existing ? ne(emailAccounts.id, existing.id) : sql`true`));
    if (existing) return (await tx.update(emailAccounts).set(values).where(eq(emailAccounts.id, existing.id)).returning())[0]!;
    return (await tx.insert(emailAccounts).values({ ...values, clientId: values.clientId ?? '', createdBy: me.id }).returning())[0]!;
  });
  // Audit (secrets: "changed" only)
  const ev: { action: string; field: string; previous: string; next: string }[] = [];
  if (!existing) ev.push({ action: 'Account created', field: '', previous: '', next: `${row.name} <${row.email}> (${row.provider}, ${row.authMethod})` });
  else {
    const before = existing as unknown as Record<string, unknown>;
    const after = row as unknown as Record<string, unknown>;
    for (const k of Object.keys(LABELS)) {
      if (k === 'clientSecret' || k === 'password') continue;
      if (String(before[k] ?? '') !== String(after[k] ?? ''))
        ev.push({ action: k === 'enabled' ? (row.enabled ? 'Account enabled' : 'Account disabled') : k.startsWith('isDefault') ? 'Default account changed' : k === 'authMethod' ? 'Authentication changed' : 'Account updated', field: LABELS[k]!, previous: show(k, before[k]), next: show(k, after[k]) });
    }
  }
  if (i.clientSecret && oauth) ev.push({ action: 'Credential updated', field: 'Client Secret', previous: existing?.clientSecretEnc ? '(set)' : '', next: '(changed)' });
  if (i.password && !oauth) ev.push({ action: 'Credential updated', field: 'Password', previous: existing?.passwordEnc ? '(set)' : '', next: '(changed)' });
  if (ev.length) await db.insert(emailAccountAudit).values(ev.map((e) => ({ ...e, accountId: row.id, byUser: me.id, ip: ip.slice(0, 64) })));
  invalidateRoutes();
  return view(row);
}
const CONN = ['email', 'authMethod', 'tenantId', 'username', 'smtpHost', 'smtpPort', 'smtpSecurity', 'smtpAuthRequired', 'imapHost', 'imapPort', 'imapSecurity', 'imapFolder', 'outgoingEnabled', 'incomingEnabled', 'validateCert'] as const;
function connectionChanged(a: AccountRow, i: z.infer<typeof schema>) {
  return CONN.some((k) => String((a as Record<string, unknown>)[k]) !== String((i as Record<string, unknown>)[k])) || !!i.password || !!i.clientSecret || (!!i.clientId && i.clientId !== a.clientId);
}
/** Field mistakes on the account form: logged as 'User input' (no alerts). */
function logFieldErrors(f: Record<string, string>, key: string | null, me: User) {
  for (const [field, msg] of Object.entries(f).slice(0, 5))
    captureError({ title: `Email account: ${fieldLabel(field)} — ${msg}`, category: 'User input', severity: 'Low', source: 'Backend', module: 'Email', page: '/settings/email-accounts', field, recordId: key ?? 'new', userId: me.id, operation: key ? 'Update email account' : 'Create email account' });
}

export async function setEnabled(db: Db, key: string, enabled: boolean, me: User, ip: string) {
  const { row } = await configFor(db, key);
  if (!row) throw new HttpError(409, 'The .env mailbox cannot be switched off here.');
  await db.update(emailAccounts).set({ enabled, ...(enabled ? {} : { isDefaultOutgoing: false, isDefaultIncoming: false }), updatedBy: me.id, updatedAt: new Date() }).where(eq(emailAccounts.id, row.id));
  await db.insert(emailAccountAudit).values({ accountId: row.id, action: enabled ? 'Account enabled' : 'Account disabled', field: 'Enable Account', previous: String(row.enabled), next: String(enabled), byUser: me.id, ip: ip.slice(0, 64) });
  invalidateRoutes();
  return getAccount(db, key);
}

export async function setDefault(db: Db, key: string, kind: 'outgoing' | 'incoming', me: User, ip: string) {
  const { row } = await configFor(db, key);
  if (!row) throw new HttpError(409, 'The .env mailbox is used automatically when no account is the default.');
  if (!row.enabled) throw invalid({ isDefaultOutgoing: 'A disabled account cannot be the default.' });
  if (kind === 'outgoing' && !row.outgoingEnabled) throw invalid({ isDefaultOutgoing: 'Switch Outgoing on first.' });
  if (kind === 'incoming' && !row.incomingEnabled) throw invalid({ isDefaultIncoming: 'Switch Incoming on first.' });
  const col = kind === 'outgoing' ? emailAccounts.isDefaultOutgoing : emailAccounts.isDefaultIncoming;
  await db.transaction(async (tx) => {
    await tx.update(emailAccounts).set(kind === 'outgoing' ? { isDefaultOutgoing: false } : { isDefaultIncoming: false }).where(eq(col, true));
    await tx.update(emailAccounts).set(kind === 'outgoing' ? { isDefaultOutgoing: true } : { isDefaultIncoming: true }).where(eq(emailAccounts.id, row.id));
  });
  await db.insert(emailAccountAudit).values({ accountId: row.id, action: 'Default account changed', field: kind === 'outgoing' ? 'Default Outgoing' : 'Default Incoming', previous: '', next: row.name, byUser: me.id, ip: ip.slice(0, 64) });
  invalidateRoutes();
  return getAccount(db, key);
}

// ---- Tests ---------------------------------------------------------------------------------------------------------

export async function runTests(db: Db, key: string, keys: TestKey[], me: User, ip: string, probes: ProbeDeps = currentProbes()) {
  const { cfg, row } = await configFor(db, key);
  const r = await runAndRecord(db, cfg, keys, me.id, probes);
  await db.insert(emailAccountAudit).values({ accountId: row?.id ?? null, action: 'Connection test run', field: keys.length > 1 ? 'Complete diagnostics' : keys[0]!, previous: '', next: r.overall, byUser: me.id, ip: ip.slice(0, 64) });
  return r;
}

export async function sendTestEmail(db: Db, key: string, raw: unknown, me: User, ip: string) {
  const b = (raw ?? {}) as { to?: unknown; subject?: unknown; message?: unknown };
  const to = String(b.to ?? '').trim().toLowerCase();
  const subject = String(b.subject ?? '').trim().slice(0, 200) || 'HelpDesk Pro test email';
  const message = String(b.message ?? '').trim().slice(0, 2000) || 'This is a test email from HelpDesk Pro.';
  if (!EMAIL_RE.test(to)) throw invalid({ to: 'Enter a valid recipient email address.' });
  const { cfg, row } = await configFor(db, key);
  const problem = sendProblem(cfg);
  if (problem) throw invalid({ form: `This account cannot send: ${problem}` });
  if (row && !row.enabled) throw invalid({ form: 'The account is disabled. Enable it first.' });
  const started = new Date();
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px"><p>${esc(message).replace(/\n/g, '<br>')}</p><p style="color:#6b7280;font-size:12px">Sent from ${esc(cfg.label)} by ${esc(me.fullName || me.username)} at ${started.toISOString()}.</p></div>`;
  let result: { ok: boolean; delivery: string; message: string; logId: number | null; errorCode?: string };
  try {
    const r = await sendLogged({ to: [to], cc: [], bcc: [], subject, html, text: `${message}\n\nSent from ${cfg.label} by ${me.fullName || me.username}.`, attachments: [] }, { source: 'Test email', userId: me.id, accountId: cfg.id, system: true });
    result = { ok: true, delivery: r.delivery, message: `${r.delivery}. Delivery to the inbox cannot be confirmed by the server — check ${to}.`, logId: r.logId };
  } catch (e) {
    const [log] = await db.select({ id: emailLog.id, err: emailLog.lastError, code: emailLog.errorCode }).from(emailLog).where(eq(emailLog.source, 'Test email')).orderBy(desc(emailLog.id)).limit(1);
    result = { ok: false, delivery: 'Failed', message: log?.err || (e instanceof Error ? e.message : String(e)), logId: log?.id ?? null, errorCode: log?.code };
  }
  await db.insert(emailTestRuns).values({ runId: `send-${Date.now()}`, accountId: cfg.id, test: 'Send test email', result: result.ok ? 'Successful' : 'Failed', startedAt: started, finishedAt: new Date(), ms: Date.now() - started.getTime(), code: result.ok ? '' : (result.errorCode ?? 'SEND_FAILED'), message: result.message.slice(0, 2000), runBy: me.id });
  await db.insert(emailAccountAudit).values({ accountId: row?.id ?? null, action: 'Test email sent', field: 'Send Test Email', previous: '', next: `${result.ok ? 'Accepted' : 'Failed'} → ${to}`, byUser: me.id, ip: ip.slice(0, 64) });
  return result;
}

export async function testHistory(db: Db, key: string) {
  const { cfg } = await configFor(db, key);
  return db
    .select({ id: emailTestRuns.id, runId: emailTestRuns.runId, test: emailTestRuns.test, result: emailTestRuns.result, startedAt: emailTestRuns.startedAt, finishedAt: emailTestRuns.finishedAt, ms: emailTestRuns.ms, code: emailTestRuns.code, message: emailTestRuns.message, solution: emailTestRuns.solution, field: emailTestRuns.field, byName: users.fullName })
    .from(emailTestRuns)
    .leftJoin(users, eq(users.id, emailTestRuns.runBy))
    .where(cfg.id ? eq(emailTestRuns.accountId, cfg.id) : sql`${emailTestRuns.accountId} is null`)
    .orderBy(desc(emailTestRuns.id))
    .limit(60);
}

export async function auditTrail(db: Db, key: string | null) {
  const where = key === null ? sql`true` : key === 'env' ? sql`${emailAccountAudit.accountId} is null` : eq(emailAccountAudit.accountId, (await configFor(db, key)).row!.id);
  return db
    .select({ id: emailAccountAudit.id, accountId: emailAccountAudit.accountId, accountName: emailAccounts.name, action: emailAccountAudit.action, field: emailAccountAudit.field, previous: emailAccountAudit.previous, next: emailAccountAudit.next, at: emailAccountAudit.at, ip: emailAccountAudit.ip, byName: users.fullName })
    .from(emailAccountAudit)
    .leftJoin(users, eq(users.id, emailAccountAudit.byUser))
    .leftJoin(emailAccounts, eq(emailAccounts.id, emailAccountAudit.accountId))
    .where(where)
    .orderBy(desc(emailAccountAudit.id))
    .limit(200);
}

// ---- Queue ---------------------------------------------------------------------------------------------------------

const STUCK_MIN = 10;
export async function queue(db: Db, q: Record<string, unknown>) {
  const page = Math.max(1, Number(q.page) || 1);
  const size = 50;
  const conds = [];
  const status = String(q.status ?? '');
  if (status === 'Unknown') conds.push(and(eq(emailLog.status, 'Sending'), lt(emailLog.lastAttemptAt, sql`now() - interval '${sql.raw(String(STUCK_MIN))} minutes'`)));
  else if (status) conds.push(eq(emailLog.status, status));
  const acc = String(q.account ?? '');
  if (acc === 'env') conds.push(sql`${emailLog.accountId} is null`);
  else if (acc && Number(acc)) conds.push(eq(emailLog.accountId, Number(acc)));
  const source = String(q.source ?? '');
  if (source) conds.push(eq(emailLog.source, source));
  const term = String(q.q ?? '').trim();
  if (term) conds.push(or(ilike(emailLog.recipients, `%${term}%`), ilike(emailLog.subject, `%${term}%`)));
  if (q.from) conds.push(gte(emailLog.createdAt, new Date(`${String(q.from)}T00:00:00+05:30`)));
  if (q.to) conds.push(lt(emailLog.createdAt, new Date(new Date(`${String(q.to)}T00:00:00+05:30`).getTime() + 86_400_000)));
  const where = conds.length ? and(...conds) : sql`true`;
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(emailLog).where(where)) as [{ n: number }];
  const items = await db
    .select({
      id: emailLog.id, accountId: emailLog.accountId, accountLabel: emailLog.accountLabel, sender: emailLog.sender, recipients: emailLog.recipients, subject: emailLog.subject, source: emailLog.source,
      status: sql<string>`case when ${emailLog.status} = 'Sending' and ${emailLog.lastAttemptAt} < now() - interval '${sql.raw(String(STUCK_MIN))} minutes' then 'Unknown' else ${emailLog.status} end`,
      delivery: emailLog.delivery, attempts: emailLog.attempts, lastError: emailLog.lastError, errorCode: emailLog.errorCode, retryable: emailLog.retryable, createdAt: emailLog.createdAt, lastAttemptAt: emailLog.lastAttemptAt, sentAt: emailLog.sentAt, byName: users.fullName,
    })
    .from(emailLog)
    .leftJoin(users, eq(users.id, emailLog.createdBy))
    .where(where)
    .orderBy(desc(emailLog.id))
    .limit(size)
    .offset((page - 1) * size);
  const sources = (await db.selectDistinct({ s: emailLog.source }).from(emailLog)).map((x) => x.s).sort();
  return { items, total: n, page, pages: Math.max(1, Math.ceil(n / size)), sources };
}

export async function retryQueued(db: Db, id: number, me: User) {
  const [row] = await db.select({ status: emailLog.status, retryable: emailLog.retryable }).from(emailLog).where(eq(emailLog.id, id));
  if (!row) throw notFound('Email');
  if (row.status !== 'Failed') throw new HttpError(409, `Only failed emails can be retried (this one is ${row.status}).`);
  if (!row.retryable) throw new HttpError(409, 'This email cannot be resent from here (it held a one-time link or attachments). Do the action again instead, e.g. send a new invitation or reset link.');
  try {
    const r = await retryLogged(id, me.id);
    if (!r) throw new HttpError(409, 'This email is already being retried.');
    return { ok: true, message: `${r.delivery}.` };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

// ---- Health ---------------------------------------------------------------------------------------------------------

/** Light checks of every enabled, monitored mailbox; alerts go through the Error Log (deduplicated, with cooldown). */
export async function healthCheck(db: Db, probes: ProbeDeps = currentProbes()) {
  const rows = await db.select().from(emailAccounts).where(and(eq(emailAccounts.enabled, true), eq(emailAccounts.healthMonitoring, true)));
  const targets: { cfg: MailConfig; row: AccountRow | null }[] = rows.map((r) => ({ cfg: accountConfig(r), row: r }));
  const env = envConfig();
  if (env) targets.push({ cfg: env, row: null });
  let problems = 0;
  for (const t of targets) {
    const c = t.cfg;
    let status: string;
    const sp = t.row ? (c.outgoingEnabled ? sendProblem(c) : '') : '';
    if (sp && !c.secretProblem) status = 'Not Configured';
    else {
      const keys: TestKey[] = isOAuth(c) ? ['oauth'] : c.outgoingEnabled ? ['auth'] : [];
      if (c.incomingEnabled) keys.push(isOAuth(c) ? 'incoming' : 'imap');
      if (!keys.length) status = 'Not Configured';
      else {
        const r = await runAndRecord(db, c, keys, null, probes, { silent: false, source: 'Background Job' });
        const failed = r.results.filter((x) => x.result === 'Failed');
        const authFail = failed.some((x) => /AUTH_FAILED|AUTH_DISABLED|SECRET|INVALID_CLIENT|INVALID_TENANT|MISSING_OAUTH|PERMISSION|MISSING_OAUTH_SCOPE/.test(x.code));
        status = authFail ? 'Authentication Required' : failed.length ? 'Disconnected' : r.overall === 'Warning' ? 'Warning' : 'Healthy';
      }
    }
    // Sending failures in the last 24 h and stuck mail
    const [s] = (
      await db.execute<{ failed: number; stuck: number }>(sql`select count(*) filter (where status = 'Failed' and created_at > now() - interval '24 hours')::int as failed,
        count(*) filter (where status = 'Sending' and last_attempt_at < now() - interval '${sql.raw(String(STUCK_MIN))} minutes')::int as stuck
        from email_log where ${c.id ? sql`account_id = ${c.id}` : sql`account_id is null`}`)
    ).rows;
    if (status === 'Healthy' && (s?.failed ?? 0) >= 5) status = 'Critical';
    else if (status === 'Healthy' && ((s?.failed ?? 0) > 0 || (s?.stuck ?? 0) > 0)) status = 'Warning';
    if ((s?.failed ?? 0) >= 3)
      captureError({ title: `Repeated email sending failures — ${c.label}`, message: `${s!.failed} emails failed in the last 24 hours. Open Email Queue for details.`, category: 'Integration', severity: 'High', source: 'Background Job', module: 'Email', recordId: c.id ?? 'env', operation: 'Email health check' });
    if (status !== 'Healthy') problems++;
    const at = new Date();
    if (t.row) await db.update(emailAccounts).set({ healthStatus: status, healthCheckedAt: at }).where(eq(emailAccounts.id, t.row.id));
    else await setEnvStatus({ healthStatus: status, healthCheckedAt: at.toISOString() });
  }
  const v = JSON.stringify({ at: new Date().toISOString(), checked: targets.length, problems });
  await db.insert(appSettings).values({ key: 'email_health_run', value: v }).onConflictDoUpdate({ target: appSettings.key, set: { value: v, updatedAt: new Date() } });
  return { checked: targets.length, problems };
}

export const QUEUE_STATUSES = ['Sending', 'Sent', 'Failed', 'Unknown'] as const;

