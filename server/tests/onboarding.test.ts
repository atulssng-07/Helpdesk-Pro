/**
 * User onboarding — spec test scenarios 1–16 (test database, fake mail server).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { sql } from 'drizzle-orm';
import { db, loggedIn, makeUser, testApp, testConfig, ZONE } from './helpers.js';
import { resetLocks } from '../src/auth/recovery.js';

const H = { 'X-Requested-With': 'HelpDeskPro' };
const PUBLIC = { PUBLIC_URL: 'https://helpdesk.dreamzcraft.test' };
type App = ReturnType<typeof testApp>['app'];
const login = (app: App, username: string, password: string) => request(app).post('/api/auth/login').set(H).send({ username, password });
const linkIn = (text: string) => /https:\/\/[^\s"<]+\/activate-account\/[A-Za-z0-9_-]+/.exec(text)?.[0] ?? '';
const tokenOf = (link: string) => link.split('/').pop()!;

beforeEach(() => resetLocks());

async function setup(env: Record<string, string> = PUBLIC) {
  const t = testApp(env);
  await makeUser('admin', 'test-pass-123', true, 'Admin');
  const admin = await loggedIn(t.app, 'admin');
  const roleId = async (name: string) => Number((await db.execute<{ id: number }>(sql`select id from roles where name = ${name}`)).rows[0]!.id);
  return { ...t, admin, roleId };
}

describe('Invitation onboarding', () => {
  it('admin creates a user and an engineer login; activation, login, permissions, resend, expiry, revoke, reuse (tests 1–12, 14)', async () => {
    const { app, admin, mail, roleId } = await setup();
    const coordRole = await roleId('Service Coordinator');

    // 1. Admin creates a user by invitation (no password)
    const u = (await admin.post('/api/users', { fullName: 'Priya Rawat', email: 'Priya@Dreamzcraft.test', mobile: '9876500011', roleIds: [coordRole], accessType: 'invite', designation: 'Service Coordinator', department: 'Service' }).expect(201)).body;
    expect(u).toMatchObject({ accountStatus: 'Invited', isActive: false, accessType: 'Invitation', designation: 'Service Coordinator' });
    // Cannot log in before activation (no password exists)
    await login(app, 'priya@dreamzcraft.test', 'anything-123').expect(401);

    // 3. Invitation emailed with a link built from PUBLIC_URL (never the Host header)
    const sent = (await admin.post(`/api/users/${u.id}/invite`).set('Host', 'evil.example').expect(200)).body;
    expect(sent).toMatchObject({ status: 'Sent', emailed: true, link: null });
    const first = linkIn(mail.sent.at(-1)!.text);
    expect(first.startsWith('https://helpdesk.dreamzcraft.test/activate-account/')).toBe(true);
    // Only a hash is stored
    const stored = (await db.execute<{ token_hash: string }>(sql`select token_hash from user_invitations where user_id = ${u.id}`)).rows[0]!.token_hash;
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toBe(tokenOf(first));

    // 9. Resend: a new link; the old one stops working
    await admin.post(`/api/users/${u.id}/invite`).expect(200);
    const second = linkIn(mail.sent.at(-1)!.text);
    expect(second).not.toBe(first);
    expect((await request(app).post('/api/auth/invite/check').set(H).send({ token: tokenOf(first) }).expect(410)).body.reason).toBe('revoked');

    // 4–6. Open the link, wrong email refused, then activate with a password
    const chk = (await request(app).post('/api/auth/invite/check').set(H).send({ token: tokenOf(second) }).expect(200)).body;
    expect(chk).toMatchObject({ fullName: 'Priya Rawat', email: 'priya@dreamzcraft.test' });
    expect((await request(app).get('/api/users').set(H).expect(401))).toBeTruthy();
    const listed = (await admin.get('/api/users').expect(200)).body.find((x: { id: number }) => x.id === u.id);
    expect(listed.invitation.status).toBe('Pending Acceptance');
    expect((await request(app).post('/api/auth/invite/accept').set(H).send({ token: tokenOf(second), email: 'someone@else.test', password: 'NewPass-12345', confirm: 'NewPass-12345' }).expect(422)).body.fields.email).toMatch(/not the email/);
    await request(app).post('/api/auth/invite/accept').set(H).send({ token: tokenOf(second), email: 'priya@dreamzcraft.test', password: 'short', confirm: 'short' }).expect(422);
    await request(app).post('/api/auth/invite/accept').set(H).send({ token: tokenOf(second), email: 'PRIYA@dreamzcraft.test', password: 'NewPass-12345', confirm: 'NewPass-12345', roleIds: [1] }).expect(200);
    // 12. Already used
    expect((await request(app).post('/api/auth/invite/accept').set(H).send({ token: tokenOf(second), email: 'priya@dreamzcraft.test', password: 'Other-12345', confirm: 'Other-12345' }).expect(410)).body.reason).toBe('used');

    // 7–8. Log in; only the assigned role (the activation could not change it)
    const s = request.agent(app);
    const me = (await s.post('/api/auth/login').set(H).send({ username: 'priya@dreamzcraft.test', password: 'NewPass-12345' }).expect(200)).body.user;
    expect(me.roles).toEqual(['Service Coordinator']);
    expect(me.isAdmin).toBe(false);
    await s.get('/api/access-settings').set(H).expect(403);
    await s.get('/api/users/summary').set(H).expect(403);
    const acc = (await admin.get('/api/users').expect(200)).body.find((x: { id: number }) => x.id === u.id);
    expect(acc).toMatchObject({ accountStatus: 'Active', isActive: true });
    expect(acc.invitation.status).toBe('Accepted');

    // 2. Engineer synced from ERPNext → create login (Engineer role) → invitation
    const skill = (await admin.post('/api/skills', { name: 'CCTV', category: 'CCTV' }).expect(201)).body;
    const eng = (await admin.post('/api/engineers', { engineerName: 'Rahul Sharma', erpnextEmployeeId: 'HR-EMP-0010', mobile: '9876511111', baseZoneId: ZONE.dehradun, status: 'Active', skills: [{ skillId: skill.id, level: 2 }] }).expect(201)).body;
    await db.execute(sql`update engineers set source = 'ERPNext', official_email = 'rahul@dreamzcraft.test', employment_status = 'Active' where id = ${eng.id}`);
    // Employee sync never gives login access by itself
    expect((await admin.get(`/api/engineers/${eng.id}/account`).expect(200)).body).toMatchObject({ account: null, loginAccess: 'No login', suggestedEmail: 'rahul@dreamzcraft.test', erpEmployeeStatus: 'Active' });
    const made = (await admin.post(`/api/engineers/${eng.id}/account`, {}).expect(200)).body;
    expect(made).toMatchObject({ linked: false, invitation: { status: 'Sent', emailed: true } });
    let info = (await admin.get(`/api/engineers/${eng.id}/account`).expect(200)).body;
    expect(info).toMatchObject({ account: { accountStatus: 'Invited' }, invitation: { status: 'Sent' }, loginAccess: 'Cannot sign in (Invited)' });
    await admin.post(`/api/engineers/${eng.id}/account`, {}).expect(409); // already has a login
    const rl = linkIn(mail.sent.at(-1)!.text);
    await request(app).post('/api/auth/invite/accept').set(H).send({ token: tokenOf(rl), email: 'rahul@dreamzcraft.test', password: 'Engineer-12345', confirm: 'Engineer-12345' }).expect(200);
    const er = request.agent(app);
    const eu = (await er.post('/api/auth/login').set(H).send({ username: 'rahul@dreamzcraft.test', password: 'Engineer-12345' }).expect(200)).body.user;
    expect(eu).toMatchObject({ roles: ['Engineer'], engineerId: eng.id });
    // 8. Engineer: no user management, own dashboard only
    await er.get('/api/users').set(H).expect(403);
    await er.get(`/api/engineers/${eng.id}/360`).set(H).expect(200);
    info = (await admin.get(`/api/engineers/${eng.id}/account`).expect(200)).body;
    expect(info.loginAccess).toBe('Can sign in');

    // Safe linking: an existing user with the employee's email is linked, not duplicated
    const eng2 = (await admin.post('/api/engineers', { engineerName: 'Amit Negi', erpnextEmployeeId: 'HR-EMP-0011', mobile: '9876522222', baseZoneId: ZONE.dehradun, status: 'Active', skills: [{ skillId: skill.id, level: 2 }] }).expect(201)).body;
    await db.execute(sql`update engineers set erp_user_id = 'priya@dreamzcraft.test' where id = ${eng2.id}`);
    const cands = (await admin.get(`/api/engineers/${eng2.id}/account`).expect(200)).body.candidates;
    expect(cands.map((c: { id: number }) => c.id)).toEqual([u.id]);
    expect((await admin.post(`/api/engineers/${eng2.id}/account`, { email: 'priya@dreamzcraft.test' }).expect(409)).body.linkUserId).toBe(u.id);
    await admin.post(`/api/engineers/${eng2.id}/account`, { linkUserId: 1 }).expect(422); // not a matching user
    await admin.post(`/api/engineers/${eng2.id}/account`, { linkUserId: u.id }).expect(200);
    expect((await admin.get('/api/users').expect(200)).body.find((x: { id: number }) => x.id === u.id).roles).toEqual(['Engineer', 'Service Coordinator']);

    // 10. Expired invitation rejected
    const v = (await admin.post('/api/users', { fullName: 'Vikas', email: 'vikas@dreamzcraft.test', mobile: '9876500012', roleIds: [coordRole], accessType: 'invite' }).expect(201)).body;
    await admin.post(`/api/users/${v.id}/invite`).expect(200);
    const vl = linkIn(mail.sent.at(-1)!.text);
    await db.execute(sql`update user_invitations set expires_at = now() - interval '1 minute' where user_id = ${v.id}`);
    expect((await request(app).post('/api/auth/invite/check').set(H).send({ token: tokenOf(vl) }).expect(410)).body.reason).toBe('expired');
    expect((await admin.get('/api/users/summary').expect(200)).body).toMatchObject({ expiredInvitations: 1 });
    // 11. Revoked invitation rejected
    await admin.post(`/api/users/${v.id}/invite`).expect(200);
    const vl2 = linkIn(mail.sent.at(-1)!.text);
    await admin.post(`/api/users/${v.id}/invite/revoke`).expect(200);
    expect((await request(app).post('/api/auth/invite/accept').set(H).send({ token: tokenOf(vl2), email: 'vikas@dreamzcraft.test', password: 'Vikas-123456', confirm: 'Vikas-123456' }).expect(410)).body.reason).toBe('revoked');
    expect((await admin.get(`/api/users/${v.id}/events`).expect(200)).body.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(['invitation_revoked', 'invitation_sent', 'invitation_resent']));

    // 14. Deactivated users cannot log in (and their session ends); reactivation
    await admin.post(`/api/users/${u.id}/deactivate`).expect(200);
    expect((await login(app, 'priya@dreamzcraft.test', 'NewPass-12345').expect(403)).body.reason).toBe('disabled');
    await s.get('/api/auth/me').set(H).expect(401);
    await admin.post(`/api/users/1/deactivate`).expect(409); // not yourself
    expect((await admin.post(`/api/users/${u.id}/reactivate`).expect(200)).body.status).toBe('Active');
    await login(app, 'priya@dreamzcraft.test', 'NewPass-12345').expect(200);

    // Dashboard counts
    const sum = (await admin.get('/api/users/summary').expect(200)).body;
    expect(sum).toMatchObject({ total: 4, active: 3, pendingInvitations: 0 }); // admin, priya, rahul (active), vikas (invited)
    // Never a dev "copy link" when mail works? It works in development, refused in production
    expect((await admin.post(`/api/users/${v.id}/activation-link`).expect(200)).body.link).toMatch(/^https:\/\/helpdesk\.dreamzcraft\.test\/activate-account\//);
  });

  it('development without email: copy link; production: no copy link, links follow PUBLIC_URL (tests 4, 16)', async () => {
    // Codespaces address detected when PUBLIC_URL is blank (development only)
    const cs = { CODESPACE_NAME: 'fuzzy-guide-7x9', GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: 'app.github.dev', PORT: '3000' };
    expect(testConfig(cs).access).toMatchObject({ publicUrl: 'https://fuzzy-guide-7x9-3000.app.github.dev', publicUrlSource: 'Codespaces', appEnv: 'development' });
    expect(testConfig({ ...cs, APP_ENV: 'production' }).access).toMatchObject({ publicUrl: '', publicUrlSource: '' });
    expect(testConfig({ ...cs, APP_ENV: 'production', PUBLIC_URL: 'https://service.dreamzcraft.com/' }).access).toMatchObject({ publicUrl: 'https://service.dreamzcraft.com', publicUrlSource: 'PUBLIC_URL' });

    const { admin, mail, roleId } = await setup(cs);
    const coordRole = await roleId('Service Coordinator');
    const u = (await admin.post('/api/users', { fullName: 'Test User', email: 'test@dreamzcraft.test', mobile: '9876500013', roleIds: [coordRole], accessType: 'invite' }).expect(201)).body;
    const r = (await admin.post(`/api/users/${u.id}/activation-link`).expect(200)).body;
    expect(r.link).toMatch(/^https:\/\/fuzzy-guide-7x9-3000\.app\.github\.dev\/activate-account\/[A-Za-z0-9_-]{43}$/);
    expect(mail.sent.length).toBe(0); // copied, not emailed
    const dev = (await admin.get('/api/access-settings').expect(200)).body.dev;
    expect(dev).toMatchObject({ appEnv: 'development', source: 'Codespaces', port: 3000, codespace: 'fuzzy-guide-7x9', copyLinks: true });

    // Production: copying links is refused; email is used and links come from PUBLIC_URL
    const p = await setupProd();
    const pu = (await p.admin.post('/api/users', { fullName: 'Prod User', email: 'prod@dreamzcraft.test', mobile: '9876500014', roleIds: [coordRole], accessType: 'invite' }).expect(201)).body;
    await p.admin.post(`/api/users/${pu.id}/activation-link`).expect(403);
    await p.admin.post(`/api/users/${pu.id}/invite`).expect(200);
    expect(linkIn(p.mail.sent.at(-1)!.text)).toMatch(/^https:\/\/service\.dreamzcraft\.com\/activate-account\//);
  });
});

describe('Activation attempts', () => {
  it('5 wrong email attempts revoke the invitation; the accept endpoint is rate-limited', async () => {
    const { app, admin, mail, roleId } = await setup();
    const v = (await admin.post('/api/users', { fullName: 'Vikas', email: 'vikas@dreamzcraft.test', mobile: '9876500012', roleIds: [await roleId('Service Coordinator')], accessType: 'invite' }).expect(201)).body;
    await admin.post(`/api/users/${v.id}/invite`).expect(200);
    const tk = tokenOf(linkIn(mail.sent.at(-1)!.text));
    for (let i = 0; i < 4; i++) await request(app).post('/api/auth/invite/accept').set(H).send({ token: tk, email: `x${i}@y.test`, password: 'Vikas-123456', confirm: 'Vikas-123456' }).expect(422);
    expect((await request(app).post('/api/auth/invite/accept').set(H).send({ token: tk, email: 'x5@y.test', password: 'Vikas-123456', confirm: 'Vikas-123456' }).expect(410)).body.reason).toBe('revoked');
    expect((await admin.get(`/api/users/${v.id}/events`).expect(200)).body.filter((e: { action: string }) => e.action === 'activation_failed').length).toBe(5);
    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/invite/accept').set(H).send({ token: tk, email: 'vikas@dreamzcraft.test', password: 'x' }); // 10 allowed per 15 minutes
    await request(app).post('/api/auth/invite/accept').set(H).send({ token: tk, email: 'vikas@dreamzcraft.test', password: 'x' }).expect(429);
  });
});

async function setupProd() {
  const t = testApp({ APP_ENV: 'production', PUBLIC_URL: 'https://service.dreamzcraft.com', CODESPACE_NAME: 'x', GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN: 'app.github.dev' });
  const admin = await loggedIn(t.app, 'admin');
  return { ...t, admin };
}

describe('Self-registration (off by default) and forgot password', () => {
  it('invitation only by default; public sign-up with verification + approval; no privileged default role; forgot password (tests 13, 15)', async () => {
    const { app, admin, mail, roleId } = await setup();
    // Default: invitation only
    expect((await request(app).get('/api/auth/options').expect(200)).body.signup).toBe(false);
    await request(app).post('/api/auth/signup').set(H).send({ fullName: 'X', email: 'x@dreamzcraft.test', password: 'Pass-1234567' }).expect(404);

    // Privileged roles cannot be the default; public needs verification or approval
    await admin.put('/api/access-settings', { defaultRoleId: await roleId('Admin') }).expect(422);
    await admin.put('/api/access-settings', { defaultRoleId: await roleId('Manager') }).expect(422);
    await admin.put('/api/access-settings', { mode: 'public', emailVerification: false, adminApproval: false }).expect(422);
    const roStatus = (await admin.put('/api/access-settings', { mode: 'public', defaultRoleId: await roleId('Read Only'), allowedDomains: 'dreamzcraft.test' }).expect(200)).body;
    expect(roStatus).toMatchObject({ mode: 'public', emailVerification: true, adminApproval: true });
    expect((await request(app).get('/api/auth/options').expect(200)).body).toMatchObject({ signup: true, signupNeedsApproval: true });

    // Other domains refused; existing email answered the same way (no enumeration)
    await request(app).post('/api/auth/signup').set(H).send({ fullName: 'Out Sider', email: 'out@gmail.com', password: 'Pass-1234567', confirm: 'Pass-1234567' }).expect(422);
    const same1 = (await request(app).post('/api/auth/signup').set(H).send({ fullName: 'Admin Again', email: 'admin', password: 'Pass-1234567', confirm: 'Pass-1234567' }).expect(422)).body; // not an email
    expect(same1.fields.email).toBeTruthy();
    const r = (await request(app).post('/api/auth/signup').set(H).send({ fullName: 'Neha Joshi', email: 'neha@dreamzcraft.test', password: 'Neha-1234567', confirm: 'Neha-1234567' }).expect(200)).body;
    const again = (await request(app).post('/api/auth/signup').set(H).send({ fullName: 'Neha Joshi', email: 'neha@dreamzcraft.test', password: 'Neha-1234567', confirm: 'Neha-1234567' }).expect(200)).body;
    expect(again.message).toBe(r.message);
    // Unverified → cannot log in; verify → waiting for approval → approve → default (Read Only) role
    expect((await login(app, 'neha@dreamzcraft.test', 'Neha-1234567').expect(403)).body.reason).toBe('unverified');
    const vlink = /https:\/\/[^\s"<]+\/verify-email\/([A-Za-z0-9_-]+)/.exec(mail.sent.at(-1)!.text)![1]!;
    expect((await request(app).post('/api/auth/verify-email').set(H).send({ token: vlink }).expect(200)).body.status).toBe('Pending Approval');
    expect((await login(app, 'neha@dreamzcraft.test', 'Neha-1234567').expect(403)).body.reason).toBe('approval');
    const neha = (await admin.get('/api/users').expect(200)).body.find((x: { email: string }) => x.email === 'neha@dreamzcraft.test');
    await admin.post(`/api/users/${neha.id}/approve`, {}).expect(200);
    const nu = (await login(app, 'neha@dreamzcraft.test', 'Neha-1234567').expect(200)).body.user;
    expect(nu.roles).toEqual(['Read Only']);
    expect(nu.isAdmin).toBe(false);

    // 13. Forgot password (and the Admin's "send password reset")
    await admin.post(`/api/users/${neha.id}/send-reset`).expect(200);
    const resetLink = /reset-password\?token=([A-Za-z0-9_-]+)/.exec(mail.sent.at(-1)!.text)![1]!;
    await request(app).post('/api/auth/reset').set(H).send({ token: resetLink, password: 'Neha-NEW-12345', confirm: 'Neha-NEW-12345' }).expect(200);
    await login(app, 'neha@dreamzcraft.test', 'Neha-NEW-12345').expect(200);
    await request(app).post('/api/auth/forgot').set(H).send({ email: 'nobody@dreamzcraft.test' }).expect(200); // same answer

    // Development access test endpoint answers (no real network here)
    const t = (await admin.post('/api/access-settings/test').expect(200)).body;
    expect(t).toHaveProperty('visibility');
  });
});
