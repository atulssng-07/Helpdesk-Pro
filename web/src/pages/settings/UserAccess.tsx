/** Settings → Users & access → User Access & Registration (Admin): who can join, and the address testers open. */
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError } from '../../api';

type S = { mode: 'invitation' | 'public'; emailVerification: boolean; adminApproval: boolean; defaultRoleId: number | null; allowedDomains: string[]; inviteExpiryHours: number; autoLinkEmployees: boolean; allowExistingJoin: boolean };
type Dev = { appEnv: string; publicUrl: string; source: string; port: number; codespace: string | null; mailReady: boolean; copyLinks: boolean; warnings: string[] };
type Data = { settings: S; roles: { id: number; name: string }[]; privileged: string[]; dev: Dev };
type Test = { ok: boolean; visibility: string; message: string };

export function UserAccess() {
  const [d, setD] = useState<Data | null>(null);
  const [s, setS] = useState<S | null>(null);
  const [domains, setDomains] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<Test | 'busy' | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api<Data>('GET', '/access-settings')
      .then((x) => (setD(x), setS(x.settings), setDomains(x.settings.allowedDomains.join(', '))))
      .catch((e) => setMsg({ ok: false, text: e instanceof ApiError ? e.message : 'Could not load.' }));
  }, []);
  if (!s || !d) return msg ? <div className="alert alert-error">{msg.text}</div> : <p className="loading">Loading…</p>;
  const up = (p: Partial<S>) => setS({ ...s, ...p });
  const save = async () => {
    setBusy(true);
    setMsg(null);
    setFields({});
    try {
      const n = await api<S>('PUT', '/access-settings', { ...s, allowedDomains: domains });
      setS(n);
      setDomains(n.allowedDomains.join(', '));
      setMsg({ ok: true, text: 'Saved.' });
    } catch (e) {
      if (e instanceof ApiError && Object.keys(e.fields).length) setFields(e.fields);
      setMsg({ ok: false, text: e instanceof ApiError ? Object.values(e.fields)[0] ?? e.message : 'Could not reach the server.' });
    } finally {
      setBusy(false);
    }
  };
  const runTest = async () => {
    setTest('busy');
    try {
      setTest(await api<Test>('POST', '/access-settings/test'));
    } catch (e) {
      setTest({ ok: false, visibility: 'unknown', message: e instanceof ApiError ? e.message : 'Could not reach the server.' });
    }
  };
  const err = (k: string) => (fields[k] ? <p className="error">{fields[k]}</p> : null);
  const dev = d.dev;
  const loginUrl = dev.publicUrl ? `${dev.publicUrl}/login` : '';

  return (
    <>
      <div className="page-head">
        <div>
          <h1>User Access &amp; Registration</h1>
          <p className="muted">How people get an account, and the address testers use.</p>
        </div>
      </div>
      {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}

      <section className="card ua-card">
        <h2 className="section-title">Development access</h2>
        <dl className="ua-dl">
          <dt>Environment</dt>
          <dd>
            <span className={`badge ${dev.appEnv === 'production' ? 'badge-teal' : 'badge-amber'}`}>{dev.appEnv || 'development'}</span>
          </dd>
          <dt>Public address</dt>
          <dd>
            {dev.publicUrl ? <span className="mono">{dev.publicUrl}</span> : <span className="error">not set</span>}
            {dev.source && <span className="muted small"> · from {dev.source}</span>}
          </dd>
          <dt>Server port</dt>
          <dd>{dev.port}</dd>
          {dev.codespace && (
            <>
              <dt>Codespace</dt>
              <dd className="mono">{dev.codespace}</dd>
            </>
          )}
          <dt>Email</dt>
          <dd>{dev.mailReady ? <span className="badge">Ready</span> : <span className="badge badge-amber">Not set up</span>}</dd>
          <dt>Activation links</dt>
          <dd>{dev.copyLinks ? 'Admins can copy a link (development only)' : 'Sent by email only (production)'}</dd>
        </dl>
        {dev.warnings.map((w) => (
          <div key={w} className="alert alert-warn small">
            {w}
          </div>
        ))}
        <div className="form-actions">
          <button type="button" className="btn btn-small" disabled={!loginUrl} onClick={() => void navigator.clipboard?.writeText(loginUrl).then(() => setCopied(true))}>
            {copied ? 'Copied' : 'Copy login URL'}
          </button>
          <button type="button" className="btn btn-small btn-secondary" disabled={!dev.publicUrl || test === 'busy'} onClick={() => void runTest()}>
            {test === 'busy' ? 'Testing…' : 'Test external accessibility'}
          </button>
        </div>
        {test && test !== 'busy' && (
          <div className={`alert ${test.ok ? 'alert-success' : 'alert-warn'} small`}>
            <b>{test.visibility === 'unknown' ? 'Not confirmed' : test.visibility}</b> — {test.message}
          </div>
        )}
        {dev.source === 'Codespaces' && (
          <details className="ua-help">
            <summary>How to let testers open it (GitHub Codespaces)</summary>
            <ol>
              <li>Open the <b>Ports</b> tab in VS Code / Codespaces.</li>
              <li>Right-click port <b>{dev.port}</b> → <b>Port Visibility</b> → <b>Public</b> (anyone with the link) or <b>Private to Organization</b>.</li>
              <li>Press <b>Test external accessibility</b> again, then share the login URL. Each tester still needs their own account.</li>
              <li>The address changes if the Codespace is rebuilt. For real use, deploy and set <span className="mono">PUBLIC_URL</span> and <span className="mono">APP_ENV=production</span>.</li>
            </ol>
          </details>
        )}
      </section>

      <section className="card ua-card">
        <h2 className="section-title">Registration</h2>
        <fieldset className="um-access">
          <legend>Who can create an account?</legend>
          <label className="chk">
            <input type="radio" name="mode" checked={s.mode === 'invitation'} onChange={() => up({ mode: 'invitation' })} /> <b>Invitation only</b> — admins create users and send invitations (recommended)
          </label>
          <label className="chk">
            <input type="radio" name="mode" checked={s.mode === 'public'} onChange={() => up({ mode: 'public' })} /> Public sign-up — a “Create an account” link on the login page
          </label>
          {err('mode')}
        </fieldset>
        <div className="ua-grid">
          <label className="chk">
            <input type="checkbox" checked={s.emailVerification} onChange={(e) => up({ emailVerification: e.target.checked })} /> Email verification required for sign-up
          </label>
          <label className="chk">
            <input type="checkbox" checked={s.adminApproval} onChange={(e) => up({ adminApproval: e.target.checked })} /> Admin approval required for sign-up
          </label>
          <label className="chk">
            <input type="checkbox" checked={s.autoLinkEmployees} onChange={(e) => up({ autoLinkEmployees: e.target.checked })} /> Link a new account to the ERPNext engineer with the same email
          </label>
          <label className="chk">
            <input type="checkbox" checked={s.allowExistingJoin} onChange={(e) => up({ allowExistingJoin: e.target.checked })} /> Allow re-inviting users who were deactivated before activation
          </label>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="ua-role">Default role for new sign-ups</label>
            <select id="ua-role" value={s.defaultRoleId ?? ''} onChange={(e) => up({ defaultRoleId: e.target.value ? Number(e.target.value) : null })}>
              <option value="">— No role (admin gives one) —</option>
              {d.roles
                .filter((r) => !d.privileged.includes(r.name))
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
            </select>
            <p className="hint">Admin, Director, Manager and roles that manage users are never given automatically.</p>
            {err('defaultRoleId')}
          </div>
          <div className="field">
            <label htmlFor="ua-domains">Allowed email domains</label>
            <input id="ua-domains" type="text" value={domains} placeholder="dreamzcraft.net, dreamzcraft.com" onChange={(e) => setDomains(e.target.value)} />
            <p className="hint">Empty = any domain. Applies to public sign-up.</p>
            {err('allowedDomains')}
          </div>
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor="ua-exp">Invitation link valid for (hours)</label>
            <input id="ua-exp" type="number" min={1} max={720} value={s.inviteExpiryHours} onChange={(e) => up({ inviteExpiryHours: Number(e.target.value) })} />
            <p className="hint">Default 72 hours. Each link works once.</p>
            {err('inviteExpiryHours')}
          </div>
          <div className="field" />
        </div>
        <div className="form-actions">
          <button type="button" className="btn" disabled={busy} onClick={() => void save()}>
            {busy ? 'Saving…' : 'Save settings'}
          </button>
          <Link to="/users" className="link-btn">
            Go to Users
          </Link>
        </div>
      </section>
    </>
  );
}
