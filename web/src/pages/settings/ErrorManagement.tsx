/** Settings → System Settings → Error Management (Admin): monitoring, severity, alerts, escalation, retention, retry. */
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, ApiError, formatDateTime } from '../../api';

type S = {
  enabled: boolean; logUserInput: boolean; modulesOff: string[]; severity: Record<string, string>;
  notify: { Critical: string[]; High: string[]; integration: string[]; moduleManagers: boolean };
  escalateAfter: number; notifyEveryMinutes: number; retentionDays: number; technical: 'full' | 'basic'; retryEnabled: boolean; popupMin: string;
};
type Data = { settings: S; defaults: S; roles: string[]; modules: string[] };
type Del = { id: number; code: string; title: string; status: string; reason: string; at: string; byName: string | null };
const CATS = ['User input', 'Validation', 'Permission', 'API', 'Integration', 'Database', 'System'];
const DEF_SEV: Record<string, string> = { 'User input': 'Low', Validation: 'Low', Permission: 'Medium', API: 'Medium', Integration: 'High', Database: 'High', System: 'High' };
const SEVS = ['Critical', 'High', 'Medium', 'Low'];

export function ErrorManagement() {
  const [d, setD] = useState<Data | null>(null);
  const [s, setS] = useState<S | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dels, setDels] = useState<Del[] | null>(null);
  useEffect(() => {
    api<Data>('GET', '/error-logs/settings')
      .then((x) => (setD(x), setS(x.settings)))
      .catch((e) => setMsg({ ok: false, text: e instanceof ApiError ? e.message : 'Could not load.' }));
  }, []);
  if (!s || !d) return msg ? <div className="alert alert-error">{msg.text}</div> : <p className="loading">Loading…</p>;
  const up = (p: Partial<S>) => setS({ ...s, ...p });
  const roleBox = (key: 'Critical' | 'High' | 'integration') => (
    <div className="em-roles">
      {d.roles.map((r) => (
        <label key={r} className="chk">
          <input type="checkbox" checked={s.notify[key].includes(r)} onChange={(e) => up({ notify: { ...s.notify, [key]: e.target.checked ? [...s.notify[key], r] : s.notify[key].filter((x) => x !== r) } })} /> {r}
        </label>
      ))}
    </div>
  );
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<S>('PUT', '/error-logs/settings', s);
      setS(r);
      setMsg({ ok: true, text: 'Saved.' });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? e.message : 'Not saved.' });
    } finally {
      setBusy(false);
    }
  };
  const num = (k: 'escalateAfter' | 'notifyEveryMinutes' | 'retentionDays', min: number, max: number) => (
    <input type="number" min={min} max={max} value={s[k]} onChange={(e) => up({ [k]: Math.max(min, Math.min(max, Number(e.target.value) || 0)) } as Partial<S>)} style={{ width: 90 }} />
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Error Management</h1>
          <p className="muted">What is recorded, who is alerted, and how long closed errors are kept.</p>
        </div>
        <Link to="/system/error-logs" className="btn btn-secondary">
          Open Error Logs
        </Link>
      </div>
      {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}

      <section className="card form">
        <h2 className="card-title">Monitoring</h2>
        <label className="chk">
          <input type="checkbox" checked={s.enabled} onChange={(e) => up({ enabled: e.target.checked })} /> <b>Record errors</b> (switching off is itself recorded)
        </label>
        <label className="chk">
          <input type="checkbox" checked={s.logUserInput} onChange={(e) => up({ logUserInput: e.target.checked })} /> Record form mistakes as “User input”, Low, without alerts (shows which fields confuse people)
        </label>
        <div className="field">
          <label>Modules not monitored</label>
          <div className="em-roles">
            {d.modules.map((m) => (
              <label key={m} className="chk">
                <input type="checkbox" checked={s.modulesOff.includes(m)} onChange={(e) => up({ modulesOff: e.target.checked ? [...s.modulesOff, m] : s.modulesOff.filter((x) => x !== m) })} /> {m}
              </label>
            ))}
          </div>
        </div>
        <div className="field">
          <label>Technical logging</label>
          <select value={s.technical} onChange={(e) => up({ technical: e.target.value as S['technical'] })} style={{ maxWidth: 360 }}>
            <option value="full">Full: keep sanitized stack traces (Admins only see them)</option>
            <option value="basic">Basic: message only</option>
          </select>
        </div>
      </section>

      <section className="card form">
        <h2 className="card-title">Severity rules</h2>
        <p className="small muted">Default severity for each category. A database that cannot be reached and errors that keep repeating become Critical automatically.</p>
        <div className="table-wrap" style={{ maxWidth: 420 }}>
          <table className="table compact">
            <tbody>
              {CATS.map((c) => (
                <tr key={c}>
                  <td>{c}</td>
                  <td>
                    <select value={s.severity[c] ?? DEF_SEV[c]} onChange={(e) => up({ severity: { ...s.severity, [c]: e.target.value } })} aria-label={`Severity for ${c}`}>
                      {SEVS.map((x) => (
                        <option key={x}>{x}</option>
                      ))}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card form">
        <h2 className="card-title">Alerts (bell, phone push, pop-up)</h2>
        <p className="small muted">Form mistakes never alert anyone. An error alerts at most once per period; it alerts again when escalated.</p>
        <div className="field">
          <label>New Critical error → roles</label>
          {roleBox('Critical')}
        </div>
        <div className="field">
          <label>New High error → roles</label>
          {roleBox('High')}
        </div>
        <div className="field">
          <label>Integration failure (ERPNext, Microsoft 365, Lystloc) → roles</label>
          {roleBox('integration')}
        </div>
        <label className="chk">
          <input type="checkbox" checked={s.notify.moduleManagers} onChange={(e) => up({ notify: { ...s.notify, moduleManagers: e.target.checked } })} /> Also alert Managers who can open the module (High and Critical; e.g. Assets → Managers with Asset access)
        </label>
        <div className="em-grid">
          <label className="small">
            Pop-ups from severity{' '}
            <select value={s.popupMin} onChange={(e) => up({ popupMin: e.target.value })}>
              {SEVS.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label className="small">At most one alert per error every {num('notifyEveryMinutes', 5, 10080)} minutes</label>
          <label className="small">Escalate to Critical (and alert Admins) after {num('escalateAfter', 0, 10000)} occurrences within an hour (0 = never)</label>
        </div>
      </section>

      <section className="card form">
        <h2 className="card-title">Retention and retry</h2>
        <label className="small">
          Delete resolved / ignored errors after {num('retentionDays', 1, 3650)} days. Open errors are never deleted; every deletion is recorded.
        </label>
        <label className="chk">
          <input type="checkbox" checked={s.retryEnabled} onChange={(e) => up({ retryEnabled: e.target.checked })} /> Allow Admins to retry safe operations (ERPNext syncs, Delivery Note import). Form saves are never retried.
        </label>
      </section>

      <div className="form-actions">
        <button type="button" className="btn" disabled={busy} onClick={() => void save()}>
          Save
        </button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setS({ ...d.defaults })}>
          Restore defaults
        </button>
      </div>

      <section className="card">
        <h2 className="card-title">Deleted error logs</h2>
        {dels === null ? (
          <button type="button" className="btn btn-secondary btn-small" onClick={() => void api<Del[]>('GET', '/error-logs/deletions').then(setDels)}>
            Show
          </button>
        ) : (
          <div className="table-wrap">
            <table className="table compact">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Error</th>
                  <th>Status</th>
                  <th>By</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {dels.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted small">
                      None.
                    </td>
                  </tr>
                )}
                {dels.map((x) => (
                  <tr key={x.id}>
                    <td className="small nowrap">{formatDateTime(x.at)}</td>
                    <td className="small">
                      <span className="mono">{x.code}</span> {x.title}
                    </td>
                    <td className="small">{x.status}</td>
                    <td className="small">{x.byName ?? 'Retention'}</td>
                    <td className="small muted">{x.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
