/**
 * Engineer 360°: employee details (from ERPNext), call KPIs, performance metrics, charts,
 * call history (filters + export) and activity timeline. All from the actual Work Orders
 * "Assigned to" the engineer's login.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { api, ApiError, formatDate, formatDateTime } from '../api';
import { useAuth } from '../App';
import { EngineerLogin } from '../components/EngineerLogin';

type Bar = { k: string; n: number };
type Data = {
  engineer: {
    id: number; name: string; userId: number | null; designation: string; department: string; status: string; mobile: string; erpnextEmployeeId: string; officialEmail: string; branch: string;
    reportsToName: string; imageUrl: string; source: string; detailsPending: boolean; lastSeenAt: string | null; zone: string | null; dateOfJoining: string | null; company: string; erpSyncStatus: string;
  };
  noLogin: boolean;
  kpis: Record<'assigned' | 'created' | 'handled' | 'completed' | 'new' | 'acknowledged' | 'inProgress' | 'pending' | 'visitRequired' | 'resolved' | 'closed' | 'cancelled' | 'completedThisMonth', number> & { avgResolutionHours: number | null };
  metrics: { completionPct: number | null; pending: number; overdue: number; rating: number | null; ratings: number };
  charts: { months: { m: string; assigned: number; completed: number; avgHours: number | null }[]; byStatus: Bar[]; byCustomer: Bar[]; byCategory: Bar[]; byProject: Bar[]; aging: Bar[] };
  repeats: { ticketNo: string; id: number; customer: string; site: string; category: string; prevNo: string; days: number }[];
};
type Hist = {
  items: { id: number; ticketNo: string; createdAt: string; customer: string; contact: string | null; site: string; project: string | null; asset: string | null; category: string; subject: string; assignedTo: string | null; priority: string; status: string; visitDate: string | null; resolvedAt: string | null }[];
  page: number; total: number; pages: number; facets: { kind: string; id: string; name: string }[];
};
type Tl = { items: { at: string; activity: string; detail: string; ticketNo: string; ticketId: number; byName: string | null }[] };

const hours = (h: number | null) => (h === null ? '—' : h < 1 ? `${Math.max(1, Math.round(h * 60))} min` : h < 48 ? `${h} h` : `${Math.round((h / 24) * 10) / 10} days`);
const STATUSES = ['New', 'Acknowledged', 'In Progress', 'Visit Required', 'On Hold: Customer', 'On Hold: Material', 'Resolved', 'Closed', 'Cancelled'];

export function Engineer360() {
  const { engineerId } = useParams();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const tab = (params.get('tab') ?? 'overview') as 'overview' | 'calls' | 'activity';
  const [d, setD] = useState<Data | null>(null);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const set = (patch: Record<string, string>) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? p.set(k, v) : p.delete(k));
    setParams(p, { replace: true });
  };
  useEffect(() => {
    const p = new URLSearchParams();
    if (from) p.set('from', from);
    if (to) p.set('to', to);
    setD(null);
    api<Data>('GET', `/engineers/${engineerId}/360?${p}`)
      .then(setD)
      .catch((e) => setErr(e instanceof ApiError ? e.message : 'Could not load.'));
  }, [engineerId, from, to, tick]);

  if (err) return <div className="alert alert-error">{err}</div>;
  const e = d?.engineer;
  const k = d?.kpis;
  const card = (label: string, n: number | string | undefined, hint?: string, to2?: string, tone = '') => {
    const body = (
      <>
        <b>{n ?? '—'}</b>
        <span>{label}</span>
      </>
    );
    return to2 ? (
      <button type="button" className={`el-kpi ${tone}`} title={hint} onClick={() => set({ tab: 'calls', status: to2 })}>
        {body}
      </button>
    ) : (
      <div className={`el-kpi static ${tone}`} title={hint}>
        {body}
      </div>
    );
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{e?.name ?? 'Engineer'} · 360°</h1>
        </div>
      </div>
      {e && (
        <section className="card e360-head">
          <div className="e360-avatar" aria-hidden="true">
            {e.imageUrl && /^https?:\/\//.test(e.imageUrl) ? <img src={e.imageUrl} alt="" /> : e.name.split(' ').map((x) => x[0]).slice(0, 2).join('')}
          </div>
          <div className="e360-id">
            <h2>
              {e.name} <span className={`badge ${e.status === 'Active' ? '' : 'badge-grey'}`}>{e.status}</span>
              {e.source === 'ERPNext' && <span className="badge badge-grey">ERPNext</span>}
              {e.detailsPending && <span className="badge badge-amber">Needs details</span>}
            </h2>
            <div className="small muted">
              {[e.designation, e.department, e.company].filter(Boolean).join(' · ') || '—'}
            </div>
            <dl className="e360-kv small">
              <dt>Employee ID</dt>
              <dd className="mono">{e.erpnextEmployeeId}</dd>
              <dt>Email</dt>
              <dd>{e.officialEmail || '—'}</dd>
              <dt>Mobile</dt>
              <dd>{e.mobile || <span className="text-warn">not filled in</span>}</dd>
              <dt>Branch · Zone</dt>
              <dd>{[e.branch, e.zone].filter(Boolean).join(' · ') || '—'}</dd>
              <dt>Reports to</dt>
              <dd>{e.reportsToName || '—'}</dd>
              <dt>Joined</dt>
              <dd>{e.dateOfJoining ? formatDate(e.dateOfJoining) : '—'}</dd>
              {e.erpSyncStatus && e.erpSyncStatus !== 'Synced' && (
                <>
                  <dt>ERPNext</dt>
                  <dd>{e.erpSyncStatus}</dd>
                </>
              )}
            </dl>
          </div>
          <div className="e360-actions">
            <Link to={`/engineers/${e.id}/edit`} className="btn btn-secondary btn-small">
              Edit engineer
            </Link>
            <Link to={`/engineers/${e.id}/performance`} className="btn btn-secondary btn-small">
              Visit performance
            </Link>
          </div>
        </section>
      )}
      {e && <EngineerLogin engineerId={e.id} onChange={() => setTick((t) => t + 1)} />}
      {d?.noLogin && (
        <div className="alert alert-warn">
          No HelpDesk login is linked to this engineer, so no Work Orders can be counted. Create or link a login above{user?.isAdmin ? ' (or give the ERPNext user the same e-mail as a HelpDesk login and sync again)' : ''}.
        </div>
      )}

      <div className="e360-bar">
        <div className="tabs" role="tablist">
          {(
            [
              ['overview', 'Overview'],
              ['calls', `Call history${k ? ` (${k.assigned})` : ''}`],
              ['activity', 'Activity'],
            ] as const
          ).map(([key, l]) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} className={`tab ${tab === key ? 'active' : ''}`} onClick={() => set({ tab: key === 'overview' ? '' : key })}>
              {l}
            </button>
          ))}
        </div>
        <label className="filter-date">
          <input type="date" value={from} onChange={(x) => set({ from: x.target.value })} aria-label="From date" />
          <span className="muted small">to</span>
          <input type="date" value={to} onChange={(x) => set({ to: x.target.value })} aria-label="To date" />
          {(from || to) && (
            <button type="button" className="link-btn small" onClick={() => set({ from: '', to: '' })}>
              All time
            </button>
          )}
        </label>
      </div>

      {tab === 'overview' && (
        <>
          {!d && <p className="loading">Loading…</p>}
          {d && k && (
            <>
              <h3 className="el-sec">Calls{from || to ? ' in the period' : ''}</h3>
              <section className="el-kpis">
                {card('Calls Assigned', k.assigned, 'Work Orders whose Assigned to is this engineer', ' ')}
                {card('Calls Created', k.created, 'Work Orders created by this engineer’s login')}
                {card('Calls Handled', k.handled, 'Work Orders where this engineer recorded an activity (note, status, call…)')}
                {card('Calls Completed', k.completed, 'Assigned Work Orders now Resolved or Closed', undefined, 'ok')}
                {card('New', k.new, undefined, 'New')}
                {card('Acknowledged', k.acknowledged, undefined, 'Acknowledged')}
                {card('In Progress', k.inProgress, undefined, 'In Progress')}
                {card('Pending (on hold)', k.pending, 'On Hold: Customer or Material')}
                {card('Requiring Visit', k.visitRequired, undefined, 'Visit Required')}
                {card('Resolved', k.resolved, undefined, 'Resolved', 'ok')}
                {card('Closed', k.closed, undefined, 'Closed', 'ok')}
                {card('Cancelled', k.cancelled, undefined, 'Cancelled')}
                {card('Completed This Month', k.completedThisMonth, 'Resolved or closed this calendar month')}
                {card('Avg Resolution Time', hours(k.avgResolutionHours), 'Created → resolved, for resolved / closed calls')}
              </section>
              <h3 className="el-sec">Performance</h3>
              <section className="el-kpis">
                {card('Completion', d.metrics.completionPct === null ? '—' : `${d.metrics.completionPct}%`, 'Completed ÷ (assigned − cancelled)', undefined, 'ok')}
                {card('Pending Calls', d.metrics.pending, 'All open statuses', 'open', d.metrics.pending ? 'warn' : '')}
                {card('Overdue', d.metrics.overdue, 'Open and past the SLA resolution time', undefined, d.metrics.overdue ? 'crit' : '')}
                {card('Customer Rating', d.metrics.rating === null ? '—' : `${d.metrics.rating} ★`, `${d.metrics.ratings} rating(s)`)}
              </section>

              <section className="el-charts">
                <Months rows={d.charts.months} />
                <Bars title="Calls by Status" rows={d.charts.byStatus} onPick={(v) => set({ tab: 'calls', status: v })} />
                <Bars title="Pending Calls Aging" rows={d.charts.aging} empty="No open calls." />
                <Bars title="Calls by Customer" rows={d.charts.byCustomer} />
                <Bars title="Calls by Category" rows={d.charts.byCategory} />
                <Bars title="Calls by Project" rows={d.charts.byProject} />
                <div className="card el-chart">
                  <h3>Average Resolution Time (by month)</h3>
                  <ul className="e360-avg">
                    {d.charts.months.filter((m) => m.avgHours !== null).map((m) => (
                      <li key={m.m}>
                        <span>{m.m}</span>
                        <b>{hours(m.avgHours)}</b>
                      </li>
                    ))}
                    {d.charts.months.every((m) => m.avgHours === null) && <li className="muted small">No resolved calls yet.</li>}
                  </ul>
                </div>
                <div className="card el-chart">
                  <h3>Repeat Complaints (same site & category within 30 days)</h3>
                  {d.repeats.length === 0 && <p className="muted small">None.</p>}
                  <ul className="e360-rep small">
                    {d.repeats.map((r) => (
                      <li key={r.id}>
                        <Link to={`/tickets/${r.id}`} className="mono">
                          {r.ticketNo}
                        </Link>{' '}
                        {r.customer} · {r.site} · {r.category} <span className="muted">({r.days} days after {r.prevNo})</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </section>
            </>
          )}
        </>
      )}
      {tab === 'calls' && engineerId && <Calls id={engineerId} from={from} to={to} status={params.get('status') ?? ''} setStatus={(v) => set({ status: v })} />}
      {tab === 'activity' && engineerId && <Activity id={engineerId} from={from} to={to} />}
    </>
  );
}

function Bars({ title, rows, onPick, empty = 'No calls.' }: { title: string; rows: Bar[]; onPick?: (k: string) => void; empty?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  const shown = rows.filter((r) => r.n > 0 || title.includes('Aging'));
  return (
    <div className="card el-chart">
      <h3>{title}</h3>
      {shown.every((r) => r.n === 0) && <p className="muted small">{empty}</p>}
      {!shown.every((r) => r.n === 0) && (
        <ul>
          {shown.map((r) => (
            <li key={r.k} title={`${r.k}: ${r.n}`}>
              <button type="button" disabled={!onPick} onClick={() => onPick?.(r.k)}>
                <span className="el-bar-label">{r.k}</span>
                <span className="el-bar-track">
                  <span className="el-bar" style={{ width: `${(r.n / max) * 100}%` }} />
                </span>
                <span className="el-bar-n">{r.n}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Assigned vs completed per month: paired columns, one hue each, with a legend. */
function Months({ rows }: { rows: Data['charts']['months'] }) {
  const max = Math.max(1, ...rows.flatMap((r) => [r.assigned, r.completed]));
  const tot = rows.reduce((a, r) => [a[0]! + r.assigned, a[1]! + r.completed], [0, 0]);
  return (
    <div className="card el-chart el-days">
      <h3>Calls Assigned vs Completed — monthly trend (12 months)</h3>
      <div className="e360-legend small">
        <span>
          <i className="sw a" /> Assigned ({tot[0]})
        </span>
        <span>
          <i className="sw c" /> Completed ({tot[1]})
        </span>
      </div>
      <div className="e360-months" role="img" aria-label={`Last 12 months: ${tot[0]} assigned, ${tot[1]} completed`}>
        {rows.map((r) => (
          <div key={r.m} className="e360-month" title={`${r.m}: ${r.assigned} assigned, ${r.completed} completed`}>
            <div className="e360-pair">
              <span className="a" style={{ height: `${(r.assigned / max) * 100}%` }} />
              <span className="c" style={{ height: `${(r.completed / max) * 100}%` }} />
            </div>
            <span className="e360-mlabel">{r.m.slice(5)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function Calls({ id, from, to, status, setStatus }: { id: string; from: string; to: string; status: string; setStatus: (v: string) => void }) {
  const [q, setQ] = useState('');
  const [qq, setQq] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [project, setProject] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [page, setPage] = useState(1);
  const [h, setH] = useState<Hist | null>(null);
  const query = useMemo(() => {
    const p = new URLSearchParams();
    for (const [key, v] of Object.entries({ q: qq, from, to, customerId, project, status: status.trim(), categoryId })) if (v) p.set(key, v);
    return p;
  }, [qq, from, to, customerId, project, status, categoryId]);
  useEffect(() => setPage(1), [query]);
  useEffect(() => {
    const t = setTimeout(() => setQq(q.trim()), 350);
    return () => clearTimeout(t);
  }, [q]);
  const load = useCallback(() => {
    const p = new URLSearchParams(query);
    p.set('page', String(page));
    api<Hist>('GET', `/engineers/${id}/calls?${p}`)
      .then(setH)
      .catch(() => setH({ items: [], page: 1, total: 0, pages: 1, facets: [] }));
  }, [id, query, page]);
  useEffect(load, [load]);
  const fac = (kind: string) => (h?.facets ?? []).filter((f) => f.kind === kind);
  return (
    <section className="card">
      <div className="filters">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Work Order, subject, customer, site, contact" aria-label="Search calls" />
        <select value={customerId} onChange={(e) => setCustomerId(e.target.value)} aria-label="Customer">
          <option value="">All customers</option>
          {fac('customer').map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
        <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project">
          <option value="">All projects</option>
          {fac('project').map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
          <option value="-">No project</option>
        </select>
        <select value={status.trim()} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All statuses</option>
          <option value="open">Open (any)</option>
          {STATUSES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} aria-label="Category">
          <option value="">All categories</option>
          {fac('category').map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
        <a className="btn btn-secondary btn-small" href={`/api/engineers/${id}/calls.csv?${query}`}>
          Export CSV
        </a>
      </div>
      <div className="table-wrap">
        <table className="table compact e360-calls">
          <thead>
            <tr>
              <th>Work Order</th>
              <th>Created</th>
              <th>Customer · Contact</th>
              <th>Site</th>
              <th>Project</th>
              <th>Asset</th>
              <th>Category</th>
              <th>Subject</th>
              <th>Assigned</th>
              <th>Priority</th>
              <th>Status</th>
              <th>Visit</th>
              <th>Resolved</th>
            </tr>
          </thead>
          <tbody>
            {!h && (
              <tr>
                <td colSpan={13}>Loading…</td>
              </tr>
            )}
            {h?.items.length === 0 && (
              <tr>
                <td colSpan={13} className="muted">
                  No calls match.
                </td>
              </tr>
            )}
            {h?.items.map((r) => (
              <tr key={r.id}>
                <td className="mono nowrap">
                  <Link to={`/tickets/${r.id}`}>{r.ticketNo}</Link>
                </td>
                <td className="small nowrap">{formatDateTime(r.createdAt)}</td>
                <td className="small">
                  {r.customer}
                  {r.contact && <div className="sub">{r.contact}</div>}
                </td>
                <td className="small">{r.site}</td>
                <td className="small">{r.project ?? '—'}</td>
                <td className="small">{r.asset ?? '—'}</td>
                <td className="small">{r.category}</td>
                <td className="small">{r.subject}</td>
                <td className="small">{r.assignedTo ?? '—'}</td>
                <td className="small">{r.priority}</td>
                <td>
                  <span className={`badge ${['Resolved', 'Closed'].includes(r.status) ? 'badge-green' : r.status === 'Cancelled' ? 'badge-grey' : ''}`}>{r.status}</span>
                </td>
                <td className="small nowrap">{r.visitDate ? formatDate(r.visitDate) : '—'}</td>
                <td className="small nowrap">{r.resolvedAt ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {h && h.pages > 1 && (
        <div className="pager">
          <button type="button" className="btn btn-secondary btn-small" disabled={page <= 1} onClick={() => setPage(page - 1)}>
            Previous
          </button>
          <span className="small">
            Page {page} of {h.pages} · {h.total} calls
          </span>
          <button type="button" className="btn btn-secondary btn-small" disabled={page >= h.pages} onClick={() => setPage(page + 1)}>
            Next
          </button>
        </div>
      )}
    </section>
  );
}

function Activity({ id, from, to }: { id: string; from: string; to: string }) {
  const [t, setT] = useState<Tl | null>(null);
  useEffect(() => {
    const p = new URLSearchParams();
    if (from) p.set('from', from);
    if (to) p.set('to', to);
    api<Tl>('GET', `/engineers/${id}/timeline?${p}`)
      .then(setT)
      .catch(() => setT({ items: [] }));
  }, [id, from, to]);
  return (
    <section className="card">
      {!t && <p className="loading">Loading…</p>}
      {t?.items.length === 0 && <p className="muted">No activity.</p>}
      <ol className="el-timeline">
        {t?.items.map((x, i) => (
          <li key={i} className={/completed|closed/i.test(x.activity) ? 'ev-status' : /assigned/i.test(x.activity) ? 'ev-note' : ''}>
            <span className="small muted">{formatDateTime(x.at)}</span>
            <b>{x.activity}</b>
            <Link to={`/tickets/${x.ticketId}`} className="mono small">
              {x.ticketNo}
            </Link>
            {x.byName && <span className="small"> · {x.byName}</span>}
            {x.detail && <div className="el-pre small muted">{x.detail}</div>}
          </li>
        ))}
      </ol>
    </section>
  );
}
