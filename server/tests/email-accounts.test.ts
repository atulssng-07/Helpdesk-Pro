/**
 * Email Account Manager: validation, secrets, defaults, sending + queue log, connection tests,
 * error log entries, retry (no duplicates), health check, permissions. Fake mail server and fake probes.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { db, loggedIn, makeUser, testApp } from './helpers.js';
import { setEmailProbes, type ProbeDeps } from '../src/email/diagnostics.js';
import { sendLogged } from '../src/email/runtime.js';

const SECRET = 'Sup3r~Secret.Value_123456';
const jwt = (roles: string[]) => `e30.${Buffer.from(JSON.stringify({ roles })).toString('base64url')}.sig`;
function probes(o: { roles?: string[]; tokenError?: string; smtpError?: Error } = {}): ProbeDeps {
  return {
    fetch: (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/oauth2/v2.0/token')) {
        if (o.tokenError) return new Response(JSON.stringify({ error: 'invalid_client', error_description: `${o.tokenError}: Invalid client secret provided.` }), { status: 401 });
        return new Response(JSON.stringify({ access_token: jwt(o.roles ?? ['Mail.Send']), expires_in: 3599 }), { status: 200 });
      }
      if (u.includes('/messages')) return new Response(JSON.stringify({ value: [{ subject: 'Hello', from: { emailAddress: { address: 'a@b.test' } }, receivedDateTime: '2026-12-30T10:00:00Z' }] }), { status: 200 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
    smtpVerify: async () => {
      if (o.smtpError) throw o.smtpError;
      return true;
    },
    imapCheck: async () => ({ folder: 'INBOX', messages: 3, latest: [] }),
    tlsProbe: async () => ({ authorized: true, error: '', subject: 'graph.microsoft.com', issuer: 'Microsoft Azure RSA TLS', validTo: new Date(Date.now() + 200 * 86_400_000).toISOString(), protocol: 'TLSv1.3' }),
  };
}
afterEach(() => setEmailProbes(null));

const M365 = { name: 'IT Helpdesk', email: 'IT.Helpdesk@dreamzcraft.test', company: 'Dreamzcraft', provider: 'Microsoft 365', purpose: 'Customer Support', displayName: 'Dreamzcraft IT Helpdesk', authMethod: 'OAuth (Microsoft 365 app)', tenantId: 'dreamzcraft.test', clientId: '11111111-2222-3333-4444-555555555555', clientSecret: SECRET, enabled: true, outgoingEnabled: true };
const SMTP = { name: 'Gmail Sales', email: 'sales@gmail.test', company: 'Dreamzcraft', provider: 'Gmail', purpose: 'Sales', authMethod: 'Password / App Password', username: 'sales@gmail.test', password: SECRET, smtpHost: 'smtp.gmail.com', smtpPort: 587, smtpSecurity: 'STARTTLS', enabled: true, outgoingEnabled: true };

async function setup() {
  const t = testApp();
  await makeUser('admin', 'test-pass-123', true, 'Admin');
  return { ...t, admin: await loggedIn(t.app, 'admin') };
}

describe('Email Account Manager', () => {
  it('validates fields, keeps secrets encrypted and never returns them, audits without secrets', async () => {
    const { app, admin } = await setup();
    // Non-admin: refused
    await makeUser('coord', 'test-pass-123', true, 'Service Coordinator');
    const coord = await loggedIn(app, 'coord');
    await coord.get('/api/email-accounts').expect(403);
    await coord.post('/api/email-accounts', M365).expect(403);

    // Field validation
    const bad = (await admin.post('/api/email-accounts', { ...M365, email: 'not-an-email', tenantId: '', clientId: 'x', clientSecret: '', company: '' }).expect(422)).body;
    expect(Object.keys(bad.fields)).toEqual(expect.arrayContaining(['email', 'tenantId', 'clientId', 'clientSecret', 'company']));
    const ssl = (await admin.post('/api/email-accounts', { ...SMTP, provider: 'Custom SMTP / IMAP', smtpSecurity: 'SSL', smtpPort: 587 }).expect(422)).body;
    expect(ssl.fields.smtpSecurity).toMatch(/587 uses STARTTLS/);
    const off = (await admin.post('/api/email-accounts', { ...M365, enabled: false, isDefaultOutgoing: true }).expect(422)).body;
    expect(off.fields.isDefaultOutgoing).toMatch(/disabled account cannot be the default/);
    // Field mistakes are logged as User input (no alerts)
    const ui = await db.execute<{ n: number }>(sql`select count(*)::int as n from error_logs where module = 'Email' and category = 'User input'`);
    expect(ui.rows[0]!.n).toBeGreaterThan(0);

    const a = (await admin.post('/api/email-accounts', M365).expect(201)).body;
    expect(a).toMatchObject({ email: 'it.helpdesk@dreamzcraft.test', hasClientSecret: true, hasPassword: false, clientIdMasked: '1111••••5555' });
    expect(JSON.stringify(a)).not.toContain(SECRET);
    expect(JSON.stringify(a)).not.toContain('11111111-2222');
    const stored = (await db.execute<{ s: string }>(sql`select client_secret_enc as s from email_accounts where id = ${a.id}`)).rows[0]!.s;
    expect(stored.startsWith('v1:')).toBe(true);
    expect(stored).not.toContain(SECRET);
    // Duplicate name / email
    const dup = (await admin.post('/api/email-accounts', { ...M365, name: 'it helpdesk' }).expect(422)).body;
    expect(dup.fields).toMatchObject({ name: expect.stringMatching(/already/), email: expect.stringMatching(/already/) });
    // Edit without re-entering the secret keeps it
    const e = (await admin.put(`/api/email-accounts/${a.id}`, { ...M365, clientId: '', clientSecret: '', displayName: 'IT Desk' }).expect(200)).body;
    expect(e).toMatchObject({ hasClientSecret: true, displayName: 'IT Desk' });
    await admin.put(`/api/email-accounts/${a.id}`, { ...M365, clientSecret: 'another-secret-value-999' }).expect(200);

    const audit = (await admin.get(`/api/email-accounts/${a.id}/audit`).expect(200)).body as { action: string; field: string; previous: string; next: string }[];
    expect(audit.map((x) => x.action)).toEqual(expect.arrayContaining(['Account created', 'Credential updated', 'Account updated']));
    expect(audit.filter((x) => x.field === 'Sender Display Name').at(-1)).toMatchObject({ previous: 'Dreamzcraft IT Helpdesk', next: 'IT Desk' });
    const all = JSON.stringify([audit, (await admin.get('/api/email-accounts').expect(200)).body, (await admin.get(`/api/email-accounts/${a.id}`).expect(200)).body]);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('another-secret-value-999');
  });

  it('default outgoing account sends system mail with signature and footer; every send is in the queue log', async () => {
    const { admin, mail } = await setup();
    const a = (await admin.post('/api/email-accounts', { ...M365, signatureEnabled: true, signatureHtml: '<p>IT Helpdesk team</p>', footerEnabled: true, footerHtml: '<p>Dreamzcraft Infomatics</p>' }).expect(201)).body;
    // Before it is the default, system mail uses the .env mailbox
    await admin.post(`/api/email-accounts/${a.id}/default`, { kind: 'outgoing' }).expect(200);
    const r = await sendLogged({ to: ['x@y.test'], cc: [], bcc: [], subject: 'Hello', html: '<p>Body</p>', text: 'Body', attachments: [] }, { source: 'System', system: true });
    expect(r.accountLabel).toBe('IT Helpdesk');
    const m = mail.sent.at(-1)!;
    expect(m.from).toBe('Dreamzcraft IT Helpdesk <it.helpdesk@dreamzcraft.test>');
    expect(m.html).toContain('IT Helpdesk team');
    expect(m.html).toContain('Dreamzcraft Infomatics');
    const q = (await admin.get('/api/email-queue').expect(200)).body;
    expect(q.items[0]).toMatchObject({ status: 'Sent', accountLabel: 'IT Helpdesk', source: 'System', delivery: 'Accepted by Microsoft 365', recipients: 'x@y.test' });
    const d = (await admin.get('/api/email-accounts').expect(200)).body;
    expect(d.kpis).toMatchObject({ total: 2, active: 2, sentToday: 1, failedEmails: 0 });
    expect(d.accounts.find((x: { key: string }) => x.key === 'env')).toMatchObject({ readOnly: true, name: 'Server settings (.env)' });
    // Disabling the default removes the default flag
    await admin.post(`/api/email-accounts/${a.id}/disable`).expect(200);
    expect((await admin.get(`/api/email-accounts/${a.id}`).expect(200)).body).toMatchObject({ enabled: false, isDefaultOutgoing: false });
    await admin.post(`/api/email-accounts/${a.id}/default`, { kind: 'outgoing' }).expect(422);
  });

  it('connection tests: OAuth scopes, SMTP timeout with field and solution, overall never Successful when essential fails, Error Log entry', async () => {
    const { admin } = await setup();
    const a = (await admin.post('/api/email-accounts', M365).expect(201)).body;
    setEmailProbes(probes({ roles: ['Mail.Send', 'Mail.Read'] }));
    const ok = (await admin.post(`/api/email-accounts/${a.id}/test`, { test: 'all' }).expect(200)).body;
    expect(ok.overall).toBe('Successful');
    expect(ok.results.find((r: { key: string }) => r.key === 'oauth')).toMatchObject({ result: 'Successful' });
    expect(ok.results.find((r: { key: string }) => r.key === 'smtp')).toMatchObject({ result: 'Not Applicable' });
    expect((await admin.get(`/api/email-accounts/${a.id}`).expect(200)).body).toMatchObject({ connectionStatus: 'Connected', grantedScopes: 'Mail.Send, Mail.Read' });

    setEmailProbes(probes({ roles: ['User.Read.All'] }));
    const noScope = (await admin.post(`/api/email-accounts/${a.id}/test`, { test: 'oauth' }).expect(200)).body;
    expect(noScope.overall).toBe('Failed');
    expect(noScope.results[0]).toMatchObject({ result: 'Failed', code: 'MISSING_OAUTH_SCOPE', solution: expect.stringMatching(/Mail\.Send/) });

    setEmailProbes(probes({ tokenError: 'AADSTS7000215' }));
    const badSecret = (await admin.post(`/api/email-accounts/${a.id}/test`, { test: 'auth' }).expect(200)).body;
    expect(badSecret.results[0]).toMatchObject({ result: 'Failed', code: 'OAUTH_INVALID_SECRET', field: 'clientSecret' });

    const s = (await admin.post('/api/email-accounts', SMTP).expect(201)).body;
    setEmailProbes(probes({ smtpError: Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' }) }));
    const to = (await admin.post(`/api/email-accounts/${s.id}/test`, { test: 'all' }).expect(200)).body;
    expect(to.overall).toBe('Failed');
    expect(to.results.find((r: { key: string }) => r.key === 'smtp')).toMatchObject({ result: 'Failed', code: 'CONNECTION_TIMEOUT', field: 'smtpHost', solution: expect.stringMatching(/hostname/) });
    expect((await admin.get(`/api/email-accounts/${s.id}`).expect(200)).body.connectionStatus).toBe('Failed');
    await new Promise((r) => setTimeout(r, 300)); // error log is written in the background
    const logs = await db.execute<{ title: string; field_name: string }>(sql`select title, field_name from error_logs where module = 'Email' and category = 'Integration'`);
    expect(logs.rows.some((l) => /SMTP connection failed/.test(l.title) && l.field_name === 'smtpHost')).toBe(true);
    const hist = (await admin.get(`/api/email-accounts/${s.id}/tests`).expect(200)).body;
    expect(hist.length).toBeGreaterThan(0);
  });

  it('test email: explicit send, failure is logged; retry only for retryable mail, never twice', async () => {
    const { admin, mail } = await setup();
    const a = (await admin.post('/api/email-accounts', M365).expect(201)).body;
    await admin.post(`/api/email-accounts/${a.id}/test-email`, { to: 'bad' }).expect(422);
    const ok = (await admin.post(`/api/email-accounts/${a.id}/test-email`, { to: 'nitin@dreamzcraft.test', subject: 'Test', message: 'Hi' }).expect(200)).body;
    expect(ok).toMatchObject({ ok: true, delivery: 'Accepted by Microsoft 365' });
    expect(mail.sent.at(-1)!.to).toEqual(['nitin@dreamzcraft.test']);

    mail.state.fail = 'Microsoft 365 send failed (403 ErrorAccessDenied): Access is denied.';
    const bad = (await admin.post(`/api/email-accounts/${a.id}/test-email`, { to: 'nitin@dreamzcraft.test' }).expect(200)).body;
    expect(bad.ok).toBe(false);
    const q = (await admin.get('/api/email-queue?status=Failed').expect(200)).body;
    expect(q.items[0]).toMatchObject({ status: 'Failed', retryable: false, source: 'Test email' });
    expect(q.items[0].lastError).toMatch(/Access denied/);
    await admin.post(`/api/email-queue/${q.items[0].id}/retry`).expect(409);

    // A retryable system mail that failed: retried once, then refused
    await sendLogged({ to: ['ops@dreamzcraft.test'], cc: [], bcc: [], subject: 'Daily summary', html: '<p>x</p>', text: 'x', attachments: [] }, { source: 'Report', retryable: true, accountId: a.id }).catch(() => undefined);
    const f = (await admin.get('/api/email-queue?status=Failed&source=Report').expect(200)).body.items[0];
    expect(f.retryable).toBe(true);
    mail.state.fail = '';
    const before = mail.sent.length;
    const [r1, r2] = await Promise.all([admin.post(`/api/email-queue/${f.id}/retry`), admin.post(`/api/email-queue/${f.id}/retry`)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect(mail.sent.length).toBe(before + 1);
    const after = (await admin.get('/api/email-queue?source=Report').expect(200)).body.items[0];
    expect(after).toMatchObject({ status: 'Sent', attempts: 2 });
  });

  it('health check marks authentication problems and records the run', async () => {
    const { admin } = await setup();
    const a = (await admin.post('/api/email-accounts', M365).expect(201)).body;
    setEmailProbes(probes({ tokenError: 'AADSTS7000222' }));
    const r = (await admin.post('/api/email-accounts/health-check').expect(200)).body;
    expect(r.checked).toBe(2); // the account + the .env mailbox
    const acc = (await admin.get(`/api/email-accounts/${a.id}`).expect(200)).body;
    expect(acc.healthStatus).toBe('Authentication Required');
    const d = (await admin.get('/api/email-accounts').expect(200)).body;
    expect(d.kpis.authFailed).toBeGreaterThanOrEqual(1);
    expect(d.health).toMatchObject({ checked: 2 });
  });
});
