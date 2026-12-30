/** 1.13 Users and roles (Admin): account dashboard, invitations, activation status, account actions. */
import { PageActions } from '../components/PageNav';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError, formatDateTime } from '../api';
import { useAuth, useCan } from '../App';
import { RoleChecks } from './RolePermissions';

type Inv = { status: string; sentAt: string | null; expiresAt: string; acceptedAt: string | null; delivery: string } | null;
type UserRow = {
  id: number; username: string; fullName: string; email: string | null; mobile: string; telegramChatId: string; roles: string[]; roleIds: number[];
  roleProfileId: number | null; roleProfileName: string | null; isActive: boolean; lastLoginAt: string | null; engineerId: number | null; engineerName: string | null;
  accountStatus: string; accessType: string; designation: string; department: string; reportingManagerId: number | null; activatedAt: string | null; createdAt: string;
  employeeId: string | null; invitation: Inv;
};
type Summary = {
  total: number; active: number; inactive: number; pendingApproval: number; pendingInvitations: number; expiredInvitations: number; neverLoggedIn: number;
  access: { appEnv: string; publicUrl: string; source: string; mailReady: boolean; copyLinks: boolean; warnings: string[] };
};
type EngineerOption = { id: number; engineerName: string; erpnextEmployeeId: string; designation?: string; department?: string; officialEmail?: string; mobile?: string };
type Form = {
  fullName: string; email: string; mobile: string; telegramChatId: string; roleIds: number[]; roleProfileId: string; engineerId: string; isActive: boolean; password: string;
  designation: string; department: string; reportingManagerId: string; accessType: 'invite' | 'manual'; sendNow: boolean;
};
type RoleOpt = { id: number; name: string; isActive: boolean };
type ProfileOpt = { id: number; name: string; roleIds: number[] };
type Ev = { id: number; action: string; detail: string; at: string; ip: string; byName: string | null };
type Note = { ok: boolean; text: string; link?: string | null } | null;

const EMPTY: Form = { fullName: '', email: '', mobile: '', telegramChatId: '', roleIds: [], roleProfileId: '', engineerId: '', isActive: true, password: '', designation: '', department: '', reportingManagerId: '', accessType: 'invite', sendNow: true };
const ACC_TONE: Record<string, string> = { Active: '', Invited: 'badge-blue', Inactive: 'badge-grey', 'Pending Approval': 'badge-amber', Unverified: 'badge-amber' };
const INV_TONE: Record<string, string> = { Sent: 'badge-blue', 'Pending Acceptance': 'badge-blue', Accepted: 'badge-green', Expired: 'badge-amber', Revoked: 'badge-grey', Failed: 'badge-red', Draft: 'badge-grey' };
const EV_LABEL: Record<string, string> = {
  created: 'Account created', invitation_sent: 'Invitation sent', invitation_resent: 'Invitation resent', activation_link_copied: 'Activation link created (copied)', invitation_opened: 'Invitation opened',
  invitation_accepted: 'Invitation accepted', account_activated: 'Account activated', activation_failed: 'Activation attempt failed', invitation_revoked: 'Invitation revoked', invitation_failed: 'Invitation email failed',
  deactivated: 'Account deactivated', reactivated: 'Account reactivated', approved: 'Sign-up approved', signed_up: 'Signed up', email_verified: 'Email verified', engineer_linked: 'Linked to engineer',
  password_reset_sent: 'Password reset sent', signup_existing_email: 'Sign-up tried with this email', settings_changed: 'Settings changed',
};
const inviteOpen = (u: UserRow) => !!u.invitation && ['Sent', 'Pending Acceptance', 'Draft'].includes(u.invitation.status);

export function UserList() {
  const { user: me } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [rows, setRows] = useState<UserRow[] | null>(null);
  const [sum, setSum] = useState<Summary | null>(null);
  const [engineers, setEngineers] = useState<EngineerOption[]>([]);
  const [roles, setRoles] = useState<RoleOpt[]>([]);
  const [profiles, setProfiles] = useState<ProfileOpt[]>([]);
  const canCreate = useCan('User', 'create');
  const canWrite = useCan('User', 'write');
  const [editing, setEditing] = useState<UserRow | 'new' | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [note, setNote] = useState<Note>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [resetFor, setResetFor] = useState<UserRow | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [resetError, setResetError] = useState('');
  const [history, setHistory] = useState<{ user: UserRow; events: Ev[] | null } | null>(null);
  const [q, setQ] = useState('');
  const statusFilter = searchParams.get('status') ?? '';

  const load = useCallback(() => {
    api<UserRow[]>('GET', '/users')
      .then(setRows)
      .catch((e) => setError(e instanceof ApiError ? e.message : 'Could not load users.'));
    api<Summary>('GET', '/users/summary')
      .then(setSum)
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    load();
    api<{ items: EngineerOption[] }>('GET', '/engineers?page=1')
      .then((r) => setEngineers(r.items))
      .catch(() => undefined);
    api<RoleOpt[]>('GET', '/roles').then(setRoles).catch(() => undefined);
    api<ProfileOpt[]>('GET', '/role-profiles').then(setProfiles).catch(() => undefined);
  }, [load]);

  // Prefill (e.g. from Call Management → User Mapping)
  useEffect(() => {
    const prefillName = searchParams.get('prefillName')?.trim() ?? '';
    const prefillEmail = searchParams.get('prefillEmail')?.trim() ?? '';
    if (canCreate && (prefillName || prefillEmail)) {
      setEditing('new');
      setFields({});
      setNote(null);
      setForm({ ...EMPTY, fullName: prefillName, email: prefillEmail });
    }
  }, [canCreate, searchParams]);

  const open = (u: UserRow | 'new') => {
    setEditing(u);
    setFields({});
    setNote(null);
    setForm(
      u === 'new'
        ? EMPTY
        : {
            ...EMPTY,
            fullName: u.fullName, email: u.email ?? '', mobile: u.mobile, telegramChatId: u.telegramChatId, roleIds: u.roleIds, roleProfileId: u.roleProfileId ? String(u.roleProfileId) : '',
            engineerId: u.engineerId ? String(u.engineerId) : '', isActive: u.isActive, designation: u.designation, department: u.department, reportingManagerId: u.reportingManagerId ? String(u.reportingManagerId) : '',
          },
    );
  };

  const act = async (key: string, fn: () => Promise<Note>) => {
    setBusy(key);
    setNote(null);
    try {
      setNote(await fn());
      load();
    } catch (e) {
      setNote({ ok: false, text: e instanceof ApiError ? Object.values(e.fields)[0] ?? e.message : 'Could not reach the server.' });
    } finally {
      setBusy('');
    }
  };
  const inviteResult = (r: { emailed: boolean; email: string; link: string | null; expiresAt: string }, name: string): Note =>
    r.emailed
      ? { ok: true, text: `Invitation emailed to ${r.email}. The link works once, until ${formatDateTime(r.expiresAt)}.` }
      : { ok: true, text: `Activation link for ${name} (not emailed — share it yourself; works once, until ${formatDateTime(r.expiresAt)}):`, link: r.link };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy('save');
    setFields({});
    const body = { ...form, engineerId: form.engineerId ? Number(form.engineerId) : null, roleProfileId: form.roleProfileId ? Number(form.roleProfileId) : null, reportingManagerId: form.reportingManagerId ? Number(form.reportingManagerId) : null };
    try {
      if (editing === 'new') {
        const u = await api<{ id: number; fullName: string }>('POST', '/users', body);
        let n: Note = { ok: true, text: form.accessType === 'invite' ? `${form.fullName} added. Send the invitation from the list when ready.` : `${form.fullName} added with the password you set. Share it safely; they can change it under their name.` };
        if (form.accessType === 'invite' && form.sendNow) {
          try {
            const r = await api<{ emailed: boolean; email: string; link: string | null; expiresAt: string }>('POST', `/users/${u.id}/invite`);
            n = inviteResult(r, form.fullName);
          } catch (x) {
            n = { ok: false, text: `${form.fullName} added, but the invitation was not sent: ${x instanceof ApiError ? x.message : 'server not reachable'}` };
          }
        }
        setNote(n);
      } else if (editing) {
        await api('PUT', `/users/${editing.id}`, body);
        setNote({ ok: true, text: 'User updated.' });
      }
      setEditing(null);
      load();
    } catch (err) {
      setFields(err instanceof ApiError ? err.fields : { form: 'Could not reach the server.' });
    } finally {
      setBusy('');
    }
  };

  const reset = async (e: FormEvent) => {
    e.preventDefault();
    setResetError('');
    try {
      await api('POST', `/users/${resetFor!.id}/password`, { password: newPassword });
      setNote({ ok: true, text: `New password set for ${resetFor!.fullName}.` });
      setResetFor(null);
      setNewPassword('');
    } catch (err) {
      setResetError(err instanceof ApiError ? err.fields.password ?? err.message : 'Could not reach the server.');
    }
  };
  const openHistory = (u: UserRow) => {
    setHistory({ user: u, events: null });
    api<Ev[]>('GET', `/users/${u.id}/events`)
      .then((events) => setHistory({ user: u, events }))
      .catch(() => setHistory({ user: u, events: [] }));
  };

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));
  const err = (k: string) => (fields[k] ? <p className="error">{fields[k]}</p> : null);
  const pickEngineer = (id: string) => {
    const en = engineers.find((x) => String(x.id) === id);
    setForm((f) => ({
      ...f,
      engineerId: id,
      ...(editing === 'new' && en
        ? { fullName: f.fullName || en.engineerName, email: f.email || en.officialEmail || '', mobile: f.mobile || en.mobile || '', designation: f.designation || en.designation || '', department: f.department || en.department || '' }
        : {}),
    }));
  };
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (rows ?? []).filter(
      (u) =>
        (!statusFilter || u.accountStatus === statusFilter || (statusFilter === 'never' && u.accountStatus === 'Active' && !u.lastLoginAt) || (statusFilter === 'invites' && inviteOpen(u)) || (statusFilter === 'expired' && u.invitation?.status === 'Expired' && u.accountStatus === 'Invited')) &&
        (!t || [u.fullName, u.email, u.username, u.employeeId, u.designation, ...u.roles].some((x) => (x ?? '').toLowerCase().includes(t))),
    );
  }, [rows, q, statusFilter]);
  const kpi = (label: string, n: number | undefined, f: string, tone = '') => (
    <button type="button" className={`el-kpi ${tone} ${statusFilter === f ? 'on' : ''}`} onClick={() => setSearchParams(statusFilter === f || !f ? {} : { status: f }, { replace: true })}>
      <b>{n ?? '—'}</b>
      <span>{label}</span>
    </button>
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Users and roles</h1>
          <p className="muted">Who can log in and what each person can do. Users are never deleted: deactivate them instead.</p>
        </div>
        <PageActions>
          {me?.isAdmin && (
            <Link to="/settings/user-access" className="skills-link">
              User Access &amp; Registration
            </Link>
          )}
          {canCreate && (
            <button type="button" className="btn" onClick={() => open('new')}>
              + New User
            </button>
          )}
        </PageActions>
      </div>

      {sum && (
        <section className="el-kpis">
          {kpi('Total Users', sum.total, '')}
          {kpi('Active Users', sum.active, 'Active', 'ok')}
          {kpi('Pending Invitations', sum.pendingInvitations, 'invites', sum.pendingInvitations ? 'warn' : '')}
          {kpi('Expired Invitations', sum.expiredInvitations, 'expired', sum.expiredInvitations ? 'high' : '')}
          {kpi('Waiting for Approval', sum.pendingApproval, 'Pending Approval', sum.pendingApproval ? 'warn' : '')}
          {kpi('Inactive Users', sum.inactive, 'Inactive')}
          {kpi('Never Logged In', sum.neverLoggedIn, 'never')}
        </section>
      )}
      {sum?.access.warnings.map((w) => (
        <div key={w} className="alert alert-warn small">
          {w}
        </div>
      ))}
      {note && (
        <div className={`alert ${note.ok ? 'alert-success' : 'alert-error'}`} role="status">
          {note.text}
          {note.link && (
            <div className="um-link">
              <input readOnly value={note.link} aria-label="Activation link" onFocus={(e) => e.target.select()} />
              <button type="button" className="btn btn-small" onClick={() => void navigator.clipboard?.writeText(note.link!).then(() => setNote({ ...note, text: `${note.text.replace(/ Copied\.$/, '')} Copied.` }))}>
                Copy
              </button>
            </div>
          )}
        </div>
      )}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {editing && (
        <form className="card form form-wide" onSubmit={save} noValidate style={{ marginBottom: 16 }}>
          <h2 className="section-title">{editing === 'new' ? 'New user' : `Edit ${editing.fullName || editing.username}`}</h2>
          {editing === 'new' && (
            <fieldset className="um-access">
              <legend>How will this person get access?</legend>
              <label className="chk">
                <input type="radio" name="accessType" checked={form.accessType === 'invite'} onChange={() => set('accessType', 'invite')} /> <b>Send an activation invitation</b> — they open a secure link and choose their own password (recommended)
              </label>
              {form.accessType === 'invite' && (
                <label className="chk um-sub">
                  <input type="checkbox" checked={form.sendNow} onChange={(e) => set('sendNow', e.target.checked)} /> Send the invitation now{sum && !sum.access.mailReady && sum.access.copyLinks ? ' (email is not set up: you will get a link to copy)' : ''}
                </label>
              )}
              <label className="chk">
                <input type="radio" name="accessType" checked={form.accessType === 'manual'} onChange={() => set('accessType', 'manual')} /> Manual activation — I set a password now and share it
              </label>
            </fieldset>
          )}
          <div className="field-row">
            <div className="field">
              <label htmlFor="engineerId">Employee / Engineer</label>
              <select id="engineerId" value={form.engineerId} onChange={(e) => pickEngineer(e.target.value)} aria-invalid={!!fields.engineerId}>
                <option value="">— None —</option>
                {engineers.map((en) => (
                  <option key={en.id} value={en.id}>
                    {en.engineerName} ({en.erpnextEmployeeId})
                  </option>
                ))}
              </select>
              <p className="hint">For engineer logins. Choosing one fills in the details from the employee.</p>
              {err('engineerId')}
            </div>
            <div className="field">
              <label htmlFor="fullName">
                Full Name <span className="req">*</span>
              </label>
              <input id="fullName" type="text" maxLength={140} value={form.fullName} onChange={(e) => set('fullName', e.target.value)} aria-invalid={!!fields.fullName} />
              {err('fullName')}
            </div>
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="email">
                Work Email (login) <span className="req">*</span>
              </label>
              <input id="email" type="email" maxLength={140} value={form.email} onChange={(e) => set('email', e.target.value)} aria-invalid={!!fields.email} />
              {editing !== 'new' && editing.username !== (editing.email ?? '') && <p className="hint">Can also log in with username "{editing.username}".</p>}
              {err('email')}
            </div>
            <div className="field">
              <label htmlFor="mobile">
                Mobile <span className="req">*</span>
              </label>
              <input id="mobile" type="tel" maxLength={20} value={form.mobile} onChange={(e) => set('mobile', e.target.value)} aria-invalid={!!fields.mobile} />
              {err('mobile')}
            </div>
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="designation">Designation</label>
              <input id="designation" type="text" maxLength={140} value={form.designation} onChange={(e) => set('designation', e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="department">Department</label>
              <input id="department" type="text" maxLength={140} value={form.department} onChange={(e) => set('department', e.target.value)} />
            </div>
          </div>
          <div className="field-row">
            <div className="field">
              <label htmlFor="reportingManagerId">Reporting Manager</label>
              <select id="reportingManagerId" value={form.reportingManagerId} onChange={(e) => set('reportingManagerId', e.target.value)} aria-invalid={!!fields.reportingManagerId}>
                <option value="">— None —</option>
                {(rows ?? [])
                  .filter((u) => u.accountStatus === 'Active' && (editing === 'new' || u.id !== editing.id))
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.fullName || u.username}
                    </option>
                  ))}
              </select>
              {err('reportingManagerId')}
            </div>
            <div className="field">
              <label htmlFor="roleProfileId">Role Profile</label>
              <select id="roleProfileId" value={form.roleProfileId} onChange={(e) => set('roleProfileId', e.target.value)} aria-invalid={!!fields.roleProfileId}>
                <option value="">— None —</option>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {err('roleProfileId')}
            </div>
          </div>
          <RoleChecks roles={roles} value={form.roleIds} onChange={(ids) => set('roleIds', ids)} locked={profiles.find((p) => String(p.id) === form.roleProfileId)?.roleIds ?? []} />
          <p className="hint">The role is set here; the person cannot change it when activating.</p>
          {err('roleIds')}
          <div className="field-row">
            <div className="field">
              <label htmlFor="telegramChatId">Telegram Chat ID</label>
              <input id="telegramChatId" type="text" maxLength={40} value={form.telegramChatId} onChange={(e) => set('telegramChatId', e.target.value)} aria-invalid={!!fields.telegramChatId} />
              {err('telegramChatId')}
            </div>
            {editing === 'new' && form.accessType === 'manual' && (
              <div className="field">
                <label htmlFor="password">
                  Password <span className="req">*</span>
                </label>
                <input id="password" type="text" autoComplete="new-password" value={form.password} onChange={(e) => set('password', e.target.value)} aria-invalid={!!fields.password} />
                <p className="hint">At least 10 characters, with a letter and a digit.</p>
                {err('password')}
              </div>
            )}
          </div>
          {editing !== 'new' && ['Active', 'Inactive'].includes(editing.accountStatus) && (
            <div className="field check">
              <input id="isActive" type="checkbox" checked={form.isActive} onChange={(e) => set('isActive', e.target.checked)} />
              <label htmlFor="isActive">Account Status: Active (can log in)</label>
            </div>
          )}
          {editing !== 'new' && !['Active', 'Inactive'].includes(editing.accountStatus) && <p className="hint">Account status: {editing.accountStatus} — changes after activation / approval.</p>}
          {err('isActive')}
          {err('form')}
          <div className="form-actions">
            <button type="submit" className="btn" disabled={!!busy}>
              {busy === 'save' ? 'Saving…' : editing === 'new' ? (form.accessType === 'invite' && form.sendNow ? 'Create & send invitation' : 'Create user') : 'Save changes'}
            </button>
            <button type="button" className="link-btn" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {resetFor && (
        <form className="card form" onSubmit={reset} noValidate style={{ marginBottom: 16 }}>
          <h2 className="section-title">Set a new password for {resetFor.fullName || resetFor.username}</h2>
          <p className="hint">Prefer “Send password reset” so the person chooses their own password.</p>
          <div className="inline-add">
            <input type="text" aria-label="New password" autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
            <button type="submit" className="btn btn-small">
              Set password
            </button>
            <button type="button" className="link-btn" onClick={() => setResetFor(null)}>
              Cancel
            </button>
          </div>
          {resetError && <p className="error">{resetError}</p>}
        </form>
      )}

      <div className="filters">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, email, employee ID, designation, role" aria-label="Search users" />
        <select value={statusFilter} onChange={(e) => setSearchParams(e.target.value ? { status: e.target.value } : {}, { replace: true })} aria-label="Account status">
          <option value="">All accounts</option>
          {['Active', 'Invited', 'Pending Approval', 'Unverified', 'Inactive'].map((s) => (
            <option key={s}>{s}</option>
          ))}
          <option value="never">Never logged in</option>
        </select>
      </div>

      <div className="table-wrap">
        <table className="um-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Employee ID</th>
              <th>Designation</th>
              <th>Role</th>
              <th>Account</th>
              <th>Invitation</th>
              <th>Last login</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {!rows && (
              <tr>
                <td colSpan={9} className="empty">
                  Loading…
                </td>
              </tr>
            )}
            {rows && shown.length === 0 && (
              <tr>
                <td colSpan={9} className="empty">
                  No users match.
                </td>
              </tr>
            )}
            {shown.map((u) => (
              <tr key={u.id}>
                <td>
                  {u.fullName || <span className="muted">—</span>} {u.id === me?.id && <span className="muted small">(you)</span>}
                  {u.engineerName && (
                    <div className="sub">
                      Engineer: <Link to={`/engineers/${u.engineerId}/360`}>{u.engineerName}</Link>
                    </div>
                  )}
                </td>
                <td className="small">
                  {u.email ?? <span className="muted">no email</span>}
                  {u.username !== u.email && <div className="sub">{u.username}</div>}
                </td>
                <td className="mono small">{u.employeeId ?? '—'}</td>
                <td className="small">
                  {u.designation || '—'}
                  {u.department && <div className="sub">{u.department}</div>}
                </td>
                <td>
                  {u.roleProfileName && <div className="small"><b>{u.roleProfileName}</b> (profile)</div>}
                  {u.roles.map((r) => (
                    <span key={r} className={r === 'Admin' ? 'badge badge-teal' : 'badge badge-blue'} style={{ marginRight: 4 }}>
                      {r}
                    </span>
                  ))}
                  {!u.roles.length && !u.roleProfileName && <span className="muted small">no role</span>}
                </td>
                <td>
                  <span className={`badge ${ACC_TONE[u.accountStatus] ?? ''}`}>{u.accountStatus}</span>
                  {u.accessType === 'Self-registration' && <div className="sub">signed up</div>}
                </td>
                <td className="small">
                  {u.invitation ? (
                    <>
                      <span className={`badge ${INV_TONE[u.invitation.status] ?? ''}`}>{u.invitation.status}</span>
                      <div className="sub">
                        {u.invitation.status === 'Accepted' && u.invitation.acceptedAt ? formatDateTime(u.invitation.acceptedAt) : u.invitation.sentAt ? `sent ${formatDateTime(u.invitation.sentAt)}` : ''}
                        {u.invitation.delivery === 'link' && u.invitation.status !== 'Accepted' ? ' · link' : ''}
                      </div>
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td className="small nowrap">{u.lastLoginAt ? formatDateTime(u.lastLoginAt) : <span className="muted">never</span>}</td>
                <td>
                  <div className="row-actions um-actions" hidden={!canWrite}>
                    <button type="button" className="link-btn" onClick={() => open(u)}>
                      Edit
                    </button>
                    {(u.accountStatus === 'Invited' || (u.accountStatus === 'Inactive' && !u.activatedAt)) && (
                      <button type="button" className="link-btn" disabled={!!busy} onClick={() => void act(`i${u.id}`, async () => inviteResult(await api('POST', `/users/${u.id}/invite`), u.fullName))}>
                        {u.invitation ? 'Resend invitation' : 'Send invitation'}
                      </button>
                    )}
                    {u.accountStatus === 'Invited' && sum?.access.copyLinks && (
                      <button type="button" className="link-btn" disabled={!!busy} title="Development only: creates a new link to copy (the previous link stops working)" onClick={() => void act(`c${u.id}`, async () => inviteResult(await api('POST', `/users/${u.id}/activation-link`), u.fullName))}>
                        Copy activation link
                      </button>
                    )}
                    {inviteOpen(u) && u.accountStatus === 'Invited' && (
                      <button type="button" className="link-btn" disabled={!!busy} onClick={() => window.confirm(`Revoke the invitation for ${u.fullName}? The link stops working.`) && void act(`r${u.id}`, async () => (await api('POST', `/users/${u.id}/invite/revoke`), { ok: true, text: 'Invitation revoked.' }))}>
                        Revoke invitation
                      </button>
                    )}
                    {['Pending Approval', 'Unverified'].includes(u.accountStatus) && (
                      <button type="button" className="link-btn" disabled={!!busy} onClick={() => void act(`a${u.id}`, async () => {
                        const r = await api<{ hasRole: boolean }>('POST', `/users/${u.id}/approve`, { roleIds: u.roleIds });
                        return { ok: true, text: r.hasRole ? `${u.fullName} approved.` : `${u.fullName} approved, but has no role yet — edit the user to give one.` };
                      })}>
                        Approve
                      </button>
                    )}
                    {u.accountStatus === 'Active' && u.email && (
                      <button type="button" className="link-btn" disabled={!!busy} onClick={() => void act(`p${u.id}`, async () => ({ ok: true, text: (await api<{ message: string }>('POST', `/users/${u.id}/send-reset`)).message }))}>
                        Send password reset
                      </button>
                    )}
                    {u.accountStatus === 'Active' && (
                      <button type="button" className="link-btn" onClick={() => { setResetFor(u); setNewPassword(''); setResetError(''); }}>
                        Set password
                      </button>
                    )}
                    {u.accountStatus !== 'Inactive' && u.id !== me?.id && (
                      <button type="button" className="link-btn danger" disabled={!!busy} onClick={() => window.confirm(`Deactivate ${u.fullName}? They are signed out and cannot log in.`) && void act(`d${u.id}`, async () => (await api('POST', `/users/${u.id}/deactivate`), { ok: true, text: `${u.fullName} deactivated.` }))}>
                        Deactivate
                      </button>
                    )}
                    {u.accountStatus === 'Inactive' && (
                      <button type="button" className="link-btn" disabled={!!busy} onClick={() => void act(`v${u.id}`, async () => {
                        const r = await api<{ status: string }>('POST', `/users/${u.id}/reactivate`);
                        return { ok: true, text: r.status === 'Invited' ? `${u.fullName} reactivated — not activated yet, send the invitation.` : `${u.fullName} reactivated.` };
                      })}>
                        Reactivate
                      </button>
                    )}
                    <button type="button" className="link-btn" onClick={() => openHistory(u)}>
                      History
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {history && (
        <div className="el-drawer-back" onClick={() => setHistory(null)}>
          <aside className="el-drawer" role="dialog" aria-modal="true" aria-label="Account history" onClick={(e) => e.stopPropagation()}>
            <div className="el-drawer-head">
              <div>
                <div className="small muted">Account history</div>
                <h2>{history.user.fullName}</h2>
                <div className="el-badges">
                  <span className={`badge ${ACC_TONE[history.user.accountStatus] ?? ''}`}>{history.user.accountStatus}</span>
                  {history.user.activatedAt && <span className="badge badge-grey">activated {formatDateTime(history.user.activatedAt)}</span>}
                </div>
              </div>
              <button type="button" className="err-x" aria-label="Close" onClick={() => setHistory(null)}>
                ×
              </button>
            </div>
            {!history.events && <p className="loading">Loading…</p>}
            {history.events?.length === 0 && <p className="muted">No account events yet.</p>}
            <ol className="el-timeline">
              {history.events?.map((ev) => (
                <li key={ev.id} className={/fail|revoked|deactivated/.test(ev.action) ? 'ev-escalated' : /activated|accepted|approved/.test(ev.action) ? 'ev-status' : ''}>
                  <span className="small muted">{formatDateTime(ev.at)}</span>
                  <b>{EV_LABEL[ev.action] ?? ev.action}</b>
                  {ev.byName && <span className="small"> · by {ev.byName}</span>}
                  {ev.detail && <div className="small muted el-pre">{ev.detail}</div>}
                </li>
              ))}
            </ol>
          </aside>
        </div>
      )}
    </>
  );
}
