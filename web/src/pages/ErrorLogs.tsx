/**
 * System Management → Error Logs: dashboard (KPIs, charts), filters, list and a details drawer
 * with the workflow, assignment, notes, escalation, retry, deletion (Admin, closed only) and timeline.
 * What each user sees is decided by the server.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError, formatDateTime } from '../api';
import type { ErrorCaps } from '../components/errorAlerts';
import { refreshErrorAlerts } from '../components/errorAlerts';

type Row = {
  id: number; code: string; title: string; category: string; module: string; page: string; fieldName: string; recordId: string; severity: string; source: string; status: string;
  occurrences: number; firstAt: string; lastAt: string; assignedTo: number | null; assignedName: string | null; userName: string | null; role: string; canRetry: boolean;
};
type List = { items: Row[]; page: number; pages: number; total: number; capabilities: ErrorCaps };
type Bar = { k: string; n: number; open?: number };
type Summary = {
  kpis: { total: number; open: number; critical: number; high: number; today: number; week: number; resolved: number; integrations: number; occurrences: number };
  byModule: Bar[]; bySeverity: Bar[]; byCategory: Bar[]; bySource: Bar[]; byStatus: Bar[]; fields: Bar[]; integrations: Bar[]; byDate: Bar[]; byUser: Bar[];
};
type Facets = { modules: string[]; users: { id: number; name: string }[]; assignees: { id: number; name: string }[]; categories: string[]; severities: string[]; sources: string[]; statuses: string[]; capabilities: ErrorCaps };
type Detail = {
  id: number; code: string; title: string; message: string; category: string; module: string; page: string; fieldName: string; recordId: string; severity: string; source: string; status: string;
  operation: string; httpStatus: number | null; userName: string | null; role: string; assignedTo: number | null; assignedName: string | null; resolutionNotes: string; resolvedBy: string | null; resolvedAt: string | null;
  occurrences: number; firstAt: string; lastAt: string; traceId: string; technical: string; retry: { kind: string; label: string } | null; escalatedAt: string | null;
  occurrenceList: { id: number; at: string; page: string; recordId: string; traceId: string; userName: string | null; role: string }[];
  timeline: { id: number; at: string; action: string; detail: string; userName: string | null }[];
  help: string; capabilities: ErrorCaps;
};

const FILTERS = ['q', 'from', 'to', 'module', 'user', 'role', 'severity', 'category', 'source', 'status', 'assigned', 'sort'] as const;
const sevClass = (s: string) => `badge sev sev-${s.toLowerCase()}`;
const STATUS_TONE: Record<string, string> = { New: 'badge-red', Acknowledged: 'badge-amber', Investigating: 'badge-amber', Resolved: 'badge-green', Ignored: 'badge-grey' };
const ACTION_LABEL: Record<string, string> = { created: 'Recorded', viewed: 'Viewed', status: 'Status', assigned: 'Assigned', severity: 'Severity', note: 'Note', escalated: 'Escalated', retry: 'Retry', notified: 'Alert sent', reopened: 'Reopened' };

export function ErrorLogs() {
  const [params, setParams] = useSearchParams();
  const [list, setList] = useState<List | null>(null);
  const [sum, setSum] = useState<Summary | null>(null);
  const [facets, setFacets] = useState<Facets | null>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState(params.get('q') ?? '');
  const openId = params.get('open') ? Number(params.get('open')) : null;
  const page = Number(params.get('page') ?? 1);

  const query = useMemo(() => {
    const p = new URLSearchParams();
    for (const k of FILTERS) if (params.get(k)) p.set(k, params.get(k)!);
    return p;
  }, [params]);
  const load = useCallback(() => {
    const p = new URLSearchParams(query);
    p.set('page', String(page));
    api<List>('GET', `/error-logs?${p}`)
      .then(setList)
      .catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load.'));
    api<Summary>('GET', `/error-logs/summary?${query}`)
      .then(setSum)
      .catch(() => undefined);
  }, [query, page]);
  useEffect(load, [load]);
  useEffect(() => {
    api<Facets>('GET', '/error-logs/facets')
      .then(setFacets)
      .catch(() => undefined);
  }, []);
  // search box: wait for the user to stop typing
  useEffect(() => {
    const t = setTimeout(() => {
      if ((params.get('q') ?? '') !== q) set({ q });
    }, 400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const set = (patch: Record<string, string | null>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? p.set(k, v) : p.delete(k));
    if (!('page' in patch)) p.delete('page');
    setParams(p, { replace: true });
  };
  const open = (id: number | null) => set({ open: id ? String(id) : null, page: params.get('page') });
  const caps = list?.capabilities ?? facets?.capabilities;
  const k = sum?.kpis;
  const kpi = (label: string, n: number | undefined, patch: Record<string, string | null>, tone = '') => (
    <button type="button" className={`el-kpi ${tone}`} onClick={() => set({ ...Object.fromEntries(['status', 'severity', 'category', 'from'].map((x) => [x, null])), ...patch })}>
      <b>{n ?? '—'}</b>
      <span>{label}</span>
    </button>
  );
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 6 * 864e5).toISOString().slice(0, 10);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Error Logs</h1>
          <p className="muted">Every recorded error, grouped while it is open, tracked until resolved.</p>
        </div>
        {caps?.settings && (
          <Link to="/settings/error-management" className="btn btn-secondary">
            Error Management settings
          </Link>
        )}
      </div>
      {err && <div className="alert alert-error">{err}</div>}
      {caps && caps.scope !== 'admin' && (
        <p className="small muted el-scope">
          {caps.scope === 'director' ? 'You see Critical and High errors of all modules.' : caps.scope === 'manager' ? 'You see errors of the modules you can open, and your own.' : 'You see errors you ran into yourself.'}
        </p>
      )}

      <section className="el-kpis">
        {kpi('Total Errors', k?.total, {})}
        {kpi('Open Errors', k?.open, { status: 'open' }, k?.open ? 'warn' : '')}
        {kpi('Critical Open', k?.critical, { status: 'open', severity: 'Critical' }, k?.critical ? 'crit' : '')}
        {kpi('High Priority Open', k?.high, { status: 'open', severity: 'High' }, k?.high ? 'high' : '')}
        {kpi('Errors Today', k?.today, { from: today })}
        {kpi('Errors This Week', k?.week, { from: weekAgo })}
        {kpi('Resolved', k?.resolved, { status: 'Resolved' }, 'ok')}
        {kpi('Failed Integrations', k?.integrations, { status: 'open', category: 'Integration' }, k?.integrations ? 'warn' : '')}
      </section>

      {sum && (
        <section className="el-charts">
          <Bars title="Errors by Module" rows={sum.byModule} onPick={(v) => set({ module: v })} />
          <Bars title="Errors by Severity" rows={sortSev(sum.bySeverity)} sev onPick={(v) => set({ severity: v })} />
          <Bars title="Open vs Resolved" rows={sum.byStatus} status onPick={(v) => set({ status: v })} />
          <Bars title="Errors by Category" rows={sum.byCategory} onPick={(v) => set({ category: v })} />
          <Days rows={sum.byDate} />
          {caps?.seeUsers && <Bars title="Errors by User (30 days)" rows={sum.byUser} />}
          <Bars title="Most Frequently Failing Fields" rows={sum.fields} empty="No field errors." />
          <Bars title="Most Frequently Failing Integrations" rows={sum.integrations} empty="No integration failures." />
        </section>
      )}

      <section className="card">
        <div className="filters">
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Error ID, record ID, module, title, user, trace" aria-label="Search errors" />
          <label className="filter-date">
            <input type="date" value={params.get('from') ?? ''} onChange={(e) => set({ from: e.target.value })} aria-label="From date" />
            <span className="muted small">to</span>
            <input type="date" value={params.get('to') ?? ''} onChange={(e) => set({ to: e.target.value })} aria-label="To date" />
          </label>
          <Sel label="Module" k="module" opts={facets?.modules ?? []} params={params} set={set} />
          <Sel label="Severity" k="severity" opts={facets?.severities ?? []} params={params} set={set} />
          <Sel label="Category" k="category" opts={facets?.categories ?? []} params={params} set={set} />
          <Sel label="Source" k="source" opts={facets?.sources ?? []} params={params} set={set} />
          <select value={params.get('status') ?? ''} onChange={(e) => set({ status: e.target.value })} aria-label="Status">
            <option value="">Any status</option>
            <option value="open">Open (New, Acknowledged, Investigating)</option>
            <option value="closed">Closed (Resolved, Ignored)</option>
            {(facets?.statuses ?? []).map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          {caps?.seeUsers && (
            <>
              <select value={params.get('user') ?? ''} onChange={(e) => set({ user: e.target.value })} aria-label="User">
                <option value="">Any user</option>
                {(facets?.users ?? []).map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
              <input type="text" value={params.get('role') ?? ''} onChange={(e) => set({ role: e.target.value })} placeholder="Role" aria-label="Role" style={{ maxWidth: 130 }} />
            </>
          )}
          {caps?.manage && (
            <select value={params.get('assigned') ?? ''} onChange={(e) => set({ assigned: e.target.value })} aria-label="Assigned to">
              <option value="">Anyone assigned</option>
              <option value="me">Assigned to me</option>
              <option value="none">Not assigned</option>
              {(facets?.assignees ?? []).map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          )}
          <select value={params.get('sort') ?? 'last'} onChange={(e) => set({ sort: e.target.value })} aria-label="Sort">
            <option value="last">Latest first</option>
            <option value="severity">Most severe first</option>
            <option value="count">Most repeated first</option>
            <option value="first">Newest errors first</option>
          </select>
          {[...FILTERS].some((x) => params.get(x)) && (
            <button type="button" className="link-btn small" onClick={() => (setQ(''), setParams(new URLSearchParams(), { replace: true }))}>
              Clear filters
            </button>
          )}
        </div>
        <div className="table-wrap">
          <table className="table compact el-table">
            <thead>
              <tr>
                <th>Error ID</th>
                <th>Severity</th>
                <th>Error</th>
                <th>Module</th>
                <th>Category · Source</th>
                <th>Status</th>
                <th className="num">Count</th>
                <th>Last seen</th>
                {caps?.seeUsers && <th>User · Assigned</th>}
              </tr>
            </thead>
            <tbody>
              {!list && (
                <tr>
                  <td colSpan={9}>Loading…</td>
                </tr>
              )}
              {list?.items.length === 0 && (
                <tr>
                  <td colSpan={9} className="muted">
                    No errors match. 🎉
                  </td>
                </tr>
              )}
              {list?.items.map((r) => (
                <tr key={r.id} className={`clickable ${openId === r.id ? 'selected' : ''}`} onClick={() => open(r.id)}>
                  <td className="mono nowrap">
                    <button type="button" className="link-btn mono" onClick={(e) => (e.stopPropagation(), open(r.id))}>
                      {r.code}
                    </button>
                  </td>
                  <td>
                    <span className={sevClass(r.severity)}>{r.severity}</span>
                  </td>
                  <td>
                    {r.title}
                    {(r.fieldName || r.recordId) && (
                      <div className="sub">
                        {r.fieldName && (
                          <>
                            Field <b>{r.fieldName}</b>
                          </>
                        )}
                        {r.fieldName && r.recordId && ' · '}
                        {r.recordId && <span className="mono">{r.recordId}</span>}
                      </div>
                    )}
                  </td>
                  <td className="nowrap">{r.module}</td>
                  <td className="small">
                    {r.category}
                    <div className="sub">{r.source}</div>
                  </td>
                  <td>
                    <span className={`badge ${STATUS_TONE[r.status] ?? ''}`}>{r.status}</span>
                  </td>
                  <td className="num">{r.occurrences}</td>
                  <td className="small nowrap">{formatDateTime(r.lastAt)}</td>
                  {caps?.seeUsers && (
                    <td className="small">
                      {r.userName ?? <span className="muted">System</span>}
                      <div className="sub">{r.assignedName ? `→ ${r.assignedName}` : 'not assigned'}</div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {list && list.pages > 1 && (
          <div className="pager">
            <button type="button" className="btn btn-secondary btn-small" disabled={page <= 1} onClick={() => set({ page: String(page - 1) })}>
              Previous
            </button>
            <span className="small">
              Page {page} of {list.pages} · {list.total} errors
            </span>
            <button type="button" className="btn btn-secondary btn-small" disabled={page >= list.pages} onClick={() => set({ page: String(page + 1) })}>
              Next
            </button>
          </div>
        )}
      </section>

      {openId && <Drawer id={openId} assignees={facets?.assignees ?? []} onClose={() => open(null)} onChanged={() => (load(), void refreshErrorAlerts())} />}
    </>
  );
}

const SEV_ORDER = ['Critical', 'High', 'Medium', 'Low'];
const sortSev = (rows: Bar[]) => [...rows].sort((a, b) => SEV_ORDER.indexOf(a.k) - SEV_ORDER.indexOf(b.k));

function Sel({ label, k, opts, params, set }: { label: string; k: string; opts: readonly string[]; params: URLSearchParams; set: (p: Record<string, string>) => void }) {
  return (
    <select value={params.get(k) ?? ''} onChange={(e) => set({ [k]: e.target.value })} aria-label={label}>
      <option value="">{`Any ${label.toLowerCase()}`}</option>
      {opts.map((o) => (
        <option key={o}>{o}</option>
      ))}
    </select>
  );
}

/** Horizontal bars, labelled with the value (one hue for magnitude; severity / status use their reserved colours with labels). */
function Bars({ title, rows, sev, status, onPick, empty = 'Nothing yet.' }: { title: string; rows: Bar[]; sev?: boolean; status?: boolean; onPick?: (k: string) => void; empty?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <div className="card el-chart">
      <h3>{title}</h3>
      {rows.length === 0 && <p className="muted small">{empty}</p>}
      <ul>
        {rows.map((r) => (
          <li key={r.k} title={`${r.k}: ${r.n}${r.open !== undefined ? ` (${r.open} open)` : ''}`}>
            <button type="button" disabled={!onPick} onClick={() => onPick?.(r.k)}>
              <span className="el-bar-label">{r.k || '—'}</span>
              <span className="el-bar-track">
                <span className={`el-bar ${sev ? `sev-${r.k.toLowerCase()}` : status ? `st-${r.k.toLowerCase()}` : ''}`} style={{ width: `${(r.n / max) * 100}%` }} />
              </span>
              <span className="el-bar-n">{r.n}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Days({ rows }: { rows: Bar[] }) {
  const days = useMemo(() => {
    const out: Bar[] = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
      out.push({ k: d, n: rows.find((r) => r.k === d)?.n ?? 0 });
    }
    return out;
  }, [rows]);
  const max = Math.max(1, ...days.map((d) => d.n));
  const total = days.reduce((a, d) => a + d.n, 0);
  return (
    <div className="card el-chart el-days">
      <h3>Errors by Date (last 30 days · {total} occurrences)</h3>
      <div className="el-cols" role="img" aria-label={`Occurrences per day, last 30 days, ${total} in total`}>
        {days.map((d) => (
          <span key={d.k} className="el-col" title={`${d.k}: ${d.n}`}>
            <span style={{ height: `${(d.n / max) * 100}%` }} />
          </span>
        ))}
      </div>
      <div className="el-cols-axis small muted">
        <span>{days[0]!.k.slice(5)}</span>
        <span>today</span>
      </div>
    </div>
  );
}

// ---- Details drawer ---------------------------------------------------------------------------

function Drawer({ id, assignees, onClose, onChanged }: { id: number; assignees: { id: number; name: string }[]; onClose: () => void; onChanged: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState('');
  const [status, setStatus] = useState('');
  const [note, setNote] = useState('');
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({});
  const [tab, setTab] = useState<'info' | 'occ' | 'time'>('info');

  useEffect(() => {
    setD(null);
    setMsg(null);
    api<Detail>('GET', `/error-logs/${id}`)
      .then((x) => {
        setD(x);
        setStatus(x.status);
      })
      .catch((e) => setMsg({ ok: false, text: e instanceof ApiError ? e.message : 'Could not load.' }));
  }, [id]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);

  const act = async (key: string, fn: () => Promise<Detail | void>, ok?: string) => {
    setBusy(key);
    setMsg(null);
    setFieldErr({});
    try {
      const r = await fn();
      if (r) {
        setD(r);
        setStatus(r.status);
      }
      if (ok) setMsg({ ok: true, text: ok });
      onChanged();
    } catch (e) {
      if (e instanceof ApiError) {
        setFieldErr(e.fields);
        setMsg({ ok: false, text: Object.values(e.fields)[0] ?? e.message });
      } else setMsg({ ok: false, text: 'Not saved.' });
    } finally {
      setBusy('');
    }
  };
  const c = d?.capabilities;
  const closing = status === 'Resolved' || status === 'Ignored';
  const noteRequired = status === 'Ignored' || (status === 'Resolved' && d?.severity === 'Critical');

  return (
    <div className="el-drawer-back" onClick={onClose}>
      <aside className="el-drawer" role="dialog" aria-modal="true" aria-label="Error details" onClick={(e) => e.stopPropagation()}>
        <div className="el-drawer-head">
          <div>
            <div className="mono small muted">{d?.code ?? '…'}</div>
            <h2>{d?.title ?? 'Loading…'}</h2>
            {d && (
              <div className="el-badges">
                <span className={sevClass(d.severity)}>{d.severity}</span>
                <span className={`badge ${STATUS_TONE[d.status] ?? ''}`}>{d.status}</span>
                <span className="badge badge-grey">{d.category}</span>
                <span className="badge badge-grey">{d.source}</span>
                {d.occurrences > 1 && <span className="badge badge-grey">{d.occurrences}× </span>}
              </div>
            )}
          </div>
          <button type="button" className="err-x" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        {msg && <div className={`alert ${msg.ok ? 'alert-success' : 'alert-error'}`}>{msg.text}</div>}
        {d && (
          <>
            <p className="el-help">
              <b>What to do:</b> {d.help}
            </p>
            <div className="tabs small" role="tablist">
              {(
                [
                  ['info', 'Details'],
                  ['occ', `Occurrences (${d.occurrences})`],
                  ['time', `Timeline (${d.timeline.length})`],
                ] as const
              ).map(([k, l]) => (
                <button key={k} type="button" role="tab" aria-selected={tab === k} className={`tab ${tab === k ? 'active' : ''}`} onClick={() => setTab(k)}>
                  {l}
                </button>
              ))}
            </div>

            {tab === 'info' && (
              <>
                <h3 className="el-sec">General</h3>
                <dl className="kv">
                  <dt>Module · Page</dt>
                  <dd>
                    {d.module}
                    {d.page && (
                      <>
                        {' · '}
                        <Link to={d.page} className="mono small">
                          {d.page}
                        </Link>
                      </>
                    )}
                  </dd>
                  <dt>First · Last</dt>
                  <dd>
                    {formatDateTime(d.firstAt)} · {formatDateTime(d.lastAt)}
                  </dd>
                  {c?.seeUsers && (
                    <>
                      <dt>User · Role</dt>
                      <dd>
                        {d.userName ?? 'System / background job'}
                        {d.role && <span className="muted"> · {d.role}</span>}
                      </dd>
                    </>
                  )}
                </dl>
                <h3 className="el-sec">Technical</h3>
                <dl className="kv">
                  {d.fieldName && (
                    <>
                      <dt>Affected field</dt>
                      <dd className="mono">{d.fieldName}</dd>
                    </>
                  )}
                  {d.recordId && (
                    <>
                      <dt>Related record</dt>
                      <dd className="mono">{d.recordId}</dd>
                    </>
                  )}
                  {d.operation && (
                    <>
                      <dt>Operation</dt>
                      <dd className="mono small">
                        {d.operation}
                        {d.httpStatus ? ` → ${d.httpStatus}` : ''}
                      </dd>
                    </>
                  )}
                  <dt>Message</dt>
                  <dd className="el-pre">{d.message || d.title}</dd>
                  <dt>Trace ID</dt>
                  <dd className="mono small">{d.traceId}</dd>
                </dl>
                {c?.technical && d.technical && (
                  <details className="el-stack">
                    <summary className="small">Technical details (sanitized)</summary>
                    <pre>{d.technical}</pre>
                  </details>
                )}
                <h3 className="el-sec">Resolution</h3>
                <dl className="kv">
                  <dt>Assigned to</dt>
                  <dd>{d.assignedName ?? <span className="muted">nobody</span>}</dd>
                  {d.resolvedBy && (
                    <>
                      <dt>{d.status === 'Ignored' ? 'Ignored by' : 'Resolved by'}</dt>
                      <dd>
                        {d.resolvedBy} · {d.resolvedAt && formatDateTime(d.resolvedAt)}
                      </dd>
                    </>
                  )}
                  {d.resolutionNotes && (
                    <>
                      <dt>Notes</dt>
                      <dd className="el-pre">{d.resolutionNotes}</dd>
                    </>
                  )}
                </dl>

                {c?.manage && (
                  <div className="el-actions">
                    <div className="el-row">
                      <label className="small">
                        Status
                        <select value={status} onChange={(e) => setStatus(e.target.value)} className={fieldErr.status ? 'invalid' : undefined}>
                          {['New', 'Acknowledged', 'Investigating', 'Resolved', 'Ignored'].map((s) => (
                            <option key={s} disabled={s === 'New' && !c.remove && d.status !== 'New'}>
                              {s}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="small">
                        Assigned to
                        <select
                          value={d.assignedTo ?? ''}
                          disabled={!!busy}
                          onChange={(e) => void act('assign', () => api<Detail>('POST', `/error-logs/${d.id}/assign`, { userId: e.target.value ? Number(e.target.value) : null }), 'Assigned.')}
                        >
                          <option value="">— nobody —</option>
                          {assignees.map((u) => (
                            <option key={u.id} value={u.id}>
                              {u.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="small">
                        Severity
                        <select value={d.severity} disabled={!!busy} onChange={(e) => void act('sev', () => api<Detail>('POST', `/error-logs/${d.id}/severity`, { severity: e.target.value }), 'Severity changed.')}>
                          {SEV_ORDER.map((s) => (
                            <option key={s}>{s}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    <label className="small el-note">
                      {closing ? (status === 'Ignored' ? 'Reason for ignoring' : 'Resolution notes') : 'Note'}
                      {noteRequired && <span className="req"> *</span>}
                      <textarea rows={3} maxLength={4000} value={note} onChange={(e) => setNote(e.target.value)} className={fieldErr.note ? 'invalid' : undefined} placeholder={closing ? 'What was the cause and what was done?' : 'Investigation note'} />
                      {fieldErr.note && <span className="field-error">{fieldErr.note}</span>}
                    </label>
                    <div className="err-actions">
                      <button
                        type="button"
                        className="btn btn-small"
                        disabled={!!busy || (status === d.status && !note.trim())}
                        onClick={() =>
                          void act(
                            'save',
                            async () => {
                              let r: Detail | undefined;
                              if (status !== d.status) r = await api<Detail>('POST', `/error-logs/${d.id}/status`, { status, note });
                              else r = await api<Detail>('POST', `/error-logs/${d.id}/note`, { note });
                              setNote('');
                              return r;
                            },
                            'Saved.',
                          )
                        }
                      >
                        {status !== d.status ? `Set to ${status}` : 'Add note'}
                      </button>
                      {c.escalate && d.severity !== 'Critical' && (
                        <button type="button" className="btn btn-secondary btn-small" disabled={!!busy} onClick={() => void act('esc', () => api<Detail>('POST', `/error-logs/${d.id}/escalate`, { reason: note }), 'Escalated to Critical; Admins notified.')}>
                          Escalate
                        </button>
                      )}
                      {c.retry && d.retry && !closing && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-small"
                          disabled={!!busy}
                          title={d.retry.label}
                          onClick={() =>
                            void act('retry', async () => {
                              const r = await api<{ ok: boolean; result: string; detail: Detail }>('POST', `/error-logs/${d.id}/retry`);
                              setMsg({ ok: r.ok, text: `${r.ok ? 'Retry succeeded' : 'Retry failed'}: ${r.result}` });
                              return r.detail;
                            })
                          }
                        >
                          {busy === 'retry' ? 'Retrying…' : d.retry.label}
                        </button>
                      )}
                      {c.remove && (d.status === 'Resolved' || d.status === 'Ignored') && (
                        <button
                          type="button"
                          className="btn btn-danger btn-small"
                          disabled={!!busy}
                          onClick={() => {
                            const reason = window.prompt(`Delete ${d.code}? It is kept in the deletion record. Reason:`);
                            if (reason === null) return;
                            void act('del', async () => {
                              await api('DELETE', `/error-logs/${d.id}?reason=${encodeURIComponent(reason)}`);
                              onClose();
                            });
                          }}
                        >
                          Delete
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {!c?.manage && c?.escalate && d.severity !== 'Critical' && (
                  <div className="err-actions">
                    <button type="button" className="btn btn-secondary btn-small" disabled={!!busy} onClick={() => void act('esc', () => api<Detail>('POST', `/error-logs/${d.id}/escalate`, {}), 'Escalated; Admins notified.')}>
                      Escalate to Admin
                    </button>
                  </div>
                )}
              </>
            )}

            {tab === 'occ' && (
              <div className="table-wrap">
                <table className="table compact">
                  <thead>
                    <tr>
                      <th>When</th>
                      {c?.seeUsers && <th>User · Role</th>}
                      <th>Page</th>
                      <th>Record</th>
                      <th>Trace</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.occurrenceList.map((o) => (
                      <tr key={o.id}>
                        <td className="small nowrap">{formatDateTime(o.at)}</td>
                        {c?.seeUsers && (
                          <td className="small">
                            {o.userName ?? 'System'}
                            {o.role && <div className="sub">{o.role}</div>}
                          </td>
                        )}
                        <td className="mono small">{o.page || '—'}</td>
                        <td className="mono small">{o.recordId || '—'}</td>
                        <td className="mono small">{o.traceId}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {d.occurrences > d.occurrenceList.length && <p className="small muted">Latest {d.occurrenceList.length} shown.</p>}
              </div>
            )}

            {tab === 'time' && (
              <ol className="el-timeline">
                {d.timeline.map((e) => (
                  <li key={e.id} className={`ev-${e.action}`}>
                    <span className="small muted">{formatDateTime(e.at)}</span>
                    <b>{ACTION_LABEL[e.action] ?? e.action}</b>
                    {e.userName && <span className="small"> · {e.userName}</span>}
                    {e.detail && <div className="el-pre small">{e.detail}</div>}
                  </li>
                ))}
              </ol>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
