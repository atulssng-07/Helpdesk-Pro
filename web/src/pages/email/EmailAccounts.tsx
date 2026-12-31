/** Settings → Email & Communication → Email Account Manager: dashboard, accounts, queue, health, audit. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError, formatDateTime } from '../../api';
import { PageActions } from '../../components/PageNav';
import { ACC_TONE, HEALTH_TONE, type Account } from './emailShared';

type Dash = {
  accounts: Account[];
  kpis: { total: number; active: number; connected: number; disconnected: number; authFailed: number; incoming: number; outgoing: number; pendingQueue: number; failedEmails: number; sentToday: number; failedToday: number; receivedToday: number | null; attention: number };
  health: { at: string; checked: number; problems: number } | null;
  options: { providers: string[] };
};
type QItem = { id: number; accountId: number | null; accountLabel: string; sender: string; recipients: string; subject: string; source: string; status: string; delivery: string; attempts: number; lastError: string; errorCode: string; retryable: boolean; createdAt: string; lastAttemptAt: string | null; sentAt: string | null; byName: string | null };
type Q = { items: QItem[]; total: number; page: number; pages: number; sources: string[] };
type Aud = { id: number; accountId: number | null; accountName: string | null; action: string; field: string; previous: string; next: string; at: string; byName: string | null; ip: string };
const Q_TONE: Record<string, string> = { Sent: '', Sending: 'badge-blue', Failed: 'badge-red', Unknown: 'badge-amber', Queued: 'badge-blue', Cancelled: 'badge-grey' };
const TABS = [
  ['accounts', 'Accounts'],
  ['queue', 'Email Queue'],
  ['health', 'Health'],
  ['audit', 'Audit History'],
] as const;

export function EmailAccounts() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') ?? 'accounts') as (typeof TABS)[number][0];
  const [d, setD] = useState<Dash | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(() => {
    api<Dash>('GET', '/email-accounts')
      .then(setD)
      .catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load.'));
  }, []);
  useEffect(load, [load]);
  const set = (patch: Record<string, string>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? p.set(k, v) : p.delete(k));
    setParams(p, { replace: true });
  };
  if (err) return <div className="alert alert-error">{err}</div>;
  const k = d?.kpis;
  const kpi = (label: string, n: number | null | undefined, tone = '', go?: Record<string, string>) => (
    <button type="button" className={`el-kpi ${tone}`} disabled={!go} onClick={() => go && set(go)}>
      <b>{n ?? '—'}</b>
      <span>{label}</span>
    </button>
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Email Account Manager</h1>
          <p className="muted">Mailboxes HelpDesk Pro sends from: invitations, password resets, alerts, customer emails.</p>
        </div>
        <PageActions>
          <Link to="/system/error-logs?module=Email" className="btn btn-secondary btn-small">
            Email Error Logs
          </Link>
          <Link to="/settings/email-accounts/new" className="btn">
            + Add Email Account
          </Link>
        </PageActions>
      </div>

      {k && (
        <section className="el-kpis ea-kpis">
          {kpi('Total Accounts', k.total, '', { tab: '' })}
          {kpi('Active', k.active, 'ok')}
          {kpi('Connected', k.connected, 'ok')}
          {kpi('Disconnected', k.disconnected, k.disconnected ? 'crit' : '')}
          {kpi('Authentication Failed', k.authFailed, k.authFailed ? 'crit' : '')}
          {kpi('Incoming Enabled', k.incoming)}
          {kpi('Outgoing Enabled', k.outgoing)}
          {kpi('Pending in Queue', k.pendingQueue, k.pendingQueue ? 'warn' : '', { tab: 'queue', status: 'Sending' })}
          {kpi('Failed Emails', k.failedEmails, k.failedEmails ? 'high' : '', { tab: 'queue', status: 'Failed' })}
          {kpi('Sent Today', k.sentToday, '', { tab: 'queue', status: 'Sent' })}
          {kpi('Received Today', k.receivedToday)}
          {kpi('Need Attention', k.attention, k.attention ? 'warn' : '', { tab: 'health' })}
        </section>
      )}

      <div className="tabs" role="tablist">
        {TABS.map(([key, l]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={`tab ${tab === key ? 'active' : ''}`} onClick={() => setParams(key === 'accounts' ? {} : { tab: key }, { replace: true })}>
            {l}
          </button>
        ))}
      </div>
      {!d && <p className="loading">Loading…</p>}
      {d && tab === 'accounts' && <AccountsTab d={d} />}
      {d && tab === 'queue' && <QueueTab accounts={d.accounts} params={params} set={set} onChange={load} />}
      {d && tab === 'health' && <HealthTab d={d} onChange={load} />}
      {d && tab === 'audit' && <AuditTab />}
    </>
  );
}

function AccountsTab({ d }: { d: Dash }) {
  const [q, setQ] = useState('');
  const [provider, setProvider] = useState('');
  const [status, setStatus] = useState('');
  const [dir, setDir] = useState('');
  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return d.accounts.filter(
      (a) =>
        (!t || [a.name, a.email, a.company, a.purpose].some((x) => (x ?? '').toLowerCase().includes(t))) &&
        (!provider || a.provider === provider) &&
        (!status || (status === 'Disabled' ? !a.enabled : status === 'Active' ? a.enabled : a.connectionStatus === status)) &&
        (!dir || (dir === 'in' ? a.incomingEnabled : a.outgoingEnabled)),
    );
  }, [d.accounts, q, provider, status, dir]);
  const exportCsv = () => {
    const cols = ['name', 'email', 'company', 'provider', 'authMethod', 'incomingEnabled', 'outgoingEnabled', 'isDefaultIncoming', 'isDefaultOutgoing', 'connectionStatus', 'healthStatus', 'lastTestAt', 'lastSentAt', 'enabled'] as const;
    const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = 'email-accounts.csv';
    a.click();
  };
  return (
    <>
      <div className="filters">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, email, company, purpose" aria-label="Search accounts" />
        <select value={provider} onChange={(e) => setProvider(e.target.value)} aria-label="Provider">
          <option value="">All providers</option>
          {d.options.providers.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">Any status</option>
          {['Active', 'Disabled', 'Connected', 'Failed', 'Warning', 'Not tested'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select value={dir} onChange={(e) => setDir(e.target.value)} aria-label="Incoming / outgoing">
          <option value="">Incoming &amp; outgoing</option>
          <option value="in">Incoming enabled</option>
          <option value="out">Outgoing enabled</option>
        </select>
        <button type="button" className="btn btn-small btn-secondary" onClick={exportCsv}>
          Export
        </button>
      </div>
      <div className="table-wrap">
        <table className="ea-table">
          <thead>
            <tr>
              <th>Account</th>
              <th>Provider · Auth</th>
              <th>In / Out</th>
              <th>Default</th>
              <th>Connection</th>
              <th>Health</th>
              <th>Last sent</th>
              <th>Last tested</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={9} className="empty">
                  No email accounts yet. <Link to="/settings/email-accounts/new">Add one</Link>.
                </td>
              </tr>
            )}
            {rows.map((a) => (
              <tr key={a.key} className={a.enabled ? '' : 'row-muted'}>
                <td>
                  <Link to={`/settings/email-accounts/${a.key}`}>
                    <b>{a.name}</b>
                  </Link>
                  {!a.enabled && <span className="badge badge-grey"> Disabled</span>}
                  {a.readOnly && <span className="badge badge-grey"> .env</span>}
                  <div className="sub">{a.email}</div>
                  {a.company && <div className="sub">{a.company} · {a.purpose}</div>}
                </td>
                <td className="small">
                  {a.provider}
                  <div className="sub">{a.authMethod.startsWith('OAuth') ? 'OAuth' : a.authMethod === 'No authentication' ? 'None' : 'Password'}</div>
                </td>
                <td className="small">
                  <span className={a.incomingEnabled ? 'badge badge-blue' : 'badge badge-grey'}>In {a.incomingEnabled ? 'on' : 'off'}</span>{' '}
                  <span className={a.outgoingEnabled ? 'badge badge-blue' : 'badge badge-grey'}>Out {a.outgoingEnabled ? 'on' : 'off'}</span>
                </td>
                <td className="small">
                  {a.isDefaultOutgoing && <div>Outgoing</div>}
                  {a.isDefaultIncoming && <div>Incoming</div>}
                  {a.readOnly && <span className="sub">fallback</span>}
                  {!a.isDefaultIncoming && !a.isDefaultOutgoing && !a.readOnly && '—'}
                </td>
                <td>
                  <span className={`badge ${ACC_TONE[a.connectionStatus] ?? ''}`}>{a.connectionStatus}</span>
                  {(a.secretProblem || a.sendProblem) && <div className="sub text-warn">{a.secretProblem || a.sendProblem}</div>}
                </td>
                <td>
                  <span className={`badge ${HEALTH_TONE[a.healthStatus] ?? ''}`}>{a.healthStatus}</span>
                </td>
                <td className="small nowrap">{a.lastSentAt ? formatDateTime(a.lastSentAt) : '—'}</td>
                <td className="small nowrap">{a.lastTestAt ? formatDateTime(a.lastTestAt) : 'never'}</td>
                <td>
                  <div className="row-actions">
                    <Link to={`/settings/email-accounts/${a.key}`}>{a.readOnly ? 'View' : 'Edit'}</Link>
                    <Link to={`/settings/email-accounts/${a.key}?test=1`}>Test</Link>
                    <Link to={`/settings/email-accounts?tab=queue&account=${a.key}`}>Logs</Link>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="hint">
        System mail goes from the <b>default outgoing</b> account; without one, from the server <b>.env</b> mailbox. Customer emails can pick any enabled account as From.
      </p>
    </>
  );
}

function QueueTab({ accounts, params, set, onChange }: { accounts: Account[]; params: URLSearchParams; set: (p: Record<string, string>) => void; onChange: () => void }) {
  const [q, setQ] = useState<Q | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(0);
  const [open, setOpen] = useState<QItem | null>(null);
  const qs = ['status', 'account', 'source', 'q', 'from', 'to', 'page'].map((k) => (params.get(k) ? `${k}=${encodeURIComponent(params.get(k)!)}` : '')).filter(Boolean).join('&');
  const load = useCallback(() => {
    api<Q>('GET', `/email-queue?${qs}`).then(setQ).catch(() => undefined);
  }, [qs]);
  useEffect(load, [load]);
  const retry = async (i: QItem) => {
    setBusy(i.id);
    setMsg(null);
    try {
      const r = await api<{ ok: boolean; message: string }>('POST', `/email-queue/${i.id}/retry`);
      setMsg({ ok: r.ok, text: r.ok ? `Resent: ${r.message}` : `Retry failed: ${r.message}` });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : 'Could not reach the server.' });
    } finally {
      setBusy(0);
      load();
      onChange();
    }
  };
  return (
    <>
      <div className="filters">
        <input type="search" defaultValue={params.get('q') ?? ''} onKeyDown={(e) => e.key === 'Enter' && set({ q: (e.target as HTMLInputElement).value, page: '' })} placeholder="Recipient or subject (Enter)" aria-label="Search queue" />
        <select value={params.get('status') ?? ''} onChange={(e) => set({ status: e.target.value, page: '' })} aria-label="Status">
          <option value="">All statuses</option>
          {['Sending', 'Sent', 'Failed', 'Unknown'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select value={params.get('account') ?? ''} onChange={(e) => set({ account: e.target.value, page: '' })} aria-label="Account">
          <option value="">All accounts</option>
          {accounts.map((a) => (
            <option key={a.key} value={a.key}>
              {a.name}
            </option>
          ))}
        </select>
        <select value={params.get('source') ?? ''} onChange={(e) => set({ source: e.target.value, page: '' })} aria-label="Sent by module">
          <option value="">All modules</option>
          {q?.sources.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <label className="filter-date">
          <input type="date" value={params.get('from') ?? ''} onChange={(e) => set({ from: e.target.value, page: '' })} aria-label="From date" />
          <span className="muted small">to</span>
          <input type="date" value={params.get('to') ?? ''} onChange={(e) => set({ to: e.target.value, page: '' })} aria-label="To date" />
        </label>
        <button type="button" className="btn btn-small btn-secondary" onClick={load}>
          Refresh
        </button>
      </div>
      {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'} small`}>{msg.text}</div>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Created</th>
              <th>Recipient</th>
              <th>Subject</th>
              <th>Account</th>
              <th>Module</th>
              <th>Status</th>
              <th>Attempts</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {!q && (
              <tr>
                <td colSpan={9} className="empty">
                  Loading…
                </td>
              </tr>
            )}
            {q?.items.length === 0 && (
              <tr>
                <td colSpan={9} className="empty">
                  No emails match.
                </td>
              </tr>
            )}
            {q?.items.map((i) => (
              <tr key={i.id}>
                <td className="mono small">{i.id}</td>
                <td className="small nowrap">{formatDateTime(i.createdAt)}</td>
                <td className="small">{i.recipients}</td>
                <td className="small">{i.subject}</td>
                <td className="small">{i.accountLabel}</td>
                <td className="small">{i.source}</td>
                <td>
                  <span className={`badge ${Q_TONE[i.status] ?? ''}`}>{i.status}</span>
                  {i.status === 'Sent' && <div className="sub">{i.delivery}</div>}
                  {i.status === 'Failed' && <div className="sub text-warn">{i.lastError.split(':')[0]}</div>}
                </td>
                <td className="small">{i.attempts}</td>
                <td>
                  <div className="row-actions">
                    <button type="button" className="link-btn" onClick={() => setOpen(i)}>
                      View
                    </button>
                    {i.status === 'Failed' && i.retryable && (
                      <button type="button" className="link-btn" disabled={busy === i.id} onClick={() => window.confirm('Send this email again? It is sent once more to the same recipients.') && void retry(i)}>
                        {busy === i.id ? 'Retrying…' : 'Retry'}
                      </button>
                    )}
                    {i.errorCode && <Link to={`/system/error-logs?q=${encodeURIComponent(i.errorCode)}`}>Error</Link>}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {q && q.pages > 1 && (
        <div className="pager">
          <button type="button" className="link-btn" disabled={q.page <= 1} onClick={() => set({ page: String(q.page - 1) })}>
            ← Newer
          </button>
          <span className="small muted">
            Page {q.page} of {q.pages} · {q.total} emails
          </span>
          <button type="button" className="link-btn" disabled={q.page >= q.pages} onClick={() => set({ page: String(q.page + 1) })}>
            Older →
          </button>
        </div>
      )}
      <p className="hint">Emails are sent immediately and recorded here. Mail holding one-time links (invitations, password resets) is not resent from here — do the action again for a fresh link.</p>
      {open && (
        <div className="qa-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setOpen(null)}>
          <div className="qa-box card" role="dialog" aria-modal="true" aria-label="Email details">
            <h3>Email #{open.id}</h3>
            <dl className="ua-dl">
              <dt>Subject</dt>
              <dd>{open.subject}</dd>
              <dt>From</dt>
              <dd>{open.sender}</dd>
              <dt>To</dt>
              <dd>{open.recipients}</dd>
              <dt>Account</dt>
              <dd>{open.accountLabel}</dd>
              <dt>Module</dt>
              <dd>{open.source}{open.byName ? ` · by ${open.byName}` : ''}</dd>
              <dt>Status</dt>
              <dd>
                {open.status}
                {open.delivery ? ` — ${open.delivery}` : ''}
              </dd>
              <dt>Created</dt>
              <dd>{formatDateTime(open.createdAt)}</dd>
              <dt>Last attempt</dt>
              <dd>{open.lastAttemptAt ? formatDateTime(open.lastAttemptAt) : '—'} ({open.attempts} attempt{open.attempts === 1 ? '' : 's'})</dd>
              {open.sentAt && (
                <>
                  <dt>Sent</dt>
                  <dd>{formatDateTime(open.sentAt)}</dd>
                </>
              )}
              {open.lastError && (
                <>
                  <dt>Last error</dt>
                  <dd className="text-warn">{open.lastError}</dd>
                </>
              )}
            </dl>
            <p className="hint">“Accepted” means the mail server took the email; delivery to the inbox and bounces are reported by the mail provider, not here.</p>
            <div className="form-actions">
              {open.accountId && <Link to={`/settings/email-accounts/${open.accountId}`}>View account</Link>}
              {open.errorCode && <Link to={`/system/error-logs?q=${encodeURIComponent(open.errorCode)}`}>Open Error Log</Link>}
              <button type="button" className="btn btn-small" onClick={() => setOpen(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function HealthTab({ d, onChange }: { d: Dash; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const run = async () => {
    setBusy(true);
    setMsg('');
    try {
      const r = await api<{ checked: number; problems: number }>('POST', '/email-accounts/health-check');
      setMsg(`Checked ${r.checked} mailbox(es): ${r.problems ? `${r.problems} need attention` : 'all healthy'}.`);
      onChange();
    } catch (e) {
      setMsg(e instanceof ApiError ? e.message : 'Could not reach the server.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="ea-health-bar">
        <span className="small muted">{d.health ? `Last automatic check ${formatDateTime(d.health.at)} · every 30 minutes` : 'No health check has run yet (first one 3 minutes after start-up).'}</span>
        <button type="button" className="btn btn-small" disabled={busy} onClick={() => void run()}>
          {busy ? 'Checking…' : 'Run health check now'}
        </button>
      </div>
      {msg && <div className="alert alert-success small">{msg}</div>}
      <div className="ea-cards">
        {d.accounts.map((a) => (
          <article key={a.key} className={`card ea-card h-${(a.healthStatus || '').replace(/\s+/g, '-').toLowerCase()}`}>
            <header>
              <div>
                <b>{a.name}</b>
                <div className="sub">{a.email}</div>
              </div>
              <span className={`badge ${HEALTH_TONE[a.healthStatus] ?? ''}`}>{a.healthStatus}</span>
            </header>
            <dl>
              <dt>Connection</dt>
              <dd>{a.connectionStatus}</dd>
              <dt>{a.authMethod.startsWith('OAuth') ? 'Authorization' : 'Authentication'}</dt>
              <dd>{a.authMethod.startsWith('OAuth') ? (a.grantedScopes ? a.grantedScopes : 'not checked') : a.hasPassword ? 'password saved' : 'no password'}</dd>
              <dt>Incoming</dt>
              <dd>{a.incomingEnabled ? (a.lastIncomingCheckAt ? `checked ${formatDateTime(a.lastIncomingCheckAt)}` : 'not checked') : 'off'}</dd>
              <dt>Last sent</dt>
              <dd>{a.lastSentAt ? formatDateTime(a.lastSentAt) : '—'}</dd>
              <dt>Checked</dt>
              <dd>{a.healthCheckedAt ? formatDateTime(a.healthCheckedAt) : '—'}</dd>
            </dl>
            {a.lastError && <p className="small text-warn ea-err">{a.lastError}</p>}
            <footer>
              <Link to={`/settings/email-accounts/${a.key}?test=1`}>Test</Link>
              <Link to={`/settings/email-accounts?tab=queue&account=${a.key}`}>Queue</Link>
              <Link to="/system/error-logs?module=Email">Errors</Link>
            </footer>
          </article>
        ))}
      </div>
      <p className="hint">Problems create Error Log entries (module Email); alerts follow Settings → Error Management (recipients, cooldown, no duplicates).</p>
    </>
  );
}

function AuditTab() {
  const [rows, setRows] = useState<Aud[] | null>(null);
  useEffect(() => {
    api<Aud[]>('GET', '/email-accounts/audit').then(setRows).catch(() => setRows([]));
  }, []);
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Account</th>
            <th>Action</th>
            <th>Field</th>
            <th>Before</th>
            <th>After</th>
            <th>By</th>
          </tr>
        </thead>
        <tbody>
          {!rows && (
            <tr>
              <td colSpan={7} className="empty">
                Loading…
              </td>
            </tr>
          )}
          {rows?.length === 0 && (
            <tr>
              <td colSpan={7} className="empty">
                No changes yet.
              </td>
            </tr>
          )}
          {rows?.map((r) => (
            <tr key={r.id}>
              <td className="small nowrap">{formatDateTime(r.at)}</td>
              <td className="small">{r.accountName ?? 'Server settings (.env)'}</td>
              <td className="small">{r.action}</td>
              <td className="small">{r.field}</td>
              <td className="small muted">{r.previous || '—'}</td>
              <td className="small">{r.next || '—'}</td>
              <td className="small">{r.byName ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
