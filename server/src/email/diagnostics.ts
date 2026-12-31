/**
 * Connection Testing Centre: server-side tests of one mailbox (an Email Account or the .env mailbox).
 *
 *  SMTP connection · IMAP connection · Authentication · SSL certificate · OAuth authorization ·
 *  Incoming email (read-only preview, nothing marked as read) · Send test email · Complete diagnostics.
 *
 * Each result: test, start / finish, result (Successful | Failed | Warning | Not Applicable | Not Configured),
 * response time, error code, message, field and suggested solution. Results are stored (email_test_runs);
 * failures go to the Error Log (module Email) as silent entries — the admin already sees them on screen.
 * The overall result is never "Successful" when an essential test failed.
 */
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { emailAccounts, emailTestRuns } from '../db/schema.js';
import { captureError, sanitize } from '../errors/capture.js';
import { classify, type Classified } from './classify.js';
import { isOAuth, setEnvStatus, smtpOptions, type MailConfig } from './runtime.js';

export const TESTS = ['smtp', 'imap', 'auth', 'ssl', 'oauth', 'incoming'] as const;
export type TestKey = (typeof TESTS)[number];
export const TEST_NAMES: Record<TestKey | 'send' | 'all', string> = {
  smtp: 'SMTP connection', imap: 'IMAP connection', auth: 'Authentication', ssl: 'SSL certificate', oauth: 'OAuth authorization', incoming: 'Incoming email', send: 'Send test email', all: 'Complete diagnostics',
};
export type Result = 'Successful' | 'Failed' | 'Warning' | 'Not Applicable' | 'Not Configured';
export type TestResult = { test: string; key: string; result: Result; startedAt: string; finishedAt: string; ms: number; code: string; message: string; field: string; solution: string; details?: Record<string, unknown> };

type Fetch = typeof fetch;
export type ProbeDeps = {
  fetch: Fetch;
  smtpVerify: (opts: ReturnType<typeof smtpOptions>) => Promise<unknown>;
  imapCheck: (c: MailConfig, preview: boolean) => Promise<{ folder: string; messages: number; latest: { subject: string; from: string; date: string }[] }>;
  tlsProbe: (host: string, port: number, mode: 'SSL' | 'STARTTLS-SMTP', timeoutMs: number, validate: boolean) => Promise<{ authorized: boolean; error: string; subject: string; issuer: string; validTo: string; protocol: string }>;
};

// ---- real probes --------------------------------------------------------------------------------------------------

const realSmtpVerify: ProbeDeps['smtpVerify'] = (opts) => nodemailer.createTransport(opts).verify();

const realImapCheck: ProbeDeps['imapCheck'] = async (c, preview) => {
  const client = new ImapFlow({
    host: c.imapHost, port: c.imapPort, secure: c.imapSecurity === 'SSL', doSTARTTLS: c.imapSecurity === 'STARTTLS' ? true : c.imapSecurity === 'None' ? false : undefined,
    auth: { user: c.username, pass: c.password ?? '' }, tls: { rejectUnauthorized: c.validateCert }, logger: false,
    connectionTimeout: c.timeoutSeconds * 1000, greetingTimeout: c.timeoutSeconds * 1000, socketTimeout: Math.max(30, c.timeoutSeconds * 2) * 1000,
  });
  client.on('error', () => undefined);
  await client.connect();
  try {
    const st = await client.status(c.imapFolder, { messages: true });
    const latest: { subject: string; from: string; date: string }[] = [];
    if (preview && st.messages) {
      // Read-only: EXAMINE the folder and fetch envelopes only (no \Seen flag is set)
      const lock = await client.getMailboxLock(c.imapFolder, { readOnly: true });
      try {
        const from = Math.max(1, st.messages - 2);
        for await (const m of client.fetch(`${from}:*`, { envelope: true })) latest.push({ subject: m.envelope?.subject ?? '', from: m.envelope?.from?.[0]?.address ?? '', date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : '' });
      } finally {
        lock.release();
      }
    }
    return { folder: c.imapFolder, messages: st.messages ?? 0, latest: latest.reverse() };
  } finally {
    await client.logout().catch(() => undefined);
  }
};

const realTlsProbe: ProbeDeps['tlsProbe'] = (host, port, mode, timeoutMs, validate) =>
  new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
      if (!done) (done = true), fn();
    };
    const upgrade = (socket?: net.Socket) => {
      const t = tls.connect({ host, port, servername: host, socket, rejectUnauthorized: false, timeout: timeoutMs }, () => {
        const cert = t.getPeerCertificate();
        const authorized = t.authorized;
        const error = t.authorizationError ? String(t.authorizationError) : '';
        const name = (o: unknown) => (o && typeof o === 'object' ? String((o as Record<string, unknown>).CN ?? (o as Record<string, unknown>).O ?? '') : '');
        finish(() => resolve({ authorized: validate ? authorized : true, error: authorized ? '' : error, subject: name(cert.subject), issuer: name(cert.issuer), validTo: cert.valid_to ? new Date(cert.valid_to).toISOString() : '', protocol: t.getProtocol() ?? '' }));
        t.end();
      });
      t.on('error', (e) => finish(() => reject(e)));
      t.on('timeout', () => (t.destroy(), finish(() => reject(Object.assign(new Error('TLS timeout'), { code: 'ETIMEDOUT' })))));
    };
    if (mode === 'SSL') return upgrade();
    // SMTP STARTTLS: greeting → EHLO → STARTTLS → TLS handshake on the same socket
    const s = net.connect({ host, port, timeout: timeoutMs });
    let buf = '';
    let step = 0;
    s.on('data', (d) => {
      buf += d.toString('latin1');
      if (!/\r?\n$/.test(buf)) return;
      const last = buf.trim().split(/\r?\n/).pop() ?? '';
      if (!/^\d{3} /.test(last)) return;
      buf = '';
      if (step === 0 && last.startsWith('220')) (step = 1), s.write('EHLO helpdesk-pro.local\r\n');
      else if (step === 1 && last.startsWith('250')) (step = 2), s.write('STARTTLS\r\n');
      else if (step === 2 && last.startsWith('220')) (step = 3), s.removeAllListeners('data'), upgrade(s);
      else finish(() => (s.destroy(), reject(Object.assign(new Error(`Server answered: ${last.slice(0, 120)}`), { code: 'ESTARTTLS' }))));
    });
    s.on('error', (e) => finish(() => reject(e)));
    s.on('timeout', () => (s.destroy(), finish(() => reject(Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' })))));
  });

export const realProbes: ProbeDeps = { fetch: (...a) => fetch(...a), smtpVerify: realSmtpVerify, imapCheck: realImapCheck, tlsProbe: realTlsProbe };
let override: ProbeDeps | null = null;
/** Tests only: fake servers. */
export const setEmailProbes = (d: ProbeDeps | null) => void (override = d);
export const currentProbes = () => override ?? realProbes;

// ---- Microsoft 365 (Graph) ----------------------------------------------------------------------------------------

/** Client-credentials token; the granted application permissions come from the token's "roles" claim. */
export async function graphToken(c: MailConfig, f: Fetch) {
  const res = await f(`https://login.microsoftonline.com/${encodeURIComponent(c.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret ?? '', scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
    signal: AbortSignal.timeout(c.timeoutSeconds * 1000),
  });
  const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!res.ok || !j.access_token) throw Object.assign(new Error(`${j.error ?? `HTTP ${res.status}`}: ${(j.error_description ?? '').split('\r\n')[0]}`), { code: j.error ?? `HTTP_${res.status}` });
  let roles: string[] = [];
  try {
    const payload = JSON.parse(Buffer.from(j.access_token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { roles?: string[] };
    roles = payload.roles ?? [];
  } catch {
    /* opaque token */
  }
  return { token: j.access_token, expiresAt: new Date(Date.now() + (j.expires_in ?? 3600) * 1000), roles };
}

// ---- the tests ------------------------------------------------------------------------------------------------------

const now = () => new Date();
function out(key: string, started: Date, result: Result, p: Partial<TestResult> = {}): TestResult {
  const fin = now();
  return { test: TEST_NAMES[key as TestKey] ?? key, key, result, startedAt: started.toISOString(), finishedAt: fin.toISOString(), ms: fin.getTime() - started.getTime(), code: '', message: '', field: '', solution: '', ...p };
}
const fail = (key: string, started: Date, k: Classified, details?: Record<string, unknown>) => out(key, started, 'Failed', { code: k.code, message: `${k.title}: ${k.message}`, field: k.field, solution: k.solution, details });

export async function runTest(key: TestKey, c: MailConfig, d: ProbeDeps): Promise<TestResult> {
  const t0 = now();
  if (c.secretProblem) return out(key, t0, 'Failed', { code: 'SECRET_UNREADABLE', message: c.secretProblem, field: isOAuth(c) ? 'clientSecret' : 'password', solution: 'Enter the password / client secret again and save.' });
  const oauth = isOAuth(c);
  try {
    switch (key) {
      case 'smtp': {
        if (oauth) return out(key, t0, 'Not Applicable', { message: 'Mail is sent through Microsoft Graph (HTTPS), not SMTP.' });
        if (!c.outgoingEnabled) return out(key, t0, 'Not Applicable', { message: 'Outgoing is switched off.' });
        if (!c.smtpHost) return out(key, t0, 'Not Configured', { code: 'MISSING_SMTP_SERVER', message: 'SMTP server is empty.', field: 'smtpHost', solution: 'Enter the SMTP server (e.g. smtp.office365.com, smtp.gmail.com).' });
        if (c.smtpSecurity === 'SSL' && c.smtpPort === 587) return out(key, t0, 'Failed', { code: 'TLS_MISMATCH', message: 'Port 587 uses STARTTLS, not SSL.', field: 'smtpSecurity', solution: 'Use STARTTLS with 587, or SSL with 465.' });
        await d.smtpVerify(smtpOptions(c));
        return out(key, t0, c.smtpSecurity === 'None' ? 'Warning' : 'Successful', { message: c.smtpSecurity === 'None' ? `Connected to ${c.smtpHost}:${c.smtpPort} without encryption.` : `Connected and signed in to ${c.smtpHost}:${c.smtpPort} (${c.smtpSecurity}).`, solution: c.smtpSecurity === 'None' ? 'Use STARTTLS or SSL so passwords are not sent in clear text.' : '' });
      }
      case 'imap': {
        if (!c.incomingEnabled) return out(key, t0, 'Not Applicable', { message: 'Incoming is switched off.' });
        if (oauth) return out(key, t0, 'Not Applicable', { message: 'Incoming mail is read through Microsoft Graph; see “Incoming email”.' });
        if (!c.imapHost) return out(key, t0, 'Not Configured', { code: 'MISSING_IMAP_SERVER', message: 'IMAP server is empty.', field: 'imapHost', solution: 'Enter the IMAP server (e.g. outlook.office365.com, imap.gmail.com).' });
        const r = await d.imapCheck(c, false);
        return out(key, t0, 'Successful', { message: `Connected and signed in to ${c.imapHost}:${c.imapPort}; folder “${r.folder}” has ${r.messages} messages.` });
      }
      case 'auth': {
        if (oauth) {
          if (!c.tenantId || !c.clientId || !c.clientSecret) return out(key, t0, 'Not Configured', { code: 'MISSING_OAUTH', message: 'Tenant ID, Client ID or Client Secret is empty.', field: !c.tenantId ? 'tenantId' : !c.clientId ? 'clientId' : 'clientSecret', solution: 'Fill all three from the Entra ID app registration.' });
          await graphToken(c, d.fetch);
          return out(key, t0, 'Successful', { message: 'Microsoft 365 accepted the app credentials.' });
        }
        if (c.outgoingEnabled && c.smtpHost) {
          if (!c.smtpAuthRequired) return out(key, t0, 'Warning', { message: 'SMTP authentication is switched off.', field: 'smtpAuthRequired', solution: 'Only use this for an internal relay that allows it.' });
          await d.smtpVerify(smtpOptions(c));
          return out(key, t0, 'Successful', { message: 'The SMTP server accepted the username and password.' });
        }
        if (c.incomingEnabled && c.imapHost) {
          await d.imapCheck(c, false);
          return out(key, t0, 'Successful', { message: 'The IMAP server accepted the username and password.' });
        }
        return out(key, t0, 'Not Configured', { code: 'MISSING_SERVER', message: 'No SMTP or IMAP server is set.', field: 'smtpHost' });
      }
      case 'ssl': {
        const target = oauth ? { host: 'graph.microsoft.com', port: 443, mode: 'SSL' as const } : c.outgoingEnabled && c.smtpHost ? { host: c.smtpHost, port: c.smtpPort, mode: c.smtpSecurity === 'SSL' ? ('SSL' as const) : c.smtpSecurity === 'STARTTLS' ? ('STARTTLS-SMTP' as const) : null } : c.incomingEnabled && c.imapHost ? { host: c.imapHost, port: c.imapPort, mode: c.imapSecurity === 'SSL' ? ('SSL' as const) : null } : null;
        if (!target) return out(key, t0, 'Not Configured', { message: 'No server to check.' });
        if (!target.mode) return out(key, t0, 'Warning', { code: 'NO_ENCRYPTION', message: `${target.host}:${target.port} is used without encryption.`, field: 'smtpSecurity', solution: 'Use SSL (465 / 993) or STARTTLS (587).' });
        const r = await d.tlsProbe(target.host, target.port, target.mode, c.timeoutSeconds * 1000, c.validateCert);
        const days = r.validTo ? Math.floor((new Date(r.validTo).getTime() - Date.now()) / 86_400_000) : null;
        const details = { host: target.host, port: target.port, subject: r.subject, issuer: r.issuer, validTo: r.validTo, protocol: r.protocol, daysLeft: days };
        if (!r.authorized) return fail(key, t0, classify(Object.assign(new Error(r.error || 'certificate not trusted'), { code: r.error }), 'TLS'), details);
        if (days !== null && days < 15) return out(key, t0, 'Warning', { code: 'SSL_EXPIRES_SOON', message: `Certificate of ${target.host} expires in ${days} days.`, solution: 'The provider must renew it soon.', details });
        return out(key, t0, 'Successful', { message: `${target.host}: trusted certificate (${r.protocol}), issued by ${r.issuer || '—'}, valid until ${r.validTo ? r.validTo.slice(0, 10) : '—'}.`, details });
      }
      case 'oauth': {
        if (!oauth) return out(key, t0, 'Not Applicable', { message: 'This account signs in with a password.' });
        if (!c.tenantId || !c.clientId || !c.clientSecret) return out(key, t0, 'Not Configured', { code: 'MISSING_OAUTH', message: 'Tenant ID, Client ID or Client Secret is empty.', field: !c.tenantId ? 'tenantId' : !c.clientId ? 'clientId' : 'clientSecret' });
        const t = await graphToken(c, d.fetch);
        const details = { roles: t.roles, tokenExpiresAt: t.expiresAt.toISOString() };
        if (!t.roles.includes('Mail.Send')) return out(key, t0, 'Failed', { code: 'MISSING_OAUTH_SCOPE', message: `Signed in, but the app has no Mail.Send permission (granted: ${t.roles.join(', ') || 'none'}).`, field: 'clientId', solution: 'Entra ID → App registrations → API permissions → Microsoft Graph → Application → Mail.Send, then “Grant admin consent”.', details });
        const incomingOk = t.roles.some((r) => r === 'Mail.Read' || r === 'Mail.ReadWrite' || r === 'Mail.ReadBasic.All' || r === 'Mail.ReadBasic');
        if (c.incomingEnabled && !incomingOk) return out(key, t0, 'Warning', { code: 'MISSING_OAUTH_SCOPE', message: `Mail.Send is granted; incoming needs Mail.Read (granted: ${t.roles.join(', ')}).`, field: 'clientId', solution: 'Add the Mail.Read application permission with admin consent, or switch Incoming off.', details });
        return out(key, t0, 'Successful', { message: `Authorized. Permissions: ${t.roles.join(', ')}. Token valid until ${t.expiresAt.toISOString().slice(11, 16)} UTC (renewed automatically).`, details });
      }
      case 'incoming': {
        if (!c.incomingEnabled) return out(key, t0, 'Not Applicable', { message: 'Incoming is switched off.' });
        if (oauth) {
          const t = await graphToken(c, d.fetch);
          const folder = c.imapFolder && c.imapFolder.toUpperCase() !== 'INBOX' ? c.imapFolder : 'inbox';
          const res = await d.fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(c.email)}/mailFolders/${encodeURIComponent(folder)}/messages?$top=3&$select=subject,from,receivedDateTime&$orderby=receivedDateTime desc`, { headers: { Authorization: `Bearer ${t.token}` }, signal: AbortSignal.timeout(c.timeoutSeconds * 1000) });
          if (!res.ok) {
            const j = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
            throw Object.assign(new Error(`(${res.status} ${j.error?.code ?? ''}) ${j.error?.message ?? ''}`), { code: j.error?.code ?? `HTTP_${res.status}` });
          }
          const j = (await res.json()) as { value: { subject?: string; from?: { emailAddress?: { address?: string } }; receivedDateTime?: string }[] };
          const latest = j.value.map((m) => ({ subject: m.subject ?? '', from: m.from?.emailAddress?.address ?? '', date: m.receivedDateTime ?? '' }));
          return out(key, t0, 'Successful', { message: `Read ${latest.length} latest message(s) from “${folder}” (read-only; nothing was marked as read).`, details: { latest } });
        }
        if (!c.imapHost) return out(key, t0, 'Not Configured', { code: 'MISSING_IMAP_SERVER', message: 'IMAP server is empty.', field: 'imapHost' });
        const r = await d.imapCheck(c, true);
        return out(key, t0, 'Successful', { message: `“${r.folder}” has ${r.messages} messages; latest ${r.latest.length} shown (read-only; nothing was marked as read).`, details: { latest: r.latest } });
      }
    }
  } catch (err) {
    const area = key === 'imap' || (key === 'incoming' && !oauth) ? 'IMAP' : key === 'ssl' ? (oauth ? 'Graph' : 'TLS') : oauth ? (key === 'incoming' ? 'Graph' : 'OAuth') : c.outgoingEnabled && c.smtpHost ? 'SMTP' : 'IMAP';
    return fail(key, t0, classify(err, area), { technical: sanitize(err, 400) });
  }
}

const ESSENTIAL: Record<string, TestKey[]> = { oauth: ['auth', 'oauth'], password: ['auth', 'smtp'] };

export function overall(rs: TestResult[], c: MailConfig): Result {
  const essential = ESSENTIAL[isOAuth(c) ? 'oauth' : 'password']!;
  if (rs.some((r) => r.result === 'Failed' && essential.includes(r.key as TestKey))) return 'Failed';
  if (rs.some((r) => r.result === 'Failed')) return 'Warning';
  if (rs.some((r) => r.result === 'Warning')) return 'Warning';
  if (rs.every((r) => r.result === 'Not Configured' || r.result === 'Not Applicable')) return 'Not Configured';
  return 'Successful';
}

/** Run tests, store results, update the account's status; failures logged (silent) to the Error Log. */
export async function runAndRecord(db: Db, c: MailConfig, keys: TestKey[], userId: number | null, d: ProbeDeps = realProbes, opts: { silent?: boolean; source?: 'Backend' | 'Background Job' } = {}) {
  const runId = randomUUID();
  const results: TestResult[] = [];
  for (const k of keys) results.push(await runTest(k, c, d));
  const total = overall(results, c);
  await db.insert(emailTestRuns).values(
    results.map((r) => ({ runId, accountId: c.id, test: r.test, result: r.result, startedAt: new Date(r.startedAt), finishedAt: new Date(r.finishedAt), ms: r.ms, code: r.code.slice(0, 60), message: r.message.slice(0, 2000), solution: r.solution.slice(0, 1000), field: r.field.slice(0, 60), runBy: userId })),
  );
  for (const r of results.filter((x) => x.result === 'Failed')) {
    r.details = { ...r.details, errorCode: `ERR-${captureError({ title: `Email ${r.test} failed: ${r.message.split(':')[0]}`, message: `${r.message} ${r.solution}`, category: 'Integration', severity: r.key === 'auth' || r.key === 'oauth' ? 'High' : 'Medium', source: opts.source ?? 'Backend', module: 'Email', page: '/settings/email-accounts', field: r.field, recordId: c.id ?? 'env', userId, operation: `Test ${r.test} — ${c.label}`, silent: opts.silent ?? true })}` };
  }
  // Status on the account
  const oauthR = results.find((r) => r.key === 'oauth' && r.details?.tokenExpiresAt);
  const firstFail = results.find((r) => r.result === 'Failed');
  const status = total === 'Successful' ? 'Connected' : total === 'Failed' ? 'Failed' : total === 'Warning' ? 'Warning' : 'Not tested';
  const patch = {
    connectionStatus: status,
    lastTestAt: new Date(),
    ...(firstFail ? { lastError: firstFail.message.slice(0, 1000), lastErrorAt: new Date() } : {}),
    ...(oauthR ? { tokenExpiresAt: new Date(String(oauthR.details!.tokenExpiresAt)), grantedScopes: ((oauthR.details!.roles as string[]) ?? []).join(', ').slice(0, 500), lastAuthAt: new Date() } : {}),
    ...(results.some((r) => r.key === 'incoming' && r.result === 'Successful') ? { lastIncomingCheckAt: new Date() } : {}),
  };
  if (c.id) await db.update(emailAccounts).set(patch).where(eq(emailAccounts.id, c.id));
  else
    await setEnvStatus({
      connectionStatus: patch.connectionStatus, lastTestAt: patch.lastTestAt.toISOString(), ...(firstFail ? { lastError: firstFail.message, lastErrorAt: new Date().toISOString() } : {}),
      ...(oauthR ? { tokenExpiresAt: patch.tokenExpiresAt!.toISOString(), grantedScopes: patch.grantedScopes, lastAuthAt: new Date().toISOString() } : {}),
    });
  return { runId, overall: total, results };
}
