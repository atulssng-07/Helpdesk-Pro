/** Engineer login account: ERPNext employee / account / invitation / login access, plus Create / Invite / Link. */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, formatDateTime } from '../api';
import { useCan } from '../App';

type Info = {
  engineerId: number; erpEmployeeStatus: string; suggestedEmail: string;
  account: { id: number; fullName: string; email: string | null; accountStatus: string; lastLoginAt: string | null } | null;
  invitation: { status: string; sentAt: string | null; expiresAt: string } | null;
  loginAccess: string;
  candidates: { id: number; fullName: string; email: string | null; accountStatus: string }[];
};
type InvRes = { emailed: boolean; email: string; link: string | null; expiresAt: string };

export function EngineerLogin({ engineerId, onChange }: { engineerId: number; onChange?: () => void }) {
  const canManage = useCan('User', 'write');
  const [info, setInfo] = useState<Info | null>(null);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; link?: string | null } | null>(null);
  const [copyLinks, setCopyLinks] = useState(false);

  const load = useCallback(() => {
    api<Info>('GET', `/engineers/${engineerId}/account`)
      .then((x) => (setInfo(x), setEmail((v) => v || x.suggestedEmail)))
      .catch(() => setInfo(null));
  }, [engineerId]);
  useEffect(() => {
    if (!canManage) return;
    load();
    api<{ access: { copyLinks: boolean } }>('GET', '/users/summary')
      .then((s) => setCopyLinks(s.access.copyLinks))
      .catch(() => undefined);
  }, [canManage, load]);
  if (!canManage || !info) return null;

  const done = (r: InvRes | null, prefix: string) =>
    setMsg(
      !r ? { ok: true, text: prefix } : r.emailed ? { ok: true, text: `${prefix} Invitation emailed to ${r.email} (valid until ${formatDateTime(r.expiresAt)}).` } : { ok: true, text: `${prefix} Activation link — share it with the engineer yourself (works once):`, link: r.link },
    );
  const run = async (body: Record<string, unknown>) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ linked: boolean; invitation: InvRes | null }>('POST', `/engineers/${engineerId}/account`, body);
      done(r.invitation, r.linked ? 'Existing login linked and the Engineer role added.' : 'Login created with the Engineer role.');
      load();
      onChange?.();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? Object.values(e.fields)[0] ?? e.message : 'Could not reach the server.' });
      load();
    } finally {
      setBusy(false);
    }
  };
  const resend = async (copy: boolean) => {
    if (!info.account) return;
    setBusy(true);
    setMsg(null);
    try {
      done(await api<InvRes>('POST', `/users/${info.account.id}/${copy ? 'activation-link' : 'invite'}`), copy ? 'New link created (the previous one stops working).' : '');
      load();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : 'Could not reach the server.' });
    } finally {
      setBusy(false);
    }
  };

  const a = info.account;
  return (
    <section className="card" aria-label="Login account">
      <h3 className="section-title">Login account</h3>
      <div className="eng-acc">
        <div>
          <span>ERPNext Employee</span>
          <b>{info.erpEmployeeStatus || '—'}</b>
        </div>
        <div>
          <span>Account</span>
          <b>{a ? a.accountStatus : 'Not created'}</b>
          {a && <small className="muted">{a.email}</small>}
        </div>
        <div>
          <span>Invitation</span>
          <b>{info.invitation?.status ?? (a ? '—' : 'Not sent')}</b>
          {info.invitation?.sentAt && <small className="muted"> {formatDateTime(info.invitation.sentAt)}</small>}
        </div>
        <div>
          <span>Login access</span>
          <b>{info.loginAccess}</b>
          {a?.lastLoginAt && <small className="muted"> last {formatDateTime(a.lastLoginAt)}</small>}
        </div>
      </div>
      {msg && (
        <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'} small`}>
          {msg.text}
          {msg.link && (
            <div className="um-link">
              <input readOnly value={msg.link} aria-label="Activation link" onFocus={(e) => e.target.select()} />
              <button type="button" className="btn btn-small" onClick={() => void navigator.clipboard?.writeText(msg.link!)}>
                Copy
              </button>
            </div>
          )}
        </div>
      )}
      {!a && info.candidates.length > 0 && (
        <div className="alert alert-warn small">
          A user with the employee’s email already exists:{' '}
          {info.candidates.map((c) => (
            <span key={c.id}>
              <b>{c.fullName}</b> ({c.email}, {c.accountStatus}){' '}
              <button type="button" className="btn btn-small" disabled={busy} onClick={() => void run({ linkUserId: c.id })}>
                Link this user
              </button>{' '}
            </span>
          ))}
        </div>
      )}
      {!a && info.candidates.length === 0 && (
        <div className="inline-add">
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Engineer's work email" aria-label="Engineer's work email" />
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void run({ email, send: true })}>
            {busy ? 'Working…' : 'Create & invite login'}
          </button>
          {copyLinks && (
            <button type="button" className="btn btn-small btn-secondary" disabled={busy} onClick={() => void run({ email, send: true, copyOnly: true })}>
              Create &amp; copy link
            </button>
          )}
        </div>
      )}
      {a?.accountStatus === 'Invited' && (
        <div className="form-actions">
          <button type="button" className="btn btn-small" disabled={busy} onClick={() => void resend(false)}>
            Resend invitation
          </button>
          {copyLinks && (
            <button type="button" className="btn btn-small btn-secondary" disabled={busy} onClick={() => void resend(true)}>
              Copy activation link
            </button>
          )}
        </div>
      )}
      <p className="hint">
        The login gets the <b>Engineer</b> role only; change roles in <Link to="/users">Users</Link>. ERPNext employee sync never creates or changes logins.
      </p>
    </section>
  );
}
